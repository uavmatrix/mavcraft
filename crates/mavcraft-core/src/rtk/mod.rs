//! RTK corrections: RTCM 3 from an NTRIP caster or from a base station on a
//! serial port, sent to every vehicle as `GPS_RTCM_DATA`.
//!
//! One source runs at a time, on its own thread. It reconnects on its own
//! with a growing pause, and a panic inside it ends that session only: the
//! loop logs it and starts a new one.

pub mod inject;
pub mod ntrip;
pub mod rtcm;
pub mod ubx;

use std::collections::{BTreeMap, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mavlink::dialects::ardupilotmega::MavMessage;
use serde::{Deserialize, Serialize};

use inject::Fragmenter;
use ntrip::{Dechunker, Reply, Version};
use rtcm::{Constellation, Framer, StationPos};
use ubx::{BaseMode, SurveyIn};

/// Where corrections come from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    #[serde(rename_all = "camelCase")]
    Ntrip {
        host: String,
        port: u16,
        mountpoint: String,
        #[serde(default)]
        username: String,
        /// Never sent to the UI: the app fills it in from the OS keychain.
        #[serde(default, skip_serializing)]
        password: String,
        #[serde(default)]
        version: Version,
        /// Send the rover's position (NMEA GGA) every 10 s. Network (VRS)
        /// mountpoints need it; single bases ignore it.
        #[serde(default = "yes")]
        send_position: bool,
    },
    /// A base station receiver on a serial (or USB) port.
    #[serde(rename_all = "camelCase")]
    Serial {
        port: String,
        baud: u32,
        base: BaseMode,
    },
}

fn yes() -> bool {
    true
}

impl Source {
    /// A short label for logs and the status line (no credentials).
    pub fn label(&self) -> String {
        match self {
            Source::Ntrip {
                host,
                port,
                mountpoint,
                ..
            } => format!("{host}:{port}/{}", mountpoint.trim_start_matches('/')),
            Source::Serial { port, .. } => port.clone(),
        }
    }
}

/// Why a session ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// The caster or port could not be reached or opened.
    Connect,
    /// The caster refused the user name or password.
    Unauthorized,
    /// The caster has no such mountpoint.
    Mountpoint,
    /// The caster answered something else.
    Caster,
    /// The caster closed the connection.
    Closed,
    /// Nothing arrived for too long.
    NoData,
    /// Nothing arrived, and the mountpoint wants the rover's position but
    /// no vehicle had one to send.
    NoPosition,
    /// Reading the serial port failed (unplugged?).
    Serial,
    /// The source stopped after an internal error.
    Internal,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum State {
    #[default]
    Off,
    /// Opening the connection or port.
    Connecting { attempt: u32 },
    /// Connected, no corrections yet (e.g. a base still surveying in).
    Waiting,
    /// Corrections are flowing.
    Streaming,
    /// Retrying in `retry_s`.
    #[serde(rename_all = "camelCase")]
    Error {
        code: ErrorCode,
        detail: String,
        retry_s: u32,
    },
}

/// One RTCM message type seen in the stream.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MsgStat {
    pub msg_type: u16,
    pub count: u64,
    /// Per second, over the last 10 s.
    pub rate_hz: f32,
    pub age_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SatCount {
    pub constellation: Constellation,
    pub count: u32,
}

/// What the RTK panel shows.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub state: State,
    /// The running source's label, `None` when off.
    pub source: Option<String>,
    /// Corrections sent to the vehicles, bytes.
    pub bytes: u64,
    /// Bytes per second over the last 5 s.
    pub rate_bps: f64,
    /// Since the last RTCM frame arrived.
    pub age_ms: Option<u64>,
    pub frames: u64,
    pub crc_errors: u64,
    /// Frames too long for `GPS_RTCM_DATA` (over 720 bytes), not sent.
    pub too_long: u64,
    pub messages: Vec<MsgStat>,
    /// Satellites in the corrections, by constellation (from MSM messages).
    pub satellites: Vec<SatCount>,
    /// The base station's position (messages 1005/1006).
    pub station: Option<StationPos>,
    /// A serial base's survey-in progress.
    pub survey_in: Option<SurveyIn>,
    /// The receiver accepted (`true`) or refused (`false`) the base
    /// configuration; `None` before it answers or when not configuring.
    pub base_configured: Option<bool>,
    /// GGA sentences sent to the caster.
    pub gga_sent: u64,
    /// Connected to a caster that wants the rover's position, and no vehicle
    /// has one to send yet (no GPS fix).
    pub waiting_for_position: bool,
    /// Links the last frame went out on.
    pub links: u32,
}

/// Live counters behind [`Status`].
#[derive(Default)]
pub(crate) struct Live {
    status: Status,
    last_frame: Option<Instant>,
    recent_bytes: VecDeque<(Instant, usize)>,
    types: BTreeMap<u16, (u64, VecDeque<Instant>, Instant)>,
    sats: BTreeMap<Constellation, (u32, Instant)>,
    /// Corrections came in this run before any position was sent: the
    /// caster doesn't need one, so a later stall isn't for want of one.
    flowed_without_position: bool,
}

impl Live {
    fn on_frame(&mut self, f: &rtcm::Frame, links: Option<u32>) {
        let now = Instant::now();
        let s = &mut self.status;
        s.frames += 1;
        match links {
            Some(n) => {
                s.bytes += f.0.len() as u64;
                s.links = n;
                self.recent_bytes.push_back((now, f.0.len()));
            }
            None => s.too_long += 1,
        }
        self.last_frame = Some(now);
        let p = f.payload();
        if let Some(t) = rtcm::message_type(p) {
            let e = self.types.entry(t).or_insert((0, VecDeque::new(), now));
            e.0 += 1;
            e.1.push_back(now);
            e.2 = now;
            while e
                .1
                .front()
                .is_some_and(|t| now - *t > Duration::from_secs(10))
            {
                e.1.pop_front();
            }
        }
        if let Some(st) = rtcm::station_position(p) {
            s.station = Some(st);
        }
        if let Some((c, n)) = rtcm::msm_satellites(p) {
            self.sats.insert(c, (n, now));
        }
    }

    pub(crate) fn snapshot(&mut self) -> Status {
        let now = Instant::now();
        while self
            .recent_bytes
            .front()
            .is_some_and(|(t, _)| now - *t > Duration::from_secs(5))
        {
            self.recent_bytes.pop_front();
        }
        self.sats
            .retain(|_, (_, t)| now - *t < Duration::from_secs(10));
        let mut s = self.status.clone();
        s.rate_bps = self.recent_bytes.iter().map(|(_, n)| *n).sum::<usize>() as f64 / 5.0;
        s.age_ms = self.last_frame.map(|t| (now - t).as_millis() as u64);
        s.messages = self
            .types
            .iter_mut()
            .map(|(t, (count, recent, last))| {
                while recent
                    .front()
                    .is_some_and(|x| now - *x > Duration::from_secs(10))
                {
                    recent.pop_front();
                }
                MsgStat {
                    msg_type: *t,
                    count: *count,
                    rate_hz: recent.len() as f32 / 10.0,
                    age_ms: (now - *last).as_millis() as u64,
                }
            })
            .collect();
        s.satellites = self
            .sats
            .iter()
            .map(|(c, (n, _))| SatCount {
                constellation: *c,
                count: *n,
            })
            .collect();
        s
    }

    fn set_state(&mut self, st: State) {
        self.status.state = st;
    }
}

pub(crate) type Shared = Arc<Mutex<Live>>;
/// Sends messages on every link; returns how many links took them.
pub(crate) type Inject = Arc<dyn Fn(&[MavMessage]) -> u32 + Send + Sync>;
/// The rover's position for GGA: lat, lon, altitude MSL (m), satellites.
pub(crate) type Position = Arc<dyn Fn() -> Option<(f64, f64, f32, u8)> + Send + Sync>;

/// A running source. Dropping it stops the thread and waits for it.
pub(crate) struct Runner {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Runner {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            // The last `Gcs` can be dropped on this very thread (it holds one
            // for a moment while sending): it ends on its own then.
            if t.thread().id() != thread::current().id() {
                let _ = t.join();
            }
        }
    }
}

struct Ctx {
    source: Source,
    agent: String,
    live: Shared,
    inject: Inject,
    position: Position,
    stop: Arc<AtomicBool>,
}

/// Connect like [`ntrip::connect`], but give up as soon as `stop` is set
/// (`None`), so Stop doesn't wait out the connect timeout on a caster that
/// doesn't answer. The name lookup and connect run on a helper thread that is
/// left to finish on its own; it only holds the socket it makes.
fn connect_or_stop(
    host: &str,
    port: u16,
    timeout: Duration,
    stop: &AtomicBool,
) -> Option<std::io::Result<std::net::TcpStream>> {
    let (tx, rx) = std::sync::mpsc::channel();
    let host = host.to_string();
    thread::Builder::new()
        .name("rtk-connect".into())
        .spawn(move || {
            let _ = tx.send(ntrip::connect(&host, port, timeout));
        })
        .ok()?;
    loop {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(r) => return Some(r),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if stop.load(Ordering::SeqCst) {
                    return None;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Some(Err(std::io::Error::other("connect thread ended")))
            }
        }
    }
}

/// The pause before the next attempt.
fn backoff(attempt: u32, code: ErrorCode) -> Duration {
    const STEPS: [u64; 6] = [1, 2, 5, 10, 20, 30];
    let s = STEPS[(attempt as usize).min(STEPS.len() - 1)];
    // Wrong credentials or mountpoint won't fix themselves: don't hammer the caster.
    let floor = match code {
        ErrorCode::Unauthorized | ErrorCode::Mountpoint => 30,
        _ => 0,
    };
    Duration::from_secs(s.max(floor))
}

struct End {
    code: ErrorCode,
    detail: String,
    /// Corrections flowed in this session (resets the backoff).
    worked: bool,
}

impl End {
    fn new(code: ErrorCode, detail: impl Into<String>, worked: bool) -> Self {
        Self {
            code,
            detail: detail.into(),
            worked,
        }
    }
}

impl Runner {
    pub(crate) fn start(
        source: Source,
        agent: String,
        live: Shared,
        inject: Inject,
        position: Position,
    ) -> Runner {
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut l = live.lock().unwrap();
            *l = Live::default();
            l.status.source = Some(source.label());
            l.status.state = State::Connecting { attempt: 0 };
        }
        let ctx = Ctx {
            source,
            agent,
            live,
            inject,
            position,
            stop: stop.clone(),
        };
        let thread = thread::Builder::new()
            .name("rtk".into())
            .spawn(move || run(ctx))
            .ok();
        Runner { stop, thread }
    }
}

fn run(ctx: Ctx) {
    let mut attempt = 0u32;
    let mut frag = Fragmenter::default();
    while !ctx.stop.load(Ordering::SeqCst) {
        {
            let mut live = ctx.live.lock().unwrap();
            live.set_state(State::Connecting { attempt });
            live.status.waiting_for_position = false;
        }
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match &ctx.source {
            Source::Ntrip { .. } => ntrip_session(&ctx, &mut frag),
            Source::Serial { .. } => serial_session(&ctx, &mut frag),
        }));
        if ctx.stop.load(Ordering::SeqCst) {
            break;
        }
        let end = r.unwrap_or_else(|_| {
            log::error!("RTK source stopped after a panic; starting it again");
            End::new(ErrorCode::Internal, "panic", false)
        });
        if end.worked {
            attempt = 0;
        }
        let wait = backoff(attempt, end.code);
        attempt = attempt.saturating_add(1);
        log::info!("RTK {}: {:?} {}", ctx.source.label(), end.code, end.detail);
        let until = Instant::now() + wait;
        while !ctx.stop.load(Ordering::SeqCst) && Instant::now() < until {
            ctx.live.lock().unwrap().set_state(State::Error {
                code: end.code,
                detail: end.detail.clone(),
                retry_s: (until - Instant::now()).as_secs_f32().ceil() as u32,
            });
            thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Send each frame to the vehicles and count it.
fn forward(ctx: &Ctx, frag: &mut Fragmenter, frames: &[rtcm::Frame]) {
    for f in frames {
        let links = frag.split(&f.0).map(|msgs| (ctx.inject)(&msgs));
        ctx.live.lock().unwrap().on_frame(f, links);
    }
}

fn utc_seconds_of_day() -> f64 {
    let t = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    (t.as_secs() % 86_400) as f64 + t.subsec_millis() as f64 / 1000.0
}

/// How often GGA goes to the caster.
const GGA_EVERY: Duration = Duration::from_secs(10);
/// No bytes for this long: reconnect.
const STALL: Duration = Duration::from_secs(30);
/// A caster that computes a virtual base for the rover (VRS) can take over a
/// minute from the first GGA to its first correction: don't hang up on it.
const FIRST_AFTER_GGA: Duration = Duration::from_secs(120);

/// How long without a byte before connecting again.
fn stall_after(worked: bool, gga_sent: bool) -> Duration {
    if gga_sent && !worked {
        FIRST_AFTER_GGA
    } else {
        STALL
    }
}

/// Why a stream that stalled stopped: a caster that wants the rover's
/// position often sends nothing until it gets one. `fed` is true once a
/// position went out, or corrections came without one (the caster doesn't
/// need it).
fn stall_code(send_position: bool, fed: bool) -> ErrorCode {
    if send_position && !fed {
        ErrorCode::NoPosition
    } else {
        ErrorCode::NoData
    }
}

fn ntrip_session(ctx: &Ctx, frag: &mut Fragmenter) -> End {
    let Source::Ntrip {
        host,
        port,
        mountpoint,
        username,
        password,
        version,
        send_position,
    } = &ctx.source
    else {
        unreachable!()
    };
    let host = host.trim();
    let mut s = match connect_or_stop(host, *port, Duration::from_secs(10), &ctx.stop) {
        Some(Ok(s)) => s,
        Some(Err(e)) => return End::new(ErrorCode::Connect, e.to_string(), false),
        None => return End::new(ErrorCode::Closed, "", false),
    };
    let _ = s.set_read_timeout(Some(Duration::from_millis(250)));
    let _ = s.set_nodelay(true);
    let req = ntrip::request(
        host, *port, mountpoint, username, password, *version, &ctx.agent,
    );
    if let Err(e) = s.write_all(req.as_bytes()) {
        return End::new(ErrorCode::Connect, e.to_string(), false);
    }
    // The reply header.
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let started = Instant::now();
    let (reply, at) = loop {
        if ctx.stop.load(Ordering::SeqCst) {
            return End::new(ErrorCode::Closed, "", false);
        }
        if let Some(r) = ntrip::parse_reply(&buf) {
            break r;
        }
        if started.elapsed() > Duration::from_secs(15) || buf.len() > 16 * 1024 {
            return End::new(ErrorCode::Caster, "no reply", false);
        }
        match s.read(&mut chunk) {
            Ok(0) => {
                return End::new(
                    ErrorCode::Closed,
                    String::from_utf8_lossy(&buf)
                        .lines()
                        .next()
                        .unwrap_or("")
                        .to_string(),
                    false,
                )
            }
            Ok(n) => buf.extend_from_slice(&chunk[..n]),
            Err(e) if timeout(&e) => {}
            Err(e) => return End::new(ErrorCode::Connect, e.to_string(), false),
        }
    };
    let chunked = match reply {
        Reply::Stream { chunked } => chunked,
        Reply::Sourcetable | Reply::NotFound => {
            return End::new(ErrorCode::Mountpoint, mountpoint.clone(), false)
        }
        Reply::Unauthorized => return End::new(ErrorCode::Unauthorized, "", false),
        Reply::Other(line) => return End::new(ErrorCode::Caster, line, false),
    };
    ctx.live.lock().unwrap().set_state(State::Waiting);
    let mut framer = Framer::default();
    let mut dechunk = chunked.then(Dechunker::default);
    let mut worked = false;
    let mut last_rx = Instant::now();
    let mut last_gga: Option<Instant> = None;
    // Returns true when a chunked stream has ended.
    let mut feed = |data: &[u8], framer: &mut Framer, worked: &mut bool| -> bool {
        let (frames, done) = match dechunk.as_mut() {
            Some(d) => {
                let mut out = Vec::new();
                d.push(data, &mut out);
                (framer.push(&out), d.done)
            }
            None => (framer.push(data), false),
        };
        if !frames.is_empty() {
            if !*worked {
                ctx.live.lock().unwrap().set_state(State::Streaming);
            }
            *worked = true;
            forward(ctx, frag, &frames);
        }
        ctx.live.lock().unwrap().status.crc_errors = framer.crc_errors;
        done
    };
    feed(&buf[at..], &mut framer, &mut worked);
    if worked {
        ctx.live.lock().unwrap().flowed_without_position = true;
    }
    loop {
        if ctx.stop.load(Ordering::SeqCst) {
            return End::new(ErrorCode::Closed, "", worked);
        }
        if *send_position && last_gga.is_none_or(|t| t.elapsed() >= GGA_EVERY) {
            let pos = (ctx.position)();
            if last_gga.is_none() {
                let mut live = ctx.live.lock().unwrap();
                live.status.waiting_for_position =
                    pos.is_none() && !worked && !live.flowed_without_position;
            }
            if let Some((lat, lon, alt, sats)) = pos {
                let g = ntrip::gga(lat, lon, alt, sats, utc_seconds_of_day());
                if let Err(e) = s.write_all(g.as_bytes()) {
                    return End::new(ErrorCode::Closed, e.to_string(), worked);
                }
                ctx.live.lock().unwrap().status.gga_sent += 1;
                if last_gga.is_none() && !worked {
                    // The caster starts on its corrections now.
                    last_rx = Instant::now();
                }
                last_gga = Some(Instant::now());
            }
        }
        if last_rx.elapsed() > stall_after(worked, last_gga.is_some()) {
            let flowed = ctx.live.lock().unwrap().flowed_without_position;
            return End::new(
                stall_code(*send_position, last_gga.is_some() || flowed),
                "",
                worked,
            );
        }
        match s.read(&mut chunk) {
            Ok(0) => return End::new(ErrorCode::Closed, "", worked),
            Ok(n) => {
                last_rx = Instant::now();
                let done = feed(&chunk[..n], &mut framer, &mut worked);
                if worked && last_gga.is_none() {
                    let mut live = ctx.live.lock().unwrap();
                    live.flowed_without_position = true;
                    live.status.waiting_for_position = false;
                }
                if done {
                    return End::new(ErrorCode::Closed, "", worked);
                }
            }
            Err(e) if timeout(&e) => {}
            Err(e) => return End::new(ErrorCode::Closed, e.to_string(), worked),
        }
    }
}

fn timeout(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::WouldBlock
            | std::io::ErrorKind::TimedOut
            | std::io::ErrorKind::Interrupted
    )
}

fn serial_session(ctx: &Ctx, frag: &mut Fragmenter) -> End {
    let Source::Serial { port, baud, base } = &ctx.source else {
        unreachable!()
    };
    let mut p = match serialport::new(port, *baud)
        .timeout(Duration::from_millis(200))
        .open()
    {
        Ok(p) => p,
        Err(e) => return End::new(ErrorCode::Connect, e.to_string(), false),
    };
    base_loop(ctx, frag, base, &mut *p)
}

/// Talk to a base receiver: configure it, poll survey-in, forward its RTCM.
fn base_loop<P: Read + Write + ?Sized>(
    ctx: &Ctx,
    frag: &mut Fragmenter,
    base: &BaseMode,
    p: &mut P,
) -> End {
    let config = ubx::configure(base);
    if let Some(cfg) = &config {
        if let Err(e) = p.write_all(cfg) {
            return End::new(ErrorCode::Serial, e.to_string(), false);
        }
        ctx.live.lock().unwrap().status.base_configured = None;
    }
    let survey = matches!(base, BaseMode::SurveyIn { .. });
    ctx.live.lock().unwrap().set_state(State::Waiting);
    let mut framer = Framer::default();
    let mut ubx_parser = ubx::Parser::default();
    let mut worked = false;
    let mut last_poll: Option<Instant> = None;
    let mut config_sent = Instant::now();
    let mut acked = config.is_none();
    let mut buf = [0u8; 4096];
    loop {
        if ctx.stop.load(Ordering::SeqCst) {
            return End::new(ErrorCode::Closed, "", worked);
        }
        // Resend the configuration until the receiver answers (it may still be booting).
        if let (false, Some(cfg)) = (acked, &config) {
            if config_sent.elapsed() > Duration::from_secs(3) {
                let _ = p.write_all(cfg);
                config_sent = Instant::now();
            }
        }
        if survey && last_poll.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
            if let Err(e) = p.write_all(&ubx::poll_svin()) {
                return End::new(ErrorCode::Serial, e.to_string(), worked);
            }
            last_poll = Some(Instant::now());
        }
        match p.read(&mut buf) {
            Ok(0) => {}
            Ok(n) => {
                let (frames, other) = framer.push_split(&buf[..n]);
                if !frames.is_empty() {
                    if !worked {
                        ctx.live.lock().unwrap().set_state(State::Streaming);
                    }
                    worked = true;
                    forward(ctx, frag, &frames);
                }
                let msgs = ubx_parser.push(&other);
                let mut l = ctx.live.lock().unwrap();
                l.status.crc_errors = framer.crc_errors;
                for m in msgs {
                    if let Some((ok, 0x06, 0x8A)) = m.ack() {
                        acked = true;
                        l.status.base_configured = Some(ok);
                    }
                    if (m.class, m.id) == (0x01, 0x3B) {
                        l.status.survey_in = ubx::parse_svin(&m.payload);
                    }
                }
            }
            Err(e) if timeout(&e) => {}
            Err(e) => return End::new(ErrorCode::Serial, e.to_string(), worked),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_ends_a_hanging_connect_at_once() {
        // A listener that never accepts: once its backlog is full, connects hang.
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let mut fill = Vec::new();
        let full = (0..1024).any(|_| {
            match std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(100)) {
                Ok(c) => {
                    fill.push(c);
                    false
                }
                Err(_) => true,
            }
        });
        if !full {
            return; // This OS never stops answering: nothing hangs to stop.
        }
        let stop = Arc::new(AtomicBool::new(false));
        let s2 = stop.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            s2.store(true, Ordering::SeqCst);
        });
        let t = Instant::now();
        let r = connect_or_stop("127.0.0.1", addr.port(), Duration::from_secs(10), &stop);
        assert!(r.is_none(), "should have stopped");
        assert!(t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    }

    #[test]
    fn backoff_grows_and_waits_longer_on_bad_credentials() {
        assert_eq!(backoff(0, ErrorCode::Connect), Duration::from_secs(1));
        assert_eq!(backoff(3, ErrorCode::Closed), Duration::from_secs(10));
        assert_eq!(backoff(99, ErrorCode::NoData), Duration::from_secs(30));
        assert_eq!(backoff(0, ErrorCode::Unauthorized), Duration::from_secs(30));
    }

    #[test]
    fn a_virtual_base_gets_time_to_start() {
        // The position went out, nothing came yet.
        assert!(stall_after(false, true) > Duration::from_secs(60));
        // Corrections that stop, or a caster that wasn't sent a position.
        assert_eq!(stall_after(true, true), STALL);
        assert_eq!(stall_after(false, false), STALL);
    }

    #[test]
    fn stall_without_a_position_to_send_says_so() {
        assert_eq!(stall_code(true, false), ErrorCode::NoPosition);
        assert_eq!(stall_code(true, true), ErrorCode::NoData);
        assert_eq!(stall_code(false, false), ErrorCode::NoData);
    }

    #[test]
    fn password_never_serialises() {
        let s = Source::Ntrip {
            host: "h".into(),
            port: 2101,
            mountpoint: "M".into(),
            username: "u".into(),
            password: "secret".into(),
            version: Version::V2,
            send_position: true,
        };
        let j = serde_json::to_string(&s).unwrap();
        assert!(!j.contains("secret"), "{j}");
        let back: Source = serde_json::from_str(
            r#"{"kind":"ntrip","host":"h","port":2101,"mountpoint":"M","password":"p"}"#,
        )
        .unwrap();
        assert!(
            matches!(back, Source::Ntrip { password, send_position: true, version: Version::V2, .. } if password == "p")
        );
    }

    #[test]
    fn stats_from_frames() {
        let mut l = Live::default();
        let f = rtcm::Frame(rtcm::frame(&rtcm::build_1005(7, 59.0, 10.0, 50.0)));
        let m = rtcm::Frame(rtcm::frame(&rtcm::build_msm_header(1077, 12)));
        l.on_frame(&f, Some(2));
        l.on_frame(&m, Some(2));
        l.on_frame(&m, None);
        let s = l.snapshot();
        assert_eq!(s.frames, 3);
        assert_eq!(s.too_long, 1);
        assert_eq!(s.links, 2);
        assert_eq!(s.bytes, (f.0.len() + m.0.len()) as u64);
        assert_eq!(
            s.messages
                .iter()
                .map(|m| (m.msg_type, m.count))
                .collect::<Vec<_>>(),
            vec![(1005, 1), (1077, 2)]
        );
        assert_eq!(s.station.unwrap().station_id, 7);
        assert_eq!(
            s.satellites,
            vec![SatCount {
                constellation: Constellation::Gps,
                count: 12
            }]
        );
        assert!(s.age_ms.unwrap() < 1000);
    }

    /// A u-blox base on a "serial port": acks the configuration, answers
    /// survey-in polls, and sends RTCM once surveyed in.
    struct FakeBase {
        rx: VecDeque<u8>,
        written: Vec<u8>,
        polls: u32,
        configured: bool,
        nak: bool,
    }

    impl Read for FakeBase {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.rx.is_empty() {
                thread::sleep(Duration::from_millis(5));
                return Err(std::io::ErrorKind::TimedOut.into());
            }
            let n = buf.len().min(self.rx.len()).min(7);
            for b in buf.iter_mut().take(n) {
                *b = self.rx.pop_front().unwrap();
            }
            Ok(n)
        }
    }

    impl Write for FakeBase {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.written.extend_from_slice(buf);
            for m in ubx::Parser::default().push(buf) {
                match (m.class, m.id) {
                    (0x06, 0x8A) => {
                        self.configured = true;
                        self.rx.extend(ubx::frame(
                            0x05,
                            if self.nak { 0 } else { 1 },
                            &[0x06, 0x8A],
                        ));
                    }
                    (0x01, 0x3B) => {
                        self.polls += 1;
                        let mut p = vec![0u8; 40];
                        p[8..12].copy_from_slice(&self.polls.to_le_bytes());
                        p[28..32].copy_from_slice(&(30_000 / self.polls).to_le_bytes());
                        let valid = self.polls >= 3;
                        p[36] = valid as u8;
                        p[37] = !valid as u8;
                        self.rx.extend(b"$GNGGA,noise*00\r\n");
                        self.rx.extend(ubx::frame(0x01, 0x3B, &p));
                        if valid {
                            self.rx
                                .extend(rtcm::frame(&rtcm::build_1005(0, 59.0, 10.0, 40.0)));
                            self.rx
                                .extend(rtcm::frame(&rtcm::build_msm_header(1074, 10)));
                        }
                    }
                    _ => {}
                }
            }
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn serial_base_is_configured_surveys_in_and_streams() {
        let live: Shared = Default::default();
        let sent = Arc::new(Mutex::new(Vec::<MavMessage>::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let base = BaseMode::SurveyIn {
            min_duration_s: 60,
            accuracy_m: 2.0,
        };
        let ctx = Ctx {
            source: Source::Serial {
                port: "fake".into(),
                baud: 115_200,
                base,
            },
            agent: String::new(),
            live: live.clone(),
            inject: {
                let sent = sent.clone();
                Arc::new(move |m: &[MavMessage]| {
                    sent.lock().unwrap().extend_from_slice(m);
                    1
                })
            },
            position: Arc::new(|| None),
            stop: stop.clone(),
        };
        let mut fake = FakeBase {
            rx: VecDeque::new(),
            written: Vec::new(),
            polls: 0,
            configured: false,
            nak: false,
        };
        let h = {
            let stop = stop.clone();
            let live = live.clone();
            thread::spawn(move || {
                let t = Instant::now();
                while t.elapsed() < Duration::from_secs(10) {
                    let s = live.lock().unwrap().snapshot();
                    if s.frames >= 4 {
                        break;
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                stop.store(true, Ordering::SeqCst);
            })
        };
        let mut frag = Fragmenter::default();
        let end = base_loop(&ctx, &mut frag, &base, &mut fake);
        h.join().unwrap();
        assert!(fake.configured);
        let s = live.lock().unwrap().snapshot();
        assert!(s.frames >= 4, "{s:?}");
        assert_eq!(s.base_configured, Some(true));
        let sv = s.survey_in.unwrap();
        assert!(sv.valid && !sv.active && sv.duration_s >= 3);
        assert_eq!(s.station.unwrap().station_id, 0);
        assert_eq!(s.state, State::Streaming);
        assert!(end.worked);
        assert!(sent
            .lock()
            .unwrap()
            .iter()
            .all(|m| matches!(m, MavMessage::GPS_RTCM_DATA(_))));
    }

    #[test]
    fn refused_configuration_is_reported() {
        let live: Shared = Default::default();
        let stop = Arc::new(AtomicBool::new(false));
        let base = BaseMode::Fixed {
            lat: 59.0,
            lon: 10.0,
            height_m: 50.0,
            accuracy_m: 0.05,
        };
        let ctx = Ctx {
            source: Source::Serial {
                port: "fake".into(),
                baud: 115_200,
                base,
            },
            agent: String::new(),
            live: live.clone(),
            inject: Arc::new(|_: &[MavMessage]| 1),
            position: Arc::new(|| None),
            stop: stop.clone(),
        };
        let mut fake = FakeBase {
            rx: VecDeque::new(),
            written: Vec::new(),
            polls: 0,
            configured: false,
            nak: true,
        };
        let h = {
            let (stop, live) = (stop.clone(), live.clone());
            thread::spawn(move || {
                let t = Instant::now();
                while t.elapsed() < Duration::from_secs(5)
                    && live.lock().unwrap().status.base_configured.is_none()
                {
                    thread::sleep(Duration::from_millis(10));
                }
                stop.store(true, Ordering::SeqCst);
            })
        };
        base_loop(&ctx, &mut Fragmenter::default(), &base, &mut fake);
        h.join().unwrap();
        assert_eq!(live.lock().unwrap().status.base_configured, Some(false));
        // A fixed position doesn't poll survey-in.
        assert_eq!(fake.polls, 0);
    }
}
