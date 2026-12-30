//! Link Doctor: try a serial port, UDP port or TCP address the way a
//! connection would, look at what (if anything) arrives, and say why it
//! doesn't work and what to change.
//!
//! A serial port is opened (a busy, missing or forbidden port is told apart),
//! then listened to at each common baud rate until something decodes. After a
//! short silence it sends one ground-station HEARTBEAT (some links send nothing
//! until they hear one) and one MSP request (INAV and Betaflight only answer).
//! The bytes are decoded by [`sniff`]: MAVLink with every sender's IDs, signed
//! frames checked against our key, sequence numbers that interleave (two
//! senders with one ID), MSP, NMEA and u-blox GPS, CRSF receivers and text.
//! A quiet USB-serial adapter is asked whether it is a SiK radio and whether
//! it hears the radio on the drone.
//!
//! Every result is a [`Finding`]: a code and its values; the UI words it.

pub mod sniff;

use std::collections::BTreeMap;
use std::io;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::sik::at::Session;
use crate::sik::serial::SerialIo;
use crate::sik::Port;
use sniff::{sniff, Protocol, Sniff};

/// What to check.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    /// A serial port; `baud` is tried first, then the other common rates.
    Serial { port: String, baud: Option<u32> },
    /// Listen on a UDP port, as a `udpin:` link does.
    Udp { port: u16 },
    /// Connect to a TCP server (SITL, MAVProxy, a WiFi bridge).
    Tcp { host: String, port: u16 },
    /// Send to a UDP address and wait for an answer, as a `udpout:` link does.
    Udpout { host: String, port: u16 },
}

impl Target {
    /// The doctor's target for a link URL. UAVcast direct links have their own status.
    pub fn from_url(url: &str) -> Option<Target> {
        use crate::link::LinkConfig as L;
        Some(match L::parse(url).ok()? {
            L::Serial { port, baud } | L::MspSerial { port, baud } => Target::Serial {
                port,
                baud: Some(baud),
            },
            L::Udp { port, .. } => Target::Udp { port },
            L::Tcp { host, port } | L::MspTcp { host, port } => Target::Tcp { host, port },
            L::UdpOut { host, port } => Target::Udpout { host, port },
            L::Uavlink { .. } => return None,
        })
    }

    /// Whether the link `url` holds what this target would open.
    pub fn held_by(&self, url: &str) -> bool {
        use crate::link::LinkConfig as L;
        let Ok(l) = L::parse(url) else { return false };
        match (self, &l) {
            (Target::Serial { port, .. }, _) => l.serial_port() == Some(port.as_str()),
            (Target::Udp { port }, L::Udp { port: p, .. }) => p == port,
            (Target::Tcp { host, port }, L::Tcp { host: h, port: p })
            | (Target::Tcp { host, port }, L::MspTcp { host: h, port: p })
            | (Target::Udpout { host, port }, L::UdpOut { host: h, port: p }) => {
                p == port && h.eq_ignore_ascii_case(host)
            }
            _ => false,
        }
    }
}

/// What the device on a serial port is, from its USB ids.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DeviceKind {
    /// A flight controller's own USB port (USB CDC: any baud rate works).
    Autopilot,
    /// A flight controller still in its bootloader (it says nothing).
    Bootloader,
    /// An STM32 virtual COM port: INAV, Betaflight or an ArduPilot board.
    StmVcp,
    /// A USB-serial adapter or telemetry radio (FTDI, CP210x, CH340, PL2303).
    Adapter,
    /// A u-blox GPS on USB.
    Gps,
    /// An ESP32 / ESP8266 board (WiFi bridge, DroneBridge).
    Esp,
    Bluetooth,
    /// A port with no USB ids (built in, or a virtual port).
    Other,
}

impl DeviceKind {
    /// USB CDC: the baud rate is ignored, so one rate is enough.
    fn any_baud(self) -> bool {
        matches!(self, DeviceKind::Autopilot | DeviceKind::StmVcp)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub name: String,
    pub kind: DeviceKind,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub product: String,
    pub manufacturer: String,
    /// The USB-serial chip ("CP210x", "CH340"), for adapters.
    pub chip: Option<String>,
}

const AUTOPILOT_VIDS: &[u16] = &[
    0x1209, 0x26ac, 0x2dae, 0x3162, 0x35a7, 0x3185, 0x27ac, 0x1fc9,
];

/// Name the device on a port from its USB ids and product string.
pub fn classify(name: &str, usb: Option<(u16, u16, &str, &str)>, bluetooth: bool) -> Device {
    let (vid, pid, product, manufacturer) = match usb {
        Some((v, p, prod, man)) => (Some(v), Some(p), prod.to_string(), man.to_string()),
        None => (None, None, String::new(), String::new()),
    };
    let prod_u = product.to_ascii_uppercase();
    // ArduPilot ("CubeOrange-BL"), PX4 ("PX4 BL FMU v5.x") bootloaders.
    let bootloader = prod_u.ends_with("-BL")
        || prod_u.ends_with(" BL")
        || prod_u.contains(" BL ")
        || prod_u.ends_with("_BL");
    let chip = match vid {
        Some(0x0403) => Some("FTDI"),
        Some(0x10c4) => Some("CP210x"),
        Some(0x1a86) => Some("CH340"),
        Some(0x067b) => Some("PL2303"),
        _ => None,
    };
    let kind = match (vid, pid) {
        _ if bluetooth => DeviceKind::Bluetooth,
        (Some(v), _) if AUTOPILOT_VIDS.contains(&v) && bootloader => DeviceKind::Bootloader,
        (Some(v), _) if AUTOPILOT_VIDS.contains(&v) => DeviceKind::Autopilot,
        (Some(0x0483), _) if bootloader => DeviceKind::Bootloader,
        (Some(0x0483), _) => DeviceKind::StmVcp,
        (Some(0x1546), _) => DeviceKind::Gps,
        (Some(0x303a), _) => DeviceKind::Esp,
        _ if chip.is_some() => DeviceKind::Adapter,
        _ => DeviceKind::Other,
    };
    Device {
        name: name.to_string(),
        kind,
        vid,
        pid,
        product,
        manufacturer,
        chip: chip.map(str::to_string),
    }
}

fn find_device(name: &str) -> (Option<Device>, Vec<String>) {
    let ports = serialport::available_ports().unwrap_or_default();
    let names = ports.iter().map(|p| p.port_name.clone()).collect();
    let dev = ports
        .into_iter()
        .find(|p| p.port_name == name)
        .map(|p| match p.port_type {
            serialport::SerialPortType::UsbPort(u) => classify(
                name,
                Some((
                    u.vid,
                    u.pid,
                    u.product.as_deref().unwrap_or(""),
                    u.manufacturer.as_deref().unwrap_or(""),
                )),
                false,
            ),
            serialport::SerialPortType::BluetoothPort => classify(name, None, true),
            _ => classify(name, None, false),
        });
    (dev, names)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Level {
    Ok,
    Info,
    Warn,
    Error,
}

/// One thing the doctor found. `code` names the text in the UI; `args` fill it in.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub code: String,
    pub level: Level,
    pub args: BTreeMap<String, String>,
}

fn finding(code: &str, level: Level, args: &[(&str, String)]) -> Finding {
    Finding {
        code: code.into(),
        level,
        args: args
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect(),
    }
}

/// One listen: a baud rate on a serial port, or the whole UDP/TCP window.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub baud: Option<u32>,
    pub ms: u64,
    pub protocol: Protocol,
    pub bytes: usize,
    /// Frames that decoded (any protocol).
    pub frames: u32,
    /// We sent a HEARTBEAT and an MSP request to wake it up.
    pub poked: bool,
}

/// A UDP sender and how many packets it sent.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sender {
    pub addr: String,
    pub packets: u32,
}

/// What a SiK radio on the port said.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SikSeen {
    pub baud: u32,
    pub banner: String,
    pub netid: Option<i64>,
    /// The radio on the drone answered.
    pub remote: bool,
    pub rssi: Option<u8>,
    pub remote_rssi: Option<u8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub target: Target,
    pub device: Option<Device>,
    /// Ports on this computer, when the one asked for wasn't there.
    pub ports: Vec<String>,
    pub attempts: Vec<Attempt>,
    pub findings: Vec<Finding>,
    /// A link URL that should work, when one was found.
    pub connect: Option<String>,
    /// The decoded traffic of the attempt that worked best.
    pub traffic: Option<Sniff>,
    pub senders: Vec<Sender>,
    /// This computer's address on the network, for "send to" settings.
    pub local_ip: Option<String>,
    pub sik: Option<SikSeen>,
    pub took_ms: u64,
    pub cancelled: bool,
}

impl Report {
    pub fn new(target: &Target) -> Self {
        Report {
            target: target.clone(),
            device: None,
            ports: Vec::new(),
            attempts: Vec::new(),
            findings: Vec::new(),
            connect: None,
            traffic: None,
            senders: Vec::new(),
            local_ip: None,
            sik: None,
            took_ms: 0,
            cancelled: false,
        }
    }

    /// The worst level found.
    pub fn level(&self) -> Level {
        self.findings
            .iter()
            .map(|f| f.level)
            .max_by_key(|l| *l as u8)
            .unwrap_or(Level::Info)
    }

    pub fn has(&self, code: &str) -> bool {
        self.findings.iter().any(|f| f.code == code)
    }

    /// A report that only says MavCraft holds the port itself.
    pub fn held(target: &Target, url: &str) -> Self {
        let mut r = Report::new(target);
        r.findings.push(finding(
            "usedByMavcraft",
            Level::Warn,
            &[("link", url.into())],
        ));
        r
    }
}

/// Where the doctor is, for the UI's progress line.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub step: &'static str,
    pub baud: Option<u32>,
}

#[derive(Clone)]
pub struct Options {
    /// Our MAVLink system ID (another GCS or a vehicle using it clashes).
    pub gcs_sysid: u8,
    /// Our signing key, to check signed messages with.
    pub key: Option<[u8; 32]>,
    /// With a key: whether our links take unsigned messages too.
    pub allow_unsigned: bool,
    pub cancel: Arc<AtomicBool>,
    /// How long to listen at each baud rate, and once MAVLink is heard.
    pub dwell: Duration,
    pub long: Duration,
    /// When to send the wake-up HEARTBEAT and MSP request.
    pub poke_after: Duration,
    pub udp_listen: Duration,
    pub tcp_timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            gcs_sysid: crate::gcs::our_sysid(),
            key: crate::signing::key(),
            allow_unsigned: crate::signing::allows_unsigned(),
            cancel: Arc::new(AtomicBool::new(false)),
            dwell: Duration::from_millis(1300),
            long: Duration::from_millis(3000),
            poke_after: Duration::from_millis(500),
            udp_listen: Duration::from_millis(4000),
            tcp_timeout: Duration::from_millis(3000),
        }
    }
}

/// Rates to try after the one asked for: radios, flight controllers, GPS.
pub const BAUDS: &[u32] = &[
    57600, 115200, 921600, 460800, 230400, 38400, 19200, 9600, 500000, 1500000,
];

fn baud_order(first: Option<u32>) -> Vec<u32> {
    let mut v: Vec<u32> = first.into_iter().collect();
    for b in BAUDS {
        if !v.contains(b) {
            v.push(*b);
        }
    }
    v
}

/// Run the checks. `progress` is called as each step starts.
pub fn run(target: &Target, opt: &Options, progress: &mut dyn FnMut(Progress)) -> Report {
    let start = Instant::now();
    let mut r = match target {
        Target::Serial { port, baud } => serial(target, port, *baud, opt, progress),
        Target::Udp { port } => udp_in(target, *port, opt, progress),
        Target::Tcp { host, port } => tcp(target, host, *port, opt, progress),
        Target::Udpout { host, port } => udp_out(target, host, *port, opt, progress),
    };
    r.cancelled = opt.cancel.load(Ordering::Relaxed);
    r.took_ms = start.elapsed().as_millis() as u64;
    r
}

// ------------------------------------------------------------ listening

struct Listened {
    bytes: Vec<u8>,
    poked: bool,
    ms: u64,
    /// The other end closed (TCP).
    closed: bool,
}

const MAX_BYTES: usize = 256 * 1024;

/// Read for up to `opt.dwell` (`opt.long` once MAVLink is heard), waking the
/// other end with a HEARTBEAT and an MSP request if nothing decodes by then.
fn listen(io: &mut dyn Port, opt: &Options) -> io::Result<Listened> {
    let t0 = io.now_ms();
    let mut acc = Vec::new();
    let mut buf = [0u8; 4096];
    let mut poked = false;
    let mut until = opt.dwell.as_millis() as u64;
    let mut checked_at = 0;
    let mut closed = false;
    loop {
        let el = io.now_ms() - t0;
        if el >= until || opt.cancel.load(Ordering::Relaxed) || acc.len() >= MAX_BYTES {
            break;
        }
        if !poked && el >= opt.poke_after.as_millis() as u64 && !sniff(&acc, None).decoded() {
            let mut p = sniff::gcs_heartbeat(opt.gcs_sysid, 0);
            p.extend(crate::msp::codec::encode_v1(2, &[]));
            io.write_all(&p)?;
            poked = true;
        }
        let left = Duration::from_millis((until - el).min(100));
        match io.read(&mut buf, left) {
            Ok(n) => acc.extend_from_slice(&buf[..n]),
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                closed = true;
                break;
            }
            Err(e) => return Err(e),
        }
        // Look at what came in a few times a second, not on every read.
        if el >= checked_at + 250 {
            checked_at = el;
            let s = sniff(&acc, None);
            match s.protocol() {
                // MAVLink: stay a little longer for every sender and the signing.
                Protocol::Mavlink => until = until.max(opt.long.as_millis() as u64),
                // One good MAVLink frame: a vehicle sending only a heartbeat
                // a second needs longer for the next one.
                _ if s.mav_v1 + s.mav_v2 > 0 => until = until.max(opt.long.as_millis() as u64),
                Protocol::Msp | Protocol::Nmea | Protocol::Ubx | Protocol::Crsf if el >= 600 => {
                    break
                }
                _ => {}
            }
        }
    }
    Ok(Listened {
        bytes: acc,
        poked,
        ms: io.now_ms() - t0,
        closed,
    })
}

fn attempt(baud: Option<u32>, l: &Listened, s: &Sniff) -> Attempt {
    Attempt {
        baud,
        ms: l.ms,
        protocol: s.protocol(),
        bytes: s.bytes,
        frames: s.mav_frames() + s.msp + s.nmea + s.ubx + s.crsf,
        poked: l.poked,
    }
}

/// The error a connected UDP socket reads after the far end answered with
/// ICMP port unreachable. Linux and macOS give ConnectionRefused; Windows
/// gives WSAECONNRESET, which Rust names ConnectionReset.
fn nothing_listens(kind: io::ErrorKind) -> bool {
    matches!(
        kind,
        io::ErrorKind::ConnectionRefused | io::ErrorKind::ConnectionReset
    )
}

// ------------------------------------------------------------ serial

fn open_error(e: &serialport::Error, port: &str, listed: bool) -> Finding {
    classify_open_error(
        &e.to_string(),
        e.kind() == serialport::ErrorKind::NoDevice,
        cfg!(windows),
        listed,
        port,
    )
}

/// Names why a port didn't open from the system's error text. Windows says
/// "Access is denied" for a port another program holds. That text is in the
/// user's language, and serialport files access denied under `NoDevice` like
/// a missing port, so on Windows a port the system still lists that fails
/// with `NoDevice` is held by another program, whatever the text says.
fn classify_open_error(
    msg: &str,
    no_device: bool,
    windows: bool,
    listed: bool,
    port: &str,
) -> Finding {
    let low = msg.to_ascii_lowercase();
    let a = [("port", port.to_string()), ("detail", msg.to_string())];
    if low.contains("busy")
        || (windows && low.contains("denied"))
        || (windows && no_device && listed)
        || low.contains("in use")
    {
        finding("portBusy", Level::Error, &a)
    } else if low.contains("permission") || low.contains("denied") {
        finding("permissionDenied", Level::Error, &a)
    } else if no_device
        || low.contains("no such file")
        || low.contains("cannot find")
        || low.contains("not found")
    {
        finding("portMissing", Level::Error, &a)
    } else {
        finding("openFailed", Level::Error, &a)
    }
}

/// Windows port names ignore case ("com5" opens COM5); others don't.
fn same_port(listed: &str, typed: &str, windows: bool) -> bool {
    if windows {
        listed.eq_ignore_ascii_case(typed)
    } else {
        listed == typed
    }
}

fn os() -> String {
    std::env::consts::OS.to_string()
}

fn serial(
    target: &Target,
    port: &str,
    baud: Option<u32>,
    opt: &Options,
    progress: &mut dyn FnMut(Progress),
) -> Report {
    let mut r = Report::new(target);
    progress(Progress {
        step: "open",
        baud: None,
    });
    // A port the system doesn't list (a virtual port, a /dev/serial/by-id
    // link) is still tried: only failing to open it says it is missing.
    let (device, names) = find_device(port);
    let device = device.unwrap_or_else(|| classify(port, None, false));
    r.device = Some(device.clone());
    if device.kind == DeviceKind::Bootloader {
        r.findings.push(finding(
            "inBootloader",
            Level::Warn,
            &[("product", device.product.clone())],
        ));
        return r;
    }
    let first = baud.unwrap_or(if device.kind == DeviceKind::Adapter {
        57600
    } else {
        115200
    });
    let io = match serialport::new(port, first)
        .timeout(Duration::from_millis(100))
        .open()
    {
        Ok(p) => SerialIo::from_port(p, first),
        Err(e) => {
            let listed = names.iter().any(|n| same_port(n, port, cfg!(windows)));
            let mut f = open_error(&e, port, listed);
            if f.code == "portMissing" {
                r.ports = names;
                if r.ports.is_empty() {
                    f.code = "noPorts".into();
                }
            }
            f.args.insert("os".into(), os());
            r.findings.push(f);
            r.device = None;
            return r;
        }
    };
    diagnose_serial(&mut r, Box::new(io), &device, baud, opt, progress);
    r
}

/// The serial checks on an open port (a real one, or a fake in tests).
pub fn diagnose_serial(
    r: &mut Report,
    mut io: Box<dyn Port>,
    device: &Device,
    baud: Option<u32>,
    opt: &Options,
    progress: &mut dyn FnMut(Progress),
) {
    let port = device.name.clone();
    let mut bauds = baud_order(Some(baud.unwrap_or(io.baud())));
    if device.kind.any_baud() {
        bauds.truncate(1);
    }
    let radio_like = device.kind == DeviceKind::Adapter;
    let mut sik_tried = 0;
    let mut best: Option<(u32, Sniff)> = None;
    let mut heard_bytes = Vec::new();
    for b in bauds {
        if opt.cancel.load(Ordering::Relaxed) {
            break;
        }
        progress(Progress {
            step: "baud",
            baud: Some(b),
        });
        if io.set_baud(b).is_err() {
            continue;
        }
        let _ = io.clear_input();
        let l = match listen(io.as_mut(), opt) {
            Ok(l) => l,
            Err(e) => {
                r.findings.push(finding(
                    "readFailed",
                    Level::Error,
                    &[("port", port.clone()), ("detail", e.to_string())],
                ));
                return;
            }
        };
        let s = sniff(&l.bytes, opt.key.as_ref());
        r.attempts.push(attempt(Some(b), &l, &s));
        if s.bytes > 0 {
            heard_bytes.push(b);
        }
        if s.decoded() {
            best = Some((b, s));
            break;
        }
        // A quiet USB-serial adapter may be a SiK radio that hears no drone.
        if radio_like
            && s.bytes == 0
            && sik_tried < crate::sik::at::BAUDS.len()
            && (crate::sik::at::BAUDS.contains(&b) || Some(b) == baud)
        {
            sik_tried += 1;
            progress(Progress {
                step: "sik",
                baud: Some(b),
            });
            let (back, seen) = ask_sik(io);
            io = back;
            if let Some(seen) = seen {
                r.sik = Some(seen);
                break;
            }
        }
    }
    match best {
        Some((b, s)) => {
            explain_traffic(r, &s, opt);
            let proto = s.protocol();
            if let (Some(asked), false) = (baud, device.kind.any_baud()) {
                if asked != b {
                    r.findings.push(finding(
                        "wrongBaud",
                        Level::Warn,
                        &[("asked", asked.to_string()), ("found", b.to_string())],
                    ));
                }
            }
            r.connect = match proto {
                Protocol::Mavlink => Some(format!("serial:{port}:{b}")),
                Protocol::Msp => Some(format!("msp:serial:{port}:{b}")),
                _ => None,
            };
            add_baud_arg(r, b);
            r.traffic = Some(s);
        }
        None if r.cancelled_by(opt) => {}
        None => {
            if let Some(sik) = r.sik.clone() {
                let a = [
                    ("baud", sik.baud.to_string()),
                    ("banner", sik.banner.clone()),
                    (
                        "netid",
                        sik.netid.map(|n| n.to_string()).unwrap_or_default(),
                    ),
                ];
                r.findings.push(if sik.remote {
                    finding("sikNoData", Level::Error, &a)
                } else {
                    finding("sikNoRemote", Level::Error, &a)
                });
            } else if !heard_bytes.is_empty() {
                let list = heard_bytes
                    .iter()
                    .map(u32::to_string)
                    .collect::<Vec<_>>()
                    .join(", ");
                r.findings
                    .push(finding("noProtocol", Level::Error, &[("bauds", list)]));
            } else {
                let code = match device.kind {
                    DeviceKind::Autopilot | DeviceKind::StmVcp => "silentUsb",
                    DeviceKind::Adapter => "silentUart",
                    DeviceKind::Gps => "silentGps",
                    _ => "silent",
                };
                r.findings
                    .push(finding(code, Level::Error, &[("port", port.clone())]));
            }
        }
    }
    match device.kind {
        DeviceKind::Gps => r.findings.push(finding("deviceGps", Level::Info, &[])),
        DeviceKind::Esp => r.findings.push(finding("deviceEsp", Level::Info, &[])),
        DeviceKind::Bluetooth => r
            .findings
            .push(finding("deviceBluetooth", Level::Info, &[])),
        _ => {}
    }
}

impl Report {
    fn cancelled_by(&self, opt: &Options) -> bool {
        opt.cancel.load(Ordering::Relaxed)
    }
}

fn add_baud_arg(r: &mut Report, b: u32) {
    for f in &mut r.findings {
        f.args.entry("baud".into()).or_insert_with(|| b.to_string());
    }
}

/// Ask a quiet port whether it is a SiK radio. Gives the port back.
fn ask_sik(io: Box<dyn Port>) -> (Box<dyn Port>, Option<SikSeen>) {
    let baud = io.baud();
    let mut s = Session::new(io);
    if s.enter().is_err() {
        return (s.into_port(), None);
    }
    let local = s.info(crate::sik::Side::Local).ok();
    let remote = s.remote_present();
    let report = s.link_report().ok().flatten();
    let _ = s.exit();
    let seen = SikSeen {
        baud,
        banner: local.as_ref().map(|l| l.banner.clone()).unwrap_or_default(),
        netid: local.as_ref().and_then(|l| l.get("NETID")),
        remote,
        rssi: report.map(|r| r.rssi),
        remote_rssi: report.filter(|_| remote).map(|r| r.remrssi),
    };
    (s.into_port(), Some(seen))
}

// ------------------------------------------------------------ what it means

/// Findings for decoded traffic, any transport.
fn explain_traffic(r: &mut Report, s: &Sniff, opt: &Options) {
    match s.protocol() {
        Protocol::Mavlink => explain_mavlink(r, s, opt),
        Protocol::Msp => r.findings.push(finding(
            "isMsp",
            Level::Ok,
            &[("variant", s.msp_variant.clone().unwrap_or_default())],
        )),
        Protocol::Nmea => r.findings.push(finding(
            "isNmea",
            Level::Warn,
            &[("kinds", s.nmea_kinds.join(", "))],
        )),
        Protocol::Ubx => r.findings.push(finding("isUbx", Level::Warn, &[])),
        Protocol::Crsf => r.findings.push(finding("isCrsf", Level::Warn, &[])),
        Protocol::Text => r.findings.push(finding(
            "isText",
            Level::Warn,
            &[("sample", s.text.clone().unwrap_or_default())],
        )),
        Protocol::Unknown | Protocol::Silent => {}
    }
}

fn ids(v: &[u8]) -> String {
    v.iter().map(u8::to_string).collect::<Vec<_>>().join(", ")
}

/// MAV_AUTOPILOT_PX4.
const PX4: u8 = 12;

fn explain_mavlink(r: &mut Report, s: &Sniff, opt: &Options) {
    let vehicles: Vec<_> = s.vehicles().collect();
    // Signing first: with the wrong key or none, nothing else gets through.
    if s.mav_signed > 0 {
        let a = [("signed", s.mav_signed.to_string())];
        r.findings.push(if opt.key.is_none() {
            finding("signedNoKey", Level::Error, &a)
        } else if s.mav_signed_ok < s.mav_signed {
            // Any frame that fails: a vehicle on another key is dropped,
            // even when another one here matches.
            finding("signedWrongKey", Level::Error, &a)
        } else {
            finding("signedOk", Level::Info, &a)
        });
    }
    let unsigned = (s.mav_v1 + s.mav_v2).saturating_sub(s.mav_signed + s.mav_radio);
    if opt.key.is_some() && !opt.allow_unsigned && unsigned > 0 {
        r.findings.push(finding(
            "unsignedRejected",
            Level::Error,
            &[("unsigned", unsigned.to_string())],
        ));
    }
    if vehicles.is_empty() {
        let gcs: Vec<u8> = s
            .heartbeats
            .iter()
            .filter(|h| h.is_gcs())
            .map(|h| h.sysid)
            .collect();
        if !gcs.is_empty() && gcs.len() == s.heartbeats.len() {
            r.findings
                .push(finding("onlyGcs", Level::Error, &[("ids", ids(&gcs))]));
        } else {
            r.findings.push(finding(
                "noVehicleHeartbeat",
                Level::Error,
                &[(
                    "senders",
                    s.senders.keys().cloned().collect::<Vec<_>>().join(", "),
                )],
            ));
        }
    }
    for v in &vehicles {
        r.findings.push(finding(
            "vehicleFound",
            Level::Ok,
            &[
                ("sysid", v.sysid.to_string()),
                ("compid", v.compid.to_string()),
                ("type", v.mav_type.to_string()),
                ("autopilot", v.autopilot.to_string()),
            ],
        ));
    }
    let mut sysids: Vec<u8> = vehicles.iter().map(|v| v.sysid).collect();
    sysids.sort_unstable();
    sysids.dedup();
    if sysids.len() > 1 {
        r.findings.push(finding(
            "manyVehicles",
            Level::Info,
            &[("count", sysids.len().to_string()), ("ids", ids(&sysids))],
        ));
    }
    // Two kinds of vehicle on one ID, or one ID's numbering interleaving.
    let mut clash: Vec<u8> = Vec::new();
    for (i, a) in vehicles.iter().enumerate() {
        if vehicles[i + 1..]
            .iter()
            .any(|b| b.sysid == a.sysid && b.compid == a.compid)
        {
            clash.push(a.sysid);
        }
    }
    for id in &s.seq_clash {
        if let Some(sys) = id.split('/').next().and_then(|x| x.parse::<u8>().ok()) {
            if vehicles.iter().any(|v| v.sysid == sys) {
                clash.push(sys);
            }
        }
    }
    clash.sort_unstable();
    clash.dedup();
    if !clash.is_empty() {
        r.findings
            .push(finding("sysidClash", Level::Error, &[("ids", ids(&clash))]));
    }
    if vehicles.iter().any(|v| v.sysid == opt.gcs_sysid) {
        r.findings.push(finding(
            "sameIdAsGcs",
            Level::Error,
            &[("sysid", opt.gcs_sysid.to_string())],
        ));
    }
    if s.heartbeats
        .iter()
        .any(|h| h.is_gcs() && h.sysid == opt.gcs_sysid)
    {
        r.findings.push(finding(
            "otherGcsSameId",
            Level::Warn,
            &[("sysid", opt.gcs_sysid.to_string())],
        ));
    }
    let bad = s.mav_bad_crc;
    if bad >= 3 && bad * 10 > s.mav_v2 + bad {
        let pct = bad * 100 / (s.mav_v2 + bad);
        r.findings.push(finding(
            "badCrc",
            Level::Warn,
            &[("percent", pct.to_string())],
        ));
    }
    if s.seq_checked >= 10 && s.seq_repeat * 5 > s.seq_checked {
        r.findings.push(finding("duplicates", Level::Warn, &[]));
    }
    // A vehicle heard in MAVLink 1 only, whatever else is on the link (a
    // radio reports in its own version). PX4 can go over to MAVLink 2 once
    // it hears us; an ArduPilot port set to MAVLink 1 never does.
    let mut v1 = vehicles.iter().filter(|v| !v.v2).peekable();
    if v1.peek().is_some() {
        let stays = v1.any(|v| v.autopilot != PX4);
        let level = if stays { Level::Error } else { Level::Warn };
        r.findings.push(finding("mavlink1", level, &[]));
    }
}

// ------------------------------------------------------------ network

/// This computer's address on the network with the default route.
pub fn local_ip() -> Option<String> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    // Connecting a UDP socket sends nothing; it only picks the route.
    s.connect("192.0.2.1:9").ok()?;
    let ip = s.local_addr().ok()?.ip();
    (!ip.is_unspecified()).then(|| ip.to_string())
}

fn udp_in(target: &Target, port: u16, opt: &Options, progress: &mut dyn FnMut(Progress)) -> Report {
    let mut r = Report::new(target);
    r.local_ip = local_ip();
    progress(Progress {
        step: "listen",
        baud: None,
    });
    let sock = match UdpSocket::bind(("0.0.0.0", port)) {
        Ok(s) => s,
        Err(e) => {
            let code = match e.kind() {
                io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied => "udpBusy",
                _ => "openFailed",
            };
            r.findings.push(finding(
                code,
                Level::Error,
                &[("port", port.to_string()), ("detail", e.to_string())],
            ));
            return r;
        }
    };
    let t0 = Instant::now();
    let mut acc = Vec::new();
    let mut senders: BTreeMap<SocketAddr, u32> = BTreeMap::new();
    let mut buf = [0u8; 65536];
    let mut checked = Duration::ZERO;
    while t0.elapsed() < opt.udp_listen && !opt.cancel.load(Ordering::Relaxed) {
        let _ = sock.set_read_timeout(Some(Duration::from_millis(100)));
        if let Ok((n, from)) = sock.recv_from(&mut buf) {
            if acc.len() < MAX_BYTES {
                acc.extend_from_slice(&buf[..n]);
            }
            *senders.entry(from).or_default() += 1;
        }
        // A vehicle heard for a while is enough.
        let el = t0.elapsed();
        if el >= checked + Duration::from_millis(500) {
            checked = el;
            if el >= opt.long && sniff(&acc, None).vehicles().next().is_some() {
                break;
            }
        }
    }
    let l = Listened {
        bytes: acc,
        poked: false,
        ms: t0.elapsed().as_millis() as u64,
        closed: false,
    };
    let s = sniff(&l.bytes, opt.key.as_ref());
    r.attempts.push(attempt(None, &l, &s));
    r.senders = senders
        .iter()
        .map(|(a, n)| Sender {
            addr: a.to_string(),
            packets: *n,
        })
        .collect();
    let ip = r.local_ip.clone().unwrap_or_default();
    if s.bytes == 0 {
        if !r.cancelled_by(opt) {
            r.findings.push(finding(
                "udpSilent",
                Level::Error,
                &[("port", port.to_string()), ("ip", ip)],
            ));
        }
        return r;
    }
    explain_traffic(&mut r, &s, opt);
    if !s.decoded() {
        r.findings.push(finding(
            "udpNotMavlink",
            Level::Error,
            &[("port", port.to_string())],
        ));
    }
    if s.protocol() == Protocol::Mavlink {
        r.connect = Some(format!("udpin:0.0.0.0:{port}"));
        if senders.len() > 1 {
            r.findings.push(finding(
                "manySenders",
                Level::Info,
                &[("count", senders.len().to_string())],
            ));
        }
    }
    r.traffic = Some(s);
    r
}

/// A TCP connection as a [`Port`]: EOF is an error, so the listen ends.
struct TcpPort {
    s: TcpStream,
    start: Instant,
}

impl Port for TcpPort {
    fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        io::Write::write_all(&mut self.s, data)
    }
    fn read(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
        self.s
            .set_read_timeout(Some(timeout.max(Duration::from_millis(1))))?;
        match io::Read::read(&mut self.s, buf) {
            Ok(0) => Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => Ok(n),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                Ok(0)
            }
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted
                ) =>
            {
                Err(io::ErrorKind::UnexpectedEof.into())
            }
            Err(e) => Err(e),
        }
    }
    fn set_baud(&mut self, _: u32) -> io::Result<()> {
        Ok(())
    }
    fn baud(&self) -> u32 {
        0
    }
    fn clear_input(&mut self) -> io::Result<()> {
        Ok(())
    }
    fn sleep(&mut self, d: Duration) {
        std::thread::sleep(d);
    }
    fn now_ms(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }
}

fn resolve(host: &str, port: u16) -> Option<SocketAddr> {
    (host, port)
        .to_socket_addrs()
        .ok()?
        .find(|a| a.is_ipv4())
        .or_else(|| (host, port).to_socket_addrs().ok()?.next())
}

fn tcp(
    target: &Target,
    host: &str,
    port: u16,
    opt: &Options,
    progress: &mut dyn FnMut(Progress),
) -> Report {
    let mut r = Report::new(target);
    progress(Progress {
        step: "connect",
        baud: None,
    });
    let hp = [("host", host.to_string()), ("port", port.to_string())];
    let Some(addr) = resolve(host, port) else {
        r.findings.push(finding("dnsFailed", Level::Error, &hp));
        return r;
    };
    let s = match TcpStream::connect_timeout(&addr, opt.tcp_timeout) {
        Ok(s) => s,
        Err(e) => {
            let code = match e.kind() {
                io::ErrorKind::ConnectionRefused => "tcpRefused",
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => "tcpTimeout",
                io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => "tcpTimeout",
                _ => "tcpFailed",
            };
            let mut f = finding(code, Level::Error, &hp);
            f.args.insert("detail".into(), e.to_string());
            r.findings.push(f);
            return r;
        }
    };
    let _ = s.set_nodelay(true);
    progress(Progress {
        step: "listen",
        baud: None,
    });
    let mut io = TcpPort {
        s,
        start: Instant::now(),
    };
    let mut o = opt.clone();
    o.dwell = opt.long;
    let l = match listen(&mut io, &o) {
        Ok(l) => l,
        Err(e) => {
            let mut f = finding("tcpFailed", Level::Error, &hp);
            f.args.insert("detail".into(), e.to_string());
            r.findings.push(f);
            return r;
        }
    };
    let s = sniff(&l.bytes, opt.key.as_ref());
    r.attempts.push(attempt(None, &l, &s));
    explain_traffic(&mut r, &s, opt);
    match s.protocol() {
        Protocol::Mavlink => r.connect = Some(format!("tcpout:{host}:{port}")),
        Protocol::Msp => r.connect = Some(format!("msp:tcp:{host}:{port}")),
        Protocol::Silent if l.closed => r.findings.push(finding("tcpClosed", Level::Error, &hp)),
        Protocol::Silent if !r.cancelled_by(opt) => {
            r.findings.push(finding("tcpSilent", Level::Error, &hp))
        }
        Protocol::Unknown => r.findings.push(finding(
            "noProtocol",
            Level::Error,
            &[("bauds", String::new())],
        )),
        _ => {}
    }
    r.traffic = Some(s);
    r
}

fn udp_out(
    target: &Target,
    host: &str,
    port: u16,
    opt: &Options,
    progress: &mut dyn FnMut(Progress),
) -> Report {
    let mut r = Report::new(target);
    let hp = [("host", host.to_string()), ("port", port.to_string())];
    progress(Progress {
        step: "connect",
        baud: None,
    });
    let Some(addr) = resolve(host, port) else {
        r.findings.push(finding("dnsFailed", Level::Error, &hp));
        return r;
    };
    let sock = match UdpSocket::bind(crate::link::any_port_for(&addr))
        .and_then(|s| s.connect(addr).map(|_| s))
    {
        Ok(s) => s,
        Err(e) => {
            let mut f = finding("openFailed", Level::Error, &hp);
            f.args.insert("detail".into(), e.to_string());
            r.findings.push(f);
            return r;
        }
    };
    progress(Progress {
        step: "listen",
        baud: None,
    });
    let t0 = Instant::now();
    let mut last_send: Option<Instant> = None;
    let mut acc = Vec::new();
    let mut refused = false;
    let mut buf = [0u8; 65536];
    let mut seq = 0u8;
    while t0.elapsed() < opt.udp_listen && !opt.cancel.load(Ordering::Relaxed) {
        if last_send.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
            let _ = sock.send(&sniff::gcs_heartbeat(opt.gcs_sysid, seq));
            seq = seq.wrapping_add(1);
            last_send = Some(Instant::now());
        }
        let _ = sock.set_read_timeout(Some(Duration::from_millis(100)));
        match sock.recv(&mut buf) {
            Ok(n) => acc.extend_from_slice(&buf[..n]),
            Err(e) if nothing_listens(e.kind()) => {
                refused = true;
                break;
            }
            Err(_) => {}
        }
        if t0.elapsed() >= opt.long && sniff(&acc, None).vehicles().next().is_some() {
            break;
        }
    }
    let l = Listened {
        bytes: acc,
        poked: true,
        ms: t0.elapsed().as_millis() as u64,
        closed: false,
    };
    let s = sniff(&l.bytes, opt.key.as_ref());
    r.attempts.push(attempt(None, &l, &s));
    explain_traffic(&mut r, &s, opt);
    if s.protocol() == Protocol::Mavlink {
        r.connect = Some(format!("udpout:{host}:{port}"));
    } else if refused {
        r.findings.push(finding("udpoutRefused", Level::Error, &hp));
    } else if s.bytes == 0 && !r.cancelled_by(opt) {
        r.findings.push(finding("udpoutSilent", Level::Error, &hp));
    } else if !s.decoded() && s.bytes > 0 {
        r.findings.push(finding(
            "noProtocol",
            Level::Error,
            &[("bauds", String::new())],
        ));
    }
    r.traffic = Some(s);
    r
}

#[cfg(test)]
mod tests;
