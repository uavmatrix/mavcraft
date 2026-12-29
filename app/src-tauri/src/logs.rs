//! Tauri commands for the telemetry log, operator log, replay, replayed
//! video and export. The logic is in `mavcraft_core::logging`; this is glue.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::logging::export::{self, Format};
use mavcraft_core::logging::media::{find_recordings, Recording};
use mavcraft_core::logging::{
    library, list_logs, live, storage, LibraryFile, LogFile, LogOptions, LogStatus, OpEntry,
    ReplayInfo, ReplayState, Tlog,
};
use mavcraft_core::Gcs;
use mavcraft_video::playback::Mp4Source;
use mavcraft_video::VideoEvent;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

use crate::{io_err, AppState, CmdResult};

/// Replayed video feeds by id.
#[derive(Default)]
pub struct LogsState {
    videos: Mutex<HashMap<u64, Feed>>,
    seq: AtomicU64,
    /// When the app started, µs since the epoch.
    started_us: u64,
    /// Deleted logs that can still be brought back.
    deleted: Mutex<Vec<storage::DeletedLogs>>,
}

/// How long deleted logs can be brought back. The UI offers Undo a little shorter.
const UNDO: Duration = Duration::from_secs(35);

struct Feed {
    stop: Arc<AtomicBool>,
    /// Extra delay of the video against the log, in µs (sync nudge).
    offset: Arc<AtomicI64>,
}

/// Default log folder: `Documents/<Product>/Logs`. Called once at startup.
pub fn init(app: &AppHandle, gcs: &Gcs) {
    let dir = app
        .path()
        .document_dir()
        .or_else(|_| app.path().home_dir())
        .map(|d| d.join(&app.package_info().name).join("Logs"))
        .ok();
    // Start with the defaults; the UI applies the saved log options when it starts.
    gcs.configure_logging(true, dir, LogOptions::default());
    app.manage(LogsState {
        started_us: mavcraft_core::logging::now_us(),
        ..LogsState::default()
    });
}

fn video_dirs(app: &AppHandle, log: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(v) = app.path().video_dir().or_else(|_| app.path().home_dir()) {
        dirs.push(v.join(&app.package_info().name));
    }
    if let Some(p) = log.parent() {
        dirs.push(p.to_path_buf());
    }
    dirs
}

// ------------------------------------------------------------------ live log

#[tauri::command]
pub fn logs_status(state: State<'_, AppState>) -> LogStatus {
    state.gcs.log_status()
}

/// Turn logging on or off, optionally move the folder, and set how logs are kept.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn logs_configure(
    app: AppHandle,
    state: State<'_, AppState>,
    logs: State<'_, LogsState>,
    enabled: bool,
    dir: Option<String>,
    after_flight: bool,
    keep_unarmed: bool,
    csv: bool,
    max_age_days: Option<u32>,
    max_total_mb: Option<u32>,
) -> LogStatus {
    let opts = LogOptions {
        after_flight,
        keep_unarmed,
        csv,
        max_age_days: max_age_days.unwrap_or(0),
        max_total_mb: max_total_mb.unwrap_or(0),
    };
    state.gcs.configure_logging(
        enabled,
        dir.filter(|d| !d.is_empty()).map(PathBuf::from),
        opts,
    );
    // Logs deleted just before the app closed last time.
    for d in log_dirs(&app, &state) {
        storage::purge_leftovers(&d, logs.started_us);
    }
    state.gcs.log_status()
}

#[tauri::command]
pub async fn logs_list(state: State<'_, AppState>) -> CmdResult<Vec<LogFile>> {
    let dir = state.gcs.log_dir();
    tauri::async_runtime::spawn_blocking(move || dir.map(|d| list_logs(&d)).unwrap_or_default())
        .await
        .map_err(io_err)
}

/// The folders logs live in: recorded telemetry, then onboard downloads.
fn log_dirs(app: &AppHandle, state: &AppState) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = state.gcs.log_dir().into_iter().collect();
    if let Some(t) = app.try_state::<crate::tools::ToolsState>() {
        dirs.push(t.download_dir());
    }
    dirs
}

/// Every log on this computer (recorded and downloaded), newest first.
#[tauri::command]
pub async fn logs_library(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CmdResult<Vec<LibraryFile>> {
    let dirs = log_dirs(&app, &state);
    tauri::async_runtime::spawn_blocking(move || library(&dirs))
        .await
        .map_err(io_err)
}

/// Only `.tlog`, `.bin` and `.ulg` files directly inside a logs folder.
fn check_logs(app: &AppHandle, state: &AppState, paths: &[String]) -> CmdResult<Vec<PathBuf>> {
    let canon = |d: &Path| std::fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf());
    let dirs: Vec<PathBuf> = log_dirs(app, state).iter().map(|d| canon(d)).collect();
    paths
        .iter()
        .map(|path| {
            let p = PathBuf::from(path);
            let inside = p.parent().is_some_and(|d| dirs.contains(&canon(d)));
            if inside && mavcraft_core::logging::LogKind::of(&p).is_some() {
                Ok(p)
            } else {
                Err(io_err("not a log in the logs folder"))
            }
        })
        .collect()
}

/// Delete logs from the logs folders, with a tlog's operator log and CSV.
/// The log being recorded and logs marked to keep are left. They can be
/// brought back with `logs_undelete` for [`UNDO`], then they go for good.
#[tauri::command]
pub async fn logs_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> CmdResult<storage::DeletedLogs> {
    let logs = check_logs(&app, &state, &paths)?;
    let recording = state.gcs.log_status().path.map(PathBuf::from);
    let batch = mavcraft_core::logging::now_us().to_string();
    let done = tauri::async_runtime::spawn_blocking(move || {
        storage::delete(&logs, recording.as_deref(), &batch)
    })
    .await
    .map_err(io_err)?;
    log::info!(
        "deleted {} logs ({} bytes), {} left",
        done.deleted,
        done.bytes,
        done.left.len()
    );
    if done.deleted > 0 {
        app.state::<LogsState>()
            .deleted
            .lock()
            .unwrap()
            .push(done.clone());
        let batch = done.batch.clone();
        std::thread::spawn(move || {
            std::thread::sleep(UNDO);
            if let Some(d) = take_deleted(&app, &batch) {
                storage::purge(&d);
            }
        });
    }
    Ok(done)
}

/// Whoever takes a deleted batch out decides what happens to it: undo or purge, never both.
fn take_deleted(app: &AppHandle, batch: &str) -> Option<storage::DeletedLogs> {
    let logs = app.state::<LogsState>();
    let mut all = logs.deleted.lock().unwrap();
    let i = all.iter().position(|d| d.batch == batch)?;
    Some(all.remove(i))
}

/// Bring back the logs of a `logs_delete`. Returns how many came back.
#[tauri::command]
pub async fn logs_undelete(app: AppHandle, batch: String) -> CmdResult<usize> {
    let d = take_deleted(&app, &batch).ok_or_else(|| io_err("already deleted for good"))?;
    tauri::async_runtime::spawn_blocking(move || storage::restore(&d))
        .await
        .map_err(io_err)?
        .map_err(io_err)
}

/// Mark logs to keep (never deleted automatically or with others), or take the mark off.
#[tauri::command]
pub async fn logs_keep(
    app: AppHandle,
    state: State<'_, AppState>,
    paths: Vec<String>,
    keep: bool,
) -> CmdResult<()> {
    let logs = check_logs(&app, &state, &paths)?;
    tauri::async_runtime::spawn_blocking(move || storage::set_kept(&logs, keep))
        .await
        .map_err(io_err)?
        .map_err(io_err)
}

#[tauri::command]
pub async fn logs_pick_dir() -> Option<String> {
    crate::dialog::AsyncFileDialog::new()
        .pick_folder()
        .await
        .map(|f| f.path().display().to_string())
}

/// Logs the age and size limits would delete.
#[derive(Serialize)]
pub struct LimitPreview {
    count: usize,
    bytes: u64,
}

/// What recording to `dir` with these limits would delete there at once, so
/// the UI can ask before the folder is changed to one that already has logs.
#[tauri::command]
pub async fn logs_limit_preview(
    state: State<'_, AppState>,
    dir: String,
    max_age_days: Option<u32>,
    max_total_mb: Option<u32>,
) -> CmdResult<LimitPreview> {
    let current = state.gcs.log_status().path.map(PathBuf::from);
    let opts = LogOptions {
        max_age_days: max_age_days.unwrap_or(0),
        max_total_mb: max_total_mb.unwrap_or(0),
        ..Default::default()
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (count, bytes) = live::limits_would_delete(Path::new(&dir), &opts, current.as_deref());
        LimitPreview { count, bytes }
    })
    .await
    .map_err(io_err)
}

/// Show the log folder (or a file's folder) in the system file manager.
#[tauri::command]
pub fn logs_open_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    path: Option<String>,
) -> CmdResult<()> {
    let dir = match path.map(PathBuf::from) {
        Some(p) if p.is_file() => p.parent().map(Path::to_path_buf),
        Some(p) => Some(p),
        None => state.gcs.log_dir(),
    }
    .ok_or_else(|| io_err("no folder"))?;
    std::fs::create_dir_all(&dir).map_err(io_err)?;
    crate::tools::show_folder(&app, &dir)
}

#[tauri::command]
pub fn op_log(state: State<'_, AppState>) -> Vec<OpEntry> {
    state.gcs.op_log()
}

/// Mark this moment (B key), live or in the replayed log.
#[tauri::command]
pub fn log_bookmark(state: State<'_, AppState>, label: Option<String>) -> CmdResult<OpEntry> {
    Ok(state.gcs.bookmark(label)?)
}

/// Note the preflight checklist (completed, or armed with items not passed).
#[tauri::command]
pub fn log_checklist(
    state: State<'_, AppState>,
    profile: String,
    passed: usize,
    total: usize,
    failed: Vec<String>,
    complete: bool,
) {
    state
        .gcs
        .log_checklist(profile, passed, total, failed, complete);
}

// ------------------------------------------------------------------ replay

#[derive(Serialize)]
pub struct ReplayOpened {
    info: ReplayInfo,
    recordings: Vec<Recording>,
}

fn opened(app: &AppHandle, gcs: &Gcs) -> Option<ReplayOpened> {
    let info = gcs.replay_info()?;
    let recordings = find_recordings(
        &video_dirs(app, Path::new(&info.path)),
        info.start_us,
        info.end_us,
    );
    Some(ReplayOpened { info, recordings })
}

/// Replay a `.tlog` (asks for one when `path` is empty) in place of the link.
#[tauri::command]
pub async fn replay_open(
    app: AppHandle,
    state: State<'_, AppState>,
    path: Option<String>,
) -> CmdResult<Option<ReplayOpened>> {
    let path = match path {
        Some(p) => PathBuf::from(p),
        None => {
            let mut d =
                crate::dialog::AsyncFileDialog::new().add_filter("Telemetry log", &["tlog"]);
            if let Some(dir) = state.gcs.log_dir() {
                d = d.set_directory(dir);
            }
            match d.pick_file().await {
                Some(f) => f.path().to_path_buf(),
                None => return Ok(None),
            }
        }
    };
    crate::demo::end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    let g = state.gcs.clone();
    let a = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        g.open_replay(&path)?;
        Ok::<_, mavcraft_core::Error>(opened(&a, &g))
    })
    .await
    .map_err(io_err)?
    .map_err(crate::CmdError::from)
}

#[tauri::command]
pub fn replay_info(app: AppHandle, state: State<'_, AppState>) -> Option<ReplayOpened> {
    opened(&app, &state.gcs)
}

#[tauri::command]
pub fn replay_control(
    state: State<'_, AppState>,
    play: Option<bool>,
    speed: Option<f64>,
    seek_us: Option<u64>,
) -> CmdResult<ReplayState> {
    let g = &state.gcs;
    if let Some(s) = speed {
        g.replay_speed(s)?;
    }
    if let Some(t) = seek_us {
        g.replay_seek(t)?;
    }
    if let Some(p) = play {
        g.replay_play(p)?;
    }
    g.replay_state()
        .ok_or_else(|| mavcraft_core::Error::NotConnected.into())
}

// ------------------------------------------------------------------ export

/// Copy a .tlog or .bin with every position moved to a spot at sea (shapes, distances
/// and headings kept) and RTK/raw GNSS left out, as `<name>_anon.<ext>` next
/// to it, for sharing a log without saying where it was flown.
#[tauri::command]
pub async fn log_anonymize(path: String) -> CmdResult<mavcraft_core::logging::anon::AnonReport> {
    tauri::async_runtime::spawn_blocking(move || {
        mavcraft_core::logging::anon::anonymize(Path::new(&path)).map_err(crate::CmdError::from)
    })
    .await
    .map_err(crate::io_err)?
}

/// Export a log; asks where to save. Returns false when cancelled.
#[tauri::command]
pub async fn log_export(path: String, format: Format) -> CmdResult<bool> {
    let src = PathBuf::from(&path);
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "flight".into());
    let suffix = if format == Format::MessagesCsv {
        "-messages"
    } else {
        ""
    };
    let ext = format.extension();
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .set_file_name(format!("{stem}{suffix}.{ext}"))
        .add_filter(ext.to_uppercase(), &[ext])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let out = file.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        let log = Tlog::open(&src)?;
        let f = std::fs::File::create(&out).map_err(io_err)?;
        let mut w = std::io::BufWriter::new(f);
        export::export(&log, format, &mut w).map_err(io_err)?;
        std::io::Write::flush(&mut w).map_err(io_err)?;
        Ok(())
    })
    .await
    .map_err(io_err)??;
    Ok(true)
}

// ------------------------------------------------------------------ replayed video

/// Play a recording in step with the replay clock. Messages on `channel` use
/// the live video format (see `video_start`).
#[tauri::command]
pub fn replay_video_start(
    state: State<'_, AppState>,
    logs: State<'_, LogsState>,
    path: String,
    start_us: u64,
    channel: Channel<InvokeResponseBody>,
) -> CmdResult<u64> {
    let src = Mp4Source::open(Path::new(&path)).map_err(io_err)?;
    let replay = state.gcs.replay().ok_or_else(|| io_err("not replaying"))?;
    let id = logs.seq.fetch_add(1, Ordering::SeqCst) + 1;
    let stop = Arc::new(AtomicBool::new(false));
    let offset = Arc::new(AtomicI64::new(0));
    logs.videos.lock().unwrap().insert(
        id,
        Feed {
            stop: stop.clone(),
            offset: offset.clone(),
        },
    );
    let gcs = state.gcs.clone();
    std::thread::Builder::new()
        .name("replay-video".into())
        .spawn(move || feed(src, start_us, gcs, replay, channel, stop, offset))
        .map_err(io_err)?;
    Ok(id)
}

#[tauri::command]
pub fn replay_video_stop(logs: State<'_, LogsState>, id: u64) {
    if let Some(f) = logs.videos.lock().unwrap().remove(&id) {
        f.stop.store(true, Ordering::SeqCst);
    }
}

/// Nudge a replayed video against the log (positive: video later).
#[tauri::command]
pub fn replay_video_offset(logs: State<'_, LogsState>, id: u64, offset_ms: i64) {
    if let Some(f) = logs.videos.lock().unwrap().get(&id) {
        f.offset.store(offset_ms * 1000, Ordering::SeqCst);
    }
}

fn feed(
    mut src: Mp4Source,
    start_us: u64,
    gcs: Gcs,
    replay: Arc<mavcraft_core::gcs::Replay>,
    channel: Channel<InvokeResponseBody>,
    stop: Arc<AtomicBool>,
    offset: Arc<AtomicI64>,
) {
    let send = |e: &VideoEvent| channel.send(InvokeResponseBody::Raw(e.to_wire())).is_ok();
    if src.is_empty() || !send(&src.config()) {
        return;
    }
    let mut shown: Option<usize> = None;
    let mut outside = false;
    while !stop.load(Ordering::SeqCst) {
        // Stop with the replay that started us.
        if !gcs.replay().is_some_and(|r| Arc::ptr_eq(&r, &replay)) {
            return;
        }
        let st = replay.clock.state();
        let t = st.pos_us as i64 - start_us as i64 - offset.load(Ordering::SeqCst);
        if t < 0 || t > src.duration_us() + 500_000 {
            if !outside {
                outside = true;
                shown = None;
                let code = if t < 0 {
                    "replay.videoNotYet"
                } else {
                    "replay.videoEnded"
                };
                if !send(&VideoEvent::Status { code, detail: None }) {
                    return;
                }
            }
            std::thread::sleep(Duration::from_millis(40));
            continue;
        }
        outside = false;
        let target = src.index_at(t);
        let frames: Vec<usize> = match shown {
            Some(s) if s == target => Vec::new(),
            // Fast replay: keyframes only, so the decoder keeps up.
            _ if st.speed > 4.0 && st.playing => {
                let k = src.key_before(target);
                if shown.is_some_and(|s| src.key_before(s) == k) {
                    Vec::new()
                } else {
                    vec![k]
                }
            }
            // Playing forward: the next frames in order.
            Some(s) if target > s && target - s <= 90 => (s + 1..=target).collect(),
            // A jump: decode from the keyframe before it.
            _ => {
                let k = src.key_before(target);
                if target - k > 150 {
                    vec![k]
                } else {
                    (k..=target).collect()
                }
            }
        };
        for i in &frames {
            match src.frame(*i) {
                Ok(e) => {
                    if !send(&e) {
                        return;
                    }
                }
                Err(e) => {
                    log::warn!("replay video: {e}");
                    return;
                }
            }
        }
        if let Some(last) = frames.last() {
            shown = Some(*last);
        }
        std::thread::sleep(Duration::from_millis(if st.playing { 8 } else { 30 }));
    }
}
