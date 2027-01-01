//! Video sources. Every source is a URL; the stream is received and depacketised
//! here and handed to the UI as encoded H.264/H.265 access units, which the UI
//! decodes with WebCodecs (hardware decode where the OS offers it).
//!
//! Supported in the MVP:
//! * `rtsp://[user:pass@]host[:port]/path` (TCP interleaved, or UDP when the
//!   server refuses that; add `#udp` for UDP only)
//! * `udp://[bind]:port` raw RTP H.264 or H.265 (e.g. UAVcast Pro, GStreamer `rtph264pay` / `rtph265pay`),
//!   or MPEG-TS carrying H.264/H.265 (plain or in RTP), told apart by the packets.
//!   A multicast address (`udp://239.0.0.1:5600`) joins that group.
//! * `http://` and `https://` MJPEG, passed on as whole JPEG pictures (see [`mjpeg`])
//!
//! Sound: an RTSP stream's audio track (Opus, AAC, G.711) and, for `udp://`,
//! RTP audio on the video port + 2 (UAVcast Pro sends Opus or AAC there) are passed
//! on as encoded audio frames while the UI has sound on for the stream (see
//! [`run_audio`]). The UI decodes and plays them.

pub mod detect;
mod h264;
mod h265;
pub mod live;
pub mod mjpeg;
mod mkv;
pub mod out;
pub mod playback;
pub mod record;
mod rtp;
pub mod stats;
mod tls;
pub mod ts;

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;

use futures::StreamExt;
use retina::client::{
    Credentials, InitialTimestampPolicy, PlayOptions, Session, SessionGroup, SessionOptions,
    SetupOptions, Transport,
};
use retina::codec::{CodecItem, ParametersRef};
use serde::Serialize;
use tokio::sync::{mpsc, watch};

pub use h264::avcc_from_sps_pps;
pub use rtp::AUDIO_PORT_OFFSET;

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
    /// (Re)configure the audio decoder. `codec` is a WebCodecs codec string
    /// ("opus", "mp4a.40.2", "ulaw", "alaw"); `description` is the AAC
    /// AudioSpecificConfig, empty otherwise. Fields go to the UI in camelCase
    /// (`sampleRate`), as WebCodecs names them.
    #[serde(rename_all = "camelCase")]
    AudioConfig {
        codec: String,
        sample_rate: u32,
        channels: u16,
        description: Vec<u8>,
    },
    /// One encoded audio frame.
    Audio { timestamp_us: i64, data: Vec<u8> },
    /// Connection state for the UI, as a code it can translate.
    Status {
        code: &'static str,
        detail: Option<String>,
    },
}

impl VideoEvent {
    /// Binary form sent to the UI: byte 0 is the kind (0 config, 1 frame,
    /// 2 status, 3 audio config, 4 audio frame). Frames carry
    /// `[1, key, ts_us: i64 LE, data...]`, audio frames
    /// `[4, ts_us: i64 LE, data...]`; the others carry JSON.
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
            VideoEvent::Audio { timestamp_us, data } => {
                let mut b = Vec::with_capacity(data.len() + 9);
                b.push(4);
                b.extend_from_slice(&timestamp_us.to_le_bytes());
                b.extend_from_slice(data);
                b
            }
            VideoEvent::AudioConfig { .. } => {
                let mut b = vec![3];
                b.extend(serde_json::to_vec(self).unwrap_or_default());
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
    /// Sound was turned on for an RTSP stream that set up video only: its
    /// session opens again with the audio track.
    #[error("opening the stream again with sound")]
    Reopen,
    /// The RTSP server refused to send over TCP (461): VLC's only sends UDP.
    #[error("the RTSP server doesn't send over TCP")]
    NoTcp,
    #[error("{0}")]
    Live(live::LiveError),
}

impl VideoError {
    /// What to tell the user when trying again won't help: the address has to
    /// change. `None` for everything a camera can come back from.
    pub fn final_status(&self) -> Option<VideoEvent> {
        match self {
            VideoError::Unsupported(_) => Some(VideoEvent::Status {
                code: "video.badUrl",
                detail: None,
            }),
            _ => None,
        }
    }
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
    run_audio(url, tx, pick, watch::channel(false).1).await
}

/// Like [`run_with`]; while `audio` is true the stream's sound is passed on
/// too ([`VideoEvent::AudioConfig`], [`VideoEvent::Audio`]). An RTSP stream
/// says whether it has sound with an `audio.available` or `audio.none` status
/// (detail: the codec); a UDP stream listens for RTP audio on its port + 2
/// only while `audio` is true.
pub async fn run_audio(
    url: &str,
    tx: mpsc::Sender<VideoEvent>,
    pick: watch::Receiver<Option<String>>,
    audio: watch::Receiver<bool>,
) -> Result<(), VideoError> {
    let parsed = url::Url::parse(url).map_err(|_| VideoError::Unsupported(url.into()))?;
    let (itx, irx) = mpsc::channel(FRAME_QUEUE);
    match parsed.scheme() {
        "rtsp" | "rtsps" => {
            let (mut itx, mut irx) = (itx, irx);
            let mut udp = parsed.fragment() == Some("udp");
            loop {
                let r = watchdog(
                    run_rtsp(parsed.clone(), udp, itx, audio.clone()),
                    irx,
                    tx.clone(),
                    Some(FIRST_FRAME),
                    STALL,
                    // After a loss the picture waits for the next keyframe,
                    // which some cameras send only every ten seconds.
                    Some(NO_FRAME_LIMIT),
                )
                .await;
                match r {
                    Err(VideoError::Reopen) => log::info!(
                        "video: sound turned on, opening the RTSP stream again with audio"
                    ),
                    Err(VideoError::NoTcp) => {
                        log::info!("video: the RTSP server doesn't send over TCP, trying UDP");
                        udp = true;
                    }
                    r => return r,
                }
                (itx, irx) = mpsc::channel(FRAME_QUEUE);
            }
        }
        "http" | "https" => {
            watchdog(
                mjpeg::run(parsed, itx),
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
                rtp::run_udp_audio(&parsed, itx, pick, audio),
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

/// Frames that may wait for the UI, about half a second of video. A hiccup
/// on the network hands over many at once, which must not count as a slow UI.
pub const FRAME_QUEUE: usize = 16;

/// How long the gate waits for a keyframe from a camera whose rhythm isn't
/// known. Some send only one, and refresh the picture bit by bit instead.
const KEY_WAIT: Duration = Duration::from_secs(2);

/// A picture older than this, while the camera still sends, is not live.
const STALE: Duration = Duration::from_secs(2);

/// Hands frames on without waiting for a slow UI. Every frame builds on the
/// one before it, so once one is skipped the rest are too, up to the next
/// keyframe: decoding them anyway smears the picture, and hardware decoders
/// give up on them.
#[derive(Default)]
pub(crate) struct FrameGate {
    /// Skipping since then.
    waiting: Option<Instant>,
    last_key: Option<Instant>,
    /// The longest time between two keyframes so far.
    key_gap: Duration,
    /// When a frame was last passed on.
    passed: Option<Instant>,
}

impl FrameGate {
    /// Skip everything up to the next keyframe (the source lost data).
    pub(crate) fn lost(&mut self) {
        self.waiting.get_or_insert_with(Instant::now);
    }

    /// Pass the frame `ev` on, or skip it. False when nobody listens any more.
    pub(crate) fn send(&mut self, tx: &mpsc::Sender<VideoEvent>, ev: VideoEvent) -> bool {
        let now = Instant::now();
        let key = matches!(ev, VideoEvent::Frame { key: true, .. });
        if key {
            if let Some(last) = self.last_key.replace(now) {
                self.key_gap = self.key_gap.max(now - last);
            }
        }
        // A keyframe that is long overdue isn't coming: a smeared picture
        // is better than none.
        let limit = (self.key_gap * 3 / 2).clamp(KEY_WAIT, NO_FRAME_LIMIT * 4 / 5);
        if !key && self.waiting.is_some_and(|since| now - since < limit) {
            return !tx.is_closed();
        }
        match tx.try_send(ev) {
            Ok(()) => {
                self.waiting = None;
                self.passed = Some(now);
                true
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                if self.waiting.is_none() {
                    log::debug!("video: UI behind, skipping to the next keyframe");
                }
                self.lost();
                true
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    /// Whether the picture stopped a while ago. True once per stop.
    fn went_stale(&mut self) -> bool {
        let stale = self.passed.is_some_and(|at| at.elapsed() > STALE);
        if stale {
            self.passed = None;
        }
        stale
    }
}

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
    let mut gate = FrameGate::default();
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
                        if !gate.send(&tx, ev) {
                            return Ok(());
                        }
                    }
                    VideoEvent::Audio { .. } => {
                        if !send_sound(&tx, ev).await {
                            return Ok(());
                        }
                    }
                    other => {
                        let bytes = bytes_arrived(&other);
                        // The camera sends, but nothing that can be shown:
                        // the last picture must not pass for a live one.
                        if bytes && gate.went_stale() {
                            let ev = VideoEvent::Status {
                                code: "video.waitingKey",
                                detail: None,
                            };
                            if tx.send(ev).await.is_err() {
                                return Ok(());
                            }
                        }
                        if let Some(limit) = packets_keep {
                            if deadline.is_some() && bytes {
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

/// Pass a frame of sound on. Dropped rather than delayed when the UI is slow,
/// but some cameras send twenty in one packet, which need a moment to get
/// through. Leaves room for pictures, which don't wait. False when nobody
/// listens any more.
async fn send_sound(tx: &mpsc::Sender<VideoEvent>, ev: VideoEvent) -> bool {
    let room = tx.max_capacity().min(4);
    match tokio::time::timeout(Duration::from_millis(20), tx.reserve_many(room)).await {
        Ok(Ok(mut slots)) => {
            if let Some(slot) = slots.next() {
                slot.send(ev);
            }
            true
        }
        Ok(Err(_)) => false,
        Err(_) => true,
    }
}

/// The NALs of a frame in which each has its length in front (4 bytes).
fn length_prefixed(mut data: &[u8]) -> impl Iterator<Item = &[u8]> {
    std::iter::from_fn(move || {
        let (len, rest) = data.split_first_chunk::<4>()?;
        let (nal, rest) = rest.split_at_checked(u32::from_be_bytes(*len) as usize)?;
        data = rest;
        Some(nal)
    })
}

/// Whether a frame has the first slice of its picture: the flag for it
/// (`first_slice_segment_in_pic_flag`), or a `first_mb_in_slice` of 0,
/// is the first bit after the NAL header. True when it has no slices.
fn has_start<'a>(h265: bool, mut nals: impl Iterator<Item = &'a [u8]>) -> bool {
    let first = if h265 {
        nals.find(|n| h265::nal_type(n) < h265::NAL_VPS)
            .and_then(|n| n.get(2))
    } else {
        nals.find(|n| matches!(h264::nal_type(n), 1..=5))
            .and_then(|n| n.get(1))
    };
    first.is_none_or(|b| b & 0x80 != 0)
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

/// Waits for the sound switch to change and returns its new value. A switch
/// nobody holds any more never changes.
pub(crate) async fn audio_changed(rx: &mut watch::Receiver<bool>) -> bool {
    if rx.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
    *rx.borrow_and_update()
}

/// The WebCodecs codec string for an RTSP audio track MavCraft can play.
fn rtsp_audio_codec(encoding: &str, rfc6381: Option<&str>) -> Option<String> {
    Some(match encoding {
        "opus" => "opus".into(),
        "mpeg4-generic" => rfc6381.unwrap_or("mp4a.40.2").into(),
        "pcmu" => "ulaw".into(),
        "pcma" => "alaw".into(),
        _ => return None,
    })
}

fn audio_config(codec: &str, p: &retina::codec::AudioParameters) -> VideoEvent {
    VideoEvent::AudioConfig {
        codec: codec.to_string(),
        sample_rate: p.clock_rate(),
        channels: p.channels().get(),
        // Only AAC needs its AudioSpecificConfig.
        description: if codec.starts_with("mp4a") {
            p.extra_data().to_vec()
        } else {
            Vec::new()
        },
    }
}

async fn run_rtsp(
    mut url: url::Url,
    udp: bool,
    tx: mpsc::Sender<VideoEvent>,
    mut audio: watch::Receiver<bool>,
) -> Result<(), VideoError> {
    let src = |e: retina::Error| VideoError::Source(e.to_string());
    let transport = if udp { "udp" } else { "tcp" };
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
    // The first audio track MavCraft can play, if any.
    let audio_track = session.streams().iter().enumerate().find_map(|(i, s)| {
        if s.media() != "audio" {
            return None;
        }
        let rfc = match s.parameters() {
            Some(ParametersRef::Audio(a)) => a.rfc6381_codec().map(str::to_string),
            _ => None,
        };
        rtsp_audio_codec(s.encoding_name(), rfc.as_deref()).map(|c| (i, c))
    });
    let other_audio = session
        .streams()
        .iter()
        .find(|s| s.media() == "audio")
        .map(|s| s.encoding_name().to_string());
    let _ = tx
        .send(VideoEvent::Status {
            code: if audio_track.is_some() {
                "audio.available"
            } else {
                "audio.none"
            },
            detail: audio_track.as_ref().map(|(_, c)| c.clone()).or(other_audio),
        })
        .await;
    let setup =
        || SetupOptions::default().transport(transport.parse::<Transport>().unwrap_or_default());
    session.setup(idx, setup()).await.map_err(|e| {
        if !udp && e.status_code() == Some(461) {
            VideoError::NoTcp
        } else {
            src(e)
        }
    })?;
    // Sound is set up only while it is on: an audio track a camera sends
    // badly must not cost the picture of everyone who never listens.
    let mut sound = *audio.borrow_and_update();
    let audio_idx = match &audio_track {
        Some((i, _)) if sound => match session.setup(*i, setup()).await {
            Ok(_) => Some(*i),
            Err(e) => {
                log::warn!("video: could not set up the audio track: {e}");
                let _ = tx
                    .send(VideoEvent::Status {
                        code: "audio.failed",
                        detail: Some(e.to_string()),
                    })
                    .await;
                None
            }
        },
        _ => None,
    };
    let audio_codec = audio_track
        .as_ref()
        .map(|(_, c)| c.clone())
        .unwrap_or_default();
    let mut playing = session
        // MediaMTX (UAVcast's video server) often leaves out `rtptime`, which
        // retina wants by default once there are two tracks. Nothing here
        // needs it: sound and picture are each played as they arrive.
        .play(PlayOptions::default().initial_timestamp(InitialTimestampPolicy::Permissive))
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
    let h265 = playing.streams()[idx].encoding_name() == "h265";
    let mut gate = FrameGate::default();
    let mut audio_configured = false;
    let mut stats = stats::LinkStats::new(
        if udp { "rtsp/udp" } else { "rtsp/tcp" },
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
    loop {
        let item = tokio::select! {
            item = playing.next() => match item {
                Some(item) => item,
                None => return Ok(()),
            },
            on = audio_changed(&mut audio) => {
                sound = on;
                // Turned on with no audio set up: the session opens again
                // with it (the caller does that at once).
                if on && audio_idx.is_none() && audio_track.is_some() {
                    return Err(VideoError::Reopen);
                }
                // The UI's decoder starts over after sound was off.
                audio_configured = false;
                continue;
            }
        };
        match item.map_err(src)? {
            CodecItem::VideoFrame(f) => {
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
                let mut key = f.is_random_access_point();
                // Over UDP packets get lost. A keyframe whose top is among
                // them is no place to start from.
                if f.loss() > 0 {
                    gate.lost();
                    key &= has_start(h265, length_prefixed(f.data()));
                }
                let ev = VideoEvent::Frame {
                    key,
                    timestamp_us: us,
                    data: f.into_data(),
                };
                if !gate.send(&tx, ev) {
                    return Ok(());
                }
            }
            CodecItem::AudioFrame(f) if sound && Some(f.stream_id()) == audio_idx => {
                if !audio_configured {
                    if let Some(ParametersRef::Audio(p)) =
                        playing.streams()[f.stream_id()].parameters()
                    {
                        audio_configured = true;
                        if tx.send(audio_config(&audio_codec, p)).await.is_err() {
                            return Ok(());
                        }
                    } else {
                        continue;
                    }
                }
                let ts = f.timestamp();
                let ev = VideoEvent::Audio {
                    timestamp_us: ts.elapsed() * 1_000_000 / ts.clock_rate().get() as i64,
                    data: f.data().to_vec(),
                };
                if !send_sound(&tx, ev).await {
                    return Ok(());
                }
            }
            _ => {}
        }
    }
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
    async fn an_address_that_cannot_work_is_not_tried_again() {
        for url in [
            "192.168.1.20:8554/main",
            "camera.local:8554/main",
            "rtps://192.168.1.20/main",
            "",
        ] {
            let (tx, _rx) = mpsc::channel(1);
            let e = run(url, tx).await.unwrap_err();
            assert!(
                matches!(
                    e.final_status(),
                    Some(VideoEvent::Status {
                        code: "video.badUrl",
                        ..
                    })
                ),
                "{url}: {e:?}"
            );
        }
        assert!(VideoError::Stalled.final_status().is_none());
        assert!(VideoError::Source("Connection refused".into())
            .final_status()
            .is_none());
    }

    #[test]
    fn a_skipped_frame_takes_the_ones_that_build_on_it_along() {
        let (tx, mut rx) = mpsc::channel(2);
        let mut gate = FrameGate::default();
        let f = |key, n: u8| VideoEvent::Frame {
            key,
            timestamp_us: 0,
            data: vec![n],
        };
        let mut got = Vec::new();
        let mut take = |rx: &mut mpsc::Receiver<VideoEvent>| {
            while let Ok(VideoEvent::Frame { data, .. }) = rx.try_recv() {
                got.push(data[0]);
            }
        };
        for (key, n) in [(true, 1), (false, 2), (false, 3)] {
            assert!(gate.send(&tx, f(key, n))); // no room for 3
        }
        take(&mut rx);
        assert!(gate.send(&tx, f(false, 4))); // room again, but 3 is missing
        assert!(gate.send(&tx, f(true, 5)));
        assert!(gate.send(&tx, f(false, 6)));
        take(&mut rx);
        gate.lost();
        assert!(gate.send(&tx, f(false, 7)));
        assert!(gate.send(&tx, f(true, 8)));
        take(&mut rx);
        assert_eq!(got, [1, 2, 5, 6, 8]);
        drop(rx);
        assert!(!gate.send(&tx, f(false, 9)));
    }

    /// Seconds from the loss until frames pass again, 10 a second.
    async fn wait_after_loss(key_every: Option<u32>) -> f32 {
        let (tx, mut rx) = mpsc::channel(4);
        let mut gate = FrameGate::default();
        for n in 0..1000u32 {
            if n == 201 {
                gate.lost();
            }
            let key = n == 0 || key_every.is_some_and(|k| n % k == 0);
            assert!(gate.send(
                &tx,
                VideoEvent::Frame {
                    key,
                    timestamp_us: 0,
                    data: vec![0]
                }
            ));
            let passed = rx.try_recv().is_ok();
            if n > 200 && passed {
                return (n - 201) as f32 / 10.0;
            }
            tokio::time::advance(Duration::from_millis(100)).await;
        }
        panic!("frozen for good");
    }

    #[tokio::test(start_paused = true)]
    async fn the_picture_returns_when_no_keyframe_comes() {
        // The next one, due in 0.9 or 3.9 s.
        assert_eq!(wait_after_loss(Some(10)).await, 0.9);
        assert_eq!(wait_after_loss(Some(40)).await, 3.9);
        // A camera that sends only the first.
        assert_eq!(wait_after_loss(None).await, 2.0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_picture_that_stands_still_while_the_camera_sends_is_not_live() {
        let (itx, irx) = mpsc::channel(8);
        let (tx, mut rx) = mpsc::channel(64);
        let src = async move {
            let _ = itx.send(frame()).await;
            for _ in 0..5 {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let _ = itx
                    .send(VideoEvent::Status {
                        code: "video.stats",
                        detail: Some(r#"{"bytes":900}"#.into()),
                    })
                    .await;
            }
            let _ = itx.send(frame()).await;
            Ok(())
        };
        watchdog(src, irx, tx, None, STALL, Some(NO_FRAME_LIMIT))
            .await
            .unwrap();
        let mut got = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                VideoEvent::Frame { .. } => got.push("frame"),
                VideoEvent::Status { code, .. } if code != "video.stats" => got.push(code),
                _ => {}
            }
        }
        assert_eq!(got, ["frame", "video.waitingKey", "frame"]);
    }

    #[test]
    fn a_keyframe_without_its_top_is_recognised() {
        let nals = |list: &[&[u8]]| -> Vec<u8> {
            list.iter()
                .flat_map(|n| [&(n.len() as u32).to_be_bytes(), *n].concat())
                .collect()
        };
        let starts = |h265, data: &[u8]| has_start(h265, length_prefixed(data));
        assert!(starts(false, &nals(&[&[0x06, 5], &[0x65, 0x88]])));
        assert!(!starts(false, &nals(&[&[0x06, 5], &[0x65, 0x40]])));
        assert!(starts(true, &nals(&[&[0x26, 1, 0x80]])));
        assert!(!starts(true, &nals(&[&[0x26, 1, 0x40]])));
        assert!(starts(false, &[0, 0, 0, 9, 1])); // cut short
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
    async fn stats_do_not_keep_a_stream_that_has_no_packet_limit() {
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
    fn audio_wire_format() {
        let cfg = VideoEvent::AudioConfig {
            codec: "opus".into(),
            sample_rate: 48000,
            channels: 2,
            description: vec![],
        }
        .to_wire();
        assert_eq!(cfg[0], 3);
        let v: serde_json::Value = serde_json::from_slice(&cfg[1..]).unwrap();
        assert_eq!(v["sampleRate"], 48000);
        assert_eq!(v["channels"], 2);
        assert_eq!(v["codec"], "opus");
        let f = VideoEvent::Audio {
            timestamp_us: 20_000,
            data: vec![0xfc, 1],
        }
        .to_wire();
        assert_eq!(f[0], 4);
        assert_eq!(i64::from_le_bytes(f[1..9].try_into().unwrap()), 20_000);
        assert_eq!(&f[9..], &[0xfc, 1]);
    }

    #[test]
    fn decode() {
        assert_eq!(urldecode("a%40b"), "a@b");
        assert_eq!(urldecode("plain"), "plain");
        assert_eq!(urldecode("bad%4"), "bad%4");
    }
}
