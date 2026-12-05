//! Corrections to the vehicle: each RTCM frame goes out as one or more
//! `GPS_RTCM_DATA` messages.
//!
//! A message carries 180 bytes. A longer frame is split into up to four
//! fragments that share a 5-bit sequence number; the `flags` byte holds
//! "fragmented" (bit 0), the fragment index (bits 1-2) and the sequence
//! (bits 3-7). The autopilot knows a frame is complete when a fragment is
//! shorter than 180 bytes, so a fragmented frame that is an exact multiple
//! of 180 bytes (and shorter than four fragments) ends with an empty one.

use mavlink::dialects::ardupilotmega::{MavMessage, GPS_RTCM_DATA_DATA};

/// Bytes in one `GPS_RTCM_DATA`.
pub const CHUNK: usize = 180;
/// Most bytes one frame can be split into.
pub const MAX_LEN: usize = CHUNK * 4;

/// Numbers the fragmented frames. One per correction source.
#[derive(Default)]
pub struct Fragmenter {
    seq: u8,
}

impl Fragmenter {
    /// The messages for one block of RTCM data, or `None` when it is too
    /// long to send (over 720 bytes; RTCM frames almost never are).
    pub fn split(&mut self, data: &[u8]) -> Option<Vec<MavMessage>> {
        if data.len() > MAX_LEN {
            return None;
        }
        let seq = self.seq & 0x1F;
        self.seq = self.seq.wrapping_add(1) & 0x1F;
        if data.len() < CHUNK {
            return Some(vec![msg(seq << 3, data)]);
        }
        let mut out: Vec<MavMessage> = data
            .chunks(CHUNK)
            .enumerate()
            .map(|(i, c)| msg(1 | ((i as u8) << 1) | (seq << 3), c))
            .collect();
        if data.len() % CHUNK == 0 && out.len() < 4 {
            out.push(msg(1 | ((out.len() as u8) << 1) | (seq << 3), &[]));
        }
        Some(out)
    }
}

fn msg(flags: u8, part: &[u8]) -> MavMessage {
    let mut data = [0u8; CHUNK];
    data[..part.len()].copy_from_slice(part);
    MavMessage::GPS_RTCM_DATA(GPS_RTCM_DATA_DATA {
        flags,
        len: part.len() as u8,
        data,
    })
}

/// Puts fragments back together the way an autopilot does: for tests and
/// the simulator. Returns a block when its last fragment arrives.
#[derive(Default)]
pub struct Reassembler {
    buf: Vec<u8>,
    seq: Option<u8>,
    got: u8,
    count: u8,
    total: usize,
}

impl Reassembler {
    pub fn push(&mut self, flags: u8, data: &[u8]) -> Option<Vec<u8>> {
        if flags & 1 == 0 {
            return Some(data.to_vec());
        }
        let frag = (flags >> 1) & 3;
        let seq = flags >> 3;
        if self.seq != Some(seq) || self.got & (1 << frag) != 0 {
            self.buf = vec![0; MAX_LEN];
            self.got = 0;
            self.count = 0;
        }
        self.seq = Some(seq);
        self.got |= 1 << frag;
        let at = frag as usize * CHUNK;
        self.buf[at..at + data.len()].copy_from_slice(data);
        if data.len() < CHUNK {
            self.count = frag + 1;
            self.total = at + data.len();
        } else if self.got == 0x0F {
            self.count = 4;
            self.total = MAX_LEN;
        }
        if self.count != 0 && self.got == (1u8 << self.count) - 1 {
            let out = self.buf[..self.total].to_vec();
            self.got = 0;
            self.count = 0;
            self.seq = None;
            return Some(out);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(m: &[MavMessage]) -> Vec<(u8, Vec<u8>)> {
        m.iter()
            .map(|m| match m {
                MavMessage::GPS_RTCM_DATA(d) => (d.flags, d.data[..d.len as usize].to_vec()),
                _ => unreachable!(),
            })
            .collect()
    }

    #[test]
    fn short_frame_is_one_unfragmented_message() {
        let mut f = Fragmenter::default();
        let p = parts(&f.split(&[7; 25]).unwrap());
        assert_eq!(p, vec![(0, vec![7; 25])]);
        // The sequence moves on with every frame.
        let p = parts(&f.split(&[1; 3]).unwrap());
        assert_eq!(p[0].0, 1 << 3);
    }

    #[test]
    fn long_frame_is_split_with_shared_sequence() {
        let mut f = Fragmenter::default();
        let data: Vec<u8> = (0..400).map(|i| i as u8).collect();
        let p = parts(&f.split(&data).unwrap());
        assert_eq!(p.len(), 3);
        assert_eq!(p[0].0, 0b0000_0001);
        assert_eq!(p[1].0, 0b0000_0011);
        assert_eq!(p[2].0, 0b0000_0101);
        assert_eq!(p[2].1.len(), 40);
    }

    #[test]
    fn exact_multiple_gets_an_empty_last_fragment() {
        let mut f = Fragmenter::default();
        let p = parts(&f.split(&[9; 360]).unwrap());
        assert_eq!(p.len(), 3);
        assert!(p[2].1.is_empty());
        assert_eq!(p[2].0, 0b0000_0101);
        // A single full chunk is fragmented too, or it would never complete.
        let p = parts(&f.split(&[9; 180]).unwrap());
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].0 & 1, 1);
        // Four full fragments need no empty one.
        let p = parts(&f.split(&[9; 720]).unwrap());
        assert_eq!(p.len(), 4);
        assert!(f.split(&[0; 721]).is_none());
    }

    #[test]
    fn reassembles_every_length() {
        let mut f = Fragmenter::default();
        let mut r = Reassembler::default();
        for len in [0usize, 1, 179, 180, 181, 359, 360, 361, 540, 600, 719, 720] {
            let data: Vec<u8> = (0..len).map(|i| (i * 7 + len) as u8).collect();
            let mut got = None;
            for (flags, part) in parts(&f.split(&data).unwrap()) {
                assert!(got.is_none(), "len {len}: done before the last fragment");
                got = r.push(flags, &part);
            }
            assert_eq!(got.as_deref(), Some(&data[..]), "len {len}");
        }
    }

    #[test]
    fn sequence_wraps_at_32() {
        let mut f = Fragmenter::default();
        for _ in 0..32 {
            f.split(&[0; 1]);
        }
        assert_eq!(parts(&f.split(&[0; 1]).unwrap())[0].0, 0);
    }
}
