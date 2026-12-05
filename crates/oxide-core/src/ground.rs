//! Where the ground station is: an NMEA GPS on a serial (or USB) port, NMEA
//! over TCP or UDP (a phone app, a GPS server), or the computer's own location
//! pushed in by the app. Follow-me flies to it; the map shows it.
//!
//! One source runs at a time, on its own thread, and reconnects by itself
//! with a growing pause. A panic inside a session ends that session only.

use std::io::Read;
use std::net::{TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::nmea::{FixQuality, LineReader, Sentence};

/// Where the ground station's position comes from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    /// An NMEA GPS on a serial or USB port.
    Serial { port: String, baud: u32 },
    /// NMEA from a TCP server (a GPS server, a phone app).
    Tcp { host: String, port: u16 },
    /// NMEA datagrams arriving on a local UDP port.
    Udp { port: u16 },
    /// The computer's own location, pushed in by the app.
    Device,
}

impl Source {
    pub fn label(&self) -> String {
        match self {
            Source::Serial { port, baud } => format!("{port} @ {baud}"),
            Source::Tcp { host, port } => format!("tcp://{host}:{port}"),
            Source::Udp { port } => format!("udp://:{port}"),
            Source::Device => "device".into(),
        }
    }
}

/// The ground station's latest position.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fix {
    pub lat: f64,
    pub lon: f64,
    /// Metres above mean sea level, when the source gives it.
    pub alt_msl: Option<f32>,
    pub quality: FixQuality,
    pub sats: Option<u8>,
    pub hdop: Option<f32>,
    /// Horizontal accuracy in metres (the device source), when known.
    pub accuracy: Option<f32>,
    /// Over ground, m/s. From the receiver, or worked out from the last positions.
    pub speed: f32,
    /// Degrees true; `None` while standing still (it means nothing then).
    pub course: Option<f32>,
    /// Since this position arrived.
    pub age_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    /// The port could not be opened, or the server reached.
    Connect,
    /// The port or connection failed while reading.
    Read,
    /// Nothing arrived for too long.
    NoData,
    /// The source stopped after an internal error.
    Internal,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum State {
    #[default]
    Off,
    Connecting {
        attempt: u32,
    },
    /// Open, but no position yet (no fix, or nothing that parses).
    Waiting,
    /// Positions are arriving.
    Ok,
    #[serde(rename_all = "camelCase")]
    Error {
        code: ErrorCode,
        detail: String,
        retry_s: u32,
    },
}

/// What the UI shows about the ground position.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub state: State,
    /// The running source, `None` when off.
    pub source: Option<Source>,
    pub fix: Option<Fix>,
    /// Sentences understood, and lines dropped for a bad checksum.
    pub sentences: u64,
    pub bad_checksum: u64,
}

/// A position as it is kept: the fix and when it came.
#[derive(Debug, Clone)]
pub(crate) struct Stamped {
    pub(crate) fix: Fix,
    pub(crate) at: Instant,
}

/// Live state behind [`Status`].
#[derive(Default)]
pub(crate) struct Live {
    status: Status,
    /// The last position (and when), kept while a fix lasts.
    last: Option<Stamped>,
    /// Fields from sentences that come between positions (RMC/VTG speed).
    pending: Sentence,
    /// Where speed and course were last worked out from, when the source has none.
    track: Option<(f64, f64, Instant)>,
}

/// Below this speed the course is noise.
pub const MOVING: f32 = 0.7;

impl Live {
    fn set_state(&mut self, st: State) {
        self.status.state = st;
    }

    /// One parsed sentence. A sentence with a position makes a new fix.
    pub(crate) fn on_sentence(&mut self, s: Sentence, now: Instant) {
        self.status.sentences += 1;
        if s.quality == Some(FixQuality::None) && s.lat.is_none() {
            // The receiver says it has no fix: the old position is no good.
            self.last = None;
            self.pending = Sentence::default();
            if self.status.state == State::Ok {
                self.status.state = State::Waiting;
            }
            return;
        }
        if s.speed.is_some() {
            self.pending.speed = s.speed;
        }
        if s.course.is_some() {
            self.pending.course = s.course;
        }
        let (Some(lat), Some(lon)) = (s.lat, s.lon) else {
            return;
        };
        // GGA carries altitude and quality, RMC doesn't: keep them from the last GGA.
        let prev = self
            .last
            .as_ref()
            .filter(|p| now - p.at < Duration::from_secs(3));
        let quality = s
            .quality
            .or(prev.map(|p| p.fix.quality))
            .unwrap_or(FixQuality::Fix2d);
        let fix = Fix {
            lat,
            lon,
            alt_msl: s.alt_msl.or(prev.and_then(|p| p.fix.alt_msl)),
            quality,
            sats: s.sats.or(prev.and_then(|p| p.fix.sats)),
            hdop: s.hdop.or(prev.and_then(|p| p.fix.hdop)),
            accuracy: None,
            speed: 0.0,
            course: None,
            age_ms: 0,
        };
        self.set_fix(fix, now, self.pending.speed, self.pending.course);
    }

    /// A position from the computer's location service.
    pub(crate) fn on_device(&mut self, p: DevicePosition, now: Instant) {
        self.status.sentences += 1;
        let fix = Fix {
            lat: p.lat,
            lon: p.lon,
            alt_msl: p.alt_msl,
            quality: FixQuality::Fix2d,
            sats: None,
            hdop: None,
            accuracy: p.accuracy,
            speed: 0.0,
            course: None,
            age_ms: 0,
        };
        self.set_fix(fix, now, p.speed, p.course);
    }

    fn set_fix(&mut self, mut fix: Fix, now: Instant, speed: Option<f32>, course: Option<f32>) {
        match (speed, course) {
            (Some(v), c) => {
                fix.speed = v;
                fix.course = c.filter(|_| v >= MOVING);
            }
            _ => {
                // Work them out over at least a second of travel.
                match self.track {
                    Some((lat, lon, t)) if now - t >= Duration::from_secs(1) => {
                        let dt = (now - t).as_secs_f32();
                        let d = crate::geo::distance(lat, lon, fix.lat, fix.lon) as f32;
                        fix.speed = d / dt;
                        fix.course = (fix.speed >= MOVING)
                            .then(|| crate::geo::bearing(lat, lon, fix.lat, fix.lon) as f32);
                        self.track = Some((fix.lat, fix.lon, now));
                    }
                    Some(_) => {
                        if let Some(p) = &self.last {
                            fix.speed = p.fix.speed;
                            fix.course = p.fix.course;
                        }
                    }
                    None => self.track = Some((fix.lat, fix.lon, now)),
                }
            }
        }
        self.pending = Sentence::default();
        self.last = Some(Stamped { fix, at: now });
        self.status.state = State::Ok;
    }

    pub(crate) fn last(&self) -> Option<Stamped> {
        self.last.clone()
    }

    pub(crate) fn snapshot(&self) -> Status {
        let mut s = self.status.clone();
        s.fix = self.last.as_ref().map(|p| Fix {
            age_ms: p.at.elapsed().as_millis() as u64,
            ..p.fix.clone()
        });
        s
    }
}

/// A position from the computer's location service (the app pushes it in).
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePosition {
    pub lat: f64,
    pub lon: f64,
    #[serde(default)]
    pub alt_msl: Option<f32>,
    #[serde(default)]
    pub accuracy: Option<f32>,
    #[serde(default)]
    pub speed: Option<f32>,
    #[serde(default)]
    pub course: Option<f32>,
}

pub(crate) type Shared = Arc<Mutex<Live>>;

/// A running source; dropping it stops the thread.
pub(crate) struct Runner {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Runner {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            if t.thread().id() != thread::current().id() {
                let _ = t.join();
            }
        }
    }
}

/// No bytes for this long: reopen.
const STALL: Duration = Duration::from_secs(10);

impl Runner {
    pub(crate) fn start(source: Source, live: Shared) -> Runner {
        let stop = Arc::new(AtomicBool::new(false));
        {
            let mut l = live.lock().unwrap();
            *l = Live::default();
            l.status.source = Some(source.clone());
            l.status.state = match source {
                Source::Device => State::Waiting,
                _ => State::Connecting { attempt: 0 },
            };
        }
        let thread = match source {
            // The app pushes positions in; nothing to read.
            Source::Device => None,
            _ => {
                let s = stop.clone();
                thread::Builder::new()
                    .name("ground-gps".into())
                    .spawn(move || run(source, live, s))
                    .ok()
            }
        };
        Runner { stop, thread }
    }
}

fn run(source: Source, live: Shared, stop: Arc<AtomicBool>) {
    const STEPS: [u64; 5] = [1, 2, 5, 10, 20];
    let mut attempt = 0u32;
    while !stop.load(Ordering::SeqCst) {
        live.lock()
            .unwrap()
            .set_state(State::Connecting { attempt });
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            session(&source, &live, &stop)
        }));
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let (code, detail, worked) = r.unwrap_or_else(|_| {
            log::error!("ground GPS source stopped after a panic; starting it again");
            (ErrorCode::Internal, "panic".into(), false)
        });
        if worked {
            attempt = 0;
        }
        let wait = Duration::from_secs(STEPS[(attempt as usize).min(STEPS.len() - 1)]);
        attempt = attempt.saturating_add(1);
        log::info!("ground GPS {}: {code:?} {detail}", source.label());
        let until = Instant::now() + wait;
        while !stop.load(Ordering::SeqCst) && Instant::now() < until {
            {
                let mut l = live.lock().unwrap();
                l.last = None;
                l.set_state(State::Error {
                    code,
                    detail: detail.clone(),
                    retry_s: (until - Instant::now()).as_secs_f32().ceil() as u32,
                });
            }
            thread::sleep(Duration::from_millis(100));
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

/// One session: open the source and read it until it fails or stops.
/// Returns why it ended and whether positions arrived.
fn session(source: &Source, live: &Shared, stop: &AtomicBool) -> (ErrorCode, String, bool) {
    enum Reader {
        Stream(Box<dyn Read + Send>),
        Udp(UdpSocket),
    }
    let mut r = match source {
        Source::Serial { port, baud } => {
            match serialport::new(port, *baud)
                .timeout(Duration::from_millis(200))
                .open()
            {
                Ok(p) => Reader::Stream(Box::new(p)),
                Err(e) => return (ErrorCode::Connect, e.to_string(), false),
            }
        }
        Source::Tcp { host, port } => {
            let addr = match (host.trim(), *port).to_socket_addrs().map(|mut a| a.next()) {
                Ok(Some(a)) => a,
                Ok(None) => return (ErrorCode::Connect, host.clone(), false),
                Err(e) => return (ErrorCode::Connect, e.to_string(), false),
            };
            match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
                Ok(s) => {
                    let _ = s.set_read_timeout(Some(Duration::from_millis(200)));
                    Reader::Stream(Box::new(s))
                }
                Err(e) => return (ErrorCode::Connect, e.to_string(), false),
            }
        }
        Source::Udp { port } => match UdpSocket::bind(("0.0.0.0", *port)) {
            Ok(s) => {
                let _ = s.set_read_timeout(Some(Duration::from_millis(200)));
                Reader::Udp(s)
            }
            Err(e) => return (ErrorCode::Connect, e.to_string(), false),
        },
        Source::Device => return (ErrorCode::Internal, "no reader".into(), false),
    };
    live.lock().unwrap().set_state(State::Waiting);
    let mut lines = LineReader::default();
    let mut buf = [0u8; 2048];
    let mut last_rx = Instant::now();
    let mut worked = false;
    loop {
        if stop.load(Ordering::SeqCst) {
            return (ErrorCode::Read, String::new(), worked);
        }
        let n = match &mut r {
            Reader::Stream(s) => match s.read(&mut buf) {
                Ok(0) => return (ErrorCode::Read, "closed".into(), worked),
                Ok(n) => n,
                Err(e) if timeout(&e) => 0,
                Err(e) => return (ErrorCode::Read, e.to_string(), worked),
            },
            Reader::Udp(s) => match s.recv(&mut buf) {
                // One sentence per datagram, often without a line end.
                Ok(n) => {
                    if n > 0 && !matches!(buf[n - 1], b'\n' | b'\r') && n < buf.len() {
                        buf[n] = b'\n';
                        n + 1
                    } else {
                        n
                    }
                }
                Err(e) if timeout(&e) => 0,
                Err(e) => return (ErrorCode::Read, e.to_string(), worked),
            },
        };
        if n == 0 {
            if last_rx.elapsed() > STALL {
                return (ErrorCode::NoData, String::new(), worked);
            }
            continue;
        }
        last_rx = Instant::now();
        let sentences = lines.push(&buf[..n]);
        let now = Instant::now();
        let mut l = live.lock().unwrap();
        l.status.bad_checksum = lines.bad_checksum;
        for s in sentences {
            l.on_sentence(s, now);
        }
        worked |= l.last.is_some();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nmea::{parse, with_checksum};

    fn gga(lat: &str, lon: &str, q: u8) -> Sentence {
        parse(&with_checksum(&format!(
            "GPGGA,120000,{lat},N,{lon},E,{q},09,0.9,100.0,M,0,M,,"
        )))
        .unwrap()
        .unwrap()
    }

    #[test]
    fn gga_then_rmc_keeps_altitude_and_takes_speed() {
        let mut l = Live::default();
        let t = Instant::now();
        l.on_sentence(gga("4807.000", "01131.000", 1), t);
        let f = l.last().unwrap().fix;
        assert_eq!(f.alt_msl, Some(100.0));
        assert_eq!(f.quality, FixQuality::Fix3d);
        assert_eq!(f.course, None);
        let rmc = parse(&with_checksum(
            "GPRMC,120001,A,4807.010,N,01131.000,E,010.0,045.0,230394,,",
        ))
        .unwrap()
        .unwrap();
        l.on_sentence(rmc, t + Duration::from_millis(200));
        let f = l.last().unwrap().fix;
        assert_eq!(f.alt_msl, Some(100.0));
        assert_eq!(f.sats, Some(9));
        assert!((f.speed - 5.144).abs() < 0.01);
        assert_eq!(f.course, Some(45.0));
        assert_eq!(l.snapshot().state, State::Ok);
    }

    #[test]
    fn losing_the_fix_drops_the_position() {
        let mut l = Live::default();
        let t = Instant::now();
        l.on_sentence(gga("4807.000", "01131.000", 1), t);
        assert!(l.last().is_some());
        l.on_sentence(gga("", "", 0), t);
        assert!(l.last().is_none());
        assert_eq!(l.snapshot().state, State::Waiting);
    }

    #[test]
    fn speed_and_course_from_movement_when_missing() {
        let mut l = Live::default();
        let t = Instant::now();
        // About 11 m north every 2 s: 5.5 m/s, course 0.
        l.on_sentence(gga("4807.000", "01131.000", 1), t);
        l.on_sentence(gga("4807.006", "01131.000", 1), t + Duration::from_secs(2));
        let f = l.last().unwrap().fix;
        assert!((f.speed - 5.56).abs() < 0.1, "{}", f.speed);
        assert!(f.course.unwrap() < 1.0 || f.course.unwrap() > 359.0);
        // Standing still: no course.
        l.on_sentence(gga("4807.006", "01131.000", 1), t + Duration::from_secs(4));
        assert_eq!(l.last().unwrap().fix.course, None);
    }

    #[test]
    fn udp_source_reads_datagrams() {
        let live: Shared = Default::default();
        let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = {
            // Find a free port for the source to bind.
            let probe = UdpSocket::bind("127.0.0.1:0").unwrap();
            probe.local_addr().unwrap().port()
        };
        let r = Runner::start(Source::Udp { port }, live.clone());
        let msg = with_checksum("GPGGA,120000,4807.000,N,01131.000,E,1,09,0.9,100.0,M,0,M,,");
        let t = Instant::now();
        while live.lock().unwrap().last().is_none() {
            assert!(t.elapsed() < Duration::from_secs(5), "no position");
            sock.send_to(msg.trim_end().as_bytes(), ("127.0.0.1", port))
                .unwrap();
            thread::sleep(Duration::from_millis(50));
        }
        let s = live.lock().unwrap().snapshot();
        assert_eq!(s.state, State::Ok);
        assert!((s.fix.unwrap().lat - 48.116_666).abs() < 1e-5);
        drop(r);
    }

    #[test]
    fn device_source_takes_pushed_positions() {
        let live: Shared = Default::default();
        let _r = Runner::start(Source::Device, live.clone());
        assert_eq!(live.lock().unwrap().snapshot().state, State::Waiting);
        live.lock().unwrap().on_device(
            DevicePosition {
                lat: 59.9,
                lon: 10.7,
                alt_msl: None,
                accuracy: Some(12.0),
                speed: Some(1.5),
                course: Some(90.0),
            },
            Instant::now(),
        );
        let f = live.lock().unwrap().snapshot().fix.unwrap();
        assert_eq!(f.accuracy, Some(12.0));
        assert_eq!(f.course, Some(90.0));
    }
}
