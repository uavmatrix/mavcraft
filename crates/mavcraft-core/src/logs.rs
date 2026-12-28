//! Onboard logs: list, download and erase DataFlash (.bin, ArduPilot) and
//! ULog (.ulg, PX4) logs with the MAVLink LOG_* messages, with a MAVFTP fast
//! path for ArduPilot (/APM/LOGS/NNNNNNNN.BIN).

use std::io::{Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::RecvTimeoutError;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::Serialize;

use crate::autopilot::Firmware;
use crate::ftp::{Coverage, DirEntry, Progress};
use crate::gcs::{wait_for, Gcs};
use crate::Error;

/// Bytes per LOG_DATA message.
pub const CHUNK: u64 = 90;

/// Lost messages at least this close together are asked for as one stretch.
const JOIN: u64 = 20 * CHUNK;

/// How long the vehicle may say nothing before we ask again. Doubles while
/// it says nothing at all, up to the longest: a slow link needs longer.
const QUIET: Duration = Duration::from_millis(500);
const LONGEST_QUIET: Duration = Duration::from_secs(2);
/// Times in a row it may say nothing before we give up.
const STALLS: u32 = 6;

/// One log on the vehicle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LogEntry {
    pub id: u16,
    pub size: u32,
    /// Seconds since 1970, or 0 when the vehicle had no GPS time.
    pub time_utc: u32,
}

impl LogEntry {
    /// A file name like `log_12_2026-12-04_14-03-11.bin`.
    pub fn file_name(&self, fw: Firmware) -> String {
        let ext = if fw == Firmware::Px4 { "ulg" } else { "bin" };
        if self.time_utc > 0 {
            let (y, mo, d, h, mi, s) = civil(self.time_utc as i64);
            format!(
                "log_{}_{y:04}-{mo:02}-{d:02}_{h:02}-{mi:02}-{s:02}.{ext}",
                self.id
            )
        } else {
            format!("log_{}.{ext}", self.id)
        }
    }

    /// The log's time from a name `file_name` gave, in seconds since 1970.
    pub fn time_in_name(name: &str) -> Option<i64> {
        let (id, rest) = name.strip_prefix("log_")?.split_once('_')?;
        id.parse::<u16>().ok()?;
        let (day, time) = rest.get(..19)?.split_once('_')?;
        if !rest[19..].starts_with(['.', '-']) {
            return None;
        }
        let stamp = format!("{day}T{}Z", time.replace('-', ":"));
        let t = crate::forecast::parse_rfc3339(&stamp)?;
        // Not for a name that only looks like one, such as month 13.
        (crate::forecast::rfc3339(t) == stamp).then_some(t)
    }

    /// Where to save it in `dir`, and whether that file is this log already
    /// (same name and size). A file of another size under the name is
    /// another log, never overwritten: without GPS time the name is only
    /// the id, which starts again after an erase and is the same on every
    /// drone, so `log_3.bin` gets `log_3-2.bin` and so on.
    pub fn save_path(&self, fw: Firmware, dir: &std::path::Path) -> (std::path::PathBuf, bool) {
        let name = self.file_name(fw);
        let (stem, ext) = name.rsplit_once('.').unwrap_or((&name, ""));
        for n in 1u32.. {
            let path = if n == 1 {
                dir.join(&name)
            } else {
                dir.join(format!("{stem}-{n}.{ext}"))
            };
            match std::fs::metadata(&path) {
                Ok(m) if m.len() == self.size as u64 => return (path, true),
                Ok(_) => continue,
                Err(_) => return (path, false),
            }
        }
        unreachable!()
    }
}

/// Unix seconds to (year, month, day, hour, minute, second), UTC.
pub fn civil(t: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = t.div_euclid(86_400);
    let secs = t.rem_euclid(86_400);
    // Howard Hinnant's days-to-civil.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (
        if m <= 2 { y + 1 } else { y },
        m,
        d,
        (secs / 3600) as u32,
        (secs % 3600 / 60) as u32,
        (secs % 60) as u32,
    )
}

/// ArduPilot's log folder over MAVFTP.
const LOG_DIR: &str = "/APM/LOGS";
/// Log numbers start again at 1 after this one, unless LOG_MAX_FILES is lower.
const MAX_LOG_NUMBER: u32 = 500;

/// The file holding log `entry`, or `None` when the folder doesn't agree.
///
/// A LOG_ENTRY id is not the number in the file name: ArduPilot counts from
/// its oldest log, so once old logs were removed to make room (or the numbers
/// wrapped at `max`) log 1 may be `00000037.BIN`. `last` is the number in
/// LASTLOG.TXT. The size has to match too: a log still being written, or a
/// folder that changed, is left to LOG_REQUEST_DATA.
fn log_file<'a>(
    files: &'a [DirEntry],
    last: u32,
    max: u32,
    entry: &LogEntry,
) -> Option<&'a DirEntry> {
    let number = |f: &DirEntry| -> Option<u32> {
        let (stem, ext) = f.name.rsplit_once('.')?;
        // Above `max` (left from before LOG_MAX_FILES was lowered) ArduPilot
        // doesn't count it either.
        (!f.dir && ext.eq_ignore_ascii_case("BIN"))
            .then(|| stem.parse().ok())
            .flatten()
            .filter(|n| (1..=max).contains(n))
    };
    let numbers = || files.iter().filter_map(number);
    // Numbers above the last log are from before the wrap, so older.
    let oldest = numbers()
        .filter(|n| *n > last)
        .min()
        .or_else(|| numbers().min())?;
    let mut n = oldest + (entry.id as u32).checked_sub(1)?;
    if n > max {
        n -= max;
    }
    files
        .iter()
        .find(|f| number(f) == Some(n))
        .filter(|f| f.size == entry.size as u64)
}

/// How a log was fetched.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    Ftp,
    Mavlink,
}

impl Gcs {
    /// List the vehicle's logs, oldest first.
    /// ArduPilot ignores every log request while armed (it only says
    /// "Disarm for log download" once), so a list or download would just
    /// time out: refuse it up front.
    fn logs_allowed(&self) -> Result<(), Error> {
        if self.firmware() == Firmware::ArduPilot && self.telemetry().armed {
            return Err(Error::Armed);
        }
        Ok(())
    }

    pub fn log_list(&self) -> Result<Vec<LogEntry>, Error> {
        self.log_list_checked().map(|(entries, _)| entries)
    }

    /// The vehicle's logs, oldest first, and whether every log it said it
    /// has arrived (a lossy link can drop LOG_ENTRY messages even after four
    /// tries, so a log missing from an incomplete list may still be there).
    pub fn log_list_checked(&self) -> Result<(Vec<LogEntry>, bool), Error> {
        let (sys, comp) = self.require_vehicle()?;
        self.logs_allowed()?;
        let sub = self.subscribe();
        let mut entries: Vec<LogEntry> = Vec::new();
        // Every id the vehicle listed, empty ones too: they count towards num_logs.
        let mut seen: Vec<u16> = Vec::new();
        let mut expected: Option<u16> = None;
        for _ in 0..4 {
            self.send(&MavMessage::LOG_REQUEST_LIST(LOG_REQUEST_LIST_DATA {
                start: 0,
                end: 0xffff,
                target_system: sys,
                target_component: comp,
            }))?;
            loop {
                let got = wait_for(&sub, Duration::from_millis(800), |m| match m {
                    MavMessage::LOG_ENTRY(e) => Some(e.clone()),
                    _ => None,
                });
                let Some(e) = got else { break };
                expected = Some(e.num_logs);
                if e.num_logs == 0 {
                    break;
                }
                if !seen.contains(&e.id) {
                    seen.push(e.id);
                    // ArduPilot lists the log it has just opened (log 1 right
                    // after Erase all) with size 0: nothing to download yet.
                    if e.size > 0 {
                        entries.push(LogEntry {
                            id: e.id,
                            size: e.size,
                            time_utc: e.time_utc,
                        });
                    }
                }
                if seen.len() >= e.num_logs as usize {
                    break;
                }
            }
            if expected.is_some_and(|n| seen.len() >= n as usize) {
                break;
            }
        }
        let _ = self.send(&MavMessage::LOG_REQUEST_END(LOG_REQUEST_END_DATA {
            target_system: sys,
            target_component: comp,
        }));
        if expected.is_none() {
            return Err(Error::Timeout("log list"));
        }
        entries.sort_by_key(|e| e.id);
        let complete = expected.is_some_and(|n| seen.len() >= n as usize);
        Ok((entries, complete))
    }

    /// Download one log into `out`. Uses MAVFTP on ArduPilot when the file is
    /// there (much faster over USB), otherwise LOG_REQUEST_DATA.
    pub fn log_download<W: Write + Seek>(
        &self,
        entry: &LogEntry,
        out: &mut W,
        progress: Progress,
        cancel: &AtomicBool,
    ) -> Result<Method, Error> {
        self.logs_allowed()?;
        if self.firmware() == Firmware::ArduPilot {
            match self.log_download_ftp(entry, progress, cancel) {
                Ok(Some(buf)) => {
                    out.seek(SeekFrom::Start(0)).map_err(io)?;
                    out.write_all(&buf).map_err(io)?;
                    return Ok(Method::Ftp);
                }
                Err(Error::Rejected(r)) if r == "cancelled" => {
                    return Err(Error::Rejected(r));
                }
                Ok(None) => log::info!(
                    "log {} not found by MAVFTP; using LOG_REQUEST_DATA",
                    entry.id
                ),
                Err(e) => log::info!(
                    "MAVFTP read of log {} failed ({e}); using LOG_REQUEST_DATA",
                    entry.id
                ),
            }
        }
        self.log_download_mavlink(entry, out, progress, cancel)?;
        Ok(Method::Mavlink)
    }

    /// Read a log's file over MAVFTP. `None` when no file in the log folder
    /// is surely this log.
    fn log_download_ftp(
        &self,
        entry: &LogEntry,
        progress: Progress,
        cancel: &AtomicBool,
    ) -> Result<Option<Vec<u8>>, Error> {
        let last = self.ftp_read(&format!("{LOG_DIR}/LASTLOG.TXT"), &|_, _| {}, cancel)?;
        // "12", or "12D" when that log is to be thrown away (LOG_DISARMED 3).
        let last: String = last
            .iter()
            .map(|&b| b as char)
            .take_while(char::is_ascii_digit)
            .collect();
        let Ok(last) = last.parse::<u32>() else {
            return Ok(None);
        };
        // More than the usual limit: a build of its own, so where the numbers
        // wrap isn't known.
        let max = self
            .param("LOG_MAX_FILES")
            .map_or(MAX_LOG_NUMBER, |v| v as u32);
        if !(2..=MAX_LOG_NUMBER).contains(&max) || last > max {
            return Ok(None);
        }
        let files = self.ftp_list(LOG_DIR)?;
        let Some(file) = log_file(&files, last, max, entry) else {
            return Ok(None);
        };
        let mut buf = Vec::new();
        self.ftp_read_into(
            &format!("{LOG_DIR}/{}", file.name),
            &mut buf,
            progress,
            cancel,
        )?;
        Ok((buf.len() as u64 == entry.size as u64).then_some(buf))
    }

    /// Download with LOG_REQUEST_DATA: ask for the whole log, then for what
    /// was dropped, one stretch at a time. The vehicle works on one request
    /// only: ArduPilot ignores others until it is done, PX4 drops the one it
    /// was on.
    pub fn log_download_mavlink<W: Write + Seek>(
        &self,
        entry: &LogEntry,
        out: &mut W,
        progress: Progress,
        cancel: &AtomicBool,
    ) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        let sub = self.subscribe();
        let size = entry.size as u64;
        let mut cov = Coverage::default();
        let mut last_progress = Instant::now();
        let mut stalls = 0;
        let mut quiet = QUIET;
        // Sending bytes twice beats another round trip as long as it takes
        // less time, so the link decides which gaps are asked for together.
        let mut round_trip = LONGEST_QUIET;
        let mut join = JOIN;
        let request = |ofs: u64, count: u64| {
            self.send(&MavMessage::LOG_REQUEST_DATA(LOG_REQUEST_DATA_DATA {
                ofs: ofs as u32,
                count: count.min(u32::MAX as u64) as u32,
                id: entry.id,
                target_system: sys,
                target_component: comp,
            }))
        };
        progress(0, size);
        let res = (|| {
            while cov.covered() < size {
                if cancel.load(Ordering::Relaxed) {
                    return Err(Error::Rejected("cancelled".into()));
                }
                let (from, to) = next_stretch(&cov.gaps(size), join);
                request(from, to - from)?;
                let before = cov.covered();
                // Telemetry keeps arriving, so time out on log data, not on messages.
                let asked = Instant::now();
                let mut last_data = asked;
                let mut first_data = None;
                let mut received = 0;
                while let Some(left) = quiet.checked_sub(last_data.elapsed()) {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let m = match sub.0.recv_timeout(left.min(Duration::from_millis(200))) {
                        Ok(m) => m,
                        Err(RecvTimeoutError::Timeout) => continue,
                        Err(RecvTimeoutError::Disconnected) => break,
                    };
                    let MavMessage::LOG_DATA(d) = m else { continue };
                    last_data = Instant::now();
                    first_data.get_or_insert(last_data);
                    if d.id != entry.id {
                        continue;
                    }
                    let n = (d.count as usize).min(90);
                    if n == 0 {
                        continue;
                    }
                    let ofs = d.ofs as u64;
                    out.seek(SeekFrom::Start(ofs)).map_err(io)?;
                    out.write_all(&d.data[..n]).map_err(io)?;
                    cov.add(ofs, ofs + n as u64);
                    received += n as u64;
                    if last_progress.elapsed() > Duration::from_millis(100) {
                        last_progress = Instant::now();
                        progress(cov.covered().min(size), size);
                    }
                    // The last message of the stretch: ask for the next.
                    if (from..to).contains(&ofs) && ofs + n as u64 >= to {
                        break;
                    }
                }
                if let Some(first) = first_data {
                    round_trip = round_trip.min(first - asked);
                    let secs = (last_data - first).as_secs_f64();
                    // Short stretches say nothing about the speed.
                    if received >= 100 * CHUNK && secs > 0.0 {
                        let speed = received as f64 / secs;
                        join = JOIN.max((speed * round_trip.as_secs_f64()) as u64);
                    }
                }
                if cov.covered() == before {
                    stalls += 1;
                    quiet = (quiet * 2).min(LONGEST_QUIET);
                    if stalls > STALLS {
                        return Err(Error::Timeout("log download"));
                    }
                } else {
                    stalls = 0;
                }
            }
            progress(size, size);
            Ok(())
        })();
        let _ = self.send(&MavMessage::LOG_REQUEST_END(LOG_REQUEST_END_DATA {
            target_system: sys,
            target_component: comp,
        }));
        res
    }

    /// Erase every log on the vehicle.
    pub fn log_erase_all(&self) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        self.logs_allowed()?;
        self.send(&MavMessage::LOG_ERASE(LOG_ERASE_DATA {
            target_system: sys,
            target_component: comp,
        }))?;
        Ok(())
    }
}

/// What to ask for next: the first gap, with those at most `join` bytes on.
fn next_stretch(gaps: &[(u64, u64)], join: u64) -> (u64, u64) {
    let mut it = gaps.iter();
    let Some(&(from, mut to)) = it.next() else {
        return (0, 0);
    };
    for &(s, e) in it {
        if s - to > join {
            break;
        }
        to = e;
    }
    (from, to)
}

fn io(e: std::io::Error) -> Error {
    Error::Io(e.to_string())
}

/// Watches the armed state for "just landed": a disarm after having been
/// armed. Feed it the armed flag; it answers true once per landing.
#[derive(Debug, Default)]
pub struct LandingWatch {
    was_armed: bool,
}

impl LandingWatch {
    pub fn update(&mut self, armed: bool) -> bool {
        let landed = self.was_armed && !armed;
        self.was_armed = armed;
        landed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_for_near_gaps_together() {
        let gaps = [(900, 990), (1080, 1170), (9000, 9090), (90_000, 100_000)];
        assert_eq!(next_stretch(&gaps, 100), (900, 1170));
        assert_eq!(next_stretch(&gaps, 10_000), (900, 9090));
        assert_eq!(next_stretch(&gaps[3..], 100), (90_000, 100_000));
        assert_eq!(next_stretch(&gaps, 1_000_000), (900, 100_000));
    }

    #[test]
    fn names() {
        let e = LogEntry {
            id: 12,
            size: 1,
            time_utc: 1_796_392_991, // 2026-12-04 14:03:11 UTC
        };
        assert_eq!(
            e.file_name(Firmware::ArduPilot),
            "log_12_2026-12-04_14-03-11.bin"
        );
        for (name, t) in [
            ("log_12_2026-12-04_14-03-11.bin", Some(1_796_392_991)),
            ("log_12_2026-12-04_14-03-11-2.ulg", Some(1_796_392_991)),
            ("log_3.bin", None),
            ("log_3-2.bin", None),
            ("00000003.BIN", None),
            ("log_3_2026-13-04_14-03-11.bin", None),
            ("log_3_2026-12-04_14-03-111.bin", None),
            ("log_3_flight over the lake é.bin", None),
        ] {
            assert_eq!(LogEntry::time_in_name(name), t, "{name}");
        }
        let e = LogEntry {
            id: 3,
            size: 1,
            time_utc: 0,
        };
        assert_eq!(e.file_name(Firmware::Px4), "log_3.ulg");
        assert_eq!(civil(0), (1970, 1, 1, 0, 0, 0));
        assert_eq!(civil(951_782_400), (2000, 2, 29, 0, 0, 0));
    }

    #[test]
    fn never_overwrites_another_log_under_the_same_name() {
        let dir = std::env::temp_dir().join(format!("mavcraft-logname-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let e = |size| LogEntry {
            id: 3,
            size,
            time_utc: 0,
        };
        let fw = Firmware::ArduPilot;
        assert_eq!(e(10).save_path(fw, &dir), (dir.join("log_3.bin"), false));
        std::fs::write(dir.join("log_3.bin"), [0u8; 10]).unwrap();
        // The same log again: already there.
        assert_eq!(e(10).save_path(fw, &dir), (dir.join("log_3.bin"), true));
        // Another log 3 (after an erase, or another drone): a new name.
        assert_eq!(e(20).save_path(fw, &dir), (dir.join("log_3-2.bin"), false));
        std::fs::write(dir.join("log_3-2.bin"), [0u8; 20]).unwrap();
        assert_eq!(e(20).save_path(fw, &dir), (dir.join("log_3-2.bin"), true));
        assert_eq!(e(30).save_path(fw, &dir), (dir.join("log_3-3.bin"), false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finds_the_file_of_a_log() {
        let f = |name: &str, size| DirEntry {
            name: name.into(),
            dir: false,
            size,
        };
        let e = |id, size| LogEntry {
            id,
            size,
            time_utc: 0,
        };
        let name = |files: &[DirEntry], last, max, e: LogEntry| {
            log_file(files, last, max, &e).map(|f| f.name.clone())
        };

        let all = [
            f("00000001.BIN", 10),
            f("00000002.BIN", 20),
            f("LASTLOG.TXT", 3),
        ];
        assert_eq!(name(&all, 2, 500, e(2, 20)).unwrap(), "00000002.BIN");

        // The first ten were removed to make room: log 1 is file 11, and
        // file 12 is not log 12.
        let removed: Vec<_> = (11..=22).map(|n| f(&format!("{n:08}.BIN"), n)).collect();
        assert_eq!(name(&removed, 22, 500, e(1, 11)).unwrap(), "00000011.BIN");
        assert_eq!(name(&removed, 22, 500, e(12, 22)).unwrap(), "00000022.BIN");
        assert_eq!(name(&removed, 22, 500, e(13, 23)), None);

        // The numbers started again after 20.
        let wrapped = [
            f("00000001.BIN", 1),
            f("00000002.BIN", 2),
            f("00000019.BIN", 19),
            f("00000020.BIN", 20),
        ];
        assert_eq!(name(&wrapped, 2, 20, e(1, 19)).unwrap(), "00000019.BIN");
        assert_eq!(name(&wrapped, 2, 20, e(4, 2)).unwrap(), "00000002.BIN");

        // Left from before the limit was lowered to 20: not in the list.
        let mut lowered = all.to_vec();
        lowered.push(f("00000022.BIN", 22));
        assert_eq!(name(&lowered, 2, 20, e(1, 10)).unwrap(), "00000001.BIN");

        // Another size: still being written, or not that log.
        assert_eq!(name(&all, 2, 500, e(2, 21)), None);
        assert_eq!(name(&[], 2, 500, e(1, 1)), None);
    }

    #[test]
    fn landing() {
        let mut w = LandingWatch::default();
        assert!(!w.update(false));
        assert!(!w.update(true));
        assert!(!w.update(true));
        assert!(w.update(false));
        assert!(!w.update(false));
    }
}
