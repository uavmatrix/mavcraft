//! MAVFTP client (MAVLink FILE_TRANSFER_PROTOCOL): list, read, write, delete,
//! rename and make directories on the autopilot's file system.
//!
//! Reads use burst mode: the vehicle streams the file without waiting for a
//! request per chunk, and the client fills any gaps afterwards with single
//! reads. This is what makes MAVFTP fast over USB.

use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::Serialize;

use crate::gcs::{Gcs, Sub};
use crate::Error;

/// Bytes of file data one packet can carry.
pub const DATA_MAX: usize = 239;
const HEADER_LEN: usize = 12;

/// MAVFTP opcodes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Op {
    None = 0,
    TerminateSession = 1,
    ResetSessions = 2,
    ListDirectory = 3,
    OpenFileRO = 4,
    ReadFile = 5,
    CreateFile = 6,
    WriteFile = 7,
    RemoveFile = 8,
    CreateDirectory = 9,
    RemoveDirectory = 10,
    OpenFileWO = 11,
    TruncateFile = 12,
    Rename = 13,
    CalcFileCRC32 = 14,
    BurstReadFile = 15,
    Ack = 128,
    Nak = 129,
}

impl Op {
    pub fn from_u8(v: u8) -> Op {
        use Op::*;
        match v {
            1 => TerminateSession,
            2 => ResetSessions,
            3 => ListDirectory,
            4 => OpenFileRO,
            5 => ReadFile,
            6 => CreateFile,
            7 => WriteFile,
            8 => RemoveFile,
            9 => CreateDirectory,
            10 => RemoveDirectory,
            11 => OpenFileWO,
            12 => TruncateFile,
            13 => Rename,
            14 => CalcFileCRC32,
            15 => BurstReadFile,
            128 => Ack,
            129 => Nak,
            _ => None,
        }
    }
}

/// NAK error codes (first data byte of a NAK).
pub mod nak {
    pub const FAIL: u8 = 1;
    pub const FAIL_ERRNO: u8 = 2;
    pub const INVALID_DATA_SIZE: u8 = 3;
    pub const INVALID_SESSION: u8 = 4;
    pub const NO_SESSIONS: u8 = 5;
    pub const EOF: u8 = 6;
    pub const UNKNOWN_COMMAND: u8 = 7;
    pub const FILE_EXISTS: u8 = 8;
    pub const FILE_PROTECTED: u8 = 9;
    pub const FILE_NOT_FOUND: u8 = 10;
}

/// One MAVFTP payload (the 251 bytes inside FILE_TRANSFER_PROTOCOL).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Packet {
    pub seq: u16,
    pub session: u8,
    pub opcode: u8,
    pub req_opcode: u8,
    pub burst_complete: bool,
    pub offset: u32,
    /// `size` is `data.len()` on the wire.
    pub data: Vec<u8>,
}

impl Packet {
    pub fn new(op: Op, session: u8, offset: u32, data: &[u8]) -> Self {
        Packet {
            opcode: op as u8,
            session,
            offset,
            data: data[..data.len().min(DATA_MAX)].to_vec(),
            ..Default::default()
        }
    }

    pub fn encode(&self) -> [u8; 251] {
        let mut p = [0u8; 251];
        p[0..2].copy_from_slice(&self.seq.to_le_bytes());
        p[2] = self.session;
        p[3] = self.opcode;
        p[4] = self.data.len().min(DATA_MAX) as u8;
        p[5] = self.req_opcode;
        p[6] = self.burst_complete as u8;
        p[8..12].copy_from_slice(&self.offset.to_le_bytes());
        let n = self.data.len().min(DATA_MAX);
        p[HEADER_LEN..HEADER_LEN + n].copy_from_slice(&self.data[..n]);
        p
    }

    pub fn decode(p: &[u8]) -> Packet {
        let mut b = [0u8; 251];
        let n = p.len().min(251);
        b[..n].copy_from_slice(&p[..n]);
        let size = (b[4] as usize).min(DATA_MAX);
        Packet {
            seq: u16::from_le_bytes([b[0], b[1]]),
            session: b[2],
            opcode: b[3],
            req_opcode: b[5],
            burst_complete: b[6] != 0,
            offset: u32::from_le_bytes([b[8], b[9], b[10], b[11]]),
            data: b[HEADER_LEN..HEADER_LEN + size].to_vec(),
        }
    }

    pub fn op(&self) -> Op {
        Op::from_u8(self.opcode)
    }

    /// The NAK error code, or 0.
    pub fn nak_code(&self) -> u8 {
        if self.op() == Op::Nak {
            self.data.first().copied().unwrap_or(nak::FAIL)
        } else {
            0
        }
    }
}

/// A directory entry from ListDirectory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DirEntry {
    pub name: String,
    pub dir: bool,
    pub size: u64,
}

/// Parse a ListDirectory reply: `\0`-separated entries of `F<name>\t<size>`,
/// `D<name>` or `S` (skip; something the vehicle could not stat).
/// Returns the entries and how many raw entries the reply held (for the next
/// offset, skips included).
pub fn parse_listing(data: &[u8]) -> (Vec<DirEntry>, u32) {
    let mut out = Vec::new();
    let mut raw = 0;
    for part in data.split(|b| *b == 0) {
        if part.is_empty() {
            continue;
        }
        raw += 1;
        let s = String::from_utf8_lossy(&part[1..]);
        match part[0] {
            b'F' => {
                let (name, size) = match s.split_once('\t') {
                    Some((n, sz)) => (n.to_string(), sz.trim().parse().unwrap_or(0)),
                    None => (s.to_string(), 0),
                };
                out.push(DirEntry {
                    name,
                    dir: false,
                    size,
                });
            }
            b'D' if s != "." && s != ".." => {
                out.push(DirEntry {
                    name: s.to_string(),
                    dir: true,
                    size: 0,
                });
            }
            _ => {}
        }
    }
    (out, raw)
}

/// Folders ArduPilot serves from memory rather than the SD card, so they can
/// be listed even when the card is missing.
pub const VIRTUAL_DIRS: [&str; 4] = ["@SYS", "@PARAM", "@MISSION", "@ROMFS"];

/// A folder listing for the file browser. `problem` is set when the folder
/// itself could not be read but something useful is still shown (the root of
/// an ArduPilot without an SD card shows its built-in folders).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Listing {
    pub entries: Vec<DirEntry>,
    pub problem: Option<String>,
}

fn is_root(path: &str) -> bool {
    path.is_empty() || path == "/"
}

/// Received byte ranges of a file, for finding gaps after a burst.
#[derive(Debug, Default, Clone)]
pub struct Coverage {
    /// Sorted, non-overlapping [start, end).
    ranges: Vec<(u64, u64)>,
}

impl Coverage {
    pub fn add(&mut self, start: u64, end: u64) {
        if end <= start {
            return;
        }
        self.ranges.push((start, end));
        self.ranges.sort_unstable();
        let mut merged: Vec<(u64, u64)> = Vec::with_capacity(self.ranges.len());
        for (s, e) in self.ranges.drain(..) {
            match merged.last_mut() {
                Some(last) if s <= last.1 => last.1 = last.1.max(e),
                _ => merged.push((s, e)),
            }
        }
        self.ranges = merged;
    }

    pub fn covered(&self) -> u64 {
        self.ranges.iter().map(|(s, e)| e - s).sum()
    }

    /// Missing ranges in [0, size).
    pub fn gaps(&self, size: u64) -> Vec<(u64, u64)> {
        let mut out = Vec::new();
        let mut at = 0;
        for &(s, e) in &self.ranges {
            if s > at {
                out.push((at, s.min(size)));
            }
            at = at.max(e);
            if at >= size {
                break;
            }
        }
        if at < size {
            out.push((at, size));
        }
        out.retain(|(s, e)| e > s);
        out
    }
}

/// Progress callback: (bytes done, bytes total).
pub type Progress<'a> = &'a (dyn Fn(u64, u64) + Sync);

/// Sequence numbers keep counting across operations: the vehicle answers a
/// repeated number with its previous reply (to cover lost replies).
static SEQ: AtomicU16 = AtomicU16::new(0);

/// The packets of a burst count on from its request (ArduPilot sends up to
/// 500 and an end). These numbers are left to them: a request with the last
/// packet's number would look like a repeat to the vehicle, and a late packet
/// like the answer to a request.
const BURST_NUMBERS: u16 = 1000;

/// The CRC-32 MAVFTP's CalcFileCRC32 uses (the common reflected 0xEDB88320,
/// starting at 0 with no final xor, as in the PX4/ArduPilot implementations).
pub fn crc32(data: &[u8], mut crc: u32) -> u32 {
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xEDB8_8320
            } else {
                crc >> 1
            };
        }
    }
    crc
}

struct Session<'a> {
    gcs: &'a Gcs,
    sub: Sub,
    seq: u16,
    sys: u8,
    comp: u8,
    timeout: Duration,
}

impl<'a> Session<'a> {
    fn new(gcs: &'a Gcs) -> Result<Self, Error> {
        Self::to(gcs, None)
    }

    /// A session with `comp` (a camera's own server), or the autopilot.
    fn to(gcs: &'a Gcs, to: Option<u8>) -> Result<Self, Error> {
        let (sys, autopilot) = gcs.require_vehicle()?;
        let comp = to.unwrap_or(autopilot);
        Ok(Session {
            gcs,
            sub: gcs.subscribe(),
            seq: 0,
            sys,
            comp,
            // Radio links have long round trips; USB answers in a few ms.
            timeout: Duration::from_millis(600),
        })
    }

    fn send(&mut self, mut p: Packet) -> Result<(), Error> {
        self.seq = SEQ.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        p.seq = self.seq;
        self.put(&p)
    }

    /// Send a packet under the number it has.
    fn put(&self, p: &Packet) -> Result<(), Error> {
        self.gcs.send(&MavMessage::FILE_TRANSFER_PROTOCOL(
            FILE_TRANSFER_PROTOCOL_DATA {
                target_network: 0,
                target_system: self.sys,
                target_component: self.comp,
                payload: p.encode(),
            },
        ))
    }

    /// The next FTP packet addressed to us, or None on timeout.
    fn recv(&self, timeout: Duration) -> Result<Option<Packet>, Error> {
        let deadline = Instant::now() + timeout;
        loop {
            let Some(left) = deadline.checked_duration_since(Instant::now()) else {
                return Ok(None);
            };
            match self.sub.0.recv_timeout(left) {
                Ok(MavMessage::FILE_TRANSFER_PROTOCOL(f)) => {
                    if f.target_system != 0 && f.target_system != crate::gcs::our_sysid() {
                        continue;
                    }
                    return Ok(Some(Packet::decode(&f.payload)));
                }
                Ok(_) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => return Ok(None),
                Err(_) => return Err(Error::NotConnected),
            }
        }
    }

    /// Send a request and wait for its ACK, retrying. A NAK is an error.
    ///
    /// Retries keep the number: the vehicle then repeats its answer instead of
    /// doing the work again (opening an open file or removing a removed one
    /// fails), and an answer that takes longer than one try still counts.
    fn request(&mut self, mut p: Packet) -> Result<Packet, Error> {
        let op = p.opcode;
        for attempt in 0..6 {
            if attempt == 0 {
                self.send(p.clone())?;
                p.seq = self.seq;
            } else {
                self.put(&p)?;
            }
            let deadline = Instant::now() + self.timeout;
            while let Some(left) = deadline.checked_duration_since(Instant::now()) {
                let Some(r) = self.recv(left)? else { break };
                // Replies carry our seq + 1 and our opcode.
                if r.req_opcode != op || r.seq != p.seq.wrapping_add(1) {
                    continue;
                }
                return match r.op() {
                    Op::Ack => Ok(r),
                    _ => Err(nak_error(r.nak_code(), &r)),
                };
            }
        }
        Err(Error::Timeout("file transfer"))
    }

    fn reset(&mut self) {
        let _ = self.request(Packet::new(Op::ResetSessions, 0, 0, &[]));
    }

    fn terminate(&mut self, session: u8) {
        let _ = self.request(Packet::new(Op::TerminateSession, session, 0, &[]));
    }
}

fn nak_error(code: u8, p: &Packet) -> Error {
    let what = match code {
        nak::EOF => "eof",
        nak::FILE_NOT_FOUND => "file_not_found",
        nak::FILE_EXISTS => "file_exists",
        nak::FILE_PROTECTED => "file_protected",
        nak::NO_SESSIONS => "no_sessions",
        nak::INVALID_SESSION => "invalid_session",
        nak::UNKNOWN_COMMAND => "unknown_command",
        nak::INVALID_DATA_SIZE => "invalid_data_size",
        nak::FAIL_ERRNO => {
            return Error::Rejected(format!("ftp errno {}", p.data.get(1).copied().unwrap_or(0)))
        }
        _ => "fail",
    };
    Error::Rejected(format!("ftp {what}"))
}

/// Whether an error is MAVFTP's "end of file / end of list".
fn is_eof(e: &Error) -> bool {
    matches!(e, Error::Rejected(s) if s == "ftp eof")
}

fn path_bytes(path: &str) -> Result<Vec<u8>, Error> {
    if path.len() > DATA_MAX - 1 {
        return Err(Error::BadFile(format!("path too long: {path}")));
    }
    Ok(path.as_bytes().to_vec())
}

impl Gcs {
    /// List a directory. Entries come back sorted: directories first, then by name.
    pub fn ftp_list(&self, path: &str) -> Result<Vec<DirEntry>, Error> {
        let _l = self
            .inner
            .ftp_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut s = Session::new(self)?;
        let name = path_bytes(path)?;
        let mut out = Vec::new();
        let mut offset = 0u32;
        loop {
            match s.request(Packet::new(Op::ListDirectory, 0, offset, &name)) {
                Ok(r) => {
                    let (entries, raw) = parse_listing(&r.data);
                    if raw == 0 {
                        break;
                    }
                    offset += raw;
                    out.extend(entries);
                }
                Err(e) if is_eof(&e) => break,
                Err(e) => return Err(e),
            }
        }
        out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.cmp(&b.name)));
        Ok(out)
    }

    /// List a folder for the file browser. ArduPilot lists its root through
    /// the SD card, so without a card (it answers "errno 28") the whole root
    /// fails even though @SYS, @PARAM and friends still work. In that case
    /// show whichever of those answer, with the problem alongside.
    pub fn ftp_browse(&self, path: &str) -> Result<Listing, Error> {
        match self.ftp_list(path) {
            Ok(entries) => Ok(Listing {
                entries,
                problem: None,
            }),
            Err(Error::Rejected(why)) if is_root(path) => {
                let mut entries = Vec::new();
                for d in VIRTUAL_DIRS {
                    match self.ftp_list(d) {
                        Ok(_) => entries.push(DirEntry {
                            name: d.to_string(),
                            dir: true,
                            size: 0,
                        }),
                        // A link that stopped answering won't answer the rest either.
                        Err(Error::Timeout(_)) => break,
                        Err(_) => {}
                    }
                }
                if entries.is_empty() {
                    return Err(Error::Rejected(why));
                }
                Ok(Listing {
                    entries,
                    problem: Some(why),
                })
            }
            Err(e) => Err(e),
        }
    }

    /// Read a whole file into memory using burst reads.
    pub fn ftp_read(
        &self,
        path: &str,
        progress: Progress,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, Error> {
        let mut buf = Vec::new();
        self.ftp_read_into(path, &mut buf, progress, cancel)?;
        Ok(buf)
    }

    /// Read a file into `buf` (replacing its contents). Returns the size.
    pub fn ftp_read_into(
        &self,
        path: &str,
        buf: &mut Vec<u8>,
        progress: Progress,
        cancel: &AtomicBool,
    ) -> Result<u64, Error> {
        let _l = self
            .inner
            .ftp_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut s = Session::new(self)?;
        s.reset();
        let open = s.request(Packet::new(Op::OpenFileRO, 0, 0, &path_bytes(path)?))?;
        let session = open.session;
        let size = if open.data.len() >= 4 {
            u32::from_le_bytes([open.data[0], open.data[1], open.data[2], open.data[3]]) as u64
        } else {
            0
        };
        let res = burst_read(&mut s, session, size, buf, progress, cancel);
        s.terminate(session);
        res
    }

    /// Read a whole file from another component's MAVFTP server (a camera's
    /// definition file).
    pub fn ftp_read_component(
        &self,
        comp: u8,
        path: &str,
        cancel: &AtomicBool,
    ) -> Result<Vec<u8>, Error> {
        let _l = self
            .inner
            .ftp_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut s = Session::to(self, Some(comp))?;
        s.reset();
        let open = s.request(Packet::new(Op::OpenFileRO, 0, 0, &path_bytes(path)?))?;
        let session = open.session;
        let size = if open.data.len() >= 4 {
            u32::from_le_bytes([open.data[0], open.data[1], open.data[2], open.data[3]]) as u64
        } else {
            0
        };
        let mut buf = Vec::new();
        let res = burst_read(&mut s, session, size, &mut buf, &|_, _| {}, cancel);
        s.terminate(session);
        res.map(|_| buf)
    }

    /// Write `data` to `path`, replacing the file if it exists.
    pub fn ftp_write(
        &self,
        path: &str,
        data: &[u8],
        progress: Progress,
        cancel: &AtomicBool,
    ) -> Result<(), Error> {
        let _l = self
            .inner
            .ftp_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut s = Session::new(self)?;
        s.reset();
        let name = path_bytes(path)?;
        // CreateFile fails when the file exists on some firmwares; remove and retry.
        let created = match s.request(Packet::new(Op::CreateFile, 0, 0, &name)) {
            Ok(r) => r,
            Err(_) => {
                let _ = s.request(Packet::new(Op::RemoveFile, 0, 0, &name));
                s.request(Packet::new(Op::CreateFile, 0, 0, &name))?
            }
        };
        let session = created.session;
        let total = data.len() as u64;
        let res = (|| {
            let mut last = Instant::now();
            for (i, chunk) in data.chunks(DATA_MAX).enumerate() {
                if cancel.load(Ordering::Relaxed) {
                    return Err(Error::Rejected("cancelled".into()));
                }
                let ofs = (i * DATA_MAX) as u32;
                s.request(Packet::new(Op::WriteFile, session, ofs, chunk))?;
                if last.elapsed() > Duration::from_millis(100) {
                    last = Instant::now();
                    progress(ofs as u64 + chunk.len() as u64, total);
                }
            }
            progress(total, total);
            Ok(())
        })();
        s.terminate(session);
        res
    }

    pub fn ftp_remove(&self, path: &str) -> Result<(), Error> {
        self.ftp_simple(Op::RemoveFile, path)
    }

    pub fn ftp_mkdir(&self, path: &str) -> Result<(), Error> {
        self.ftp_simple(Op::CreateDirectory, path)
    }

    /// Remove an empty folder. ArduPilot says EACCES (SD card) or EISDIR
    /// (Linux boards, SITL) when it isn't empty; that comes back as ENOTEMPTY.
    pub fn ftp_rmdir(&self, path: &str) -> Result<(), Error> {
        let e = match self.ftp_simple(Op::RemoveDirectory, path) {
            Err(e) => e,
            ok => return ok,
        };
        let unclear =
            matches!(&e, Error::Rejected(d) if d == "ftp errno 13" || d == "ftp errno 21");
        if unclear && self.ftp_list(path).is_ok_and(|l| !l.is_empty()) {
            return Err(Error::Rejected("ftp errno 39".into()));
        }
        Err(e)
    }

    pub fn ftp_rename(&self, from: &str, to: &str) -> Result<(), Error> {
        let _l = self
            .inner
            .ftp_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut s = Session::new(self)?;
        let mut data = path_bytes(from)?;
        data.push(0);
        data.extend(path_bytes(to)?);
        if data.len() > DATA_MAX {
            return Err(Error::BadFile("paths too long".into()));
        }
        s.request(Packet::new(Op::Rename, 0, 0, &data))?;
        Ok(())
    }

    /// The vehicle's CRC-32 of a file (to check an upload without reading it back).
    pub fn ftp_crc32(&self, path: &str) -> Result<u32, Error> {
        let _l = self
            .inner
            .ftp_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut s = Session::new(self)?;
        // Big files take the vehicle a while.
        s.timeout = Duration::from_secs(5);
        let r = s.request(Packet::new(Op::CalcFileCRC32, 0, 0, &path_bytes(path)?))?;
        if r.data.len() < 4 {
            return Err(Error::Rejected("ftp short crc".into()));
        }
        Ok(u32::from_le_bytes([
            r.data[0], r.data[1], r.data[2], r.data[3],
        ]))
    }

    /// Read ArduPilot's packed parameters with their firmware defaults over
    /// MAVFTP and record the defaults (for "reset to default" in the parameter
    /// list). Returns how many defaults were found.
    pub fn fetch_param_defaults(&self) -> Result<usize, Error> {
        let data = self.ftp_read(
            "@PARAM/param.pck?withdefaults=1",
            &|_, _| {},
            &AtomicBool::new(false),
        )?;
        let packed =
            crate::params::parse_pck(&data).ok_or_else(|| Error::BadFile("param.pck".into()))?;
        let defaults: Vec<(String, f64)> = packed
            .into_iter()
            .filter_map(|p| Some((p.name, p.default?)))
            .collect();
        let n = defaults.len();
        if n > 0 {
            self.set_param_defaults(defaults);
        }
        Ok(n)
    }

    fn ftp_simple(&self, op: Op, path: &str) -> Result<(), Error> {
        let _l = self
            .inner
            .ftp_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut s = Session::new(self)?;
        s.request(Packet::new(op, 0, 0, &path_bytes(path)?))?;
        Ok(())
    }
}

/// Burst-read an open file: stream from the first missing byte, then fill
/// small gaps with single reads, until everything up to `size` arrived. When
/// the vehicle did not report a size, read until it says EOF.
fn burst_read(
    s: &mut Session,
    session: u8,
    size: u64,
    buf: &mut Vec<u8>,
    progress: Progress,
    cancel: &AtomicBool,
) -> Result<u64, Error> {
    buf.clear();
    buf.resize(size as usize, 0);
    let mut cov = Coverage::default();
    let mut eof_at: Option<u64> = if size > 0 { Some(size) } else { None };
    let mut last_progress = Instant::now();
    let mut stalls = 0;
    let mut max_end = 0u64;
    progress(0, size);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Rejected("cancelled".into()));
        }
        let end = eof_at.unwrap_or(u64::MAX);
        let gaps = cov.gaps(end);
        let Some(&(start, gap_end)) = gaps.first() else {
            break;
        };
        let before = cov.covered();
        // Small holes (a dropped packet or two) are cheaper as single reads.
        if gap_end - start <= (2 * DATA_MAX) as u64 && eof_at.is_some() {
            let mut at = start;
            while at < gap_end {
                // ReadFile reads `size` bytes: ArduPilot takes it from the
                // request, so ask for a full packet (zeros, which MAVLink 2 trims).
                let want = (gap_end - at).min(DATA_MAX as u64) as usize;
                let r = s.request(Packet::new(
                    Op::ReadFile,
                    session,
                    at as u32,
                    &vec![0u8; want],
                ));
                match r {
                    Ok(p) => {
                        store(buf, &mut cov, &p, &mut eof_at);
                        if p.data.is_empty() {
                            eof_at = Some(at);
                            break;
                        }
                        at = p.offset as u64 + p.data.len() as u64;
                    }
                    Err(e) if is_eof(&e) => {
                        eof_at = Some(at);
                        break;
                    }
                    Err(e) => return Err(e),
                }
            }
        } else {
            s.send(Packet::new(Op::BurstReadFile, session, start as u32, &[]))?;
            SEQ.fetch_add(BURST_NUMBERS, Ordering::Relaxed);
            let mut got = false;
            let mut eof_here = false;
            // Stream until burst_complete, EOF or the line goes quiet.
            while let Some(p) = s.recv(s.timeout)? {
                if p.req_opcode != Op::BurstReadFile as u8 || p.session != session {
                    continue;
                }
                if p.op() == Op::Nak {
                    if p.nak_code() == nak::EOF {
                        // With a known size the gaps get filled next round; an
                        // unknown size ends at the furthest byte we saw. EOF
                        // right where the burst started: the file may end
                        // there, short of the size the open gave (ArduPilot's
                        // @PARAM/param.pck size is only an estimate); checked
                        // below.
                        if size == 0 {
                            eof_at = Some(max_end.max(start));
                        } else if !got {
                            eof_here = true;
                        }
                        break;
                    }
                    return Err(nak_error(p.nak_code(), &p));
                }
                store(buf, &mut cov, &p, &mut eof_at);
                got = true;
                max_end = max_end.max(p.offset as u64 + p.data.len() as u64);
                if last_progress.elapsed() > Duration::from_millis(100) {
                    last_progress = Instant::now();
                    progress(cov.covered(), eof_at.unwrap_or(size));
                }
                if p.burst_complete {
                    break;
                }
                if cancel.load(Ordering::Relaxed) {
                    return Err(Error::Rejected("cancelled".into()));
                }
            }
            if eof_here {
                // Lost data or an EOF left over from the last burst would
                // look the same: ask once for the bytes at `start`, by a
                // reply matched to this request, before ending the file.
                match s.request(Packet::new(
                    Op::ReadFile,
                    session,
                    start as u32,
                    &vec![0u8; DATA_MAX],
                )) {
                    Ok(p) if p.data.is_empty() => eof_at = Some(start),
                    Ok(p) => store(buf, &mut cov, &p, &mut eof_at),
                    Err(e) if is_eof(&e) => eof_at = Some(start),
                    Err(e) => return Err(e),
                }
            }
        }
        if cov.covered() == before {
            stalls += 1;
            if stalls > 6 {
                return Err(Error::Timeout("file read"));
            }
        } else {
            stalls = 0;
        }
    }
    let total = eof_at.unwrap_or(size);
    buf.truncate(total as usize);
    progress(total, total);
    Ok(total)
}

fn store(buf: &mut Vec<u8>, cov: &mut Coverage, p: &Packet, eof_at: &mut Option<u64>) {
    let ofs = p.offset as usize;
    let end = ofs + p.data.len();
    if let Some(e) = *eof_at {
        if end as u64 > e {
            // The vehicle has more than it said (a log still being written).
            *eof_at = Some(end as u64);
        }
    }
    if buf.len() < end {
        buf.resize(end, 0);
    }
    buf[ofs..end].copy_from_slice(&p.data);
    cov.add(ofs as u64, end as u64);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_roundtrip() {
        let mut p = Packet::new(Op::BurstReadFile, 3, 123_456, b"hello");
        p.seq = 513;
        p.req_opcode = 4;
        p.burst_complete = true;
        let d = Packet::decode(&p.encode());
        assert_eq!(d, p);
        assert_eq!(d.op(), Op::BurstReadFile);
        // Oversized data is cut to one packet.
        let big = Packet::new(Op::WriteFile, 0, 0, &[1u8; 400]);
        assert_eq!(Packet::decode(&big.encode()).data.len(), DATA_MAX);
    }

    #[test]
    fn listing() {
        let raw = b"D.\0D..\0DLOGS\0Fparam.pck\t1234\0S\0Ffoo.txt\t7\0";
        let (e, n) = parse_listing(raw);
        assert_eq!(n, 6);
        assert_eq!(
            e,
            vec![
                DirEntry {
                    name: "LOGS".into(),
                    dir: true,
                    size: 0
                },
                DirEntry {
                    name: "param.pck".into(),
                    dir: false,
                    size: 1234
                },
                DirEntry {
                    name: "foo.txt".into(),
                    dir: false,
                    size: 7
                },
            ]
        );
    }

    #[test]
    fn coverage_gaps() {
        let mut c = Coverage::default();
        c.add(0, 239);
        c.add(478, 717);
        c.add(239, 300);
        assert_eq!(c.gaps(1000), vec![(300, 478), (717, 1000)]);
        c.add(300, 478);
        c.add(717, 1000);
        assert!(c.gaps(1000).is_empty());
        assert_eq!(c.covered(), 1000);
        assert_eq!(Coverage::default().gaps(5), vec![(0, 5)]);
    }

    #[test]
    fn crc() {
        // Reference: PX4 uploader's crc32 of "123456789" with state 0.
        assert_eq!(crc32(b"123456789", 0), crc32(b"6789", crc32(b"12345", 0)));
        assert_ne!(crc32(b"a", 0), crc32(b"b", 0));
    }
}
