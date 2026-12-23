//! Remote DataFlash logging: ArduPilot streams its onboard log to the ground
//! station over MAVLink (LOG_BACKEND_TYPE with the MAVLink bit, value 2), for
//! boards without an SD card or to keep a copy on the ground as it flies.
//!
//! The ground station starts it with REMOTE_LOG_BLOCK_STATUS seqno START,
//! and repeats that while no blocks come (ArduPilot ignores it once it
//! streams). Each REMOTE_LOG_DATA_BLOCK carries 200 bytes at seqno × 200 and
//! gets an ACK; a gap gets a NACK, and the vehicle sends that block again.
//! STOP ends it. ArduPilot gives up on a ground station that hasn't answered
//! for 10 s, and the START keepalive then picks it up again as a new log.
//!
//! The generated REMOTE_LOG_DATA_BLOCK types its seqno as the START/STOP
//! enum, so real blocks fail to parse: they are read from the raw frame.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MAVLinkMessageRaw;
use serde::Serialize;

use crate::autopilot::Firmware;
use crate::gcs::Gcs;
use crate::logging::file_stamp;
use crate::Error;

pub const MSG_DATA_BLOCK: u32 = 184;
pub const BLOCK: usize = 200;
const START: u32 = 2_147_483_646;
const STOP: u32 = 2_147_483_645;
/// Ask again (START) after this long without a block.
const IDLE: Duration = Duration::from_secs(1);
/// A gap older than this gets a NACK (blocks can arrive out of order).
const GAP_WAIT: Duration = Duration::from_millis(300);
/// Block 0 after this long without blocks starts a new file.
const RESTART: Duration = Duration::from_secs(3);
/// While recovering, held resends wait this long for a new block 0.
const RECOVER: Duration = Duration::from_secs(2);
/// At most this many NACKs per round, so a long gap doesn't flood the link.
const NACKS_PER_ROUND: usize = 20;
/// Blocks accepted past the end of what we have (2 MB): more is not a
/// stream in order but a bad frame.
const WINDOW: usize = 10_000;

/// A data block from a raw frame: (seqno, 200 bytes). MAVLink 2 trims
/// trailing zeros from the payload, so a short payload is zero-padded.
pub fn decode_block(payload: &[u8]) -> Option<(u32, [u8; BLOCK])> {
    let mut p = [0u8; 6 + BLOCK];
    let n = payload.len().min(p.len());
    p[..n].copy_from_slice(&payload[..n]);
    let seqno = u32::from_le_bytes([p[0], p[1], p[2], p[3]]);
    if seqno >= STOP {
        return None;
    }
    let mut data = [0u8; BLOCK];
    data.copy_from_slice(&p[6..]);
    Some((seqno, data))
}

/// What the stream has done, for the Logs drawer.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct RemoteLogStatus {
    pub active: bool,
    pub path: String,
    pub sysid: u8,
    /// Blocks received (each 200 bytes).
    pub blocks: u64,
    /// The file's length: the highest block received, × 200.
    pub bytes: u64,
    /// Blocks below the highest one still missing.
    pub missing: u64,
    /// Bytes per second over the last few seconds.
    pub rate_bps: f64,
    /// ms since the last block; None before the first.
    pub idle_ms: Option<u64>,
    pub error: Option<String>,
}

pub(crate) struct Writer {
    sysid: u8,
    file: File,
    path: PathBuf,
    /// Logs in this session: the vehicle starts a new one (from block 0)
    /// after a reboot or after giving up on us; each goes to its own file.
    part: u32,
    /// Which blocks are in, by seqno.
    have: Vec<bool>,
    /// Missing blocks and when each was last asked for (or first seen missing).
    gaps: BTreeMap<u32, Instant>,
    blocks: u64,
    last_block: Option<Instant>,
    /// Set when blocks come again after a pause: the vehicle may have
    /// started a new log, and its block 0 may not come first.
    recovering: Option<Instant>,
    /// Blocks we already have that came while recovering: held (not ACKed)
    /// until block 0 shows whether they belong to a new log.
    pending: BTreeMap<u32, [u8; BLOCK]>,
    rate: (Instant, u64, f64),
    error: Option<String>,
}

/// What became of a block.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Put {
    /// Written: ACK it.
    Stored,
    /// One we already have: ACK it again.
    Duplicate,
    /// Too far past the end to be real, or the file failed: no ACK, so the
    /// vehicle keeps it (a failed write is asked for again as a gap).
    Refused,
}

/// Create `<dir>/<base>.bin`, or `<base>-2.bin`... if that exists, never
/// truncating a file that is there.
fn create_unique(dir: &Path, base: &str) -> std::io::Result<(File, PathBuf)> {
    for n in 1..1000 {
        let path = if n == 1 {
            dir.join(format!("{base}.bin"))
        } else {
            dir.join(format!("{base}-{n}.bin"))
        };
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => return Ok((f, path)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::other("no free file name"))
}

impl Writer {
    fn new(sysid: u8, file: File, path: PathBuf) -> Self {
        Self {
            sysid,
            file,
            path,
            part: 1,
            have: Vec::new(),
            gaps: BTreeMap::new(),
            blocks: 0,
            last_block: None,
            recovering: None,
            pending: BTreeMap::new(),
            rate: (Instant::now(), 0, 0.0),
            error: None,
        }
    }

    fn has(&self, seqno: u32) -> bool {
        self.have.get(seqno as usize).copied().unwrap_or(false)
    }

    fn put(&mut self, seqno: u32, data: &[u8; BLOCK]) -> Put {
        let i = seqno as usize;
        // A block far past the end isn't one the vehicle sent in order: a
        // corrupt or hostile frame mustn't make us allocate gigabytes.
        if i >= self.have.len() + WINDOW {
            return Put::Refused;
        }
        let now = Instant::now();
        if self.have.len() <= i {
            for g in self.have.len()..i {
                self.gaps.insert(g as u32, now);
            }
            self.have.resize(i + 1, false);
        }
        if self.have[i] {
            return Put::Duplicate;
        }
        let res = self
            .file
            .seek(SeekFrom::Start(i as u64 * BLOCK as u64))
            .and_then(|_| self.file.write_all(data));
        if let Err(e) = res {
            self.error = Some(e.to_string());
            // Ask for it again later, like any other gap.
            self.gaps.insert(seqno, now);
            return Put::Refused;
        }
        self.have[i] = true;
        self.gaps.remove(&seqno);
        self.blocks += 1;
        let (t0, b0, _) = self.rate;
        let dt = now.duration_since(t0).as_secs_f64();
        if dt >= 2.0 {
            let bps = (self.blocks - b0) as f64 * BLOCK as f64 / dt;
            self.rate = (now, self.blocks, bps);
        }
        Put::Stored
    }

    /// A block off the link. Returns the seqnos to ACK.
    fn receive(&mut self, seqno: u32, data: &[u8; BLOCK]) -> Vec<u32> {
        let now = Instant::now();
        if self
            .last_block
            .is_some_and(|t| now.duration_since(t) >= RESTART)
        {
            self.recovering = Some(now);
            self.pending.clear();
        }
        self.last_block = Some(now);
        if self
            .recovering
            .is_some_and(|t| now.duration_since(t) >= RECOVER)
        {
            // No new log after all: what was held were resends, and the
            // vehicle sends them again to be ACKed.
            self.recovering = None;
            self.pending.clear();
        }
        if self.recovering.is_some() && self.has(seqno) {
            if seqno == 0 {
                // Block 0 again, which we have: a new log. Start a new file
                // with it and what was held for it.
                self.recovering = None;
                self.next_part();
                let held = std::mem::take(&mut self.pending);
                let mut acks = Vec::new();
                for (n, d) in std::iter::once((0, *data)).chain(held) {
                    if self.put(n, &d) != Put::Refused {
                        acks.push(n);
                    }
                }
                return acks;
            }
            if self.pending.len() < WINDOW {
                self.pending.insert(seqno, *data);
            }
            return Vec::new();
        }
        if self.put(seqno, data) == Put::Refused {
            Vec::new()
        } else {
            vec![seqno]
        }
    }

    /// Continue in a new file next to the first: `<name>_p2.bin`, `_p3`...
    fn next_part(&mut self) {
        self.part += 1;
        let stem = self
            .path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let base = stem
            .rsplit_once("_p")
            .map(|(b, _)| b.to_string())
            .unwrap_or(stem);
        let dir = self
            .path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default();
        match create_unique(&dir, &format!("{base}_p{}", self.part)) {
            Ok((f, path)) => {
                let _ = self.file.flush();
                self.file = f;
                self.path = path;
                self.have.clear();
                self.gaps.clear();
                self.blocks = 0;
                self.rate = (Instant::now(), 0, 0.0);
            }
            Err(e) => self.error = Some(e.to_string()),
        }
    }

    /// Missing blocks whose gap is old enough to ask for again.
    fn due_nacks(&mut self) -> Vec<u32> {
        let now = Instant::now();
        let mut out = Vec::new();
        for (i, t) in self.gaps.iter_mut() {
            if now.duration_since(*t) >= GAP_WAIT {
                out.push(*i);
                *t = now; // ask again later if it still doesn't come
                if out.len() >= NACKS_PER_ROUND {
                    break;
                }
            }
        }
        out
    }

    fn status(&self) -> RemoteLogStatus {
        RemoteLogStatus {
            active: true,
            path: self.path.to_string_lossy().into_owned(),
            sysid: self.sysid,
            blocks: self.blocks,
            bytes: self.have.len() as u64 * BLOCK as u64,
            missing: self.gaps.len() as u64,
            rate_bps: if self
                .last_block
                .is_some_and(|t| t.elapsed() < Duration::from_secs(3))
            {
                self.rate.2
            } else {
                0.0
            },
            idle_ms: self.last_block.map(|t| t.elapsed().as_millis() as u64),
            error: self.error.clone(),
        }
    }
}

/// The running stream: the writer, and the thread that keeps it going.
#[derive(Default)]
pub(crate) struct Store {
    writer: Option<Writer>,
    stop: Option<Arc<AtomicBool>>,
    thread: Option<JoinHandle<()>>,
}

fn status_msg(target: (u8, u8), seqno: u32, ack: bool) -> MavMessage {
    MavMessage::REMOTE_LOG_BLOCK_STATUS(REMOTE_LOG_BLOCK_STATUS_DATA {
        target_system: target.0,
        target_component: target.1,
        seqno,
        status: if ack {
            MavRemoteLogDataBlockStatuses::MAV_REMOTE_LOG_DATA_BLOCK_ACK
        } else {
            MavRemoteLogDataBlockStatuses::MAV_REMOTE_LOG_DATA_BLOCK_NACK
        },
    })
}

impl Gcs {
    /// Start receiving the active vehicle's DataFlash log into a new .bin in
    /// `dir`. Returns its path. The vehicle needs LOG_BACKEND_TYPE with the
    /// MAVLink bit (2) set; it then logs per LOG_DISARMED like to its card.
    pub fn remote_log_start(&self, dir: &Path) -> Result<PathBuf, Error> {
        let target = self.require_vehicle()?;
        if self.firmware() != Firmware::ArduPilot {
            return Err(Error::NotForVehicle("remote DataFlash logging".into()));
        }
        self.remote_log_stop();
        std::fs::create_dir_all(dir).map_err(|e| Error::Io(e.to_string()))?;
        let now_us = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_micros() as u64)
            .unwrap_or(0);
        let (file, path) = create_unique(
            dir,
            &format!("{}_sys{}_remote", file_stamp(now_us), target.0),
        )
        .map_err(|e| Error::Io(e.to_string()))?;
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut s = self.inner.remote_log.lock().unwrap();
            s.writer = Some(Writer::new(target.0, file, path.clone()));
            s.stop = Some(stop.clone());
        }
        let gcs = self.clone();
        let thread = thread::Builder::new()
            .name("remote-log".into())
            .spawn(move || gcs.remote_log_loop(target, stop))
            .map_err(|e| Error::Io(e.to_string()))?;
        self.inner.remote_log.lock().unwrap().thread = Some(thread);
        Ok(path)
    }

    /// Keep the stream going: START while idle, NACKs for gaps.
    fn remote_log_loop(&self, target: (u8, u8), stop: Arc<AtomicBool>) {
        let mut last_start: Option<Instant> = None;
        while !stop.load(Ordering::SeqCst) {
            let (idle, nacks) = {
                let mut s = self.inner.remote_log.lock().unwrap();
                let Some(w) = s.writer.as_mut() else { break };
                let idle = w.last_block.is_none_or(|t| t.elapsed() >= IDLE);
                (idle, w.due_nacks())
            };
            if idle && last_start.is_none_or(|t| t.elapsed() >= IDLE) {
                let _ = self.send(&status_msg(target, START, true));
                last_start = Some(Instant::now());
            }
            for n in nacks {
                let _ = self.send(&status_msg(target, n, false));
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// Stop the stream and close the file. Returns the last status. A file
    /// nothing was written to (ArduPilot starts no log before arming, unless
    /// LOG_DISARMED is set) is removed: it could never be opened.
    pub fn remote_log_stop(&self) -> Option<RemoteLogStatus> {
        let (writer, stop, thread) = {
            let mut s = self.inner.remote_log.lock().unwrap();
            (s.writer.take(), s.stop.take(), s.thread.take())
        };
        if let Some(stop) = stop {
            stop.store(true, Ordering::SeqCst);
        }
        if let Some(t) = thread {
            let _ = t.join();
        }
        let mut w = writer?;
        // Tell the vehicle to stop; it also stops by itself 10 s after the
        // last answer, so a lost STOP is harmless.
        if let Ok(target) = self.require_vehicle() {
            if target.0 == w.sysid {
                for _ in 0..3 {
                    let _ = self.send(&status_msg(target, STOP, true));
                }
            }
        }
        let _ = w.file.flush();
        let mut st = w.status();
        st.active = false;
        let empty = w.file.metadata().is_ok_and(|m| m.len() == 0);
        let path = w.path.clone();
        drop(w); // Windows can't remove an open file
        if empty {
            match std::fs::remove_file(&path) {
                Ok(()) => st.path.clear(),
                Err(e) => log::warn!("remote log: can't remove the empty file: {e}"),
            }
        }
        Some(st)
    }

    pub fn remote_log_status(&self) -> RemoteLogStatus {
        let s = self.inner.remote_log.lock().unwrap();
        s.writer.as_ref().map(|w| w.status()).unwrap_or_default()
    }

    /// A raw frame off a link: store and acknowledge our vehicle's blocks.
    pub(crate) fn remote_log_on_raw(&self, raw: &MAVLinkMessageRaw) {
        if raw.message_id() != MSG_DATA_BLOCK {
            return;
        }
        let sys = raw.system_id() as u8;
        let comp = raw.component_id();
        let Some((seqno, data)) = decode_block(raw.payload()) else {
            return;
        };
        let acks = {
            let mut s = self.inner.remote_log.lock().unwrap();
            let Some(w) = s.writer.as_mut() else { return };
            if w.sysid != sys {
                return;
            }
            w.receive(seqno, &data)
        };
        for n in acks {
            let _ = self.send(&status_msg((sys, comp), n, true));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_blocks_and_pads_trimmed_payloads() {
        let mut p = vec![0u8; 206];
        p[..4].copy_from_slice(&7u32.to_le_bytes());
        p[6] = 0xa3;
        p[7] = 0x95;
        // MAVLink 2 trims the trailing zeros.
        let (seq, data) = decode_block(&p[..8]).unwrap();
        assert_eq!(seq, 7);
        assert_eq!(&data[..3], &[0xa3, 0x95, 0]);
        assert!(data[2..].iter().all(|b| *b == 0));
        // START/STOP are commands, not data.
        p[..4].copy_from_slice(&START.to_le_bytes());
        assert!(decode_block(&p).is_none());
    }

    fn writer(dir: &Path) -> Writer {
        std::fs::create_dir_all(dir).unwrap();
        let (f, path) = create_unique(dir, "t").unwrap();
        Writer::new(1, f, path)
    }

    fn tmp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("remote-log-{name}-{}", std::process::id()))
    }

    #[test]
    fn writer_tracks_gaps_and_resends() {
        let dir = tmp("gaps");
        let mut w = writer(&dir);
        let path = w.path.clone();
        assert_eq!(w.receive(0, &[1; BLOCK]), vec![0]);
        assert_eq!(w.receive(3, &[4; BLOCK]), vec![3]);
        assert_eq!(w.status().missing, 2);
        assert!(w.due_nacks().is_empty(), "too soon");
        for g in w.gaps.values_mut() {
            *g -= GAP_WAIT;
        }
        assert_eq!(w.due_nacks(), vec![1, 2]);
        w.receive(1, &[2; BLOCK]);
        w.receive(2, &[3; BLOCK]);
        // A resend of one we have changes nothing but is ACKed again.
        assert_eq!(w.receive(2, &[9; BLOCK]), vec![2]);
        let st = w.status();
        assert_eq!((st.blocks, st.missing, st.bytes), (4, 0, 800));
        drop(w);
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(bytes.len(), 800);
        assert!(bytes[400..600].iter().all(|b| *b == 3));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_block_far_ahead_is_refused_without_allocating() {
        let dir = tmp("far");
        let mut w = writer(&dir);
        assert!(w.receive(2_000_000_000, &[1; BLOCK]).is_empty());
        assert!(w.have.is_empty() && w.gaps.is_empty());
        assert_eq!(
            w.receive(WINDOW as u32 - 1, &[1; BLOCK]),
            vec![WINDOW as u32 - 1]
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn names_never_overwrite() {
        let dir = tmp("names");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("x.bin"), b"keep").unwrap();
        let (_, p) = create_unique(&dir, "x").unwrap();
        assert_eq!(p, dir.join("x-2.bin"));
        assert_eq!(std::fs::read(dir.join("x.bin")).unwrap(), b"keep");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn new_log_after_a_pause_even_out_of_order() {
        let dir = tmp("restart");
        let mut w = writer(&dir);
        let first = w.path.clone();
        for n in 0..3 {
            w.receive(n, &[1; BLOCK]);
        }
        w.last_block = Some(Instant::now() - RESTART);
        // The new log's block 1 comes before its block 0: held, not ACKed.
        assert!(w.receive(1, &[7; BLOCK]).is_empty());
        let mut acks = w.receive(0, &[6; BLOCK]);
        acks.sort();
        assert_eq!(acks, vec![0, 1]);
        assert_ne!(w.path, first);
        assert!(w.path.to_string_lossy().contains("_p2"));
        let bytes = std::fs::read(&w.path).unwrap();
        assert!(bytes[..200].iter().all(|b| *b == 6));
        assert!(bytes[200..400].iter().all(|b| *b == 7));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn late_block_zero_is_not_a_new_log() {
        let dir = tmp("late0");
        let mut w = writer(&dir);
        let first = w.path.clone();
        w.receive(1, &[1; BLOCK]);
        w.receive(2, &[1; BLOCK]);
        w.last_block = Some(Instant::now() - RESTART);
        // The missing block 0 finally arrives after a pause: same file.
        assert_eq!(w.receive(0, &[5; BLOCK]), vec![0]);
        assert_eq!(w.path, first);
        assert_eq!(w.status().missing, 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
