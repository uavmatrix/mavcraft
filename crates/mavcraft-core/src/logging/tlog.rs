//! Telemetry logs in the `.tlog` format other ground stations read: every
//! MAVLink frame as it went over the link, each preceded by an 8-byte
//! big-endian timestamp in microseconds since the Unix epoch.

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::{MavHeader, MavlinkVersion, Message};

use crate::Error;

/// Appends frames to a `.tlog`. Buffered, flushed about once a second, so a
/// crash loses at most the last second.
pub struct TlogWriter {
    w: BufWriter<File>,
    path: PathBuf,
    bytes: u64,
    frames: u64,
    last_flush: Instant,
}

impl TlogWriter {
    pub fn create(path: &Path) -> Result<Self, Error> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(crate::view_only::io_err)?;
        }
        let f = File::create(path).map_err(|e| Error::Io(format!("{}: {e}", path.display())))?;
        Ok(Self {
            w: BufWriter::with_capacity(64 * 1024, f),
            path: path.to_path_buf(),
            bytes: 0,
            frames: 0,
            last_flush: Instant::now(),
        })
    }

    /// Write one raw frame received or sent at `t_us`.
    pub fn write(&mut self, t_us: u64, frame: &[u8]) -> std::io::Result<()> {
        self.w.write_all(&t_us.to_be_bytes())?;
        self.w.write_all(frame)?;
        self.bytes += 8 + frame.len() as u64;
        self.frames += 1;
        if self.last_flush.elapsed().as_millis() >= 1000 {
            self.flush()?;
        }
        Ok(())
    }

    pub fn flush(&mut self) -> std::io::Result<()> {
        self.last_flush = Instant::now();
        self.w.flush()
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    pub fn frames(&self) -> u64 {
        self.frames
    }
}

impl Drop for TlogWriter {
    fn drop(&mut self) {
        let _ = self.w.flush();
    }
}

/// Serialise a message the way it goes on the wire (MAVLink 2), for logging
/// what we send.
pub fn encode(header: MavHeader, msg: &MavMessage) -> Vec<u8> {
    if let Some(raw) = crate::newcmd::frame(&header, msg, false) {
        return raw.raw_bytes().to_vec();
    }
    let mut buf = Vec::with_capacity(64);
    let _ = mavlink::write_versioned_msg(&mut buf, MavlinkVersion::V2, header, msg);
    buf
}

/// Where one frame sits in a loaded log.
#[derive(Debug, Clone, Copy)]
pub struct FrameRef {
    pub t_us: u64,
    /// Offset of the frame (after its timestamp) in the file.
    pub offset: u32,
    pub len: u16,
    pub msgid: u32,
    pub sysid: u8,
    pub compid: u8,
    pub seq: u8,
}

/// A whole `.tlog` in memory with an index of its frames. Logs run at a few
/// MB per hour, so holding one is cheap and makes seeking instant.
pub struct Tlog {
    pub path: PathBuf,
    data: Vec<u8>,
    pub frames: Vec<FrameRef>,
    /// Stretches recorded before the clock was set.
    moved: Vec<Moved>,
}

/// A stretch of the log whose times moved to the clock as it was set later.
struct Moved {
    /// First and last time as recorded, µs.
    from: u64,
    to: u64,
    /// What to add to them.
    by: i64,
}

/// Timestamps we accept: 2000-01-01 .. 2100-01-01.
const T_MIN: u64 = 946_684_800_000_000;
const T_MAX: u64 = 4_102_444_800_000_000;

/// Length of the frame starting at `b[0]`, if it looks like a MAVLink frame.
fn frame_len(b: &[u8]) -> Option<usize> {
    match *b.first()? {
        0xFE => Some(8 + *b.get(1)? as usize),
        0xFD => {
            let signed = b.get(2)? & 1 == 1;
            Some(12 + *b.get(1)? as usize + if signed { 13 } else { 0 })
        }
        _ => None,
    }
}

/// Check the frame's CRC. Unknown message ids can't be checked and pass,
/// so the log keeps them.
fn crc_ok(f: &[u8], msgid: u32, known: &mut std::collections::HashMap<u32, bool>) -> bool {
    let (hdr, plen) = if f[0] == 0xFE {
        (6, f[1] as usize)
    } else {
        (10, f[1] as usize)
    };
    let end = hdr + plen;
    if f.len() < end + 2 {
        return false;
    }
    let want = u16::from_le_bytes([f[end], f[end + 1]]);
    let is_known = *known
        .entry(msgid)
        .or_insert_with(|| MavMessage::default_message_from_id(msgid).is_some());
    if !is_known {
        return true;
    }
    mavlink::calculate_crc(&f[1..end], MavMessage::extra_crc(msgid)) == want
}

/// The record (timestamp and frame) at `data[i]`, if there is a good one.
fn frame_at(
    data: &[u8],
    i: usize,
    known: &mut std::collections::HashMap<u32, bool>,
) -> Option<FrameRef> {
    let t_us = u64::from_be_bytes(data.get(i..i + 8)?.try_into().ok()?);
    if !(T_MIN..T_MAX).contains(&t_us) {
        return None;
    }
    let body = &data[i + 8..];
    let f = body.get(..frame_len(body)?)?;
    let (seq, sysid, compid, msgid) = if f[0] == 0xFE {
        (f[2], f[3], f[4], f[5] as u32)
    } else {
        (f[4], f[5], f[6], u32::from_le_bytes([f[7], f[8], f[9], 0]))
    };
    crc_ok(f, msgid, known).then_some(FrameRef {
        t_us,
        offset: (i + 8) as u32,
        len: f.len() as u16,
        msgid,
        sysid,
        compid,
        seq,
    })
}

/// Whether a record at `t` can come after one at `last` with the clock left
/// alone. Threads may write a moment out of order.
fn follows(last: u64, t: u64) -> bool {
    t + 5_000_000 > last && t < last + DAY_US
}

const DAY_US: u64 = 86_400_000_000;

impl Tlog {
    pub fn open(path: &Path) -> Result<Self, Error> {
        let data =
            std::fs::read(path).map_err(|e| Error::Io(format!("{}: {e}", path.display())))?;
        let mut t = Self::from_bytes(data);
        t.path = path.to_path_buf();
        if t.frames.is_empty() {
            return Err(Error::BadFile(format!(
                "{}: no MAVLink frames",
                path.display()
            )));
        }
        Ok(t)
    }

    /// Index a log held in memory. Corrupt stretches are skipped by scanning
    /// for the next plausible timestamp + frame.
    pub fn from_bytes(data: Vec<u8>) -> Self {
        let mut frames: Vec<FrameRef> = Vec::new();
        let mut moved: Vec<Moved> = Vec::new();
        // First frame since the clock was last set.
        let mut since = 0usize;
        let mut i = 0usize;
        let mut known = std::collections::HashMap::new();
        while i + 8 + 8 <= data.len() {
            let Some(f) = frame_at(&data, i, &mut known) else {
                i += 1;
                continue;
            };
            let next = i + 8 + f.len as usize;
            let last = frames.last().map_or(f.t_us, |l| l.t_us);
            if !follows(last, f.t_us) {
                // The computer's clock was set while recording. The next
                // record goes on from there; otherwise only this timestamp
                // is damaged, or these bytes aren't a frame at all.
                if !frame_at(&data, next, &mut known)
                    .is_some_and(|n| follows(f.t_us, n.t_us) && !follows(last, n.t_us))
                {
                    i += 1;
                    continue;
                }
                // One timeline, by the clock as it was set: what came before
                // moves up to it.
                let by = f.t_us as i64 - last as i64;
                moved.push(Moved {
                    from: frames[since].t_us,
                    to: last,
                    by: 0,
                });
                since = frames.len();
                moved.iter_mut().for_each(|m| m.by += by);
                for e in &mut frames {
                    e.t_us = e.t_us.saturating_add_signed(by);
                }
            }
            frames.push(f);
            i = next;
        }
        Self {
            path: PathBuf::new(),
            data,
            frames,
            moved,
        }
    }

    /// Where a time from the operator log is on this log's timeline. That one
    /// is written by the same clock; a bookmark set in a replay is in place.
    pub fn on_timeline(&self, t_us: u64) -> u64 {
        if (self.start_us()..=self.end_us()).contains(&t_us) {
            return t_us;
        }
        let hit = self.moved.iter().find(|m| (m.from..=m.to).contains(&t_us));
        hit.map_or(t_us, |m| t_us.saturating_add_signed(m.by))
    }

    pub fn start_us(&self) -> u64 {
        self.frames.first().map(|f| f.t_us).unwrap_or(0)
    }

    pub fn end_us(&self) -> u64 {
        self.frames.last().map(|f| f.t_us).unwrap_or(0)
    }

    pub fn raw(&self, f: &FrameRef) -> &[u8] {
        &self.data[f.offset as usize..f.offset as usize + f.len as usize]
    }

    /// Decode a frame. `None` for messages this dialect doesn't know.
    pub fn decode(&self, f: &FrameRef) -> Option<(MavHeader, MavMessage)> {
        let b = self.raw(f);
        let (version, payload) = if b[0] == 0xFE {
            (MavlinkVersion::V1, &b[6..6 + b[1] as usize])
        } else {
            (MavlinkVersion::V2, &b[10..10 + b[1] as usize])
        };
        let msg = MavMessage::parse(version, f.msgid, payload).ok()?;
        Some((
            MavHeader {
                system_id: f.sysid as _,
                component_id: f.compid,
                sequence: f.seq,
            },
            msg,
        ))
    }

    /// Index of the first frame at or after `t_us`.
    pub fn index_at(&self, t_us: u64) -> usize {
        self.frames.partition_point(|f| f.t_us < t_us)
    }
}

/// First and last timestamps of a log file without loading it all: reads
/// the head and the last 64 KB.
///
/// For the list only: a clock set back by a little halfway isn't seen here, and
/// the length is then off by that much. Opening the log reads it all.
pub fn quick_span(path: &Path) -> Option<(u64, u64)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = File::open(path).ok()?;
    let size = f.metadata().ok()?.len();
    let mut head = vec![0u8; size.min(4096) as usize];
    f.read_exact(&mut head).ok()?;
    let start = Tlog::from_bytes(head).frames.first()?.t_us;
    let tail_len = size.min(64 * 1024);
    f.seek(SeekFrom::Start(size - tail_len)).ok()?;
    let mut tail = vec![0u8; tail_len as usize];
    f.read_exact(&mut tail).ok()?;
    let end = Tlog::from_bytes(tail)
        .frames
        .last()
        .map(|f| f.t_us)
        .unwrap_or(start);
    if follows(start, end) {
        return Some((start, end.max(start)));
    }
    // The clock was set while recording (or a very long log): read it all.
    let log = Tlog::open(path).ok()?;
    Some((log.start_us(), log.end_us().max(log.start_us())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::*;

    fn hb() -> MavMessage {
        MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            custom_mode: 4,
            mavtype: MavType::MAV_TYPE_QUADROTOR,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            base_mode: MavModeFlag::empty(),
            system_status: MavState::MAV_STATE_STANDBY,
            mavlink_version: 3,
        })
    }

    fn header(seq: u8) -> MavHeader {
        MavHeader {
            system_id: 1,
            component_id: 1,
            sequence: seq,
        }
    }

    #[test]
    fn write_and_read_back() {
        let dir = std::env::temp_dir().join(format!("mavcraft-tlog-{}", std::process::id()));
        let path = dir.join("a.tlog");
        let t0 = 1_764_850_000_000_000u64;
        {
            let mut w = TlogWriter::create(&path).unwrap();
            for i in 0..100u64 {
                w.write(t0 + i * 10_000, &encode(header(i as u8), &hb()))
                    .unwrap();
            }
            // A v1 frame too.
            let mut v1 = Vec::new();
            mavlink::write_versioned_msg(&mut v1, MavlinkVersion::V1, header(100), &hb()).unwrap();
            w.write(t0 + 1_000_000, &v1).unwrap();
        }
        let log = Tlog::open(&path).unwrap();
        assert_eq!(log.frames.len(), 101);
        assert_eq!(log.start_us(), t0);
        assert_eq!(log.end_us(), t0 + 1_000_000);
        let (h, m) = log.decode(&log.frames[100]).unwrap();
        assert_eq!(h.sequence, 100);
        assert!(matches!(m, MavMessage::HEARTBEAT(_)));
        assert_eq!(log.index_at(t0 + 15_000), 2);
        assert_eq!(quick_span(&path), Some((t0, t0 + 1_000_000)));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn goes_on_after_the_clock_was_set() {
        let t0 = 1_764_850_000_000_000u64;
        let rec = |d: &mut Vec<u8>, t: u64, seq: u8| {
            d.extend_from_slice(&t.to_be_bytes());
            d.extend_from_slice(&encode(header(seq), &hb()));
        };
        // Years ahead (a computer that starts without a clock battery), two
        // hours back, and a minute back.
        for from in [t0 - 5 * 365 * DAY_US, t0 + 7_200_000_000, t0 + 60_000_000] {
            let mut d = Vec::new();
            for i in 0..10 {
                rec(&mut d, from + u64::from(i) * 1_000_000, i);
            }
            // One damaged timestamp is no clock change, ahead or back.
            rec(&mut d, t0 + 900 * DAY_US, 99);
            rec(&mut d, from + 9_100_000, 98);
            rec(&mut d, from - 7_200_000_000, 99);
            rec(&mut d, from + 10_000_000, 10);
            for i in 0..10 {
                rec(&mut d, t0 + u64::from(i) * 1_000_000, 11 + i);
            }
            let op = from + 3_000_000;
            let path = std::env::temp_dir().join(format!("mavcraft-clock-{}", std::process::id()));
            std::fs::write(&path, &d).unwrap();
            let span = quick_span(&path);
            let _ = std::fs::remove_file(&path);
            let log = Tlog::from_bytes(d);
            let seqs: Vec<u8> = log
                .frames
                .iter()
                .map(|f| f.seq)
                .filter(|s| *s < 90)
                .collect();
            assert_eq!(seqs, (0..=20).collect::<Vec<_>>());
            assert!(log.frames.iter().all(|f| f.seq != 99));
            // The operator log follows; what is in place stays.
            assert_eq!(log.on_timeline(op), log.start_us() + 3_000_000);
            assert_eq!(log.on_timeline(t0), t0);
            // One timeline that ends by the clock as it was set.
            assert!(log.frames.windows(2).all(|w| w[0].t_us <= w[1].t_us));
            assert_eq!(log.start_us(), t0 - 10_000_000);
            assert_eq!(log.end_us(), t0 + 9_000_000);
            if from != t0 + 60_000_000 {
                assert_eq!(span, Some((log.start_us(), log.end_us())));
            }
        }
    }

    #[test]
    fn skips_garbage() {
        let t0 = 1_764_850_000_000_000u64;
        let mut data = Vec::new();
        data.extend_from_slice(&t0.to_be_bytes());
        data.extend_from_slice(&encode(header(0), &hb()));
        data.extend_from_slice(&[0xFD, 0x09, 0x00, 0x12, 0x34]); // torn frame
        data.extend_from_slice(&(t0 + 5).to_be_bytes());
        let mut bad = encode(header(1), &hb());
        let last = bad.len() - 1;
        bad[last] ^= 0xFF; // bad CRC
        data.extend_from_slice(&bad);
        data.extend_from_slice(&(t0 + 10).to_be_bytes());
        data.extend_from_slice(&encode(header(2), &hb()));
        let log = Tlog::from_bytes(data);
        assert_eq!(log.frames.len(), 2);
        assert_eq!(log.frames[1].seq, 2);
    }
}
