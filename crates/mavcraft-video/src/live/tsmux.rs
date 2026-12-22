//! MPEG-TS for SRT: one program with one H.264 or H.265 stream and an AAC
//! stream (ISO/IEC 13818-1).

use crate::out::Track;

const PMT_PID: u16 = 0x1000;
const VIDEO_PID: u16 = 0x100;
const SOUND_PID: u16 = 0x101;
const PACKET: usize = 188;
/// The picture is due this long after its clock reference (90 kHz ticks), so
/// a hardware decoder has the whole frame by then.
const DELAY: u64 = 9_000;

pub struct TsMux {
    hevc: bool,
    version: u8,
    cc_psi: [u8; 2],
    cc_video: u8,
    cc_sound: u8,
    psi_at: Option<i64>,
    pcr_last: u64,
}

impl TsMux {
    pub fn new(t: &Track) -> Self {
        Self {
            hevc: t.hevc,
            version: 0,
            cc_psi: [0; 2],
            cc_video: 0,
            cc_sound: 0,
            psi_at: None,
            pcr_last: 0,
        }
    }

    /// One access unit as TS packets, decoded and shown at these times in µs
    /// from the start.
    pub fn frame(
        &mut self,
        out: &mut Vec<u8>,
        t: &Track,
        key: bool,
        (dts, pts): (i64, i64),
        au: &[u8],
    ) {
        if t.hevc != self.hevc {
            self.hevc = t.hevc;
            self.version = (self.version + 1) & 0x1f;
            self.psi_at = None;
        }
        if key || self.psi_at.is_none_or(|at| dts - at >= 400_000) {
            self.psi_at = Some(dts);
            self.psi(out);
        }
        // The clock reference never steps back.
        let pcr = ticks(dts).max(self.pcr_last);
        self.pcr_last = pcr;
        let mut pes = vec![0, 0, 1, 0xe0, 0, 0, 0x84];
        if pts > dts {
            pes.extend_from_slice(&[0xc0, 10]);
            pes.extend_from_slice(&stamp(3, ticks(pts)));
            pes.extend_from_slice(&stamp(1, pcr));
        } else {
            pes.extend_from_slice(&[0x80, 5]);
            pes.extend_from_slice(&stamp(2, ticks(pts)));
        }
        t.annex_b(key, au, &mut pes);
        let base = pcr & 0x1_ffff_ffff;
        let clock = [
            if key { 0x50 } else { 0x10 },
            (base >> 25) as u8,
            (base >> 17) as u8,
            (base >> 9) as u8,
            (base >> 1) as u8,
            ((base << 7) as u8 & 0x80) | 0x7e,
            0,
        ];
        packets(out, VIDEO_PID, &mut self.cc_video, &clock, &pes);
    }

    /// One AAC frame, heard at `ts` µs from the start.
    pub fn sound(&mut self, out: &mut Vec<u8>, ts: i64, aac: &[u8]) {
        // ADTS: AAC-LC, 48 kHz, stereo.
        let n = aac.len() + 7;
        let len = n + 8;
        let mut pes = vec![0, 0, 1, 0xc0, (len >> 8) as u8, len as u8, 0x84, 0x80, 5];
        pes.extend_from_slice(&stamp(2, ticks(ts)));
        pes.extend_from_slice(&[
            0xff,
            0xf1,
            0x4c,
            0x80 | (n >> 11) as u8,
            (n >> 3) as u8,
            (n << 5) as u8 | 0x1f,
            0xfc,
        ]);
        pes.extend_from_slice(aac);
        packets(out, SOUND_PID, &mut self.cc_sound, &[], &pes);
    }

    fn psi(&mut self, out: &mut Vec<u8>) {
        let ver = 0xc1 | (self.version << 1);
        let pat = [
            0,
            1,
            ver,
            0,
            0,
            0,
            1,
            0xe0 | (PMT_PID >> 8) as u8,
            PMT_PID as u8,
        ];
        let hi = 0xe0 | (VIDEO_PID >> 8) as u8;
        let ty = if self.hevc { 0x24 } else { 0x1b };
        let pmt = [
            0,
            1,
            ver,
            0,
            0,
            hi,
            VIDEO_PID as u8,
            0xf0,
            0,
            ty,
            hi,
            VIDEO_PID as u8,
            0xf0,
            0,
            0x0f,
            0xe0 | (SOUND_PID >> 8) as u8,
            SOUND_PID as u8,
            0xf0,
            0,
        ];
        for (i, (pid, table, body)) in [(0u16, 0u8, &pat[..]), (PMT_PID, 2, &pmt[..])]
            .into_iter()
            .enumerate()
        {
            let len = body.len() + 4;
            let mut s = vec![table, 0xb0 | (len >> 8) as u8, len as u8];
            s.extend_from_slice(body);
            let crc = crc32(&s);
            s.extend_from_slice(&crc.to_be_bytes());
            let start = out.len();
            out.extend_from_slice(&[0x47, 0x40 | (pid >> 8) as u8, pid as u8]);
            out.push(0x10 | self.cc_psi[i]);
            out.push(0);
            self.cc_psi[i] = (self.cc_psi[i] + 1) & 0x0f;
            out.extend_from_slice(&s);
            out.resize(start + PACKET, 0xff);
        }
    }
}

fn ticks(us: i64) -> u64 {
    us.max(0) as u64 * 9 / 100
}

/// A PTS or DTS field.
fn stamp(mark: u8, ticks: u64) -> [u8; 5] {
    let t = (ticks + DELAY) & 0x1_ffff_ffff;
    [
        mark << 4 | 1 | ((t >> 29) as u8 & 0x0e),
        (t >> 22) as u8,
        0x01 | ((t >> 14) as u8 & 0xfe),
        (t >> 7) as u8,
        0x01 | ((t << 1) as u8),
    ]
}

/// A PES packet as TS packets. `clock` is the first one's adaptation field.
fn packets(out: &mut Vec<u8>, pid: u16, cc: &mut u8, clock: &[u8], pes: &[u8]) {
    let mut rest = pes;
    let mut first = true;
    while !rest.is_empty() {
        let mut af: Vec<u8> = Vec::new();
        if first {
            af.extend_from_slice(clock);
        }
        let mut room = PACKET - 4 - if af.is_empty() { 0 } else { af.len() + 1 };
        let mut has_af = !af.is_empty();
        if rest.len() < room {
            // Fill the last packet with adaptation field stuffing.
            let mut fill = room - rest.len();
            if !has_af {
                has_af = true;
                fill -= 1;
                if fill > 0 {
                    af.push(0);
                    fill -= 1;
                }
            }
            af.resize(af.len() + fill, 0xff);
            room = rest.len();
        }
        out.push(0x47);
        out.push(if first { 0x40 } else { 0 } | (pid >> 8) as u8);
        out.push(pid as u8);
        out.push(if has_af { 0x30 } else { 0x10 } | *cc);
        *cc = (*cc + 1) & 0x0f;
        if has_af {
            out.push(af.len() as u8);
            out.extend_from_slice(&af);
        }
        out.extend_from_slice(&rest[..room]);
        rest = &rest[room..];
        first = false;
    }
}

/// CRC-32/MPEG-2.
fn crc32(b: &[u8]) -> u32 {
    let mut c = u32::MAX;
    for x in b {
        c ^= (*x as u32) << 24;
        for _ in 0..8 {
            c = if c & 0x8000_0000 != 0 {
                (c << 1) ^ 0x04c1_1db7
            } else {
                c << 1
            };
        }
    }
    c
}

#[cfg(test)]
mod tests {
    use super::super::tests::{nal, track};
    use super::*;
    use crate::ts::TsDemuxer;
    use crate::VideoEvent;

    #[test]
    fn crc_check_value() {
        assert_eq!(crc32(b"123456789"), 0x0376_e6e7);
    }

    /// Every frame size around the packet boundaries comes back whole from
    /// the demuxer that plays cameras.
    #[test]
    fn round_trip_for_every_size() {
        let t = track();
        let mut m = TsMux::new(&t);
        let mut d = TsDemuxer::new();
        let mut sizes = Vec::new();
        let mut got = Vec::new();
        for i in 0..420usize {
            let key = i % 50 == 0;
            let mut n = vec![if key { 0x65 } else { 0x41 }, 0x9a];
            n.extend((0..i).map(|x| (x % 200) as u8 + 1));
            sizes.push((key, n.clone()));
            let at = i as i64 * 40_000;
            let mut ts = Vec::new();
            m.frame(&mut ts, &t, key, (at, at), &nal(&n));
            // Sound of every size in between.
            m.sound(&mut ts, at, &vec![7; i + 1]);
            assert_eq!(ts.len() % PACKET, 0);
            assert!(ts.chunks(PACKET).all(|p| p[0] == 0x47));
            for dg in ts.chunks(PACKET * 7) {
                got.extend(d.push(dg));
            }
        }
        let frames: Vec<_> = got
            .iter()
            .filter_map(|e| match e {
                VideoEvent::Frame {
                    key,
                    data,
                    timestamp_us,
                } => Some((*key, data, *timestamp_us)),
                _ => None,
            })
            .collect();
        assert_eq!(d.take_lost(), 0);
        // The demuxer hands a frame over when the next one starts.
        assert!(frames.len() >= sizes.len() - 1);
        for (i, (key, data, _)) in frames.iter().enumerate() {
            assert_eq!(*key, sizes[i].0, "frame {i}");
            assert!(data.ends_with(&sizes[i].1), "frame {i}");
        }
        assert!((frames[1].2 - frames[0].2 - 40_000).abs() <= 12);
    }
}
