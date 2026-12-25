//! Reads MAVLink frames, and keeps those our dialect can't read.
//!
//! The mavlink crate skips a frame whose message it doesn't know (one an
//! autopilot made up, or newer than the dialect): without the message's
//! CRC extra byte it can't check it. The sequence number of that frame was then
//! missing, and it counted as a lost packet. Here the bytes the crate skipped
//! are looked at again, and the whole frames among them are kept.
//!
//! How a frame of an unknown message is told from noise or a damaged one: the
//! CRC extra byte is the same in every frame of a message, and it can be
//! worked out from a frame. Two frames in a row have to give the same one, and
//! from then on every frame is checked with it like any other. Noise gives
//! some byte once in 256 times and then the same one again for the same id
//! practically never.

use std::collections::HashMap;
use std::io::Read;

use mavlink::consts::MAX_FRAME_SIZE;
use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::error::MessageReadError;
use mavlink::{MAVLinkMessageRaw, MAVLinkV2MessageRaw, MavlinkReader};

const STX_V2: u8 = 0xFD;
const HEADER: usize = 10;
const CHECKSUM: usize = 2;
const SIGNATURE: usize = 13;
const IFLAG_SIGNED: u8 = 1;

/// Most messages remembered. Noise adds ids that never come again.
const MAX_LEARNED: usize = 256;

pub(crate) struct FrameReader<R> {
    reader: MavlinkReader<Copied<R>>,
    learned: Learned,
}

impl<R: Read> FrameReader<R> {
    /// `capacity`: how many bytes are read ahead.
    pub(crate) fn new(capacity: usize, source: R) -> Self {
        let capacity = capacity.max(MAX_FRAME_SIZE);
        Self {
            reader: MavlinkReader::with_capacity(
                capacity,
                Copied {
                    source,
                    bytes: Vec::new(),
                    start: 0,
                    capacity,
                },
            ),
            learned: Learned::default(),
        }
    }

    /// The next frame of a message we know. Whole frames of other messages
    /// that came before it are added to `unread`.
    pub(crate) fn next(
        &mut self,
        unread: &mut Vec<MAVLinkMessageRaw>,
    ) -> Result<MAVLinkMessageRaw, MessageReadError> {
        let raw = self.reader.read_any_raw_message::<MavMessage>()?;
        let skipped = self.reader.get_mut().take_until(raw_bytes(&raw));
        self.learned.frames_in(&skipped, unread);
        Ok(raw)
    }
}

pub(crate) fn raw_bytes(raw: &MAVLinkMessageRaw) -> &[u8] {
    match raw {
        MAVLinkMessageRaw::V1(m) => m.raw_bytes(),
        MAVLinkMessageRaw::V2(m) => m.raw_bytes(),
    }
}

/// A source that keeps a copy of what was read from it and hasn't become a
/// frame yet.
struct Copied<R> {
    source: R,
    bytes: Vec<u8>,
    /// Where in `bytes` the last frame ended.
    start: usize,
    /// The most bytes the reader holds that it hasn't looked at.
    capacity: usize,
}

impl<R: Read> Read for Copied<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.source.read(buf)?;
        self.bytes.drain(..self.start);
        self.start = 0;
        self.bytes.extend_from_slice(&buf[..n]);
        // Only noise for a long time (a wrong baud rate): the reader has
        // thrown away all but the newest of it.
        if self.bytes.len() > 4 * self.capacity {
            self.bytes.drain(..self.bytes.len() - self.capacity);
        }
        Ok(n)
    }
}

impl<R> Copied<R> {
    /// The bytes skipped before `frame`, which the reader just returned.
    /// They and the frame are forgotten.
    fn take_until(&mut self, frame: &[u8]) -> Vec<u8> {
        let rest = &self.bytes[self.start..];
        // The reader takes the first good frame there is, so the first place
        // these bytes are found is the frame. Nearly always it is right here.
        let Some(at) = rest.windows(frame.len()).position(|w| w == frame) else {
            return Vec::new();
        };
        let skipped = rest[..at].to_vec();
        self.start += at + frame.len();
        skipped
    }
}

/// The CRC extra bytes of messages our dialect doesn't have.
#[derive(Default)]
struct Learned(HashMap<u32, Extra>);

struct Extra {
    byte: u8,
    /// Two frames gave this byte.
    sure: bool,
}

impl Learned {
    /// Add the whole MAVLink 2 frames in `bytes` to `out`.
    fn frames_in(&mut self, bytes: &[u8], out: &mut Vec<MAVLinkMessageRaw>) {
        let mut rest = bytes;
        while let Some(at) = rest.iter().position(|b| *b == STX_V2) {
            rest = &rest[at..];
            match self.frame_at(rest) {
                Some(Found { len, checked }) => {
                    if checked {
                        let mut raw = [0u8; MAX_FRAME_SIZE];
                        raw[..len].copy_from_slice(&rest[..len]);
                        out.push(MAVLinkMessageRaw::V2(
                            MAVLinkV2MessageRaw::from_bytes_unparsed(raw),
                        ));
                        rest = &rest[len..];
                    } else {
                        // It may be noise: look at its bytes too.
                        rest = &rest[1..];
                    }
                }
                None => rest = &rest[1..],
            }
        }
    }

    /// The frame `d` starts with, if its checksum can be right.
    fn frame_at(&mut self, d: &[u8]) -> Option<Found> {
        // Other flags change the layout: such a frame can't be read.
        if d.len() < HEADER + CHECKSUM || d[2] & !IFLAG_SIGNED != 0 {
            return None;
        }
        let end = HEADER + usize::from(d[1]);
        let signature = if d[2] & IFLAG_SIGNED != 0 {
            SIGNATURE
        } else {
            0
        };
        let len = end + CHECKSUM + signature;
        if d.len() < len {
            return None;
        }
        let id = u32::from_le_bytes([d[7], d[8], d[9], 0]);
        let byte = crc_extra(&d[1..end], u16::from_le_bytes([d[end], d[end + 1]]))?;
        let checked = match self.0.get_mut(&id) {
            Some(e) if e.byte == byte => {
                e.sure = true;
                true
            }
            // Damaged on the way.
            Some(e) if e.sure => return None,
            Some(e) => {
                e.byte = byte;
                false
            }
            None => {
                if self.0.len() >= MAX_LEARNED {
                    self.0.retain(|_, e| e.sure);
                }
                if self.0.len() < MAX_LEARNED {
                    self.0.insert(id, Extra { byte, sure: false });
                }
                false
            }
        };
        Some(Found { len, checked })
    }
}

struct Found {
    len: usize,
    /// The message's CRC extra byte is known, and the checksum is right.
    checked: bool,
}

/// The CRC extra byte that makes `crc` the checksum of `data` (a frame from
/// after its first byte to the end of its payload). There is one at most.
fn crc_extra(data: &[u8], crc: u16) -> Option<u8> {
    let (last, first) = data.split_last()?;
    let before = mavlink::calculate_crc(first, *last);
    // One step of CRC-16/MCRF4XX with every byte there is.
    (0..=u8::MAX).find(|extra| {
        let mut t = extra ^ before as u8;
        t ^= t << 4;
        let t = u16::from(t);
        (before >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4) == crc
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use mavlink::{MavHeader, MavlinkVersion};

    /// A frame of a message no dialect has.
    pub(crate) fn unknown_frame(id: u32, extra: u8, header: MavHeader, payload: &[u8]) -> Vec<u8> {
        let mut f = vec![STX_V2, payload.len() as u8, 0, 0, header.sequence];
        f.extend([header.system_id as u8, header.component_id]);
        f.extend(&id.to_le_bytes()[..3]);
        f.extend(payload);
        let crc = mavlink::calculate_crc(&f[1..], extra);
        f.extend(crc.to_le_bytes());
        f
    }

    pub(crate) fn header(sequence: u8) -> MavHeader {
        MavHeader {
            system_id: 1,
            component_id: 1,
            sequence,
        }
    }

    pub(crate) fn heartbeat(sequence: u8) -> Vec<u8> {
        let mut out = Vec::new();
        let hb = MavMessage::HEARTBEAT(Default::default());
        mavlink::write_versioned_msg(&mut out, MavlinkVersion::V2, header(sequence), &hb).unwrap();
        out
    }

    /// Gives the bytes in pieces of `step`, then no more come.
    struct Pieces<'a>(&'a [u8], usize);

    impl Read for Pieces<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.0.is_empty() {
                return Err(std::io::ErrorKind::WouldBlock.into());
            }
            let n = self.1.min(self.0.len()).min(buf.len());
            buf[..n].copy_from_slice(&self.0[..n]);
            self.0 = &self.0[n..];
            Ok(n)
        }
    }

    /// The sequence numbers in the order they come out: known, unread.
    fn read(bytes: &[u8], step: usize) -> (Vec<u8>, Vec<u8>) {
        let mut r = FrameReader::new(0, Pieces(bytes, step));
        let (mut known, mut unread) = (Vec::new(), Vec::new());
        while let Ok(raw) = r.next(&mut unread) {
            known.push(raw.sequence());
        }
        (known, unread.iter().map(|m| m.sequence()).collect())
    }

    /// Noise that is the same every run.
    fn noise(n: usize, mut x: u32) -> Vec<u8> {
        (0..n)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                x as u8
            })
            .collect()
    }

    #[test]
    fn finds_the_extra_byte_of_known_messages() {
        for msg in [
            MavMessage::HEARTBEAT(Default::default()),
            MavMessage::SYS_STATUS(Default::default()),
            MavMessage::ATTITUDE(Default::default()),
        ] {
            let mut f = Vec::new();
            mavlink::write_versioned_msg(&mut f, MavlinkVersion::V2, header(3), &msg).unwrap();
            let end = f.len() - 2;
            let crc = u16::from_le_bytes([f[end], f[end + 1]]);
            use mavlink::Message;
            assert_eq!(
                crc_extra(&f[1..end], crc),
                Some(MavMessage::extra_crc(msg.message_id()))
            );
        }
    }

    #[test]
    fn unknown_messages_are_kept_however_the_bytes_come() {
        // Payloads with frame markers in them, one that is empty, and an id
        // over 255.
        let payloads: [&[u8]; 3] = [&[0xFD, 9, 0, 0xFE, 1, 2, 0xFD], &[], &[7; 255]];
        let mut bytes = Vec::new();
        for i in 0..20u8 {
            let p = payloads[usize::from(i) % 3];
            bytes.extend(unknown_frame(206, 232, header(3 * i), p));
            bytes.extend(unknown_frame(54_321, 7, header(3 * i + 1), &[i; 9]));
            bytes.extend(heartbeat(3 * i + 2));
        }
        for step in [1, 7, 100, 10_000] {
            let (known, unread) = read(&bytes, step);
            assert_eq!(known, (0..20).map(|i| 3 * i + 2).collect::<Vec<_>>());
            // The first of each message only tells what to expect.
            let want: Vec<u8> = (3..60).filter(|s| s % 3 != 2).collect();
            assert_eq!(unread, want, "{step}");
        }
    }

    #[test]
    fn damaged_frames_are_not_kept() {
        let mut bytes = Vec::new();
        for i in 0..100u8 {
            let mut f = unknown_frame(206, 232, header(2 * i), &[i, 1, 2, 3, 4, 5]);
            // From the tenth on every other one is damaged somewhere.
            if i >= 10 && i % 2 == 0 {
                let at = usize::from(i) % (f.len() - 1) + 1;
                f[at] ^= 0x10;
            }
            bytes.extend(f);
            bytes.extend(heartbeat(2 * i + 1));
        }
        let (known, unread) = read(&bytes, 64);
        assert_eq!(known.len(), 100);
        let want: Vec<u8> = (1..100u8)
            .filter(|i| *i < 10 || i % 2 == 1)
            .map(|i| 2 * i)
            .collect();
        assert_eq!(unread, want);
    }

    #[test]
    fn noise_is_never_a_frame() {
        // A million bytes of it, with a good frame now and then.
        let mut bytes = Vec::new();
        for i in 0..200u8 {
            bytes.extend(noise(5_000, 1 + u32::from(i)));
            bytes.extend(heartbeat(i));
        }
        let (_, unread) = read(&bytes, 512);
        assert_eq!(unread, Vec::<u8>::new());
    }

    #[test]
    fn noise_does_not_pile_up() {
        let bytes = noise(200_000, 5);
        let mut r = FrameReader::new(0, Pieces(&bytes, 512));
        while r.next(&mut Vec::new()).is_ok() {}
        let kept = r.reader.get_ref();
        assert!(kept.bytes.len() <= 4 * kept.capacity + 512);
        assert!(r.learned.0.len() <= MAX_LEARNED);
    }

    #[test]
    fn a_signed_unknown_message_is_one_frame() {
        let mut bytes = Vec::new();
        for i in 0..4u8 {
            let mut f = unknown_frame(206, 232, header(2 * i), &[1, 2, 3]);
            f[2] = IFLAG_SIGNED;
            let end = f.len() - 2;
            let crc = mavlink::calculate_crc(&f[1..end], 232);
            f[end..].copy_from_slice(&crc.to_le_bytes());
            f.extend([0xFD; SIGNATURE]);
            bytes.extend(f);
            bytes.extend(heartbeat(2 * i + 1));
        }
        assert_eq!(read(&bytes, 50), (vec![1, 3, 5, 7], vec![2, 4, 6]));
    }
}
