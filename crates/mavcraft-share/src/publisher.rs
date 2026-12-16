//! Sends one share's sealed frames to the relay and reports back how many
//! people watch.
//!
//! The only things that come back from the relay are the viewer count, the
//! expiry time and "this share has ended". Nothing a viewer does reaches here.

use std::collections::VecDeque;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::crypto::{publish_token, Keys, Kind, Secret};
use crate::model::{MissionFrame, StateFrame, TrackFrame};
use crate::Error;

/// The UAVmatrix share relay. `MAVCRAFT_SHARE_RELAY` overrides it (tests).
pub const DEFAULT_RELAY: &str = "https://view.uavmatrix.com";
/// Longest a share can live, counted from when it was made. The relay enforces it too.
pub const MAX_LIFETIME_S: u64 = 24 * 3600;
/// Close codes the relay uses when a share is gone.
pub const CLOSE_ENDED: u16 = 4001;
pub const CLOSE_UNKNOWN: u16 = 4004;

pub fn relay_url() -> String {
    std::env::var("MAVCRAFT_SHARE_RELAY")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_RELAY.to_string())
        .trim_end_matches('/')
        .to_string()
}

/// How a share is made.
#[derive(Debug, Clone)]
pub struct Config {
    pub relay: String,
    /// Seconds until the link stops working (at most [`MAX_LIFETIME_S`]).
    pub expires_in: u64,
    /// The relay ends the share this many seconds after MavCraft goes away.
    pub end_after_idle: u64,
    /// At most this many people can watch at once.
    pub max_viewers: u32,
    /// `MavCraft/<version> (<os>)`: lets the relay count shares by version and platform.
    pub client: String,
}

/// What to keep to pick up a share after a restart.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub relay: String,
    pub secret: String,
    pub token: String,
    pub expires_at: u64,
    /// For registering the link again if the relay lost it (older saves lack these).
    #[serde(default = "default_idle")]
    pub end_after_idle: u64,
    #[serde(default = "default_viewers")]
    pub max_viewers: u32,
    #[serde(default)]
    pub client: String,
}

fn default_idle() -> u64 {
    600
}
fn default_viewers() -> u32 {
    25
}

/// Why a share is over.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Ended {
    /// Stopped from this MavCraft.
    Stopped,
    /// Ran out of time.
    Expired,
    /// The relay doesn't know it any more (ended while MavCraft was away).
    Gone,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Connected to the relay right now.
    pub live: bool,
    pub viewers: u32,
    /// Unix seconds.
    pub expires_at: u64,
    pub ended: Option<Ended>,
    /// The last connection problem, while not live.
    pub problem: Option<String>,
    /// Times video waiting to go out was dropped because the upload was too slow.
    pub video_drops: u64,
    /// Video frames waiting to go out right now.
    pub video_queue: u32,
    /// Video frames the relay dropped because they went over its rate (its count).
    pub relay_video_drops: u64,
}

#[derive(Default)]
struct Outbox {
    state: Option<Vec<u8>>,
    mission: Option<Vec<u8>>,
    track: Option<Vec<u8>>,
    video_config: Option<Vec<u8>>,
    /// Sealed video frames in order. Bounded: when the link falls behind,
    /// the queue is dropped and nothing goes out until the next key frame.
    video: VecDeque<Vec<u8>>,
    video_need_key: bool,
}

/// Video frames waiting at most (about three seconds at 25 fps).
const VIDEO_QUEUE: usize = 75;

impl Outbox {
    fn empty(&self) -> bool {
        self.state.is_none()
            && self.mission.is_none()
            && self.track.is_none()
            && self.video.is_empty()
    }
}

struct Inner {
    relay: String,
    secret: Secret,
    keys: Keys,
    token: String,
    end_after_idle: u64,
    max_viewers: u32,
    client: String,
    status: Mutex<Status>,
    outbox: Mutex<Outbox>,
    wake: Condvar,
    stop: AtomicBool,
}

/// One live share. Dropping it does not end the share on the relay; call
/// [`Share::stop`] for that.
#[derive(Clone)]
pub struct Share {
    inner: Arc<Inner>,
}

fn now_s() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false)
        .build()
        .into()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpiresReply {
    expires_at: u64,
}

fn http_error(status: u16) -> Error {
    match status {
        404 => Error::Gone,
        429 => Error::Busy,
        _ => Error::Relay(format!("HTTP {status}")),
    }
}

/// Registers a link with the relay; returns when it ends (unix seconds).
fn register(
    relay: &str,
    channel: &str,
    token: &str,
    expires_in: u64,
    end_after_idle: u64,
    max_viewers: u32,
    client: &str,
) -> Result<u64, Error> {
    let body = serde_json::json!({
        "id": channel,
        "token": token,
        "expiresIn": expires_in,
        "endAfterIdle": end_after_idle,
        "maxViewers": max_viewers,
        "client": client,
    });
    let mut res = agent()
        .post(format!("{relay}/api/v1/shares"))
        .header("Content-Type", "application/json")
        .send(body.to_string())
        .map_err(|e| Error::Relay(e.to_string()))?;
    if res.status().as_u16() != 201 {
        return Err(http_error(res.status().as_u16()));
    }
    let reply: ExpiresReply = serde_json::from_reader(res.body_mut().as_reader())
        .map_err(|e| Error::Relay(e.to_string()))?;
    Ok(reply.expires_at)
}

impl Share {
    /// Makes a new link and registers it with the relay.
    pub fn create(cfg: &Config) -> Result<Share, Error> {
        let secret = Secret::generate()?;
        let keys = secret.derive();
        let token = publish_token()?;
        let expires_at = register(
            &cfg.relay,
            &keys.channel,
            &token,
            cfg.expires_in.clamp(60, MAX_LIFETIME_S),
            cfg.end_after_idle,
            cfg.max_viewers,
            &cfg.client,
        )?;
        Ok(Share::run(
            Saved {
                relay: cfg.relay.clone(),
                secret: secret.as_str().to_string(),
                token,
                expires_at,
                end_after_idle: cfg.end_after_idle,
                max_viewers: cfg.max_viewers,
                client: cfg.client.clone(),
            },
            secret,
            keys,
        ))
    }

    /// Picks up a share kept from before a restart. It may have ended
    /// meanwhile; the status says so once the relay answers.
    pub fn resume(saved: &Saved) -> Result<Share, Error> {
        let secret = Secret::parse(&saved.secret)?;
        let keys = secret.derive();
        if saved.expires_at <= now_s() {
            return Err(Error::Gone);
        }
        Ok(Share::run(saved.clone(), secret, keys))
    }

    fn run(saved: Saved, secret: Secret, keys: Keys) -> Share {
        let inner = Arc::new(Inner {
            relay: saved.relay,
            secret,
            keys,
            token: saved.token,
            end_after_idle: saved.end_after_idle,
            max_viewers: saved.max_viewers,
            client: saved.client,
            status: Mutex::new(Status {
                expires_at: saved.expires_at,
                ..Default::default()
            }),
            outbox: Mutex::new(Outbox::default()),
            wake: Condvar::new(),
            stop: AtomicBool::new(false),
        });
        let worker = inner.clone();
        std::thread::Builder::new()
            .name("share-publisher".into())
            .spawn(move || publish_loop(worker))
            .expect("spawn share publisher");
        Share { inner }
    }

    /// The link to send to viewers.
    pub fn link(&self) -> String {
        format!("{}/#{}", self.inner.relay, self.inner.secret.as_str())
    }

    pub fn saved(&self) -> Saved {
        Saved {
            relay: self.inner.relay.clone(),
            secret: self.inner.secret.as_str().to_string(),
            token: self.inner.token.clone(),
            expires_at: self.status().expires_at,
            end_after_idle: self.inner.end_after_idle,
            max_viewers: self.inner.max_viewers,
            client: self.inner.client.clone(),
        }
    }

    pub fn status(&self) -> Status {
        let mut s = self
            .inner
            .status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        s.video_queue = self
            .inner
            .outbox
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .video
            .len() as u32;
        s
    }

    pub fn is_ended(&self) -> bool {
        self.status().ended.is_some()
    }

    fn video_dropped(&self) {
        self.inner
            .status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .video_drops += 1;
    }

    fn put(&self, kind: Kind, plain: &[u8]) -> Result<(), Error> {
        if self.is_ended() {
            return Err(Error::Gone);
        }
        let frame = self.inner.keys.seal(kind, plain)?;
        let mut o = self.inner.outbox.lock().unwrap_or_else(|e| e.into_inner());
        // Only the newest frame of each kind waits: a slow link never queues up.
        match kind {
            Kind::State => o.state = Some(frame),
            Kind::Mission => o.mission = Some(frame),
            Kind::Track => o.track = Some(frame),
            Kind::VideoConfig => o.video_config = Some(frame),
            Kind::VideoKey => {
                o.video_need_key = false;
                if o.video.len() >= VIDEO_QUEUE {
                    o.video.clear();
                    self.video_dropped();
                }
                o.video.push_back(frame);
            }
            Kind::VideoDelta => {
                if o.video_need_key {
                    return Ok(());
                }
                if o.video.len() >= VIDEO_QUEUE {
                    // Behind: drop what waits and pick up at the next key frame.
                    o.video.clear();
                    o.video_need_key = true;
                    self.video_dropped();
                    return Ok(());
                }
                o.video.push_back(frame);
            }
        }
        self.inner.wake.notify_all();
        Ok(())
    }

    pub fn send_state(&self, f: &StateFrame) -> Result<(), Error> {
        self.put(
            Kind::State,
            &serde_json::to_vec(f).map_err(|e| Error::Relay(e.to_string()))?,
        )
    }

    pub fn send_mission(&self, f: &MissionFrame) -> Result<(), Error> {
        self.put(
            Kind::Mission,
            &serde_json::to_vec(f).map_err(|e| Error::Relay(e.to_string()))?,
        )
    }

    /// The video decoder setup, as JSON: `{codec, description, width, height}`
    /// (`description` is the AVC decoder record as a list of bytes).
    pub fn send_video_config(&self, json: &[u8]) -> Result<(), Error> {
        self.put(Kind::VideoConfig, json)
    }

    /// One encoded video frame (H.264, AVC format) with its time in µs.
    pub fn send_video(&self, key: bool, timestamp_us: i64, data: &[u8]) -> Result<(), Error> {
        let mut plain = Vec::with_capacity(8 + data.len());
        plain.extend_from_slice(&timestamp_us.to_le_bytes());
        plain.extend_from_slice(data);
        self.put(
            if key {
                Kind::VideoKey
            } else {
                Kind::VideoDelta
            },
            &plain,
        )
    }

    /// Someone is watching: video is only worth encoding then.
    pub fn watched(&self) -> bool {
        self.status().viewers > 0
    }

    pub fn send_track(&self, f: &TrackFrame) -> Result<(), Error> {
        self.put(
            Kind::Track,
            &serde_json::to_vec(f).map_err(|e| Error::Relay(e.to_string()))?,
        )
    }

    /// Adds time, up to 24 hours from when the share was made. Returns the new end.
    pub fn extend(&self, secs: u64) -> Result<u64, Error> {
        let mut res = agent()
            .patch(format!(
                "{}/api/v1/shares/{}",
                self.inner.relay, self.inner.keys.channel
            ))
            .header("Authorization", format!("Bearer {}", self.inner.token))
            .header("Content-Type", "application/json")
            .send(serde_json::json!({ "extendBy": secs }).to_string())
            .map_err(|e| Error::Relay(e.to_string()))?;
        if res.status().as_u16() != 200 {
            return Err(http_error(res.status().as_u16()));
        }
        let reply: ExpiresReply = serde_json::from_reader(res.body_mut().as_reader())
            .map_err(|e| Error::Relay(e.to_string()))?;
        self.inner
            .status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .expires_at = reply.expires_at;
        Ok(reply.expires_at)
    }

    /// Ends the share: the relay forgets it and tells viewers it has ended.
    /// Marked ended here even if the relay can't be reached; the relay then
    /// ends it on its own when the expiry or idle time runs out.
    pub fn stop(&self) -> Result<(), Error> {
        self.finish(Ended::Stopped);
        let res = agent()
            .delete(format!(
                "{}/api/v1/shares/{}",
                self.inner.relay, self.inner.keys.channel
            ))
            .header("Authorization", format!("Bearer {}", self.inner.token))
            .call()
            .map_err(|e| Error::Relay(e.to_string()))?;
        match res.status().as_u16() {
            204 | 404 => Ok(()),
            s => Err(http_error(s)),
        }
    }

    fn finish(&self, why: Ended) {
        finish(&self.inner, why);
    }
}

fn finish(inner: &Inner, why: Ended) {
    inner.stop.store(true, Ordering::SeqCst);
    let mut s = inner.status.lock().unwrap_or_else(|e| e.into_inner());
    s.live = false;
    s.viewers = 0;
    if s.ended.is_none() {
        s.ended = Some(why);
    }
    inner.wake.notify_all();
}

fn set_problem(inner: &Inner, p: String) {
    let mut s = inner.status.lock().unwrap_or_else(|e| e.into_inner());
    s.live = false;
    s.viewers = 0;
    s.problem = Some(p);
}

type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

fn connect(inner: &Inner) -> Result<Socket, Error> {
    let ws_base = if let Some(rest) = inner.relay.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = inner.relay.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        return Err(Error::Relay("relay URL must start with https://".into()));
    };
    let url = format!("{ws_base}/api/v1/shares/{}/publish", inner.keys.channel);
    let mut req = url
        .as_str()
        .into_client_request()
        .map_err(|e| Error::Relay(e.to_string()))?;
    req.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {}", inner.token))
            .map_err(|e| Error::Relay(e.to_string()))?,
    );
    let host = req.uri().host().unwrap_or_default().to_string();
    let port = req
        .uri()
        .port_u16()
        .unwrap_or(if ws_base.starts_with("wss") { 443 } else { 80 });
    let addr = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| Error::Relay(e.to_string()))?
        .next()
        .ok_or_else(|| Error::Relay("relay address not found".into()))?;
    let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(8))
        .map_err(|e| Error::Relay(e.to_string()))?;
    tcp.set_nodelay(true).ok();
    tcp.set_read_timeout(Some(Duration::from_secs(10))).ok();
    let (ws, _) = tungstenite::client_tls(req, tcp).map_err(|e| match e {
        tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))
            if r.status().as_u16() == 404 =>
        {
            Error::Gone
        }
        e => Error::Relay(e.to_string()),
    })?;
    // Short reads from here on, so the loop can also send.
    match ws.get_ref() {
        MaybeTlsStream::Plain(s) => s.set_read_timeout(Some(Duration::from_millis(15))).ok(),
        MaybeTlsStream::Rustls(s) => s
            .sock
            .set_read_timeout(Some(Duration::from_millis(15)))
            .ok(),
        _ => None,
    };
    Ok(ws)
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum FromRelay {
    Viewers {
        n: u32,
    },
    #[serde(rename_all = "camelCase")]
    Expires {
        at: u64,
    },
    /// The relay dropped video over its rate; `n` counts up for this connection.
    VideoDropped {
        n: u64,
    },
    Ended,
}

/// The relay doesn't know the link. If it wasn't stopped or out of time,
/// register the same id and token again for the time left. A relay that
/// ended it on purpose refuses (409, the id stays spent), which ends it here.
fn register_again(inner: &Inner) -> Result<(), Error> {
    let left = inner
        .status
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .expires_at
        .saturating_sub(now_s());
    if left < 60 {
        return Err(Error::Gone);
    }
    match register(
        &inner.relay,
        &inner.keys.channel,
        &inner.token,
        left,
        inner.end_after_idle,
        inner.max_viewers,
        &inner.client,
    ) {
        Ok(_) => Ok(()),
        Err(Error::Relay(e)) if e == "HTTP 409" => Err(Error::Gone),
        Err(e) => Err(e),
    }
}

fn publish_loop(inner: Arc<Inner>) {
    let mut backoff = Duration::from_secs(1);
    while !inner.stop.load(Ordering::SeqCst) {
        if now_s()
            >= inner
                .status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .expires_at
        {
            finish(&inner, Ended::Expired);
            break;
        }
        match connect(&inner) {
            Ok(ws) => {
                backoff = Duration::from_secs(1);
                {
                    let mut s = inner.status.lock().unwrap_or_else(|e| e.into_inner());
                    s.live = true;
                    s.problem = None;
                }
                if let Err(e) = session(&inner, ws) {
                    if !inner.stop.load(Ordering::SeqCst) {
                        log::info!("share: relay connection lost: {e}");
                        set_problem(&inner, e.to_string());
                    }
                }
            }
            Err(Error::Gone) => match register_again(&inner) {
                // The relay had lost it (restart without its saved state): same link, same key.
                Ok(()) => {
                    log::info!("share: the relay had lost the link; registered it again");
                    continue;
                }
                Err(Error::Gone) => {
                    finish(&inner, Ended::Gone);
                    break;
                }
                Err(e) => set_problem(&inner, e.to_string()),
            },
            Err(e) => {
                log::info!("share: can't reach the relay: {e}");
                set_problem(&inner, e.to_string());
            }
        }
        if inner.stop.load(Ordering::SeqCst) {
            break;
        }
        // Wait before trying again, but wake at once on stop.
        let g = inner.outbox.lock().unwrap_or_else(|e| e.into_inner());
        let _ = inner
            .wake
            .wait_timeout_while(g, backoff, |_| !inner.stop.load(Ordering::SeqCst));
        backoff = (backoff * 2).min(Duration::from_secs(15));
    }
}

fn session(inner: &Inner, mut ws: Socket) -> Result<(), Error> {
    let mut last_ping = Instant::now();
    // The relay's count of dropped video on this connection.
    let mut relay_seen = 0u64;
    // The relay replays its own copies to new viewers, but after a reconnect
    // it may have lost them: resend the newest of each kind once.
    let mut sent_mission: Option<Vec<u8>> = None;
    let mut sent_track: Option<Vec<u8>> = None;
    let mut sent_video_config: Option<Vec<u8>> = None;
    loop {
        if inner.stop.load(Ordering::SeqCst) {
            let _ = ws.close(None);
            let _ = ws.flush();
            return Ok(());
        }
        if now_s()
            >= inner
                .status
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .expires_at
        {
            finish(inner, Ended::Expired);
            let _ = ws.close(None);
            return Ok(());
        }
        // Outgoing.
        let (state, mission, track, video_config, video) = {
            let mut o = inner.outbox.lock().unwrap_or_else(|e| e.into_inner());
            if o.empty() {
                o = inner
                    .wake
                    .wait_timeout(o, Duration::from_millis(100))
                    .unwrap_or_else(|e| e.into_inner())
                    .0;
            }
            let video: Vec<Vec<u8>> = o.video.drain(..).collect();
            (
                o.state.take(),
                o.mission.clone(),
                o.track.clone(),
                o.video_config.clone(),
                video,
            )
        };
        for f in [
            state,
            take_new(&mut sent_mission, mission),
            take_new(&mut sent_track, track),
            take_new(&mut sent_video_config, video_config),
        ]
        .into_iter()
        .flatten()
        .chain(video)
        {
            ws.send(Message::Binary(f.into()))
                .map_err(|e| Error::Relay(e.to_string()))?;
        }
        if last_ping.elapsed() > Duration::from_secs(20) {
            ws.send(Message::Ping(Vec::new().into()))
                .map_err(|e| Error::Relay(e.to_string()))?;
            last_ping = Instant::now();
        }
        // Incoming: only counts, expiry and "ended".
        loop {
            match ws.read() {
                Ok(Message::Text(t)) => match serde_json::from_str::<FromRelay>(&t) {
                    Ok(FromRelay::Viewers { n }) => {
                        inner
                            .status
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .viewers = n
                    }
                    Ok(FromRelay::Expires { at }) => {
                        inner
                            .status
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .expires_at = at
                    }
                    Ok(FromRelay::VideoDropped { n }) => {
                        let mut st = inner.status.lock().unwrap_or_else(|e| e.into_inner());
                        // Counted per connection; this one started at zero.
                        st.relay_video_drops += n.saturating_sub(relay_seen);
                        relay_seen = n;
                    }
                    Ok(FromRelay::Ended) => {
                        finish(inner, Ended::Gone);
                        return Ok(());
                    }
                    Err(_) => {}
                },
                Ok(Message::Close(c)) => {
                    let code = c.map(|c| u16::from(c.code)).unwrap_or(1000);
                    if code == CLOSE_ENDED || code == CLOSE_UNKNOWN {
                        finish(inner, Ended::Gone);
                        return Ok(());
                    }
                    return Err(Error::Relay(format!("closed ({code})")));
                }
                Ok(_) => {}
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    break
                }
                Err(e) => return Err(Error::Relay(e.to_string())),
            }
        }
    }
}

/// Returns `cur` when it differs from what was last sent.
fn take_new(last: &mut Option<Vec<u8>>, cur: Option<Vec<u8>>) -> Option<Vec<u8>> {
    match cur {
        Some(c) if last.as_ref() != Some(&c) => {
            *last = Some(c.clone());
            Some(c)
        }
        _ => None,
    }
}
