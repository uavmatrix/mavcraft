//! Raw RTP over UDP: H.264 (RFC 6184: single NAL, STAP-A, FU-A) and H.265
//! (RFC 7798: single NAL, AP, FU). There is no SDP, so the codec is told
//! from the NAL headers of the first packets.

use tokio::net::UdpSocket;
use tokio::sync::mpsc;

use crate::h264::{self, NAL_AUD, NAL_IDR, NAL_PPS, NAL_SPS};
use crate::h265;
use crate::{VideoError, VideoEvent};

#[derive(Clone, Copy, PartialEq, Debug)]
enum Codec {
    H264,
    H265,
}

/// Tell the codec from one RTP payload, if it is clear. H.265 NAL headers
/// are two bytes with layer 0 and temporal id 1 (`xx 01`); the first bytes
/// matched here (VPS, SPS, PPS, AP, FU, TRAIL_R) are never used in H.264.
fn sniff(payload: &[u8]) -> Option<Codec> {
    let (&a, &b) = (payload.first()?, payload.get(1)?);
    if b == 0x01 && matches!(a, 0x02 | 0x40 | 0x42 | 0x44 | 0x60 | 0x62) {
        return Some(Codec::H265);
    }
    (a & 0x80 == 0 && matches!(a & 0x1f, 1 | 5 | 7 | 8 | 24 | 28)).then_some(Codec::H264)
}

/// Assembles RTP packets into access units in AVC/HVCC (length-prefixed) format.
#[derive(Default)]
pub struct H264Depacketizer {
    codec: Option<Codec>,
    vps: Option<Vec<u8>>,
    sps: Option<Vec<u8>>,
    pps: Option<Vec<u8>>,
    config_sent_for: Option<(Vec<u8>, Vec<u8>, Vec<u8>)>,
    nals: Vec<Vec<u8>>,
    fu: Option<Vec<u8>>,
    ts: Option<u32>,
    first_ts: Option<u32>,
    last_seq: Option<u16>,
    damaged: bool,
    waiting_for_key: bool,
}

impl H264Depacketizer {
    pub fn new() -> Self {
        Self {
            waiting_for_key: true,
            ..Default::default()
        }
    }

    /// Feed one UDP datagram. Returns events to send (config and/or frames).
    pub fn push(&mut self, pkt: &[u8]) -> Vec<VideoEvent> {
        let mut out = Vec::new();
        let Some((hdr_len, marker, seq, ts)) = parse_rtp(pkt) else {
            return out;
        };
        if let Some(last) = self.last_seq {
            if seq != last.wrapping_add(1) {
                self.damaged = true;
                self.fu = None;
            }
        }
        self.last_seq = Some(seq);
        if self.ts.is_some_and(|t| t != ts) {
            // New timestamp without a marker on the previous AU: flush it.
            self.flush(&mut out);
        }
        self.ts = Some(ts);
        let payload = &pkt[hdr_len..];
        if payload.is_empty() {
            return out;
        }
        if self.codec.is_none() {
            self.codec = sniff(payload);
        }
        match self.codec {
            None => return out,
            Some(Codec::H265) => {
                self.push_h265(payload);
                if marker {
                    self.flush(&mut out);
                }
                return out;
            }
            Some(Codec::H264) => {}
        }
        match payload[0] & 0x1f {
            1..=23 => self.add_nal(payload.to_vec()),
            24 => {
                // STAP-A
                let mut p = &payload[1..];
                while p.len() > 2 {
                    let n = u16::from_be_bytes([p[0], p[1]]) as usize;
                    if n == 0 || p.len() < 2 + n {
                        break;
                    }
                    self.add_nal(p[2..2 + n].to_vec());
                    p = &p[2 + n..];
                }
            }
            28 if payload.len() > 2 => {
                // FU-A
                let (ind, fh) = (payload[0], payload[1]);
                let start = fh & 0x80 != 0;
                let end = fh & 0x40 != 0;
                if start {
                    let mut nal = vec![(ind & 0xe0) | (fh & 0x1f)];
                    nal.extend_from_slice(&payload[2..]);
                    self.fu = Some(nal);
                } else if let Some(f) = self.fu.as_mut() {
                    f.extend_from_slice(&payload[2..]);
                }
                if end {
                    if let Some(nal) = self.fu.take() {
                        self.add_nal(nal);
                    }
                }
            }
            _ => {}
        }
        if marker {
            self.flush(&mut out);
        }
        out
    }

    /// RFC 7798 payloads (no DONL: sprop-max-don-diff is 0 for live senders).
    fn push_h265(&mut self, payload: &[u8]) {
        if payload.len() < 3 {
            return;
        }
        match h265::nal_type(payload) {
            0..=47 => self.add_nal(payload.to_vec()),
            48 => {
                // Aggregation packet
                let mut p = &payload[2..];
                while p.len() > 2 {
                    let n = u16::from_be_bytes([p[0], p[1]]) as usize;
                    if n == 0 || p.len() < 2 + n {
                        break;
                    }
                    self.add_nal(p[2..2 + n].to_vec());
                    p = &p[2 + n..];
                }
            }
            49 => {
                // Fragmentation unit
                let fh = payload[2];
                if fh & 0x80 != 0 {
                    let mut nal = vec![(payload[0] & 0x81) | ((fh & 0x3f) << 1), payload[1]];
                    nal.extend_from_slice(&payload[3..]);
                    self.fu = Some(nal);
                } else if let Some(f) = self.fu.as_mut() {
                    f.extend_from_slice(&payload[3..]);
                }
                if fh & 0x40 != 0 {
                    if let Some(nal) = self.fu.take() {
                        self.add_nal(nal);
                    }
                }
            }
            _ => {}
        }
    }

    fn is_param(&self, nal: &[u8]) -> bool {
        match self.codec {
            Some(Codec::H265) => matches!(
                h265::nal_type(nal),
                h265::NAL_VPS | h265::NAL_SPS | h265::NAL_PPS
            ),
            _ => matches!(h264::nal_type(nal), NAL_SPS | NAL_PPS),
        }
    }

    fn is_key(&self, nal: &[u8]) -> bool {
        match self.codec {
            Some(Codec::H265) => h265::is_key(h265::nal_type(nal)),
            _ => h264::nal_type(nal) == NAL_IDR,
        }
    }

    fn add_nal(&mut self, nal: Vec<u8>) {
        if self.codec == Some(Codec::H265) {
            match h265::nal_type(&nal) {
                h265::NAL_VPS => self.vps = Some(nal.clone()),
                h265::NAL_SPS => self.sps = Some(nal.clone()),
                h265::NAL_PPS => self.pps = Some(nal.clone()),
                h265::NAL_AUD => return,
                _ => {}
            }
            self.nals.push(nal);
            return;
        }
        match h264::nal_type(&nal) {
            NAL_SPS => self.sps = Some(nal.clone()),
            NAL_PPS => self.pps = Some(nal.clone()),
            NAL_AUD => return,
            _ => {}
        }
        self.nals.push(nal);
    }

    fn flush(&mut self, out: &mut Vec<VideoEvent>) {
        if self.nals.is_empty() {
            return;
        }
        let nals = std::mem::take(&mut self.nals);
        let ts = self.ts.unwrap_or(0);
        let damaged = std::mem::replace(&mut self.damaged, false);
        let key = nals.iter().any(|n| self.is_key(n));
        if damaged && !key {
            // A broken reference frame would smear until the next keyframe.
            self.waiting_for_key = true;
            return;
        }
        let h265 = self.codec == Some(Codec::H265);
        let vps = if h265 {
            self.vps.clone()
        } else {
            Some(Vec::new())
        };
        if let (Some(vps), Some(sps), Some(pps)) = (vps, &self.sps, &self.pps) {
            let set = (vps, sps.clone(), pps.clone());
            if self.config_sent_for.as_ref() != Some(&set) {
                let ((w, h), codec, description) = if h265 {
                    (
                        h265::sps_dimensions(sps),
                        h265::codec_string(sps),
                        h265::hvcc(&set.0, sps, pps),
                    )
                } else {
                    (
                        h264::sps_dimensions(sps),
                        h264::codec_string(sps),
                        h264::avcc_from_sps_pps(sps, pps),
                    )
                };
                out.push(VideoEvent::Config {
                    codec,
                    description,
                    width: w,
                    height: h,
                });
                self.config_sent_for = Some(set);
            }
        }
        if self.config_sent_for.is_none() || (self.waiting_for_key && !key) {
            return;
        }
        self.waiting_for_key = false;
        let mut data = Vec::with_capacity(nals.iter().map(|n| n.len() + 4).sum());
        for n in nals.iter().filter(|n| !self.is_param(n)) {
            data.extend_from_slice(&(n.len() as u32).to_be_bytes());
            data.extend_from_slice(n);
        }
        let first = *self.first_ts.get_or_insert(ts);
        let timestamp_us = (ts.wrapping_sub(first) as i64) * 1_000_000 / 90_000;
        out.push(VideoEvent::Frame {
            key,
            timestamp_us,
            data,
        });
    }
}

/// Returns (header length, marker, sequence, timestamp).
fn parse_rtp(p: &[u8]) -> Option<(usize, bool, u16, u32)> {
    if p.len() < 12 || p[0] >> 6 != 2 {
        return None;
    }
    let cc = (p[0] & 0x0f) as usize;
    let ext = p[0] & 0x10 != 0;
    let padding = p[0] & 0x20 != 0;
    let marker = p[1] & 0x80 != 0;
    let seq = u16::from_be_bytes([p[2], p[3]]);
    let ts = u32::from_be_bytes([p[4], p[5], p[6], p[7]]);
    let mut len = 12 + cc * 4;
    if ext {
        if p.len() < len + 4 {
            return None;
        }
        let words = u16::from_be_bytes([p[len + 2], p[len + 3]]) as usize;
        len += 4 + words * 4;
    }
    if padding {
        let pad = *p.last()? as usize;
        if p.len() < len + pad {
            return None;
        }
        // Caller slices from len; trailing padding is tolerated by the decoder.
    }
    (p.len() >= len).then_some((len, marker, seq, ts))
}

pub async fn run_udp(url: &url::Url, tx: mpsc::Sender<VideoEvent>) -> Result<(), VideoError> {
    let port = url.port().unwrap_or(5600);
    let host = match url.host_str() {
        Some(h) if !h.is_empty() => h.to_string(),
        _ => "0.0.0.0".to_string(),
    };
    let sock = UdpSocket::bind((host.as_str(), port))
        .await
        .map_err(|e| VideoError::Source(e.to_string()))?;
    let _ = tx
        .send(VideoEvent::Status {
            code: "video.waiting",
            detail: Some(format!("udp {port}")),
        })
        .await;
    let mut d = H264Depacketizer::new();
    let mut buf = vec![0u8; 65536];
    let mut playing = false;
    loop {
        let n = sock
            .recv(&mut buf)
            .await
            .map_err(|e| VideoError::Source(e.to_string()))?;
        for ev in d.push(&buf[..n]) {
            if !playing && matches!(ev, VideoEvent::Frame { .. }) {
                playing = true;
                let _ = tx
                    .send(VideoEvent::Status {
                        code: "video.playing",
                        detail: None,
                    })
                    .await;
            }
            match ev {
                VideoEvent::Frame { .. } => match tx.try_send(ev) {
                    Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => {}
                    Err(mpsc::error::TrySendError::Closed(_)) => return Ok(()),
                },
                other => {
                    if tx.send(other).await.is_err() {
                        return Ok(());
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rtp(seq: u16, ts: u32, marker: bool, payload: &[u8]) -> Vec<u8> {
        let mut p = vec![0x80, if marker { 0x80 | 96 } else { 96 }];
        p.extend_from_slice(&seq.to_be_bytes());
        p.extend_from_slice(&ts.to_be_bytes());
        p.extend_from_slice(&[0, 0, 0, 1]);
        p.extend_from_slice(payload);
        p
    }

    #[test]
    fn stap_and_fu() {
        let sps = [0x67u8, 0x42, 0xc0, 0x1f, 0xda];
        let pps = [0x68u8, 0xce, 0x3c, 0x80];
        let mut d = H264Depacketizer::new();
        // STAP-A with SPS + PPS
        let mut stap = vec![24u8];
        for n in [&sps[..], &pps[..]] {
            stap.extend_from_slice(&(n.len() as u16).to_be_bytes());
            stap.extend_from_slice(n);
        }
        assert!(d.push(&rtp(1, 1000, false, &stap)).is_empty());
        // IDR in two FU-A fragments
        let ev = d.push(&rtp(2, 1000, false, &[0x7c, 0x85, 1, 2, 3]));
        assert!(ev.is_empty());
        let ev = d.push(&rtp(3, 1000, true, &[0x7c, 0x45, 4, 5]));
        assert_eq!(ev.len(), 2);
        assert!(matches!(&ev[0], VideoEvent::Config { codec, .. } if codec == "avc1.42c01f"));
        match &ev[1] {
            VideoEvent::Frame { key, data, .. } => {
                assert!(key);
                assert_eq!(data, &[0, 0, 0, 6, 0x65, 1, 2, 3, 4, 5]);
            }
            _ => panic!(),
        }
        // A P frame after a lost packet is dropped until the next IDR.
        assert!(d.push(&rtp(5, 4000, true, &[0x41, 9, 9])).is_empty());
        let ev = d.push(&rtp(6, 7000, true, &[0x65, 1]));
        assert!(matches!(&ev[0], VideoEvent::Frame { key: true, .. }));
    }

    #[test]
    fn h265_ap_and_fu() {
        let vps = [0x40u8, 0x01, 0x0c];
        let sps = crate::h265::tests_sps();
        let pps = [0x44u8, 0x01, 0xc1];
        let mut d = H264Depacketizer::new();
        // AP with VPS + SPS + PPS
        let mut ap = vec![0x60u8, 0x01];
        for n in [&vps[..], &sps[..], &pps[..]] {
            ap.extend_from_slice(&(n.len() as u16).to_be_bytes());
            ap.extend_from_slice(n);
        }
        assert!(d.push(&rtp(1, 1000, false, &ap)).is_empty());
        // IDR_W_RADL (19) in two FUs
        assert!(d
            .push(&rtp(2, 1000, false, &[0x62, 0x01, 0x80 | 19, 1, 2]))
            .is_empty());
        let ev = d.push(&rtp(3, 1000, true, &[0x62, 0x01, 0x40 | 19, 3]));
        assert_eq!(ev.len(), 2);
        match &ev[0] {
            VideoEvent::Config {
                codec,
                width,
                height,
                ..
            } => {
                assert!(codec.starts_with("hvc1.1."), "{codec}");
                assert_eq!((*width, *height), (1920, 1080));
            }
            _ => panic!(),
        }
        match &ev[1] {
            VideoEvent::Frame { key, data, .. } => {
                assert!(key);
                assert_eq!(data, &[0, 0, 0, 5, 19 << 1, 0x01, 1, 2, 3]);
            }
            _ => panic!(),
        }
    }
}
