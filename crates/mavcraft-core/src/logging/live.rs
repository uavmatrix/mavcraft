//! The always-on log of the live link. A log starts with the first frame
//! received after a link opens, so listening on a port with nothing on it
//! leaves no empty files behind.

use std::path::{Path, PathBuf};

use serde::Serialize;

use super::export::telemetry_csv;
use super::oplog::{ops_path, OpEntry, OpWriter};
use super::tlog::{Tlog, TlogWriter};
use super::{new_log_path, now_us};

/// How logs are kept. Set from the app settings.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LogOptions {
    /// Finish the log at each disarm, so every flight is its own file.
    pub after_flight: bool,
    /// Keep logs of sessions where the vehicle never armed. Off deletes them.
    pub keep_unarmed: bool,
    /// Also write a CSV of the telemetry next to each `.tlog`.
    pub csv: bool,
    /// Delete `.tlog`s (and their side files) older than this many days. 0 keeps them.
    pub max_age_days: u32,
}

struct Session {
    tlog: TlogWriter,
    ops: Option<OpWriter>,
    start_us: u64,
    /// The vehicle was armed at some point during this log.
    armed_seen: bool,
    /// Armed right now, to spot the disarm that ends a flight.
    armed: bool,
}

/// What the logger is doing, for the UI.
#[derive(Debug, Clone, Serialize, Default)]
pub struct LogStatus {
    pub enabled: bool,
    pub dir: Option<String>,
    /// The `.tlog` being written, if any.
    pub path: Option<String>,
    pub bytes: u64,
    pub start_us: u64,
    /// Why the last log could not be started or written (disk full, folder gone).
    /// Cleared when a log starts again.
    pub error: Option<String>,
    /// Space left for logs in the log folder, in bytes, when it can be read.
    pub free_bytes: Option<u64>,
}

pub struct LiveLog {
    enabled: bool,
    dir: Option<PathBuf>,
    opts: LogOptions,
    session: Option<Session>,
    /// Operator entries from before the first frame (the link opening).
    pending: Vec<OpEntry>,
    /// Recent entries of the current log, for the UI.
    recent: Vec<OpEntry>,
    /// Last start or write failure, for the UI.
    error: Option<String>,
}

impl Default for LiveLog {
    fn default() -> Self {
        Self {
            enabled: true,
            dir: None,
            opts: LogOptions {
                after_flight: true,
                keep_unarmed: false,
                csv: false,
                max_age_days: 0,
            },
            session: None,
            pending: Vec::new(),
            recent: Vec::new(),
            error: None,
        }
    }
}

impl LiveLog {
    /// Turn logging on or off, set the folder and the keep options.
    /// Options apply from the next log written or closed.
    pub fn configure(&mut self, enabled: bool, dir: Option<PathBuf>, opts: LogOptions) {
        self.enabled = enabled;
        self.opts = opts;
        // Turning logging on (again) is a fresh start.
        if enabled {
            self.error = None;
        }
        if dir.is_some() {
            self.dir = dir;
        }
        if !enabled {
            self.close();
        }
        self.prune();
    }

    /// Delete logs older than `max_age_days`, never the one being written.
    fn prune(&self) {
        let (Some(dir), days) = (&self.dir, self.opts.max_age_days) else {
            return;
        };
        if days == 0 {
            return;
        }
        let current = self.session.as_ref().map(|s| s.tlog.path().to_path_buf());
        let n = prune_old(dir, days, current.as_deref());
        if n > 0 {
            log::info!("deleted {n} telemetry logs older than {days} days");
        }
    }

    pub fn dir(&self) -> Option<&Path> {
        self.dir.as_deref()
    }

    /// A frame from the vehicle. Returns the new log's path when this frame
    /// started one.
    pub fn on_rx(&mut self, raw: &[u8]) -> Option<PathBuf> {
        let t = now_us();
        let mut started = None;
        if self.session.is_none() && self.enabled {
            started = self.start(t);
        }
        self.write(t, raw);
        started
    }

    /// A frame we sent. Only logged inside a running log.
    pub fn on_tx(&mut self, raw: &[u8]) {
        if self.session.is_some() {
            self.write(now_us(), raw);
        }
    }

    fn start(&mut self, t: u64) -> Option<PathBuf> {
        let dir = self.dir.clone()?;
        let path = new_log_path(&dir, t);
        match TlogWriter::create(&path) {
            Ok(tlog) => {
                let ops = OpWriter::open(&ops_path(&path)).ok();
                self.session = Some(Session {
                    tlog,
                    ops,
                    start_us: t,
                    armed_seen: false,
                    armed: false,
                });
                self.recent.clear();
                self.error = None;
                for e in std::mem::take(&mut self.pending) {
                    self.op(e);
                }
                Some(path)
            }
            Err(e) => {
                log::warn!("telemetry log: {e}");
                self.error = Some(e.to_string());
                self.enabled = false;
                None
            }
        }
    }

    fn write(&mut self, t: u64, raw: &[u8]) {
        if let Some(s) = &mut self.session {
            if let Err(e) = s.tlog.write(t, raw) {
                // Disk full or unplugged: stop rather than fail every frame.
                log::warn!("telemetry log {}: {e}", s.tlog.path().display());
                self.error = Some(e.to_string());
                self.session = None;
            }
        }
    }

    /// Record an operator entry in the current log.
    pub fn op(&mut self, e: OpEntry) {
        match &mut self.session {
            Some(s) => {
                if let Some(w) = &mut s.ops {
                    let _ = w.write(&e);
                }
                if self.recent.len() >= 500 {
                    self.recent.drain(..100);
                }
                self.recent.push(e);
            }
            None if self.enabled && self.pending.len() < 50 => self.pending.push(e),
            None => {}
        }
    }

    /// Entries of the current log so far.
    pub fn recent(&self) -> Vec<OpEntry> {
        self.recent.clone()
    }

    /// The vehicle's armed state, from each heartbeat. A disarm ends the
    /// flight: with "after each flight" on, the log is finished there.
    pub fn on_armed(&mut self, armed: bool) {
        let Some(s) = &mut self.session else { return };
        let was = s.armed;
        s.armed = armed;
        s.armed_seen |= armed;
        if was && !armed && self.opts.after_flight {
            self.close();
        }
    }

    /// Finish the current log. Returns its path, or `None` when the log was
    /// deleted because the vehicle never armed and unarmed logs are not kept.
    pub fn close(&mut self) -> Option<PathBuf> {
        self.pending.clear();
        let s = self.session.take()?;
        let Session {
            mut tlog,
            ops,
            armed_seen,
            ..
        } = s;
        let _ = tlog.flush();
        let path = tlog.path().to_path_buf();
        drop(ops);
        if !armed_seen && !self.opts.keep_unarmed {
            drop(tlog);
            let _ = std::fs::remove_file(&path);
            let _ = std::fs::remove_file(ops_path(&path));
            return None;
        }
        drop(tlog);
        if self.opts.csv {
            write_csv(&path);
        }
        self.prune();
        Some(path)
    }

    pub fn flush(&mut self) {
        if let Some(s) = &mut self.session {
            let _ = s.tlog.flush();
        }
    }

    pub fn status(&self) -> LogStatus {
        LogStatus {
            enabled: self.enabled,
            dir: self.dir.as_ref().map(|d| d.display().to_string()),
            path: self
                .session
                .as_ref()
                .map(|s| s.tlog.path().display().to_string()),
            bytes: self.session.as_ref().map(|s| s.tlog.bytes()).unwrap_or(0),
            start_us: self.session.as_ref().map(|s| s.start_us).unwrap_or(0),
            error: self.error.clone(),
            free_bytes: self
                .dir
                .as_deref()
                .and_then(|d| fs4::available_space(d).ok()),
        }
    }
}

/// Delete the `.tlog`s in `dir` last written more than `days` days ago, with
/// their operator log and CSV. Returns how many logs went.
pub fn prune_old(dir: &Path, days: u32, keep: Option<&Path>) -> usize {
    if days == 0 {
        return 0;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let max = std::time::Duration::from_secs(u64::from(days) * 86_400);
    let now = std::time::SystemTime::now();
    let mut n = 0;
    for p in rd.filter_map(Result::ok).map(|e| e.path()) {
        if !p
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("tlog"))
            || Some(p.as_path()) == keep
        {
            continue;
        }
        let old = std::fs::metadata(&p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > max);
        if old && std::fs::remove_file(&p).is_ok() {
            let _ = std::fs::remove_file(ops_path(&p));
            let _ = std::fs::remove_file(p.with_extension("csv"));
            n += 1;
        }
    }
    n
}

/// Write `<log>.csv` next to a finished `.tlog`. Failures are logged, not fatal.
fn write_csv(tlog: &Path) {
    let csv = tlog.with_extension("csv");
    let result = Tlog::open(tlog).map_err(|e| e.to_string()).and_then(|log| {
        let file = std::fs::File::create(&csv).map_err(|e| e.to_string())?;
        let mut out = std::io::BufWriter::new(file);
        telemetry_csv(&log, &mut out).map_err(|e| e.to_string())
    });
    if let Err(e) = result {
        log::warn!("csv log {}: {e}", csv.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("mavcraft-live-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn unarmed_log_is_deleted_by_default() {
        let dir = tmp("unarmed");
        let mut live = LiveLog::default();
        live.configure(true, Some(dir.clone()), LogOptions::default());
        let path = live.on_rx(&[0xFE, 0x00, 0x00]).expect("log started");
        assert!(path.exists());
        assert!(live.close().is_none());
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn old_logs_are_deleted_new_ones_kept() {
        let dir = tmp("prune");
        let old = dir.join("old.tlog");
        let new = dir.join("new.tlog");
        let bin = dir.join("00000001.BIN");
        for p in [&old, &new, &bin, &ops_path(&old)] {
            std::fs::write(p, b"x").unwrap();
        }
        let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(40 * 86_400);
        for p in [&old, &bin] {
            std::fs::File::options()
                .write(true)
                .open(p)
                .unwrap()
                .set_modified(long_ago)
                .unwrap();
        }
        assert_eq!(prune_old(&dir, 30, None), 1);
        assert!(!old.exists() && !ops_path(&old).exists());
        assert!(new.exists());
        // Onboard logs are the user's to manage.
        assert!(bin.exists());
        assert_eq!(prune_old(&dir, 0, None), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_log_that_cannot_start_reports_why() {
        // A folder that cannot be created: its parent is a file.
        let blocker = tmp("blocked").join("file");
        std::fs::write(&blocker, b"x").unwrap();
        let dir = blocker.join("logs");
        let mut live = LiveLog::default();
        live.configure(true, Some(dir.clone()), LogOptions::default());
        assert!(live.on_rx(&[0xFE, 0x00, 0x00]).is_none());
        let st = live.status();
        assert!(!st.enabled);
        assert!(st.error.is_some());
        // Turning logging back on clears it.
        live.configure(true, None, LogOptions::default());
        assert!(live.status().error.is_none());
    }

    #[test]
    fn status_reports_free_space() {
        let dir = tmp("free");
        let mut live = LiveLog::default();
        live.configure(true, Some(dir.clone()), LogOptions::default());
        assert!(live.status().free_bytes.is_some_and(|b| b > 0));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn keep_unarmed_keeps_the_log() {
        let dir = tmp("keep");
        let mut live = LiveLog::default();
        let opts = LogOptions {
            keep_unarmed: true,
            ..LogOptions::default()
        };
        live.configure(true, Some(dir.clone()), opts);
        let path = live.on_rx(&[0xFE, 0x00, 0x00]).expect("log started");
        assert_eq!(live.close(), Some(path.clone()));
        assert!(path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn disarm_ends_a_flight_when_after_flight_is_on() {
        let dir = tmp("flight");
        let mut live = LiveLog::default();
        let opts = LogOptions {
            after_flight: true,
            keep_unarmed: true,
            csv: false,
            max_age_days: 0,
        };
        live.configure(true, Some(dir.clone()), opts);
        let first = live.on_rx(&[0xFE, 0x00, 0x00]).expect("first log");
        live.on_armed(true);
        live.on_armed(false);
        assert!(live.status().path.is_none(), "disarm closes the flight");
        let second = live.on_rx(&[0xFE, 0x00, 0x00]).expect("next log");
        assert_ne!(first, second);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
