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

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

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

/// Lines kept in memory for the Help drawer's log view and the counters.
const RECENT_KEEP: usize = 500;
/// File in the log folder that turns detailed (debug) logging on at start.
const VERBOSE_FLAG: &str = "verbose";
/// UI lines allowed per `UI_WINDOW`; more are counted and dropped.
const UI_BURST: u32 = 40;
const UI_WINDOW: Duration = Duration::from_secs(10);

static LOGGER: OnceLock<&'static FileLogger> = OnceLock::new();
static STARTED: OnceLock<Instant> = OnceLock::new();

struct FileLogger {
    /// `RUST_LOG`, when set: wins over the user's choice.
    forced: Option<log::LevelFilter>,
    /// Detailed logging: debug lines from the app's own code.
    verbose: AtomicBool,
    file: Mutex<Option<(File, u64)>>,
    path: PathBuf,
    recent: Mutex<VecDeque<String>>,
    warnings: AtomicU32,
    errors: AtomicU32,
    /// UI rate limit: window start, lines in it, lines dropped.
    ui: Mutex<(Instant, u32, u32)>,
}

impl FileLogger {
    fn own_level(&self) -> log::LevelFilter {
        self.forced
            .unwrap_or(if self.verbose.load(Ordering::Relaxed) {
                log::LevelFilter::Debug
            } else {
                log::LevelFilter::Info
            })
    }

    fn max_level(&self) -> log::LevelFilter {
        self.own_level().max(log::LevelFilter::Warn)
    }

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

/// The app's own code (any `mavcraft*` crate, the UI's `app` lines).
fn is_own(target: &str) -> bool {
    target.starts_with("mavcraft") || target == "app" || target.starts_with("app::")
}

impl log::Log for FileLogger {
    fn enabled(&self, m: &log::Metadata) -> bool {
        if is_own(m.target()) {
            m.level() <= self.own_level()
        } else {
            // Dependencies are noisy at info; keep theirs to warnings.
            m.level() <= log::Level::Warn
        }
    }

    fn log(&self, r: &log::Record) {
        if !self.enabled(r.metadata()) {
            return;
        }
        let (when, _) = stamp(SystemTime::now());
        let text = scrub(&r.args().to_string());
        let line = format!("{when} {:<5} {}: {text}\n", r.level(), r.target());
        match r.level() {
            log::Level::Error => {
                self.errors.fetch_add(1, Ordering::Relaxed);
            }
            log::Level::Warn => {
                self.warnings.fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
        if cfg!(debug_assertions) {
            eprint!("{line}");
        }
        {
            let mut recent = self.recent.lock().unwrap_or_else(|e| e.into_inner());
            if recent.len() >= RECENT_KEEP {
                recent.pop_front();
            }
            recent.push_back(line.trim_end().to_string());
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
/// `RUST_LOG=debug` (or trace, warn...) overrides the Detailed logging switch.
pub fn init(app: &AppHandle) {
    let _ = STARTED.set(Instant::now());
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
    let forced = std::env::var("RUST_LOG").ok().and_then(|v| v.parse().ok());
    let logger: &'static FileLogger = Box::leak(Box::new(FileLogger {
        forced,
        verbose: AtomicBool::new(d.logs.join(VERBOSE_FLAG).exists()),
        file: Mutex::new(file),
        path,
        recent: Mutex::new(VecDeque::with_capacity(RECENT_KEEP)),
        warnings: AtomicU32::new(0),
        errors: AtomicU32::new(0),
        ui: Mutex::new((Instant::now(), 0, 0)),
    }));
    if log::set_logger(logger).is_ok() {
        log::set_max_level(logger.max_level());
        let _ = LOGGER.set(logger);
    }
    let _ = DIRS.set(d);
    install_panic_hook();
    log::info!(
        "{} {} ({}) starting on {} {} ({}), log level {}",
        app.package_info().name,
        env!("CARGO_PKG_VERSION"),
        env!("MAVCRAFT_GIT_HASH"),
        std::env::consts::OS,
        std::env::consts::ARCH,
        os_release(),
        LOGGER
            .get()
            .map(|l| l.own_level().to_string())
            .unwrap_or_default(),
    );
}

/// Turn detailed logging on or off. Kept across restarts.
#[tauri::command]
pub fn diag_set_verbose(on: bool) {
    let Some(l) = LOGGER.get() else { return };
    l.verbose.store(on, Ordering::Relaxed);
    log::set_max_level(l.max_level());
    if let Some(d) = dirs() {
        let flag = d.logs.join(VERBOSE_FLAG);
        let _ = if on {
            fs::write(flag, b"")
        } else {
            fs::remove_file(flag)
        };
    }
    log::info!("detailed logging {}", if on { "on" } else { "off" });
}

/// Save the whole app log file where the user picks, starting in `dir`. Every
/// line is scrubbed again, as in the support bundle: lines written by an older
/// version may predate scrubbing. Returns the file written, or None when
/// cancelled.
#[tauri::command]
pub async fn diag_export_log(dir: Option<String>) -> CmdResult<Option<String>> {
    let Some(d) = dirs() else {
        return Ok(None);
    };
    let (_, file_stamp) = stamp(SystemTime::now());
    let mut dlg = crate::dialog::AsyncFileDialog::new()
        .set_file_name(format!("mavcraft-{file_stamp}.log"))
        .add_filter("Log", &["log", "txt"]);
    if let Some(dir) = dir.filter(|p| Path::new(p).is_dir()) {
        dlg = dlg.set_directory(dir);
    }
    let Some(dest) = dlg.save_file().await else {
        return Ok(None);
    };
    let dest = dest.path().to_path_buf();
    let src = d.logs.join(LOG_NAME);
    log::logger().flush();
    tauri::async_runtime::spawn_blocking(move || {
        let raw = fs::read(&src)?;
        let text = String::from_utf8_lossy(&raw);
        let mut out = String::with_capacity(text.len());
        for line in text.lines() {
            out.push_str(&scrub(line));
            out.push('\n');
        }
        fs::write(&dest, out).map(|_| Some(dest.to_string_lossy().into_owned()))
    })
    .await
    .map_err(io_err)?
    .map_err(io_err)
}

/// The newest app log lines, oldest first.
#[tauri::command]
pub fn diag_recent(limit: Option<usize>) -> Vec<String> {
    let Some(l) = LOGGER.get() else {
        return Vec::new();
    };
    let recent = l.recent.lock().unwrap_or_else(|e| e.into_inner());
    let n = limit.unwrap_or(RECENT_KEEP).min(recent.len());
    recent.iter().skip(recent.len() - n).cloned().collect()
}

/// A line from the UI (video player, map, gadgets) for the app log.
/// `area` becomes the target `app::<area>`. Rate limited, so a UI loop that
/// logs every frame can't fill the disk.
#[tauri::command]
pub fn diag_log(level: String, area: String, message: String) {
    let level = match level.as_str() {
        "error" => log::Level::Error,
        "warn" => log::Level::Warn,
        "info" => log::Level::Info,
        _ => log::Level::Debug,
    };
    let area: String = area
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(24)
        .collect();
    let target = format!("app::{}", if area.is_empty() { "ui" } else { &area });
    if !log::log_enabled!(target: &target, level) {
        return;
    }
    if let Some(l) = LOGGER.get() {
        let mut ui = l.ui.lock().unwrap_or_else(|e| e.into_inner());
        if ui.0.elapsed() > UI_WINDOW {
            let dropped = ui.2;
            *ui = (Instant::now(), 0, 0);
            if dropped > 0 {
                drop(ui);
                log::warn!(target: "app::ui", "{dropped} UI log line(s) dropped (too many)");
                ui = l.ui.lock().unwrap_or_else(|e| e.into_inner());
            }
        }
        if ui.1 >= UI_BURST {
            ui.2 += 1;
            return;
        }
        ui.1 += 1;
    }
    let message: String = message.chars().take(4000).collect();
    log::log!(target: &target, level, "{message}");
}

// ------------------------------------------------------------------ scrubbing

/// Remove secrets from free text (log lines, status text): passwords in URLs
/// (`rtsp://user:pass@host`) and `password=`/`token=`-style values.
pub(crate) fn scrub(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    // URLs with a password in their userinfo.
    while let Some(i) = rest.find("://") {
        let (head, tail) = rest.split_at(i + 3);
        out.push_str(head);
        let end = tail
            .find(|c: char| c.is_whitespace() || c == '/' || c == '"' || c == '\'')
            .unwrap_or(tail.len());
        let authority = &tail[..end];
        match authority.rfind('@') {
            Some(at) if authority[..at].contains(':') => {
                let user = authority[..at].split(':').next().unwrap_or("");
                out.push_str(user);
                out.push_str(":(removed)");
                out.push_str(&authority[at..]);
            }
            _ => out.push_str(authority),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    scrub_pairs(&out)
}

/// `password=hunter2` / `token: abc` / `"token":"abc"` → `password=(removed)`.
fn scrub_pairs(text: &str) -> String {
    const KEYS: [&str; 9] = [
        "password",
        "passphrase",
        "passwd",
        "pass",
        "pwd",
        "token",
        "secret",
        "apikey",
        // Only as `key=`, as in a web address: "key: value" is said about
        // much that isn't secret.
        "key",
    ];
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let hit = KEYS.iter().find_map(|k| {
            let after = i + k.len();
            if !lower[i..].starts_with(k) {
                return None;
            }
            // Whole word only: "tokens" is not "token".
            let before_ok = i == 0 || !lower.as_bytes()[i - 1].is_ascii_alphanumeric();
            // JSON has a quote after the name, and any white space around
            // the colon.
            let quote = usize::from(text[after..].starts_with('"'));
            let sep = text[after + quote..]
                .char_indices()
                .find(|(_, c)| !c.is_whitespace())
                .filter(|(_, c)| *c == '=' || (*c == ':' && *k != "key"))?;
            before_ok.then_some(after + quote + sep.0 + 1)
        });
        match hit {
            Some(value_at) => {
                out.push_str(&text[i..value_at]);
                let v = &text[value_at..];
                let mut lead = v.len() - v.trim_start().len();
                // A quoted value ends at its quote (not at an escaped one),
                // whatever is in it.
                let quoted = v[lead..].starts_with('"');
                lead += usize::from(quoted);
                let body = &v[lead..];
                let mut escaped = false;
                let end = body
                    .find(|c: char| {
                        if quoted && (escaped || c == '\\') {
                            escaped = !escaped;
                            return false;
                        }
                        c == '"' || !quoted && (c.is_whitespace() || matches!(c, '&' | ',' | ';'))
                    })
                    .unwrap_or(body.len());
                out.push_str(&v[..lead]);
                if end > 0 {
                    out.push_str("(removed)");
                }
                i = value_at + lead + end;
            }
            None => {
                let c = text[i..].chars().next().unwrap();
                out.push(c);
                i += c.len_utf8();
            }
        }
    }
    out
}

/// The OS name and version, e.g. "Ubuntu 24.04.1 LTS", "macOS 15.2",
/// "Microsoft Windows [Version 10.0.26100]". Best effort.
fn os_release() -> String {
    #[cfg(target_os = "linux")]
    {
        let text = fs::read_to_string("/etc/os-release").unwrap_or_default();
        text.lines()
            .find_map(|l| l.strip_prefix("PRETTY_NAME="))
            .map(|v| v.trim_matches('"').to_string())
            .unwrap_or_else(|| "Linux".into())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .map(|o| format!("macOS {}", String::from_utf8_lossy(&o.stdout).trim()))
            .unwrap_or_else(|| "macOS".into())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("cmd")
            .args(["/C", "ver"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Windows".into())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        std::env::consts::OS.to_string()
    }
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
    /// Detailed (debug) logging is on.
    verbose: bool,
    /// `RUST_LOG` sets the level, so the switch does nothing.
    forced: bool,
    /// Warnings and errors logged since the app started.
    warnings: u32,
    errors: u32,
}

#[tauri::command]
pub fn diag_status() -> DiagStatus {
    let Some(d) = dirs() else {
        return DiagStatus {
            log_dir: None,
            crashes: 0,
            unseen_crash: false,
            verbose: false,
            forced: false,
            warnings: 0,
            errors: 0,
        };
    };
    let l = LOGGER.get();
    DiagStatus {
        log_dir: Some(d.logs.to_string_lossy().into_owned()),
        crashes: crash_files(&d.crashes).len(),
        unseen_crash: d.crashes.join(UNSEEN).exists(),
        verbose: l.is_some_and(|l| l.verbose.load(Ordering::Relaxed)),
        forced: l.is_some_and(|l| l.forced.is_some()),
        warnings: l.map_or(0, |l| l.warnings.load(Ordering::Relaxed)),
        errors: l.map_or(0, |l| l.errors.load(Ordering::Relaxed)),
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
    log::error!(target: "app::ui", "{message}\n{stack}");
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
        "passphrase",
        "private",
        "cert",
    ]
    .iter()
    .any(|s| k.contains(s))
}

/// A name for a whole set of secrets, such as `mapTokens: { mapbox, esri }`.
/// "key" alone isn't enough here: `keyboard` and `hotkeys` hold plain settings.
fn is_secret_group(k: &str) -> bool {
    let k = k.to_ascii_lowercase();
    [
        "token",
        "password",
        "passwd",
        "passphrase",
        "secret",
        "credential",
        "apikey",
        "api_key",
    ]
    .iter()
    .any(|s| k.contains(s))
}

/// Replace every value in a set of secrets. An empty one stays, to show that
/// nothing is set.
fn remove_all(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::Object(m) => m.values_mut().for_each(remove_all),
        serde_json::Value::Array(a) => a.iter_mut().for_each(remove_all),
        serde_json::Value::String(s) if s.is_empty() => {}
        serde_json::Value::String(_) | serde_json::Value::Number(_) => {
            *v = serde_json::Value::String("(removed)".into());
        }
        _ => {}
    }
}

/// Replace secrets in settings JSON, and passwords in URLs (`rtsp://user:pass@`).
pub(crate) fn redact(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::Object(m) => {
            for (k, val) in m.iter_mut() {
                if is_secret_key(k) && (val.is_string() || val.is_number()) {
                    *val = serde_json::Value::String("(removed)".into());
                } else if is_secret_group(k) {
                    remove_all(val);
                } else {
                    redact(val);
                }
            }
        }
        serde_json::Value::Array(a) => a.iter_mut().for_each(redact),
        serde_json::Value::String(s) => *s = scrub(s),
        _ => {}
    }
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
    system: &str,
    settings: Option<serde_json::Value>,
    tlog: Option<&Path>,
) -> io::Result<Vec<String>> {
    let mut names = Vec::new();
    let mut zip = zip::ZipWriter::new(File::create(dest)?);
    add_text(&mut zip, "diagnostics.txt", &scrub(diagnostics))?;
    names.push("diagnostics.txt".into());
    add_text(&mut zip, "system.txt", &scrub(system))?;
    names.push("system.txt".into());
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
                // Lines from before scrubbing existed are scrubbed now.
                let text = String::from_utf8_lossy(&fs::read(&p)?).into_owned();
                let clean: Vec<String> = text.lines().map(scrub).collect();
                add_text(&mut zip, &name, &(clean.join("\n") + "\n"))?;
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

/// What the core knows: version, OS, uptime, log level, links, vehicle, video.
fn system_info(state: &AppState) -> String {
    let g = &state.gcs;
    let uptime = STARTED.get().map(|t| t.elapsed().as_secs()).unwrap_or(0);
    let l = LOGGER.get();
    let mut out = vec![
        format!(
            "Version: {} ({})",
            env!("CARGO_PKG_VERSION"),
            env!("MAVCRAFT_GIT_HASH")
        ),
        format!(
            "OS: {} ({} {})",
            os_release(),
            std::env::consts::OS,
            std::env::consts::ARCH
        ),
        format!(
            "Running for: {}h {:02}m {:02}s",
            uptime / 3600,
            uptime / 60 % 60,
            uptime % 60
        ),
        format!(
            "Log level: {}{}",
            l.map(|l| l.own_level().to_string()).unwrap_or_default(),
            if l.is_some_and(|l| l.forced.is_some()) {
                " (RUST_LOG)"
            } else {
                ""
            }
        ),
        format!(
            "Warnings / errors since start: {} / {}",
            l.map_or(0, |l| l.warnings.load(Ordering::Relaxed)),
            l.map_or(0, |l| l.errors.load(Ordering::Relaxed))
        ),
        String::new(),
        format!("Connected: {}", g.is_connected()),
        format!("Reconnecting: {}", g.is_reconnecting()),
        format!("Replaying a log: {}", g.is_replaying()),
    ];
    for url in g.link_urls() {
        out.push(format!("Link: {url}"));
    }
    for r in g.radio_status() {
        out.push(format!("Radio on {}: {:?}", r.url, r.report));
    }
    let (sys, comp) = g.target();
    if sys != 0 {
        let t = g.telemetry();
        out.push(format!(
            "Vehicle: #{sys}:{comp} {:?} {:?}, mode {}, armed {}",
            g.firmware(),
            g.vehicle_class(),
            t.mode,
            t.armed
        ));
        out.push(format!("Parameters: {}", g.params().len()));
    } else {
        out.push("Vehicle: none".into());
    }
    out.push(format!(
        "Telemetry log folder: {}",
        g.log_dir()
            .map(|d| d.display().to_string())
            .unwrap_or_else(|| "off".into())
    ));
    out.push(format!(
        "Video streams running: {}",
        state.video.lock().map(|v| v.len()).unwrap_or(0)
    ));
    out.join("\n") + "\n"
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
    let Some(dest) = crate::dialog::AsyncFileDialog::new()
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
    let system = system_info(&state);
    log::info!("saving support bundle");
    tauri::async_runtime::spawn_blocking(move || {
        write_bundle(&dest, &diagnostics, &system, settings, tlog.as_deref())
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

    /// The map keys are in one object, named after the map service: the
    /// names in it say nothing about a secret.
    #[test]
    fn redacts_every_value_in_a_set_of_secrets() {
        let mut v = serde_json::json!({
            "mavcraft.settings": {
                "mapTokens": { "mapbox": "pk.abc", "esri": "AAPK1", "maptiler": "" },
                "hotkeys": { "arm": "Ctrl+A" },
            },
            "tokens": ["one", { "two": 2 }],
        });
        redact(&mut v);
        let s = &v["mavcraft.settings"];
        assert_eq!(s["mapTokens"]["mapbox"], "(removed)");
        assert_eq!(s["mapTokens"]["esri"], "(removed)");
        assert_eq!(s["mapTokens"]["maptiler"], "");
        assert_eq!(s["hotkeys"]["arm"], "Ctrl+A");
        assert_eq!(
            v["tokens"],
            serde_json::json!(["(removed)", { "two": "(removed)" }])
        );
    }

    #[test]
    fn scrubs_passwords_from_log_lines() {
        assert_eq!(
            scrub("video rtsp://admin:hunter2@10.0.0.5:554/live stalled"),
            "video rtsp://admin:(removed)@10.0.0.5:554/live stalled"
        );
        // No password: unchanged.
        let plain = "opened udp://0.0.0.0:14550 and tcp://user@host:5760/x";
        assert_eq!(scrub(plain), plain);
        assert_eq!(
            scrub("ntrip caster.example:2101 password=s3cret&mount=X token: abc"),
            "ntrip caster.example:2101 password=(removed)&mount=X token: (removed)"
        );
        // Whole words only.
        assert_eq!(scrub("tokens=3 passwords:"), "tokens=3 passwords:");
        // Cameras and streams that take them in the address.
        assert_eq!(
            scrub("video rtsp://10.0.0.5/live?user=admin&pass=hunter2 stalled"),
            "video rtsp://10.0.0.5/live?user=admin&pass=(removed) stalled"
        );
        assert_eq!(
            scrub("srt://x.example:4201?passphrase=hunter2hunter2&latency=200"),
            "srt://x.example:4201?passphrase=(removed)&latency=200"
        );
        assert_eq!(
            scrub("GET https://tiles.example/1/2/3?key=AbC123 failed"),
            "GET https://tiles.example/1/2/3?key=(removed) failed"
        );
        // Said about things that aren't secret.
        let plain = "unknown key: roll; pass 2 of 3, 5 passed";
        assert_eq!(scrub(plain), plain);
        // JSON, with a quoted value that has a space and a comma in it.
        assert_eq!(
            scrub(r#"{"password":"my pass, word","token": "abc","n":1}"#),
            r#"{"password":"(removed)","token": "(removed)","n":1}"#
        );
        for (from, to) in [
            ("{\"password\":\t\"tab\"}", "{\"password\":\t\"(removed)\"}"),
            ("{\"password\"\t:\"tab\"}", "{\"password\"\t:\"(removed)\"}"),
            // Escaped quotes and backslashes.
            (
                r#"{"password":"pre\"suf fix","n":1}"#,
                r#"{"password":"(removed)","n":1}"#,
            ),
            (
                r#"{"password":"pre\\","n":"x"}"#,
                r#"{"password":"(removed)","n":"x"}"#,
            ),
        ] {
            assert_eq!(scrub(from), to);
        }
        // Several URLs, non-ASCII around them.
        assert_eq!(
            scrub("é http://a:b@x/ y https://c:d@z"),
            "é http://a:(removed)@x/ y https://c:(removed)@z"
        );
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
            "system",
            Some(serde_json::json!({ "token": "x" })),
            Some(&tlog),
        )
        .unwrap();
        assert!(names.contains(&"diagnostics.txt".to_string()));
        assert!(names.contains(&"system.txt".to_string()));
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
