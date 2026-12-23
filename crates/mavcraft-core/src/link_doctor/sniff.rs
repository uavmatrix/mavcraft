//! What a run of bytes from a port is: MAVLink (and who sends it), MSP, NMEA,
//! u-blox UBX, CRSF, plain text or nothing recognisable.
//!
//! Every frame is checked by its own checksum, so line noise at a wrong baud
//! rate is not mistaken for a protocol.

use std::collections::BTreeMap;

use mavlink::dialects::ardupilotmega::MavMessage;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::msp::codec::{crc8_dvb_s2, Decoder as MspDecoder};

/// What one port said, decoded.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sniff {
    pub bytes: usize,
    /// MAVLink frames with a good checksum.
    pub mav_v1: u32,
    pub mav_v2: u32,
    /// MAVLink 2 frames of a known message whose checksum is wrong.
    pub mav_bad_crc: u32,
    /// Signed MAVLink 2 frames, and how many of them our key verifies.
    pub mav_signed: u32,
    pub mav_signed_ok: u32,
    /// Unsigned RADIO_STATUS from a telemetry radio: links take it with
    /// signing on.
    pub mav_radio: u32,
    /// Every sender's HEARTBEAT, one entry per system, component and kind.
    pub heartbeats: Vec<Heartbeat>,
    /// Message ids seen per sender ("sysid/compid"), counted.
    pub senders: BTreeMap<String, u32>,
    /// Frames from one sender whose sequence number went back: two
    /// senders with the same IDs. Repeats (same number) count apart.
    pub seq_back: u32,
    pub seq_repeat: u32,
    pub seq_checked: u32,
    /// Senders ("sysid/compid") whose sequence numbers interleave.
    pub seq_clash: Vec<String>,
    /// MSP answers, and the firmware's name from MSP_FC_VARIANT.
    pub msp: u32,
    pub msp_variant: Option<String>,
    /// NMEA sentences with a good checksum, and their kinds ("GNGGA").
    pub nmea: u32,
    pub nmea_kinds: Vec<String>,
    pub ubx: u32,
    pub crsf: u32,
    /// Printable bytes, and the start of the text when most of it is.
    pub printable: usize,
    pub text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Heartbeat {
    pub sysid: u8,
    pub compid: u8,
    /// MAV_TYPE and MAV_AUTOPILOT.
    pub mav_type: u8,
    pub autopilot: u8,
    /// Sent in MAVLink 2 at least once: links read only that from vehicles.
    pub v2: bool,
    pub count: u32,
    pub signed: bool,
}

pub const MAV_TYPE_GCS: u8 = 6;
pub const MAV_AUTOPILOT_INVALID: u8 = 8;

impl Heartbeat {
    /// A flight controller or other vehicle, not a ground station, camera or other part.
    pub fn is_vehicle(&self) -> bool {
        self.autopilot != MAV_AUTOPILOT_INVALID && self.mav_type != MAV_TYPE_GCS
    }

    pub fn is_gcs(&self) -> bool {
        self.mav_type == MAV_TYPE_GCS
    }
}

/// What the bytes are, most specific first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Protocol {
    Mavlink,
    Msp,
    Nmea,
    Ubx,
    Crsf,
    Text,
    /// Bytes, but nothing that decodes: a wrong baud rate or another protocol.
    Unknown,
    Silent,
}

impl Sniff {
    pub fn mav_frames(&self) -> u32 {
        self.mav_v1 + self.mav_v2
    }

    pub fn protocol(&self) -> Protocol {
        if self.mav_frames() >= 2 {
            Protocol::Mavlink
        } else if self.msp >= 1 {
            Protocol::Msp
        } else if self.nmea >= 2 {
            Protocol::Nmea
        } else if self.ubx >= 2 {
            Protocol::Ubx
        } else if self.crsf >= 5 {
            Protocol::Crsf
        } else if self.text.is_some() {
            Protocol::Text
        } else if self.bytes > 0 {
            Protocol::Unknown
        } else {
            Protocol::Silent
        }
    }

    /// Something recognisable: no need to try other baud rates.
    pub fn decoded(&self) -> bool {
        !matches!(self.protocol(), Protocol::Unknown | Protocol::Silent)
    }

    pub fn vehicles(&self) -> impl Iterator<Item = &Heartbeat> {
        self.heartbeats.iter().filter(|h| h.is_vehicle())
    }
}

/// Decode `b`. `key`: our signing key, to check signed frames with.
pub fn sniff(b: &[u8], key: Option<&[u8; 32]>) -> Sniff {
    let mut s = Sniff {
        bytes: b.len(),
        ..Default::default()
    };
    mavlink_frames(b, key, &mut s);
    msp_frames(b, &mut s);
    nmea_sentences(b, &mut s);
    s.ubx = ubx_frames(b);
    s.crsf = crsf_frames(b);
    s.printable = b
        .iter()
        .filter(|&&c| (0x20..0x7f).contains(&c) || matches!(c, b'\r' | b'\n' | b'\t'))
        .count();
    if b.len() >= 8 && s.printable * 100 >= b.len() * 85 {
        // Start at a line break when there is one early on: what came
        // before it is the tail of a line sent before we started listening.
        let start = b
            .iter()
            .take(80)
            .position(|&c| c == b'\n')
            .map(|i| i + 1)
            .filter(|&i| b.len() - i >= 8)
            .unwrap_or(0);
        let t: String = String::from_utf8_lossy(&b[start..])
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect();
        let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
        s.text = Some(t.chars().take(120).collect());
    }
    s
}

fn known(id: u32) -> Option<u8> {
    use mavlink::Message;
    MavMessage::default_message_from_id(id)
        .is_some()
        .then(|| MavMessage::extra_crc(id))
}

/// CRC-16/MCRF4XX (X.25) as MAVLink uses it.
pub(crate) fn x25(data: &[u8], extra: u8) -> u16 {
    let mut crc: u16 = 0xffff;
    for &b in data.iter().chain(std::iter::once(&extra)) {
        let mut t = b ^ (crc & 0xff) as u8;
        t ^= t << 4;
        crc = (crc >> 8) ^ (u16::from(t) << 8) ^ (u16::from(t) << 3) ^ (u16::from(t) >> 4);
    }
    crc
}

fn mavlink_frames(b: &[u8], key: Option<&[u8; 32]>, s: &mut Sniff) {
    let mut last_seq: BTreeMap<(u8, u8), u8> = BTreeMap::new();
    let mut back: BTreeMap<(u8, u8), (u32, u32)> = BTreeMap::new();
    let mut hbs: Vec<Heartbeat> = Vec::new();
    // Frames seen lately: the same frame again is a copy (two routes), not
    // a second sender.
    let mut recent: std::collections::VecDeque<(u8, u8, u8, u32, u16)> =
        std::collections::VecDeque::new();
    let mut i = 0;
    while i < b.len() {
        let (v2, hdr) = match b[i] {
            0xfd => (true, 10),
            0xfe => (false, 6),
            _ => {
                i += 1;
                continue;
            }
        };
        if i + hdr > b.len() {
            break;
        }
        let len = b[i + 1] as usize;
        let signed = v2 && b[i + 2] & 1 != 0;
        let total = hdr + len + 2 + if signed { 13 } else { 0 };
        let (seq, sys, comp, msgid) = if v2 {
            (
                b[i + 4],
                b[i + 5],
                b[i + 6],
                u32::from(b[i + 7]) | u32::from(b[i + 8]) << 8 | u32::from(b[i + 9]) << 16,
            )
        } else {
            (b[i + 2], b[i + 3], b[i + 4], u32::from(b[i + 5]))
        };
        let Some(extra) = known(msgid) else {
            i += 1;
            continue;
        };
        // A header that claims more than is here may be noise before
        // whole frames: look on from the next byte.
        if i + total > b.len() {
            i += 1;
            continue;
        }
        let crc_at = i + hdr + len;
        let crc = u16::from_le_bytes([b[crc_at], b[crc_at + 1]]);
        if x25(&b[i + 1..crc_at], extra) != crc {
            if v2 && !signed && b[i + 2] == 0 {
                s.mav_bad_crc += 1;
            }
            i += 1;
            continue;
        }
        if v2 {
            s.mav_v2 += 1;
        } else {
            s.mav_v1 += 1;
        }
        if !signed && msgid == crate::link::RADIO_STATUS_ID {
            s.mav_radio += 1;
        }
        if signed {
            s.mav_signed += 1;
            if let Some(k) = key {
                let mut h = Sha256::new();
                h.update(k);
                h.update(&b[i..crc_at + 2 + 7]);
                if h.finalize()[..6] == b[crc_at + 9..crc_at + 15] {
                    s.mav_signed_ok += 1;
                }
            }
        }
        let frame = (sys, comp, seq, msgid, crc);
        if recent.contains(&frame) {
            s.seq_checked += 1;
            s.seq_repeat += 1;
            i += total;
            continue;
        }
        if recent.len() == 64 {
            recent.pop_front();
        }
        recent.push_back(frame);
        *s.senders.entry(format!("{sys}/{comp}")).or_default() += 1;
        if let Some(prev) = last_seq.insert((sys, comp), seq) {
            let d = seq.wrapping_sub(prev);
            let e = back.entry((sys, comp)).or_default();
            e.0 += 1;
            s.seq_checked += 1;
            // The same number with other content, or going back: another
            // sender with this ID.
            if d == 0 || d >= 128 {
                s.seq_back += 1;
                e.1 += 1;
            }
        }
        if msgid == 0 && (5..=9).contains(&len) {
            let p = &b[i + hdr..crc_at];
            let mav_type = p.get(4).copied().unwrap_or(0);
            let autopilot = p.get(5).copied().unwrap_or(0);
            match hbs.iter_mut().find(|h| {
                h.sysid == sys
                    && h.compid == comp
                    && h.mav_type == mav_type
                    && h.autopilot == autopilot
            }) {
                Some(h) => {
                    h.count += 1;
                    h.signed |= signed;
                    h.v2 |= v2;
                }
                None => hbs.push(Heartbeat {
                    sysid: sys,
                    compid: comp,
                    mav_type,
                    autopilot,
                    count: 1,
                    signed,
                    v2,
                }),
            }
        }
        i += total;
    }
    // One sender going back and forth in its own numbering: two senders.
    for ((sys, comp), (n, back)) in back {
        if n >= 12 && back * 4 >= n {
            s.seq_clash.push(format!("{sys}/{comp}"));
        }
    }
    s.heartbeats = hbs;
}

fn msp_frames(b: &[u8], s: &mut Sniff) {
    let mut d = MspDecoder::new();
    for f in d.push(b) {
        if f.request {
            continue;
        }
        s.msp += 1;
        // MSP_FC_VARIANT: four letters, "INAV", "BTFL", "ARDU".
        if f.cmd == 2 && f.payload.len() >= 4 && !f.error {
            s.msp_variant = Some(String::from_utf8_lossy(&f.payload[..4]).into_owned());
        }
    }
}

fn nmea_sentences(b: &[u8], s: &mut Sniff) {
    let mut i = 0;
    while i < b.len() {
        if b[i] != b'$' {
            i += 1;
            continue;
        }
        let end = (i + 100).min(b.len());
        let Some(star) = b[i..end].iter().position(|&c| c == b'*').map(|p| i + p) else {
            i += 1;
            continue;
        };
        if star + 3 > b.len() || star < i + 7 {
            i += 1;
            continue;
        }
        let body = &b[i + 1..star];
        let sum = body.iter().fold(0u8, |a, &c| a ^ c);
        let want = std::str::from_utf8(&b[star + 1..star + 3])
            .ok()
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        if want == Some(sum) && body.iter().all(|c| (0x20..0x7f).contains(c)) {
            s.nmea += 1;
            let kind: String = body
                .iter()
                .take_while(|&&c| c != b',')
                .map(|&c| c as char)
                .collect();
            if !kind.is_empty() && s.nmea_kinds.len() < 12 && !s.nmea_kinds.contains(&kind) {
                s.nmea_kinds.push(kind);
            }
            i = star + 3;
        } else {
            i += 1;
        }
    }
}

fn ubx_frames(b: &[u8]) -> u32 {
    let mut n = 0;
    let mut i = 0;
    while i + 8 <= b.len() {
        if b[i] != 0xb5 || b[i + 1] != 0x62 {
            i += 1;
            continue;
        }
        let len = u16::from_le_bytes([b[i + 4], b[i + 5]]) as usize;
        let end = i + 6 + len + 2;
        if len > 1024 || end > b.len() {
            i += 1;
            continue;
        }
        let (mut a, mut c) = (0u8, 0u8);
        for &x in &b[i + 2..i + 6 + len] {
            a = a.wrapping_add(x);
            c = c.wrapping_add(a);
        }
        if a == b[end - 2] && c == b[end - 1] {
            n += 1;
            i = end;
        } else {
            i += 1;
        }
    }
    n
}

/// CRSF (ExpressLRS, Crossfire): sync byte, length, type, payload, CRC8.
fn crsf_frames(b: &[u8]) -> u32 {
    let mut n = 0;
    let mut i = 0;
    while i + 4 <= b.len() {
        if !matches!(b[i], 0xc8 | 0xea | 0xee | 0xec) {
            i += 1;
            continue;
        }
        let len = b[i + 1] as usize;
        let end = i + 2 + len;
        if !(2..=62).contains(&len) || end > b.len() {
            i += 1;
            continue;
        }
        let crc = b[i + 2..end - 1]
            .iter()
            .fold(0u8, |c, &x| crc8_dvb_s2(c, x));
        if crc == b[end - 1] {
            n += 1;
            i = end;
        } else {
            i += 1;
        }
    }
    n
}

/// A MAVLink 2 HEARTBEAT from a ground station, to wake links that wait for one.
pub fn gcs_heartbeat(sysid: u8, seq: u8) -> Vec<u8> {
    // custom_mode u32, type, autopilot, base_mode, system_status, mavlink_version.
    let payload = [0, 0, 0, 0, MAV_TYPE_GCS, MAV_AUTOPILOT_INVALID, 0, 4, 3];
    frame_v2(sysid, crate::gcs::GCS_COMPID, seq, 0, &payload)
}

/// A MAVLink 2 frame (unsigned).
pub fn frame_v2(sys: u8, comp: u8, seq: u8, msgid: u32, payload: &[u8]) -> Vec<u8> {
    let mut f = vec![
        0xfd,
        payload.len() as u8,
        0,
        0,
        seq,
        sys,
        comp,
        msgid as u8,
        (msgid >> 8) as u8,
        (msgid >> 16) as u8,
    ];
    f.extend_from_slice(payload);
    let extra = known(msgid).unwrap_or(0);
    let crc = x25(&f[1..], extra);
    f.extend_from_slice(&crc.to_le_bytes());
    f
}

/// A MAVLink 1 frame.
pub fn frame_v1(sys: u8, comp: u8, seq: u8, msgid: u8, payload: &[u8]) -> Vec<u8> {
    let mut f = vec![0xfe, payload.len() as u8, seq, sys, comp, msgid];
    f.extend_from_slice(payload);
    let extra = known(u32::from(msgid)).unwrap_or(0);
    let crc = x25(&f[1..], extra);
    f.extend_from_slice(&crc.to_le_bytes());
    f
}

/// Sign a MAVLink 2 frame made by [`frame_v2`] (for tests and the simulator).
pub fn sign_v2(mut f: Vec<u8>, key: &[u8; 32], timestamp: u64) -> Vec<u8> {
    f[2] |= 1;
    let len = f[1] as usize;
    f.truncate(10 + len);
    let extra = known(u32::from(f[7]) | u32::from(f[8]) << 8 | u32::from(f[9]) << 16).unwrap_or(0);
    let crc = x25(&f[1..], extra);
    f.extend_from_slice(&crc.to_le_bytes());
    f.push(0); // link id
    f.extend_from_slice(&timestamp.to_le_bytes()[..6]);
    let mut h = Sha256::new();
    h.update(key);
    h.update(&f);
    f.extend_from_slice(&h.finalize()[..6]);
    f
}

/// A HEARTBEAT payload from a vehicle.
pub fn vehicle_heartbeat_payload(mav_type: u8, autopilot: u8) -> [u8; 9] {
    [0, 0, 0, 0, mav_type, autopilot, 0x51, 3, 3]
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::Message;

    fn hb(sys: u8, seq: u8) -> Vec<u8> {
        frame_v2(sys, 1, seq, 0, &vehicle_heartbeat_payload(2, 3))
    }

    #[test]
    fn crc_matches_the_mavlink_crate() {
        let f = hb(1, 7);
        let len = f[1] as usize;
        let want = mavlink::calculate_crc(&f[1..10 + len], MavMessage::extra_crc(0));
        assert_eq!(want, u16::from_le_bytes([f[10 + len], f[11 + len]]));
        assert_eq!(
            x25(b"123456789", 0x42),
            mavlink::calculate_crc(b"123456789", 0x42)
        );
        let s = sniff(
            &frame_v1(3, 1, 0, 0, &vehicle_heartbeat_payload(1, 12)),
            None,
        );
        assert_eq!(s.mav_v1, 1);
    }

    #[test]
    fn mavlink_vehicle_found_in_noise() {
        let mut b = vec![0x13, 0xfd, 0x55, 0xfe, 0x00];
        for seq in 0..5 {
            b.extend(hb(1, seq));
            b.extend([0xaa, 0xfd, 0x01]);
        }
        let s = sniff(&b, None);
        assert_eq!(s.protocol(), Protocol::Mavlink);
        assert_eq!(s.mav_v2, 5);
        assert_eq!(s.vehicles().count(), 1);
        assert_eq!(s.heartbeats[0].count, 5);
        assert!(s.seq_clash.is_empty());
    }

    #[test]
    fn two_senders_with_one_id_interleave() {
        let mut b = Vec::new();
        for i in 0..20u8 {
            b.extend(hb(1, i));
            b.extend(hb(1, 200u8.wrapping_add(i)));
        }
        let s = sniff(&b, None);
        assert_eq!(s.seq_clash, vec!["1/1".to_string()]);
    }

    #[test]
    fn copies_are_duplicates_and_lockstep_senders_clash() {
        // Two routes bring every frame twice, in any order: copies.
        let mut b = Vec::new();
        for i in 0..20u8 {
            let f = hb(1, i);
            b.extend(&f);
            if i % 2 == 0 {
                b.extend(&f);
            }
        }
        for i in 20..40u8 {
            b.extend(hb(1, i));
            b.extend(hb(1, i - 1));
        }
        let s = sniff(&b, None);
        assert!(s.seq_clash.is_empty());
        assert!(s.seq_repeat >= 25, "{}", s.seq_repeat);
        assert_eq!(s.heartbeats[0].count, 40);
        // Two vehicles with one ID that started together: same numbers,
        // different content.
        let mut b = Vec::new();
        for i in 0..20u8 {
            b.extend(hb(1, i));
            b.extend(frame_v2(1, 1, i, 0, &vehicle_heartbeat_payload(1, 3)));
        }
        let s = sniff(&b, None);
        assert_eq!(s.seq_clash, vec!["1/1".to_string()]);
        assert_eq!(s.seq_repeat, 0);
    }

    #[test]
    fn corrupted_frames_count_as_bad_crc() {
        let mut b = Vec::new();
        for seq in 0..6 {
            let mut f = hb(1, seq);
            if seq % 2 == 0 {
                f[12] ^= 0x40;
            }
            b.extend(f);
        }
        let s = sniff(&b, None);
        assert_eq!((s.mav_v2, s.mav_bad_crc), (3, 3));
    }

    #[test]
    fn signed_frames_are_checked_with_our_key() {
        let key = [7u8; 32];
        let mut b = Vec::new();
        for seq in 0..3 {
            b.extend(sign_v2(hb(1, seq), &key, 1000 + u64::from(seq)));
        }
        let s = sniff(&b, Some(&key));
        assert_eq!((s.mav_signed, s.mav_signed_ok), (3, 3));
        assert!(s.heartbeats[0].signed);
        let s = sniff(&b, Some(&[8u8; 32]));
        assert_eq!((s.mav_signed, s.mav_signed_ok), (3, 0));
    }

    #[test]
    fn nmea_ubx_crsf_msp_and_text() {
        let nmea = b"$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47\r\n$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A\r\n";
        let s = sniff(nmea, None);
        assert_eq!(s.protocol(), Protocol::Nmea);
        assert_eq!(s.nmea_kinds, vec!["GPGGA", "GPRMC"]);

        // UBX NAV-PVT-ish frame with a correct checksum, twice.
        let mut ubx = vec![0xb5, 0x62, 0x01, 0x07, 4, 0, 1, 2, 3, 4];
        let (mut a, mut c) = (0u8, 0u8);
        for &x in &ubx[2..] {
            a = a.wrapping_add(x);
            c = c.wrapping_add(a);
        }
        ubx.extend([a, c]);
        let s = sniff(&[ubx.clone(), ubx].concat(), None);
        assert_eq!(s.protocol(), Protocol::Ubx);

        // CRSF link statistics frames.
        let mut crsf = Vec::new();
        for i in 0..6u8 {
            let body = [0x14, i, 2, 3, 4, 5, 6, 7, 8, 9, 10];
            let crc = body.iter().fold(0u8, |c, &x| crc8_dvb_s2(c, x));
            crsf.push(0xc8);
            crsf.push(body.len() as u8 + 1);
            crsf.extend(body);
            crsf.push(crc);
        }
        assert_eq!(sniff(&crsf, None).protocol(), Protocol::Crsf);

        // An MSP_FC_VARIANT answer.
        let mut msp = b"$M>".to_vec();
        let payload = b"INAV";
        msp.push(4);
        msp.push(2);
        msp.extend(payload);
        msp.push(payload.iter().fold(4 ^ 2, |a, &x| a ^ x));
        let s = sniff(&msp, None);
        assert_eq!(s.protocol(), Protocol::Msp);
        assert_eq!(s.msp_variant.as_deref(), Some("INAV"));

        let s = sniff(b"\r\nEntering CLI Mode, type 'exit' to return\r\n# ", None);
        assert_eq!(s.protocol(), Protocol::Text);
        assert!(s.text.unwrap().starts_with("Entering CLI"));
        // Heard mid-line: the sample starts at the next line.
        let s = sniff(
            b"de, type 'exit'\r\nEntering CLI Mode, type 'exit' to return\r\n",
            None,
        );
        assert!(s.text.unwrap().starts_with("Entering CLI"));

        let noise: Vec<u8> = (0..400u32).map(|i| (i * 97 % 251) as u8 | 0x80).collect();
        assert_eq!(sniff(&noise, None).protocol(), Protocol::Unknown);
        assert_eq!(sniff(&[], None).protocol(), Protocol::Silent);
    }
}
