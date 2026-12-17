//! Flight logs read for the AI assistant: a digest of a whole log and closer
//! looks at fields, moments, events and parameters (the core's
//! `review::digest`). Read-only, from log files on this computer: nothing
//! here reaches a vehicle or the app's state, and only `.bin`, `.ulg` and
//! `.tlog` files are opened. `no_vehicle_access` below holds this in place.
//!
//! The last few logs stay open, so follow-up questions about the same flight
//! don't parse it again.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mavcraft_core::review::{digest, ReviewLog};
use serde::Deserialize;
use serde_json::Value;

use crate::{io_err, CmdError, CmdResult};

type Key = (PathBuf, u64, u128);

/// Logs opened for the assistant, newest last.
static OPEN: Mutex<Vec<(Key, Arc<ReviewLog>)>> = Mutex::new(Vec::new());
const KEEP: usize = 3;

fn bad(detail: impl std::fmt::Display) -> CmdError {
    CmdError {
        code: "aiLog".into(),
        detail: Some(detail.to_string()),
    }
}

/// Only flight log files: the assistant names a path, and nothing else may
/// be read through here.
fn is_log(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "bin" | "ulg" | "tlog"))
        .unwrap_or(false)
}

fn open(path: &str) -> CmdResult<Arc<ReviewLog>> {
    let p = PathBuf::from(path);
    if !is_log(&p) {
        return Err(bad("not a flight log (.bin, .ulg or .tlog)"));
    }
    let meta = std::fs::metadata(&p).map_err(io_err)?;
    if !meta.is_file() {
        return Err(bad("not a file"));
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_micros())
        .unwrap_or(0);
    let key = (p.clone(), meta.len(), modified);
    {
        let open = OPEN.lock().map_err(io_err)?;
        if let Some((_, l)) = open.iter().find(|(k, _)| *k == key) {
            return Ok(l.clone());
        }
    }
    let log = Arc::new(ReviewLog::open(&p).map_err(|e| bad(e.to_string()))?);
    let mut open = OPEN.lock().map_err(io_err)?;
    open.retain(|(k, _)| k.0 != p);
    open.push((key, log.clone()));
    let n = open.len();
    if n > KEEP {
        open.drain(..n - KEEP);
    }
    Ok(log)
}

async fn off_thread<T: Send + 'static>(
    f: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(io_err)?
}

/// The whole log summed up: modes, events with their meaning, report,
/// vital signs, how it ended. No positions.
#[tauri::command]
pub async fn ai_log_digest(path: String) -> CmdResult<Value> {
    off_thread(move || Ok(digest::digest(&*open(&path)?))).await
}

/// A closer look at an open log.
#[derive(Deserialize, Debug)]
#[serde(tag = "what", rename_all = "camelCase")]
pub enum Query {
    Fields {
        query: String,
    },
    Stats {
        message: String,
        field: String,
        t0: Option<f64>,
        t1: Option<f64>,
        #[serde(default)]
        armed: bool,
        points: Option<usize>,
    },
    Window {
        t: f64,
        before: Option<f64>,
        after: Option<f64>,
    },
    Events {
        t0: Option<f64>,
        t1: Option<f64>,
        #[serde(default)]
        query: String,
    },
    Params {
        query: String,
    },
}

#[tauri::command]
pub async fn ai_log_query(path: String, query: Query) -> CmdResult<Value> {
    off_thread(move || {
        let log = open(&path)?;
        Ok(match query {
            Query::Fields { query } => digest::find_fields(&log, &query),
            Query::Stats {
                message,
                field,
                t0,
                t1,
                armed,
                points,
            } => digest::field_stats(&log, &message, &field, t0, t1, armed, points.unwrap_or(24)),
            Query::Window { t, before, after } => {
                digest::window(&log, t, before.unwrap_or(10.0), after.unwrap_or(5.0))
            }
            Query::Events { t0, t1, query } => {
                digest::events(&log, t0.unwrap_or(0.0), t1.unwrap_or(f64::INFINITY), &query)
            }
            Query::Params { query } => digest::find_params(&log, &query),
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_log_files() {
        assert!(is_log(Path::new("/x/00000012.BIN")));
        assert!(is_log(Path::new("a.ulg")));
        assert!(is_log(Path::new("a.tlog")));
        assert!(!is_log(Path::new("/home/u/.ssh/id_rsa")));
        assert!(!is_log(Path::new("settings.json")));
        assert!(open("/etc/passwd").is_err());
    }

    #[test]
    fn no_vehicle_access() {
        let src = include_str!("ai_logs.rs");
        let code = src.split("#[cfg(test)]").next().unwrap();
        for word in [
            "mavlink",
            "Gcs",
            "AppState",
            "tauri::State",
            "set_param",
            "send_command",
            "crate::gcs",
            "crate::vehicle",
            "emit(",
            "std::fs::write",
            "remove_file",
        ] {
            assert!(!code.contains(word), "ai_logs.rs must not use {word}");
        }
        // Only the review module of the core: log files, not vehicles.
        for line in code.lines().filter(|l| l.contains("mavcraft_core")) {
            assert!(line.contains("mavcraft_core::review"), "{line}");
        }
    }
}
