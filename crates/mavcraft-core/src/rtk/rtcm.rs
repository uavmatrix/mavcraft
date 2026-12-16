//! RTCM 3 framing: find whole, CRC-checked frames in a byte stream, and read
//! the few fields the status panel shows (message type, the base station's
//! position, satellites per constellation).
//!
//! A frame is `0xD3`, six zero bits and a 10-bit payload length, the payload,
//! and a 24-bit CRC (CRC-24Q) over everything before it.

/// Longest payload a frame can carry (10-bit length).
pub const MAX_PAYLOAD: usize = 1023;
/// Bytes around the payload: 3 of header, 3 of CRC.
pub const OVERHEAD: usize = 6;
const PREAMBLE: u8 = 0xD3;

/// CRC-24Q, as RTCM 3 (and SBAS) use it.
pub fn crc24q(data: &[u8]) -> u32 {
    let mut crc: u32 = 0;
    for &b in data {
        crc ^= (b as u32) << 16;
        for _ in 0..8 {
            crc <<= 1;
            if crc & 0x100_0000 != 0 {
                crc ^= 0x186_4CFB;
            }
        }
    }
    crc & 0xFF_FFFF
}

/// Wrap a payload in a frame (for tests and the simulator).
pub fn frame(payload: &[u8]) -> Vec<u8> {
    assert!(payload.len() <= MAX_PAYLOAD);
    let mut f = Vec::with_capacity(payload.len() + OVERHEAD);
    f.push(PREAMBLE);
    f.push((payload.len() >> 8) as u8 & 0x03);
    f.push(payload.len() as u8);
    f.extend_from_slice(payload);
    let crc = crc24q(&f);
    f.extend_from_slice(&[(crc >> 16) as u8, (crc >> 8) as u8, crc as u8]);
    f
}

/// Big-endian bit reader over a payload.
pub(crate) struct Bits<'a>(pub(crate) &'a [u8]);

impl Bits<'_> {
    /// `n` (≤ 64) bits from bit `pos`; `None` past the end.
    pub(crate) fn u(&self, pos: usize, n: usize) -> Option<u64> {
        if n == 0 || n > 64 || pos + n > self.0.len() * 8 {
            return None;
        }
        let mut v: u64 = 0;
        for i in pos..pos + n {
            let bit = (self.0[i / 8] >> (7 - i % 8)) & 1;
            v = (v << 1) | bit as u64;
        }
        Some(v)
    }

    /// Two's complement signed field.
    pub(crate) fn i(&self, pos: usize, n: usize) -> Option<i64> {
        let v = self.u(pos, n)?;
        let shift = 64 - n;
        Some(((v << shift) as i64) >> shift)
    }
}

/// The message type of a payload (its first 12 bits).
pub fn message_type(payload: &[u8]) -> Option<u16> {
    Bits(payload).u(0, 12).map(|v| v as u16)
}

/// A frame found in the stream: the whole frame (what goes to the vehicle)
/// and where its payload starts.
#[derive(Debug, Clone, PartialEq)]
pub struct Frame(pub Vec<u8>);

impl Frame {
    pub fn payload(&self) -> &[u8] {
        &self.0[3..self.0.len() - 3]
    }
    pub fn message_type(&self) -> Option<u16> {
        message_type(self.payload())
    }
}

/// Finds frames in a stream that may also hold other bytes (NMEA, UBX, noise).
/// Bytes that are not part of a good frame are skipped and counted.
#[derive(Default)]
pub struct Framer {
    buf: Vec<u8>,
    /// Frames that looked right but failed the CRC.
    pub crc_errors: u64,
    /// Bytes skipped between frames.
    pub skipped: u64,
}

impl Framer {
    /// Add bytes and return every complete frame now in the buffer.
    pub fn push(&mut self, data: &[u8]) -> Vec<Frame> {
        self.scan(data, None)
    }

    /// Like [`push`](Self::push), but hands back the bytes that are not RTCM
    /// so another parser (UBX) can look at them. Returns (frames, other bytes).
    pub fn push_split(&mut self, data: &[u8]) -> (Vec<Frame>, Vec<u8>) {
        let mut other = Vec::new();
        let frames = self.scan(data, Some(&mut other));
        (frames, other)
    }

    fn scan(&mut self, data: &[u8], mut other: Option<&mut Vec<u8>>) -> Vec<Frame> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        let mut i = 0;
        let n = self.buf.len();
        let mut skip = |b: u8, skipped: &mut u64| {
            *skipped += 1;
            if let Some(o) = other.as_deref_mut() {
                o.push(b);
            }
        };
        while i < n {
            // Not a frame start: another byte, or a preamble with reserved bits set.
            if self.buf[i] != PREAMBLE || (n - i >= 2 && self.buf[i + 1] & 0xFC != 0) {
                skip(self.buf[i], &mut self.skipped);
                i += 1;
                continue;
            }
            if n - i < 3 {
                break; // need the length
            }
            let len = ((self.buf[i + 1] as usize & 0x03) << 8) | self.buf[i + 2] as usize;
            let total = len + OVERHEAD;
            if n - i < total {
                break; // wait for the rest
            }
            let crc = ((self.buf[i + len + 3] as u32) << 16)
                | ((self.buf[i + len + 4] as u32) << 8)
                | self.buf[i + len + 5] as u32;
            if crc24q(&self.buf[i..i + len + 3]) == crc {
                out.push(Frame(self.buf[i..i + total].to_vec()));
                i += total;
            } else {
                // A 0xD3 inside other data, or a damaged frame: resync one byte on.
                self.crc_errors += 1;
                skip(self.buf[i], &mut self.skipped);
                i += 1;
            }
        }
        self.buf.drain(..i);
        out
    }
}

/// GNSS constellations, as MSM message types group them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Constellation {
    Gps,
    Glonass,
    Galileo,
    Sbas,
    Qzss,
    Beidou,
    Navic,
}

/// For an MSM message (1071-1137), its constellation.
pub fn msm_constellation(msg_type: u16) -> Option<Constellation> {
    if !(1071..=1137).contains(&msg_type) || msg_type % 10 == 0 || msg_type % 10 > 7 {
        return None;
    }
    Some(match msg_type / 10 {
        107 => Constellation::Gps,
        108 => Constellation::Glonass,
        109 => Constellation::Galileo,
        110 => Constellation::Sbas,
        111 => Constellation::Qzss,
        112 => Constellation::Beidou,
        113 => Constellation::Navic,
        _ => return None,
    })
}

/// Satellites in an MSM message: the bits set in its 64-bit satellite mask.
pub fn msm_satellites(payload: &[u8]) -> Option<(Constellation, u32)> {
    let c = msm_constellation(message_type(payload)?)?;
    // type 12, station 12, epoch 30, multiple 1, IODS 3, reserved 7,
    // clock steering 2, external clock 2, smoothing 1, interval 3 = 73 bits.
    let mask = Bits(payload).u(73, 64)?;
    Some((c, mask.count_ones()))
}

/// The base station's antenna reference point, from message 1005 or 1006.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StationPos {
    pub station_id: u16,
    pub lat: f64,
    pub lon: f64,
    /// Height above the WGS84 ellipsoid, metres.
    pub height: f64,
}

/// Read 1005/1006 (stationary reference station ARP).
pub fn station_position(payload: &[u8]) -> Option<StationPos> {
    let t = message_type(payload)?;
    if t != 1005 && t != 1006 {
        return None;
    }
    let b = Bits(payload);
    let id = b.u(12, 12)? as u16;
    let x = b.i(34, 38)? as f64 * 1e-4;
    let y = b.i(74, 38)? as f64 * 1e-4;
    let z = b.i(114, 38)? as f64 * 1e-4;
    // A base that doesn't know its position yet (still surveying, or not
    // set up) can send 1005 with ECEF 0,0,0. That is no position: the
    // conversion gives NaN, which reached the page as null and crashed it.
    let r = (x * x + y * y + z * z).sqrt();
    if !(6_200_000.0..=6_600_000.0).contains(&r) {
        return None;
    }
    let (lat, lon, height) = ecef_to_llh(x, y, z);
    if !(lat.is_finite() && lon.is_finite() && height.is_finite()) {
        return None;
    }
    Some(StationPos {
        station_id: id,
        lat,
        lon,
        height,
    })
}

const WGS84_A: f64 = 6_378_137.0;
const WGS84_F: f64 = 1.0 / 298.257_223_563;

/// ECEF (m) to latitude, longitude (degrees) and ellipsoidal height (m).
pub fn ecef_to_llh(x: f64, y: f64, z: f64) -> (f64, f64, f64) {
    let e2 = WGS84_F * (2.0 - WGS84_F);
    let p = (x * x + y * y).sqrt();
    let lon = y.atan2(x);
    let mut lat = z.atan2(p * (1.0 - e2));
    let mut h = 0.0;
    for _ in 0..8 {
        let s = lat.sin();
        let n = WGS84_A / (1.0 - e2 * s * s).sqrt();
        h = p / lat.cos() - n;
        lat = z.atan2(p * (1.0 - e2 * n / (n + h)));
    }
    (lat.to_degrees(), lon.to_degrees(), h)
}

/// Latitude, longitude (degrees) and ellipsoidal height (m) to ECEF (m).
pub fn llh_to_ecef(lat: f64, lon: f64, h: f64) -> (f64, f64, f64) {
    let e2 = WGS84_F * (2.0 - WGS84_F);
    let (la, lo) = (lat.to_radians(), lon.to_radians());
    let n = WGS84_A / (1.0 - e2 * la.sin().powi(2)).sqrt();
    (
        (n + h) * la.cos() * lo.cos(),
        (n + h) * la.cos() * lo.sin(),
        (n * (1.0 - e2) + h) * la.sin(),
    )
}

/// Big-endian bit writer, for building test messages.
#[derive(Default)]
pub struct BitWriter {
    pub bytes: Vec<u8>,
    bits: usize,
}

impl BitWriter {
    pub fn put(&mut self, v: u64, n: usize) -> &mut Self {
        for i in (0..n).rev() {
            if self.bits % 8 == 0 {
                self.bytes.push(0);
            }
            let bit = ((v >> i) & 1) as u8;
            let last = self.bytes.len() - 1;
            self.bytes[last] |= bit << (7 - self.bits % 8);
            self.bits += 1;
        }
        self
    }
    pub fn put_i(&mut self, v: i64, n: usize) -> &mut Self {
        let mask = if n == 64 { u64::MAX } else { (1u64 << n) - 1 };
        self.put(v as u64 & mask, n)
    }
}

/// A 1005 payload for a station at `lat`/`lon`/`h` (tests and the simulator).
pub fn build_1005(station_id: u16, lat: f64, lon: f64, h: f64) -> Vec<u8> {
    let (x, y, z) = llh_to_ecef(lat, lon, h);
    let mut w = BitWriter::default();
    w.put(1005, 12).put(station_id as u64, 12).put(0, 6);
    w.put(1, 1).put(1, 1).put(1, 1).put(0, 1); // GPS, GLONASS, Galileo, reference station
    w.put_i((x * 1e4).round() as i64, 38).put(0, 1).put(0, 1);
    w.put_i((y * 1e4).round() as i64, 38).put(0, 2);
    w.put_i((z * 1e4).round() as i64, 38);
    w.bytes
}

/// An MSM header (no satellite data) with `sats` satellites in its mask.
pub fn build_msm_header(msg_type: u16, sats: u32) -> Vec<u8> {
    let mut w = BitWriter::default();
    w.put(msg_type as u64, 12)
        .put(0, 12)
        .put(0, 30)
        .put(0, 1)
        .put(0, 3);
    w.put(0, 7).put(0, 2).put(0, 2).put(0, 1).put(0, 3);
    let mask = if sats >= 64 {
        u64::MAX
    } else {
        ((1u64 << sats) - 1) << (64 - sats.max(1))
    };
    w.put(if sats == 0 { 0 } else { mask }, 64);
    w.put(0, 32); // signal mask
    w.bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc_known_value() {
        // CRC-24Q of "123456789".
        assert_eq!(crc24q(b"123456789"), 0xCDE703);
    }

    #[test]
    fn frames_split_anywhere_and_noise_is_skipped() {
        let a = frame(&build_1005(42, 59.9, 10.7, 120.0));
        let b = frame(&build_msm_header(1077, 9));
        let mut stream = b"$GPGGA,noise*00\r\n".to_vec();
        stream.extend(&a);
        // A stray preamble holds the next frame back until enough bytes have
        // come to fail its CRC; a live stream always brings them.
        stream.extend([0xD3, 0x00]);
        stream.extend(&b);
        stream.extend([0u8; 300]);
        for cut in 0..stream.len() {
            let mut f = Framer::default();
            let mut got = f.push(&stream[..cut]);
            got.extend(f.push(&stream[cut..]));
            assert_eq!(
                got,
                vec![Frame(a.clone()), Frame(b.clone())],
                "cut at {cut}"
            );
        }
    }

    #[test]
    fn damaged_frame_is_dropped() {
        let mut a = frame(&build_1005(1, 1.0, 2.0, 3.0));
        let n = a.len();
        a[n - 1] ^= 0xFF;
        let good = frame(&build_msm_header(1087, 5));
        a.extend(&good);
        let mut f = Framer::default();
        assert_eq!(f.push(&a), vec![Frame(good)]);
        assert_eq!(f.crc_errors, 1);
    }

    #[test]
    fn split_keeps_other_bytes() {
        let a = frame(&build_msm_header(1097, 3));
        let mut s = vec![0xB5, 0x62, 0x01];
        s.extend(&a);
        s.push(0x0A);
        let mut f = Framer::default();
        let (frames, other) = f.push_split(&s);
        assert_eq!(frames, vec![Frame(a)]);
        assert_eq!(other, vec![0xB5, 0x62, 0x01, 0x0A]);
    }

    #[test]
    fn station_without_a_position_is_none() {
        // 1005 with ECEF 0,0,0 (base not surveyed yet).
        let mut w = BitWriter::default();
        w.put(1005, 12).put(7, 12).put(0, 6).put(0, 4);
        w.put_i(0, 38).put(0, 2).put_i(0, 38).put(0, 2).put_i(0, 38);
        let p = w.bytes;
        assert_eq!(message_type(&p), Some(1005));
        assert!(station_position(&p).is_none());
        // A 19-byte payload of zeros after the header, as some receivers send.
        let mut z = vec![0u8; 19];
        z[0] = (1005 >> 4) as u8;
        z[1] = ((1005 & 0xF) << 4) as u8;
        assert!(station_position(&z).is_none());
    }

    #[test]
    fn station_position_round_trips() {
        let p = build_1005(2003, 59.123456789, 10.987654321, 87.25);
        let s = station_position(&p).unwrap();
        assert_eq!(s.station_id, 2003);
        assert!((s.lat - 59.123456789).abs() < 1e-8, "{}", s.lat);
        assert!((s.lon - 10.987654321).abs() < 1e-8);
        assert!((s.height - 87.25).abs() < 0.01, "{}", s.height);
        assert_eq!(message_type(&p), Some(1005));
    }

    #[test]
    fn msm_satellite_count() {
        let p = build_msm_header(1127, 11);
        assert_eq!(msm_satellites(&p), Some((Constellation::Beidou, 11)));
        assert_eq!(msm_constellation(1230), None);
        assert_eq!(msm_constellation(1019), None);
        assert_eq!(msm_constellation(1084), Some(Constellation::Glonass));
    }
}
