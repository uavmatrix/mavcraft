//! The little UBX we need to turn a u-blox F9 (ZED-F9P and friends) into a
//! base station: set survey-in or a fixed position, turn on the RTCM
//! messages a rover needs, and read survey-in progress (NAV-SVIN).
//!
//! Configuration uses CFG-VALSET (generation 9 receivers and later), written
//! to RAM and battery-backed RAM, never to flash.

use serde::{Deserialize, Serialize};

const SYNC: [u8; 2] = [0xB5, 0x62];

/// A whole UBX frame with its checksum.
pub fn frame(class: u8, id: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = Vec::with_capacity(payload.len() + 8);
    f.extend_from_slice(&SYNC);
    f.extend_from_slice(&[class, id, payload.len() as u8, (payload.len() >> 8) as u8]);
    f.extend_from_slice(payload);
    let (a, b) = checksum(&f[2..]);
    f.extend_from_slice(&[a, b]);
    f
}

fn checksum(data: &[u8]) -> (u8, u8) {
    data.iter().fold((0u8, 0u8), |(a, b), &x| {
        let a = a.wrapping_add(x);
        (a, b.wrapping_add(a))
    })
}

/// How the base finds its own position.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum BaseMode {
    /// Leave the receiver's configuration alone; just forward its RTCM.
    Keep,
    /// Average its own position until both limits are met.
    #[serde(rename_all = "camelCase")]
    SurveyIn {
        min_duration_s: u32,
        accuracy_m: f64,
    },
    /// A known position (height above the WGS84 ellipsoid).
    #[serde(rename_all = "camelCase")]
    Fixed {
        lat: f64,
        lon: f64,
        height_m: f64,
        accuracy_m: f64,
    },
}

// Configuration keys (u-blox F9 interface description).
const TMODE_MODE: u32 = 0x2003_0001;
const TMODE_POS_TYPE: u32 = 0x2003_0002;
const TMODE_LAT: u32 = 0x4003_0009;
const TMODE_LON: u32 = 0x4003_000A;
const TMODE_HEIGHT: u32 = 0x4003_000B;
const TMODE_LAT_HP: u32 = 0x2003_000C;
const TMODE_LON_HP: u32 = 0x2003_000D;
const TMODE_HEIGHT_HP: u32 = 0x2003_000E;
const TMODE_FIXED_POS_ACC: u32 = 0x4003_000F;
const TMODE_SVIN_MIN_DUR: u32 = 0x4003_0010;
const TMODE_SVIN_ACC_LIMIT: u32 = 0x4003_0011;

/// RTCM outputs (USB key, UART1 key, rate in navigation epochs): station
/// position, MSM4 for GPS, GLONASS, Galileo and BeiDou, GLONASS biases.
const RTCM_OUT: [(u32, u32, u8); 6] = [
    (0x2091_02C0, 0x2091_02BE, 5),
    (0x2091_0361, 0x2091_035F, 1),
    (0x2091_0366, 0x2091_0364, 1),
    (0x2091_036B, 0x2091_0369, 1),
    (0x2091_0370, 0x2091_036E, 1),
    (0x2091_0306, 0x2091_0304, 5),
];

/// One key and its value, sized by the key's storage size bits.
fn put(p: &mut Vec<u8>, key: u32, value: i64) {
    p.extend_from_slice(&key.to_le_bytes());
    let size = match (key >> 28) & 0x7 {
        1 | 2 => 1,
        3 => 2,
        4 => 4,
        _ => 8,
    };
    p.extend_from_slice(&value.to_le_bytes()[..size]);
}

/// The CFG-VALSET frame that puts the receiver in `mode` and turns on the
/// RTCM messages on USB and UART1. `None` for [`BaseMode::Keep`].
pub fn configure(mode: &BaseMode) -> Option<Vec<u8>> {
    // version 0, layers RAM + BBR, reserved.
    let mut p = vec![0x00, 0x03, 0x00, 0x00];
    match *mode {
        BaseMode::Keep => return None,
        BaseMode::SurveyIn {
            min_duration_s,
            accuracy_m,
        } => {
            put(&mut p, TMODE_MODE, 1);
            put(&mut p, TMODE_SVIN_MIN_DUR, min_duration_s.max(1) as i64);
            put(&mut p, TMODE_SVIN_ACC_LIMIT, tenth_mm(accuracy_m));
        }
        BaseMode::Fixed {
            lat,
            lon,
            height_m,
            accuracy_m,
        } => {
            let (lat, lat_hp) = split_deg(lat);
            let (lon, lon_hp) = split_deg(lon);
            let mm10 = (height_m * 10_000.0).round() as i64; // 0.1 mm
            let (h_cm, h_hp) = (mm10 / 100, mm10 % 100);
            put(&mut p, TMODE_MODE, 2);
            put(&mut p, TMODE_POS_TYPE, 1); // LLH
            put(&mut p, TMODE_LAT, lat);
            put(&mut p, TMODE_LAT_HP, lat_hp);
            put(&mut p, TMODE_LON, lon);
            put(&mut p, TMODE_LON_HP, lon_hp);
            put(&mut p, TMODE_HEIGHT, h_cm);
            put(&mut p, TMODE_HEIGHT_HP, h_hp);
            put(&mut p, TMODE_FIXED_POS_ACC, tenth_mm(accuracy_m));
        }
    }
    for (usb, uart1, rate) in RTCM_OUT {
        put(&mut p, usb, rate as i64);
        put(&mut p, uart1, rate as i64);
    }
    Some(frame(0x06, 0x8A, &p))
}

fn tenth_mm(m: f64) -> i64 {
    (m.max(0.0001) * 10_000.0).round().min(u32::MAX as f64) as i64
}

/// Degrees as 1e-7 units plus the 1e-9 remainder (-99..=99).
fn split_deg(deg: f64) -> (i64, i64) {
    let nano = (deg * 1e9).round() as i64;
    (nano / 100, nano % 100)
}

/// A poll for NAV-SVIN.
pub fn poll_svin() -> Vec<u8> {
    frame(0x01, 0x3B, &[])
}

/// Survey-in progress from NAV-SVIN.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SurveyIn {
    pub active: bool,
    /// The position is good enough and the base is sending it.
    pub valid: bool,
    pub duration_s: u32,
    /// Current accuracy of the averaged position, metres.
    pub accuracy_m: f64,
    pub observations: u32,
}

pub fn parse_svin(payload: &[u8]) -> Option<SurveyIn> {
    if payload.len() < 40 {
        return None;
    }
    let u4 = |i: usize| u32::from_le_bytes(payload[i..i + 4].try_into().unwrap());
    Some(SurveyIn {
        duration_s: u4(8),
        accuracy_m: u4(28) as f64 / 10_000.0,
        observations: u4(32),
        valid: payload[36] == 1,
        active: payload[37] == 1,
    })
}

/// A UBX message from the receiver.
#[derive(Debug, Clone, PartialEq)]
pub struct Msg {
    pub class: u8,
    pub id: u8,
    pub payload: Vec<u8>,
}

impl Msg {
    /// UBX-ACK-ACK / ACK-NAK for a configuration message: (acked, class, id).
    pub fn ack(&self) -> Option<(bool, u8, u8)> {
        (self.class == 0x05 && self.id <= 1 && self.payload.len() >= 2)
            .then(|| (self.id == 1, self.payload[0], self.payload[1]))
    }
}

/// Finds UBX frames in the bytes the RTCM framer did not want.
#[derive(Default)]
pub struct Parser {
    buf: Vec<u8>,
}

impl Parser {
    pub fn push(&mut self, data: &[u8]) -> Vec<Msg> {
        self.buf.extend_from_slice(data);
        let mut out = Vec::new();
        let mut i = 0;
        let n = self.buf.len();
        while i + 1 < n {
            if self.buf[i] != SYNC[0] || self.buf[i + 1] != SYNC[1] {
                i += 1;
                continue;
            }
            if n - i < 6 {
                break;
            }
            let len = self.buf[i + 4] as usize | (self.buf[i + 5] as usize) << 8;
            if len > 4096 {
                i += 1;
                continue;
            }
            if n - i < len + 8 {
                break;
            }
            let (a, b) = checksum(&self.buf[i + 2..i + 6 + len]);
            if a == self.buf[i + 6 + len] && b == self.buf[i + 7 + len] {
                out.push(Msg {
                    class: self.buf[i + 2],
                    id: self.buf[i + 3],
                    payload: self.buf[i + 6..i + 6 + len].to_vec(),
                });
                i += len + 8;
            } else {
                i += 1;
            }
        }
        // Keep a possible partial frame (or a lone first sync byte).
        let keep_from = if i < n && self.buf[i] == SYNC[0] {
            i
        } else {
            n
        };
        self.buf.drain(..keep_from.min(n));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksum_of_a_known_frame() {
        // UBX-MON-VER poll: B5 62 0A 04 00 00 0E 34.
        assert_eq!(
            frame(0x0A, 0x04, &[]),
            vec![0xB5, 0x62, 0x0A, 0x04, 0, 0, 0x0E, 0x34]
        );
    }

    #[test]
    fn survey_in_valset() {
        let f = configure(&BaseMode::SurveyIn {
            min_duration_s: 120,
            accuracy_m: 2.0,
        })
        .unwrap();
        let mut p = Parser::default();
        let m = p.push(&f);
        assert_eq!(m.len(), 1);
        assert_eq!((m[0].class, m[0].id), (0x06, 0x8A));
        let pl = &m[0].payload;
        assert_eq!(&pl[..4], &[0, 3, 0, 0]);
        // MODE = 1 (1-byte value), then MIN_DUR = 120 (4 bytes), ACC_LIMIT = 20000.
        assert_eq!(&pl[4..9], &[0x01, 0x00, 0x03, 0x20, 1]);
        assert_eq!(&pl[9..17], &[0x10, 0x00, 0x03, 0x40, 120, 0, 0, 0]);
        assert_eq!(&pl[17..25], &[0x11, 0x00, 0x03, 0x40, 0x20, 0x4E, 0, 0]);
        // 3 TMODE keys + 12 RTCM outputs.
        assert_eq!(pl.len(), 4 + 5 + 8 + 8 + 12 * 5);
        assert!(configure(&BaseMode::Keep).is_none());
    }

    #[test]
    fn fixed_position_high_precision_parts() {
        assert_eq!(split_deg(59.123456789), (591_234_567, 89));
        assert_eq!(split_deg(-10.000000051), (-100_000_000, -51));
        let f = configure(&BaseMode::Fixed {
            lat: 59.123456789,
            lon: -10.000000051,
            height_m: 87.1234,
            accuracy_m: 0.02,
        })
        .unwrap();
        let pl = &Parser::default().push(&f)[0].payload;
        // HEIGHT 8712 cm, HEIGHT_HP 34 (0.1 mm).
        let at = pl
            .windows(4)
            .position(|w| w == TMODE_HEIGHT.to_le_bytes())
            .unwrap();
        assert_eq!(
            i32::from_le_bytes(pl[at + 4..at + 8].try_into().unwrap()),
            8712
        );
        let at = pl
            .windows(4)
            .position(|w| w == TMODE_HEIGHT_HP.to_le_bytes())
            .unwrap();
        assert_eq!(pl[at + 4] as i8, 34);
    }

    #[test]
    fn parses_svin_and_ack_between_noise() {
        let mut svin = vec![0u8; 40];
        svin[8..12].copy_from_slice(&75u32.to_le_bytes());
        svin[28..32].copy_from_slice(&15_000u32.to_le_bytes());
        svin[32..36].copy_from_slice(&70u32.to_le_bytes());
        svin[37] = 1;
        let mut s = b"$GNGGA,junk\r\n".to_vec();
        s.extend(frame(0x01, 0x3B, &svin));
        s.extend(frame(0x05, 0x01, &[0x06, 0x8A]));
        let mut p = Parser::default();
        let mut got = Vec::new();
        for b in s.chunks(7) {
            got.extend(p.push(b));
        }
        assert_eq!(got.len(), 2);
        let sv = parse_svin(&got[0].payload).unwrap();
        assert_eq!(sv.duration_s, 75);
        assert!((sv.accuracy_m - 1.5).abs() < 1e-9);
        assert!(sv.active && !sv.valid);
        assert_eq!(got[1].ack(), Some((true, 0x06, 0x8A)));
    }
}
