//! Driver plugins (`kind = "driver"`): WebAssembly from a plugin that reads
//! one device and publishes named values. The runtime and its limits are in
//! `mavcraft_plugins::driver`; this is the app's side:
//!
//! - the port the pilot assigns on the plugin's page (a serial port, a UDP
//!   socket or a TCP connection), saved in `<app data>/plugins/drivers.json`
//!   with whether it should run;
//! - a thread per running driver: it opens that port, loads the module and
//!   feeds it what the port sends; what it writes goes back to that port
//!   only. It never gets MAVLink, the vehicle, files or another socket;
//! - a supervisor that starts drivers that should run and may, stops them
//!   the moment they may not (plugin off, blocked, "All plugins off", safe
//!   start, an unverified sideload while a real drone is connected), and
//!   retries a failed driver at most `driver::MAX_RETRIES` times before it
//!   stays stopped with its error on its page;
//! - its values: to the plugin page (`plugin-driver-values` events) and to
//!   gadgets and Status as `PLUGIN#<plugin id>/<value id>` in the raw field
//!   catalog (`mav_fields`, `mav_values`).
//!
//! Desktop only.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mavcraft_plugins::driver::{self, Driver, DriverError, Output, Port, Value};
use mavcraft_plugins::manifest::{Manifest, PortKind, BAUD_RANGE};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::{io_err, CmdResult};

/// Name prefix of driver values in the raw field catalog.
pub const KEY_PREFIX: &str = "PLUGIN#";
/// A value not heard for this long is shown as missing.
const STALE: Duration = Duration::from_secs(10);
/// How often the supervisor looks.
const EVERY: Duration = Duration::from_millis(250);
/// A session that ran this long without failing starts the retry count again.
const HEALTHY: Duration = Duration::from_secs(60);
const READ_WAIT: Duration = Duration::from_millis(50);
const WRITE_WAIT: Duration = Duration::from_secs(2);
const LOG_LINES: usize = 20;

/// The port the pilot assigned to a driver, and whether it should run.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Assignment {
    /// Serial: the port name (`/dev/ttyUSB0`, `COM3`). UDP: a local port to
    /// listen on (`14600`) or the device's `host:port`. TCP: `host:port`.
    #[serde(default)]
    pub address: String,
    /// Serial speed; none: the manifest's, else 115200.
    #[serde(default)]
    pub baud: Option<u32>,
    /// Started by the pilot (and not stopped since).
    #[serde(default)]
    pub on: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Stopped,
    Starting,
    Running,
    /// Stopped with an error; starts again after a pause.
    Retrying,
    /// Stopped with an error after its last retry; Start tries again.
    Failed,
    /// Should run but may not now (`held` says why).
    Held,
}

/// What the plugin page shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub id: String,
    pub state: State,
    pub assignment: Assignment,
    pub error: Option<String>,
    /// Why it is held: off, notDriver, notGranted, unverified, noPort,
    /// portInUse, desktop.
    pub held: Option<&'static str>,
    /// Failed sessions in a row.
    pub attempts: u32,
    /// When it tries again (ms from now), while retrying.
    pub retry_ms: Option<u64>,
    /// Values published per second.
    pub rate: f32,
    pub values: BTreeMap<String, Value>,
    pub logs: Vec<String>,
}

struct Worker {
    stop: Arc<AtomicBool>,
    /// Set by the thread when it ends.
    done: Arc<Mutex<Option<Result<(), String>>>>,
    started: Instant,
    /// The installed copy it runs: an update or rollback starts it again.
    version: String,
    dir: PathBuf,
}

#[derive(Default)]
struct Slot {
    assignment: Assignment,
    state: Option<State>,
    error: Option<String>,
    held: Option<&'static str>,
    attempts: u32,
    next_try: Option<Instant>,
    worker: Option<Worker>,
    values: BTreeMap<String, (Value, Instant)>,
    logs: VecDeque<String>,
    /// Counts log lines, so the page hears of new ones once the list is full.
    log_rev: u64,
    /// Fresh values and the rate the last values event carried.
    sent: (usize, f32),
    rate: f32,
    published: u32,
    window: Option<Instant>,
    /// Values changed since the last event.
    dirty: bool,
}

impl Slot {
    fn status(&self, id: &str) -> Status {
        let now = Instant::now();
        Status {
            id: id.to_string(),
            state: self.state.unwrap_or(State::Stopped),
            assignment: self.assignment.clone(),
            error: self.error.clone(),
            held: self.held,
            attempts: self.attempts,
            retry_ms: self
                .next_try
                .filter(|_| self.state == Some(State::Retrying))
                .map(|t| t.saturating_duration_since(now).as_millis() as u64),
            rate: self.rate,
            values: self
                .values
                .iter()
                .filter(|(_, (_, at))| now.duration_since(*at) < STALE)
                .map(|(k, (v, _))| (k.clone(), v.clone()))
                .collect(),
            logs: self.logs.iter().cloned().collect(),
        }
    }

    /// What the page needs to redraw for (not the values).
    fn signature(&self) -> String {
        format!(
            "{:?}|{:?}|{:?}|{}|{:?}|{}",
            self.state, self.error, self.held, self.attempts, self.assignment, self.log_rev
        )
    }
}

struct Drivers {
    slots: Mutex<HashMap<String, Slot>>,
    file: PathBuf,
    app: AppHandle,
}

static DRIVERS: OnceLock<Drivers> = OnceLock::new();

fn drivers() -> CmdResult<&'static Drivers> {
    DRIVERS
        .get()
        .ok_or_else(|| io_err("drivers run on desktop only"))
}

/// Load the saved assignments and start the supervisor (desktop only).
pub fn init(app: &AppHandle) {
    if cfg!(mobile) {
        return;
    }
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let file = dir.join("plugins").join("drivers.json");
    let saved: BTreeMap<String, Assignment> = std::fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let slots = saved
        .into_iter()
        .filter(|(id, _)| mavcraft_plugins::manifest::valid_id(id))
        .map(|(id, assignment)| {
            (
                id,
                Slot {
                    assignment,
                    ..Slot::default()
                },
            )
        })
        .collect();
    if DRIVERS
        .set(Drivers {
            slots: Mutex::new(slots),
            file,
            app: app.clone(),
        })
        .is_err()
    {
        return;
    }
    crate::diag::supervised("plugin drivers", || {
        let mut shown: HashMap<String, String> = HashMap::new();
        loop {
            if let Some(d) = DRIVERS.get() {
                supervise(d, &mut shown);
            }
            std::thread::sleep(EVERY);
        }
    });
}

fn save(d: &Drivers, slots: &HashMap<String, Slot>) {
    let map: BTreeMap<&String, &Assignment> =
        slots.iter().map(|(k, s)| (k, &s.assignment)).collect();
    if let Some(p) = d.file.parent() {
        let _ = std::fs::create_dir_all(p);
    }
    match serde_json::to_vec_pretty(&map) {
        Ok(b) => {
            let tmp = d.file.with_extension("json.tmp");
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, &d.file);
            }
        }
        Err(e) => log::warn!("drivers.json: {e}"),
    }
}

/// A removed plugin's port assignment goes with it.
pub fn forget(id: &str) {
    let Some(d) = DRIVERS.get() else { return };
    let gone = {
        let mut slots = d.slots.lock().unwrap();
        let Some(s) = slots.remove(id) else { return };
        if let Some(w) = &s.worker {
            w.stop.store(true, Ordering::Relaxed);
        }
        save(d, &slots);
        // What the windows hear last: stopped, nothing assigned, no values.
        Slot::default().status(id)
    };
    let _ = d.app.emit("plugin-driver", &gone);
    let _ = d.app.emit(
        "plugin-driver-values",
        serde_json::json!({ "id": id, "values": {}, "rate": 0.0 }),
    );
}

/// Where a driver's port goes, as opened.
#[derive(Debug, Clone, PartialEq)]
enum Target {
    Serial(String),
    /// A local UDP port to listen on.
    UdpListen(u16),
    /// A device at this address (UDP or TCP).
    Remote(SocketAddr),
}

/// An address as compared: IPv4-mapped IPv6 as IPv4, and every loopback or
/// unspecified address as one (they all reach this machine).
fn canon(a: SocketAddr) -> SocketAddr {
    let ip = match a.ip() {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        ip => ip,
    };
    let ip = if ip.is_loopback() || ip.is_unspecified() {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    } else {
        ip
    };
    SocketAddr::new(ip, a.port())
}

/// Every address `host:port` names (an IP literal without a lookup), canonical.
fn lookup(host: &str, port: u16) -> Vec<SocketAddr> {
    let h = host.trim().trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = h.parse::<IpAddr>() {
        return vec![canon(SocketAddr::new(ip, port))];
    }
    (h, port)
        .to_socket_addrs()
        .map(|it| it.map(canon).collect())
        .unwrap_or_default()
}

/// [`lookup`], remembered for a while: the supervisor looks four times a second.
fn lookup_cached(host: &str, port: u16) -> Vec<SocketAddr> {
    type Looked = HashMap<(String, u16), (Vec<SocketAddr>, Instant)>;
    static CACHE: Mutex<Option<Looked>> = Mutex::new(None);
    const KEEP: Duration = Duration::from_secs(30);
    let key = (host.trim().to_ascii_lowercase(), port);
    if let Some((v, at)) = CACHE.lock().unwrap().as_ref().and_then(|c| c.get(&key)) {
        if at.elapsed() < KEEP {
            return v.clone();
        }
    }
    let v = lookup(host, port);
    let mut c = CACHE.lock().unwrap();
    let c = c.get_or_insert_with(HashMap::new);
    if c.len() > 256 {
        c.clear();
    }
    c.insert(key, (v.clone(), Instant::now()));
    v
}

fn split_host_port(a: &str) -> Option<(&str, u16)> {
    let (h, p) = a.trim().rsplit_once(':')?;
    Some((h, p.parse().ok()?))
}

/// The driver's port: the serial port, the local UDP port, or every address
/// its `host:port` names.
fn targets(
    kind: PortKind,
    address: &str,
    lookup: &dyn Fn(&str, u16) -> Vec<SocketAddr>,
) -> Vec<Target> {
    let address = address.trim();
    match kind {
        PortKind::Serial => vec![Target::Serial(address.to_string())],
        PortKind::Udp | PortKind::Tcp => {
            if kind == PortKind::Udp {
                if let Ok(port) = address.trim_start_matches(':').parse::<u16>() {
                    return vec![Target::UdpListen(port)];
                }
            }
            split_host_port(address)
                .map(|(h, p)| lookup(h, p).into_iter().map(Target::Remote).collect())
                .unwrap_or_default()
        }
    }
}

/// Whether a driver port is held by, or reaches, a vehicle: the same serial
/// port as a link (MAVLink or MSP), the same local UDP port as a listening
/// link, or an address a link sends to or a vehicle was heard from
/// (`peers`), compared after lookup so other spellings of it count too.
fn clashes(
    targets: &[Target],
    urls: &[String],
    peers: &[SocketAddr],
    lookup: &dyn Fn(&str, u16) -> Vec<SocketAddr>,
) -> bool {
    use mavcraft_core::link::LinkConfig;
    let links: Vec<LinkConfig> = urls
        .iter()
        .filter_map(|u| LinkConfig::parse(u).ok())
        .collect();
    let mut vehicles: Vec<SocketAddr> = peers.iter().copied().map(canon).collect();
    for l in &links {
        match l {
            LinkConfig::UdpOut { host, port }
            | LinkConfig::Tcp { host, port }
            | LinkConfig::MspTcp { host, port }
            // Our own listening port: a driver has no business there either.
            | LinkConfig::Udp { bind: host, port } => vehicles.extend(lookup(host, *port)),
            _ => {}
        }
    }
    targets.iter().any(|t| match t {
        Target::Serial(p) => links.iter().any(|l| l.serial_port() == Some(p.as_str())),
        Target::UdpListen(port) => links
            .iter()
            .any(|l| matches!(l, LinkConfig::Udp { port: p, .. } if p == port)),
        Target::Remote(a) => vehicles.contains(&canon(*a)),
    })
}

/// Whether the driver's port is one a vehicle link uses (a driver can't
/// have it: it would reach the vehicle without the command gate). Until
/// the app is set up nothing is known about the links: yes.
fn link_uses(app: &AppHandle, kind: PortKind, address: &str) -> bool {
    let Some(s) = app.try_state::<crate::AppState>() else {
        return true;
    };
    let t = targets(kind, address, &lookup_cached);
    clashes(
        &t,
        &s.gcs.link_urls(),
        &mavcraft_core::udp_hub::learned_peers(),
        &lookup_cached,
    )
}

/// Whether the driver may run now, with what it needs.
fn may_run(app: &AppHandle, id: &str, a: &Assignment) -> Result<(Manifest, PathBuf), &'static str> {
    let (m, dir) = crate::plugins::driver_may_run(id)?;
    if a.address.trim().is_empty() {
        return Err("noPort");
    }
    let port = m
        .driver
        .as_ref()
        .map(|d| d.port)
        .unwrap_or(PortKind::Serial);
    if link_uses(app, port, &a.address) {
        return Err("portInUse");
    }
    Ok((m, dir))
}

fn supervise(d: &'static Drivers, shown: &mut HashMap<String, String>) {
    let now = Instant::now();
    let ids: Vec<(String, Assignment)> = d
        .slots
        .lock()
        .unwrap()
        .iter()
        .map(|(k, s)| (k.clone(), s.assignment.clone()))
        .collect();
    // Checked without the lock: it reads the plugin store and the fleet.
    let allowed: HashMap<String, Result<(Manifest, PathBuf), &'static str>> = ids
        .iter()
        .map(|(id, a)| (id.clone(), may_run(&d.app, id, a)))
        .collect();
    let mut changed: Vec<Status> = Vec::new();
    let mut values: Vec<serde_json::Value> = Vec::new();
    {
        let mut slots = d.slots.lock().unwrap();
        for (id, s) in slots.iter_mut() {
            let ok = allowed.get(id);
            let may = ok.is_some_and(|r| r.is_ok());
            // A session ended.
            let ended = s
                .worker
                .as_ref()
                .and_then(|w| w.done.lock().unwrap().take().map(|r| (r, w.started)));
            if let Some((r, started)) = ended {
                s.worker = None;
                s.values.clear();
                s.rate = 0.0;
                s.dirty = true;
                match r {
                    Ok(()) => s.state = Some(State::Stopped),
                    Err(e) => {
                        log::warn!("plugin driver {id}: {e}");
                        if started.elapsed() >= HEALTHY {
                            s.attempts = 0;
                        }
                        s.attempts += 1;
                        s.error = Some(e);
                        match driver::retry_delay(s.attempts) {
                            Some(wait) if s.assignment.on => {
                                s.state = Some(State::Retrying);
                                s.next_try = Some(now + wait);
                            }
                            _ => {
                                s.state = Some(State::Failed);
                                s.next_try = None;
                            }
                        }
                    }
                }
            }
            // Stop what may no longer run, was stopped by the pilot, or was
            // updated or rolled back (it starts again with the new copy).
            if let Some(w) = &s.worker {
                let replaced =
                    matches!(ok, Some(Ok((m, dir))) if m.version != w.version || *dir != w.dir);
                if !s.assignment.on || !may || replaced {
                    w.stop.store(true, Ordering::Relaxed);
                }
            }
            if s.worker.is_none() {
                if !s.assignment.on {
                    if s.state != Some(State::Failed) {
                        s.state = Some(State::Stopped);
                    }
                    s.held = None;
                } else if let Some(Err(why)) = ok {
                    if s.state != Some(State::Failed) {
                        s.state = Some(State::Held);
                    }
                    s.held = Some(why);
                } else if let Some(Ok((m, dir))) = ok {
                    s.held = None;
                    // Checked for the assignment it had then: changed since
                    // (a new port), it is checked again at the next look.
                    let checked = ids.iter().find(|(k, _)| k == id).map(|(_, a)| a);
                    let same = checked == Some(&s.assignment);
                    let due = s.next_try.is_none_or(|t| now >= t);
                    if same && s.state != Some(State::Failed) && due {
                        s.next_try = None;
                        s.state = Some(State::Starting);
                        s.worker = Some(spawn(
                            id.clone(),
                            m.clone(),
                            dir.clone(),
                            s.assignment.clone(),
                        ));
                    }
                }
            }
            // Values per second, over the last second.
            let w = s.window.get_or_insert(now);
            if now.duration_since(*w) >= Duration::from_secs(1) {
                s.rate = s.published as f32 / now.duration_since(*w).as_secs_f32();
                s.published = 0;
                *w = now;
            }
            // Values going stale or the rate changing also reach the windows.
            let fresh = s
                .values
                .values()
                .filter(|(_, at)| now.duration_since(*at) < STALE)
                .count();
            if (fresh, s.rate) != s.sent {
                s.dirty = true;
            }
            let sig = s.signature();
            if shown.get(id) != Some(&sig) {
                shown.insert(id.clone(), sig);
                changed.push(s.status(id));
            }
            if s.dirty {
                s.dirty = false;
                s.sent = (fresh, s.rate);
                let st = s.status(id);
                values.push(serde_json::json!({ "id": id, "values": st.values, "rate": st.rate }));
            }
        }
    }
    for st in changed {
        let _ = d.app.emit("plugin-driver", st);
    }
    for v in values {
        let _ = d.app.emit("plugin-driver-values", v);
    }
}

/// Start a session on its own thread.
fn spawn(id: String, m: Manifest, dir: PathBuf, a: Assignment) -> Worker {
    let stop = Arc::new(AtomicBool::new(false));
    let done: Arc<Mutex<Option<Result<(), String>>>> = Arc::new(Mutex::new(None));
    let w = Worker {
        stop: stop.clone(),
        done: done.clone(),
        started: Instant::now(),
        version: m.version.clone(),
        dir: dir.clone(),
    };
    let name = format!("driver {id}");
    let thread_done = done.clone();
    let spawned = std::thread::Builder::new().name(name).spawn(move || {
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            session(&id, &m, &dir, &a, &stop)
        }))
        .unwrap_or_else(|_| Err("the driver host stopped unexpectedly".into()));
        *thread_done.lock().unwrap() = Some(r);
    });
    if let Err(e) = spawned {
        *done.lock().unwrap() = Some(Err(e.to_string()));
    }
    w
}

fn session(
    id: &str,
    m: &Manifest,
    dir: &std::path::Path,
    a: &Assignment,
    stop: &AtomicBool,
) -> Result<(), String> {
    let def = m.driver.as_ref().ok_or("no [driver]")?;
    let path = dir.join(&def.wasm);
    let inside = match (path.canonicalize(), dir.canonicalize()) {
        (Ok(f), Ok(d)) => f.starts_with(&d),
        _ => false,
    };
    if !inside {
        return Err(format!("{} isn't in the plugin", def.wasm));
    }
    let len = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if len > driver::MAX_WASM_BYTES {
        return Err(format!("{} is too big", def.wasm));
    }
    let wasm = std::fs::read(&path).map_err(|e| e.to_string())?;
    // Checked again here, looked up afresh, and what is opened is exactly
    // the address checked: not a vehicle link's.
    let app = DRIVERS
        .get()
        .map(|d| d.app.clone())
        .ok_or("the app isn't ready")?;
    let state = app
        .try_state::<crate::AppState>()
        .ok_or("the app isn't ready")?;
    let t = targets(def.port, &a.address, &lookup);
    let Some(first) = t.first() else {
        return Err(format!("{}: no such address", a.address));
    };
    if clashes(
        &t,
        &state.gcs.link_urls(),
        &mavcraft_core::udp_hub::learned_peers(),
        &lookup,
    ) {
        return Err(format!("{} is a vehicle link's", a.address));
    }
    let mut port = open(def.port, first, a.baud.or(def.baud).unwrap_or(115_200))?;
    let mut drv = Driver::new(&wasm, &def.values).map_err(|e| e.to_string())?;
    if let Some(d) = DRIVERS.get() {
        if let Some(s) = d.slots.lock().unwrap().get_mut(id) {
            s.state = Some(State::Running);
            s.error = None;
        }
    }
    log::info!("plugin driver {id} runs on {}", a.address);
    let mut publish = |o: Output| take(id, o);
    match driver::run(&mut drv, port.as_mut(), stop, &mut publish) {
        Ok(()) => Ok(()),
        Err(DriverError::Port(e)) => Err(format!("port {}: {e}", a.address)),
        Err(e) => Err(e.to_string()),
    }
}

/// What a driver published and logged.
fn take(id: &str, o: Output) {
    let Some(d) = DRIVERS.get() else { return };
    for l in &o.logs {
        log::info!("plugin driver {id}: {l}");
    }
    let mut slots = d.slots.lock().unwrap();
    let Some(s) = slots.get_mut(id) else { return };
    let now = Instant::now();
    for (k, v) in o.values {
        s.values.insert(k, (v, now));
    }
    s.published = s.published.saturating_add(o.published);
    for l in o.logs {
        if s.logs.len() >= LOG_LINES {
            s.logs.pop_front();
        }
        s.logs.push_back(l);
        s.log_rev += 1;
    }
    s.dirty = true;
}

// ------------------------------------------------------------------ ports

struct Serial(Box<dyn serialport::SerialPort>);

impl Port for Serial {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.0.read(buf) {
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => Ok(0),
            r => r,
        }
    }
    fn write(&mut self, data: &[u8]) -> std::io::Result<()> {
        self.0.write_all(data)
    }
}

struct Udp {
    sock: UdpSocket,
    /// Where writes go: the device (connected), or whoever sent last.
    peer: Option<SocketAddr>,
    connected: bool,
}

impl Port for Udp {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let r = if self.connected {
            self.sock.recv(buf)
        } else {
            self.sock.recv_from(buf).map(|(n, from)| {
                self.peer = Some(from);
                n
            })
        };
        match r {
            Err(e) if quiet(&e) => Ok(0),
            r => r,
        }
    }
    fn write(&mut self, data: &[u8]) -> std::io::Result<()> {
        if self.connected {
            self.sock.send(data).map(|_| ())
        } else if let Some(p) = self.peer {
            self.sock.send_to(data, p).map(|_| ())
        } else {
            // Nobody to answer yet: dropped, like a datagram nobody hears.
            Ok(())
        }
    }
}

struct Tcp(TcpStream);

impl Port for Tcp {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self.0.read(buf) {
            Ok(0) => Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "the device closed the connection",
            )),
            Err(e) if quiet(&e) => Ok(0),
            r => r,
        }
    }
    fn write(&mut self, data: &[u8]) -> std::io::Result<()> {
        self.0.write_all(data)
    }
}

fn quiet(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
    )
}

/// Open the one port of a driver, at the address that was checked.
fn open(kind: PortKind, target: &Target, baud: u32) -> Result<Box<dyn Port + Send>, String> {
    match (kind, target) {
        (PortKind::Serial, Target::Serial(name)) => serialport::new(name, baud)
            .timeout(READ_WAIT)
            .open()
            .map(|p| Box::new(Serial(p)) as Box<dyn Port + Send>)
            .map_err(|e| format!("{name}: {e}")),
        (PortKind::Udp, Target::UdpListen(port)) => {
            let sock =
                UdpSocket::bind(("0.0.0.0", *port)).map_err(|e| format!("UDP {port}: {e}"))?;
            udp(sock, false)
        }
        (PortKind::Udp, Target::Remote(to)) => {
            let any: SocketAddr = if to.is_ipv6() {
                "[::]:0".parse().unwrap()
            } else {
                "0.0.0.0:0".parse().unwrap()
            };
            let s = UdpSocket::bind(any).map_err(|e| e.to_string())?;
            s.connect(to).map_err(|e| format!("{to}: {e}"))?;
            udp(s, true)
        }
        (PortKind::Tcp, Target::Remote(to)) => {
            let s = TcpStream::connect_timeout(to, Duration::from_secs(5))
                .map_err(|e| format!("{to}: {e}"))?;
            s.set_read_timeout(Some(READ_WAIT))
                .map_err(|e| e.to_string())?;
            // A device that stops reading ends the session instead of
            // holding it (and Stop) forever.
            s.set_write_timeout(Some(WRITE_WAIT))
                .map_err(|e| e.to_string())?;
            let _ = s.set_nodelay(true);
            Ok(Box::new(Tcp(s)))
        }
        _ => Err("not an address for this port".into()),
    }
}

fn udp(sock: UdpSocket, connected: bool) -> Result<Box<dyn Port + Send>, String> {
    sock.set_read_timeout(Some(READ_WAIT))
        .map_err(|e| e.to_string())?;
    Ok(Box::new(Udp {
        sock,
        peer: None,
        connected,
    }))
}

/// Whether `address` is a sensible address for this kind of port.
fn check_address(kind: PortKind, address: &str) -> Result<(), String> {
    let a = address.trim();
    if a.is_empty() {
        return Ok(());
    }
    if a.len() > 200 || a.chars().any(|c| c.is_control()) {
        return Err("address too long".into());
    }
    let host_port = |a: &str| {
        a.rsplit_once(':')
            .is_some_and(|(h, p)| !h.is_empty() && p.parse::<u16>().is_ok_and(|p| p > 0))
    };
    let ok = match kind {
        PortKind::Serial => true,
        PortKind::Udp => {
            a.trim_start_matches(':')
                .parse::<u16>()
                .is_ok_and(|p| p > 0)
                || host_port(a)
        }
        PortKind::Tcp => host_port(a),
    };
    if ok {
        Ok(())
    } else {
        Err(match kind {
            PortKind::Udp => "give a local port (14600) or host:port".into(),
            _ => "give host:port".into(),
        })
    }
}

// ------------------------------------------------------------- the catalog

/// Driver values as raw fields for gadgets and Status:
/// `PLUGIN#<plugin id>/<value id>` with the field `value` (numbers only).
pub fn catalog() -> Vec<mavcraft_core::livefields::MsgFields> {
    let Some(d) = DRIVERS.get() else {
        return Vec::new();
    };
    let now = Instant::now();
    let slots = d.slots.lock().unwrap();
    let mut out = Vec::new();
    for (id, s) in slots.iter() {
        for (k, (v, at)) in &s.values {
            if let Value::Num(n) = v {
                let age = now.duration_since(*at);
                if age < STALE && n.is_finite() {
                    out.push(mavcraft_core::livefields::MsgFields {
                        name: format!("{KEY_PREFIX}{id}/{k}"),
                        id: 0,
                        hz: 0.0,
                        age_ms: age.as_millis() as u64,
                        fields: vec![("value".into(), *n)],
                    });
                }
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// The value of a `PLUGIN#<id>/<value>.value` key; None for other keys too.
pub fn value_of(key: &str) -> Option<f64> {
    let rest = key.strip_prefix(KEY_PREFIX)?.strip_suffix(".value")?;
    let (id, k) = rest.rsplit_once('/')?;
    let d = DRIVERS.get()?;
    let slots = d.slots.lock().unwrap();
    match slots.get(id)?.values.get(k)? {
        (Value::Num(n), at) if at.elapsed() < STALE && n.is_finite() => Some(*n),
        _ => None,
    }
}

// ---------------------------------------------------------------- commands

fn driver_manifest(id: &str) -> CmdResult<Manifest> {
    let m = crate::plugins::installed_manifest(id).ok_or_else(|| io_err("not installed"))?;
    if m.driver.is_none() {
        return Err(io_err("not a driver"));
    }
    Ok(m)
}

fn with_slot(id: &str, f: impl FnOnce(&mut Slot)) -> CmdResult<Status> {
    let d = drivers()?;
    let st = {
        let mut slots = d.slots.lock().unwrap();
        let s = slots.entry(id.to_string()).or_default();
        f(s);
        let st = s.status(id);
        save(d, &slots);
        st
    };
    Ok(st)
}

/// Every driver's state.
#[tauri::command]
pub async fn plugin_drivers_status() -> CmdResult<Vec<Status>> {
    let Some(d) = DRIVERS.get() else {
        return Ok(Vec::new());
    };
    let slots = d.slots.lock().unwrap();
    Ok(slots.iter().map(|(k, s)| s.status(k)).collect())
}

/// Assign the driver its port (and serial speed). A running driver starts
/// again on the new port.
#[tauri::command]
pub async fn plugin_driver_assign(
    id: String,
    address: String,
    baud: Option<u32>,
) -> CmdResult<Status> {
    let m = driver_manifest(&id)?;
    let kind = m
        .driver
        .as_ref()
        .map(|d| d.port)
        .unwrap_or(PortKind::Serial);
    check_address(kind, &address).map_err(io_err)?;
    if let Some(b) = baud {
        if kind != PortKind::Serial || !BAUD_RANGE.contains(&b) {
            return Err(io_err("not a serial speed"));
        }
    }
    with_slot(&id, |s| {
        s.assignment.address = address.trim().to_string();
        s.assignment.baud = baud;
        if let Some(w) = &s.worker {
            w.stop.store(true, Ordering::Relaxed);
        }
        s.attempts = 0;
        s.next_try = None;
        if s.state == Some(State::Failed) {
            s.state = Some(State::Stopped);
        }
    })
}

/// Start the driver (and keep it running across restarts of the app).
#[tauri::command]
pub async fn plugin_driver_start(id: String) -> CmdResult<Status> {
    driver_manifest(&id)?;
    with_slot(&id, |s| {
        s.assignment.on = true;
        s.attempts = 0;
        s.next_try = None;
        s.error = None;
        if s.state == Some(State::Failed) {
            s.state = Some(State::Stopped);
        }
    })
}

#[tauri::command]
pub async fn plugin_driver_stop(id: String) -> CmdResult<Status> {
    with_slot(&id, |s| {
        s.assignment.on = false;
        s.next_try = None;
        if let Some(w) = &s.worker {
            w.stop.store(true, Ordering::Relaxed);
        }
        if s.state == Some(State::Retrying) {
            s.state = Some(State::Stopped);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_fit_their_port() {
        assert!(check_address(PortKind::Serial, "/dev/ttyUSB0").is_ok());
        assert!(check_address(PortKind::Udp, "14600").is_ok());
        assert!(check_address(PortKind::Udp, ":14600").is_ok());
        assert!(check_address(PortKind::Udp, "192.168.1.20:5000").is_ok());
        assert!(check_address(PortKind::Tcp, "sonar.local:9000").is_ok());
        assert!(check_address(PortKind::Tcp, "").is_ok());
        for (k, a) in [
            (PortKind::Udp, "0"),
            (PortKind::Udp, "host"),
            (PortKind::Tcp, "9000"),
            (PortKind::Tcp, ":9000"),
            (PortKind::Tcp, "host:99999"),
        ] {
            assert!(check_address(k, a).is_err(), "{a}");
        }
    }

    #[test]
    fn vehicle_links_are_off_limits() {
        let urls: Vec<String> = [
            "serial:/dev/ttyACM0:115200",
            "msp:serial:COM7:115200",
            "udpin:0.0.0.0:14550",
            "udpout:192.168.1.30:14555",
            "tcpout:[::1]:5760",
            "msp:tcp:sitl.lan:5761",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        // A vehicle heard on the listening link.
        let peers: Vec<SocketAddr> = vec!["192.168.1.40:14550".parse().unwrap()];
        // Names resolve without the network here.
        let look = |h: &str, p: u16| -> Vec<SocketAddr> {
            match h.trim_start_matches('[').trim_end_matches(']') {
                "sitl.lan" | "sitl-alias.lan" => {
                    vec![canon(SocketAddr::new([10, 0, 0, 9].into(), p))]
                }
                "localhost" => vec![canon(SocketAddr::new([127, 0, 0, 1].into(), p))],
                _ => lookup(h, p),
            }
        };
        let clash = |k: PortKind, a: &str| clashes(&targets(k, a, &look), &urls, &peers, &look);
        for (k, a) in [
            (PortKind::Serial, "/dev/ttyACM0"),
            (PortKind::Serial, "COM7"),
            (PortKind::Udp, "14550"),
            (PortKind::Udp, ":14550"),
            (PortKind::Udp, "127.0.0.1:14550"),
            (PortKind::Udp, "192.168.1.30:14555"),
            (PortKind::Udp, "[::ffff:192.168.1.30]:14555"),
            (PortKind::Udp, "192.168.1.40:14550"),
            (PortKind::Tcp, "127.0.0.1:5760"),
            (PortKind::Tcp, "localhost:5760"),
            (PortKind::Tcp, "[0:0:0:0:0:0:0:1]:5760"),
            (PortKind::Tcp, "10.0.0.9:5761"),
            (PortKind::Tcp, "sitl-alias.lan:5761"),
        ] {
            assert!(clash(k, a), "{a}");
        }
        for (k, a) in [
            (PortKind::Serial, "/dev/ttyUSB1"),
            (PortKind::Udp, "14600"),
            (PortKind::Udp, "192.168.1.30:5000"),
            (PortKind::Tcp, "127.0.0.1:9000"),
        ] {
            assert!(!clash(k, a), "{a}");
        }
    }

    #[test]
    fn value_keys() {
        assert_eq!(value_of("PLUGIN#com.x.y/dist.value"), None);
        assert_eq!(value_of("NAMED_VALUE_FLOAT#a.value"), None);
    }
}
