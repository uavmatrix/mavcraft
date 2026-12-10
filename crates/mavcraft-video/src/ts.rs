//! MPEG transport stream (ISO/IEC 13818-1) over UDP: H.264 or H.265 video,
//! as sent by `ffmpeg -f mpegts udp://...`, GStreamer `mpegtsmux ! udpsink`,
//! many video transmitters, HDMI encoders and digital links. Plain TS
//! datagrams (7 × 188 bytes is usual) and TS inside RTP (payload type 33,
//! RFC 2250) are both taken.
//!
//! The demuxer reads the PAT and PMT to find the first H.264/H.265 stream,
//! reassembles its PES packets and hands each one (one access unit) to the
//! same assembler the RTP path uses, so the UI gets the same events.

use std::collections::HashMap;

use crate::rtp::{Codec, H264Depacketizer};
use crate::VideoEvent;

pub const TS_PACKET: usize = 188;
const SYNC: u8 = 0x47;
const PID_PAT: u16 = 0;
/// PMT stream types for the codecs WebCodecs decodes.
const STREAM_H264: u8 = 0x1b;
const STREAM_H265: u8 = 0x24;
/// A PES that grows past this is not video we can show (or is broken).
const MAX_PES: usize = 8 << 20;

/// True if a datagram is a whole number of TS packets.
pub fn is_ts(b: &[u8]) -> bool {
    !b.is_empty() && b.len() % TS_PACKET == 0 && b.chunks_exact(TS_PACKET).all(|p| p[0] == SYNC)
}

/// The TS payload of an RTP packet that carries MPEG-TS (payload type 33).
pub fn rtp_ts_payload(b: &[u8]) -> Option<&[u8]> {
    if b.len() < 12 || b[0] >> 6 != 2 || b[1] & 0x7f != 33 {
        return None;
    }
    let cc = (b[0] & 0x0f) as usize;
    let mut len = 12 + cc * 4;
    if b[0] & 0x10 != 0 {
        let ext = b.get(len + 2..len + 4)?;
        len += 4 + u16::from_be_bytes([ext[0], ext[1]]) as usize * 4;
    }
    let mut end = b.len();
    if b[0] & 0x20 != 0 {
        end = end.checked_sub(*b.last()? as usize)?;
    }
    let p = b.get(len..end)?;
    is_ts(p).then_some(p)
}

#[derive(Default)]
pub struct TsDemuxer {
    pmt_pid: Option<u16>,
    video: Option<(u16, Codec)>,
    /// Section bytes being collected, per PSI pid.
    psi: HashMap<u16, Vec<u8>>,
    /// Continuity counter last seen on the video pid.
    cc: Option<u8>,
    pes: Vec<u8>,
    /// Bytes the PES header says the packet has (0: unbounded, ends at the next start).
    pes_len: usize,
    pes_damaged: bool,
    in_pes: bool,
    last_pts: Option<u32>,
    au: Option<H264Depacketizer>,
    /// Continuity errors since the last call to [`Self::take_lost`].
    lost: u16,
    /// Whether a stuffed packet ends a PES on this stream (see [`stuffed`]);
    /// turned off if the sender stuffs in the middle of one.
    no_stuff_end: bool,
    ended_on_stuffing: bool,
}

impl TsDemuxer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Codec of the video stream, once the PMT named it.
    pub fn codec(&self) -> Option<&'static str> {
        self.video.map(|(_, c)| match c {
            Codec::H264 => "h264",
            Codec::H265 => "h265",
        })
    }

    /// TS packets that went missing on the video stream since the last call.
    pub fn take_lost(&mut self) -> u16 {
        std::mem::take(&mut self.lost)
    }

    /// Feed one datagram of TS packets; returns config and frame events.
    pub fn push(&mut self, datagram: &[u8]) -> Vec<VideoEvent> {
        let mut out = Vec::new();
        for p in datagram.chunks_exact(TS_PACKET) {
            self.packet(p, &mut out);
        }
        out
    }

    fn packet(&mut self, p: &[u8], out: &mut Vec<VideoEvent>) {
        if p[0] != SYNC || p[1] & 0x80 != 0 {
            // Lost sync, or the transport error indicator is set.
            if p.len() > 2 && self.video.is_some_and(|v| v.0 == pid_of(p)) {
                self.pes_damaged = true;
            }
            return;
        }
        let pid = pid_of(p);
        let start = p[1] & 0x40 != 0;
        let afc = (p[3] >> 4) & 3;
        let cc = p[3] & 0x0f;
        let mut off = 4;
        let stuffed = afc & 2 != 0 && stuffed(p);
        if afc & 2 != 0 {
            off += 1 + p[4] as usize;
            // Discontinuity indicator: the counter may jump, that's no loss.
            if p[4] > 0 && p[5] & 0x80 != 0 && self.video.is_some_and(|v| v.0 == pid) {
                self.cc = None;
            }
        }
        if afc & 1 == 0 || off >= TS_PACKET {
            return;
        }
        let payload = &p[off..];
        if pid == PID_PAT || Some(pid) == self.pmt_pid {
            self.psi(pid, start, payload);
            return;
        }
        let Some((vpid, codec)) = self.video else {
            return;
        };
        if pid != vpid {
            return;
        }
        if let Some(last) = self.cc {
            if cc == last {
                // Duplicate packet (allowed once by the standard).
                return;
            }
            let gap = cc.wrapping_sub(last) & 0x0f;
            if gap != 1 {
                self.pes_damaged = true;
                self.lost = self
                    .lost
                    .saturating_add(u16::from(gap.wrapping_sub(1) & 0x0f));
            }
        }
        self.cc = Some(cc);
        if start {
            self.finish_pes(codec, out);
            self.in_pes = true;
            self.pes.clear();
            self.pes_len = 0;
        } else if !self.in_pes {
            if self.ended_on_stuffing {
                // The PES went on after a stuffed packet: this sender stuffs
                // mid-PES, so wait for the next start from now on. The frame
                // already sent was cut short.
                self.no_stuff_end = true;
                self.pes_damaged = true;
            }
            return;
        }
        self.ended_on_stuffing = false;
        self.pes.extend_from_slice(payload);
        if self.pes.len() > MAX_PES {
            self.in_pes = false;
            self.pes.clear();
            self.pes_damaged = true;
            return;
        }
        if self.pes_len == 0 && self.pes.len() >= 6 {
            let n = u16::from_be_bytes([self.pes[4], self.pes[5]]) as usize;
            self.pes_len = if n == 0 { usize::MAX } else { 6 + n };
        }
        // A PES of known length is done as soon as it is whole: no need to
        // wait for the next one to start (one frame less latency).
        if self.pes_len != usize::MAX && self.pes_len != 0 && self.pes.len() >= self.pes_len {
            self.pes.truncate(self.pes_len);
            self.finish_pes(codec, out);
        } else if stuffed && !self.no_stuff_end {
            // A PES starts in a fresh TS packet, so muxers pad the last
            // packet of the one before with adaptation-field stuffing. That
            // marks the end of an unbounded video PES a frame earlier than
            // the next start would.
            self.finish_pes(codec, out);
            self.ended_on_stuffing = true;
        }
    }

    /// Hand the PES collected so far to the assembler as one access unit.
    fn finish_pes(&mut self, codec: Codec, out: &mut Vec<VideoEvent>) {
        if !std::mem::replace(&mut self.in_pes, false) {
            return;
        }
        let pes = std::mem::take(&mut self.pes);
        let damaged = std::mem::replace(&mut self.pes_damaged, false);
        let Some((pts, es)) = parse_pes(&pes) else {
            return;
        };
        let ts = match pts {
            Some(p) => p as u32,
            // No PTS: assume 30 fps after the last one.
            None => self.last_pts.map_or(0, |t| t.wrapping_add(3000)),
        };
        self.last_pts = Some(ts);
        let nals = split_annex_b(es);
        if nals.is_empty() {
            return;
        }
        let au = self.au.get_or_insert_with(H264Depacketizer::new);
        out.extend(au.push_au(codec, nals, ts, damaged));
    }

    fn psi(&mut self, pid: u16, start: bool, payload: &[u8]) {
        let buf = self.psi.entry(pid).or_default();
        if start {
            let ptr = payload[0] as usize;
            buf.clear();
            match payload.get(1 + ptr..) {
                Some(s) => buf.extend_from_slice(s),
                None => return,
            }
        } else if buf.is_empty() {
            return;
        } else {
            buf.extend_from_slice(payload);
        }
        if buf.len() < 3 {
            return;
        }
        let len = 3 + (u16::from_be_bytes([buf[1], buf[2]]) & 0x0fff) as usize;
        if buf.len() < len {
            if buf.len() > 4096 {
                buf.clear();
            }
            return;
        }
        let sec = std::mem::take(buf);
        let sec = &sec[..len];
        // Header (8 bytes) + entries + CRC (4 bytes).
        if len < 12 {
            return;
        }
        let body = &sec[8..len - 4];
        match sec[0] {
            0x00 if pid == PID_PAT => {
                let pmt = body
                    .chunks_exact(4)
                    .find(|e| u16::from_be_bytes([e[0], e[1]]) != 0)
                    .map(|e| u16::from_be_bytes([e[2], e[3]]) & 0x1fff);
                if pmt.is_some() && pmt != self.pmt_pid {
                    self.pmt_pid = pmt;
                }
            }
            0x02 if Some(pid) == self.pmt_pid => {
                if body.len() < 4 {
                    return;
                }
                let info = (u16::from_be_bytes([body[2], body[3]]) & 0x0fff) as usize;
                let mut es = body.get(4 + info..).unwrap_or(&[]);
                let mut found = None;
                while es.len() >= 5 {
                    let st = es[0];
                    let epid = u16::from_be_bytes([es[1], es[2]]) & 0x1fff;
                    let n = (u16::from_be_bytes([es[3], es[4]]) & 0x0fff) as usize;
                    let codec = match st {
                        STREAM_H264 => Some(Codec::H264),
                        STREAM_H265 => Some(Codec::H265),
                        _ => None,
                    };
                    if let Some(c) = codec {
                        found = Some((epid, c));
                        break;
                    }
                    es = es.get(5 + n..).unwrap_or(&[]);
                }
                if found.is_some() && found != self.video {
                    // New or changed stream: start the picture over.
                    self.video = found;
                    self.cc = None;
                    self.pes.clear();
                    self.in_pes = false;
                    self.au = None;
                }
            }
            _ => {}
        }
    }
}

/// True if a TS packet's adaptation field ends in stuffing bytes: longer
/// than the fields its flags declare. Unknown when private data or an
/// extension is present (false).
fn stuffed(p: &[u8]) -> bool {
    let n = p[4] as usize;
    if n == 0 {
        // A zero-length adaptation field is the one-byte stuffing form.
        return true;
    }
    let flags = p[5];
    if flags & 0x03 != 0 {
        return false;
    }
    let declared = 1
        + if flags & 0x10 != 0 { 6 } else { 0 }
        + if flags & 0x08 != 0 { 6 } else { 0 }
        + usize::from(flags & 0x04 != 0);
    n > declared
}

fn pid_of(p: &[u8]) -> u16 {
    u16::from_be_bytes([p[1], p[2]]) & 0x1fff
}

/// PTS (33 bits, 90 kHz) and the elementary stream bytes of a PES packet.
fn parse_pes(b: &[u8]) -> Option<(Option<u64>, &[u8])> {
    if b.len() < 9 || b[..3] != [0, 0, 1] {
        return None;
    }
    let flags = b[7];
    let hdr = 9 + b[8] as usize;
    let es = b.get(hdr..)?;
    // The PTS is the first optional field: 5 bytes inside the header, with
    // marker bits set (prefix 0010 or 0011, and bit 0 of bytes 9, 11, 13).
    let p = &b[9..hdr.min(b.len())];
    let pts = (flags & 0x80 != 0
        && p.len() >= 5
        && p[0] >> 4 & 0x0e == 0x02
        && p[0] & 1 == 1
        && p[2] & 1 == 1
        && p[4] & 1 == 1)
        .then(|| {
            (u64::from(p[0] >> 1 & 0x07) << 30)
                | (u64::from(p[1]) << 22)
                | (u64::from(p[2] >> 1) << 15)
                | (u64::from(p[3]) << 7)
                | u64::from(p[4] >> 1)
        });
    Some((pts, es))
}

/// NAL units of an Annex B byte stream (start codes removed).
pub fn split_annex_b(b: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    let mut start: Option<usize> = None;
    while i + 3 <= b.len() {
        if b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1 {
            if let Some(s) = start {
                push_nal(&mut out, &b[s..i]);
            }
            i += 3;
            start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(s) = start {
        push_nal(&mut out, &b[s..]);
    }
    out
}

fn push_nal(out: &mut Vec<Vec<u8>>, mut n: &[u8]) {
    // The zero of a 4-byte start code (and trailing zero padding) belongs to no NAL.
    while let [rest @ .., 0] = n {
        n = rest;
    }
    if !n.is_empty() {
        out.push(n.to_vec());
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A tiny TS muxer for tests: PAT, PMT and PES packets on pid 0x100.
    pub struct Mux {
        cc: HashMap<u16, u8>,
        pub stream_type: u8,
    }

    impl Mux {
        pub fn new(stream_type: u8) -> Self {
            Self {
                cc: HashMap::new(),
                stream_type,
            }
        }

        fn next_cc(&mut self, pid: u16) -> u8 {
            let c = self.cc.entry(pid).or_insert(15);
            *c = (*c + 1) & 0x0f;
            *c
        }

        fn section(&mut self, pid: u16, sec: &[u8]) -> Vec<u8> {
            let mut p = vec![
                SYNC,
                0x40 | (pid >> 8) as u8,
                pid as u8,
                0x10 | self.next_cc(pid),
            ];
            p.push(0); // pointer field
            p.extend_from_slice(sec);
            p.resize(TS_PACKET, 0xff);
            p
        }

        pub fn psi(&mut self) -> Vec<u8> {
            // PAT: program 1 -> PMT pid 0x1000. CRCs are not checked.
            let pat = [
                0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 0, 0, 0, 0,
            ];
            let st = self.stream_type;
            let pmt = [
                0x02, 0xb0, 18, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0, st, 0xe1, 0x00, 0xf0, 0, 0,
                0, 0, 0,
            ];
            let mut v = self.section(0, &pat);
            v.extend(self.section(0x1000, &pmt));
            v
        }

        /// One access unit (Annex B) as TS packets, PES length set if `sized`.
        pub fn pes(&mut self, pts: u64, es: &[u8], sized: bool) -> Vec<Vec<u8>> {
            let mut pes = vec![0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5];
            pes.push(0x21 | ((pts >> 29) as u8 & 0x0e));
            pes.push((pts >> 22) as u8);
            pes.push(((pts >> 14) as u8 & 0xfe) | 1);
            pes.push((pts >> 7) as u8);
            pes.push(((pts << 1) as u8 & 0xfe) | 1);
            pes.extend_from_slice(es);
            if sized {
                let n = (pes.len() - 6) as u16;
                pes[4..6].copy_from_slice(&n.to_be_bytes());
            }
            let mut out = Vec::new();
            let mut first = true;
            let mut rest = &pes[..];
            while !rest.is_empty() {
                let room = TS_PACKET - 4;
                let take = rest.len().min(room);
                let pid: u16 = 0x100;
                let mut p = vec![
                    SYNC,
                    if first { 0x40 } else { 0 } | (pid >> 8) as u8,
                    pid as u8,
                    0,
                ];
                let cc = self.next_cc(pid);
                if take < room {
                    // Stuff with an adaptation field.
                    let af = room - take;
                    p[3] = 0x30 | cc;
                    p.push((af - 1) as u8);
                    if af > 1 {
                        p.push(0);
                        p.resize(4 + af, 0xff);
                    }
                } else {
                    p[3] = 0x10 | cc;
                }
                p.extend_from_slice(&rest[..take]);
                rest = &rest[take..];
                first = false;
                out.push(p);
            }
            out
        }
    }

    const SPS: [u8; 5] = [0x67, 0x42, 0xc0, 0x1f, 0xda];
    const PPS: [u8; 4] = [0x68, 0xce, 0x3c, 0x80];

    fn annex_b(nals: &[&[u8]]) -> Vec<u8> {
        let mut v = Vec::new();
        for n in nals {
            v.extend_from_slice(&[0, 0, 0, 1]);
            v.extend_from_slice(n);
        }
        v
    }

    #[test]
    fn detects_ts_and_rtp_ts() {
        let mut m = Mux::new(STREAM_H264);
        let psi = m.psi();
        assert!(is_ts(&psi));
        assert!(!is_ts(&psi[..187]));
        let mut rtp = vec![0x80, 33, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1];
        rtp.extend_from_slice(&psi);
        assert_eq!(rtp_ts_payload(&rtp), Some(&psi[..]));
        rtp[1] = 96;
        assert_eq!(rtp_ts_payload(&rtp), None);
    }

    #[test]
    fn pts_only_from_a_valid_header() {
        let pts: u64 = 0x1_2345_6789;
        let mut pes = vec![0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5];
        pes.push(0x21 | ((pts >> 29) as u8 & 0x0e));
        pes.push((pts >> 22) as u8);
        pes.push(((pts >> 14) as u8 & 0xfe) | 1);
        pes.push((pts >> 7) as u8);
        pes.push(((pts << 1) as u8 & 0xfe) | 1);
        pes.push(0x65);
        assert_eq!(parse_pes(&pes), Some((Some(pts), &[0x65u8][..])));
        // Header data too short to hold a PTS: none, and the ES starts after it.
        let mut short = pes.clone();
        short[8] = 2;
        assert_eq!(parse_pes(&short).map(|r| r.0), Some(None));
        // Marker bits missing: no PTS.
        let mut bad = pes.clone();
        bad[13] &= 0xfe;
        assert_eq!(parse_pes(&bad).map(|r| r.0), Some(None));
    }

    #[test]
    fn annex_b_split() {
        let b = [
            0, 0, 0, 1, 0x67, 1, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 3, 0,
        ];
        assert_eq!(
            split_annex_b(&b),
            vec![vec![0x67, 1], vec![0x68, 2], vec![0x65, 3]]
        );
    }

    #[test]
    fn h264_frames_from_ts() {
        let mut m = Mux::new(STREAM_H264);
        let mut d = TsDemuxer::new();
        assert!(d.push(&m.psi()).is_empty());
        assert_eq!(d.codec(), Some("h264"));
        // A large IDR, spread over many TS packets, with a known PES length.
        let mut idr = vec![0x65u8];
        idr.extend((0..2000).map(|i| (i % 250 + 1) as u8));
        let es = annex_b(&[&[0x09, 0xf0], &SPS, &PPS, &idr]);
        let mut ev = Vec::new();
        for p in m.pes(900_000, &es, true) {
            ev.extend(d.push(&p));
        }
        // Sized PES: out as soon as it's whole.
        assert_eq!(ev.len(), 2, "{ev:?}");
        assert!(
            matches!(&ev[0], VideoEvent::Config { codec, width: 0..=4096, .. } if codec == "avc1.42c01f")
        );
        match &ev[1] {
            VideoEvent::Frame {
                key,
                data,
                timestamp_us,
            } => {
                assert!(key);
                assert_eq!(*timestamp_us, 0);
                // AUD, SPS and PPS are not part of the frame.
                assert_eq!(&data[..4], &(idr.len() as u32).to_be_bytes());
                assert_eq!(&data[4..], &idr[..]);
            }
            _ => panic!(),
        }
        // Unsized PES whose last packet is stuffed: out at once too.
        let mut ev = Vec::new();
        for p in m.pes(903_000, &annex_b(&[&[0x41, 7, 7]]), false) {
            ev.extend(d.push(&p));
        }
        match &ev[..] {
            [VideoEvent::Frame {
                key: false,
                timestamp_us,
                data,
            }] => {
                assert_eq!(*timestamp_us, 33_333);
                assert_eq!(data, &[0, 0, 0, 3, 0x41, 7, 7]);
            }
            _ => panic!("{ev:?}"),
        }
        // Unsized PES that fills its packets exactly: out when the next starts.
        let mut ev = Vec::new();
        let exact = vec![0x41u8; 184 * 2 - 14 - 4];
        for p in m.pes(906_000, &annex_b(&[&exact]), false) {
            ev.extend(d.push(&p));
        }
        assert!(ev.is_empty(), "{ev:?}");
        for p in m.pes(909_000, &annex_b(&[&[0x41, 8, 8]]), false) {
            ev.extend(d.push(&p));
        }
        assert_eq!(ev.len(), 2);
        assert!(matches!(
            &ev[0],
            VideoEvent::Frame {
                timestamp_us: 66_666,
                ..
            }
        ));
    }

    #[test]
    fn mid_pes_stuffing_turns_the_shortcut_off() {
        let mut m = Mux::new(STREAM_H264);
        let mut d = TsDemuxer::new();
        d.push(&m.psi());
        for p in m.pes(0, &annex_b(&[&SPS, &PPS, &[0x65, 1]]), false) {
            d.push(&p);
        }
        // A frame in two packets, the first stuffed (an odd muxer).
        let mut pkts = m.pes(3000, &annex_b(&[&[0x41u8; 300]]), false);
        let tail = pkts.pop().unwrap();
        let mut first = pkts.pop().unwrap();
        // Re-pack the first packet with 10 bytes of stuffing, dropping as much payload.
        let payload = first[4..].to_vec();
        first.truncate(4);
        first[3] |= 0x20;
        first.extend_from_slice(&[9, 0]);
        first.extend(std::iter::repeat_n(0xff, 8));
        first.extend_from_slice(&payload[..184 - 10]);
        d.push(&first);
        d.push(&tail);
        assert!(d.no_stuff_end);
    }

    #[test]
    fn lost_packet_waits_for_next_keyframe() {
        let mut m = Mux::new(STREAM_H264);
        let mut d = TsDemuxer::new();
        d.push(&m.psi());
        let mut idr = vec![0x65u8];
        idr.extend(std::iter::repeat_n(1u8, 400));
        for p in m.pes(0, &annex_b(&[&SPS, &PPS, &idr]), true) {
            d.push(&p);
        }
        // A P frame that loses its middle packet is dropped...
        let mut big = vec![0x41u8];
        big.extend(std::iter::repeat_n(2u8, 600));
        let pkts = m.pes(3000, &annex_b(&[&big]), true);
        assert!(pkts.len() >= 3);
        let mut ev = Vec::new();
        for (i, p) in pkts.iter().enumerate() {
            if i != 1 {
                ev.extend(d.push(p));
            }
        }
        assert!(d.take_lost() >= 1);
        // ...and so is the next P frame, until a keyframe comes.
        for p in m.pes(6000, &annex_b(&[&[0x41, 3]]), true) {
            ev.extend(d.push(&p));
        }
        assert!(ev.is_empty(), "{ev:?}");
        for p in m.pes(9000, &annex_b(&[&[0x65, 4]]), true) {
            ev.extend(d.push(&p));
        }
        assert!(
            matches!(&ev[..], [VideoEvent::Frame { key: true, .. }]),
            "{ev:?}"
        );
    }

    #[test]
    fn h265_from_ts() {
        let mut m = Mux::new(STREAM_H265);
        let mut d = TsDemuxer::new();
        d.push(&m.psi());
        assert_eq!(d.codec(), Some("h265"));
        let vps = [0x40u8, 0x01, 0x0c];
        let sps = crate::h265::tests_sps();
        let pps = [0x44u8, 0x01, 0xc1];
        let idr = [0x26u8, 0x01, 0xaf, 0x11];
        let mut ev = Vec::new();
        for p in m.pes(0, &annex_b(&[&vps, &sps, &pps, &idr]), true) {
            ev.extend(d.push(&p));
        }
        assert!(
            matches!(&ev[0], VideoEvent::Config { codec, .. } if codec.starts_with("hvc1") || codec.starts_with("hev1")),
            "{ev:?}"
        );
        assert!(matches!(&ev[1], VideoEvent::Frame { key: true, .. }));
    }
}
