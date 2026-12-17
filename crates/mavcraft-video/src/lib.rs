//! Video sources. Every source is a URL; the stream is received and depacketised
//! here and handed to the UI as encoded H.264/H.265 access units, which the UI
//! decodes with WebCodecs (hardware decode where the OS offers it).
//!
//! Supported in the MVP:
//! * `rtsp://[user:pass@]host[:port]/path` (TCP interleaved; add `#udp` for UDP)
//! * `udp://[bind]:port` raw RTP H.264 or H.265 (e.g. UAVcast Pro, GStreamer `rtph264pay` / `rtph265pay`),
//!   or MPEG-TS carrying H.264/H.265 (plain or in RTP), told apart by the packets.
//!   A multicast address (`udp://239.0.0.1:5600`) joins that group.
//!
//! MJPEG over HTTP is played directly by the UI and does not pass through here.

pub mod detect;
mod h264;
mod h265;
mod mkv;
pub mod out;
pub mod playback;
pub mod record;
mod rtp;
pub mod stats;
pub mod ts;

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;

use futures::StreamExt;
use retina::client::{
    Credentials, PlayOptions, Session, SessionGroup, SessionOptions, SetupOptions, Transport,
};
use retina::codec::{CodecItem, ParametersRef};
use serde::Serialize;
use tokio::sync::{mpsc, watch};

pub use h264::avcc_from_sps_pps;

/// What the UI receives.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum VideoEvent {
    /// (Re)configure the decoder. `description` is the avcC/hvcC record; frames
    /// are length-prefixed (AVC format) when it is present.
    Config {
        codec: String,
        description: Vec<u8>,
        width: u32,
        height: u32,
    },
    /// One encoded access unit.
    Frame {
        key: bool,
        timestamp_us: i64,
        data: Vec<u8>,
    },
    /// Connection state for the UI, as a code it can translate.
    Status {
        code: &'static str,
        detail: Option<String>,
    },
}

impl VideoEvent {
    /// Binary form sent to the UI: byte 0 is the kind (0 config, 1 frame,
    /// 2 status). Frames carry `[1, key, ts_us: i64 LE, data...]`; config and
    /// status carry JSON.
    pub fn to_wire(&self) -> Vec<u8> {
        match self {
            VideoEvent::Frame {
                key,
                timestamp_us,
                data,
            } => {
                let mut b = Vec::with_capacity(data.len() + 10);
                b.push(1);
                b.push(*key as u8);
                b.extend_from_slice(&timestamp_us.to_le_bytes());
                b.extend_from_slice(data);
                b
            }
            VideoEvent::Config { .. } => {
                let mut b = vec![0];
                b.extend(serde_json::to_vec(self).unwrap_or_default());
                b
            }
            VideoEvent::Status { .. } => {
                let mut b = vec![2];
                b.extend(serde_json::to_vec(self).unwrap_or_default());
                b
            }
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum VideoError {
    #[error("unsupported video URL: {0}")]
    Unsupported(String),
    #[error("{0}")]
    Source(String),
    /// Frames stopped coming (see [`STALL`]).
    #[error("no video for a few seconds, reconnecting")]
    Stalled,
}

/// Run a source until the receiver is dropped or the task is aborted.
pub async fn run(url: &str, tx: mpsc::Sender<VideoEvent>) -> Result<(), VideoError> {
    run_with(url, tx, watch::channel(None).1).await
}

/// Like [`run`]; for `udp://`, `pick` names the sender to show when several
/// send to the port (an address or `ip:port`, `None` for the first one).
/// While more than one sends, a `video.sources` status lists them.
pub async fn run_with(
    url: &str,
    tx: mpsc::Sender<VideoEvent>,
    pick: watch::Receiver<Option<String>>,
) -> Result<(), VideoError> {
    let parsed = url::Url::parse(url).map_err(|_| VideoError::Unsupported(url.into()))?;
    let (itx, irx) = mpsc::channel(8);
    match parsed.scheme() {
        "rtsp" | "rtsps" => {
            watchdog(
                run_rtsp(parsed, itx),
                irx,
                tx,
                Some(FIRST_FRAME),
                STALL,
                None,
            )
            .await
        }
        // Nothing arriving on a UDP port is the normal state until a vehicle
        // sends, so only a stream that stopped counts as stalled.
        // Packets still arriving means the sender is there and the picture
        // is only waiting for a whole keyframe; starting the port again would
        // not bring one sooner.
        "udp" | "rtp" => {
            watchdog(
                rtp::run_udp(&parsed, itx, pick),
                irx,
                tx,
                None,
                STALL,
                Some(NO_FRAME_LIMIT),
            )
            .await
        }
        _ => Err(VideoError::Unsupported(url.into())),
    }
}

/// A stream that played and then sent no frame for this long is stalled:
/// the source ends with [`VideoError::Stalled`] so the caller starts it
/// again. Covers a dead RTSP connection (the vehicle changed network and
/// its old address is gone, so TCP waits forever) and a UDP stream whose
/// state no longer matches what the sender does.
pub const STALL: Duration = Duration::from_secs(4);
/// An RTSP session that connected but delivered no frame for this long is
/// started again too.
pub const FIRST_FRAME: Duration = Duration::from_secs(15);
/// A UDP stream whose packets keep arriving is started again anyway once it
/// has gone this long without a whole frame.
pub const NO_FRAME_LIMIT: Duration = Duration::from_secs(15);

/// Pass events from a source to `tx`, ending the source when frames stop
/// for `stall` ([`STALL`]). `first` limits the wait for the first frame, if set.
/// With `packets_keep`, a stream that has played stays alive while its
/// transport statistics report bytes arriving, even with no whole frame, but
/// no longer than that since its last frame.
async fn watchdog(
    src: impl std::future::Future<Output = Result<(), VideoError>>,
    mut rx: mpsc::Receiver<VideoEvent>,
    tx: mpsc::Sender<VideoEvent>,
    first: Option<Duration>,
    stall: Duration,
    packets_keep: Option<Duration>,
) -> Result<(), VideoError> {
    tokio::pin!(src);
    let mut deadline = first.map(|d| Instant::now() + d);
    let mut last_frame = Instant::now();
    let mut done: Option<Result<(), VideoError>> = None;
    loop {
        let stalled = async {
            match deadline {
                Some(d) => tokio::time::sleep_until(d).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            r = &mut src, if done.is_none() => done = Some(r),
            ev = rx.recv() => {
                let Some(ev) = ev else {
                    // The source ended and every event it sent is through.
                    return done.unwrap_or(Ok(()));
                };
                match ev {
                    VideoEvent::Frame { .. } => {
                        last_frame = Instant::now();
                        deadline = Some(Instant::now() + stall);
                        // Drop frames rather than build latency if the UI is slow.
                        match tx.try_send(ev) {
                            Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => {}
                            Err(mpsc::error::TrySendError::Closed(_)) => return Ok(()),
                        }
                    }
                    other => {
                        if let Some(limit) = packets_keep {
                            if deadline.is_some() && bytes_arrived(&other) {
                                let cap = last_frame + limit;
                                deadline = Some((Instant::now() + stall).min(cap));
                            }
                        }
                        if tx.send(other).await.is_err() {
                            return Ok(());
                        }
                    }
                }
            }
            _ = stalled, if done.is_none() => {
                log::info!("video: no frames for {stall:?}, reconnecting");
                return Err(VideoError::Stalled);
            }
        }
    }
}

/// Whether `ev` is a transport statistics report with bytes in it.
fn bytes_arrived(ev: &VideoEvent) -> bool {
    match ev {
        VideoEvent::Status {
            code: "video.stats",
            detail: Some(d),
        } => serde_json::from_str::<serde_json::Value>(d)
            .ok()
            .and_then(|v| v.get("bytes")?.as_u64())
            .is_some_and(|b| b > 0),
        _ => false,
    }
}

async fn run_rtsp(mut url: url::Url, tx: mpsc::Sender<VideoEvent>) -> Result<(), VideoError> {
    let src = |e: retina::Error| VideoError::Source(e.to_string());
    let transport = if url.fragment() == Some("udp") {
        "udp"
    } else {
        "tcp"
    };
    url.set_fragment(None);
    let creds = if !url.username().is_empty() {
        let c = Credentials {
            username: urldecode(url.username()),
            password: urldecode(url.password().unwrap_or("")),
        };
        let _ = url.set_username("");
        let _ = url.set_password(None);
        Some(c)
    } else {
        None
    };
    let _ = tx
        .send(VideoEvent::Status {
            code: "video.connecting",
            detail: None,
        })
        .await;
    let group = Arc::new(SessionGroup::default());
    let mut session = Session::describe(
        url.clone(),
        SessionOptions::default()
            .creds(creds)
            .session_group(group)
            .user_agent("mavcraft".into()),
    )
    .await
    .map_err(src)?;
    let idx = session
        .streams()
        .iter()
        .position(|s| s.media() == "video" && matches!(s.encoding_name(), "h264" | "h265"))
        .ok_or_else(|| VideoError::Source("no H.264/H.265 video in this stream".into()))?;
    session
        .setup(
            idx,
            SetupOptions::default().transport(transport.parse::<Transport>().unwrap_or_default()),
        )
        .await
        .map_err(src)?;
    let mut playing = session
        .play(PlayOptions::default())
        .await
        .map_err(src)?
        .demuxed()
        .map_err(src)?;
    let _ = tx
        .send(VideoEvent::Status {
            code: "video.playing",
            detail: None,
        })
        .await;

    let mut configured = false;
    let mut stats = stats::LinkStats::new(
        if transport == "udp" {
            "rtsp/udp"
        } else {
            "rtsp/tcp"
        },
        std::time::Instant::now(),
    );
    if let Some(h) = url.host_str() {
        stats.from(match url.port() {
            Some(p) => format!("{h}:{p}"),
            None => h.to_string(),
        });
    }
    let send_config = |p: Option<ParametersRef<'_>>| -> Option<VideoEvent> {
        if let Some(ParametersRef::Video(v)) = p {
            let (w, h) = v.pixel_dimensions();
            Some(VideoEvent::Config {
                codec: v.rfc6381_codec().to_string(),
                description: v.extra_data().to_vec(),
                width: w,
                height: h,
            })
        } else {
            None
        }
    };
    if let Some(cfg) = send_config(playing.streams()[idx].parameters()) {
        configured = true;
        if tx.send(cfg).await.is_err() {
            return Ok(());
        }
    }
    while let Some(item) = playing.next().await {
        if let CodecItem::VideoFrame(f) = item.map_err(src)? {
            if f.has_new_parameters() || !configured {
                if let Some(cfg) = send_config(playing.streams()[f.stream_id()].parameters()) {
                    configured = true;
                    if tx.send(cfg).await.is_err() {
                        return Ok(());
                    }
                }
            }
            if !configured {
                continue;
            }
            let ts = f.timestamp();
            let us = ts.elapsed() * 1_000_000 / ts.clock_rate().get() as i64;
            let now = std::time::Instant::now();
            stats.frame(
                f.data().len(),
                f.loss(),
                ts.timestamp() as u32,
                ts.clock_rate().get(),
                now,
            );
            if let Some(ev) = stats.take(now) {
                if tx.send(ev).await.is_err() {
                    return Ok(());
                }
            }
            let ev = VideoEvent::Frame {
                key: f.is_random_access_point(),
                timestamp_us: us,
                data: f.into_data(),
            };
            // Drop frames rather than build latency if the UI is slow.
            match tx.try_send(ev) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(_)) => {
                    log::debug!("video: UI behind, dropping frame")
                }
                Err(mpsc::error::TrySendError::Closed(_)) => return Ok(()),
            }
        }
    }
    Ok(())
}

fn urldecode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame() -> VideoEvent {
        VideoEvent::Frame {
            key: true,
            timestamp_us: 0,
            data: vec![1],
        }
    }

    /// A source that sends `n` frames, then nothing, without ending.
    async fn frames_then_silence(tx: mpsc::Sender<VideoEvent>, n: usize) -> Result<(), VideoError> {
        for _ in 0..n {
            let _ = tx.send(frame()).await;
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        std::future::pending().await
    }

    #[tokio::test]
    async fn stalled_stream_ends_so_it_restarts() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, mut rx) = mpsc::channel(64);
        let t = Instant::now();
        let stall = Duration::from_millis(200);
        let r = watchdog(frames_then_silence(itx, 5), irx, tx, None, stall, None).await;
        assert!(matches!(r, Err(VideoError::Stalled)), "{r:?}");
        assert!(t.elapsed() >= stall);
        let mut n = 0;
        while rx.try_recv().is_ok() {
            n += 1;
        }
        assert_eq!(n, 5);
    }

    fn stats(bytes: u64) -> VideoEvent {
        VideoEvent::Status {
            code: "video.stats",
            detail: Some(format!(
                "{{\"transport\":\"udp\",\"secs\":1.0,\"lost\":3,\"bytes\":{bytes}}}"
            )),
        }
    }

    /// One frame, then only statistics reports with `bytes` in them.
    async fn frame_then_stats(tx: mpsc::Sender<VideoEvent>, bytes: u64) -> Result<(), VideoError> {
        let _ = tx.send(frame()).await;
        loop {
            tokio::time::sleep(Duration::from_millis(30)).await;
            let _ = tx.send(stats(bytes)).await;
        }
    }

    #[tokio::test]
    async fn udp_packets_without_a_whole_frame_keep_the_stream() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, _rx) = mpsc::channel(64);
        let w = watchdog(
            frame_then_stats(itx, 5000),
            irx,
            tx,
            None,
            Duration::from_millis(100),
            Some(NO_FRAME_LIMIT),
        );
        assert!(tokio::time::timeout(Duration::from_millis(500), w)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn udp_bytes_without_frames_end_at_the_limit() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, _rx) = mpsc::channel(64);
        let t = Instant::now();
        let limit = Duration::from_millis(300);
        let w = watchdog(
            frame_then_stats(itx, 5000),
            irx,
            tx,
            None,
            Duration::from_millis(100),
            Some(limit),
        );
        let r = tokio::time::timeout(Duration::from_secs(2), w)
            .await
            .unwrap();
        assert!(matches!(r, Err(VideoError::Stalled)));
        let e = t.elapsed();
        assert!(
            e >= limit && e < limit + Duration::from_millis(100),
            "{e:?}"
        );
    }

    #[tokio::test]
    async fn udp_with_no_bytes_still_stalls() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, _rx) = mpsc::channel(64);
        let w = watchdog(
            frame_then_stats(itx, 0),
            irx,
            tx,
            None,
            Duration::from_millis(100),
            Some(NO_FRAME_LIMIT),
        );
        let r = tokio::time::timeout(Duration::from_millis(500), w)
            .await
            .unwrap();
        assert!(matches!(r, Err(VideoError::Stalled)));
    }

    #[tokio::test]
    async fn rtsp_stats_do_not_keep_a_stalled_stream() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, _rx) = mpsc::channel(64);
        let w = watchdog(
            frame_then_stats(itx, 5000),
            irx,
            tx,
            None,
            Duration::from_millis(100),
            None,
        );
        let r = tokio::time::timeout(Duration::from_millis(500), w)
            .await
            .unwrap();
        assert!(matches!(r, Err(VideoError::Stalled)));
    }

    #[tokio::test]
    async fn udp_waits_for_a_sender_without_limit() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, _rx) = mpsc::channel(64);
        let w = watchdog(
            frames_then_silence(itx, 0),
            irx,
            tx,
            None,
            Duration::from_millis(50),
            Some(NO_FRAME_LIMIT),
        );
        assert!(tokio::time::timeout(Duration::from_millis(300), w)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn rtsp_without_first_frame_restarts() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, _rx) = mpsc::channel(64);
        let first = Some(Duration::from_millis(100));
        let r = watchdog(frames_then_silence(itx, 0), irx, tx, first, STALL, None).await;
        assert!(matches!(r, Err(VideoError::Stalled)));
    }

    #[tokio::test]
    async fn source_end_passes_its_events_and_result() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, mut rx) = mpsc::channel(64);
        let src = async move {
            let _ = itx.send(frame()).await;
            Err(VideoError::Source("gone".into()))
        };
        let r = watchdog(src, irx, tx, None, STALL, None).await;
        assert!(matches!(r, Err(VideoError::Source(_))));
        assert!(rx.try_recv().is_ok());
    }

    #[test]
    fn decode() {
        assert_eq!(urldecode("a%40b"), "a@b");
        assert_eq!(urldecode("plain"), "plain");
        assert_eq!(urldecode("bad%4"), "bad%4");
    }
}
