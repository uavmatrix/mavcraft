//! Flight logging and replay: the always-on `.tlog` of everything on the
//! link, the operator log of what was done, replay of a log as a link
//! source, and export to CSV, KML and GPX.

pub mod export;
pub mod live;
pub mod media;
pub mod oplog;
pub mod replay;
pub mod tlog;

pub use live::{LiveLog, LogOptions, LogStatus};
pub use oplog::{OpEntry, OpKind};
pub use replay::{ReplayInfo, ReplayState};
pub use tlog::Tlog;

use std::path::{Path, PathBuf};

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
    fn dates() {
        // 2026-12-04 14:05:12.345 UTC
        let t = 1_796_393_112_345_000u64;
        assert_eq!(iso8601(t), "2026-12-04T14:05:12.345Z");
        assert_eq!(file_stamp(t), "2026-12-04_14-05-12");
        assert_eq!(iso8601(0), "1970-01-01T00:00:00.000Z");
    }
}
