//! The always-on log of the live link. A log starts with the first frame
//! received after a link opens, so listening on a port with nothing on it
//! leaves no empty files behind.

use std::path::{Path, PathBuf};

use serde::Serialize;

use super::oplog::{ops_path, OpEntry, OpWriter};
use super::tlog::TlogWriter;
use super::{new_log_path, now_us};

struct Session {
    tlog: TlogWriter,
    ops: Option<OpWriter>,
    start_us: u64,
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
}

pub struct LiveLog {
    enabled: bool,
    dir: Option<PathBuf>,
    session: Option<Session>,
    /// Operator entries from before the first frame (the link opening).
    pending: Vec<OpEntry>,
    /// Recent entries of the current log, for the UI.
    recent: Vec<OpEntry>,
}

impl Default for LiveLog {
    fn default() -> Self {
        Self {
            enabled: true,
            dir: None,
            session: None,
            pending: Vec::new(),
            recent: Vec::new(),
        }
    }
}

impl LiveLog {
    /// Turn logging on or off and set the folder. Applies from the next log.
    pub fn configure(&mut self, enabled: bool, dir: Option<PathBuf>) {
        self.enabled = enabled;
        if dir.is_some() {
            self.dir = dir;
        }
        if !enabled {
            self.close();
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
                });
                self.recent.clear();
                for e in std::mem::take(&mut self.pending) {
                    self.op(e);
                }
                Some(path)
            }
            Err(e) => {
                log::warn!("telemetry log: {e}");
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

    /// Finish the current log. Returns its path.
    pub fn close(&mut self) -> Option<PathBuf> {
        self.pending.clear();
        let mut s = self.session.take()?;
        let _ = s.tlog.flush();
        Some(s.tlog.path().to_path_buf())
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
        }
    }
}
