//! Find video without a URL: listen for RTP on the usual UDP ports, and try
//! RTSP on hosts that are known to belong to the vehicle.

use std::net::IpAddr;
use std::time::Duration;

use retina::client::{Session, SessionOptions};
use serde::Serialize;
use tokio::net::UdpSocket;
use tokio::time::timeout;

/// UDP ports where companions (UAVcast Pro, GStreamer, QGC defaults) send RTP.
pub const UDP_PORTS: [u16; 3] = [5600, 5601, 5602];
/// RTSP endpoints tried on each vehicle host (UAVcast Pro, mediamtx, common cameras).
pub const RTSP_PATHS: [(u16, &str); 5] = [
    (8554, "/camera"),
    (8554, "/camera2"),
    (8554, "/stream"),
    (554, "/"),
    (8900, "/live"),
];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Found {
    pub url: String,
    /// "udp" or "rtsp".
    pub kind: &'static str,
    /// Where it came from, e.g. the sender's address.
    pub from: Option<String>,
}

/// True if `b` looks like an RTP packet with a dynamic (video) payload type,
/// or MPEG-TS in RTP (payload type 33).
pub fn looks_like_rtp(b: &[u8]) -> bool {
    b.len() >= 12 && b[0] >> 6 == 2 && matches!(b[1] & 0x7f, 33 | 96..=127)
}

/// True if `b` looks like video: RTP, or a datagram of MPEG-TS packets.
pub fn looks_like_video(b: &[u8]) -> bool {
    looks_like_rtp(b) || crate::ts::is_ts(b)
}

/// The smallest RTP packet that tells a port carries video. Sound is RTP
/// with a dynamic payload type too (UAVcast Pro sends sound to the video
/// port plus two, also a usual video port), but its packets stay small
/// (20 ms of Opus is a few hundred bytes at most), while video sends
/// full-size packets with every key frame. Several AAC frames in one packet
/// can be as big, but are known by their headers.
pub const MIN_VIDEO_PACKET: usize = 700;

/// True if a port that received `b` carries video, not only sound.
pub fn video_packet(b: &[u8]) -> bool {
    crate::ts::is_ts(b)
        || (looks_like_rtp(b) && b.len() >= MIN_VIDEO_PACKET && !crate::rtp::is_aac(b))
}

/// Probe for `wait`; returns what answered, UDP first. `hosts` are vehicle
/// addresses to try RTSP on; the senders of any RTP found are tried too.
/// Ports in `skip_ports` (a stream already playing there) are not bound.
pub async fn detect(hosts: Vec<IpAddr>, skip_ports: Vec<u16>, wait: Duration) -> Vec<Found> {
    let udp = UDP_PORTS
        .into_iter()
        .filter(|p| !skip_ports.contains(p))
        .map(|p| tokio::spawn(probe_udp(p, wait)));
    let mut found = Vec::new();
    let mut hosts = hosts;
    for h in udp.collect::<Vec<_>>() {
        if let Ok(Some((port, from))) = h.await {
            if !hosts.contains(&from) {
                hosts.push(from);
            }
            found.push(Found {
                url: format!("udp://0.0.0.0:{port}"),
                kind: "udp",
                from: Some(from.to_string()),
            });
        }
    }
    let mut rtsp = Vec::new();
    for h in hosts.iter().filter(|h| !h.is_unspecified()) {
        for (port, path) in RTSP_PATHS {
            let url = match h {
                IpAddr::V4(v4) => format!("rtsp://{v4}:{port}{path}"),
                IpAddr::V6(v6) => format!("rtsp://[{v6}]:{port}{path}"),
            };
            rtsp.push(tokio::spawn(async move {
                probe_rtsp(&url, Duration::from_millis(1500))
                    .await
                    .then_some(url)
            }));
        }
    }
    for h in rtsp {
        if let Ok(Some(url)) = h.await {
            found.push(Found {
                url,
                kind: "rtsp",
                from: None,
            });
        }
    }
    found
}

async fn probe_udp(port: u16, wait: Duration) -> Option<(u16, IpAddr)> {
    let sock = UdpSocket::bind(("0.0.0.0", port)).await.ok()?;
    let mut buf = vec![0u8; 65536];
    let end = tokio::time::Instant::now() + wait;
    loop {
        let (n, from) = tokio::time::timeout_at(end, sock.recv_from(&mut buf))
            .await
            .ok()?
            .ok()?;
        if video_packet(&buf[..n]) {
            return Some((port, from.ip()));
        }
    }
}

/// An RTSP server answering DESCRIBE with H.264/H.265 video.
async fn probe_rtsp(url: &str, wait: Duration) -> bool {
    let Ok(u) = url::Url::parse(url) else {
        return false;
    };
    // A closed port answers at once; only open ones cost the full timeout.
    let host = u
        .host_str()
        .unwrap_or_default()
        .trim_matches(['[', ']'])
        .to_string();
    let port = u.port().unwrap_or(554);
    if timeout(wait, tokio::net::TcpStream::connect((host.as_str(), port)))
        .await
        .map(|r| r.is_err())
        .unwrap_or(true)
    {
        return false;
    }
    let opts = SessionOptions::default().user_agent("mavcraft".into());
    match timeout(wait, Session::describe(u, opts)).await {
        Ok(Ok(s)) => s
            .streams()
            .iter()
            .any(|s| s.media() == "video" && matches!(s.encoding_name(), "h264" | "h265")),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sound with several AAC frames in one packet is as big as video.
    #[test]
    fn big_aac_packets_are_not_a_camera() {
        let frame = [0x21u8; 500];
        let mut p = vec![0x80, 98, 0, 1, 0, 0, 0, 0, 0, 0, 0, 7, 0, 48];
        for _ in 0..3 {
            p.extend_from_slice(&(500u16 << 3).to_be_bytes());
        }
        for _ in 0..3 {
            p.extend_from_slice(&frame);
        }
        assert!(looks_like_rtp(&p) && p.len() > MIN_VIDEO_PACKET);
        assert!(!video_packet(&p));
        p[13] = 0;
        assert!(video_packet(&p));
    }

    #[test]
    fn rtp_header() {
        let mut p = [0u8; 20];
        p[0] = 0x80;
        p[1] = 96;
        assert!(looks_like_rtp(&p));
        p[1] = 0x80 | 96; // marker bit set
        assert!(looks_like_rtp(&p));
        p[1] = 0; // PCMU audio
        assert!(!looks_like_rtp(&p));
        assert!(!looks_like_rtp(&[0xfd, 9, 0, 0]));
        p[1] = 33; // MPEG-TS in RTP
        assert!(looks_like_rtp(&p));
        let mut ts = vec![0xffu8; 188 * 7];
        for c in ts.chunks_mut(188) {
            c[0] = 0x47;
        }
        assert!(looks_like_video(&ts));
        assert!(!looks_like_video(&ts[..200]));
    }

    #[tokio::test]
    async fn finds_udp_rtp_sender() {
        let port = 5602;
        let send = tokio::spawn(async move {
            let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let mut p = [0u8; 1200];
            p[0] = 0x80;
            p[1] = 96;
            for _ in 0..30 {
                let _ = s.send_to(&p, ("127.0.0.1", port)).await;
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        });
        let found = detect(vec![], vec![5600, 5601], Duration::from_millis(700)).await;
        send.abort();
        assert_eq!(
            found.first().map(|f| f.url.as_str()),
            Some("udp://0.0.0.0:5602")
        );
        assert_eq!(found[0].from.as_deref(), Some("127.0.0.1"));
    }

    #[tokio::test]
    async fn sound_on_a_video_port_is_not_a_camera() {
        let port = 5601;
        let send = tokio::spawn(async move {
            let s = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            // 20 ms Opus packets, payload type 97.
            let mut p = [0u8; 172];
            p[0] = 0x80;
            p[1] = 97;
            for _ in 0..40 {
                let _ = s.send_to(&p, ("127.0.0.1", port)).await;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        });
        let found = detect(vec![], vec![5600, 5602], Duration::from_millis(600)).await;
        send.abort();
        assert!(found.is_empty(), "{found:?}");
    }
}
