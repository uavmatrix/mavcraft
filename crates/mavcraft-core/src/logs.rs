//! Onboard logs: list, download and erase DataFlash (.bin, ArduPilot) and
//! ULog (.ulg, PX4) logs with the MAVLink LOG_* messages, with a MAVFTP fast
//! path for ArduPilot (/APM/LOGS/NNNNNNNN.BIN).

use std::io::{Seek, SeekFrom, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::Serialize;

use crate::autopilot::Firmware;
use crate::ftp::{Coverage, Progress};
use crate::gcs::{wait_for, Gcs};
use crate::Error;

/// Bytes per LOG_DATA message.
pub const CHUNK: u64 = 90;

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

/// The logs asked for by id, in that order, from the vehicle's current
/// `list`: `Err(id)` for an id the vehicle no longer has (erased, or the list
/// on screen is from before a reboot).
pub fn pick_logs<'a>(list: &'a [LogEntry], ids: &[u16]) -> Vec<Result<&'a LogEntry, u16>> {
    ids.iter()
        .map(|&id| list.iter().find(|e| e.id == id).ok_or(id))
        .collect()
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
        let (sys, comp) = self.require_vehicle()?;
        self.logs_allowed()?;
        let sub = self.subscribe();
        let mut entries: Vec<LogEntry> = Vec::new();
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
                if !entries.iter().any(|x| x.id == e.id) {
                    entries.push(LogEntry {
                        id: e.id,
                        size: e.size,
                        time_utc: e.time_utc,
                    });
                }
                if entries.len() >= e.num_logs as usize {
                    break;
                }
            }
            if expected.is_some_and(|n| entries.len() >= n as usize) {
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
        Ok(entries)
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
            let path = format!("/APM/LOGS/{:08}.BIN", entry.id);
            let mut buf = Vec::new();
            match self.ftp_read_into(&path, &mut buf, progress, cancel) {
                Ok(_) if !buf.is_empty() => {
                    out.seek(SeekFrom::Start(0)).map_err(io)?;
                    out.write_all(&buf).map_err(io)?;
                    return Ok(Method::Ftp);
                }
                Err(Error::Rejected(r)) if r == "cancelled" => {
                    return Err(Error::Rejected(r));
                }
                Ok(_) | Err(_) => {
                    log::info!("MAVFTP log read of {path} failed; using LOG_REQUEST_DATA")
                }
            }
        }
        self.log_download_mavlink(entry, out, progress, cancel)?;
        Ok(Method::Mavlink)
    }

    /// Download with LOG_REQUEST_DATA: ask for the whole log, then re-request
    /// whatever was dropped.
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
                let gaps = cov.gaps(size);
                // Ask for the first few gaps at once; big ones stream.
                for &(s, e) in gaps.iter().take(8) {
                    request(s, e - s)?;
                }
                let before = cov.covered();
                // Telemetry keeps arriving, so time out on log data, not on messages.
                let mut last_data = Instant::now();
                loop {
                    let quiet = Duration::from_millis(500);
                    let Some(left) = quiet.checked_sub(last_data.elapsed()) else {
                        break;
                    };
                    let Ok(m) = sub.0.recv_timeout(left) else {
                        break;
                    };
                    let MavMessage::LOG_DATA(d) = m else { continue };
                    last_data = Instant::now();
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
                    if last_progress.elapsed() > Duration::from_millis(100) {
                        last_progress = Instant::now();
                        progress(cov.covered().min(size), size);
                        if cancel.load(Ordering::Relaxed) {
                            return Err(Error::Rejected("cancelled".into()));
                        }
                    }
                    if cov.covered() >= size {
                        break;
                    }
                }
                if cov.covered() == before {
                    stalls += 1;
                    if stalls > 8 {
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

    #[test]
    fn pick_logs_names_the_ids_that_are_gone() {
        let e = |id| LogEntry {
            id,
            size: 10,
            time_utc: 0,
        };
        let list = [e(1), e(2), e(5)];
        let got: Vec<Result<u16, u16>> = pick_logs(&list, &[5, 3, 1])
            .into_iter()
            .map(|r| r.map(|e| e.id))
            .collect();
        assert_eq!(got, vec![Ok(5), Err(3), Ok(1)]);
        assert!(pick_logs(&[], &[1]).iter().all(|r| r.is_err()));
    }

    use super::*;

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
    fn landing() {
        let mut w = LandingWatch::default();
        assert!(!w.update(false));
        assert!(!w.update(true));
        assert!(!w.update(true));
        assert!(w.update(false));
        assert!(!w.update(false));
    }
}
