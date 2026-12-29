//! The always-on log of the live link. A log starts with the first frame
//! received after a link opens, so listening on a port with nothing on it
//! leaves no empty files behind.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use mavlink::dialects::ardupilotmega::MavMessage;
use serde::Serialize;

use super::export::telemetry_csv;
use super::oplog::{ops_path, OpEntry, OpWriter};
use super::storage;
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
    /// Delete the oldest `.tlog`s once they take more than this many MB. 0 is no limit.
    pub max_total_mb: u32,
}

struct Session {
    tlog: TlogWriter,
    ops: Option<OpWriter>,
    start_us: u64,
    /// A vehicle was armed at some point during this log.
    armed_seen: bool,
    /// The vehicles armed right now and when each last said so (µs), to spot
    /// the disarm that ends the last flight in the air.
    armed: BTreeMap<u8, u64>,
    /// Components whose remembered header frames are in this log already.
    headed: BTreeSet<(u8, u8)>,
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
    /// After a write failed (disk full), no new log before this time.
    retry_us: u64,
    /// Frames that say what each vehicle is (its version, firmware banner and
    /// parameters), as last heard. The vehicle sends them once when the link
    /// opens, so they're copied into every later log of the link, right
    /// after the vehicle's first heartbeat there (so a replay has picked
    /// the vehicle when they come): a flight logged after the first one
    /// still names its firmware and has its parameters.
    header: BTreeMap<HeaderKey, Vec<u8>>,
    /// Each component's (MAV_TYPE, MAV_AUTOPILOT), from its heartbeats: a
    /// different vehicle behind the same ids doesn't get the old one's header.
    kinds: BTreeMap<(u8, u8), (u8, u8)>,
    /// The link each system's header frames came from.
    links: BTreeMap<u8, u32>,
}

/// (system id, component id, kind, parameter name). Kind orders the
/// version before the banner before the parameters.
type HeaderKey = (u8, u8, u8, String);

/// After a failed write, how long until a new log may start (µs), and the
/// free space it needs then (bytes).
const RETRY_US: u64 = 10_000_000;
const RETRY_FREE: u64 = 10_000_000;

/// An armed vehicle not heard for this long (µs) no longer keeps a log going
/// that the others have finished with. Longer than a satellite link's gaps.
const ARMED_FOR_US: u64 = 180_000_000;

/// Most header frames kept: a few vehicles' parameters.
const HEADER_MAX: usize = 8000;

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
                max_total_mb: 0,
            },
            session: None,
            pending: Vec::new(),
            recent: Vec::new(),
            error: None,
            retry_us: 0,
            header: BTreeMap::new(),
            kinds: BTreeMap::new(),
            links: BTreeMap::new(),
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
            self.retry_us = 0;
        }
        if dir.is_some() {
            self.dir = dir;
        }
        if !enabled {
            self.close();
        }
        self.prune();
    }

    /// Delete logs older than `max_age_days`, then the oldest while they take
    /// more than `max_total_mb`. Never the one being written or a kept one.
    fn prune(&self) {
        let Some(dir) = &self.dir else {
            return;
        };
        let current = self.session.as_ref().map(|s| s.tlog.path().to_path_buf());
        let days = self.opts.max_age_days;
        if days > 0 {
            let n = prune_old(dir, days, current.as_deref());
            if n > 0 {
                log::info!("deleted {n} telemetry logs older than {days} days");
            }
        }
        let mb = self.opts.max_total_mb;
        if mb > 0 {
            let n = storage::prune_size(dir, u64::from(mb) * 1024 * 1024, current.as_deref());
            if n > 0 {
                log::info!("deleted the {n} oldest telemetry logs to stay under {mb} MB");
            }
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
        if self.session.is_none() && self.enabled && self.may_start(t) {
            started = self.start(t);
        }
        self.write(t, raw);
        started
    }

    /// Note a decoded frame that `link` delivered from a vehicle it is the
    /// link of: what describes the vehicle is kept for later logs, and its
    /// first heartbeat in a log brings what was kept into it. Call after
    /// `on_rx` for the same frame. Returns true when this heartbeat put the
    /// component's header into the current log.
    pub fn remember(
        &mut self,
        link: u32,
        sysid: u8,
        compid: u8,
        msg: &MavMessage,
        raw: &[u8],
    ) -> bool {
        let key = match msg {
            MavMessage::HEARTBEAT(h) => {
                return self.on_heartbeat(
                    link,
                    sysid,
                    compid,
                    (h.mavtype as u8, h.autopilot as u8),
                );
            }
            MavMessage::AUTOPILOT_VERSION(_) => (sysid, compid, 0, String::new()),
            MavMessage::STATUSTEXT(t) if is_banner(t.text.to_str().unwrap_or("")) => {
                (sysid, compid, 1, String::new())
            }
            MavMessage::PARAM_VALUE(p) => {
                let name = crate::camera_def::id_text(&p.param_id[..]);
                if name.is_empty() {
                    return false;
                }
                (sysid, compid, 2, name)
            }
            _ => return false,
        };
        if self.header.len() >= HEADER_MAX && !self.header.contains_key(&key) {
            return false;
        }
        self.links.insert(sysid, link);
        self.header.insert(key, raw.to_vec());
        false
    }

    fn on_heartbeat(&mut self, link: u32, sysid: u8, compid: u8, kind: (u8, u8)) -> bool {
        if self
            .kinds
            .insert((sysid, compid), kind)
            .is_some_and(|k| k != kind)
        {
            // Another vehicle (or firmware) behind the same ids.
            self.header.retain(|k, _| (k.0, k.1) != (sysid, compid));
        }
        if self.links.get(&sysid).is_some_and(|&l| l != link) {
            return false;
        }
        let Some(s) = &mut self.session else {
            return false;
        };
        if !s.headed.insert((sysid, compid)) {
            return false;
        }
        let frames: Vec<Vec<u8>> = self
            .header
            .iter()
            .filter(|(k, _)| (k.0, k.1) == (sysid, compid))
            .map(|(_, v)| v.clone())
            .collect();
        let t = now_us();
        for raw in frames {
            self.write(t, &raw);
        }
        true
    }

    /// The link closed for good, or another vehicle took the id: what it
    /// said about its vehicles is not for the next one.
    pub fn forget_vehicles(&mut self) {
        self.header.clear();
        self.kinds.clear();
        self.links.clear();
    }

    /// Another vehicle took system id `sysid`.
    pub fn forget_vehicle(&mut self, sysid: u8) {
        self.header.retain(|k, _| k.0 != sysid);
        self.kinds.retain(|k, _| k.0 != sysid);
        self.links.remove(&sysid);
    }

    /// One of several links was removed: its vehicles go with it.
    pub fn forget_link(&mut self, link: u32) {
        let gone: Vec<u8> = self
            .links
            .iter()
            .filter(|(_, &l)| l == link)
            .map(|(&s, _)| s)
            .collect();
        for sysid in gone {
            self.forget_vehicle(sysid);
        }
    }

    /// The link dropped and is reconnecting. Parameters are kept (as the
    /// app keeps them), but the vehicle may come back with other firmware:
    /// its version and banner are asked for again when it is heard in the
    /// next log.
    pub fn forget_versions(&mut self) {
        self.header.retain(|k, _| k.2 == 2);
    }

    /// Whether the header has the version or banner of `sysid`.
    pub fn knows_version(&self, sysid: u8) -> bool {
        self.header.keys().any(|k| k.0 == sysid && k.2 < 2)
    }

    /// A frame we sent. Only logged inside a running log.
    pub fn on_tx(&mut self, raw: &[u8]) {
        if self.session.is_some() {
            self.write(now_us(), raw);
        }
    }

    /// After a failed write a new log waits until the disk has room again.
    /// Creating a file works on a full disk, so without this every second
    /// would leave one more empty log.
    fn may_start(&mut self, t: u64) -> bool {
        if t < self.retry_us {
            return false;
        }
        if self.error.is_some()
            && self
                .dir
                .as_deref()
                .and_then(|d| fs4::available_space(d).ok())
                .is_some_and(|free| free < RETRY_FREE)
        {
            self.retry_us = t + RETRY_US;
            return false;
        }
        true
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
                    armed: BTreeMap::new(),
                    headed: BTreeSet::new(),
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
        // It holds the signing key, and logs get shared.
        if is_setup_signing(raw) {
            return;
        }
        if let Some(s) = &mut self.session {
            if let Err(e) = s.tlog.write(t, raw) {
                // Disk full or unplugged: stop rather than fail every frame.
                log::warn!("telemetry log {}: {e}", s.tlog.path().display());
                self.error = Some(e.to_string());
                self.session = None;
                self.retry_us = t + RETRY_US;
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

    /// A vehicle's armed state, from each heartbeat. A disarm ends its
    /// flight: with "after each flight" on, the log is finished there, unless
    /// another vehicle in it is still armed.
    pub fn on_armed(&mut self, sysid: u8, armed: bool) {
        self.on_armed_at(sysid, armed, now_us());
    }

    fn on_armed_at(&mut self, sysid: u8, armed: bool, t: u64) {
        let Some(s) = &mut self.session else { return };
        if armed {
            s.armed_seen = true;
            s.armed.insert(sysid, t);
            return;
        }
        let flying = !s.armed.is_empty();
        s.armed.remove(&sysid);
        s.armed.retain(|_, at| t.saturating_sub(*at) < ARMED_FOR_US);
        if flying && s.armed.is_empty() && self.opts.after_flight {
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

    /// Finish the current log and start no other: the app is closing, and
    /// the links may still bring frames.
    pub fn shutdown(&mut self) -> Option<PathBuf> {
        self.enabled = false;
        self.close()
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

/// The firmware's own name line, sent when a link opens
/// ("ArduCopter V4.6.2 (abc123)", "PX4 v1.16.0").
pub(crate) fn is_banner(text: &str) -> bool {
    let t = text.trim_end_matches('\0').trim();
    (t.starts_with("Ardu") || t.starts_with("PX4")) && (t.contains(" v") || t.contains(" V"))
}

/// The `.tlog`s in `dir` last written more than `days` days ago, except
/// `keep` and the logs marked to keep.
fn old_logs(dir: &Path, days: u32, keep: Option<&Path>) -> Vec<PathBuf> {
    if days == 0 {
        return Vec::new();
    }
    let (Ok(rd), Ok(kept)) = (std::fs::read_dir(dir), storage::kept(dir)) else {
        return Vec::new();
    };
    let max = std::time::Duration::from_secs(u64::from(days) * 86_400);
    let now = std::time::SystemTime::now();
    rd.filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("tlog"))
                && Some(p.as_path()) != keep
                && !p
                    .file_name()
                    .is_some_and(|n| kept.contains(n.to_string_lossy().as_ref()))
        })
        .filter(|p| {
            std::fs::metadata(p)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age > max)
        })
        .collect()
}

/// Delete the `.tlog`s in `dir` last written more than `days` days ago, with
/// their operator log and CSV. Logs marked to keep stay. Returns how many went.
pub fn prune_old(dir: &Path, days: u32, keep: Option<&Path>) -> usize {
    old_logs(dir, days, keep)
        .iter()
        .filter(|p| storage::remove(p).is_ok())
        .count()
}

/// What recording to `dir` with these limits deletes at once (`configure`
/// prunes the folder it is given): how many logs, and their bytes with side
/// files. For asking before the app is pointed at a folder that has logs.
/// Nothing for a folder (or a keep list) that can't be read: the cleanup
/// leaves such a folder alone too.
pub fn limits_would_delete(dir: &Path, opts: &LogOptions, current: Option<&Path>) -> (usize, u64) {
    let old = old_logs(dir, opts.max_age_days, current);
    let size =
        |p: &PathBuf| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0) + storage::side_bytes(p);
    let (mut n, mut bytes) = (old.len(), old.iter().map(size).sum::<u64>());
    if opts.max_total_mb > 0 {
        let max = u64::from(opts.max_total_mb) * 1024 * 1024;
        let (mut total, logs) = storage::size_candidates(dir, current, &old);
        for (len, _) in logs {
            if total <= max {
                break;
            }
            total -= len;
            n += 1;
            bytes += len;
        }
    }
    (n, bytes)
}

/// A SETUP_SIGNING frame. MAVLink's signing guide keeps it out of logs. Its id
/// (256) needs MAVLink 2.
fn is_setup_signing(raw: &[u8]) -> bool {
    raw.first() == Some(&0xFD) && raw.get(7..10) == Some(&[0x00, 0x01, 0x00])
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

    /// Changing the log folder prunes the new folder at once, so the question
    /// asked before it has to count exactly what then goes.
    #[test]
    fn the_preview_counts_what_a_folder_change_deletes() {
        let dir = tmp("preview");
        let file = |name: &str, len: usize, days: u64| {
            let p = dir.join(name);
            std::fs::write(&p, vec![b'x'; len]).unwrap();
            let t = std::time::SystemTime::now() - std::time::Duration::from_secs(days * 86_400);
            let f = std::fs::File::options().write(true).open(&p).unwrap();
            f.set_modified(t).unwrap();
            p
        };
        const K: usize = 1024;
        let a = file("a.tlog", 600 * K, 100);
        std::fs::write(ops_path(&a), [b'x'; 10]).unwrap();
        let b = file("b.tlog", 600 * K, 50);
        let c = file("c.tlog", 600 * K, 5);
        let d = file("d.tlog", 600 * K, 1);
        let bin = file("00000001.BIN", 600 * K, 200);
        let k = 600 * K as u64;
        let limits = |max_age_days, max_total_mb| LogOptions {
            keep_unarmed: true,
            max_age_days,
            max_total_mb,
            ..Default::default()
        };
        assert_eq!(limits_would_delete(&dir, &limits(0, 0), None), (0, 0));
        assert_eq!(
            limits_would_delete(&dir, &limits(30, 0), None),
            (2, 2 * k + 10)
        );
        // The oldest go until 1 MB is left; the newest always stays.
        assert_eq!(
            limits_would_delete(&dir, &limits(0, 1), None),
            (3, 3 * k + 10)
        );
        // By age first, then what is still too much.
        let both = limits(30, 1);
        assert_eq!(limits_would_delete(&dir, &both, None), (3, 3 * k + 10));
        // A log marked to keep stays and doesn't count.
        storage::set_kept(std::slice::from_ref(&a), true).unwrap();
        assert_eq!(limits_would_delete(&dir, &both, None), (2, 2 * k));
        storage::set_kept(std::slice::from_ref(&a), false).unwrap();
        // Asking deletes nothing.
        assert!([&a, &b, &c, &d, &bin].iter().all(|p| p.exists()));
        let mut live = LiveLog::default();
        live.configure(true, Some(dir.clone()), both);
        assert!(!a.exists() && !ops_path(&a).exists() && !b.exists() && !c.exists());
        assert!(d.exists() && bin.exists());
        assert_eq!(limits_would_delete(&dir, &both, None), (0, 0));
        let _ = std::fs::remove_dir_all(&dir);
        // A folder that isn't there: nothing to delete, as for the cleanup.
        assert_eq!(limits_would_delete(&dir, &both, None), (0, 0));
    }

    /// Whoever has the signing key can command the vehicle, and logs are
    /// posted in forums.
    #[test]
    fn the_signing_key_stays_out_of_the_log() {
        use mavlink::dialects::ardupilotmega::{HEARTBEAT_DATA, SETUP_SIGNING_DATA};
        let dir = tmp("signing");
        let mut live = LiveLog::default();
        let opts = LogOptions {
            keep_unarmed: true,
            ..Default::default()
        };
        live.configure(true, Some(dir.clone()), opts);
        let frame = |m| crate::logging::tlog::encode(mavlink::MavHeader::default(), &m);
        let hb = frame(MavMessage::HEARTBEAT(HEARTBEAT_DATA::default()));
        let key = frame(MavMessage::SETUP_SIGNING(SETUP_SIGNING_DATA {
            secret_key: [0xAB; 32],
            ..Default::default()
        }));
        let path = live.on_rx(&hb).expect("log started");
        live.on_tx(&key);
        // One another ground station sent, routed to us.
        live.on_rx(&key);
        live.on_tx(&hb);
        live.flush();
        let log = Tlog::open(&path).unwrap();
        assert_eq!(log.frames.len(), 2);
        let bytes = std::fs::read(&path).unwrap();
        assert!(!bytes.windows(8).any(|w| w == [0xAB; 8]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // /dev/full takes the open and fails every write, like a full disk.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_full_disk_does_not_start_a_new_log_every_time() {
        let dir = tmp("full");
        let mut live = LiveLog::default();
        live.configure(true, Some(dir.clone()), LogOptions::default());
        live.on_rx(&[0xFE, 0x00, 0x00]).expect("log started");
        let full = TlogWriter::create(Path::new("/dev/full")).unwrap();
        live.session.as_mut().unwrap().tlog = full;
        let count = || std::fs::read_dir(&dir).unwrap().count();
        let before = count();
        // More than the write buffer holds, so it reaches the disk.
        let big = vec![0xFE; 100_000];
        for _ in 0..5 {
            assert!(live.on_rx(&big).is_none());
        }
        assert_eq!(count(), before);
        let st = live.status();
        assert!(st.path.is_none() && st.error.is_some());

        // Room again: the next log starts by itself and the error goes.
        live.retry_us = 0;
        assert!(live.on_rx(&[0xFE, 0x00, 0x00]).is_some());
        assert!(live.status().error.is_none());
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
    fn later_logs_start_with_what_the_vehicle_is() {
        use crate::logging::tlog::encode;
        use mavlink::dialects::ardupilotmega::*;
        use mavlink::MavHeader;
        let dir = tmp("header");
        let mut live = LiveLog::default();
        let opts = LogOptions {
            after_flight: true,
            keep_unarmed: true,
            ..LogOptions::default()
        };
        live.configure(true, Some(dir.clone()), opts);
        let h = MavHeader {
            system_id: 1,
            component_id: 1,
            sequence: 0,
        };
        let hb = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            mavtype: MavType::MAV_TYPE_QUADROTOR,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            ..Default::default()
        });
        let mut text = [0u8; 50];
        text[..23].copy_from_slice(b"ArduCopter V4.6.2 (abc)");
        let banner = MavMessage::STATUSTEXT(STATUSTEXT_DATA {
            severity: MavSeverity::MAV_SEVERITY_INFO,
            text: text.into(),
            ..Default::default()
        });
        let mut id = [0u8; 16];
        id[..9].copy_from_slice(b"WPNAV_SPD");
        let param = MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
            param_id: id.into(),
            param_value: 750.0,
            param_type: MavParamType::MAV_PARAM_TYPE_REAL32,
            ..Default::default()
        });
        let rx = |live: &mut LiveLog, m: &MavMessage| {
            let raw = encode(h, m);
            let started = live.on_rx(&raw);
            live.remember(7, 1, 1, m, &raw);
            started
        };
        let first = rx(&mut live, &hb).expect("first log");
        rx(&mut live, &banner);
        rx(&mut live, &param);
        live.on_armed(1, true);
        live.on_armed(1, false); // first flight done
        let second = rx(&mut live, &hb).expect("second log");
        assert_ne!(first, second);
        live.on_armed(1, true);
        live.on_armed(1, false);
        let log =
            crate::review::ReviewLog::from_bytes(second.clone(), std::fs::read(&second).unwrap())
                .unwrap();
        assert_eq!(log.info().firmware, "ArduCopter V4.6.2 (abc)");
        assert_eq!(log.params(), vec![("WPNAV_SPD".to_string(), 750.0)]);
        // A reconnect keeps the parameters but not the version.
        live.forget_versions();
        assert!(!live.knows_version(1));
        let third = rx(&mut live, &hb).expect("third log");
        live.close();
        let log =
            crate::review::ReviewLog::from_bytes(third.clone(), std::fs::read(&third).unwrap())
                .unwrap();
        assert_eq!(log.info().firmware, "ArduPilot");
        assert_eq!(log.params().len(), 1);
        // A closed link forgets them: another vehicle may come next.
        live.forget_vehicles();
        let fourth = rx(&mut live, &hb).expect("fourth log");
        live.close();
        let log =
            crate::review::ReviewLog::from_bytes(fourth.clone(), std::fs::read(&fourth).unwrap())
                .unwrap();
        assert_eq!(log.info().firmware, "ArduPilot");
        assert!(log.params().is_empty());

        // The header comes right after the vehicle's first heartbeat, so a
        // replay has picked the vehicle when the parameters come.
        rx(&mut live, &hb);
        rx(&mut live, &param);
        live.close();
        let fifth = rx(&mut live, &hb).expect("fifth log");
        live.close();
        let frames = crate::logging::Tlog::open(&fifth).unwrap();
        let ids: Vec<u32> = frames.frames.iter().map(|f| f.msgid).collect();
        assert_eq!(&ids[..2], &[0, 22], "{ids:?}");

        // Another kind of vehicle behind the same ids: nothing of the old one.
        let plane = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            mavtype: MavType::MAV_TYPE_FIXED_WING,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            ..Default::default()
        });
        let sixth = rx(&mut live, &plane).expect("sixth log");
        live.close();
        let log =
            crate::review::ReviewLog::from_bytes(sixth.clone(), std::fs::read(&sixth).unwrap())
                .unwrap();
        assert!(log.params().is_empty());

        // A vehicle on another link with the same ids doesn't get the header,
        // and removing its own link forgets it.
        rx(&mut live, &hb);
        rx(&mut live, &param);
        live.close();
        let raw = encode(h, &hb);
        live.on_rx(&raw).expect("seventh log");
        assert!(!live.remember(8, 1, 1, &hb, &raw));
        assert!(live.remember(7, 1, 1, &hb, &raw));
        live.close();
        live.forget_link(7);
        let raw = encode(h, &hb);
        live.on_rx(&raw).expect("eighth log");
        assert!(live.remember(7, 1, 1, &hb, &raw));
        assert!(!live.knows_version(1));
        let eighth = live.status().path.map(PathBuf::from).unwrap();
        live.close();
        let log =
            crate::review::ReviewLog::from_bytes(eighth.clone(), std::fs::read(&eighth).unwrap())
                .unwrap();
        assert!(log.params().is_empty());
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
            ..LogOptions::default()
        };
        live.configure(true, Some(dir.clone()), opts);
        let first = live.on_rx(&[0xFE, 0x00, 0x00]).expect("first log");
        live.on_armed(1, true);
        live.on_armed(1, false);
        assert!(live.status().path.is_none(), "disarm closes the flight");
        let second = live.on_rx(&[0xFE, 0x00, 0x00]).expect("next log");
        assert_ne!(first, second);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_log_with_several_vehicles_ends_with_the_last_disarm() {
        let dir = tmp("several");
        let mut live = LiveLog::default();
        live.configure(
            true,
            Some(dir.clone()),
            LogOptions {
                after_flight: true,
                ..LogOptions::default()
            },
        );
        let log = live.on_rx(&[0xFE, 0x00, 0x00]).expect("log");
        let now = now_us();
        live.on_armed_at(1, true, now);
        live.on_armed_at(2, false, now); // on the ground: nobody's flight ends
        assert!(live.status().path.is_some());
        live.on_armed_at(2, true, now);
        live.on_armed_at(1, false, now);
        assert!(live.status().path.is_some(), "2 still flies");
        live.on_armed_at(2, false, now);
        assert!(live.status().path.is_none());
        assert!(log.exists());

        // One that was lost in the air doesn't keep the log going for good.
        live.on_rx(&[0xFE, 0x00, 0x00]).expect("next log");
        live.on_armed_at(1, true, now);
        live.on_armed_at(2, true, now);
        live.on_armed_at(2, false, now + 1);
        assert!(live.status().path.is_some(), "1 may come back");
        live.on_armed_at(2, false, now + ARMED_FOR_US);
        assert!(live.status().path.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
