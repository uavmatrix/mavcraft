//! Tools: MAVFTP file browser, onboard logs (with download after landing),
//! firmware install, MAVLink inspector and vehicle tools. Progress goes to the
//! UI as `tools` events; no protocol logic lives here.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::autopilot::Firmware;
use mavcraft_core::file_changes::{ChangeInfo, FileChange};
use mavcraft_core::ftp::Listing;
use mavcraft_core::inspector::{BoardInfo as VehicleBoard, Inspector, InspectorSnapshot};
use mavcraft_core::logs::{LandingWatch, LogEntry};
use mavcraft_core::scripting::{self, AppletIndex, ScriptsListing};
use mavcraft_core::{Gcs, LinkConfig, LinkHold, UsbBoard};
use mavcraft_firmware::bootloader::Bootloader;
use mavcraft_firmware::dfu::DfuBoard;
use mavcraft_firmware::flash_image::{FlashImage, FlashImageInfo};
use mavcraft_firmware::image::ImageInfo;
use mavcraft_firmware::manifest::{self, FirmwareChoice};
use mavcraft_firmware::{FirmwareImage, Stage};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{CmdError, CmdResult};

/// Progress and results pushed to the UI on the `tools` event.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ToolsEvent {
    /// A file transfer: `op` is "download" or "upload".
    Ftp {
        op: &'static str,
        path: String,
        done: u64,
        total: u64,
    },
    Log {
        id: u16,
        done: u64,
        total: u64,
    },
    LogSaved {
        id: u16,
        path: String,
        auto: bool,
        method: String,
    },
    LogFailed {
        id: u16,
        code: String,
        detail: Option<String>,
        auto: bool,
    },
    /// Looking for the board in bootloader mode.
    FwSearching,
    /// Where the install is: "download", "reboot" (asking the running
    /// firmware to restart into its bootloader), "search" (waiting for the
    /// bootloader on USB, `left_s` to go), "found", "retry" (attempt
    /// `attempt` after `detail` went wrong), "reconnect".
    FwPhase {
        phase: &'static str,
        left_s: Option<u64>,
        attempt: Option<u32>,
        detail: Option<String>,
    },
    FwDownload {
        done: u64,
        total: u64,
    },
    Fw {
        stage: Stage,
        done: usize,
        total: usize,
    },
}

type SerialBl = Bootloader<Box<dyn serialport::SerialPort>>;

pub struct ToolsState {
    gcs: Gcs,
    app: AppHandle,
    cancel_ftp: Arc<AtomicBool>,
    cancel_logs: Arc<AtomicBool>,
    cancel_fw: Arc<AtomicBool>,
    inspector: Mutex<Option<Inspector>>,
    /// Board waiting in its bootloader for a firmware choice.
    bootloader: Arc<Mutex<Option<SerialBl>>>,
    /// The USB link closed to reach the bootloader, to reopen afterwards.
    closed_link: Arc<Mutex<Option<ClosedLink>>>,
    auto: Arc<Mutex<AutoLogs>>,
}

/// A link closed to reach a board's bootloader.
#[derive(Clone)]
struct ClosedLink {
    hold: LinkHold,
    /// Other links were open and stayed open.
    others: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AutoLogs {
    pub enabled: bool,
    /// Download folder; empty = the default.
    pub dir: String,
}

fn emit(app: &AppHandle, e: ToolsEvent) {
    let _ = app.emit("tools", e);
}

fn fw_err(e: mavcraft_firmware::Error) -> CmdError {
    let v = serde_json::to_value(&e).unwrap_or_default();
    CmdError {
        code: format!(
            "fw_{}",
            v.get("code").and_then(|c| c.as_str()).unwrap_or("io")
        ),
        detail: Some(e.to_string()),
    }
}

fn io_err(e: impl std::fmt::Display) -> CmdError {
    CmdError {
        code: "io".into(),
        detail: Some(e.to_string()),
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(io_err)?
}

/// Called once from the app's setup: registers the state and starts the
/// download-after-landing watcher.
pub fn setup(app: &AppHandle, gcs: Gcs) {
    let auto = Arc::new(Mutex::new(AutoLogs::default()));
    let cancel_logs = Arc::new(AtomicBool::new(false));
    {
        let (gcs, auto, app, cancel) =
            (gcs.clone(), auto.clone(), app.clone(), cancel_logs.clone());
        std::thread::Builder::new()
            .name("auto-logs".into())
            .spawn(move || {
                let mut watch = LandingWatch::default();
                loop {
                    std::thread::sleep(Duration::from_millis(500));
                    let t = gcs.telemetry();
                    if t.sysid == 0 || t.heartbeat_age_ms > 3000 {
                        watch = LandingWatch::default();
                        continue;
                    }
                    if !watch.update(t.armed) {
                        continue;
                    }
                    let cfg = auto.lock().unwrap().clone();
                    if !cfg.enabled {
                        continue;
                    }
                    // ArduPilot closes the log a moment after disarming.
                    std::thread::sleep(Duration::from_secs(3));
                    let dir = logs_dir(&app, &cfg.dir);
                    match gcs.log_list() {
                        Ok(list) => {
                            if let Some(newest) = list.iter().max_by_key(|e| e.id) {
                                cancel.store(false, Ordering::SeqCst);
                                download_one(&gcs, &app, newest, &dir, true, &cancel);
                            }
                        }
                        Err(e) => log::warn!("auto log download: {e}"),
                    }
                }
            })
            .expect("auto-logs thread");
    }
    app.manage(ToolsState {
        gcs,
        app: app.clone(),
        cancel_ftp: Arc::default(),
        cancel_logs,
        cancel_fw: Arc::default(),
        inspector: Mutex::new(None),
        bootloader: Arc::default(),
        closed_link: Arc::default(),
        auto,
    });
}

impl ToolsState {
    /// Where onboard logs are downloaded to.
    pub(crate) fn download_dir(&self) -> PathBuf {
        logs_dir(&self.app, &self.auto.lock().unwrap().dir)
    }
}

/// Documents/<Product>/Logs, unless the user picked a folder.
fn logs_dir(app: &AppHandle, custom: &str) -> PathBuf {
    if !custom.is_empty() {
        return PathBuf::from(custom);
    }
    let name = app
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| app.package_info().name.clone());
    app.path()
        .document_dir()
        .or_else(|_| app.path().home_dir())
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(name)
        .join("Logs")
}

fn download_one(
    gcs: &Gcs,
    app: &AppHandle,
    entry: &LogEntry,
    dir: &std::path::Path,
    auto: bool,
    cancel: &AtomicBool,
) -> Option<String> {
    let fail = |code: String, detail: Option<String>| {
        emit(
            app,
            ToolsEvent::LogFailed {
                id: entry.id,
                code,
                detail,
                auto,
            },
        )
    };
    // One download at a time, from picking its file name to renaming the
    // finished file: the after-landing download and the Logs page could
    // otherwise pick the same free name and write the same .part file.
    // (They share the vehicle's link, so they would not run faster anyway.)
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    if let Err(e) = std::fs::create_dir_all(dir) {
        fail("io".into(), Some(e.to_string()));
        return None;
    }
    // Already have it (same name and size): done. Another log under the
    // same name is kept; this one gets a free name.
    let (path, have) = entry.save_path(gcs.firmware(), dir);
    if have {
        let p = path.to_string_lossy().to_string();
        emit(
            app,
            ToolsEvent::LogSaved {
                id: entry.id,
                path: p.clone(),
                auto,
                method: "cached".into(),
            },
        );
        return Some(p);
    }
    let part = path.with_extension("part");
    let mut file = match std::fs::File::create(&part) {
        Ok(f) => f,
        Err(e) => {
            fail("io".into(), Some(e.to_string()));
            return None;
        }
    };
    let id = entry.id;
    let res = gcs.log_download(
        entry,
        &mut file,
        &|done, total| emit(app, ToolsEvent::Log { id, done, total }),
        cancel,
    );
    drop(file);
    match res {
        Ok(method) => {
            if let Err(e) = std::fs::rename(&part, &path) {
                fail("io".into(), Some(e.to_string()));
                return None;
            }
            let p = path.to_string_lossy().to_string();
            emit(
                app,
                ToolsEvent::LogSaved {
                    id,
                    path: p.clone(),
                    auto,
                    method: format!("{method:?}").to_lowercase(),
                },
            );
            Some(p)
        }
        Err(e) => {
            let _ = std::fs::remove_file(&part);
            let c = CmdError::from(e);
            fail(c.code, c.detail);
            None
        }
    }
}

// ------------------------------------------------------------------ MAVFTP

#[tauri::command]
pub async fn ftp_list(state: State<'_, ToolsState>, path: String) -> CmdResult<Listing> {
    let g = state.gcs.clone();
    blocking(move || g.ftp_browse(&path).map_err(CmdError::from)).await
}

/// Download a file from the vehicle; asks where to save it. Returns false
/// when the user cancelled the save dialog.
#[tauri::command]
pub async fn ftp_download(state: State<'_, ToolsState>, path: String) -> CmdResult<bool> {
    let name = path.rsplit('/').next().unwrap_or("file").to_string();
    let Some(dest) = crate::dialog::AsyncFileDialog::new()
        .set_file_name(&name)
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let (g, app, cancel) = (
        state.gcs.clone(),
        state.app.clone(),
        state.cancel_ftp.clone(),
    );
    cancel.store(false, Ordering::SeqCst);
    let p = path.clone();
    let data = blocking(move || {
        g.ftp_read(
            &p,
            &|done, total| {
                emit(
                    &app,
                    ToolsEvent::Ftp {
                        op: "download",
                        path: p.clone(),
                        done,
                        total,
                    },
                )
            },
            &cancel,
        )
        .map_err(CmdError::from)
    })
    .await?;
    dest.write(&data).await.map_err(io_err)?;
    Ok(true)
}

/// Upload a local file into `dir` on the vehicle. Returns the new path, or
/// None when the user cancelled the file dialog.
#[tauri::command]
pub async fn ftp_upload(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    dir: String,
) -> CmdResult<Option<String>> {
    let Some(file) = crate::dialog::AsyncFileDialog::new().pick_file().await else {
        return Ok(None);
    };
    let data = file.read().await;
    let path = format!("{}/{}", dir.trim_end_matches('/'), file.file_name());
    let (g, app, cancel) = (
        state.gcs.for_vehicle(expect),
        state.app.clone(),
        state.cancel_ftp.clone(),
    );
    cancel.store(false, Ordering::SeqCst);
    let p = path.clone();
    blocking(move || {
        g.ftp_write(
            &p,
            &data,
            &|done, total| {
                emit(
                    &app,
                    ToolsEvent::Ftp {
                        op: "upload",
                        path: p.clone(),
                        done,
                        total,
                    },
                )
            },
            &cancel,
        )
        .map_err(CmdError::from)
    })
    .await?;
    Ok(Some(path))
}

#[tauri::command]
pub async fn ftp_remove(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    path: String,
    dir: bool,
) -> CmdResult<()> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || {
        if dir {
            g.ftp_rmdir(&path)
        } else {
            g.ftp_remove(&path)
        }
        .map_err(CmdError::from)
    })
    .await
}

#[tauri::command]
pub async fn ftp_mkdir(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    path: String,
) -> CmdResult<()> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.ftp_mkdir(&path).map_err(CmdError::from)).await
}

#[tauri::command]
pub async fn ftp_rename(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    from: String,
    to: String,
) -> CmdResult<()> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.ftp_rename(&from, &to).map_err(CmdError::from)).await
}

#[tauri::command]
pub fn ftp_cancel(state: State<'_, ToolsState>) {
    state.cancel_ftp.store(true, Ordering::SeqCst);
}

/// One proposed change, as the UI sends it.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum FileChangeIn {
    Write { path: String, data: Vec<u8> },
    Delete { path: String },
    Mkdir { path: String },
    Rename { from: String, to: String },
}

impl From<FileChangeIn> for FileChange {
    fn from(c: FileChangeIn) -> FileChange {
        match c {
            FileChangeIn::Write { path, data } => FileChange::Write { path, data },
            FileChangeIn::Delete { path } => FileChange::Delete { path },
            FileChangeIn::Mkdir { path } => FileChange::Mkdir { path },
            FileChangeIn::Rename { from, to } => FileChange::Rename { from, to },
        }
    }
}

/// What a plugin's file changes would do on the vehicle (only looks), or why
/// they can't be made.
#[tauri::command]
pub async fn vehicle_files_check(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    changes: Vec<FileChangeIn>,
) -> CmdResult<Vec<ChangeInfo>> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || {
        let changes: Vec<FileChange> = changes.into_iter().map(Into::into).collect();
        g.file_changes_check(&changes).map_err(CmdError::from)
    })
    .await
}

#[derive(Serialize)]
pub struct FilesApplied {
    done: usize,
    error: Option<CmdError>,
}

/// Make the file changes the pilot just agreed to. `seen` is what
/// `vehicle_files_check` said about the files they touch.
#[tauri::command]
pub async fn vehicle_files_apply(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    changes: Vec<FileChangeIn>,
    seen: Vec<Option<String>>,
) -> CmdResult<FilesApplied> {
    let (g, app, cancel) = (
        state.gcs.for_vehicle(expect),
        state.app.clone(),
        state.cancel_ftp.clone(),
    );
    cancel.store(false, Ordering::SeqCst);
    blocking(move || {
        let changes: Vec<FileChange> = changes.into_iter().map(Into::into).collect();
        let r = g
            .file_changes_apply(
                &changes,
                &seen,
                &|path, done, total| {
                    emit(
                        &app,
                        ToolsEvent::Ftp {
                            op: "upload",
                            path: path.to_string(),
                            done,
                            total,
                        },
                    )
                },
                &cancel,
            )
            .map_err(CmdError::from)?;
        Ok(FilesApplied {
            done: r.done,
            error: r.error.map(CmdError::from),
        })
    })
    .await
}

/// A folder on the vehicle, for a plugin. Refused when the vehicle is armed.
#[tauri::command]
pub async fn vehicle_file_list(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    path: String,
) -> CmdResult<Listing> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.file_list_disarmed(&path).map_err(CmdError::from)).await
}

/// A small file from the vehicle, as bytes. Refused when it is larger than
/// `max`, or when the vehicle is armed.
#[tauri::command]
pub async fn vehicle_file_read(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    path: String,
    max: u64,
) -> CmdResult<tauri::ipc::Response> {
    let g = state.gcs.for_vehicle(expect);
    let data = blocking(move || g.file_read_small(&path, max).map_err(CmdError::from)).await?;
    Ok(tauri::ipc::Response::new(data))
}

// ------------------------------------------------------------------ Lua scripts

#[tauri::command]
pub async fn scripts_list(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
) -> CmdResult<ScriptsListing> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.scripts_list().map_err(CmdError::from)).await
}

#[tauri::command]
pub async fn script_read(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    path: String,
) -> CmdResult<String> {
    let (g, cancel) = (state.gcs.for_vehicle(expect), state.cancel_ftp.clone());
    cancel.store(false, Ordering::SeqCst);
    blocking(move || g.script_read(&path, &cancel).map_err(CmdError::from)).await
}

/// Save a script's text into `dir`. Returns its path.
#[tauri::command]
pub async fn script_save(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    dir: String,
    name: String,
    text: String,
) -> CmdResult<String> {
    let (g, cancel) = (state.gcs.for_vehicle(expect), state.cancel_ftp.clone());
    cancel.store(false, Ordering::SeqCst);
    blocking(move || {
        g.script_write(&dir, &name, text.as_bytes(), &cancel)
            .map_err(CmdError::from)
    })
    .await
}

/// Upload .lua files picked on this computer into `dir`. Returns their names
/// (empty when the user cancelled).
#[tauri::command]
pub async fn script_upload(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    dir: String,
) -> CmdResult<Vec<String>> {
    let Some(files) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Lua", &["lua"])
        .pick_files()
        .await
    else {
        return Ok(Vec::new());
    };
    let mut picked = Vec::new();
    for f in files {
        picked.push((f.file_name(), f.read().await));
    }
    let (g, cancel) = (state.gcs.for_vehicle(expect), state.cancel_ftp.clone());
    cancel.store(false, Ordering::SeqCst);
    blocking(move || {
        let mut done = Vec::new();
        for (name, data) in picked {
            g.script_write(&dir, &name, &data, &cancel)
                .map_err(CmdError::from)?;
            done.push(name);
        }
        Ok(done)
    })
    .await
}

/// Stop every script and start them again (MAV_CMD_SCRIPTING).
#[tauri::command]
pub async fn scripting_restart(state: State<'_, ToolsState>, expect: Option<u8>) -> CmdResult<()> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.scripting_restart().map_err(CmdError::from)).await
}

fn applets_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("applets")
}

/// ArduPilot's applets for the active vehicle's release (cached a week).
#[tauri::command]
pub async fn applets_list(state: State<'_, ToolsState>) -> CmdResult<AppletIndex> {
    let (g, dir) = (state.gcs.clone(), applets_dir(&state.app));
    blocking(move || {
        let refs = g.applet_refs();
        scripting::load_applets(&dir, &refs, &scripting::fetch_url).map_err(CmdError::from)
    })
    .await
}

/// Download an applet from ArduPilot's repository into the vehicle's scripts folder.
#[tauri::command]
pub async fn applet_install(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    git_ref: String,
    file: String,
    dir: String,
) -> CmdResult<String> {
    let (g, cancel) = (state.gcs.for_vehicle(expect), state.cancel_ftp.clone());
    cancel.store(false, Ordering::SeqCst);
    blocking(move || {
        let data = scripting::fetch_applet(&git_ref, &file, &scripting::fetch_url)
            .map_err(CmdError::from)?;
        g.script_write(&dir, &file, &data, &cancel)
            .map_err(CmdError::from)
    })
    .await
}

/// An applet's script text, to read before installing.
#[tauri::command]
pub async fn applet_source(git_ref: String, file: String) -> CmdResult<String> {
    blocking(move || {
        scripting::fetch_applet(&git_ref, &file, &scripting::fetch_url)
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .map_err(CmdError::from)
    })
    .await
}

// ------------------------------------------------------------------ onboard logs

#[tauri::command]
pub async fn log_list(state: State<'_, ToolsState>) -> CmdResult<Vec<LogEntry>> {
    let g = state.gcs.clone();
    blocking(move || g.log_list().map_err(CmdError::from)).await
}

/// Stream the vehicle's DataFlash log into a new .bin in the logs folder
/// (ArduPilot with LOG_BACKEND_TYPE MAVLink). Returns its path.
#[tauri::command]
pub async fn remote_log_start(state: State<'_, ToolsState>) -> CmdResult<String> {
    let g = state.gcs.clone();
    let dir = logs_dir(&state.app, &state.auto.lock().unwrap().dir);
    blocking(move || {
        g.remote_log_start(&dir)
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(CmdError::from)
    })
    .await
}

#[tauri::command]
pub async fn remote_log_stop(
    state: State<'_, ToolsState>,
) -> CmdResult<Option<mavcraft_core::remote_log::RemoteLogStatus>> {
    let g = state.gcs.clone();
    blocking(move || Ok(g.remote_log_stop())).await
}

#[tauri::command]
pub fn remote_log_status(
    state: State<'_, ToolsState>,
) -> mavcraft_core::remote_log::RemoteLogStatus {
    state.gcs.remote_log_status()
}

/// Download logs into the logs folder, one after another. Progress and each
/// result arrive as events; returns the saved paths.
#[tauri::command]
pub async fn log_download(state: State<'_, ToolsState>, ids: Vec<u16>) -> CmdResult<Vec<String>> {
    let (g, app, cancel) = (
        state.gcs.clone(),
        state.app.clone(),
        state.cancel_logs.clone(),
    );
    let dir = logs_dir(&app, &state.auto.lock().unwrap().dir);
    cancel.store(false, Ordering::SeqCst);
    blocking(move || {
        let (list, complete) = g.log_list_checked().map_err(CmdError::from)?;
        let mut out = Vec::new();
        for id in ids {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            match list.iter().find(|e| e.id == id) {
                Some(e) => {
                    if let Some(p) = download_one(&g, &app, e, &dir, false, &cancel) {
                        out.push(p);
                    }
                }
                // Erased, or the vehicle restarted its numbering since the
                // list was shown: say so instead of doing nothing. Only a
                // complete list proves that; a lossy link may have dropped
                // its entry, so then it is a timeout.
                None => emit(
                    &app,
                    ToolsEvent::LogFailed {
                        id,
                        code: if complete { "log_gone" } else { "timeout" }.into(),
                        detail: None,
                        auto: false,
                    },
                ),
            }
        }
        Ok(out)
    })
    .await
}

#[tauri::command]
pub fn log_cancel(state: State<'_, ToolsState>) {
    state.cancel_logs.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub async fn log_erase_all(state: State<'_, ToolsState>, expect: Option<u8>) -> CmdResult<()> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.log_erase_all().map_err(CmdError::from)).await
}

#[derive(Serialize)]
pub struct LogSettings {
    enabled: bool,
    /// The folder in use (the default when none was picked).
    dir: String,
    custom: bool,
}

#[tauri::command]
pub fn log_settings(
    state: State<'_, ToolsState>,
    enabled: Option<bool>,
    dir: Option<String>,
) -> LogSettings {
    let mut a = state.auto.lock().unwrap();
    if let Some(e) = enabled {
        a.enabled = e;
    }
    if let Some(d) = dir {
        a.dir = d;
    }
    LogSettings {
        enabled: a.enabled,
        dir: logs_dir(&state.app, &a.dir).to_string_lossy().to_string(),
        custom: !a.dir.is_empty(),
    }
}

/// Ask for a logs folder. Returns the chosen path.
#[tauri::command]
pub async fn log_pick_dir() -> Option<String> {
    crate::dialog::AsyncFileDialog::new()
        .pick_folder()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

/// Open a folder (or the folder holding a file) in the system file manager.
#[tauri::command]
pub fn reveal(app: AppHandle, path: String) -> CmdResult<()> {
    let p = PathBuf::from(&path);
    let dir = if p.is_dir() {
        p
    } else {
        p.parent().map(|d| d.to_path_buf()).unwrap_or(p)
    };
    let _ = std::fs::create_dir_all(&dir);
    show_folder(&app, &dir)
}

/// Show `dir` in the system file manager.
#[cfg(not(target_os = "ios"))]
pub fn show_folder(_app: &AppHandle, dir: &Path) -> CmdResult<()> {
    let cmd = if cfg!(target_os = "windows") {
        "explorer"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(cmd)
        .arg(dir)
        .spawn()
        .map(|_| ())
        .map_err(io_err)
}

/// Show `dir` in the Files app, which has the app's Documents folder.
#[cfg(target_os = "ios")]
pub fn show_folder(app: &AppHandle, dir: &Path) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let mut url = url::Url::from_file_path(dir)
        .map_err(|_| io_err("not a full path"))?
        .to_string();
    url.replace_range(.."file".len(), "shareddocuments");
    app.opener().open_url(url, None::<&str>).map_err(io_err)
}

// ------------------------------------------------------------------ inspector and vehicle tools

#[tauri::command]
pub fn inspector_start(state: State<'_, ToolsState>) {
    let mut i = state.inspector.lock().unwrap();
    if i.is_none() {
        *i = Some(Inspector::start(&state.gcs));
    }
}

#[tauri::command]
pub fn inspector_snapshot(
    state: State<'_, ToolsState>,
    detail: Vec<String>,
) -> Option<InspectorSnapshot> {
    state
        .inspector
        .lock()
        .unwrap()
        .as_ref()
        .map(|i| i.snapshot(&detail))
}

#[tauri::command]
pub fn inspector_stop(state: State<'_, ToolsState>) {
    state.inspector.lock().unwrap().take();
}

#[tauri::command]
pub async fn board_info(state: State<'_, ToolsState>) -> CmdResult<VehicleBoard> {
    let g = state.gcs.clone();
    blocking(move || g.board_info().map_err(CmdError::from)).await
}

#[tauri::command]
pub async fn set_safety(state: State<'_, ToolsState>, on: bool) -> CmdResult<()> {
    let g = state.gcs.clone();
    blocking(move || g.set_safety(on).map_err(CmdError::from)).await
}

/// Mark the stored accel and/or compass calibration valid (after a param restore).
#[tauri::command]
pub async fn force_cal_save(
    state: State<'_, ToolsState>,
    expect: Option<u8>,
    accel: bool,
    compass: bool,
) -> CmdResult<()> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.force_cal_save(accel, compass).map_err(CmdError::from)).await
}

/// Have the firmware write its bundled bootloader.
#[tauri::command]
pub async fn flash_bootloader(state: State<'_, ToolsState>, expect: Option<u8>) -> CmdResult<()> {
    let g = state.gcs.for_vehicle(expect);
    blocking(move || g.flash_bootloader().map_err(CmdError::from)).await
}

// ------------------------------------------------------------------ firmware

/// Official firmware for a board. ArduPilot needs the board id; PX4 lists
/// every board of its current releases.
#[tauri::command]
pub async fn fw_list(
    state: State<'_, ToolsState>,
    autopilot: String,
    board_id: u32,
) -> CmdResult<Vec<FirmwareChoice>> {
    let app = state.app.clone();
    let cache = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    blocking(move || {
        if autopilot == "px4" {
            manifest::px4_releases().map_err(fw_err)
        } else {
            manifest::ardupilot_for_board(&cache, board_id, &|done, total| {
                emit(&app, ToolsEvent::FwDownload { done, total })
            })
            .map_err(fw_err)
        }
    })
    .await
}

#[derive(Serialize)]
pub struct DetectedBoard {
    #[serde(flatten)]
    board: mavcraft_firmware::BoardInfo,
}

fn phase(app: &AppHandle, phase: &'static str) {
    emit(
        app,
        ToolsEvent::FwPhase {
            phase,
            left_s: None,
            attempt: None,
            detail: None,
        },
    );
}

/// Keep a found board in its bootloader (it would start its firmware after
/// a few seconds otherwise) until it is taken for flashing or released.
fn hold(held: &Arc<Mutex<Option<SerialBl>>>, bl: SerialBl) {
    *held.lock().unwrap() = Some(bl);
    let h = held.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(800));
        let mut g = h.lock().unwrap();
        let Some(bl) = g.as_mut() else { return };
        if bl.keepalive().is_err() {
            log::info!("bootloader went away");
            *g = None;
            return;
        }
    });
}

/// Find the board in its bootloader. If the vehicle in use is connected over
/// USB, ask it to restart into the bootloader first and let go of its port.
/// Other vehicles and their links are left alone.
fn find_board(
    g: &Gcs,
    app: &AppHandle,
    cancel: &AtomicBool,
    wait: Duration,
    closed_link: &Mutex<Option<ClosedLink>>,
    passive: bool,
) -> Result<SerialBl, mavcraft_firmware::Error> {
    // A link that waits for its cable could take the bootloader's port first.
    // Once found, the board holds the port itself.
    let _pause = g.pause_serial_reopening();
    // Passive: only look (a board just flashed in DFU mode starts its new
    // bootloader by itself); never restart or drop the connected vehicle.
    let before = closed_link.lock().unwrap().as_ref().map(|c| c.hold.clone());
    let usb = (!passive).then(|| g.usb_board(before.as_ref())).flatten();
    if let Some(UsbBoard {
        hold,
        restart: reboot,
        armed,
    }) = usb
    {
        let url = hold.url.clone();
        // Never restart a flying vehicle, or close the link of one.
        if armed {
            return Err(mavcraft_firmware::Error::Armed);
        }
        if reboot.is_some() {
            phase(app, "reboot");
        }
        let others = g.link_urls().iter().any(|u| *u != url);
        *closed_link.lock().unwrap() = Some(ClosedLink { hold, others });
        // On Windows a write to, or the reader on, a USB port whose board
        // just reset can block for a long time. Do the restart and close on
        // a worker and never wait on it for more than a few seconds: the
        // bootloader comes up as a new USB device anyway.
        let (tx, rx) = std::sync::mpsc::channel();
        let g2 = g.clone();
        std::thread::spawn(move || {
            if reboot.is_some() {
                let _ = g2.for_vehicle(reboot).reboot_to_bootloader();
            }
            let _ = g2.remove_link(&url);
            let _ = tx.send(());
        });
        let started = std::time::Instant::now();
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(mavcraft_firmware::Error::Cancelled);
            }
            let closed = rx.try_recv().is_ok();
            let waited = started.elapsed();
            // Let the board drop off USB before looking.
            if (closed && waited >= Duration::from_millis(800)) || waited >= Duration::from_secs(4)
            {
                if !closed {
                    log::warn!(
                        "the serial link is slow to close; looking for the bootloader anyway"
                    );
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    emit(app, ToolsEvent::FwSearching);
    let bl = mavcraft_firmware::bootloader::find_bootloader_with(wait, cancel, &|left| {
        emit(
            app,
            ToolsEvent::FwPhase {
                phase: "search",
                left_s: Some(left.as_secs()),
                attempt: None,
                detail: None,
            },
        )
    })?;
    phase(app, "found");
    Ok(bl)
}

/// Reopen the USB link closed for the bootloader, next to any others, once
/// the firmware has started (it takes a few seconds to come up on USB).
fn reconnect(g: &Gcs, app: &AppHandle, closed_link: &Mutex<Option<ClosedLink>>) {
    let Some(ClosedLink { hold, others }) = closed_link.lock().unwrap().clone() else {
        return;
    };
    let url = &hold.url;
    let Ok(cfg) = LinkConfig::parse(url) else {
        return;
    };
    phase(app, "reconnect");
    let until = std::time::Instant::now() + Duration::from_secs(20);
    std::thread::sleep(Duration::from_secs(3));
    while std::time::Instant::now() < until {
        // A new search needs the port, and reopens the link when it is done.
        if g.serial_paused() {
            return;
        }
        let mut closed = closed_link.lock().unwrap();
        // The user connected somewhere else, or disconnected, meanwhile.
        if closed.is_none() || g.has_links() != others || g.reopen_held(&cfg, &hold).is_ok() {
            *closed = None;
            return;
        }
        drop(closed);
        std::thread::sleep(Duration::from_secs(1));
    }
    closed_link.lock().unwrap().take();
    log::info!("could not reopen {url} after the bootloader");
}

/// Put the board in its bootloader and hold it there. If a vehicle is
/// connected over USB it is rebooted into the bootloader first; otherwise
/// the user plugs the board in within `wait_s` seconds.
#[tauri::command]
pub async fn fw_detect(
    state: State<'_, ToolsState>,
    wait_s: u64,
    passive: Option<bool>,
) -> CmdResult<DetectedBoard> {
    let passive = passive.unwrap_or(false);
    let (g, app, cancel, held, closed) = (
        state.gcs.clone(),
        state.app.clone(),
        state.cancel_fw.clone(),
        state.bootloader.clone(),
        state.closed_link.clone(),
    );
    cancel.store(false, Ordering::SeqCst);
    if let Some(bl) = held.lock().unwrap().as_ref() {
        return Ok(DetectedBoard {
            board: bl.info.clone(),
        });
    }
    let bl = blocking(move || {
        let wait = Duration::from_secs(wait_s.clamp(1, 120));
        find_board(&g, &app, &cancel, wait, &closed, passive).map_err(|e| {
            // No board: the vehicle gets its link back.
            std::thread::spawn(move || reconnect(&g, &app, &closed));
            fw_err(e)
        })
    })
    .await?;
    let info = bl.info.clone();
    hold(&state.bootloader, bl);
    Ok(DetectedBoard { board: info })
}

/// Pick a local .apj/.px4 file. Returns its path and what it says about itself.
#[tauri::command]
pub async fn fw_pick_file() -> CmdResult<Option<(String, ImageInfo)>> {
    let Some(f) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Firmware", &["apj", "px4"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let img = FirmwareImage::parse(&f.read().await).map_err(fw_err)?;
    Ok(Some((f.path().to_string_lossy().to_string(), img.info())))
}

/// Install firmware from `url` (official) or `file` (local).
///
/// 1. Download and check the file first, so a failed download never leaves
///    the board waiting in its bootloader.
/// 2. Find the board (restarting it into the bootloader if it is connected
///    over USB), unless one is already held.
/// 3. Erase, write, verify, restart. A failed or interrupted write is
///    retried from scratch up to three times: the bootloader itself is never
///    written, and a board without valid firmware stays in its bootloader,
///    so it can always be found again (also after being unplugged).
/// 4. Reconnect the USB link that was closed for it.
#[tauri::command]
pub async fn fw_flash(
    state: State<'_, ToolsState>,
    url: Option<String>,
    file: Option<String>,
    wait_s: Option<u64>,
) -> CmdResult<ImageInfo> {
    let (g, app, cancel, held, closed) = (
        state.gcs.clone(),
        state.app.clone(),
        state.cancel_fw.clone(),
        state.bootloader.clone(),
        state.closed_link.clone(),
    );
    cancel.store(false, Ordering::SeqCst);
    let wait = Duration::from_secs(wait_s.unwrap_or(30).clamp(1, 120));
    let res = blocking(move || {
        phase(&app, "download");
        let bytes = match (url, file) {
            (Some(u), _) => {
                let mut last = None;
                let mut got = None;
                for attempt in 1..=3 {
                    match manifest::download(&u, &|done, total| {
                        emit(&app, ToolsEvent::FwDownload { done, total })
                    }) {
                        Ok(b) => {
                            got = Some(b);
                            break;
                        }
                        Err(e) => {
                            log::warn!("firmware download attempt {attempt}: {e}");
                            last = Some(e);
                            if cancel.load(Ordering::SeqCst) {
                                return Err(fw_err(mavcraft_firmware::Error::Cancelled));
                            }
                            std::thread::sleep(Duration::from_secs(attempt));
                        }
                    }
                }
                match got {
                    Some(b) => b,
                    None => return Err(fw_err(last.expect("an error"))),
                }
            }
            (None, Some(f)) => std::fs::read(f).map_err(io_err)?,
            (None, None) => return Err(io_err("no firmware given")),
        };
        let img = FirmwareImage::parse(&bytes).map_err(fw_err)?;
        if cancel.load(Ordering::SeqCst) {
            return Err(fw_err(mavcraft_firmware::Error::Cancelled));
        }

        let first = held.lock().unwrap().take();
        let res = mavcraft_firmware::bootloader::install(
            &img,
            first,
            3,
            &mut |attempt| {
                // After a failed write the board stays in its bootloader:
                // give the user a full minute to plug it back in.
                let w = if attempt == 1 {
                    wait
                } else {
                    wait.max(Duration::from_secs(60))
                };
                find_board(&g, &app, &cancel, w, &closed, false)
            },
            &|stage, done, total| emit(&app, ToolsEvent::Fw { stage, done, total }),
            &|attempt, e| {
                emit(
                    &app,
                    ToolsEvent::FwPhase {
                        phase: "retry",
                        left_s: None,
                        attempt: Some(attempt),
                        detail: Some(e.to_string()),
                    },
                )
            },
            &cancel,
        );
        if let Err((e, bl)) = res {
            match bl {
                // Stopped before anything was erased: back to the firmware.
                Some(mut bl) if matches!(e, mavcraft_firmware::Error::Cancelled) => {
                    bl.reboot();
                }
                // Wrong file for the board: keep it ready for another one.
                Some(bl) => {
                    hold(&held, bl);
                    return Err(fw_err(e));
                }
                None => {}
            }
            // Cancelled or gave up: reopen the USB link in the background so
            // the answer reaches the UI at once.
            if !matches!(
                e,
                mavcraft_firmware::Error::WrongBoard { .. }
                    | mavcraft_firmware::Error::TooBig { .. }
            ) {
                let (g, app, closed) = (g.clone(), app.clone(), closed.clone());
                std::thread::spawn(move || reconnect(&g, &app, &closed));
            }
            return Err(fw_err(e));
        }
        reconnect(&g, &app, &closed);
        Ok(img.info())
    })
    .await;
    res
}

/// Before a serial link opens: stop a running bootloader search (it opens
/// every USB port in turn) and let go of a board held in its bootloader, so
/// the port is free. Returns true if a held board was rebooted; its normal
/// USB port takes a moment to come back.
pub fn release_serial(state: &ToolsState) -> bool {
    state.cancel_fw.store(true, Ordering::SeqCst);
    // The user picked a link: don't reopen the old one behind their back.
    state.closed_link.lock().unwrap().take();
    let held = state.bootloader.lock().unwrap().take();
    match held {
        Some(mut bl) => {
            bl.reboot();
            true
        }
        None => false,
    }
}

/// Give up: reboot a held board into its firmware.
#[tauri::command]
pub fn fw_cancel(state: State<'_, ToolsState>) {
    state.cancel_fw.store(true, Ordering::SeqCst);
    let held = state.bootloader.lock().unwrap().take();
    if let Some(mut bl) = held {
        bl.reboot();
        drop(bl);
        let (g, app, closed) = (
            state.gcs.clone(),
            state.app.clone(),
            state.closed_link.clone(),
        );
        std::thread::spawn(move || reconnect(&g, &app, &closed));
    }
}

// ------------------------------------------------------------------ DFU

/// A board seen in DFU mode, without opening it: lets the page say "found,
/// but Windows has no driver for it" before the user presses anything.
#[derive(Serialize)]
pub struct DfuSeen {
    vendor_id: u16,
    product_id: u16,
    /// The Windows driver bound to it ("WinUSB" works), when the OS says.
    driver: Option<String>,
}

#[tauri::command]
pub async fn dfu_present() -> CmdResult<Option<DfuSeen>> {
    blocking(|| {
        Ok(
            mavcraft_firmware::dfu::usb::present().map(|(vendor_id, product_id, driver)| DfuSeen {
                vendor_id,
                product_id,
                driver,
            }),
        )
    })
    .await
}

fn dfu_tick(app: &AppHandle) -> impl Fn(Duration) + '_ {
    move |left| {
        emit(
            app,
            ToolsEvent::FwPhase {
                phase: "search",
                left_s: Some(left.as_secs()),
                attempt: None,
                detail: None,
            },
        )
    }
}

/// Wait up to `wait_s` for a board in DFU mode and read what it is.
#[tauri::command]
pub async fn dfu_find(state: State<'_, ToolsState>, wait_s: u64) -> CmdResult<DfuBoard> {
    let (app, cancel) = (state.app.clone(), state.cancel_fw.clone());
    cancel.store(false, Ordering::SeqCst);
    blocking(move || {
        emit(&app, ToolsEvent::FwSearching);
        let tick = dfu_tick(&app);
        let (_dfu, board) = mavcraft_firmware::dfu::usb::find(
            Duration::from_secs(wait_s.clamp(1, 120)),
            None,
            &cancel,
            &tick,
        )
        .map_err(fw_err)?;
        phase(&app, "found");
        Ok(board)
    })
    .await
}

/// ArduPilot builds with the bootloader included, for every board.
#[tauri::command]
pub async fn dfu_list(state: State<'_, ToolsState>) -> CmdResult<Vec<FirmwareChoice>> {
    let app = state.app.clone();
    let cache = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    blocking(move || {
        manifest::ardupilot_with_bootloader(&cache, &|done, total| {
            emit(&app, ToolsEvent::FwDownload { done, total })
        })
        .map_err(fw_err)
    })
    .await
}

/// INAV releases: every board's .hex for the newest few versions.
#[tauri::command]
pub async fn dfu_list_inav() -> CmdResult<Vec<FirmwareChoice>> {
    blocking(move || manifest::inav_releases().map_err(fw_err)).await
}

/// Pick a local .hex or .bin for DFU. A .bin goes to the start of flash.
#[tauri::command]
pub async fn dfu_pick_file() -> CmdResult<Option<(String, FlashImageInfo)>> {
    let Some(f) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Flash image", &["hex", "bin"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let bytes = f.read().await;
    let (img, format) = local_image(&f.path().to_string_lossy(), &bytes).map_err(fw_err)?;
    Ok(Some((
        f.path().to_string_lossy().to_string(),
        img.info(format),
    )))
}

/// A local DFU image: the extension decides (.hex or .bin), else the content.
fn local_image(
    path: &str,
    bytes: &[u8],
) -> Result<(FlashImage, &'static str), mavcraft_firmware::Error> {
    let ext = std::path::Path::new(path)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase());
    let hex = match ext.as_deref() {
        Some("hex" | "ihx") => true,
        Some("bin") => false,
        _ => FlashImage::looks_like_hex(bytes),
    };
    if hex {
        Ok((FlashImage::from_hex(bytes)?, "hex"))
    } else {
        Ok((FlashImage::from_bin(bytes, DFU_FLASH_START)?, "bin"))
    }
}

/// Where STM32 and AT32 flash starts (a .bin has no address of its own).
const DFU_FLASH_START: u32 = 0x0800_0000;

fn download_retry(
    app: &AppHandle,
    cancel: &AtomicBool,
    urls: &[String],
) -> Result<Vec<u8>, mavcraft_firmware::Error> {
    let mut last = None;
    'urls: for u in urls {
        for attempt in 1..=3u64 {
            match manifest::download(u, &|done, total| {
                emit(app, ToolsEvent::FwDownload { done, total })
            }) {
                Ok(b) => return Ok(b),
                Err(e) => {
                    log::warn!("download {u} attempt {attempt}: {e}");
                    // A missing file won't appear on retry: try the next URL.
                    let missing = e.to_string().contains("404");
                    last = Some(e);
                    if cancel.load(Ordering::SeqCst) {
                        return Err(mavcraft_firmware::Error::Cancelled);
                    }
                    if missing {
                        continue 'urls;
                    }
                    std::thread::sleep(Duration::from_secs(attempt));
                }
            }
        }
        // It may well exist: never settle for the next, less exact file.
        break;
    }
    Err(last.unwrap_or(mavcraft_firmware::Error::Download(
        "nothing to download".into(),
    )))
}

/// Write a board in DFU mode: an ArduPilot build with its bootloader (`url`
/// to a `*_with_bl.hex`), the ArduPilot bootloader alone for
/// `bootloader` (a board target; the whole flash is erased so it waits for
/// firmware), or a local `.hex`/`.bin`. Downloads first, then waits for the
/// board, erases, writes, reads back, and starts the new code.
#[tauri::command]
pub async fn dfu_flash(
    state: State<'_, ToolsState>,
    url: Option<String>,
    file: Option<String>,
    bootloader: Option<String>,
    device: Option<String>,
    wait_s: Option<u64>,
) -> CmdResult<FlashImageInfo> {
    let (app, cancel) = (state.app.clone(), state.cancel_fw.clone());
    cancel.store(false, Ordering::SeqCst);
    let wait = Duration::from_secs(wait_s.unwrap_or(30).clamp(1, 120));
    blocking(move || {
        phase(&app, "download");
        // A .bin is a whole-flash image (a bootloader): erase everything so
        // the bootloader finds no stale firmware. A .hex keeps what it
        // doesn't cover (ArduPilot parameters).
        let (img, format) = match (url, file, bootloader) {
            (Some(u), _, _) => {
                let b = download_retry(&app, &cancel, &[u]).map_err(fw_err)?;
                (FlashImage::from_hex(&b).map_err(fw_err)?, "hex")
            }
            (None, Some(f), _) => {
                let b = std::fs::read(&f).map_err(io_err)?;
                local_image(&f, &b).map_err(fw_err)?
            }
            (None, None, Some(p)) => {
                let b = download_retry(&app, &cancel, &manifest::bootloader_urls(&p))
                    .map_err(fw_err)?;
                (
                    FlashImage::from_bin(&b, DFU_FLASH_START).map_err(fw_err)?,
                    "bin",
                )
            }
            _ => return Err(io_err("no firmware given")),
        };
        let erase_all = format == "bin";
        if cancel.load(Ordering::SeqCst) {
            return Err(fw_err(mavcraft_firmware::Error::Cancelled));
        }
        emit(&app, ToolsEvent::FwSearching);
        let tick = dfu_tick(&app);
        let (mut dfu, board) =
            mavcraft_firmware::dfu::usb::find(wait, device.as_deref(), &cancel, &tick)
                .map_err(fw_err)?;
        phase(&app, "found");
        log::info!(
            "DFU: {:04x}:{:04x} {} ({}), writing {} bytes at 0x{:08x}{}",
            board.vendor_id,
            board.product_id,
            board.layout,
            board.sectors,
            img.size(),
            img.start(),
            if erase_all {
                ", whole flash erased"
            } else {
                ""
            }
        );
        dfu.flash(
            &img,
            erase_all,
            &|stage, done, total| emit(&app, ToolsEvent::Fw { stage, done, total }),
            &cancel,
        )
        .map_err(fw_err)?;
        emit(
            &app,
            ToolsEvent::Fw {
                stage: Stage::Reboot,
                done: 0,
                total: 1,
            },
        );
        dfu.leave();
        emit(
            &app,
            ToolsEvent::Fw {
                stage: Stage::Reboot,
                done: 1,
                total: 1,
            },
        );
        Ok(img.info(format))
    })
    .await
}

/// The firmware the connected vehicle runs, for the firmware page.
#[tauri::command]
pub fn vehicle_firmware(state: State<'_, ToolsState>) -> Option<&'static str> {
    if state.gcs.target().0 == 0 {
        return None;
    }
    Some(match state.gcs.firmware() {
        Firmware::Px4 => "px4",
        Firmware::ArduPilot => "ardupilot",
        _ => "generic",
    })
}
