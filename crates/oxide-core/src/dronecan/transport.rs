//! DroneCAN transport on classic CAN: the 29-bit frame id, the tail byte, and
//! splitting/joining transfers that need more than one frame.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use super::codec::transfer_crc;

/// Priority used for everything the GCS sends (DroneCAN "low", like other tools).
pub const PRIORITY: u8 = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    Message {
        type_id: u16,
    },
    /// A message from a node without an id yet (dynamic node id allocation).
    Anonymous {
        type_id: u16,
    },
    Service {
        type_id: u8,
        request: bool,
        dest: u8,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    pub priority: u8,
    pub kind: Kind,
    pub source: u8,
}

impl Header {
    pub fn parse(id: u32) -> Self {
        let id = id & 0x1fff_ffff;
        let priority = (id >> 24) as u8 & 0x1f;
        let source = id as u8 & 0x7f;
        let kind = if id & 0x80 != 0 {
            Kind::Service {
                type_id: (id >> 16) as u8,
                request: id & 0x8000 != 0,
                dest: (id >> 8) as u8 & 0x7f,
            }
        } else if source == 0 {
            Kind::Anonymous {
                type_id: (id >> 8) as u16 & 0x3,
            }
        } else {
            Kind::Message {
                type_id: (id >> 8) as u16,
            }
        };
        Self {
            priority,
            kind,
            source,
        }
    }

    pub fn id(&self) -> u32 {
        let p = (self.priority as u32 & 0x1f) << 24;
        let s = self.source as u32 & 0x7f;
        match self.kind {
            Kind::Message { type_id } | Kind::Anonymous { type_id } => {
                p | (type_id as u32) << 8 | s
            }
            Kind::Service {
                type_id,
                request,
                dest,
            } => {
                p | (type_id as u32) << 16
                    | (request as u32) << 15
                    | (dest as u32 & 0x7f) << 8
                    | 0x80
                    | s
            }
        }
    }
}

/// Tail byte fields.
pub fn tail(start: bool, end: bool, toggle: bool, transfer_id: u8) -> u8 {
    (start as u8) << 7 | (end as u8) << 6 | (toggle as u8) << 5 | (transfer_id & 0x1f)
}

/// Frame payloads (each with its tail byte) for one transfer on classic CAN.
pub fn split(signature: u64, payload: &[u8], transfer_id: u8) -> Vec<Vec<u8>> {
    if payload.len() <= 7 {
        let mut f = payload.to_vec();
        f.push(tail(true, true, false, transfer_id));
        return vec![f];
    }
    let crc = transfer_crc(signature, payload);
    let mut body = crc.to_le_bytes().to_vec();
    body.extend_from_slice(payload);
    let chunks: Vec<&[u8]> = body.chunks(7).collect();
    let n = chunks.len();
    chunks
        .into_iter()
        .enumerate()
        .map(|(i, c)| {
            let mut f = c.to_vec();
            f.push(tail(i == 0, i + 1 == n, i % 2 == 1, transfer_id));
            f
        })
        .collect()
}

/// A complete transfer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transfer {
    pub header: Header,
    pub transfer_id: u8,
    pub payload: Vec<u8>,
    /// Frames it took.
    pub frames: u16,
}

struct Partial {
    tid: u8,
    toggle: bool,
    crc: u16,
    buf: Vec<u8>,
    frames: u16,
    since: Instant,
}

/// Joins frames into transfers. Multi-frame transfers of a known type are
/// checked against their CRC; others pass unchecked (traffic view only).
#[derive(Default)]
pub struct Reassembler {
    partial: HashMap<(u8, Kind), Partial>,
}

/// A transfer that doesn't finish within this is dropped (DroneCAN uses 2 s).
const TIMEOUT: Duration = Duration::from_secs(2);

impl Reassembler {
    pub fn push(
        &mut self,
        id: u32,
        data: &[u8],
        now: Instant,
        signature: impl Fn(&Kind) -> Option<u64>,
    ) -> Option<Transfer> {
        let (&t, body) = data.split_last()?;
        let header = Header::parse(id);
        let (start, end, toggle, tid) = (t & 0x80 != 0, t & 0x40 != 0, t & 0x20 != 0, t & 0x1f);
        let key = (header.source, header.kind);
        if start && end {
            self.partial.remove(&key);
            return Some(Transfer {
                header,
                transfer_id: tid,
                payload: body.to_vec(),
                frames: 1,
            });
        }
        if start {
            if toggle || body.len() < 2 {
                return None;
            }
            self.partial.insert(
                key,
                Partial {
                    tid,
                    toggle: true,
                    crc: u16::from_le_bytes([body[0], body[1]]),
                    buf: body[2..].to_vec(),
                    frames: 1,
                    since: now,
                },
            );
            return None;
        }
        let p = self.partial.get_mut(&key)?;
        if p.tid != tid || p.toggle != toggle || now.duration_since(p.since) > TIMEOUT {
            self.partial.remove(&key);
            return None;
        }
        p.buf.extend_from_slice(body);
        p.toggle = !p.toggle;
        p.frames += 1;
        if !end {
            return None;
        }
        let p = self.partial.remove(&key)?;
        if let Some(sig) = signature(&header.kind) {
            if transfer_crc(sig, &p.buf) != p.crc {
                return None;
            }
        }
        Some(Transfer {
            header,
            transfer_id: tid,
            payload: p.buf,
            frames: p.frames,
        })
    }

    /// Forget transfers that stalled.
    pub fn expire(&mut self, now: Instant) {
        self.partial
            .retain(|_, p| now.duration_since(p.since) <= TIMEOUT);
    }
}

#[cfg(test)]
mod tests {
    use super::super::codec::{getset_request, sig, Value};
    use super::*;

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn ids_match_reference() {
        // NodeStatus from node 127, and a GetSet request from 127 to 125 (pydronecan).
        let ns = Header {
            priority: 30,
            kind: Kind::Message { type_id: 341 },
            source: 127,
        };
        assert_eq!(ns.id(), 0x1e01557f);
        let req = Header {
            priority: 30,
            kind: Kind::Service {
                type_id: 11,
                request: true,
                dest: 125,
            },
            source: 127,
        };
        assert_eq!(req.id(), 0x1e0bfdff);
        assert_eq!(
            Header::parse(0x1e0b7dff).kind,
            Kind::Service {
                type_id: 11,
                request: false,
                dest: 125
            }
        );
        assert_eq!(Header::parse(req.id() | 0x8000_0000), req);
    }

    #[test]
    fn split_matches_reference() {
        let p = getset_request(0, &Value::Int(17), "GPS_TYPE");
        let f: Vec<String> = split(sig::PARAM_GETSET, &p, 3)
            .iter()
            .map(|f| hex(f))
            .collect();
        assert_eq!(
            f,
            ["db13000111000083", "0000000000475023", "535f5459504543"]
        );
        assert_eq!(hex(&split(sig::PARAM_GETSET, &[5, 0], 3)[0]), "0500c3");
    }

    #[test]
    fn joins_and_checks_crc() {
        let p = getset_request(0, &Value::Int(17), "GPS_TYPE");
        let id = 0x1e0bfdff;
        let now = Instant::now();
        let sigf = |_: &Kind| Some(sig::PARAM_GETSET);
        let mut r = Reassembler::default();
        let frames = split(sig::PARAM_GETSET, &p, 9);
        let mut out = None;
        for f in &frames {
            out = r.push(id, f, now, sigf);
        }
        let t = out.unwrap();
        assert_eq!((t.payload, t.transfer_id, t.frames), (p.clone(), 9, 3));
        // A corrupted byte fails the CRC.
        let mut bad = frames.clone();
        bad[1][0] ^= 1;
        let mut out = None;
        for f in &bad {
            out = r.push(id, f, now, sigf);
        }
        assert!(out.is_none());
        // A lost middle frame (toggle mismatch) drops the transfer.
        let mut out = None;
        for f in [&frames[0], &frames[2]] {
            out = r.push(id, f, now, sigf);
        }
        assert!(out.is_none());
    }
}
