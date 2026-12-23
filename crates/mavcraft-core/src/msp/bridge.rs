//! The MSP side of an iNav or Betaflight link: polls the board and speaks
//! MAVLink to the rest of MavCraft over a loopback UDP socket.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::{Connectable, MavConnection, MavHeader};

use super::codec::{encode_v2, Decoder};
use super::decode::{self as d, cmd, Platform, Variant};
use super::mission as ms;
use super::modes;
use super::Transport;
use crate::link::{Connection, LinkConfig};
use crate::mission::MissionItem;
use crate::Error;

/// How long one request may take before it counts as lost.
const REPLY_TIMEOUT: Duration = Duration::from_millis(300);
/// Lost replies in a row after which the board is treated as gone and the
/// port reopened.
const LOST_LIMIT: u32 = 8;
/// One polling round.
const CYCLE: Duration = Duration::from_millis(100);

/// What a [`Guard`] dropping stops: the bridge thread.
pub struct Guard {
    stop: Arc<AtomicBool>,
    /// Setup pages' requests for this link's board.
    pub(crate) mailbox: super::port::Mailbox,
    motors: Arc<MotorFlags>,
}

/// Shared with the bridge: whether a motor test is running, and a request
/// to stop it now.
#[derive(Default)]
struct MotorFlags {
    testing: AtomicBool,
    stop_now: AtomicBool,
}

/// The longest closing a link waits for the bridge to stop a motor test.
const MOTOR_STOP_WAIT: Duration = Duration::from_millis(1500);

impl Guard {
    /// Stop a motor test on this link's board now, waiting (bounded) until
    /// the board took the stop values. For closing the app.
    pub(crate) fn stop_motors(&self) {
        if self.motors.testing.load(Ordering::SeqCst) {
            self.motors.stop_now.store(true, Ordering::SeqCst);
            self.wait_motors();
        }
    }

    fn wait_motors(&self) {
        let t0 = Instant::now();
        while self.motors.testing.load(Ordering::SeqCst) && t0.elapsed() < MOTOR_STOP_WAIT {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // The bridge stops a running motor test as it closes: give it the
        // time, so the stop is sent before the link (or the app) goes.
        self.wait_motors();
    }
}

trait Port: Read + Write + Send {}
impl<T: Read + Write + Send> Port for T {}

fn open_port(t: &Transport) -> std::io::Result<Box<dyn Port>> {
    match t {
        Transport::Serial { port, baud } => {
            let p = serialport::new(port, *baud)
                .timeout(Duration::from_millis(20))
                .open()
                .map_err(std::io::Error::other)?;
            Ok(Box::new(p))
        }
        Transport::Tcp { host, port } => {
            let addr = (host.as_str(), *port)
                .to_socket_addrs()?
                .next()
                .ok_or_else(|| std::io::Error::other("no address"))?;
            let s = TcpStream::connect_timeout(&addr, Duration::from_secs(2))?;
            s.set_read_timeout(Some(Duration::from_millis(20)))?;
            s.set_nodelay(true)?;
            Ok(Box::new(s))
        }
    }
}

#[derive(Debug)]
enum ReqError {
    Timeout,
    Io(std::io::Error),
}

/// One MSP port: send a request, wait for its reply.
struct Msp {
    port: Box<dyn Port>,
    dec: Decoder,
    buf: [u8; 512],
}

impl Msp {
    fn new(port: Box<dyn Port>) -> Self {
        Msp {
            port,
            dec: Decoder::new(),
            buf: [0; 512],
        }
    }

    /// `Ok(Some(payload))`, or `Ok(None)` when the board answered with an
    /// error frame (it doesn't have the command).
    fn request(&mut self, c: u16, payload: &[u8]) -> Result<Option<Vec<u8>>, ReqError> {
        self.port
            .write_all(&encode_v2(c, payload))
            .map_err(ReqError::Io)?;
        let deadline = Instant::now() + REPLY_TIMEOUT;
        while Instant::now() < deadline {
            match self.port.read(&mut self.buf) {
                Ok(0) => {
                    return Err(ReqError::Io(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "closed",
                    )))
                }
                Ok(n) => {
                    for f in self.dec.push(&self.buf[..n]) {
                        if f.cmd == c && !f.request {
                            return Ok((!f.error).then_some(f.payload));
                        }
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::TimedOut
                            | std::io::ErrorKind::WouldBlock
                            | std::io::ErrorKind::Interrupted
                    ) => {}
                Err(e) => return Err(ReqError::Io(e)),
            }
        }
        Err(ReqError::Timeout)
    }

    /// A request retried a few times (used while identifying the board).
    fn ask(&mut self, c: u16, payload: &[u8]) -> Result<Option<Vec<u8>>, ReqError> {
        let mut last = ReqError::Timeout;
        for _ in 0..3 {
            match self.request(c, payload) {
                Err(ReqError::Timeout) => last = ReqError::Timeout,
                other => return other,
            }
        }
        Err(last)
    }
}

/// What the board told us about itself when the link opened.
#[derive(Debug, Clone)]
pub struct Info {
    pub variant: Variant,
    pub version: String,
    pub api: (u8, u8),
    pub board: d::BoardInfo,
    pub git: String,
    pub name: String,
    pub uid: Option<[u32; 3]>,
    pub platform: Platform,
    /// Motors in the iNav motor mixer (multirotors).
    pub motors: Option<u8>,
    /// MSP_BOXIDS: the permanent id of each box, in status-bit order.
    pub box_ids: Vec<u8>,
}

impl Info {
    /// A system id that stays the same for one board: from its MCU id.
    pub fn sysid(&self) -> u8 {
        match self.uid {
            Some(u) => {
                let h = u
                    .iter()
                    .flat_map(|w| w.to_le_bytes())
                    .fold(0u32, |h, b| h.wrapping_mul(31).wrapping_add(b as u32));
                (h % 250) as u8 + 1
            }
            None => 1,
        }
    }

    pub fn mav_type(&self) -> MavType {
        match self.platform {
            Platform::Airplane => MavType::MAV_TYPE_FIXED_WING,
            Platform::Helicopter => MavType::MAV_TYPE_HELICOPTER,
            Platform::Tricopter => MavType::MAV_TYPE_TRICOPTER,
            Platform::Hexarotor => MavType::MAV_TYPE_HEXAROTOR,
            Platform::Octorotor => MavType::MAV_TYPE_OCTOROTOR,
            Platform::Rover => MavType::MAV_TYPE_GROUND_ROVER,
            Platform::Boat => MavType::MAV_TYPE_SURFACE_BOAT,
            Platform::Multirotor => match self.motors {
                Some(4) => MavType::MAV_TYPE_QUADROTOR,
                Some(6) => MavType::MAV_TYPE_HEXAROTOR,
                Some(8) => MavType::MAV_TYPE_OCTOROTOR,
                Some(10) => MavType::MAV_TYPE_DECAROTOR,
                Some(12) => MavType::MAV_TYPE_DODECAROTOR,
                // Betaflight's quad mixers say four motors by name.
                None if self.variant == Variant::Betaflight => MavType::MAV_TYPE_QUADROTOR,
                _ => MavType::MAV_TYPE_GENERIC_MULTIROTOR,
            },
            Platform::Other => MavType::MAV_TYPE_GENERIC,
        }
    }

    /// `flight_sw_version` packed like ArduPilot's (major, minor, patch,
    /// release type 255 = official). Betaflight's calendar versions keep the
    /// year since 2000 in the major byte.
    fn sw_version(&self) -> u32 {
        let mut p = self
            .version
            .split(['.', '-'])
            .map(|s| s.parse::<u32>().unwrap_or(0));
        let (mut a, b, c) = (
            p.next().unwrap_or(0),
            p.next().unwrap_or(0),
            p.next().unwrap_or(0),
        );
        if a >= 2000 {
            a -= 2000;
        }
        ((a & 0xFF) << 24) | ((b & 0xFF) << 16) | ((c & 0xFF) << 8) | 0xFF
    }
}

/// Identify the board: MSP_API_VERSION, MSP_FC_VARIANT and the rest.
fn identify(m: &mut Msp) -> Result<Info, String> {
    let api = m
        .ask(cmd::API_VERSION, &[])
        .map_err(|e| match e {
            ReqError::Timeout => {
                "no answer to MSP (is it an iNav or Betaflight board, on its MSP port?)".to_string()
            }
            ReqError::Io(e) => e.to_string(),
        })?
        .and_then(|p| d::api_version(&p))
        .ok_or("the board refused MSP_API_VERSION")?;
    let id = m
        .ask(cmd::FC_VARIANT, &[])
        .ok()
        .flatten()
        .unwrap_or_default();
    let variant = Variant::from_identifier(&id).ok_or_else(|| {
        format!(
            "the board runs {}, not iNav or Betaflight",
            String::from_utf8_lossy(&id).trim_matches(char::from(0))
        )
    })?;
    let get = |m: &mut Msp, c| m.ask(c, &[]).ok().flatten();
    let version = get(m, cmd::FC_VERSION)
        .and_then(|p| d::fc_version(&p))
        .unwrap_or_default();
    let board = get(m, cmd::BOARD_INFO)
        .and_then(|p| d::board_info(&p))
        .unwrap_or_default();
    let git = get(m, cmd::BUILD_INFO)
        .and_then(|p| d::build_git(&p))
        .unwrap_or_default();
    let name = get(m, cmd::NAME)
        .map(|p| String::from_utf8_lossy(&p).trim().to_string())
        .unwrap_or_default();
    let uid = get(m, cmd::UID).and_then(|p| d::uid(&p));
    let (platform, motors) = match variant {
        Variant::Inav => {
            let mixer = get(m, cmd::INAV_MIXER);
            let platform = mixer
                .as_deref()
                .and_then(d::inav_platform)
                .unwrap_or(Platform::Other);
            let max = mixer.as_deref().and_then(d::inav_max_motors).unwrap_or(0);
            let motors = get(m, cmd::COMMON_MOTOR_MIXER).map(|p| d::inav_motor_count(&p, max));
            (platform, motors)
        }
        Variant::Betaflight => (
            get(m, cmd::MIXER_CONFIG)
                .and_then(|p| d::bf_platform(&p))
                .unwrap_or(Platform::Other),
            None,
        ),
    };
    let mut box_ids = match variant {
        Variant::Inav => get(m, cmd::BOXIDS).unwrap_or_default(),
        Variant::Betaflight => m.ask(cmd::BOXIDS, &[0]).ok().flatten().unwrap_or_default(),
    };
    // Betaflight pages its box list 32 at a time (msp_box.c serializeBoxReply).
    if variant == Variant::Betaflight {
        let mut page = 1u8;
        while box_ids.len() == 32 * page as usize && page < 4 {
            match m.ask(cmd::BOXIDS, &[page]).ok().flatten() {
                Some(more) if !more.is_empty() => box_ids.extend(more),
                _ => break,
            }
            page += 1;
        }
    }
    Ok(Info {
        variant,
        version,
        api,
        board,
        git,
        name,
        uid,
        platform,
        motors,
        box_ids,
    })
}

/// Open the MSP board, check it is iNav or Betaflight, and start the bridge.
/// MAVLink for the vehicle arrives on the returned connection.
pub(crate) fn open(t: &Transport) -> Result<(Connection, Guard), Error> {
    let url = format!("msp:{}", t.describe());
    let port = open_port(t).map_err(|e| Error::Open(url.clone(), e.to_string()))?;
    let mut msp = Msp::new(port);
    let info = identify(&mut msp).map_err(|e| Error::Open(url.clone(), e))?;
    log::info!(
        "msp: {} {} (API {}.{}) on {}, target {}",
        info.variant.name(),
        info.version,
        info.api.0,
        info.api.1,
        t.describe(),
        info.board.target
    );
    let mut last = None;
    for _ in 0..5 {
        let port = free_udp_port().map_err(|e| Error::Open(url.clone(), e.to_string()))?;
        let cfg = LinkConfig::Udp {
            bind: "127.0.0.1".into(),
            port,
        };
        match cfg.open() {
            Ok(conn) => {
                let mut out =
                    mavlink::UdpConfig::new(format!("127.0.0.1:{port}"), mavlink::UdpMode::Udpout)
                        .read_timeout(Duration::from_millis(1))
                        .connect::<MavMessage>()
                        .map_err(|e| Error::Open(url.clone(), e.to_string()))?;
                // The board's side of the link: its messages come from another
                // system, so the link id doesn't matter.
                out.setup_signing(crate::signing::config().map(|(c, _)| c));
                let stop = Arc::new(AtomicBool::new(false));
                let s = stop.clone();
                let t = t.clone();
                let (inbox, mailbox) = super::port::Inbox::new();
                let motors = Arc::new(MotorFlags::default());
                let m = motors.clone();
                std::thread::Builder::new()
                    .name("msp-bridge".into())
                    .spawn(move || Bridge::new(t, msp, info, out, s, inbox, m).run())
                    .map_err(|e| Error::Open(url.clone(), e.to_string()))?;
                return Ok((
                    conn,
                    Guard {
                        stop,
                        mailbox,
                        motors,
                    },
                ));
            }
            Err(e) => last = Some(e),
        }
    }
    Err(last.unwrap_or_else(|| Error::Io("no free port".into())))
}

fn free_udp_port() -> std::io::Result<u16> {
    let s = std::net::UdpSocket::bind(("127.0.0.1", 0))?;
    Ok(s.local_addr()?.port())
}

/// The latest of everything polled, to build MAVLink from.
#[derive(Debug, Default)]
struct Latest {
    status: Option<d::Status>,
    att: Option<d::Attitude>,
    alt: Option<d::Altitude>,
    gps: Option<d::Gps>,
    comp: Option<d::CompGps>,
    power: Option<d::Power>,
    rssi: Option<u16>,
    rc: Vec<u16>,
    airspeed: Option<f32>,
    throttle: Option<u8>,
    nav: Option<d::NavStatus>,
    /// iNav home (MSP_WP 0) or Betaflight home from distance and bearing.
    home: Option<(i32, i32, i32)>,
}

struct Bridge {
    transport: Transport,
    msp: Option<Msp>,
    info: Info,
    out: mavlink::Connection<MavMessage>,
    stop: Arc<AtomicBool>,
    started: Instant,
    seq: u8,
    latest: Latest,
    unsupported: HashSet<u16>,
    lost: u32,
    /// When a status reply (armed, modes, arming flags) last decoded. The
    /// heartbeat carries that state, so it goes out only while it is fresh.
    status_at: Option<Instant>,
    /// The "INAV 9.1.0 … over MSP" line is still owed: it goes out with the
    /// first heartbeat after (re)identifying the board.
    intro_due: bool,
    round: u64,
    blockers: Option<Vec<&'static str>>,
    /// iNav: the mission as plan items, from the last download or upload
    /// here; served to MISSION_REQUEST_INT.
    mission: Vec<MissionItem>,
    /// iNav: the plan item for each waypoint number (index 0 = home), for
    /// MISSION_CURRENT. None until the mission was read or written.
    wp_seq: Option<Vec<u16>>,
    /// The mission item last sent as the current one.
    item: u16,
    /// The mission was read once after (re)connecting.
    mission_read: bool,
    /// Id for long STATUSTEXT sent in chunks.
    text_id: u16,
    /// When the mission was last read for MISSION_REQUEST_LIST: a repeat of
    /// the request soon after (the sender retrying while a slow link read
    /// it) is answered from that read.
    listed_at: Option<Instant>,
    /// iNav nav_max_auto_speed (cm/s), read once per connection.
    max_speed: Option<Option<i16>>,
    next_hb: Instant,
    /// Telemetry last polled from inside a long mission transfer.
    kept_alive: Instant,
    /// Setup pages' requests for this board.
    inbox: super::port::Inbox,
    /// A motor test in progress (see [`super::motors`]).
    motor_test: Option<MotorTest>,
    motors: Arc<MotorFlags>,
}

/// The values that stop the motors (read before the test began) and when
/// the test runs out unless renewed.
struct MotorTest {
    stop: [u16; 8],
    until: Instant,
}

impl Bridge {
    fn new(
        transport: Transport,
        msp: Msp,
        info: Info,
        out: mavlink::Connection<MavMessage>,
        stop: Arc<AtomicBool>,
        mut inbox: super::port::Inbox,
        motors: Arc<MotorFlags>,
    ) -> Self {
        inbox.open();
        Bridge {
            transport,
            msp: Some(msp),
            info,
            out,
            stop,
            started: Instant::now(),
            seq: 0,
            latest: Latest::default(),
            unsupported: HashSet::new(),
            lost: 0,
            status_at: None,
            intro_due: true,
            round: 0,
            blockers: None,
            mission: Vec::new(),
            wp_seq: None,
            item: 0,
            mission_read: false,
            text_id: 0,
            listed_at: None,
            max_speed: None,
            next_hb: Instant::now(),
            kept_alive: Instant::now(),
            inbox,
            motor_test: None,
            motors,
        }
    }

    fn sysid(&self) -> u8 {
        self.info.sysid()
    }

    fn send(&mut self, msg: MavMessage) {
        let h = MavHeader {
            system_id: self.sysid() as _,
            component_id: 1,
            sequence: self.seq,
        };
        self.seq = self.seq.wrapping_add(1);
        let _ = self.out.send(&h, &msg);
    }

    fn time_ms(&self) -> u32 {
        self.started.elapsed().as_millis() as u32
    }

    /// The board's status (armed, modes) answered within the last 2 s.
    fn status_fresh(&self) -> bool {
        self.status_at
            .is_some_and(|t| t.elapsed() < Duration::from_secs(2))
    }

    /// Say what the board is, once MavCraft knows the vehicle (after a
    /// HEARTBEAT): "INAV 9.1.0 MATEKF405 over MSP". Only with a fresh status,
    /// so the first heartbeat never carries a guessed armed state or mode.
    fn introduce(&mut self) {
        self.intro_due = false;
        self.send_heartbeat();
        self.send_identity();
        let text = format!(
            "{} {} {} over MSP",
            self.info.variant.name(),
            self.info.version,
            self.info.board.target
        );
        self.text(MavSeverity::MAV_SEVERITY_INFO, &text);
        self.blockers = None;
        self.report_blockers();
    }

    fn run(mut self) {
        while !self.stop.load(Ordering::SeqCst) {
            let round_start = Instant::now();
            self.drain_mavlink();
            self.serve_requests();
            self.motor_watchdog(false);
            if self.msp.is_none() {
                self.reconnect();
                continue;
            }
            self.poll_round();
            if self.intro_due && self.status_fresh() {
                self.introduce();
            }
            self.heartbeat_tick();
            self.round += 1;
            if let Some(rest) = CYCLE.checked_sub(round_start.elapsed()) {
                std::thread::sleep(rest);
            }
        }
        // Closing the link: never leave a test running.
        self.motor_watchdog(true);
    }

    /// Stop a motor test that wasn't renewed in time (or now, with
    /// `force`). Kept until the board takes the stop values, so a link that
    /// drops mid-test stops the motors as soon as it is back.
    fn motor_watchdog(&mut self, force: bool) {
        let force = force || self.motors.stop_now.swap(false, Ordering::SeqCst);
        let Some(t) = &self.motor_test else {
            return;
        };
        if !force && Instant::now() <= t.until {
            return;
        }
        let p = super::motors::payload(&t.stop);
        if self.msp.is_some() && self.req_once(super::motors::cmd::SET_MOTOR, &p).is_some() {
            log::info!("msp: motor test stopped");
            self.set_motor_test(None);
        }
    }

    fn set_motor_test(&mut self, t: Option<MotorTest>) {
        self.motors.testing.store(t.is_some(), Ordering::SeqCst);
        self.motor_test = t;
    }

    fn heartbeat_tick(&mut self) {
        if Instant::now() < self.next_hb {
            return;
        }
        self.next_hb = Instant::now() + Duration::from_secs(1);
        // Only while the board answers: no answers, no heartbeat, so
        // MavCraft shows the link as lost.
        if self.status_fresh() && !self.intro_due {
            self.send_heartbeat();
            self.send_identity();
            if let Some(h) = self.home_msg() {
                self.send(h);
            }
        }
    }

    /// Inside a long mission transfer: keep polling telemetry (about every
    /// 300 ms, between transfer requests) and sending heartbeats, so the
    /// HUD stays live and the link isn't shown as lost.
    fn keepalive(&mut self) {
        if self.kept_alive.elapsed() < Duration::from_millis(300) || self.msp.is_none() {
            return;
        }
        self.kept_alive = Instant::now();
        self.serve_requests();
        self.motor_watchdog(false);
        self.poll_round();
        self.round += 1;
        self.heartbeat_tick();
    }

    /// Answer what Setup pages asked for (see [`super::port`]).
    fn serve_requests(&mut self) {
        while let Some(r) = self.inbox.next() {
            // Between requests too: a slow queue mustn't delay a stop.
            self.motor_watchdog(false);
            // The caller has given up on it: never send it late.
            if Instant::now() > r.until {
                let _ = r.reply.send(Err("no answer from the board".into()));
                continue;
            }
            let motor_cmd = r.cmd == super::motors::cmd::SET_MOTOR;
            // A motor test value older than the hold time would run the
            // motors past it: only the stop values may still go.
            let stops = self
                .motor_test
                .as_ref()
                .is_some_and(|t| r.payload == super::motors::payload(&t.stop));
            if motor_cmd && !stops && r.issued.elapsed() > super::motors::TEST_HOLD {
                let _ = r
                    .reply
                    .send(Err("motor test value too old: not sent".into()));
                continue;
            }
            // Writes rest on the board's armed state now, not on what
            // MavCraft last showed: the pilot may have armed since.
            if r.write && self.msp.is_some() {
                let refused = if !self.refresh_status() {
                    Some("can't read the board's status")
                } else if self.armed() {
                    Some(super::port::ARMED)
                } else {
                    None
                };
                if let Some(why) = refused {
                    let _ = r.reply.send(Err(why.into()));
                    continue;
                }
            }
            if motor_cmd && self.motor_test.is_none() {
                // A test begins: note what stops the motors first.
                match self
                    .req_once(super::motors::cmd::MOTOR, &[])
                    .and_then(|p| super::motors::parse(&p))
                {
                    Some(stop) => self.set_motor_test(Some(MotorTest {
                        stop,
                        until: r.issued + super::motors::TEST_HOLD,
                    })),
                    None => {
                        let _ = r.reply.send(Err("can't read the motor outputs".into()));
                        continue;
                    }
                }
            }
            // A stop sent as the test's first value is a stop too.
            let stops = stops
                || self
                    .motor_test
                    .as_ref()
                    .is_some_and(|t| r.payload == super::motors::payload(&t.stop));
            let answer = match self.msp.as_mut() {
                None => Err("the board isn't answering".to_string()),
                Some(m) => {
                    let mut got = Err(ReqError::Timeout);
                    for _ in 0..3 {
                        got = m.request(r.cmd, &r.payload);
                        if !matches!(got, Err(ReqError::Timeout)) {
                            break;
                        }
                    }
                    match got {
                        Ok(Some(p)) => Ok(p),
                        Ok(None) => Err(format!("the board refused MSP command {}", r.cmd)),
                        Err(ReqError::Timeout) => Err("no answer from the board".into()),
                        Err(ReqError::Io(e)) => {
                            log::warn!("msp: {}: {e}", self.transport.describe());
                            self.msp = None;
                            Err(e.to_string())
                        }
                    }
                }
            };
            if answer.is_ok() {
                self.lost = 0;
            }
            if motor_cmd && answer.is_ok() {
                if stops {
                    self.set_motor_test(None);
                } else if let Some(t) = &mut self.motor_test {
                    // From when it was asked for, not when it was sent.
                    t.until = t.until.max(r.issued + super::motors::TEST_HOLD);
                }
            }
            let _ = r.reply.send(answer);
        }
    }

    /// Ask the board for its status now (armed, modes), for decisions that
    /// must not rest on an older reply.
    fn refresh_status(&mut self) -> bool {
        let s = match self.info.variant {
            Variant::Inav => self
                .req_once(cmd::INAV_STATUS, &[])
                .and_then(|p| d::inav_status(&p)),
            Variant::Betaflight => self
                .req_once(cmd::STATUS_EX, &[])
                .and_then(|p| d::bf_status_ex(&p)),
        };
        match s {
            Some(s) => {
                self.latest.status = Some(s);
                self.status_at = Some(Instant::now());
                true
            }
            None => false,
        }
    }

    fn reconnect(&mut self) {
        std::thread::sleep(Duration::from_secs(1));
        if self.stop.load(Ordering::SeqCst) {
            return;
        }
        let Ok(port) = open_port(&self.transport) else {
            return;
        };
        let mut m = Msp::new(port);
        match identify(&mut m) {
            Ok(info) => {
                log::info!(
                    "msp: {} back on {}",
                    info.variant.name(),
                    self.transport.describe()
                );
                self.inbox.open();
                // Only a known MCU id proves it: two boards of one model can
                // share firmware, target and name.
                let same_board = matches!((info.uid, self.info.uid), (Some(a), Some(b)) if a == b);
                self.info = info;
                self.msp = Some(m);
                // Back after a drop in a motor test: stop the motors first.
                // Another board's stop values could spin this one (3D mode
                // stops in the middle), so only for the same board.
                if same_board {
                    self.motor_watchdog(true);
                } else if self.motor_test.is_some() {
                    self.set_motor_test(None);
                    log::warn!("msp: a different board answered after a drop in a motor test");
                }
                self.lost = 0;
                self.unsupported.clear();
                // Possibly another board, or this one after a reboot: nothing
                // from before may show as current.
                self.latest = Latest::default();
                self.status_at = None;
                self.intro_due = true;
                self.mission.clear();
                self.wp_seq = None;
                self.item = 0;
                self.mission_read = false;
                self.listed_at = None;
                self.max_speed = None;
            }
            Err(e) => log::debug!("msp: reconnect: {e}"),
        }
    }

    /// One request; `None` when nothing usable came back.
    fn req(&mut self, c: u16, payload: &[u8]) -> Option<Vec<u8>> {
        if self.unsupported.contains(&c) {
            return None;
        }
        let m = self.msp.as_mut()?;
        match m.request(c, payload) {
            Ok(Some(p)) => {
                self.lost = 0;
                Some(p)
            }
            Ok(None) => {
                // The firmware doesn't have it (an older version): stop asking.
                log::debug!("msp: command {c:#x} not supported, no longer polled");
                self.unsupported.insert(c);
                None
            }
            Err(ReqError::Timeout) => {
                self.lost += 1;
                if self.lost >= LOST_LIMIT {
                    log::warn!(
                        "msp: board stopped answering on {}",
                        self.transport.describe()
                    );
                    self.msp = None;
                }
                None
            }
            Err(ReqError::Io(e)) => {
                log::warn!("msp: {}: {e}", self.transport.describe());
                self.msp = None;
                None
            }
        }
    }

    fn every(&self, n: u64) -> bool {
        self.round % n == 0
    }

    fn poll_round(&mut self) {
        let v = self.info.variant;
        // Every round (10 Hz): status and attitude.
        let status = match v {
            Variant::Inav => self
                .req(cmd::INAV_STATUS, &[])
                .and_then(|p| d::inav_status(&p)),
            Variant::Betaflight => self
                .req(cmd::STATUS_EX, &[])
                .and_then(|p| d::bf_status_ex(&p)),
        };
        if let Some(s) = status {
            self.status_at = Some(Instant::now());
            let changed = self
                .latest
                .status
                .as_ref()
                .map(|o| (&o.boxes, o.arming_flags))
                != Some((&s.boxes, s.arming_flags));
            self.latest.status = Some(s);
            if changed && !self.intro_due {
                self.send_heartbeat();
                self.report_blockers();
            }
        }
        if let Some(a) = self.req(cmd::ATTITUDE, &[]).and_then(|p| d::attitude(&p)) {
            self.latest.att = Some(a);
            self.send_attitude();
        }
        // 5 Hz: altitude, GPS.
        if self.every(2) {
            if let Some(a) = self.req(cmd::ALTITUDE, &[]).and_then(|p| d::altitude(&p)) {
                self.latest.alt = Some(a);
            }
            if let Some(g) = self.req(cmd::RAW_GPS, &[]).and_then(|p| d::raw_gps(v, &p)) {
                self.latest.gps = Some(g);
                self.send_gps();
            }
            self.send_position();
            self.send_vfr_hud();
        }
        // 2 Hz: power, RC, home distance, nav status.
        if self.every(5) {
            match v {
                Variant::Inav => {
                    self.latest.power = self
                        .req(cmd::INAV_ANALOG, &[])
                        .and_then(|p| d::inav_analog(&p));
                    self.latest.rssi = self.latest.power.map(|p| p.rssi);
                    if let Some(t) = self
                        .req(cmd::INAV_MISC2, &[])
                        .and_then(|p| d::inav_throttle(&p))
                    {
                        self.latest.throttle = Some(t);
                    }
                    self.latest.nav = self
                        .req(cmd::NAV_STATUS, &[])
                        .and_then(|p| d::inav_nav_status(&p));
                    if !self.mission_read && self.msp.is_some() {
                        // Once per connection, so the current waypoint can be
                        // shown as a plan item.
                        self.mission_read = true;
                        if let Ok(dl) = self.read_mission() {
                            self.mission = dl.items;
                            self.wp_seq = Some(dl.wp_seq);
                        }
                    }
                    self.send_mission_current();
                    if self.info.platform == Platform::Airplane {
                        self.latest.airspeed = self
                            .req(cmd::INAV_AIR_SPEED, &[])
                            .and_then(|p| d::inav_airspeed(&p));
                    }
                }
                Variant::Betaflight => {
                    self.latest.power = self
                        .req(cmd::BATTERY_STATE, &[])
                        .and_then(|p| d::bf_battery_state(&p));
                    self.latest.rssi = self
                        .req(cmd::ANALOG, &[])
                        .and_then(|p| d::bf_analog_rssi(&p));
                }
            }
            if let Some(rc) = self.req(cmd::RC, &[]).map(|p| d::rc(&p)) {
                self.latest.rc = rc;
                self.send_rc();
            }
            self.latest.comp = self.req(cmd::COMP_GPS, &[]).and_then(|p| d::comp_gps(&p));
            self.send_sys_status();
        }
        // 0.5 Hz: home and sensor health.
        if self.every(20) {
            match v {
                Variant::Inav => {
                    if let Some(w) = self.req(cmd::WP, &[0]).and_then(|p| d::waypoint(&p)) {
                        // getWaypoint(0) leaves lat/lon 0 until home is set.
                        self.latest.home =
                            (w.lat != 0 || w.lon != 0).then_some((w.lat, w.lon, w.alt_cm));
                    }
                }
                Variant::Betaflight => self.latest.home = self.bf_home(),
            }
        }
    }

    /// Betaflight sends no home position, only the distance and bearing to
    /// it (MSP_COMP_GPS, metres and degrees): home is that far from the
    /// vehicle's GPS position, to about a metre.
    fn bf_home(&self) -> Option<(i32, i32, i32)> {
        let g = self.latest.gps?;
        let c = self.latest.comp?;
        if g.fix < 3 || c.dist_home_m <= 0.0 {
            return None;
        }
        let (lat, lon) =
            crate::geo::offset(g.lat, g.lon, c.dir_home_deg as f64, c.dist_home_m as f64);
        let rel = self.latest.alt.map_or(0.0, |a| a.alt_m);
        Some((
            (lat * 1e7).round() as i32,
            (lon * 1e7).round() as i32,
            ((g.alt_m - rel) * 100.0).round() as i32,
        ))
    }

    fn armed(&self) -> bool {
        match &self.latest.status {
            Some(s) => modes::armed(
                self.info.variant,
                &modes::ActiveBoxes::new(&self.info.box_ids, s),
            ),
            None => false,
        }
    }

    fn custom_mode(&self) -> u32 {
        match &self.latest.status {
            Some(s) => modes::flight_mode(
                self.info.variant,
                self.info.platform,
                &modes::ActiveBoxes::new(&self.info.box_ids, s),
            ),
            None => modes::code::ACRO,
        }
    }

    fn send_heartbeat(&mut self) {
        let armed = self.armed();
        let mode = self.custom_mode();
        let mut base = MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED;
        if armed {
            base |= MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED;
        }
        let state = if mode & 0xFF == modes::code::FAILSAFE {
            MavState::MAV_STATE_CRITICAL
        } else if armed {
            MavState::MAV_STATE_ACTIVE
        } else {
            MavState::MAV_STATE_STANDBY
        };
        let mavtype = self.info.mav_type();
        self.send(MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            custom_mode: mode,
            mavtype,
            autopilot: MavAutopilot::MAV_AUTOPILOT_GENERIC,
            base_mode: base,
            system_status: state,
            mavlink_version: 3,
        }));
    }

    /// AUTOPILOT_VERSION: marks this vehicle as iNav or Betaflight (see
    /// [`super`]) and carries its version, git hash and MCU id.
    fn send_identity(&mut self) {
        let msg = identity_msg(&self.info);
        self.send(msg);
    }

    /// A STATUSTEXT; longer than 50 bytes goes in chunks sharing an id
    /// (MAVLink 2), the last one shorter than 50 or empty.
    fn text(&mut self, severity: MavSeverity, text: &str) {
        let chunks = text_chunks(text);
        let id = if chunks.len() > 1 {
            self.text_id = self.text_id.wrapping_add(1).max(1);
            self.text_id
        } else {
            0
        };
        for (i, c) in chunks.into_iter().enumerate() {
            self.send(MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                severity,
                text: c.as_str().into(),
                id,
                chunk_seq: i as u8,
            }));
        }
    }

    /// The firmware's own reasons arming is blocked, as text when they
    /// change (and only while disarmed: they don't matter in flight).
    fn report_blockers(&mut self) {
        let Some(s) = &self.latest.status else { return };
        if self.armed() {
            self.blockers = None;
            return;
        }
        let now = modes::arming_blockers(self.info.variant, s.arming_flags);
        if self.blockers.as_ref() == Some(&now) {
            return;
        }
        let text = if now.is_empty() {
            "Ready to arm".to_string()
        } else {
            format!("Arming blocked: {}", now.join(" "))
        };
        let sev = if now.is_empty() {
            MavSeverity::MAV_SEVERITY_INFO
        } else {
            MavSeverity::MAV_SEVERITY_WARNING
        };
        self.blockers = Some(now);
        self.text(sev, &text);
    }

    fn send_attitude(&mut self) {
        let Some(a) = self.latest.att else { return };
        let yaw = a.yaw_deg.to_radians();
        let yaw = if yaw > std::f32::consts::PI {
            yaw - 2.0 * std::f32::consts::PI
        } else {
            yaw
        };
        let t = self.time_ms();
        self.send(MavMessage::ATTITUDE(ATTITUDE_DATA {
            time_boot_ms: t,
            roll: a.roll_deg.to_radians(),
            pitch: a.pitch_deg.to_radians(),
            yaw,
            rollspeed: 0.0,
            pitchspeed: 0.0,
            yawspeed: 0.0,
        }));
    }

    /// Altitude above mean sea level: home's plus the estimate above home,
    /// else the GPS's.
    fn alt_msl(&self) -> Option<f32> {
        match (self.latest.home, self.latest.alt) {
            (Some((_, _, h)), Some(a)) => Some(h as f32 / 100.0 + a.alt_m),
            _ => self.latest.gps.filter(|g| g.fix >= 3).map(|g| g.alt_m),
        }
    }

    fn send_gps(&mut self) {
        let Some(g) = self.latest.gps else { return };
        let fix = match g.fix {
            3 => GpsFixType::GPS_FIX_TYPE_3D_FIX,
            2 => GpsFixType::GPS_FIX_TYPE_2D_FIX,
            _ => GpsFixType::GPS_FIX_TYPE_NO_FIX,
        };
        self.send(MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
            time_usec: self.started.elapsed().as_micros() as u64,
            lat: (g.lat * 1e7).round() as i32,
            lon: (g.lon * 1e7).round() as i32,
            alt: (g.alt_m * 1000.0) as i32,
            eph: g
                .hdop
                .map_or(u16::MAX, |h| (h * 100.0).round().min(65534.0) as u16),
            epv: u16::MAX,
            vel: (g.speed_ms * 100.0).round() as u16,
            cog: (g.course_deg * 100.0).round() as u16,
            fix_type: fix,
            satellites_visible: g.sats,
            ..Default::default()
        }));
    }

    /// GLOBAL_POSITION_INT, as ArduPilot sends it: the altitude estimate
    /// always, the position only with a 3D fix (0, 0 otherwise, which
    /// MavCraft reads as "no position" and falls back to the GPS's last
    /// known spot from GPS_RAW_INT).
    fn send_position(&mut self) {
        let fix = self.latest.gps.filter(|g| g.fix >= 3);
        if fix.is_none() && self.latest.alt.is_none() {
            return;
        }
        let rel = self.latest.alt.map_or(0.0, |a| a.alt_m);
        let msl = self.alt_msl().unwrap_or(0.0);
        let climb = self.latest.alt.map_or(0.0, |a| a.climb_ms);
        let (lat, lon, vx, vy) = match fix {
            Some(g) => {
                let c = g.course_deg.to_radians();
                (
                    (g.lat * 1e7).round() as i32,
                    (g.lon * 1e7).round() as i32,
                    (g.speed_ms * c.cos() * 100.0) as i16,
                    (g.speed_ms * c.sin() * 100.0) as i16,
                )
            }
            None => (0, 0, 0, 0),
        };
        let hdg = self
            .latest
            .att
            .map_or(u16::MAX, |a| ((a.yaw_deg.rem_euclid(360.0)) * 100.0) as u16);
        let t = self.time_ms();
        self.send(MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
            time_boot_ms: t,
            lat,
            lon,
            alt: (msl * 1000.0) as i32,
            relative_alt: (rel * 1000.0) as i32,
            vx,
            vy,
            vz: (-climb * 100.0) as i16,
            hdg,
        }));
    }

    fn send_vfr_hud(&mut self) {
        let Some(att) = self.latest.att else { return };
        let gs = self
            .latest
            .gps
            .filter(|g| g.fix >= 2)
            .map_or(0.0, |g| g.speed_ms);
        let alt = self
            .alt_msl()
            .or(self.latest.alt.map(|a| a.alt_m))
            .unwrap_or(0.0);
        self.send(MavMessage::VFR_HUD(VFR_HUD_DATA {
            // Only a real airspeed sensor's reading (iNav planes with a pitot).
            airspeed: self.latest.airspeed.unwrap_or(0.0),
            groundspeed: gs,
            alt,
            climb: self.latest.alt.map_or(0.0, |a| a.climb_ms),
            heading: att.yaw_deg.rem_euclid(360.0) as i16,
            throttle: self.latest.throttle.unwrap_or(0) as u16,
        }));
    }

    fn send_sys_status(&mut self) {
        use MavSysStatusSensor as S;
        let Some(st) = self.latest.status.clone() else {
            return;
        };
        // The status reply's sensor bits differ per firmware. iNav
        // packSensorStatus (fc_msp_box.c): acc, baro, mag, gps, rangefinder,
        // optical flow, pitot, temperature, and bit 15 when any hardware is
        // unhealthy. Betaflight MSP_STATUS_EX (msp.c): acc, baro, mag, gps,
        // rangefinder, gyro, optical flow, pitot. MSP_SENSOR_STATUS would give
        // iNav health per sensor, but iNav takes it as a configurator being
        // connected (isMspConfigActive), which stops blackbox logging while
        // disarmed, so it isn't polled.
        let map: &[MavSysStatusSensor] = match self.info.variant {
            Variant::Inav => &[
                S::MAV_SYS_STATUS_SENSOR_3D_ACCEL,
                S::MAV_SYS_STATUS_SENSOR_ABSOLUTE_PRESSURE,
                S::MAV_SYS_STATUS_SENSOR_3D_MAG,
                S::MAV_SYS_STATUS_SENSOR_GPS,
                S::MAV_SYS_STATUS_SENSOR_LASER_POSITION,
                S::MAV_SYS_STATUS_SENSOR_OPTICAL_FLOW,
                S::MAV_SYS_STATUS_SENSOR_DIFFERENTIAL_PRESSURE,
            ],
            Variant::Betaflight => &[
                S::MAV_SYS_STATUS_SENSOR_3D_ACCEL,
                S::MAV_SYS_STATUS_SENSOR_ABSOLUTE_PRESSURE,
                S::MAV_SYS_STATUS_SENSOR_3D_MAG,
                S::MAV_SYS_STATUS_SENSOR_GPS,
                S::MAV_SYS_STATUS_SENSOR_LASER_POSITION,
                S::MAV_SYS_STATUS_SENSOR_3D_GYRO,
                S::MAV_SYS_STATUS_SENSOR_OPTICAL_FLOW,
                S::MAV_SYS_STATUS_SENSOR_DIFFERENTIAL_PRESSURE,
            ],
        };
        let mut present = S::empty();
        for (i, s) in map.iter().enumerate() {
            if st.sensors & (1 << i) != 0 {
                present |= *s;
            }
        }
        // Health only where the firmware says it: iNav's bit 15. Betaflight
        // reports none, so its sensors stay "not enabled" (health unknown).
        let (enabled, health) = match self.info.variant {
            Variant::Inav if st.sensors & (1 << 15) == 0 => (present, present),
            Variant::Inav => (present, S::empty()),
            Variant::Betaflight => (S::empty(), S::empty()),
        };
        let p = self.latest.power.unwrap_or_default();
        let has_batt = p.voltage > 0.0;
        // No power reading at all: remaining unknown (-1), never 0 %.
        let remaining = match self.latest.power {
            Some(p) => p.remaining_pct,
            None => -1,
        };
        self.send(MavMessage::SYS_STATUS(SYS_STATUS_DATA {
            onboard_control_sensors_present: present,
            onboard_control_sensors_enabled: enabled,
            onboard_control_sensors_health: health,
            load: (st.load_pct * 10.0).clamp(0.0, 1000.0) as u16,
            voltage_battery: if has_batt {
                (p.voltage * 1000.0) as u16
            } else {
                u16::MAX
            },
            current_battery: if has_batt {
                (p.current * 100.0) as i16
            } else {
                -1
            },
            battery_remaining: remaining,
            ..Default::default()
        }));
    }

    fn send_rc(&mut self) {
        let rc = &self.latest.rc;
        let ch = |i: usize| rc.get(i).copied().unwrap_or(u16::MAX);
        let rssi = self
            .latest
            .rssi
            .map_or(255, |r| ((r.min(1023) as u32 * 254) / 1023) as u8);
        let t = self.time_ms();
        let msg = RC_CHANNELS_DATA {
            time_boot_ms: t,
            chan1_raw: ch(0),
            chan2_raw: ch(1),
            chan3_raw: ch(2),
            chan4_raw: ch(3),
            chan5_raw: ch(4),
            chan6_raw: ch(5),
            chan7_raw: ch(6),
            chan8_raw: ch(7),
            chan9_raw: ch(8),
            chan10_raw: ch(9),
            chan11_raw: ch(10),
            chan12_raw: ch(11),
            chan13_raw: ch(12),
            chan14_raw: ch(13),
            chan15_raw: ch(14),
            chan16_raw: ch(15),
            chan17_raw: ch(16),
            chan18_raw: ch(17),
            chancount: rc.len().min(18) as u8,
            rssi,
        };
        self.send(MavMessage::RC_CHANNELS(msg));
    }

    fn home_msg(&self) -> Option<MavMessage> {
        let (lat, lon, alt_cm) = self.latest.home?;
        Some(MavMessage::HOME_POSITION(HOME_POSITION_DATA {
            latitude: lat,
            longitude: lon,
            altitude: alt_cm * 10,
            q: [1.0, 0.0, 0.0, 0.0],
            ..Default::default()
        }))
    }

    /// MAVLink from MavCraft: answer what can be answered, refuse the rest.
    fn drain_mavlink(&mut self) {
        for _ in 0..64 {
            let Ok((h, msg)) = self.out.recv() else {
                return;
            };
            let me = self.sysid();
            match msg {
                MavMessage::COMMAND_LONG(c) if c.target_system == me || c.target_system == 0 => {
                    let result = match c.command {
                        MavCmd::MAV_CMD_REQUEST_MESSAGE if c.param1 as u32 == 148 => {
                            self.send_identity();
                            MavResult::MAV_RESULT_ACCEPTED
                        }
                        MavCmd::MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES => {
                            self.send_identity();
                            MavResult::MAV_RESULT_ACCEPTED
                        }
                        MavCmd::MAV_CMD_REQUEST_MESSAGE if c.param1 as u32 == 242 => {
                            match self.home_msg() {
                                Some(m) => {
                                    self.send(m);
                                    MavResult::MAV_RESULT_ACCEPTED
                                }
                                None => MavResult::MAV_RESULT_FAILED,
                            }
                        }
                        _ => MavResult::MAV_RESULT_UNSUPPORTED,
                    };
                    self.ack(h.system_id as u8, h.component_id, c.command, result);
                }
                MavMessage::COMMAND_INT(c) if c.target_system == me || c.target_system == 0 => {
                    self.ack(
                        h.system_id as u8,
                        h.component_id,
                        c.command,
                        MavResult::MAV_RESULT_UNSUPPORTED,
                    );
                }
                MavMessage::MISSION_REQUEST_LIST(r) if r.target_system == me => {
                    let to = (h.system_id as u8, h.component_id);
                    if self.missions_here(r.mission_type) {
                        self.mission_download(to);
                    } else {
                        self.mission_ack(
                            to,
                            r.mission_type,
                            MavMissionResult::MAV_MISSION_UNSUPPORTED,
                        );
                    }
                }
                MavMessage::MISSION_REQUEST_INT(r) if r.target_system == me => {
                    self.mission_item((h.system_id as u8, h.component_id), r.mission_type, r.seq);
                }
                MavMessage::MISSION_REQUEST(r) if r.target_system == me => {
                    self.mission_item((h.system_id as u8, h.component_id), r.mission_type, r.seq);
                }
                MavMessage::MISSION_COUNT(r) if r.target_system == me => {
                    let to = (h.system_id as u8, h.component_id);
                    if self.missions_here(r.mission_type) {
                        self.mission_upload(to, r.count);
                    } else {
                        self.mission_ack(
                            to,
                            r.mission_type,
                            MavMissionResult::MAV_MISSION_UNSUPPORTED,
                        );
                    }
                }
                MavMessage::MISSION_CLEAR_ALL(r) if r.target_system == me => {
                    let to = (h.system_id as u8, h.component_id);
                    if self.missions_here(r.mission_type) {
                        // No MSP message empties the list (only the CLI's
                        // `wp reset`): upload a new mission instead.
                        self.text(
                            MavSeverity::MAV_SEVERITY_WARNING,
                            "INAV can't clear a mission over MSP; upload a new one",
                        );
                    }
                    self.mission_ack(
                        to,
                        r.mission_type,
                        MavMissionResult::MAV_MISSION_UNSUPPORTED,
                    );
                }
                _ => {}
            }
        }
    }

    /// Waypoint missions: iNav only, and only the flight plan (no fence or
    /// rally lists over MSP).
    fn missions_here(&self, t: MavMissionType) -> bool {
        self.info.variant == Variant::Inav && t == MavMissionType::MAV_MISSION_TYPE_MISSION
    }

    fn mission_ack(&mut self, to: (u8, u8), t: MavMissionType, r: MavMissionResult) {
        self.send(MavMessage::MISSION_ACK(MISSION_ACK_DATA {
            target_system: to.0,
            target_component: to.1,
            mavtype: r,
            mission_type: t,
            opaque_id: 0,
        }));
    }

    /// MSP_WP_GETINFO: (max waypoints, list valid, count).
    fn wp_info(&mut self) -> Option<(u8, bool, u8)> {
        self.req_once(ms_cmd::WP_GETINFO, &[])
            .and_then(|p| ms::wp_info(&p))
    }

    /// A request that isn't polled: an error reply doesn't stop it being
    /// asked again.
    fn req_once(&mut self, c: u16, payload: &[u8]) -> Option<Vec<u8>> {
        let m = self.msp.as_mut()?;
        for _ in 0..3 {
            match m.request(c, payload) {
                Ok(p) => {
                    self.lost = 0;
                    return p;
                }
                Err(ReqError::Timeout) => {}
                Err(ReqError::Io(e)) => {
                    log::warn!("msp: {}: {e}", self.transport.describe());
                    self.msp = None;
                    return None;
                }
            }
        }
        None
    }

    fn read_wp(&mut self, n: u8) -> Option<d::Waypoint> {
        self.keepalive();
        self.req_once(cmd::WP, &[n])
            .and_then(|p| d::waypoint(&p))
            .filter(|w| w.number == n)
    }

    /// What waypoint speeds this board flies (see [`ms::Limits`]).
    fn limits(&mut self) -> ms::Limits {
        if self.max_speed.is_none() {
            // MSP2_COMMON_SETTING: the setting's raw value (u16 here).
            let v = self
                .req_once(ms_cmd::COMMON_SETTING, b"nav_max_auto_speed\0")
                .and_then(|p| p.get(..2).map(|b| u16::from_le_bytes([b[0], b[1]])))
                .map(|v| v.min(i16::MAX as u16) as i16);
            self.max_speed = Some(v);
        }
        ms::Limits {
            // STATE(MULTIROTOR): multirotor, tricopter, helicopter (mixer.c).
            multirotor: matches!(
                self.info.platform,
                Platform::Multirotor
                    | Platform::Tricopter
                    | Platform::Helicopter
                    | Platform::Hexarotor
                    | Platform::Octorotor
            ),
            max_speed: self.max_speed.flatten(),
        }
    }

    /// The board's mission (home, then waypoints 1..count) as plan items.
    fn read_mission(&mut self) -> Result<ms::Download, String> {
        self.mission_read = true;
        let (_, _, count) = self
            .wp_info()
            .ok_or("INAV failed to answer MSP_WP_GETINFO")?;
        let home = self
            .read_wp(0)
            .ok_or("INAV didn't send home (waypoint 0)")?;
        let mut wps = Vec::with_capacity(count as usize);
        for n in 1..=count {
            wps.push(
                self.read_wp(n)
                    .ok_or_else(|| format!("INAV didn't send waypoint {n}"))?,
            );
        }
        let limits = self.limits();
        ms::to_mavlink(Some(&home), &wps, limits)
    }

    fn mission_download(&mut self, to: (u8, u8)) {
        let t = MavMissionType::MAV_MISSION_TYPE_MISSION;
        if self
            .listed_at
            .is_some_and(|at| at.elapsed() < Duration::from_secs(3))
            && !self.mission.is_empty()
        {
            self.send_count(to);
            return;
        }
        let r = self.read_mission();
        self.listed_at = Some(Instant::now());
        match r {
            Ok(dl) => {
                for n in &dl.notes {
                    let n = n.clone();
                    self.text(MavSeverity::MAV_SEVERITY_NOTICE, &n);
                }
                self.mission = dl.items;
                self.wp_seq = Some(dl.wp_seq);
                self.send_count(to);
            }
            Err(e) => {
                self.text(MavSeverity::MAV_SEVERITY_ERROR, &e);
                self.mission_ack(to, t, MavMissionResult::MAV_MISSION_ERROR);
            }
        }
    }

    fn send_count(&mut self, to: (u8, u8)) {
        self.send(MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
            count: self.mission.len() as u16,
            target_system: to.0,
            target_component: to.1,
            mission_type: MavMissionType::MAV_MISSION_TYPE_MISSION,
            opaque_id: 0,
        }));
    }

    fn mission_item(&mut self, to: (u8, u8), t: MavMissionType, seq: u16) {
        if !self.missions_here(t) {
            return;
        }
        let item = self
            .mission
            .get(seq as usize)
            .and_then(|it| crate::gcs::to_item_int(it, false, to.0, to.1).ok());
        match item {
            Some(mut it) => {
                it.mission_type = t;
                self.send(MavMessage::MISSION_ITEM_INT(it));
            }
            None => self.mission_ack(to, t, MavMissionResult::MAV_MISSION_INVALID_SEQUENCE),
        }
    }

    /// Ask for `seq` and wait for it (the upload runs start to end here; the
    /// board is not polled meanwhile).
    fn fetch_item(&mut self, to: (u8, u8), seq: u16) -> Option<MissionItem> {
        let t = MavMissionType::MAV_MISSION_TYPE_MISSION;
        for _ in 0..5 {
            self.send(MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                seq,
                target_system: to.0,
                target_component: to.1,
                mission_type: t,
            }));
            let until = Instant::now() + Duration::from_secs(1);
            while Instant::now() < until {
                self.keepalive();
                if let Ok((_, MavMessage::MISSION_ITEM_INT(it))) = self.out.recv() {
                    if it.seq == seq && it.mission_type == t {
                        return Some(crate::gcs::from_item_int(&it));
                    }
                }
            }
        }
        None
    }

    /// MAVLink mission upload to iNav: collect the plan, turn it into
    /// waypoints, write them with MSP_SET_WP, read them back, and save them
    /// to the board's memory when disarmed.
    fn mission_upload(&mut self, to: (u8, u8), count: u16) {
        use MavMissionResult as R;
        let t = MavMissionType::MAV_MISSION_TYPE_MISSION;
        let warn = MavSeverity::MAV_SEVERITY_WARNING;
        let mut items = Vec::with_capacity(count as usize);
        for seq in 0..count {
            let Some(it) = self.fetch_item(to, seq) else {
                return; // the sender gave up; it times out on its own
            };
            if let Err(r) = ms::check_item(&it) {
                self.text(warn, &r.why);
                self.mission_ack(to, t, refusal_result(r.kind));
                return;
            }
            items.push(it);
        }
        self.mission_read = true;
        self.listed_at = None;
        let limits = self.limits();
        let up = match ms::to_msp(&items, limits) {
            Ok(u) => u,
            Err(r) => {
                self.text(warn, &r.why);
                self.mission_ack(to, t, refusal_result(r.kind));
                return;
            }
        };
        let Some((max, _, _)) = self.wp_info() else {
            self.text(warn, "INAV failed to answer MSP_WP_GETINFO");
            self.mission_ack(to, t, R::MAV_MISSION_ERROR);
            return;
        };
        if up.wps.len() > max as usize {
            self.text(
                warn,
                &format!("INAV can't hold {} waypoints (max {max})", up.wps.len()),
            );
            self.mission_ack(to, t, R::MAV_MISSION_NO_SPACE);
            return;
        }
        // setWaypoint ignores waypoints 1.. while WP mode flies (navigation.c).
        if !self.refresh_status() {
            self.text(warn, "INAV failed to report its state");
            self.mission_ack(to, t, R::MAV_MISSION_ERROR);
            return;
        }
        if self.custom_mode() & 0xFF == modes::code::WAYPOINT {
            self.text(warn, "INAV can't take a mission while in WP mode");
            self.mission_ack(to, t, R::MAV_MISSION_DENIED);
            return;
        }
        for w in &up.wps {
            self.keepalive();
            if self
                .req_once(ms_cmd::SET_WP, &ms::set_wp_payload(w))
                .is_none()
            {
                self.text(warn, &format!("INAV refused waypoint {}", w.number));
                self.mission_ack(to, t, R::MAV_MISSION_ERROR);
                return;
            }
        }
        // MSP_SET_WP answers even when the board drops the waypoint, so
        // check what it holds now.
        match self.wp_info() {
            Some((_, true, n)) if n as usize == up.wps.len() => {}
            _ => {
                self.text(warn, "INAV failed to keep the mission");
                self.mission_ack(to, t, R::MAV_MISSION_ERROR);
                return;
            }
        }
        for w in &up.wps {
            if !self.read_wp(w.number).is_some_and(|g| ms::same_wp(w, &g)) {
                self.text(
                    warn,
                    &format!("INAV failed to store waypoint {} as sent", w.number),
                );
                self.mission_ack(to, t, R::MAV_MISSION_ERROR);
                return;
            }
        }
        // Saved only on the ground: iNav refuses while armed, and the save
        // writes the whole configuration (saveNonVolatileWaypointList).
        let fresh = self.refresh_status();
        if !fresh {
            self.text(
                warn,
                "Mission loaded; INAV failed to report its state, not saved",
            );
        } else if self.armed() {
            self.text(
                MavSeverity::MAV_SEVERITY_NOTICE,
                "Mission loaded; not saved to the board while armed",
            );
        } else if self.req_once(ms_cmd::WP_MISSION_SAVE, &[0]).is_none() {
            self.text(warn, "Mission loaded but INAV didn't save it");
        }
        let mut plan = items;
        crate::mission::renumber(&mut plan);
        // Item 0 shows the board's home, not what was sent there.
        if let Some(h) = self.read_wp(0) {
            if let Ok(dl) = ms::to_mavlink(Some(&h), &[], limits) {
                plan[0] = dl.items[0].clone();
            }
        }
        self.mission = plan;
        self.wp_seq = Some(up.wp_seq);
        self.item = 0;
        self.mission_ack(to, t, R::MAV_MISSION_ACCEPTED);
        self.send_mission_current();
    }

    /// MISSION_CURRENT from MSP_NAV_STATUS's active waypoint number.
    fn send_mission_current(&mut self) {
        let (Some(map), Some(nav)) = (&self.wp_seq, self.latest.nav) else {
            return;
        };
        let Some(&seq) = map
            .get(nav.active_wp as usize)
            .filter(|_| nav.active_wp >= 1)
        else {
            return;
        };
        let total = self.mission.len().saturating_sub(1) as u16;
        let was = std::mem::replace(&mut self.item, seq);
        if let Some(seq) = reached(was, seq, self.armed()) {
            self.send(MavMessage::MISSION_ITEM_REACHED(
                MISSION_ITEM_REACHED_DATA { seq },
            ));
        }
        self.send(MavMessage::MISSION_CURRENT(MISSION_CURRENT_DATA {
            seq,
            total,
            ..Default::default()
        }));
    }

    fn ack(&mut self, to_sys: u8, to_comp: u8, command: MavCmd, result: MavResult) {
        self.send(MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
            command,
            result,
            progress: 0,
            result_param2: 0,
            target_system: to_sys,
            target_component: to_comp,
        }));
    }
}

/// The mission item reached when the current one goes from `was` to `now`
/// (0: not known). iNav has no message for it: it moves on by itself, and has
/// no command to jump ahead.
fn reached(was: u16, now: u16, armed: bool) -> Option<u16> {
    (armed && was > 0 && now > was).then_some(was)
}

/// iNav's waypoint messages (msp_protocol.h).
mod ms_cmd {
    pub const WP_MISSION_SAVE: u16 = 19;
    pub const WP_GETINFO: u16 = 20;
    pub const SET_WP: u16 = 209;
    pub const COMMON_SETTING: u16 = 0x1003;
}

fn refusal_result(k: ms::RefusalKind) -> MavMissionResult {
    use ms::RefusalKind as K;
    use MavMissionResult as R;
    match k {
        K::Unsupported => R::MAV_MISSION_UNSUPPORTED,
        K::Frame => R::MAV_MISSION_UNSUPPORTED_FRAME,
        K::Param(1) => R::MAV_MISSION_INVALID_PARAM1,
        K::Param(2) => R::MAV_MISSION_INVALID_PARAM2,
        K::Param(3) => R::MAV_MISSION_INVALID_PARAM3,
        K::Param(_) => R::MAV_MISSION_INVALID_PARAM4,
        K::Sequence => R::MAV_MISSION_INVALID_SEQUENCE,
        K::Other => R::MAV_MISSION_ERROR,
    }
}

/// STATUSTEXT pieces of at most 50 bytes. A text of exactly a multiple of
/// 50 gets an empty last piece, so the receiver knows it ended.
fn text_chunks(text: &str) -> Vec<String> {
    if text.len() <= 50 {
        return vec![text.to_string()];
    }
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let mut end = rest.len().min(50);
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        out.push(rest[..end].to_string());
        rest = &rest[end..];
    }
    if out.last().is_some_and(|c| c.len() == 50) {
        out.push(String::new());
    }
    out
}

/// The AUTOPILOT_VERSION an MSP board's bridge sends.
pub fn identity_msg(info: &Info) -> MavMessage {
    let mut git = [0u8; 8];
    for (d, s) in git.iter_mut().zip(info.git.bytes()) {
        *d = s;
    }
    let mut variant = [0u8; 8];
    variant[..4].copy_from_slice(info.variant.identifier());
    let mut uid2 = [0u8; 18];
    if let Some(u) = info.uid {
        for (i, w) in u.iter().enumerate() {
            uid2[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
    }
    MavMessage::AUTOPILOT_VERSION(AUTOPILOT_VERSION_DATA {
        capabilities: MavProtocolCapability::empty(),
        uid: info
            .uid
            .map_or(0, |u| (u[0] as u64) | ((u[1] as u64) << 32)),
        flight_sw_version: info.sw_version(),
        flight_custom_version: git,
        middleware_custom_version: variant,
        uid2,
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(v: Variant, version: &str) -> Info {
        Info {
            variant: v,
            version: version.into(),
            api: (2, 5),
            board: Default::default(),
            git: "e519b69b".into(),
            name: String::new(),
            uid: Some([0, 1, 2]),
            platform: Platform::Multirotor,
            motors: Some(4),
            box_ids: vec![],
        }
    }

    #[test]
    fn a_waypoint_is_reached_when_inav_moves_on() {
        assert_eq!(reached(0, 1, true), None);
        assert_eq!(reached(1, 1, true), None);
        assert_eq!(reached(1, 2, true), Some(1));
        // The mission starts over, or the board is on the ground.
        assert_eq!(reached(4, 1, true), None);
        assert_eq!(reached(1, 2, false), None);
    }

    #[test]
    fn versions_pack_like_ardupilot() {
        assert_eq!(info(Variant::Inav, "9.1.0").sw_version(), 0x0901_00FF);
        assert_eq!(
            info(Variant::Betaflight, "2026.12.2").sw_version(),
            0x1A0C_02FF
        );
    }

    #[test]
    fn identity_carries_variant_and_git() {
        let MavMessage::AUTOPILOT_VERSION(v) =
            identity_msg(&info(Variant::Betaflight, "2026.12.2"))
        else {
            panic!()
        };
        assert_eq!(&v.middleware_custom_version[..4], b"BTFL");
        assert_eq!(&v.flight_custom_version, b"e519b69b");
        // Shown with its year again, as Betaflight names its releases.
        assert_eq!(crate::inspector::version_text(&v), "2026.12.2");
        let MavMessage::AUTOPILOT_VERSION(v) = identity_msg(&info(Variant::Betaflight, "4.5.1"))
        else {
            panic!()
        };
        assert_eq!(crate::inspector::version_text(&v), "4.5.1");
        let MavMessage::AUTOPILOT_VERSION(v) = identity_msg(&info(Variant::Inav, "9.1.0")) else {
            panic!()
        };
        assert_eq!(crate::inspector::version_text(&v), "9.1.0");
    }

    #[test]
    fn long_texts_go_in_chunks() {
        assert_eq!(text_chunks("short"), ["short"]);
        let t = "x".repeat(120);
        let c = text_chunks(&t);
        assert_eq!(c.iter().map(|c| c.len()).collect::<Vec<_>>(), [50, 50, 20]);
        let c = text_chunks(&"y".repeat(100));
        assert_eq!(c.iter().map(|c| c.len()).collect::<Vec<_>>(), [50, 50, 0]);
    }

    #[test]
    fn frame_types() {
        let mut i = info(Variant::Inav, "9.1.0");
        assert_eq!(i.mav_type(), MavType::MAV_TYPE_QUADROTOR);
        i.motors = Some(0);
        assert_eq!(i.mav_type(), MavType::MAV_TYPE_GENERIC_MULTIROTOR);
        i.platform = Platform::Airplane;
        assert_eq!(i.mav_type(), MavType::MAV_TYPE_FIXED_WING);
        assert!((1..=250).contains(&i.sysid()));
    }
}
