//! Flight logging and replay: the always-on `.tlog` of everything on the
//! link, the operator log of what was done, replay of a log as a link
//! source, and export to CSV, KML and GPX.

pub mod anon;
pub mod cut;
pub mod export;
pub mod live;
pub mod media;
pub mod oplog;
pub mod replay;
pub mod storage;
pub mod tlog;

pub use live::{LiveLog, LogOptions, LogStatus};
pub use oplog::{OpEntry, OpKind};
pub use replay::{ReplayInfo, ReplayState};
pub use tlog::Tlog;

use std::path::{Path, PathBuf};

use crate::logs::LogEntry;

use serde::Serialize;

/// Microseconds since the Unix epoch.
pub fn now_us() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}

/// UTC civil time (year, month, day, hour, minute, second) of `t_us`.
pub fn civil(t_us: u64) -> (i64, u32, u32, u32, u32, u32) {
    let secs = (t_us / 1_000_000) as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Howard Hinnant's days-to-civil.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (
        y,
        m,
        d,
        (rem / 3600) as u32,
        (rem % 3600 / 60) as u32,
        (rem % 60) as u32,
    )
}

/// ISO 8601 UTC with milliseconds, for KML, GPX and CSV.
pub fn iso8601(t_us: u64) -> String {
    let (y, mo, d, h, mi, s) = civil(t_us);
    format!(
        "{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{:03}Z",
        (t_us / 1000) % 1000
    )
}

/// `2026-12-04_14-05-12` (UTC), the start of a log's file name.
pub fn file_stamp(t_us: u64) -> String {
    let (y, mo, d, h, mi, s) = civil(t_us);
    format!("{y:04}-{mo:02}-{d:02}_{h:02}-{mi:02}-{s:02}")
}

/// A log file in the logs folder.
#[derive(Debug, Clone, Serialize)]
pub struct LogFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub start_us: u64,
    pub end_us: u64,
    /// Bookmarks in its operator log.
    pub bookmarks: usize,
}

/// The `.tlog` files in `dir`, newest first.
pub fn list_logs(dir: &Path) -> Vec<LogFile> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<LogFile> = rd
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("tlog"))
        })
        .filter_map(|p| {
            let size = std::fs::metadata(&p).ok()?.len();
            let (start_us, end_us) = tlog::quick_span(&p).unwrap_or((0, 0));
            let bookmarks = oplog::read(&oplog::ops_path(&p))
                .iter()
                .filter(|e| matches!(e.kind, OpKind::Bookmark { .. }))
                .count();
            Some(LogFile {
                name: p.file_name()?.to_string_lossy().into_owned(),
                path: p.display().to_string(),
                size,
                start_us,
                end_us,
                bookmarks,
            })
        })
        .collect();
    out.sort_by(|a, b| b.start_us.cmp(&a.start_us).then(b.name.cmp(&a.name)));
    out
}

/// What kind of log a file is, from its extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogKind {
    /// Telemetry recorded by the ground station.
    Tlog,
    /// ArduPilot DataFlash log from the vehicle.
    Bin,
    /// PX4 ULog from the vehicle.
    Ulg,
}

impl LogKind {
    pub fn of(p: &Path) -> Option<Self> {
        let e = p.extension()?.to_str()?.to_ascii_lowercase();
        Some(match e.as_str() {
            "tlog" => LogKind::Tlog,
            "bin" => LogKind::Bin,
            "ulg" => LogKind::Ulg,
            _ => return None,
        })
    }
}

/// A log in the logs folders, for the Logs page. Cheap to list: the rest
/// (vehicle, flight time, track, report) comes from `review::summary`.
#[derive(Debug, Clone, Serialize)]
pub struct LibraryFile {
    pub path: String,
    pub name: String,
    pub kind: LogKind,
    pub size: u64,
    /// Last written, µs since the epoch.
    pub modified_us: u64,
    /// When the log is from, µs since the epoch: the first frame of a tlog,
    /// the time the vehicle gave a downloaded log (for ArduPilot, when it
    /// ended), otherwise the time the file was last written.
    pub start_us: u64,
    /// Length from the frames' timestamps (tlog only), else 0.
    pub duration_s: f64,
    /// Bookmarks in a tlog's operator log.
    pub bookmarks: usize,
    /// Marked to keep: never deleted automatically or with others.
    pub kept: bool,
    /// Bytes of the files that go with it (a tlog's operator log and CSV).
    pub side_bytes: u64,
}

/// 2015-01-01, Unix seconds. An earlier log is from a vehicle whose clock was
/// never set: without GPS time, ArduPilot's boards date their files 1980.
const CLOCK_SET: i64 = 1_420_070_400;

/// Every `.tlog`, `.bin` and `.ulg` in `dirs` (each folder once), newest first.
pub fn library(dirs: &[PathBuf]) -> Vec<LibraryFile> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for dir in dirs {
        let key = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.clone());
        if !seen.insert(key) {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(dir) else {
            continue;
        };
        let kept = storage::kept(dir).unwrap_or_default();
        for p in rd.filter_map(Result::ok).map(|e| e.path()) {
            let Some(kind) = LogKind::of(&p) else {
                continue;
            };
            let Ok(meta) = std::fs::metadata(&p) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let modified_us = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_micros() as u64)
                .unwrap_or(0);
            let (mut start_us, mut duration_s, mut bookmarks) = (modified_us, 0.0, 0);
            if kind == LogKind::Tlog {
                if let Some((a, b)) = tlog::quick_span(&p) {
                    start_us = a;
                    duration_s = (b - a) as f64 / 1e6;
                }
                bookmarks = oplog::read(&oplog::ops_path(&p))
                    .iter()
                    .filter(|e| matches!(e.kind, OpKind::Bookmark { .. }))
                    .count();
            }
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if kind != LogKind::Tlog {
                // Written when it was downloaded, maybe long after the flight.
                if let Some(t) = LogEntry::time_in_name(&name).filter(|t| *t > CLOCK_SET) {
                    start_us = t as u64 * 1_000_000;
                }
            }
            out.push(LibraryFile {
                kept: kept.contains(&name),
                side_bytes: storage::side_bytes(&p),
                name,
                path: p.display().to_string(),
                kind,
                size: meta.len(),
                modified_us,
                start_us,
                duration_s,
                bookmarks,
            });
        }
    }
    out.sort_by(|a, b| b.start_us.cmp(&a.start_us).then(b.name.cmp(&a.name)));
    out
}

/// A free file name `<stamp>.tlog` in `dir`.
pub fn new_log_path(dir: &Path, t_us: u64) -> PathBuf {
    let stamp = file_stamp(t_us);
    let mut p = dir.join(format!("{stamp}.tlog"));
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{stamp}-{n}.tlog"));
        n += 1;
    }
    p
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_lists_every_kind_once() {
        let dir = std::env::temp_dir().join(format!("mavcraft-lib-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for n in [
            "a.tlog",
            "00000001.BIN",
            "log.ulg",
            "notes.txt",
            "a.ops.jsonl",
        ] {
            std::fs::write(dir.join(n), b"x").unwrap();
        }
        // The same folder twice (tlog folder = download folder) lists once.
        let l = library(&[dir.clone(), dir.clone()]);
        let mut kinds: Vec<_> = l.iter().map(|f| f.kind).collect();
        kinds.sort_by_key(|k| *k as u8);
        assert_eq!(kinds, vec![LogKind::Tlog, LogKind::Bin, LogKind::Ulg]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_downloaded_log_has_the_time_of_the_flight() {
        let dir = std::env::temp_dir().join(format!("mavcraft-libday-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Downloaded now, the older flight last.
        for n in [
            "log_2_2026-12-04_14-03-11.bin",
            "log_1_2026-12-01_09-00-00.ulg",
            "log_3.bin",
            "log_4_1980-01-01_00-00-00.bin",
        ] {
            std::fs::write(dir.join(n), b"x").unwrap();
        }
        let l = library(std::slice::from_ref(&dir));
        let by = |n: &str| l.iter().find(|f| f.name.starts_with(n)).unwrap();
        assert_eq!(by("log_2_").start_us, 1_796_392_991_000_000);
        assert_eq!(iso8601(by("log_1_").start_us), "2026-12-01T09:00:00.000Z");
        // The vehicle had no time for these: when they were downloaded.
        for n in ["log_3.", "log_4_"] {
            assert_eq!(by(n).start_us, by(n).modified_us);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dates() {
        // 2026-12-04 14:05:12.345 UTC
        let t = 1_796_393_112_345_000u64;
        assert_eq!(iso8601(t), "2026-12-04T14:05:12.345Z");
        assert_eq!(file_stamp(t), "2026-12-04_14-05-12");
        assert_eq!(iso8601(0), "1970-01-01T00:00:00.000Z");
    }
}
