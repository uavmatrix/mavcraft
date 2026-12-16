//! What the network delivers for one stream, measured where it arrives: packets,
//! lost packets, bytes and interarrival jitter (RFC 3550 §6.4.1). Sent to the
//! UI about once a second as a `video.stats` status, for the stats overlay.
//! The UI adds what only the decoder knows (frames drawn, decode time).

use std::time::{Duration, Instant};

use serde::Serialize;

use crate::VideoEvent;

/// How often a report goes out.
pub const EVERY: Duration = Duration::from_secs(1);

/// The `video.stats` status detail (JSON).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// `udp`, `udp/ts`, `udp/rtp-ts`, `rtsp/tcp` or `rtsp/udp`.
    pub transport: &'static str,
    /// The sender (UDP) or server (RTSP) address.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// Seconds this report covers.
    pub secs: f64,
    /// RTP packets received; `None` where only whole frames are seen (RTSP).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub packets: Option<u64>,
    /// RTP packets that never arrived (sequence gaps).
    pub lost: u64,
    /// Video payload bytes received.
    pub bytes: u64,
    /// Interarrival jitter, milliseconds (smoothed, RFC 3550).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jitter_ms: Option<f64>,
}

/// Counts one stream. Call [`Self::packet`] for each RTP packet (UDP) or
/// [`Self::frame`] for each frame (RTSP), then [`Self::take`] to get a report
/// once [`EVERY`] has passed.
pub struct LinkStats {
    transport: &'static str,
    from: Option<String>,
    since: Instant,
    packets: u64,
    lost: u64,
    bytes: u64,
    counts_packets: bool,
    last_seq: Option<u16>,
    /// Last frame's RTP timestamp and arrival, for jitter.
    last: Option<(u32, Instant)>,
    clock: f64,
    /// RFC 3550 jitter estimate, in RTP clock units.
    jitter: Option<f64>,
}

impl LinkStats {
    pub fn new(transport: &'static str, now: Instant) -> Self {
        Self {
            transport,
            from: None,
            since: now,
            packets: 0,
            lost: 0,
            bytes: 0,
            counts_packets: false,
            last_seq: None,
            last: None,
            clock: 90_000.0,
            jitter: None,
        }
    }

    /// The address video comes from. A new sender starts the sequence afresh.
    pub fn from(&mut self, addr: String) {
        if self.from.as_deref() != Some(addr.as_str()) {
            self.from = Some(addr);
            self.restart();
        }
    }

    /// Forget sequence and timing history (sender switched or restarted).
    pub fn restart(&mut self) {
        self.last_seq = None;
        self.last = None;
        self.jitter = None;
    }

    /// One RTP packet: its whole length, sequence number and timestamp.
    pub fn packet(&mut self, len: usize, seq: u16, ts: u32, now: Instant) {
        self.counts_packets = true;
        self.packets += 1;
        self.bytes += len as u64;
        if let Some(last) = self.last_seq {
            let gap = seq.wrapping_sub(last);
            match gap {
                // Next in order.
                1 => {}
                // Duplicate or late (reordered): neither new nor lost.
                0 | 0x8000..=0xffff => return,
                // A jump this far is a sender restart, not loss.
                g if g > 3000 => self.restart(),
                g => self.lost += u64::from(g - 1),
            }
        }
        self.last_seq = Some(seq);
        self.arrival(ts, now);
    }

    /// Name the transport (it can change when the sender does).
    pub fn transport(&mut self, t: &'static str) {
        self.transport = t;
    }

    /// One datagram that has no RTP header (MPEG-TS): its length and the
    /// TS packets found missing in it.
    pub fn datagram(&mut self, len: usize, lost: u16) {
        self.bytes += len as u64;
        self.lost += u64::from(lost);
    }

    /// A frame with this 90 kHz timestamp just came out, for jitter.
    pub fn arrived(&mut self, ts: u32, now: Instant) {
        self.clock = 90_000.0;
        self.arrival(ts, now);
    }

    /// One frame (RTSP): payload bytes, packets the RTP layer skipped before
    /// it, its RTP timestamp and the clock rate.
    pub fn frame(&mut self, bytes: usize, lost: u16, ts: u32, clock: u32, now: Instant) {
        self.bytes += bytes as u64;
        self.lost += u64::from(lost);
        if clock > 0 {
            self.clock = f64::from(clock);
        }
        self.arrival(ts, now);
    }

    /// Jitter is measured once per frame (on its first packet), so a large
    /// frame paced out over many packets doesn't count as jitter.
    fn arrival(&mut self, ts: u32, now: Instant) {
        match self.last {
            Some((t, _)) if t == ts => {}
            Some((t, at)) => {
                let sent = f64::from(ts.wrapping_sub(t) as i32);
                let got = now.duration_since(at).as_secs_f64() * self.clock;
                let d = (got - sent).abs();
                // Ignore steps a restart or a long pause would make.
                if d < self.clock * 2.0 {
                    let j = self.jitter.unwrap_or(0.0);
                    self.jitter = Some(j + (d - j) / 16.0);
                }
                self.last = Some((ts, now));
            }
            None => self.last = Some((ts, now)),
        }
    }

    /// A report once [`EVERY`] has passed since the last one, as a status event.
    pub fn take(&mut self, now: Instant) -> Option<VideoEvent> {
        let secs = now.duration_since(self.since);
        if secs < EVERY {
            return None;
        }
        let r = Report {
            transport: self.transport,
            from: self.from.clone(),
            secs: secs.as_secs_f64(),
            packets: self.counts_packets.then_some(self.packets),
            lost: self.lost,
            bytes: self.bytes,
            jitter_ms: self
                .jitter
                .map(|j| (j / self.clock * 1000.0 * 10.0).round() / 10.0),
        };
        self.since = now;
        self.packets = 0;
        self.lost = 0;
        self.bytes = 0;
        Some(VideoEvent::Status {
            code: "video.stats",
            detail: serde_json::to_string(&r).ok(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(ev: VideoEvent) -> serde_json::Value {
        match ev {
            VideoEvent::Status { code, detail } => {
                assert_eq!(code, "video.stats");
                serde_json::from_str(&detail.unwrap()).unwrap()
            }
            _ => panic!(),
        }
    }

    #[test]
    fn counts_packets_loss_and_bytes() {
        let t0 = Instant::now();
        let mut s = LinkStats::new("udp", t0);
        s.from("10.0.0.5:5600".into());
        for seq in [10u16, 11, 12, 15, 16] {
            s.packet(1000, seq, 0, t0);
        }
        // A duplicate and a late packet are not loss.
        s.packet(1000, 16, 0, t0);
        s.packet(1000, 14, 0, t0);
        assert!(s.take(t0 + Duration::from_millis(500)).is_none());
        let r = report(s.take(t0 + EVERY).unwrap());
        assert_eq!(r["transport"], "udp");
        assert_eq!(r["from"], "10.0.0.5:5600");
        assert_eq!(r["packets"], 7);
        assert_eq!(r["lost"], 2);
        assert_eq!(r["bytes"], 7000);
        // The next report starts from zero.
        let r = report(s.take(t0 + EVERY * 2).unwrap());
        assert_eq!(r["packets"], 0);
        assert_eq!(r["lost"], 0);
    }

    #[test]
    fn sequence_wraps_and_restarts() {
        let t0 = Instant::now();
        let mut s = LinkStats::new("udp", t0);
        s.packet(1, 65534, 0, t0);
        s.packet(1, 65535, 0, t0);
        s.packet(1, 0, 0, t0);
        s.packet(1, 2, 0, t0);
        // A sender that started over far away is not thousands of lost packets.
        s.packet(1, 40000, 0, t0);
        s.packet(1, 40001, 0, t0);
        let r = report(s.take(t0 + EVERY).unwrap());
        assert_eq!(r["lost"], 1);
    }

    #[test]
    fn jitter_is_zero_for_even_frames_and_grows_with_uneven_ones() {
        let t0 = Instant::now();
        let mut s = LinkStats::new("udp", t0);
        // 30 fps, frames exactly 33.3 ms apart (3000 ticks at 90 kHz).
        for i in 0..30u32 {
            let at = t0 + Duration::from_micros(u64::from(i) * 33_333);
            // Several packets per frame, paced out: only the first one counts.
            s.packet(1200, (i * 3) as u16, i * 3000, at);
            s.packet(
                1200,
                (i * 3 + 1) as u16,
                i * 3000,
                at + Duration::from_millis(5),
            );
            s.packet(
                1200,
                (i * 3 + 2) as u16,
                i * 3000,
                at + Duration::from_millis(9),
            );
        }
        let r = report(s.take(t0 + EVERY).unwrap());
        assert!(r["jitterMs"].as_f64().unwrap() < 0.1, "{r}");

        // Every other frame 20 ms late.
        for i in 30..90u32 {
            let late = if i % 2 == 0 { 20_000 } else { 0 };
            let at = t0 + Duration::from_micros(u64::from(i) * 33_333 + late);
            s.packet(1200, (90 + i) as u16, i * 3000, at);
        }
        let r = report(s.take(t0 + EVERY * 4).unwrap());
        let j = r["jitterMs"].as_f64().unwrap();
        assert!((10.0..=25.0).contains(&j), "{r}");
    }

    #[test]
    fn rtsp_frames_count_loss_without_packets() {
        let t0 = Instant::now();
        let mut s = LinkStats::new("rtsp/tcp", t0);
        s.frame(5000, 0, 0, 90_000, t0);
        s.frame(4000, 3, 3000, 90_000, t0 + Duration::from_millis(33));
        let r = report(s.take(t0 + EVERY).unwrap());
        assert!(r.get("packets").is_none());
        assert_eq!(r["lost"], 3);
        assert_eq!(r["bytes"], 9000);
    }
}
