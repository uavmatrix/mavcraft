//! Go live: publish a stream to an RTMP/RTMPS service (YouTube and others)
//! or an SRT receiver, and keep it up when the network doesn't.
//!
//! The feeding side ([`Live::frame`]) only puts a frame in a short queue and
//! never waits, so nothing that happens here can hold up the video, the HUD
//! or the recording. The network side is a task of its own: it connects,
//! sends, and connects again after a break.

mod rtmp;
mod sound;
mod srt;
mod tsmux;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::{watch, Notify};

use crate::out::Track;
use crate::VideoEvent;
pub use sound::SoundState;
use sound::{Chunk, Sound};

/// Where to publish. Has the stream key, so it is never logged or shown:
/// use [`LiveOptions::label`].
#[derive(Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveOptions {
    /// `rtmp://`, `rtmps://` or `srt://host:port`.
    pub url: String,
    /// RTMP stream key.
    pub key: String,
    /// SRT stream ID.
    pub stream_id: String,
    /// SRT passphrase: encrypts the stream when set.
    pub passphrase: String,
    /// SRT latency: how long the receiver waits for lost packets.
    pub latency_ms: u32,
    /// The picture is drawn and encoded on this computer, so it comes a
    /// little later than the sound that belongs to it.
    pub encoded: bool,
    /// Extra trusted certificates (DER) for `rtmps://`, for tests.
    #[serde(skip)]
    pub extra_roots: Vec<Vec<u8>>,
}

impl std::fmt::Debug for LiveOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "LiveOptions({})", self.label())
    }
}

impl LiveOptions {
    /// `scheme://host` only: paths and queries can hold keys.
    pub fn label(&self) -> String {
        match url::Url::parse(self.url.trim()) {
            Ok(u) => format!("{}://{}", u.scheme(), u.host_str().unwrap_or("?")),
            Err(_) => "?".into(),
        }
    }
}

/// Why publishing stopped or was interrupted. The UI has words for each code.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveError {
    pub code: &'static str,
    /// What the server or the system said, if anything.
    pub detail: Option<String>,
}

impl LiveError {
    fn new(code: &'static str) -> Self {
        Self { code, detail: None }
    }
    fn with(code: &'static str, detail: impl ToString) -> Self {
        // A server's words, cut to a sane length for the UI.
        let d: String = detail
            .to_string()
            .chars()
            .filter(|c| !c.is_control())
            .take(200)
            .collect();
        Self {
            code,
            detail: Some(d).filter(|d| !d.is_empty()),
        }
    }
    /// Trying again can't help unless the settings or the server change.
    fn needs_user(&self) -> bool {
        matches!(
            self.code,
            "badUrl"
                | "tls"
                | "refused"
                | "key"
                | "hangsUp"
                | "passphrase"
                | "rejected"
                | "srtRefused"
                | "notRtmp"
                | "noKey"
                | "badKey"
                | "badPassphrase"
        )
    }
}

impl std::fmt::Display for LiveError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.detail {
            Some(d) => write!(f, "{}: {d}", self.code),
            None => f.write_str(self.code),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveState {
    /// No picture to send yet.
    Waiting,
    Connecting,
    Live,
    /// The connection broke; trying again.
    Retrying,
    /// Given up: the user has to change something.
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveStatus {
    pub state: LiveState,
    /// Why it isn't live, or why the last connection ended.
    pub error: Option<LiveError>,
    /// Bytes handed to the network since the start.
    pub sent: u64,
    /// Frames thrown away because the connection couldn't keep up.
    pub dropped: u64,
    /// The connection couldn't keep up in the last seconds.
    pub slow: bool,
    /// Times it went live again after a break.
    pub reconnects: u32,
    /// SRT only: round trip and packets sent again after a loss.
    pub rtt_ms: Option<u32>,
    pub resent: Option<u64>,
    pub sound: SoundState,
}

struct Inner {
    status: LiveStatus,
    slow_at: Option<Instant>,
}

/// Shared between the feeding side and the network task.
#[derive(Clone)]
struct Shared(Arc<Mutex<Inner>>);

impl Shared {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(Inner {
            status: LiveStatus {
                state: LiveState::Waiting,
                error: None,
                sent: 0,
                dropped: 0,
                slow: false,
                reconnects: 0,
                rtt_ms: None,
                resent: None,
                sound: SoundState::None,
            },
            slow_at: None,
        })))
    }
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn state(&self, s: LiveState, e: Option<LiveError>) {
        let mut g = self.lock();
        g.status.state = s;
        g.status.error = e;
    }
    fn sent(&self, n: usize) {
        self.lock().status.sent += n as u64;
    }
    fn dropped(&self, n: u64) {
        let mut g = self.lock();
        g.status.dropped += n;
        g.slow_at = Some(Instant::now());
    }
    fn srt(&self, rtt_ms: u32, resent: u64) {
        let mut g = self.lock();
        g.status.rtt_ms = Some(rtt_ms);
        g.status.resent = Some(g.status.resent.unwrap_or(0) + resent);
    }
}

/// How long "can't keep up" stays on after the last dropped frame.
const SLOW_HOLD: Duration = Duration::from_secs(10);
/// Longest stretch of video queued for a slow connection. Past it the queue
/// is emptied and sending goes on from the next keyframe, so the stream
/// stays live instead of falling further and further behind.
const MAX_QUEUE_US: i64 = 2_500_000;
const MAX_QUEUE_BYTES: usize = 24 * 1024 * 1024;

struct Item {
    track: Arc<Track>,
    key: bool,
    /// When it is shown.
    ts_us: i64,
    /// When it is decoded: earlier in a stream with B-frames.
    dts_us: i64,
    data: Vec<u8>,
    /// The sound up to this picture.
    sound: Vec<Chunk>,
}

/// Works out decode times. Cameras send only the time a frame is shown, but
/// servers want both, and a decode time that never goes back.
#[derive(Default)]
struct Order {
    /// The newest show times, latest first.
    seen: VecDeque<i64>,
    /// The most frames seen that are sent before one shown earlier.
    depth: usize,
}

impl Order {
    /// H.264 and H.265 reorder over at most 16 frames.
    const MAX: usize = 16;

    fn dts(&mut self, pts: i64) -> i64 {
        // Another clock: the camera or the source changed.
        if self
            .seen
            .front()
            .is_some_and(|&last| pts < last - 1_000_000 || pts > last + 60_000_000)
        {
            self.seen.clear();
        }
        let later = self.seen.iter().take_while(|t| **t > pts).count();
        self.depth = self.depth.max(later.min(Self::MAX));
        self.seen.insert(later, pts);
        self.seen.truncate(Self::MAX + 1);
        // With `depth` frames ahead of their turn, this one is decoded when
        // the frame that many places back is shown.
        match self.seen.get(self.depth) {
            Some(t) => *t,
            None => {
                let missing = (self.depth + 1 - self.seen.len()) as i64;
                self.seen.back().map_or(pts, |t| t - missing * 10_000)
            }
        }
    }
}

#[derive(Default)]
struct Queue {
    track: Option<Arc<Track>>,
    order: Order,
    items: VecDeque<Item>,
    bytes: usize,
    /// Throw frames away until the next keyframe.
    need_key: bool,
    /// Nobody is reading: keep only what a new connection starts from.
    idle: bool,
    /// Sending has begun, so a frame thrown away is a frame lost.
    begun: bool,
}

/// The frame queue between the video path and the network task.
struct Feed {
    q: Mutex<Queue>,
    sound: Sound,
    more: Notify,
    shared: Shared,
}

impl Feed {
    fn new(shared: Shared, sound: Sound) -> Self {
        Self {
            q: Mutex::new(Queue {
                need_key: true,
                idle: true,
                ..Default::default()
            }),
            sound,
            more: Notify::new(),
            shared,
        }
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.q.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn push(&self, key: bool, ts_us: i64, data: &[u8]) {
        let mut lost = 0;
        {
            let mut q = self.lock();
            let Some(track) = q.track.clone() else { return };
            let depth = q.order.depth;
            let dts_us = q.order.dts(ts_us);
            // The newest picture is what the camera sees as this comes in; with
            // B-frames that is later than `dts_us`. Taken for a picture that is
            // thrown away too, to stay in step.
            let newest = q.order.seen.front().copied().unwrap_or(ts_us);
            let sound = self.sound.upto(newest);
            if q.idle && q.order.depth > depth {
                // Now known better, and nothing was sent yet.
                let mut o = Order {
                    depth: q.order.depth,
                    ..Default::default()
                };
                for i in &mut q.items {
                    i.dts_us = o.dts(i.ts_us);
                }
            }
            if q.idle && key {
                q.items.clear();
                q.bytes = 0;
            }
            if q.need_key && !key {
                if q.begun {
                    drop(q);
                    self.shared.dropped(1);
                }
                return;
            }
            let behind = q
                .items
                .front()
                .is_some_and(|f| (dts_us - f.dts_us).abs() > MAX_QUEUE_US)
                || q.bytes + data.len() > MAX_QUEUE_BYTES;
            if behind {
                if q.begun {
                    lost = q.items.len() as u64;
                }
                q.items.clear();
                q.bytes = 0;
                q.need_key = !key;
                if q.need_key && q.begun {
                    lost += 1;
                }
            } else {
                q.need_key = false;
            }
            if !q.need_key {
                q.begun = !q.idle;
                q.bytes += data.len();
                q.items.push_back(Item {
                    track,
                    key,
                    ts_us,
                    dts_us,
                    data: data.to_vec(),
                    sound,
                });
            }
        }
        if lost > 0 {
            self.shared.dropped(lost);
        }
        self.more.notify_one();
    }

    /// Forget what is queued; the next item is a keyframe.
    fn restart(&self, idle: bool) {
        let mut q = self.lock();
        q.items.clear();
        q.bytes = 0;
        q.need_key = true;
        q.idle = idle;
        q.begun = false;
    }

    /// A reader took over: from now on keep every frame.
    fn reading(&self) {
        self.lock().idle = false;
    }

    /// The next frame. Cancel safe.
    async fn next(&self) -> Item {
        loop {
            {
                let mut q = self.lock();
                if let Some(i) = q.items.pop_front() {
                    q.bytes -= i.data.len();
                    return i;
                }
            }
            self.more.notified().await;
        }
    }

    /// Wait until a keyframe is there to start from, and say what it is.
    async fn ready(&self) -> Arc<Track> {
        let mut since = None;
        loop {
            {
                let q = self.lock();
                if let Some(i) = q.items.front() {
                    // A few frames show in what order the camera sends them.
                    let t = *since.get_or_insert_with(Instant::now);
                    if q.order.seen.len() > 5 || t.elapsed() > Duration::from_secs(1) {
                        return i.track.clone();
                    }
                }
            }
            let _ = tokio::time::timeout(Duration::from_millis(250), self.more.notified()).await;
        }
    }
}

/// Source timestamps on a clock that starts at zero and never jumps: a
/// camera that restarts can start its clock over.
struct Clock {
    base: Option<i64>,
    last: i64,
}

impl Clock {
    fn new() -> Self {
        Self {
            base: None,
            last: 0,
        }
    }
    /// When `i` is decoded and shown, in microseconds since the first frame.
    fn item(&mut self, i: &Item) -> (i64, i64) {
        let dts = self.at(i.dts_us);
        (dts, dts + (i.ts_us - i.dts_us).max(0))
    }

    /// Microseconds since the first frame.
    fn at(&mut self, ts_us: i64) -> i64 {
        let base = *self.base.get_or_insert(ts_us);
        let mut t = ts_us.saturating_sub(base);
        // A little jitter is no new clock; a new one steps far.
        if t < self.last - 1_000_000 || t > self.last + 60_000_000 {
            t = self.last + 40_000;
            self.base = Some(ts_us.saturating_sub(t));
        }
        self.last = self.last.max(t);
        t.max(0)
    }
}

enum Target {
    Rtmp(rtmp::Target),
    Srt(srt::Target),
}

fn parse(o: &LiveOptions) -> Result<Target, LiveError> {
    let bad = |d: &str| LiveError::with("badUrl", d);
    let u = url::Url::parse(o.url.trim()).map_err(|e| bad(&e.to_string()))?;
    match u.scheme() {
        "rtmp" | "rtmps" => rtmp::Target::new(&u, o).map(Target::Rtmp),
        "srt" => srt::Target::new(&u, o).map(Target::Srt),
        s => Err(bad(s)),
    }
}

/// Resolve `host:port` to addresses to try, IPv4 and IPv6 as the system orders them.
async fn resolve(host: &str, port: u16) -> Result<Vec<std::net::SocketAddr>, LiveError> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let r = tokio::time::timeout(
        Duration::from_secs(8),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| LiveError::new("dns"))?
    .map_err(|_| LiveError::new("dns"))?;
    let v: Vec<_> = r.collect();
    if v.is_empty() {
        return Err(LiveError::new("dns"));
    }
    Ok(v)
}

/// A stream being published. Drop it (or call [`Live::stop`]) to end it.
pub struct Live {
    feed: Arc<Feed>,
    shared: Shared,
    stop: watch::Sender<bool>,
}

impl Live {
    /// Check the options and start. Must run inside a Tokio runtime.
    pub fn start(opts: &LiveOptions) -> Result<Self, LiveError> {
        let target = parse(opts)?;
        let shared = Shared::new();
        let feed = Arc::new(Feed::new(shared.clone(), Sound::new(opts.encoded)));
        let (stop, stopped) = watch::channel(false);
        tokio::spawn(run(
            target,
            opts.label(),
            feed.clone(),
            shared.clone(),
            stopped,
        ));
        Ok(Self { feed, shared, stop })
    }

    pub fn track(&self, t: &Track) {
        let mut q = self.feed.lock();
        q.track = Some(Arc::new(t.clone()));
        q.order = Order::default();
    }

    /// Queue one access unit. Never waits.
    pub fn frame(&self, key: bool, ts_us: i64, data: &[u8]) {
        self.feed.push(key, ts_us, data);
    }

    /// The camera's sound: [`VideoEvent::AudioConfig`] and
    /// [`VideoEvent::Audio`]. Never waits.
    pub fn sound(&self, ev: &VideoEvent) {
        self.feed.sound.event(ev);
    }

    /// Sound from a capture device: interleaved 16-bit samples.
    pub fn pcm(&self, rate: u32, channels: u16, data: &[u8]) {
        self.feed.sound.pcm(rate, channels, data);
    }

    /// Forget the sound so far: it comes from another camera from now on, or
    /// was turned off.
    pub fn clear_sound(&self) {
        self.feed.sound.clear();
    }

    pub fn status(&self) -> LiveStatus {
        let g = self.shared.lock();
        let mut s = g.status.clone();
        s.sound = self.feed.sound.state();
        s.slow = s.state == LiveState::Live && g.slow_at.is_some_and(|t| t.elapsed() < SLOW_HOLD);
        s
    }

    /// End the stream. The task says goodbye to the server on its own time.
    pub fn stop(&self) {
        let _ = self.stop.send(true);
    }
}

impl Drop for Live {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Resolves when the user stops (or the [`Live`] is gone).
async fn stopped(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|s| *s).await;
}

/// A connection counts as live once it has taken video for this long:
/// servers accept a wrong key and hang up right after.
const SETTLED: Duration = Duration::from_secs(4);
/// And as proven after this long: the address and key are right, so any
/// later break is worth waiting out.
const PROVEN: Duration = Duration::from_secs(15);

/// Told by a connection about its progress.
struct Progress {
    shared: Shared,
    since: Option<Instant>,
    /// This connection reached live.
    live: bool,
    was_live: bool,
}

impl Progress {
    fn sent(&mut self, n: usize) {
        self.shared.sent(n);
        let since = *self.since.get_or_insert_with(Instant::now);
        if !self.live && since.elapsed() >= SETTLED {
            self.live = true;
            let mut g = self.shared.lock();
            g.status.state = LiveState::Live;
            g.status.error = None;
            g.slow_at = None;
            if self.was_live {
                g.status.reconnects += 1;
            }
        }
    }

    fn proven(&self) -> bool {
        self.since.is_some_and(|t| t.elapsed() >= PROVEN)
    }
}

fn backoff(tries: u32) -> Duration {
    Duration::from_secs(match tries {
        0 | 1 => 1,
        2 => 2,
        3 => 4,
        4 => 8,
        _ => 15,
    })
}

async fn run(
    target: Target,
    label: String,
    feed: Arc<Feed>,
    shared: Shared,
    mut stop: watch::Receiver<bool>,
) {
    let mut was_live = false;
    // Known to work: from then on only the user ends it. A server can hold
    // the old session for a while after a break and refuse the key as
    // already in use.
    let mut proven = false;
    let mut tries = 0u32;
    let mut hangups = 0u32;
    log::info!("go live: starting to {label}");
    loop {
        let track = tokio::select! {
            t = feed.ready() => t,
            _ = stopped(&mut stop) => return,
        };
        {
            let mut g = shared.lock();
            if g.status.state == LiveState::Waiting {
                g.status.state = LiveState::Connecting;
            }
        }
        let mut p = Progress {
            shared: shared.clone(),
            since: None,
            live: false,
            was_live,
        };
        let r = match &target {
            Target::Rtmp(t) => rtmp::publish(t, &track, &feed, &mut p, &mut stop).await,
            Target::Srt(t) => srt::publish(t, &feed, &mut p, &mut stop).await,
        };
        feed.restart(true);
        let mut e = match r {
            Ok(()) => {
                log::info!("go live: stopped");
                return;
            }
            Err(e) => e,
        };
        was_live |= p.live;
        if p.proven() {
            proven = true;
            tries = 0;
            hangups = 0;
        } else if e.code == "closed" {
            hangups += 1;
            if hangups >= 3 {
                e.code = "hangsUp";
            }
        }
        tries += 1;
        if e.needs_user() && !proven {
            log::warn!("go live: {label}: {e}, giving up");
            shared.state(LiveState::Failed, Some(e));
            // Nothing reads the queue any more.
            feed.lock().track = None;
            return;
        }
        let wait = backoff(tries);
        log::warn!("go live: {label}: {e}, trying again in {wait:?}");
        shared.state(LiveState::Retrying, Some(e));
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = stopped(&mut stop) => return,
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::h264;

    pub const SPS: [u8; 24] = [
        0x67, 0x42, 0xc0, 0x0d, 0xd9, 0x01, 0x41, 0xfb, 0x01, 0x10, 0x00, 0x00, 0x03, 0x00, 0x10,
        0x00, 0x00, 0x03, 0x03, 0x20, 0xf1, 0x42, 0xa4, 0x80,
    ];
    pub const PPS: [u8; 5] = [0x68, 0xcb, 0x83, 0xcb, 0x20];

    pub fn track() -> Track {
        Track::new(
            "avc1.42c00d",
            &h264::avcc_from_sps_pps(&SPS, &PPS),
            320,
            240,
        )
        .unwrap()
    }

    pub fn nal(b: &[u8]) -> Vec<u8> {
        let mut v = (b.len() as u32).to_be_bytes().to_vec();
        v.extend_from_slice(b);
        v
    }

    fn feed() -> (Feed, Shared) {
        let s = Shared::new();
        let f = Feed::new(s.clone(), Sound::new(false));
        f.lock().track = Some(Arc::new(track()));
        (f, s)
    }

    #[test]
    fn queue_starts_at_a_keyframe_and_drops_to_the_next_when_behind() {
        let (f, s) = feed();
        f.reading();
        f.push(false, 0, &[1]);
        assert!(f.lock().items.is_empty(), "nothing before a keyframe");
        for i in 0..60i64 {
            f.push(i == 0, i * 40_000, &[1]);
        }
        assert_eq!(f.lock().items.len(), 60);
        // Nobody reads: past 2.5 s everything goes, until the next keyframe.
        for i in 60..70i64 {
            f.push(false, i * 40_000, &[1]);
        }
        assert!(f.lock().items.is_empty());
        assert!(s.lock().status.dropped >= 65);
        f.push(true, 70 * 40_000, &[1]);
        f.push(false, 71 * 40_000, &[1]);
        let q = f.lock();
        assert_eq!(q.items.len(), 2);
        assert!(q.items[0].key);
        assert_eq!(q.bytes, 2);
    }

    #[test]
    fn while_disconnected_only_the_newest_keyframe_on_is_kept_and_nothing_counts_as_lost() {
        let (f, s) = feed();
        for i in 0..500i64 {
            f.push(i % 50 == 0, i * 40_000, &[0; 1000]);
            let q = f.lock();
            assert!(q.items.len() <= 50 && q.items[0].key);
        }
        assert_eq!(s.lock().status.dropped, 0);
    }

    #[test]
    fn clock_starts_at_zero_and_survives_a_restarted_camera() {
        let mut c = Clock::new();
        assert_eq!(c.at(5_000_000_000), 0);
        assert_eq!(c.at(5_000_040_000), 40_000);
        // A little jitter.
        assert_eq!(c.at(5_000_020_000), 20_000);
        // The camera's clock starts over.
        assert_eq!(c.at(7), 80_000);
        assert_eq!(c.at(40_007), 120_000);
        // And jumps far ahead.
        assert_eq!(c.at(9_000_000_000), 160_000);
        // Ten quiet seconds stay ten seconds.
        assert_eq!(c.at(9_010_000_000), 10_160_000);
    }

    #[test]
    fn decode_times_go_forward_and_never_pass_the_show_time() {
        // Without B-frames the two are the same.
        let mut o = Order::default();
        for t in [0, 40, 81, 119, 5_000] {
            assert_eq!(o.dts(t * 1000), t * 1000);
        }
        // One and two reference B-frames, and a camera whose clock starts over.
        for g in [
            &[0i64, 3, 1, 2][..],
            &[0, 4, 2, 1, 3],
            &[0, 8, 4, 2, 1, 3, 6, 5, 7],
        ] {
            let mut o = Order::default();
            let n = g.len() as i64 - 1;
            let mut last = i64::MIN;
            for gop in 0..40 {
                for &p in &g[usize::from(gop % 20 > 0)..] {
                    let base = if gop < 20 { 90_000_000 } else { -900_000_000 };
                    if gop == 20 && p == 0 {
                        last = i64::MIN;
                    }
                    let pts = base + (gop * n + p) * 40_000;
                    let dts = o.dts(pts);
                    // The first few frames show how far they are reordered.
                    if gop > 0 {
                        assert!(dts > last, "{g:?} {gop} {p}: {dts} after {last}");
                    }
                    assert!(dts <= pts);
                    last = dts;
                }
            }
        }
    }

    #[test]
    fn keys_stay_out_of_logs() {
        let o = LiveOptions {
            url: "rtmp://host.example/app/secret?token=secret".into(),
            key: "secret".into(),
            stream_id: "secret".into(),
            passphrase: "secretsecret".into(),
            ..Default::default()
        };
        assert_eq!(format!("{o:?}"), "LiveOptions(rtmp://host.example)");
    }

    #[test]
    fn refuses_addresses_it_cannot_use() {
        for url in [
            "",
            "youtube.com",
            "https://youtube.com/live",
            "rtmp://",
            "srt://host",
        ] {
            let o = LiveOptions {
                url: url.into(),
                key: "k".into(),
                ..Default::default()
            };
            assert_eq!(parse(&o).err().map(|e| e.code), Some("badUrl"), "{url}");
        }
    }
}
