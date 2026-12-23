//! The simulated vehicle's file system: a MAVFTP server and onboard logs
//! (LOG_REQUEST_LIST / LOG_REQUEST_DATA), so the GCS file and log tools can be
//! tested without hardware. Each arm/disarm cycle writes a new log.

use std::collections::BTreeMap;

use mavlink::dialects::ardupilotmega::*;

const DATA_MAX: usize = 239;
/// Packets per burst before `burst_complete`, like ArduPilot.
const BURST_PACKETS: usize = 64;

pub struct Files {
    /// Absolute path -> contents. Directories are implied by paths, plus `dirs`.
    files: BTreeMap<String, Vec<u8>>,
    dirs: Vec<String>,
    /// The open session: (path, write mode).
    session: Option<(String, bool)>,
    last_reply: Option<(u16, u8, [u8; 251])>,
    /// Lose the next answer to each of these opcodes.
    pub lose: Vec<u8>,
    next_log: u16,
    was_armed: bool,
    /// Drop every n-th burst packet (tests gap filling). 0 = never.
    pub drop_every: usize,
    /// Behave like ArduPilot without an SD card: everything outside the
    /// built-in "@" folders fails with errno 28, the root listing included.
    pub no_sd: bool,
    sent: usize,
}

impl Default for Files {
    fn default() -> Self {
        Self::new()
    }
}

impl Files {
    /// A file server with only these files (a camera's own server).
    pub(crate) fn serving(files: Vec<(String, Vec<u8>)>) -> Self {
        let mut f = Files::new();
        f.files = files.into_iter().collect();
        f.dirs.clear();
        f
    }

    pub fn new() -> Self {
        let mut f = Files {
            files: BTreeMap::new(),
            dirs: vec!["/APM".into(), "/APM/LOGS".into(), "/APM/scripts".into()],
            session: None,
            last_reply: None,
            lose: Vec::new(),
            next_log: 1,
            was_armed: false,
            drop_every: 0,
            no_sd: false,
            sent: 0,
        };
        f.files.insert(
            "/APM/scripts/hello.lua".into(),
            b"-- simulator example script\nfunction update() gcs:send_text(6, 'hello') return update, 5000 end\nreturn update()\n".to_vec(),
        );
        f.files.insert(
            "/APM/scripts/battery_check.lua".into(),
            include_bytes!("scripts/battery_check.lua").to_vec(),
        );
        f.files
            .insert("@PARAM/param.pck?withdefaults=1".into(), packed_params());
        f.files.insert(
            "@SYS/uarts.txt".into(),
            b"SERIAL0 OTG1  TX=0 RX=0\n".to_vec(),
        );
        f.add_log(150_000);
        f.add_log(40_000);
        f
    }

    fn add_log(&mut self, size: usize) {
        let id = self.next_log;
        self.next_log += 1;
        // Recognisable content: a header then a counting pattern.
        let mut data = format!("SIMULATED LOG {id}\n").into_bytes();
        let mut i = 0u32;
        while data.len() < size {
            data.push((i.wrapping_mul(31).wrapping_add(id as u32) % 251) as u8);
            i += 1;
        }
        data.truncate(size);
        self.files.insert(format!("/APM/LOGS/{id:08}.BIN"), data);
        self.write_lastlog(id);
    }

    /// ArduPilot keeps the number of its newest log here.
    fn write_lastlog(&mut self, id: u16) {
        self.files.insert(
            "/APM/LOGS/LASTLOG.TXT".into(),
            format!("{id}\r\n").into_bytes(),
        );
    }

    /// Delete a file, as ArduPilot does with its oldest logs to make room.
    pub fn remove(&mut self, path: &str) {
        self.files.remove(path);
    }

    /// Track arming: a new log appears on every disarm.
    pub fn armed(&mut self, armed: bool) {
        if self.was_armed && !armed {
            self.add_log(60_000);
        }
        self.was_armed = armed;
    }

    /// The logs as ArduPilot lists them: numbered from 1 for the oldest one
    /// there is, whatever the number in its file name. (Numbers don't wrap here.)
    /// (list number, file number, contents)
    fn logs(&self) -> Vec<(u16, u32, &Vec<u8>)> {
        let number = |p: &str| {
            let n = p.strip_prefix("/APM/LOGS/")?.strip_suffix(".BIN")?;
            n.parse().ok()
        };
        self.files
            .iter()
            .filter_map(|(p, d)| Some((number(p)?, d)))
            .enumerate()
            .map(|(i, (n, d))| (i as u16 + 1, n, d))
            .collect()
    }

    /// Handle one message; returns the replies.
    pub fn handle(&mut self, msg: &MavMessage) -> Vec<MavMessage> {
        match msg {
            MavMessage::FILE_TRANSFER_PROTOCOL(f) => self.ftp(&f.payload),
            MavMessage::LOG_REQUEST_LIST(r) => {
                let logs = self.logs();
                let n = logs.len() as u16;
                if n == 0 {
                    return vec![log_entry(0, 0, 0, 0)];
                }
                logs.iter()
                    .filter(|(id, ..)| *id >= r.start && *id <= r.end)
                    .map(|(id, file, data)| {
                        log_entry(*id, n, data.len() as u32, 1_796_392_991 + file * 600)
                    })
                    .collect()
            }
            MavMessage::LOG_REQUEST_DATA(r) => {
                let logs = self.logs();
                let Some(data) = logs.iter().find(|(id, ..)| *id == r.id) else {
                    return vec![];
                };
                let data = data.2.clone();
                let start = (r.ofs as usize).min(data.len());
                let end = start.saturating_add(r.count as usize).min(data.len());
                let mut out = Vec::new();
                let mut at = start;
                while at < end {
                    let n = (end - at).min(90);
                    let mut buf = [0u8; 90];
                    buf[..n].copy_from_slice(&data[at..at + n]);
                    self.sent += 1;
                    if !(self.drop_every > 0 && self.sent % self.drop_every == 0) {
                        out.push(MavMessage::LOG_DATA(LOG_DATA_DATA {
                            ofs: at as u32,
                            id: r.id,
                            count: n as u8,
                            data: buf,
                        }));
                    }
                    at += n;
                }
                out
            }
            MavMessage::LOG_ERASE(_) => {
                self.files.retain(|p, _| !p.starts_with("/APM/LOGS/"));
                // Like ArduPilot: numbering starts again and log 1 is opened
                // at once, so the list shows an empty log 1 until it is written.
                self.files
                    .insert("/APM/LOGS/00000001.BIN".into(), Vec::new());
                self.write_lastlog(1);
                self.next_log = 2;
                vec![]
            }
            _ => vec![],
        }
    }

    fn ftp(&mut self, payload: &[u8; 251]) -> Vec<MavMessage> {
        let seq = u16::from_le_bytes([payload[0], payload[1]]);
        let session = payload[2];
        let op = payload[3];
        let size = (payload[4] as usize).min(DATA_MAX);
        let offset =
            u32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]) as usize;
        let data = &payload[12..12 + size];
        // A repeated number gets the last answer again (it was lost). Like
        // ArduPilot, whatever the request asks: the last packet of a burst
        // carries a later number than the burst's request.
        if let Some((s, sess, r)) = &self.last_reply {
            if *s == seq && *sess == session {
                return vec![wrap(*r)];
            }
        }
        let text = String::from_utf8_lossy(data)
            .trim_end_matches('\0')
            .to_string();
        // ArduPilot ignores the slash in front of a built-in folder ("/@SYS").
        let text = match text.strip_prefix("/@") {
            Some(rest) => format!("@{rest}"),
            None => text,
        };
        let ack = |d: &[u8], ofs: usize| reply(seq, session, 128, op, ofs, d, false);
        let nak = |code: u8| reply(seq, session, 129, op, 0, &[code], false);
        if self.no_sd && matches!(op, 3 | 4 | 6 | 8 | 9 | 10 | 13 | 14) && !text.starts_with('@') {
            // FatFS FR_NOT_ENABLED, which ArduPilot reports as ENOSPC.
            return vec![reply(seq, session, 129, op, 0, &[2, 28], false)];
        }
        let replies = match op {
            1 | 2 => {
                self.session = None;
                vec![ack(&[], 0)]
            }
            3 => {
                // ListDirectory: entry index in offset.
                let dir = text.trim_end_matches('/').to_string();
                if !dir.is_empty() && !self.is_dir(&dir) {
                    vec![nak(10)]
                } else {
                    let entries = self.list(&dir);
                    let mut out = Vec::new();
                    for e in entries.iter().skip(offset) {
                        if out.len() + e.len() + 1 > DATA_MAX {
                            break;
                        }
                        out.extend_from_slice(e.as_bytes());
                        out.push(0);
                    }
                    if out.is_empty() {
                        vec![nak(6)]
                    } else {
                        vec![ack(&out, offset)]
                    }
                }
            }
            // One open file at a time.
            4 | 6 if self.session.is_some() => vec![nak(1)],
            4 => match self.files.get(&text) {
                Some(d) => {
                    self.session = Some((text.clone(), false));
                    // Like ArduPilot: @PARAM files open with an estimated size
                    // larger than the file (16764 for 15525 bytes on SITL 4.6).
                    let size = if text.starts_with("@PARAM/") {
                        d.len() + 1239
                    } else {
                        d.len()
                    };
                    vec![ack(&(size as u32).to_le_bytes(), 0)]
                }
                None => vec![nak(10)],
            },
            5 => match self.open_data() {
                Some(d) if offset < d.len() => {
                    // Like ArduPilot: read as many bytes as the request's size asks.
                    let end = (offset + size).min(d.len());
                    vec![ack(&d[offset..end], offset)]
                }
                Some(_) => vec![nak(6)],
                None => vec![nak(4)],
            },
            15 => match self.open_data() {
                Some(d) => {
                    let d = d.to_vec();
                    if offset >= d.len() {
                        vec![nak(6)]
                    } else {
                        let mut out = Vec::new();
                        let mut at = offset;
                        let mut s = seq;
                        for i in 0..BURST_PACKETS {
                            if at >= d.len() {
                                break;
                            }
                            let end = (at + DATA_MAX).min(d.len());
                            let last = i == BURST_PACKETS - 1 || end >= d.len();
                            s = s.wrapping_add(1);
                            self.sent += 1;
                            let drop = self.drop_every > 0 && self.sent % self.drop_every == 0;
                            if !drop {
                                let mut r = reply_raw(s, session, 128, 15, at, &d[at..end], last);
                                // reply_raw adds one to seq; undo for the burst numbering.
                                r[0..2].copy_from_slice(&s.to_le_bytes());
                                out.push(wrap(r));
                            }
                            at = end;
                        }
                        if at >= d.len() && at > offset {
                            // ArduPilot ends a burst at EOF with an EOF NAK.
                            let mut r = reply_raw(s, session, 129, 15, at, &[6], false);
                            r[0..2].copy_from_slice(&s.wrapping_add(1).to_le_bytes());
                            out.push(wrap(r));
                        }
                        if let Some(MavMessage::FILE_TRANSFER_PROTOCOL(f)) = out.last() {
                            let n = u16::from_le_bytes([f.payload[0], f.payload[1]]);
                            self.last_reply = Some((n.wrapping_sub(1), session, f.payload));
                        }
                        return if self.lost(op) { vec![] } else { out };
                    }
                }
                None => vec![nak(4)],
            },
            6 => {
                if self.files.contains_key(&text) {
                    vec![nak(8)]
                } else {
                    self.files.insert(text.clone(), Vec::new());
                    self.session = Some((text, true));
                    vec![ack(&[], 0)]
                }
            }
            7 => match &self.session {
                Some((p, true)) => {
                    let f = self.files.get_mut(p).expect("open file");
                    if f.len() < offset + size {
                        f.resize(offset + size, 0);
                    }
                    f[offset..offset + size].copy_from_slice(data);
                    vec![ack(&[], offset)]
                }
                _ => vec![nak(4)],
            },
            8 => {
                if self.files.remove(&text).is_some() {
                    vec![ack(&[], 0)]
                } else {
                    vec![nak(10)]
                }
            }
            9 => {
                if self.is_dir(&text) {
                    vec![nak(8)]
                } else {
                    self.dirs.push(text);
                    vec![ack(&[], 0)]
                }
            }
            10 => {
                let prefix = format!("{text}/");
                if self.files.keys().any(|k| k.starts_with(&prefix)) {
                    vec![reply(seq, session, 129, op, 0, &[2, 13], false)] // EACCES, as FatFs on a real board
                } else if let Some(i) = self.dirs.iter().position(|d| *d == text) {
                    self.dirs.remove(i);
                    vec![ack(&[], 0)]
                } else {
                    vec![nak(10)]
                }
            }
            13 => {
                let mut parts = data.split(|b| *b == 0);
                let from = String::from_utf8_lossy(parts.next().unwrap_or_default()).to_string();
                let to = String::from_utf8_lossy(parts.next().unwrap_or_default()).to_string();
                match self.files.remove(&from) {
                    Some(d) => {
                        self.files.insert(to, d);
                        vec![ack(&[], 0)]
                    }
                    None => vec![nak(10)],
                }
            }
            14 => match self.files.get(&text) {
                Some(d) => vec![ack(&crc32(d).to_le_bytes(), 0)],
                None => vec![nak(10)],
            },
            _ => vec![nak(7)],
        };
        if let Some(MavMessage::FILE_TRANSFER_PROTOCOL(f)) = replies.last() {
            self.last_reply = Some((seq, session, f.payload));
        }
        if self.lost(op) {
            return vec![];
        }
        replies
    }

    /// Whether the answer to this opcode gets lost (once per entry).
    fn lost(&mut self, op: u8) -> bool {
        let i = self.lose.iter().position(|o| *o == op);
        i.map(|i| self.lose.remove(i)).is_some()
    }

    fn open_data(&self) -> Option<&Vec<u8>> {
        let (p, _) = self.session.as_ref()?;
        self.files.get(p)
    }

    fn is_dir(&self, path: &str) -> bool {
        let prefix = format!("{path}/");
        self.dirs.iter().any(|d| d == path) || self.files.keys().any(|k| k.starts_with(&prefix))
    }

    /// Raw listing entries of a directory ("" is the root).
    fn list(&self, dir: &str) -> Vec<String> {
        let prefix = format!("{dir}/");
        let mut subdirs: Vec<String> = Vec::new();
        let mut files: Vec<String> = Vec::new();
        let mut child = |rest: &str, file: Option<usize>| match rest.split_once('/') {
            Some((d, _)) => {
                let e = format!("D{d}");
                if !subdirs.contains(&e) {
                    subdirs.push(e);
                }
            }
            None => match file {
                Some(n) => files.push(format!("F{rest}\t{n}")),
                None => {
                    let e = format!("D{rest}");
                    if !subdirs.contains(&e) {
                        subdirs.push(e);
                    }
                }
            },
        };
        for d in &self.dirs {
            if let Some(rest) = d.strip_prefix(&prefix) {
                child(rest, None);
            }
        }
        for (k, v) in &self.files {
            if let Some(rest) = k.strip_prefix(&prefix) {
                child(rest, Some(v.len()));
            }
        }
        let mut out = vec!["D.".to_string(), "D..".to_string()];
        if dir.is_empty() {
            // ArduPilot lists its built-in folders at the root.
            out.extend(["D@SYS".to_string(), "D@PARAM".to_string()]);
        }
        out.extend(subdirs);
        out.extend(files);
        out
    }

    /// Contents of a file (for tests).
    /// The `.lua` files in the scripts folder, for the simulated scripting engine.
    pub fn scripts(&self) -> Vec<(String, Vec<u8>)> {
        self.files
            .iter()
            .filter_map(|(k, v)| {
                let name = k.strip_prefix("/APM/scripts/")?;
                (name.ends_with(".lua") && !name.contains('/'))
                    .then(|| (name.to_string(), v.clone()))
            })
            .collect()
    }

    pub fn get(&self, path: &str) -> Option<&[u8]> {
        self.files.get(path).map(|v| v.as_slice())
    }
}

/// The simulator's parameters as ArduPilot's param.pck with defaults (the
/// starting values are the defaults).
fn packed_params() -> Vec<u8> {
    use MavParamType::*;
    let params = crate::params::defaults();
    let mut out = vec![0x1c, 0x67];
    out.extend((params.len() as u16).to_le_bytes());
    out.extend((params.len() as u16).to_le_bytes());
    for (name, v, t) in params {
        let name = &name.as_bytes()[..name.len().min(16)];
        let (code, bytes): (u8, Vec<u8>) = match t {
            MAV_PARAM_TYPE_INT8 | MAV_PARAM_TYPE_UINT8 => (1, vec![v as i8 as u8]),
            MAV_PARAM_TYPE_INT16 | MAV_PARAM_TYPE_UINT16 => (2, (v as i16).to_le_bytes().to_vec()),
            MAV_PARAM_TYPE_INT32 | MAV_PARAM_TYPE_UINT32 => (3, (v as i32).to_le_bytes().to_vec()),
            _ => (4, v.to_le_bytes().to_vec()),
        };
        // Like ArduPilot: only a value that differs from its default carries
        // one, and here all are at their default.
        out.push(code);
        out.push(((name.len() - 1) as u8) << 4);
        out.extend_from_slice(name);
        out.extend(&bytes);
    }
    out
}

fn log_entry(id: u16, n: u16, size: u32, t: u32) -> MavMessage {
    MavMessage::LOG_ENTRY(LOG_ENTRY_DATA {
        time_utc: t,
        size,
        id,
        num_logs: n,
        last_log_num: n,
    })
}

fn reply_raw(
    seq: u16,
    session: u8,
    op: u8,
    req: u8,
    ofs: usize,
    data: &[u8],
    complete: bool,
) -> [u8; 251] {
    let mut p = [0u8; 251];
    p[0..2].copy_from_slice(&seq.wrapping_add(1).to_le_bytes());
    p[2] = session;
    p[3] = op;
    p[4] = data.len() as u8;
    p[5] = req;
    p[6] = complete as u8;
    p[8..12].copy_from_slice(&(ofs as u32).to_le_bytes());
    p[12..12 + data.len()].copy_from_slice(data);
    p
}

fn reply(
    seq: u16,
    session: u8,
    op: u8,
    req: u8,
    ofs: usize,
    data: &[u8],
    complete: bool,
) -> MavMessage {
    wrap(reply_raw(seq, session, op, req, ofs, data, complete))
}

fn wrap(payload: [u8; 251]) -> MavMessage {
    MavMessage::FILE_TRANSFER_PROTOCOL(FILE_TRANSFER_PROTOCOL_DATA {
        target_network: 0,
        target_system: 255,
        target_component: 190,
        payload,
    })
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0u32;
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
