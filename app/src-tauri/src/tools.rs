//! Tools: MAVFTP file browser, onboard logs (with download after landing),
//! firmware install, MAVLink inspector and vehicle tools. Progress goes to the
//! UI as `tools` events; no protocol logic lives here.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavrix_core::autopilot::Firmware;
use mavrix_core::ftp::DirEntry;
use mavrix_core::inspector::{BoardInfo as VehicleBoard, Inspector, MsgStat};
use mavrix_core::logs::{LandingWatch, LogEntry};
use mavrix_core::{Gcs, LinkConfig};
use mavrix_firmware::bootloader::Bootloader;
use mavrix_firmware::image::ImageInfo;
use mavrix_firmware::manifest::{self, FirmwareChoice};
use mavrix_firmware::{FirmwareImage, Stage};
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
    auto: Arc<Mutex<AutoLogs>>,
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

fn fw_err(e: mavrix_firmware::Error) -> CmdError {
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
        auto,
    });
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
    if let Err(e) = std::fs::create_dir_all(dir) {
        fail("io".into(), Some(e.to_string()));
        return None;
    }
    let path = dir.join(entry.file_name(gcs.firmware()));
    // Already have it (same size): done.
    if std::fs::metadata(&path).is_ok_and(|m| m.len() == entry.size as u64) {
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
pub async fn ftp_list(state: State<'_, ToolsState>, path: String) -> CmdResult<Vec<DirEntry>> {
    let g = state.gcs.clone();
    blocking(move || g.ftp_list(&path).map_err(CmdError::from)).await
}

/// Download a file from the vehicle; asks where to save it. Returns false
/// when the user cancelled the save dialog.
#[tauri::command]
pub async fn ftp_download(state: State<'_, ToolsState>, path: String) -> CmdResult<bool> {
    let name = path.rsplit('/').next().unwrap_or("file").to_string();
    let Some(dest) = rfd::AsyncFileDialog::new()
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
pub async fn ftp_upload(state: State<'_, ToolsState>, dir: String) -> CmdResult<Option<String>> {
    let Some(file) = rfd::AsyncFileDialog::new().pick_file().await else {
        return Ok(None);
    };
    let data = file.read().await;
    let path = format!("{}/{}", dir.trim_end_matches('/'), file.file_name());
    let (g, app, cancel) = (
        state.gcs.clone(),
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
pub async fn ftp_remove(state: State<'_, ToolsState>, path: String, dir: bool) -> CmdResult<()> {
    let g = state.gcs.clone();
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
pub async fn ftp_mkdir(state: State<'_, ToolsState>, path: String) -> CmdResult<()> {
    let g = state.gcs.clone();
    blocking(move || g.ftp_mkdir(&path).map_err(CmdError::from)).await
}

#[tauri::command]
pub async fn ftp_rename(state: State<'_, ToolsState>, from: String, to: String) -> CmdResult<()> {
    let g = state.gcs.clone();
    blocking(move || g.ftp_rename(&from, &to).map_err(CmdError::from)).await
}

#[tauri::command]
pub fn ftp_cancel(state: State<'_, ToolsState>) {
    state.cancel_ftp.store(true, Ordering::SeqCst);
}

// ------------------------------------------------------------------ onboard logs

#[tauri::command]
pub async fn log_list(state: State<'_, ToolsState>) -> CmdResult<Vec<LogEntry>> {
    let g = state.gcs.clone();
    blocking(move || g.log_list().map_err(CmdError::from)).await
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
        let list = g.log_list().map_err(CmdError::from)?;
        let mut out = Vec::new();
        for id in ids {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            if let Some(e) = list.iter().find(|e| e.id == id) {
                if let Some(p) = download_one(&g, &app, e, &dir, false, &cancel) {
                    out.push(p);
                }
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
pub async fn log_erase_all(state: State<'_, ToolsState>) -> CmdResult<()> {
    let g = state.gcs.clone();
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
    rfd::AsyncFileDialog::new()
        .pick_folder()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

/// Open a folder (or the folder holding a file) in the system file manager.
#[tauri::command]
pub fn reveal(path: String) -> CmdResult<()> {
    let p = PathBuf::from(&path);
    let dir = if p.is_dir() {
        p
    } else {
        p.parent().map(|d| d.to_path_buf()).unwrap_or(p)
    };
    let _ = std::fs::create_dir_all(&dir);
    #[cfg(target_os = "windows")]
    let cmd = "explorer";
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let cmd = "xdg-open";
    std::process::Command::new(cmd)
        .arg(&dir)
        .spawn()
        .map(|_| ())
        .map_err(io_err)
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
pub fn inspector_snapshot(state: State<'_, ToolsState>, detail: Vec<u32>) -> Vec<MsgStat> {
    state
        .inspector
        .lock()
        .unwrap()
        .as_ref()
        .map(|i| i.snapshot(&detail))
        .unwrap_or_default()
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
    board: mavrix_firmware::BoardInfo,
}

/// Put the board in its bootloader and hold it there. If a vehicle is
/// connected over USB it is rebooted into the bootloader first; otherwise
/// the user plugs the board in within `wait_s` seconds.
#[tauri::command]
pub async fn fw_detect(state: State<'_, ToolsState>, wait_s: u64) -> CmdResult<DetectedBoard> {
    let (g, app, cancel, held) = (
        state.gcs.clone(),
        state.app.clone(),
        state.cancel_fw.clone(),
        state.bootloader.clone(),
    );
    cancel.store(false, Ordering::SeqCst);
    if let Some(bl) = held.lock().unwrap().as_ref() {
        return Ok(DetectedBoard {
            board: bl.info.clone(),
        });
    }
    emit(&app, ToolsEvent::FwSearching);
    let bl = blocking(move || {
        // A serial link holds the port the bootloader will appear on.
        let serial = g
            .link_url()
            .is_some_and(|u| matches!(LinkConfig::parse(&u), Ok(LinkConfig::Serial { .. })));
        if serial {
            if g.target().0 != 0 {
                let _ = g.reboot_to_bootloader();
            }
            g.disconnect();
            std::thread::sleep(Duration::from_millis(1500));
        }
        mavrix_firmware::find_bootloader(Duration::from_secs(wait_s.clamp(1, 120)), &cancel)
            .map_err(fw_err)
    })
    .await?;
    let info = bl.info.clone();
    *held.lock().unwrap() = Some(bl);
    // Keep it in the bootloader while the user picks a firmware.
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
    Ok(DetectedBoard { board: info })
}

/// Pick a local .apj/.px4 file. Returns its path and what it says about itself.
#[tauri::command]
pub async fn fw_pick_file() -> CmdResult<Option<(String, ImageInfo)>> {
    let Some(f) = rfd::AsyncFileDialog::new()
        .add_filter("Firmware", &["apj", "px4"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let img = FirmwareImage::parse(&f.read().await).map_err(fw_err)?;
    Ok(Some((f.path().to_string_lossy().to_string(), img.info())))
}

/// Install firmware from `url` (official) or `file` (local) on the held board.
#[tauri::command]
pub async fn fw_flash(
    state: State<'_, ToolsState>,
    url: Option<String>,
    file: Option<String>,
) -> CmdResult<ImageInfo> {
    let (app, cancel, held) = (
        state.app.clone(),
        state.cancel_fw.clone(),
        state.bootloader.clone(),
    );
    cancel.store(false, Ordering::SeqCst);
    blocking(move || {
        let bytes = match (url, file) {
            (Some(u), _) => manifest::download(&u, &|done, total| {
                emit(&app, ToolsEvent::FwDownload { done, total })
            })
            .map_err(fw_err)?,
            (None, Some(f)) => std::fs::read(f).map_err(io_err)?,
            (None, None) => return Err(io_err("no firmware given")),
        };
        let img = FirmwareImage::parse(&bytes).map_err(fw_err)?;
        let mut bl = held
            .lock()
            .unwrap()
            .take()
            .ok_or_else(|| fw_err(mavrix_firmware::Error::NoBoard))?;
        if cancel.load(Ordering::SeqCst) {
            *held.lock().unwrap() = Some(bl);
            return Err(fw_err(mavrix_firmware::Error::Cancelled));
        }
        let res = bl.flash(
            &img,
            &|stage, done, total| emit(&app, ToolsEvent::Fw { stage, done, total }),
            &cancel,
        );
        match res {
            Ok(()) => Ok(img.info()),
            Err(e) => {
                // Wrong board or a failed write: keep the board in the bootloader to retry.
                *held.lock().unwrap() = Some(bl);
                Err(fw_err(e))
            }
        }
    })
    .await
}

/// Give up: reboot a held board into its firmware.
#[tauri::command]
pub fn fw_cancel(state: State<'_, ToolsState>) {
    state.cancel_fw.store(true, Ordering::SeqCst);
    if let Some(mut bl) = state.bootloader.lock().unwrap().take() {
        bl.reboot();
    }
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
