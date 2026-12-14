//! MSP framing: MSPv1 (`$M`) and MSPv2 (`$X`), as the iNav and Betaflight
//! firmware parse and write them (`src/main/msp/msp_serial.c` in both).
//!
//! MSPv1: `$M<` size:u8 cmd:u8 payload xor-checksum. A size of 255 on a reply
//! is a "jumbo" frame: a u16 size follows. MSPv2: `$X<` flags:u8 cmd:u16
//! size:u16 payload crc8, where the CRC (DVB-S2, poly 0xD5) covers everything
//! after the `<`. Replies have `>`, and `!` when the firmware refused the
//! command (unknown command or bad payload). Numbers are little endian.
//!
//! MavCraft sends MSPv2 only: both firmwares accept it for every command id
//! (v1 ids are valid v2 ids) and v2 replies carry 16-bit sizes, so long
//! replies such as iNav's box names fit in one frame.

/// The largest payload we accept. Both firmwares' inbound buffers are far
/// smaller; replies are bounded by their output buffers.
pub const MAX_PAYLOAD: usize = 4096;

/// CRC8 DVB-S2, as `crc8_dvb_s2` in `src/main/common/crc.c`.
pub fn crc8_dvb_s2(mut crc: u8, b: u8) -> u8 {
    crc ^= b;
    for _ in 0..8 {
        crc = if crc & 0x80 != 0 {
            (crc << 1) ^ 0xD5
        } else {
            crc << 1
        };
    }
    crc
}

fn crc8(bytes: &[u8]) -> u8 {
    bytes.iter().fold(0, |c, &b| crc8_dvb_s2(c, b))
}

/// An MSPv2 request (`$X<`).
pub fn encode_v2(cmd: u16, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(9 + payload.len());
    out.extend_from_slice(b"$X<");
    let len = payload.len() as u16;
    let start = out.len();
    out.push(0); // flags
    out.extend_from_slice(&cmd.to_le_bytes());
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(payload);
    let c = crc8(&out[start..]);
    out.push(c);
    out
}

/// An MSPv1 request (`$M<`), for commands below 255 only. Used by tests to
/// check the decoder; MavCraft itself sends v2.
pub fn encode_v1(cmd: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(6 + payload.len());
    out.extend_from_slice(b"$M<");
    out.push(payload.len() as u8);
    out.push(cmd);
    out.extend_from_slice(payload);
    let c = out[3..].iter().fold(0u8, |c, &b| c ^ b);
    out.push(c);
    out
}

/// A frame read from the flight controller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub cmd: u16,
    /// The firmware answered with `!`: it doesn't know the command or
    /// refused the payload.
    pub error: bool,
    pub payload: Vec<u8>,
    /// `<` frames are requests (only seen when something talks to us as if we
    /// were a flight controller); MavCraft ignores them.
    pub request: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Idle,
    Start,
    M,
    X,
    V1Header,
    V1Jumbo,
    V1Payload,
    V1Checksum,
    V2Header,
    V2Payload,
    V2Checksum,
}

/// Byte-at-a-time frame reader. Garbage between frames (a CLI prompt, a boot
/// message, a half frame after reconnecting) is skipped.
#[derive(Debug)]
pub struct Decoder {
    state: State,
    dir: u8,
    hdr: Vec<u8>,
    size: usize,
    cmd: u16,
    payload: Vec<u8>,
    xor: u8,
    crc: u8,
    /// Frames dropped because of a bad checksum, for the link stats.
    pub bad_frames: u32,
}

impl Default for Decoder {
    fn default() -> Self {
        Decoder {
            state: State::Idle,
            dir: 0,
            hdr: Vec::with_capacity(5),
            size: 0,
            cmd: 0,
            payload: Vec::new(),
            xor: 0,
            crc: 0,
            bad_frames: 0,
        }
    }
}

impl Decoder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed bytes; returns the complete frames in them.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Frame> {
        let mut out = Vec::new();
        for &b in bytes {
            if let Some(f) = self.byte(b) {
                out.push(f);
            }
        }
        out
    }

    fn reset(&mut self) {
        self.state = State::Idle;
    }

    fn frame(&mut self) -> Frame {
        self.state = State::Idle;
        Frame {
            cmd: self.cmd,
            error: self.dir == b'!',
            request: self.dir == b'<',
            payload: std::mem::take(&mut self.payload),
        }
    }

    fn byte(&mut self, b: u8) -> Option<Frame> {
        match self.state {
            State::Idle => {
                if b == b'$' {
                    self.state = State::Start;
                }
            }
            State::Start => {
                self.state = match b {
                    b'M' => State::M,
                    b'X' => State::X,
                    b'$' => State::Start,
                    _ => State::Idle,
                }
            }
            State::M | State::X => {
                if matches!(b, b'<' | b'>' | b'!') {
                    self.dir = b;
                    self.hdr.clear();
                    self.payload.clear();
                    self.xor = 0;
                    self.crc = 0;
                    self.state = if self.state == State::M {
                        State::V1Header
                    } else {
                        State::V2Header
                    };
                } else {
                    self.reset();
                }
            }
            State::V1Header => {
                self.hdr.push(b);
                self.xor ^= b;
                if self.hdr.len() == 2 {
                    self.size = self.hdr[0] as usize;
                    self.cmd = self.hdr[1] as u16;
                    if self.size == 255 && self.dir != b'<' {
                        self.hdr.clear();
                        self.state = State::V1Jumbo;
                    } else {
                        self.state = if self.size == 0 {
                            State::V1Checksum
                        } else {
                            State::V1Payload
                        };
                    }
                }
            }
            State::V1Jumbo => {
                self.hdr.push(b);
                self.xor ^= b;
                if self.hdr.len() == 2 {
                    self.size = u16::from_le_bytes([self.hdr[0], self.hdr[1]]) as usize;
                    if self.size > MAX_PAYLOAD {
                        self.reset();
                    } else {
                        self.state = if self.size == 0 {
                            State::V1Checksum
                        } else {
                            State::V1Payload
                        };
                    }
                }
            }
            State::V1Payload => {
                self.payload.push(b);
                self.xor ^= b;
                if self.payload.len() == self.size {
                    self.state = State::V1Checksum;
                }
            }
            State::V1Checksum => {
                if b == self.xor {
                    return Some(self.frame());
                }
                self.bad_frames += 1;
                self.reset();
            }
            State::V2Header => {
                self.hdr.push(b);
                self.crc = crc8_dvb_s2(self.crc, b);
                if self.hdr.len() == 5 {
                    self.cmd = u16::from_le_bytes([self.hdr[1], self.hdr[2]]);
                    self.size = u16::from_le_bytes([self.hdr[3], self.hdr[4]]) as usize;
                    if self.size > MAX_PAYLOAD {
                        self.reset();
                    } else {
                        self.state = if self.size == 0 {
                            State::V2Checksum
                        } else {
                            State::V2Payload
                        };
                    }
                }
            }
            State::V2Payload => {
                self.payload.push(b);
                self.crc = crc8_dvb_s2(self.crc, b);
                if self.payload.len() == self.size {
                    self.state = State::V2Checksum;
                }
            }
            State::V2Checksum => {
                if b == self.crc {
                    return Some(self.frame());
                }
                self.bad_frames += 1;
                self.reset();
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A reply as the firmware writes it (`mspSerialEncode`), for tests.
    pub(crate) fn reply_v2(cmd: u16, payload: &[u8]) -> Vec<u8> {
        let mut f = encode_v2(cmd, payload);
        f[2] = b'>';
        f
    }

    #[test]
    fn crc_matches_known_vector() {
        // MSP_API_VERSION over v2. iNav 9.1.0 SITL answered this exact request
        // with `$X>` 00 0100 0300 | 00 02 05 | a6 (protocol 0, API 2.5).
        assert_eq!(encode_v2(1, &[]), b"$X<\x00\x01\x00\x00\x00\x45".to_vec());
        let reply = b"$X>\x00\x01\x00\x03\x00\x00\x02\x05\xa6";
        let got = Decoder::new().push(reply);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].payload, vec![0, 2, 5]);
        // Standard check value of CRC-8/DVB-S2 over "123456789".
        assert_eq!(crc8(b"123456789"), 0xBC);
    }

    #[test]
    fn decodes_v2_reply_split_across_reads() {
        let f = reply_v2(0x2000, &[1, 2, 3, 4]);
        let mut d = Decoder::new();
        assert!(d.push(&f[..4]).is_empty());
        let got = d.push(&f[4..]);
        assert_eq!(
            got,
            vec![Frame {
                cmd: 0x2000,
                error: false,
                request: false,
                payload: vec![1, 2, 3, 4]
            }]
        );
    }

    #[test]
    fn decodes_v1_and_error_frames_and_skips_garbage() {
        let mut v1 = encode_v1(108, &[10, 0, 20, 0, 30, 0]);
        v1[2] = b'>';
        let mut err = encode_v2(4321, &[]);
        err[2] = b'!';
        let mut bytes = b"# CLI junk\r\n$$".to_vec();
        bytes.extend_from_slice(&v1);
        bytes.extend_from_slice(&err);
        let got = Decoder::new().push(&bytes);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].cmd, 108);
        assert_eq!(got[0].payload, vec![10, 0, 20, 0, 30, 0]);
        assert!(got[1].error);
        assert_eq!(got[1].cmd, 4321);
    }

    #[test]
    fn v1_jumbo_reply() {
        // size 255 then u16 size, checksum over size, cmd, jumbo size and payload.
        let payload: Vec<u8> = (0..300u32).map(|i| i as u8).collect();
        let mut f = b"$M>".to_vec();
        f.push(255);
        f.push(116);
        f.extend_from_slice(&(300u16).to_le_bytes());
        f.extend_from_slice(&payload);
        let c = f[3..].iter().fold(0u8, |c, &b| c ^ b);
        f.push(c);
        let got = Decoder::new().push(&f);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].payload, payload);
    }

    #[test]
    fn bad_checksum_is_dropped_and_counted() {
        let mut f = reply_v2(108, &[1, 2, 3, 4, 5, 6]);
        *f.last_mut().unwrap() ^= 0xFF;
        let mut d = Decoder::new();
        assert!(d.push(&f).is_empty());
        assert_eq!(d.bad_frames, 1);
        // The next good frame still decodes.
        assert_eq!(d.push(&reply_v2(108, &[0; 6])).len(), 1);
    }
}
