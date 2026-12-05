//! Diagnostics: the app log file, crash reports and the support bundle.
//!
//! - Every `log` line goes to a rolling file in the OS log folder (and to
//!   stderr in debug builds). Release builds on Windows have no console, so
//!   without this every line would be lost.
//! - A panic anywhere writes a crash report with a backtrace before the
//!   default handler runs. The next start shows a quiet note in Help.
//! - The support bundle is one zip the user saves and sends themselves:
//!   diagnostics, app logs, crash reports, settings with secrets removed, and
//!   optionally the newest telemetry log. Nothing is ever uploaded.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};

use crate::{io_err, AppState, CmdResult};

const LOG_NAME: &str = "mavcraft.log";
/// Size at which the log rolls over to `mavcraft.1.log`.
const LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
/// Rolled files kept (`mavcraft.1.log` .. `mavcraft.4.log`): 10 MB at most.
const LOG_KEEP: u32 = 4;
/// Crash reports kept; older ones are removed.
const CRASH_KEEP: usize = 20;
/// Marker for crashes the user hasn't seen in Help yet.
const UNSEEN: &str = "unseen";

static DIRS: OnceLock<Dirs> = OnceLock::new();

#[derive(Clone)]
struct Dirs {
    logs: PathBuf,
    crashes: PathBuf,
}

/// Where the app log and crash reports live. `None` before `init`.
fn dirs() -> Option<&'static Dirs> {
    DIRS.get()
}

/// `2026-12-04 20:31:07` (UTC) and `20261204-203107` for file names.
fn stamp(t: SystemTime) -> (String, String) {
    let secs = t
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let (y, mo, d, h, mi, s) = mavcraft_core::logs::civil(secs);
    (
        format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}"),
        format!("{y:04}{mo:02}{d:02}-{h:02}{mi:02}{s:02}"),
    )
}

// ------------------------------------------------------------------ log file

struct FileLogger {
    level: log::LevelFilter,
    file: Mutex<Option<(File, u64)>>,
    path: PathBuf,
}

impl FileLogger {
    fn roll(&self) -> io::Result<(File, u64)> {
        for i in (1..LOG_KEEP).rev() {
            let from = self.path.with_extension(format!("{i}.log"));
            if from.exists() {
                let _ = fs::rename(&from, self.path.with_extension(format!("{}.log", i + 1)));
            }
        }
        let _ = fs::rename(&self.path, self.path.with_extension("1.log"));
        Ok((File::create(&self.path)?, 0))
    }
}

impl log::Log for FileLogger {
    fn enabled(&self, m: &log::Metadata) -> bool {
        m.level() <= self.level
            // Dependencies are noisy at info; keep theirs to warnings.
            && (m.level() <= log::Level::Warn
                || m.target().starts_with("mavcraft")
                || m.target().starts_with("app"))
    }

    fn log(&self, r: &log::Record) {
        if !self.enabled(r.metadata()) {
            return;
        }
        let (when, _) = stamp(SystemTime::now());
        let line = format!("{when} {:<5} {}: {}\n", r.level(), r.target(), r.args());
        if cfg!(debug_assertions) {
            eprint!("{line}");
        }
        // Never panic in the logger: a poisoned lock is still usable.
        let mut guard = self.file.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|(_, n)| *n > LOG_MAX_BYTES) {
            *guard = self.roll().ok();
        }
        if let Some((f, n)) = guard.as_mut() {
            if f.write_all(line.as_bytes()).is_ok() {
                *n += line.len() as u64;
            }
        }
    }

    fn flush(&self) {
        if let Some((f, _)) = self.file.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            let _ = f.flush();
        }
    }
}

/// Start the app log and the crash handler. Call first thing in `setup`.
/// `RUST_LOG=debug` (or trace, warn...) changes the level.
pub fn init(app: &AppHandle) {
    let base = app
        .path()
        .app_log_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("mavcraft"));
    let d = Dirs {
        logs: base.clone(),
        crashes: base.join("crashes"),
    };
    let _ = fs::create_dir_all(&d.crashes);
    let path = d.logs.join(LOG_NAME);
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .ok()
        .map(|f| {
            let n = f.metadata().map(|m| m.len()).unwrap_or(0);
            (f, n)
        });
    let level = std::env::var("RUST_LOG")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(log::LevelFilter::Info);
    let logger = FileLogger {
        level,
        file: Mutex::new(file),
        path,
    };
    if log::set_boxed_logger(Box::new(logger)).is_ok() {
        log::set_max_level(level);
    }
    let _ = DIRS.set(d);
    install_panic_hook();
    log::info!(
        "{} {} ({}) starting on {} {}",
        app.package_info().name,
        env!("CARGO_PKG_VERSION"),
        env!("MAVCRAFT_GIT_HASH"),
        std::env::consts::OS,
        std::env::consts::ARCH,
    );
}

// ------------------------------------------------------------------ crashes

/// Run `body` on a named thread and start it again (after a second) if it
/// panics. For the pumps the UI depends on: the panic is logged and written
/// as a crash report, and the data keeps flowing.
pub fn supervised(name: &'static str, mut body: impl FnMut() + Send + 'static) {
    let spawned = std::thread::Builder::new()
        .name(name.into())
        .spawn(move || loop {
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(&mut body));
            if r.is_ok() {
                return;
            }
            log::error!("{name} stopped after a panic; restarting it");
            std::thread::sleep(std::time::Duration::from_secs(1));
        });
    if let Err(e) = spawned {
        log::error!("could not start {name}: {e}");
    }
}

fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("unnamed").to_string();
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "(no message)".into());
        let at = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_default();
        log::error!("panic in thread '{name}' at {at}: {msg}");
        let _ = write_crash(&name, &at, &msg);
        default(info);
    }));
}

fn write_crash(thread: &str, at: &str, msg: &str) -> io::Result<()> {
    let Some(d) = dirs() else { return Ok(()) };
    let (when, file_stamp) = stamp(SystemTime::now());
    let bt = std::backtrace::Backtrace::force_capture();
    let text = format!(
        "Crash report\n\
         Version: {} ({})\n\
         Platform: {} {}\n\
         Time (UTC): {when}\n\
         Thread: {thread}\n\
         Location: {at}\n\
         Message: {msg}\n\n\
         Backtrace:\n{bt}\n",
        env!("CARGO_PKG_VERSION"),
        env!("MAVCRAFT_GIT_HASH"),
        std::env::consts::OS,
        std::env::consts::ARCH,
    );
    let path = d.crashes.join(format!("crash-{file_stamp}-{thread}.txt"));
    fs::write(&path, text)?;
    // Mark it for the note in Help.
    fs::write(d.crashes.join(UNSEEN), b"")?;
    prune(&d.crashes, CRASH_KEEP);
    Ok(())
}

/// Keep the newest `keep` crash reports.
fn prune(dir: &Path, keep: usize) {
    let mut files = crash_files(dir);
    if files.len() > keep {
        files.sort();
        for f in &files[..files.len() - keep] {
            let _ = fs::remove_file(f);
        }
    }
}

fn crash_files(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("crash-") && n.ends_with(".txt"))
        })
        .collect()
}

#[derive(Serialize)]
pub struct DiagStatus {
    /// Folder with the app log and the crashes folder.
    log_dir: Option<String>,
    /// Crash reports on disk.
    crashes: usize,
    /// A crash happened that the user hasn't acknowledged in Help.
    unseen_crash: bool,
}

#[tauri::command]
pub fn diag_status() -> DiagStatus {
    let Some(d) = dirs() else {
        return DiagStatus {
            log_dir: None,
            crashes: 0,
            unseen_crash: false,
        };
    };
    DiagStatus {
        log_dir: Some(d.logs.to_string_lossy().into_owned()),
        crashes: crash_files(&d.crashes).len(),
        unseen_crash: d.crashes.join(UNSEEN).exists(),
    }
}

/// The user saw the crash note.
#[tauri::command]
pub fn diag_ack_crash() {
    if let Some(d) = dirs() {
        let _ = fs::remove_file(d.crashes.join(UNSEEN));
    }
}

/// A UI error (error boundary, uncaught exception) goes into the app log.
#[tauri::command]
pub fn diag_ui_error(message: String, stack: Option<String>) {
    let stack = stack.unwrap_or_default();
    log::error!(target: "mavcraft::ui", "{message}\n{stack}");
}

// ------------------------------------------------------------------ licences

/// The third-party notices bundled with the installer (None in dev builds).
#[tauri::command]
pub fn third_party_notices(app: AppHandle) -> Option<String> {
    let dir = app.path().resource_dir().ok()?;
    fs::read_to_string(dir.join("THIRD_PARTY_NOTICES.txt")).ok()
}

// ------------------------------------------------------------------ support bundle

/// Settings keys that may hold secrets; their values are replaced.
fn is_secret_key(k: &str) -> bool {
    let k = k.to_ascii_lowercase();
    [
        "key",
        "token",
        "password",
        "passwd",
        "secret",
        "auth",
        "credential",
    ]
    .iter()
    .any(|s| k.contains(s))
}

/// Replace secrets in settings JSON, and passwords in URLs (`rtsp://user:pass@`).
pub(crate) fn redact(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::Object(m) => {
            for (k, val) in m.iter_mut() {
                if is_secret_key(k) && (val.is_string() || val.is_number()) {
                    *val = serde_json::Value::String("(removed)".into());
                } else {
                    redact(val);
                }
            }
        }
        serde_json::Value::Array(a) => a.iter_mut().for_each(redact),
        serde_json::Value::String(s) => {
            if let Some(clean) = redact_url(s) {
                *s = clean;
            }
        }
        _ => {}
    }
}

fn redact_url(s: &str) -> Option<String> {
    let scheme = s.find("://")?;
    let rest = &s[scheme + 3..];
    let at = rest.find('@')?;
    let userinfo = &rest[..at];
    if userinfo.contains('/') {
        return None;
    }
    let user = userinfo.split(':').next().unwrap_or("");
    Some(format!(
        "{}://{user}:(removed)@{}",
        &s[..scheme],
        &rest[at + 1..]
    ))
}

/// The newest `.tlog` in `dir` (one level of subfolders too).
fn newest_tlog(dir: &Path) -> Option<PathBuf> {
    let mut best: Option<(SystemTime, PathBuf)> = None;
    let mut visit = |p: PathBuf| {
        if p.extension().is_some_and(|e| e == "tlog") {
            if let Ok(t) = p.metadata().and_then(|m| m.modified()) {
                if best.as_ref().is_none_or(|(b, _)| t > *b) {
                    best = Some((t, p));
                }
            }
        }
    };
    for e in fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        if p.is_dir() {
            for e in fs::read_dir(&p).into_iter().flatten().flatten() {
                visit(e.path());
            }
        } else {
            visit(p);
        }
    }
    best.map(|(_, p)| p)
}

fn add_file<W: Write + io::Seek>(
    zip: &mut zip::ZipWriter<W>,
    name: &str,
    path: &Path,
) -> io::Result<()> {
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .large_file(path.metadata().map(|m| m.len()).unwrap_or(0) > u32::MAX as u64);
    zip.start_file(name, opts).map_err(io::Error::other)?;
    io::copy(&mut File::open(path)?, zip)?;
    Ok(())
}

fn add_text<W: Write + io::Seek>(
    zip: &mut zip::ZipWriter<W>,
    name: &str,
    text: &str,
) -> io::Result<()> {
    let opts = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    zip.start_file(name, opts).map_err(io::Error::other)?;
    zip.write_all(text.as_bytes())
}

/// Write the bundle to `dest`. Returns the file names it holds.
pub(crate) fn write_bundle(
    dest: &Path,
    diagnostics: &str,
    settings: Option<serde_json::Value>,
    tlog: Option<&Path>,
) -> io::Result<Vec<String>> {
    let mut names = Vec::new();
    let mut zip = zip::ZipWriter::new(File::create(dest)?);
    add_text(&mut zip, "diagnostics.txt", diagnostics)?;
    names.push("diagnostics.txt".into());
    if let Some(mut s) = settings {
        redact(&mut s);
        let text = serde_json::to_string_pretty(&s).unwrap_or_default();
        add_text(&mut zip, "settings.json", &text)?;
        names.push("settings.json".into());
    }
    if let Some(d) = dirs() {
        log::logger().flush();
        for i in 0..=LOG_KEEP {
            let p = if i == 0 {
                d.logs.join(LOG_NAME)
            } else {
                d.logs.join(LOG_NAME).with_extension(format!("{i}.log"))
            };
            if p.exists() {
                let name = format!("logs/{}", p.file_name().unwrap().to_string_lossy());
                add_file(&mut zip, &name, &p)?;
                names.push(name);
            }
        }
        for p in crash_files(&d.crashes) {
            let name = format!("crashes/{}", p.file_name().unwrap().to_string_lossy());
            add_file(&mut zip, &name, &p)?;
            names.push(name);
        }
    }
    if let Some(p) = tlog {
        let name = format!(
            "flight/{}",
            p.file_name().unwrap_or_default().to_string_lossy()
        );
        add_file(&mut zip, &name, p)?;
        names.push(name);
        let ops = p.with_extension("ops.jsonl");
        if ops.exists() {
            let name = format!("flight/{}", ops.file_name().unwrap().to_string_lossy());
            add_file(&mut zip, &name, &ops)?;
            names.push(name);
        }
    }
    zip.finish().map_err(io::Error::other)?;
    Ok(names)
}

/// Ask where to save, then write the support bundle there. `None` if cancelled.
#[tauri::command]
pub async fn diag_save_bundle(
    state: State<'_, AppState>,
    diagnostics: String,
    settings: Option<serde_json::Value>,
    include_flight: bool,
) -> CmdResult<Option<String>> {
    let (_, file_stamp) = stamp(SystemTime::now());
    let Some(dest) = rfd::AsyncFileDialog::new()
        .set_file_name(format!("mavcraft-support-{file_stamp}.zip"))
        .add_filter("Zip", &["zip"])
        .save_file()
        .await
    else {
        return Ok(None);
    };
    let dest = dest.path().to_path_buf();
    let tlog = include_flight
        .then(|| state.gcs.log_dir())
        .flatten()
        .and_then(|d| newest_tlog(&d));
    tauri::async_runtime::spawn_blocking(move || {
        write_bundle(&dest, &diagnostics, settings, tlog.as_deref())
            .map(|_| Some(dest.to_string_lossy().into_owned()))
    })
    .await
    .map_err(io_err)?
    .map_err(io_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secrets_and_url_passwords() {
        let mut v = serde_json::json!({
            "theme": "dark",
            "mapApiKey": "abc123",
            "store": { "token": "t" },
            "cameras": ["rtsp://admin:hunter2@10.0.0.5:554/stream", "udp://0.0.0.0:5600"],
            "keyboard": { "layout": "us" }
        });
        redact(&mut v);
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["mapApiKey"], "(removed)");
        assert_eq!(v["store"]["token"], "(removed)");
        assert_eq!(
            v["cameras"][0],
            "rtsp://admin:(removed)@10.0.0.5:554/stream"
        );
        assert_eq!(v["cameras"][1], "udp://0.0.0.0:5600");
        // An object under a "key"-like name is walked, not replaced.
        assert_eq!(v["keyboard"]["layout"], "us");
    }

    #[test]
    fn bundle_holds_diagnostics_settings_and_flight() {
        let dir = std::env::temp_dir().join(format!("mavcraft-bundle-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let tlog = dir.join("flight.tlog");
        fs::write(&tlog, b"tlog").unwrap();
        fs::write(dir.join("flight.ops.jsonl"), b"{}").unwrap();
        let dest = dir.join("b.zip");
        let names = write_bundle(
            &dest,
            "hello",
            Some(serde_json::json!({ "token": "x" })),
            Some(&tlog),
        )
        .unwrap();
        assert!(names.contains(&"diagnostics.txt".to_string()));
        assert!(names.contains(&"settings.json".to_string()));
        assert!(names.contains(&"flight/flight.tlog".to_string()));
        assert!(names.contains(&"flight/flight.ops.jsonl".to_string()));
        let mut z = zip::ZipArchive::new(File::open(&dest).unwrap()).unwrap();
        let mut s = String::new();
        io::Read::read_to_string(&mut z.by_name("settings.json").unwrap(), &mut s).unwrap();
        assert!(s.contains("(removed)") && !s.contains("\"x\""));
        assert_eq!(newest_tlog(&dir), Some(tlog));
        fs::remove_dir_all(&dir).unwrap();
    }
}
