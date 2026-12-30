//! Log review: open a DataFlash or ULog log, graph its fields, the automatic
//! report, KML/GPX export and photo geotagging. The work is in
//! `mavcraft_core::review`; these commands hold the open log and run the heavy
//! parts off the async runtime.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use mavcraft_core::logging::cut::{cut_file, CutReport};
use mavcraft_core::review::analysis::{self, Report};
use mavcraft_core::review::formula::{FormulaError, FormulaInfo};
use mavcraft_core::review::geotag::{self, Mode, Photo, Preview, Written};
use mavcraft_core::review::params::ParamChange;
use mavcraft_core::review::{
    export, summary, Decimated, LogInfo, LogSummary, Measure, ReviewError, ReviewLog, Track,
};
use serde::{Deserialize, Serialize};
use tauri::{State, WebviewWindow};

use crate::{io_err, CmdError, CmdResult};

/// The open log is one for the whole app, but any window (the main one, a
/// popped-out Logs or Review page) can open or close it. Each open or close
/// gets a new generation; a window passes the generation it shows with every
/// request, so it never reads another window's log by mistake
/// (`review_stale`). Photos and the geotag preview belong to the window that
/// scanned them.
#[derive(Default)]
pub(crate) struct ReviewState {
    log: Mutex<Open>,
    photos: Mutex<HashMap<String, Vec<Photo>>>,
    preview: Mutex<HashMap<String, Preview>>,
    /// Summaries for the Logs page by (path, size, modified), so a log is
    /// read once until it changes.
    summaries: Mutex<std::collections::HashMap<(String, u64, u128), LogSummary>>,
}

impl From<ReviewError> for CmdError {
    fn from(e: ReviewError) -> Self {
        let v = serde_json::to_value(&e).unwrap_or_default();
        CmdError {
            code: format!(
                "review_{}",
                v.get("code").and_then(|c| c.as_str()).unwrap_or("io")
            ),
            detail: v.get("detail").and_then(|d| d.as_str()).map(str::to_string),
        }
    }
}

#[derive(Default)]
struct Open {
    generation: u64,
    log: Option<Arc<ReviewLog>>,
    /// How many times a log was picked, in any window.
    picks: u64,
    /// The pick `log` came from.
    shown: u64,
}

impl Open {
    /// A log is picked: its place in the order they were.
    fn pick(&mut self) -> u64 {
        self.picks += 1;
        self.picks
    }

    /// The log of `pick` is read: the open one from now on, with its
    /// generation. None when a log picked after it is open already: a big log
    /// takes seconds to read, and must not push out the one picked since.
    fn put(&mut self, pick: u64, log: Arc<ReviewLog>) -> Option<u64> {
        if pick < self.shown {
            return None;
        }
        self.generation += 1;
        self.log = Some(log);
        self.shown = pick;
        Some(self.generation)
    }

    /// The log of `pick` can't be read. One picked before it was given up for
    /// it and doesn't open any more, seconds after the error.
    fn failed(&mut self, pick: u64) {
        self.shown = self.shown.max(pick);
    }
}

/// A log as opened: its info and the generation to pass with requests about it.
#[derive(Serialize)]
pub struct Opened {
    #[serde(flatten)]
    info: LogInfo,
    generation: u64,
}

/// The open log, if it is still the one `generation` names (any, for None).
fn current(state: &ReviewState, generation: Option<u64>) -> CmdResult<Arc<ReviewLog>> {
    let open = state.log.lock().map_err(io_err)?;
    check(&open, generation)?;
    open.log.clone().ok_or_else(|| CmdError {
        code: "review_none".into(),
        detail: None,
    })
}

fn check(open: &Open, generation: Option<u64>) -> CmdResult<()> {
    match generation {
        Some(g) if g != open.generation => Err(CmdError {
            code: "review_stale".into(),
            detail: None,
        }),
        _ => Ok(()),
    }
}

async fn off_thread<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(io_err)?
}

/// Pick a log file; None if the dialog was cancelled.
#[tauri::command]
pub async fn review_pick(
    state: State<'_, crate::AppState>,
    dir: Option<String>,
) -> CmdResult<Option<String>> {
    let mut d = crate::dialog::AsyncFileDialog::new()
        .add_filter(
            "Flight logs (.bin, .ulg, .tlog)",
            &["bin", "BIN", "ulg", "ULG", "tlog", "TLOG"],
        )
        .add_filter("All files", &["*"]);
    // Start where the logs are: the folder last opened from, else the log folder.
    let start = dir
        .filter(|d| !d.is_empty() && std::path::Path::new(d).is_dir())
        .map(PathBuf::from)
        .or_else(|| {
            state
                .gcs
                .log_dir()
                .filter(|d| std::fs::create_dir_all(d).is_ok())
        });
    if let Some(dir) = start {
        d = d.set_directory(dir);
    }
    Ok(d.pick_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn review_open(state: State<'_, ReviewState>, path: String) -> CmdResult<Opened> {
    let pick = state.log.lock().map_err(io_err)?.pick();
    let log = match off_thread(move || Ok(ReviewLog::open(&PathBuf::from(path))?)).await {
        Ok(log) => log,
        Err(e) => {
            state.log.lock().map_err(io_err)?.failed(pick);
            return Err(e);
        }
    };
    let info = log.info().clone();
    let put = state.log.lock().map_err(io_err)?.put(pick, Arc::new(log));
    let generation = put.ok_or_else(|| CmdError {
        code: "review_superseded".into(),
        detail: None,
    })?;
    // Every preview matched photos to the log that was open before.
    state.preview.lock().map_err(io_err)?.clear();
    Ok(Opened { info, generation })
}

/// A log summed up for the Logs page (vehicle, flight time, track, report).
#[tauri::command]
pub async fn review_summary(state: State<'_, ReviewState>, path: String) -> CmdResult<LogSummary> {
    let meta = std::fs::metadata(&path).map_err(io_err)?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_micros())
        .unwrap_or(0);
    let key = (path.clone(), meta.len(), modified);
    if let Some(s) = state.summaries.lock().map_err(io_err)?.get(&key) {
        return Ok(s.clone());
    }
    let s = off_thread(move || Ok(summary(&PathBuf::from(path))?)).await?;
    let mut cache = state.summaries.lock().map_err(io_err)?;
    if cache.len() > 500 {
        cache.clear();
    }
    cache.insert(key, s.clone());
    Ok(s)
}

#[tauri::command]
pub fn review_close(state: State<'_, ReviewState>, generation: Option<u64>) -> CmdResult<u64> {
    let mut open = state.log.lock().map_err(io_err)?;
    // A window closing a log that another window has replaced leaves that one open.
    if check(&open, generation).is_err() {
        return Ok(open.generation);
    }
    open.generation += 1;
    open.log = None;
    state.preview.lock().map_err(io_err)?.clear();
    Ok(open.generation)
}

#[derive(Deserialize)]
pub struct SeriesReq {
    key: String,
    field: String,
}

/// Graph data for several fields over `[t0, t1]`, each at most `points` samples.
#[tauri::command]
pub async fn review_series(
    state: State<'_, ReviewState>,
    series: Vec<SeriesReq>,
    t0: f64,
    t1: f64,
    points: usize,
    generation: Option<u64>,
) -> CmdResult<Vec<Option<Decimated>>> {
    let log = current(&state, generation)?;
    off_thread(move || {
        Ok(series
            .iter()
            .map(|s| log.series(&s.key, &s.field, t0, t1, points))
            .collect())
    })
    .await
}

/// Several fields at `t0` and `t1`, and what they did between.
#[tauri::command]
pub async fn review_measure(
    state: State<'_, ReviewState>,
    series: Vec<SeriesReq>,
    t0: f64,
    t1: f64,
    generation: Option<u64>,
) -> CmdResult<Vec<Option<Measure>>> {
    let log = current(&state, generation)?;
    off_thread(move || {
        Ok(series
            .iter()
            .map(|s| log.measure(&s.key, &s.field, t0, t1))
            .collect())
    })
    .await
}

#[tauri::command]
pub fn review_track(
    state: State<'_, ReviewState>,
    max: usize,
    generation: Option<u64>,
) -> CmdResult<Track> {
    Ok(current(&state, generation)?
        .track()
        .thin(max.clamp(100, 50_000)))
}

#[tauri::command]
pub async fn review_report(
    state: State<'_, ReviewState>,
    generation: Option<u64>,
) -> CmdResult<Report> {
    let log = current(&state, generation)?;
    off_thread(move || Ok(analysis::analyze(&log))).await
}

#[tauri::command]
pub fn review_params(
    state: State<'_, ReviewState>,
    generation: Option<u64>,
) -> CmdResult<Vec<(String, f64)>> {
    let mut p = current(&state, generation)?.params();
    // The last value of each, sorted by name.
    p.reverse();
    let mut seen = std::collections::HashSet::new();
    p.retain(|(n, _)| seen.insert(n.clone()));
    p.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(p)
}

/// Every parameter change the log saw, oldest first.
#[tauri::command]
pub async fn review_param_changes(
    state: State<'_, ReviewState>,
    generation: Option<u64>,
) -> CmdResult<Vec<ParamChange>> {
    let log = current(&state, generation)?;
    off_thread(move || Ok(log.param_changes())).await
}

/// Save the flight path as `kml` or `gpx`. False if the dialog was cancelled.
#[tauri::command]
pub async fn review_export(
    state: State<'_, ReviewState>,
    format: String,
    generation: Option<u64>,
) -> CmdResult<bool> {
    let log = current(&state, generation)?;
    let ext = if format == "gpx" { "gpx" } else { "kml" };
    let stem = PathBuf::from(&log.info().name)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "flight".into());
    let dir = PathBuf::from(&log.info().path)
        .parent()
        .map(|p| p.to_path_buf());
    let mut dlg = crate::dialog::AsyncFileDialog::new()
        .set_file_name(format!("{stem}.{ext}"))
        .add_filter(ext.to_uppercase(), &[ext]);
    if let Some(d) = dir {
        dlg = dlg.set_directory(d);
    }
    let Some(file) = dlg.save_file().await else {
        return Ok(false);
    };
    let out = file.path().to_path_buf();
    off_thread(move || {
        let f = std::fs::File::create(&out).map_err(io_err)?;
        let mut w = std::io::BufWriter::new(f);
        if ext == "gpx" {
            export::gpx(&log, &mut w).map_err(io_err)?;
        } else {
            export::kml(&log, &mut w).map_err(io_err)?;
        }
        std::io::Write::flush(&mut w).map_err(io_err)
    })
    .await?;
    Ok(true)
}

/// A save dialog for `name`, starting in the folder of the open log.
async fn save_beside_log(log: &ReviewLog, name: String, kind: &str, ext: &str) -> Option<PathBuf> {
    let mut dlg = crate::dialog::AsyncFileDialog::new()
        .set_file_name(name)
        .add_filter(kind, &[ext]);
    if let Some(d) = PathBuf::from(&log.info().path).parent() {
        dlg = dlg.set_directory(d);
    }
    let file = dlg.save_file().await?;
    Some(file.path().to_path_buf())
}

/// Save every sample of the graphed fields in `[t0, t1]` as CSV. Returns the
/// file written, or None when cancelled.
#[tauri::command]
pub async fn review_csv(
    state: State<'_, ReviewState>,
    name: String,
    series: Vec<SeriesReq>,
    t0: f64,
    t1: f64,
    generation: Option<u64>,
) -> CmdResult<Option<String>> {
    let log = current(&state, generation)?;
    let Some(out) = save_beside_log(&log, name, "CSV", "csv").await else {
        return Ok(None);
    };
    let path = out.to_string_lossy().into_owned();
    off_thread(move || {
        let fields: Vec<(String, String)> = series.into_iter().map(|s| (s.key, s.field)).collect();
        let f = std::fs::File::create(&out).map_err(io_err)?;
        let mut w = std::io::BufWriter::new(f);
        export::csv(&log, &fields, t0, t1, &mut w).map_err(io_err)?;
        std::io::Write::flush(&mut w).map_err(io_err)
    })
    .await?;
    Ok(Some(path))
}

/// Whether a formula for a calculated graph can be worked out on the open
/// log: what it reads, or what is wrong with it and where.
#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FormulaChecked {
    Ok(FormulaInfo),
    Err(FormulaError),
}

#[tauri::command]
pub async fn review_formula(
    state: State<'_, ReviewState>,
    formulas: Vec<String>,
    generation: Option<u64>,
) -> CmdResult<Vec<FormulaChecked>> {
    let log = current(&state, generation)?;
    // Checking a formula reads the fields it names: not on the main thread.
    off_thread(move || {
        Ok(formulas
            .iter()
            .map(|f| match log.formula_check(f) {
                Ok(i) => FormulaChecked::Ok(i),
                Err(e) => FormulaChecked::Err(e),
            })
            .collect())
    })
    .await
}

/// Save the part of the open log between `t0` and `t1` (seconds from its
/// start) as a smaller log of the same kind, with its location hidden when
/// asked. Returns what was written, or None when cancelled.
#[tauri::command]
pub async fn review_cut(
    state: State<'_, ReviewState>,
    name: String,
    t0: f64,
    t1: f64,
    hide_location: bool,
    generation: Option<u64>,
) -> CmdResult<Option<CutReport>> {
    let log = current(&state, generation)?;
    let src = PathBuf::from(&log.info().path);
    let ext = src
        .extension()
        .map(|e| e.to_string_lossy().into_owned())
        .unwrap_or_else(|| "bin".into());
    let Some(out) = save_beside_log(&log, name, "Flight log", &ext).await else {
        return Ok(None);
    };
    off_thread(move || Ok(Some(cut_file(&src, &out, t0, t1, hide_location)?))).await
}

/// Save a picture (PNG, base64) the UI drew of the open log. Returns the file
/// written, or None when cancelled.
#[tauri::command]
pub async fn review_picture(
    state: State<'_, ReviewState>,
    name: String,
    png: String,
    generation: Option<u64>,
) -> CmdResult<Option<String>> {
    use base64::Engine as _;
    let log = current(&state, generation)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png)
        .map_err(io_err)?;
    let Some(out) = save_beside_log(&log, name, "PNG", "png").await else {
        return Ok(None);
    };
    let path = out.to_string_lossy().into_owned();
    off_thread(move || std::fs::write(&out, bytes).map_err(io_err)).await?;
    Ok(Some(path))
}

#[tauri::command]
pub async fn geotag_pick_dir() -> Option<String> {
    crate::dialog::AsyncFileDialog::new()
        .pick_folder()
        .await
        .map(|f| f.path().to_string_lossy().to_string())
}

/// Read the photos in `dir` (their EXIF times).
#[tauri::command]
pub async fn geotag_scan(
    window: WebviewWindow,
    state: State<'_, ReviewState>,
    dir: String,
) -> CmdResult<Vec<Photo>> {
    let photos = off_thread(move || geotag::scan(&PathBuf::from(dir)).map_err(io_err)).await?;
    let me = window.label().to_string();
    state
        .photos
        .lock()
        .map_err(io_err)?
        .insert(me.clone(), photos.clone());
    state.preview.lock().map_err(io_err)?.remove(&me);
    Ok(photos)
}

/// Match the scanned photos to the open log.
#[tauri::command]
pub fn geotag_preview(
    window: WebviewWindow,
    state: State<'_, ReviewState>,
    mode: Mode,
    generation: Option<u64>,
) -> CmdResult<Preview> {
    let me = window.label().to_string();
    // Held while matching, so a log opened meanwhile can't pair with this preview.
    let open = state.log.lock().map_err(io_err)?;
    check(&open, generation)?;
    let log = open.log.clone().ok_or_else(|| CmdError {
        code: "review_none".into(),
        detail: None,
    })?;
    let photos = state
        .photos
        .lock()
        .map_err(io_err)?
        .get(&me)
        .cloned()
        .unwrap_or_default();
    let p = geotag::preview(&log, &photos, mode);
    state.preview.lock().map_err(io_err)?.insert(me, p.clone());
    Ok(p)
}

/// Write the last preview's positions: into copies, or the photos themselves.
#[tauri::command]
pub async fn geotag_write(
    window: WebviewWindow,
    state: State<'_, ReviewState>,
    in_place: bool,
) -> CmdResult<Written> {
    let p = state
        .preview
        .lock()
        .map_err(io_err)?
        .get(window.label())
        .cloned()
        .ok_or_else(|| CmdError {
            code: "review_none".into(),
            detail: None,
        })?;
    off_thread(move || Ok(geotag::write(&p.photos, in_place))).await
}

/// A photo's embedded thumbnail as a data URL.
#[tauri::command]
pub async fn geotag_thumb(path: String) -> CmdResult<Option<String>> {
    off_thread(move || {
        Ok(geotag::thumbnail(&PathBuf::from(path))
            .map(|b| format!("data:image/jpeg;base64,{}", base64(&b))))
    })
    .await
}

fn base64(b: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(b.len().div_ceil(3) * 4);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        for k in 0..4 {
            if k <= c.len() {
                s.push(A[(n >> (18 - 6 * k) & 63) as usize] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavcraft_core::review::dataflash::writer::{Writer, V};

    fn log(name: &str) -> Arc<ReviewLog> {
        let mut w = Writer::new();
        w.fmt(136, "ATT", "Qff", "TimeUS,Roll,Yaw");
        for i in 0..5u64 {
            w.msg(
                "ATT",
                &[V::U(1_000_000 + i * 100_000), V::F(0.0), V::F(9.0)],
            );
        }
        Arc::new(ReviewLog::from_bytes(name.into(), w.buf).unwrap())
    }

    #[test]
    fn the_log_picked_last_stays_open() {
        let mut open = Open::default();
        // A big log is picked, then a small one, which is read first.
        let (big, small) = (open.pick(), open.pick());
        assert_eq!(open.put(small, log("small.bin")), Some(1));
        assert_eq!(open.put(big, log("big.bin")), None);
        assert_eq!(open.generation, 1);
        assert_eq!(open.log.as_ref().unwrap().info().name, "small.bin");
        // Read in the order they were picked, each opens in turn.
        let (a, b) = (open.pick(), open.pick());
        assert_eq!(open.put(a, log("a.bin")), Some(2));
        assert_eq!(open.put(b, log("b.bin")), Some(3));
        assert_eq!(open.log.as_ref().unwrap().info().name, "b.bin");
        // The second can't be read: the first doesn't open after its error.
        let (big, broken) = (open.pick(), open.pick());
        open.failed(broken);
        assert_eq!(open.put(big, log("big.bin")), None);
        let next = open.pick();
        assert_eq!(open.put(next, log("next.bin")), Some(4));
    }

    #[test]
    fn base64() {
        assert_eq!(super::base64(b"Man"), "TWFu");
        assert_eq!(super::base64(b"Ma"), "TWE=");
        assert_eq!(super::base64(b"M"), "TQ==");
    }
}
