//! Video sources. Every source is a URL; the stream is received and depacketised
//! here and handed to the UI as encoded H.264/H.265 access units, which the UI
//! decodes with WebCodecs (hardware decode where the OS offers it).
//!
//! Supported in the MVP:
//! * `rtsp://[user:pass@]host[:port]/path` (TCP interleaved; add `#udp` for UDP)
//! * `udp://[bind]:port` raw RTP H.264 or H.265 (e.g. UAVcast Pro, GStreamer `rtph264pay` / `rtph265pay`)
//!
//! MJPEG over HTTP is played directly by the UI and does not pass through here.

pub mod detect;
mod h264;
mod h265;
mod mkv;
pub mod playback;
pub mod record;
mod rtp;

use std::sync::Arc;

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
    match parsed.scheme() {
        "rtsp" | "rtsps" => run_rtsp(parsed, tx).await,
        "udp" | "rtp" => rtp::run_udp(&parsed, tx, pick).await,
        _ => Err(VideoError::Unsupported(url.into())),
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
    #[test]
    fn decode() {
        assert_eq!(super::urldecode("a%40b"), "a@b");
        assert_eq!(super::urldecode("plain"), "plain");
        assert_eq!(super::urldecode("bad%4"), "bad%4");
    }
}
