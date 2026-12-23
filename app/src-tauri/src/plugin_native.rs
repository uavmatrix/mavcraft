//! Full-access (native) plugins: a plugin's own helper program
//! (`[native] program`, permission `system.full`), started as a child
//! process and served the host API over its stdin and stdout
//! (`mavcraft_plugins::native_api`, `mavcraft_plugins::native`). It runs
//! with the pilot's full rights on this computer; what MavCraft controls is
//! when it runs and what the host API gives it:
//!
//! - It starts when the plugin runs (on, not blocked, not All plugins off,
//!   not safe start) and the pilot agreed to `system.full`; it is stopped,
//!   with everything it started, the moment that ends, on update, roll back
//!   and remove, and when the app quits. A sideloaded (unverified) one
//!   starts only with the developer switch on, and never while a real drone
//!   is connected. A registry one starts only if its program still has the
//!   hash the registry signed.
//! - After a crash it starts again after 2, 10 and 30 s, then stays stopped
//!   until the pilot presses Start. Stop holds it until Start (or the next
//!   start of the app).
//! - Its stderr lines go to its page (`plugin-native` events), and so does
//!   the small block it sets with `status.set` (lines and copy buttons).
//! - It gets its own data folder (`MAVCRAFT_PLUGIN_DATA`, `hello.data_dir`)
//!   and its `[[settings]]` (`settings.get`, a `settings` notification when
//!   the pilot changes one).
//! - Host API calls are checked against the permissions the pilot agreed
//!   to on every call. Flight commands go only through the command gate
//!   (`plugin_flight`); parameter, mission and file proposals become cards
//!   in the main window (`plugin-native-call`, answered with
//!   `plugin_native_reply`); pop-ups go to the main window
//!   (`plugin-native-notify`).
//!
//! Desktop only.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use mavcraft_agent::pilots::PluginJob;
use mavcraft_plugins::native::{retry_delay, Handler, Launch, Log, Session};
use mavcraft_plugins::native_api::{
    self, code, event, method, permission_for, Hello, Limits, Notify, PluginInfo, RpcError,
    StatusInfo, Subscribe, TelemetryFrame, VehicleValues, NOTIFY_PER_MIN, TELEMETRY_FIELDS,
    TELEMETRY_MS,
};
use mavcraft_plugins::Permission;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::{io_err, CmdResult};

/// How often the supervisor looks (and telemetry goes out).
const EVERY: Duration = Duration::from_millis(TELEMETRY_MS);
/// A program that ran this long without failing starts its retry count again.
const HEALTHY: Duration = Duration::from_secs(60);
/// Time a program gets to exit after `shutdown` before its group is killed.
const GRACE: Duration = Duration::from_millis(1000);
/// How long a proposal call waits for the main window.
const UI_WAIT: Duration = Duration::from_secs(15);
/// The same for a call that reads a log or the vehicle's files.
const UI_WAIT_SLOW: Duration = Duration::from_secs(120);
/// Largest plan a program may send (as a UI plugin).
const MAX_PLAN_BYTES: usize = 32 << 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Stopped,
    Running,
    /// Ended with an error; starts again after a pause.
    Retrying,
    /// Ended with an error after its last retry; Start tries again.
    Failed,
    /// Should run but may not now (`held` says why).
    Held,
}

/// What the plugin's page shows.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub id: String,
    pub state: State,
    /// Why it is held: off, notGranted, noProgram, unverified, realVehicle,
    /// tampered, desktop.
    pub held: Option<&'static str>,
    pub error: Option<String>,
    /// Failed runs in a row.
    pub attempts: u32,
    /// Times it was started again after a failure since the app started.
    pub restarts: u32,
    pub retry_ms: Option<u64>,
    /// Stopped by the pilot (or it ended by itself): waits for Start.
    pub stopped: bool,
    pub pid: Option<u32>,
    /// Lines to it dropped because it didn't read them.
    pub dropped: usize,
    pub logs: Vec<String>,
    /// What the running program set with `status.set`.
    pub info: Option<StatusInfo>,
}

#[derive(Default)]
struct Slot {
    state: Option<State>,
    held: Option<&'static str>,
    error: Option<String>,
    attempts: u32,
    restarts: u32,
    next_try: Option<Instant>,
    session: Option<Arc<Session>>,
    host: Option<Arc<Host>>,
    log: Arc<Log>,
    /// Stopped by the pilot, or ended by itself with success: until Start.
    stopped: bool,
    /// Held by the app while its files change (update, roll back).
    suspended: bool,
    /// Its program isn't the one the registry signed: held until Start.
    tampered: bool,
    /// Being removed: never started again (the slot goes with the plugin).
    removing: bool,
}

impl Slot {
    /// Take its program away from it: no more host calls, no proposal
    /// waiting. The caller stops the session and the plugin's flight jobs.
    fn retire(&mut self, n: &Natives, id: &str) -> Option<Arc<Session>> {
        if let Some(h) = self.host.take() {
            h.alive.store(false, Ordering::Relaxed);
        }
        n.pending.lock().unwrap().retain(|_, (who, _)| who != id);
        self.session.take()
    }
}

impl Slot {
    fn status(&self, id: &str) -> Status {
        let now = Instant::now();
        Status {
            id: id.to_string(),
            state: self.state.unwrap_or(State::Stopped),
            held: self.held,
            error: self.error.clone(),
            attempts: self.attempts,
            restarts: self.restarts,
            retry_ms: self
                .next_try
                .filter(|_| self.state == Some(State::Retrying))
                .map(|t| t.saturating_duration_since(now).as_millis() as u64),
            stopped: self.stopped,
            pid: self.session.as_ref().map(|s| s.pid()),
            dropped: self
                .session
                .as_ref()
                .map(|s| s.dropped.load(Ordering::Relaxed))
                .unwrap_or(0),
            logs: self.log.lines(),
            info: self
                .host
                .as_ref()
                .and_then(|h| h.info.lock().unwrap().clone()),
        }
    }

    fn signature(&self) -> String {
        format!(
            "{:?}|{:?}|{:?}|{}|{}|{}|{:?}|{}|{}",
            self.state,
            self.held,
            self.error,
            self.attempts,
            self.restarts,
            self.stopped,
            self.session.as_ref().map(|s| s.pid()),
            self.log.seq.load(Ordering::Relaxed),
            self.host
                .as_ref()
                .map(|h| h.info_seq.load(Ordering::Relaxed))
                .unwrap_or(0)
        )
    }
}

type Reply = Sender<Result<Value, String>>;

struct Natives {
    slots: Mutex<HashMap<String, Slot>>,
    app: AppHandle,
    /// Proposal calls waiting for the main window: request id -> (plugin, answer).
    pending: Mutex<HashMap<u64, (String, Reply)>>,
    next: AtomicU64,
    /// Held from the decision to start a program to its session being in
    /// its slot, and by everything that stops programs: a launch decided
    /// before a Stop, update, removal or quit never runs after it.
    launch: Mutex<()>,
}

/// The app is closing: nothing starts any more.
static CLOSING: AtomicBool = AtomicBool::new(false);

static NATIVE: OnceLock<Natives> = OnceLock::new();

/// The plugins changed (installed, switched, removed): look again at once
/// rather than at the next periodic look.
static CHANGED: AtomicBool = AtomicBool::new(true);
/// How often the installed list is read again without a change.
const RESCAN: Duration = Duration::from_secs(3);

pub fn refresh() {
    CHANGED.store(true, Ordering::Relaxed);
}

/// Start the supervisor (desktop only).
pub fn init(app: &AppHandle) {
    if cfg!(mobile) {
        return;
    }
    if NATIVE
        .set(Natives {
            slots: Mutex::new(HashMap::new()),
            app: app.clone(),
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            launch: Mutex::new(()),
        })
        .is_err()
    {
        return;
    }
    crate::diag::supervised("plugin native", || {
        let mut shown: HashMap<String, String> = HashMap::new();
        let mut helpers: (Option<Instant>, HashSet<String>) = (None, HashSet::new());
        loop {
            if let Some(n) = NATIVE.get() {
                // Which installed plugins are full-access ones: read from
                // their manifests on a change, else every few seconds.
                if CHANGED.swap(false, Ordering::Relaxed)
                    || helpers.0.is_none_or(|t| t.elapsed() >= RESCAN)
                {
                    helpers = (
                        Some(Instant::now()),
                        crate::plugins::helper_ids().into_iter().collect(),
                    );
                }
                supervise(n, &helpers.1, &mut shown);
            }
            std::thread::sleep(EVERY);
        }
    });
}

/// Stop a program (and what it started) in the background, and the
/// plugin's flight jobs (the supervisor doesn't wait).
fn stop_later(id: &str, s: Option<Arc<Session>>, why: &'static str) {
    let id = id.to_string();
    let _ = std::thread::Builder::new()
        .name("native-plugin-stop".into())
        .spawn(move || {
            crate::plugin_flight::plugin_stopped(&id, why);
            if let Some(s) = s {
                s.stop(why, GRACE);
            }
        });
}

fn supervise(n: &'static Natives, helpers: &HashSet<String>, shown: &mut HashMap<String, String>) {
    if CLOSING.load(Ordering::Relaxed) {
        return;
    }
    let now = Instant::now();
    let mut ids: HashSet<String> = helpers.clone();
    ids.extend(n.slots.lock().unwrap().keys().cloned());
    // Checked without the lock: it reads the plugin store and the fleet.
    let allowed: HashMap<String, _> = ids
        .iter()
        .map(|id| (id.clone(), crate::plugins::native_may_run(id)))
        .collect();
    let mut to_start = Vec::new();
    let mut to_stop: Vec<(String, Option<Arc<Session>>, &'static str)> = Vec::new();
    {
        let mut slots = n.slots.lock().unwrap();
        for id in &ids {
            let s = slots.entry(id.clone()).or_default();
            let ok = allowed.get(id);
            let may = ok.is_some_and(|r| r.is_ok()) && !s.suspended && !s.removing;
            // Switched off: switching it on again starts it, even after the
            // pilot's Stop (or the program ending by itself).
            if matches!(ok, Some(Err("off"))) && !s.suspended {
                s.stopped = false;
            }
            // It ended by itself.
            let ended = s
                .session
                .as_ref()
                .and_then(|x| x.exited().map(|st| (st, x.started)));
            if let Some((st, started)) = ended {
                // What it started may still run: stopped with it.
                let x = s.retire(n, id);
                to_stop.push((id.clone(), x, "the program ended"));
                if st.success() {
                    s.log.push("(host) the program ended");
                    s.state = Some(State::Stopped);
                    s.stopped = true;
                    s.attempts = 0;
                } else {
                    let e = format!("the program ended: {st}");
                    s.log.push(format!("(host) {e}"));
                    log::warn!("plugin native {id}: {e}");
                    if started.elapsed() >= HEALTHY {
                        s.attempts = 0;
                    }
                    s.attempts += 1;
                    s.error = Some(e);
                    match retry_delay(s.attempts) {
                        Some(wait) => {
                            s.state = Some(State::Retrying);
                            s.next_try = Some(now + wait);
                        }
                        None => {
                            s.state = Some(State::Failed);
                            s.next_try = None;
                        }
                    }
                }
            }
            // Stop what may no longer run, or was stopped by the pilot.
            if s.session.is_some() && (!may || s.stopped) {
                s.log.push("(host) stopped");
                let x = s.retire(n, id);
                to_stop.push((id.clone(), x, "stopped by MavCraft"));
            }
            if s.session.is_none() {
                if s.tampered {
                    s.state = Some(State::Held);
                    s.held = Some("tampered");
                } else if s.stopped {
                    if s.state != Some(State::Failed) {
                        s.state = Some(State::Stopped);
                    }
                    s.held = None;
                } else if s.suspended || s.removing {
                    s.state = Some(State::Held);
                    s.held = Some("off");
                } else if let Some(Err(why)) = ok {
                    if s.state != Some(State::Failed) {
                        s.state = Some(State::Held);
                    }
                    s.held = Some(why);
                    s.next_try = None;
                } else if let Some(Ok((m, prog))) = ok {
                    s.held = None;
                    let due = s.next_try.is_none_or(|t| now >= t);
                    if s.state != Some(State::Failed) && due {
                        let retry = s.next_try.take().is_some();
                        to_start.push((id.clone(), m.clone(), prog.clone(), s.log.clone(), retry));
                    }
                }
            }
        }
        // A removed plugin's slot goes once nothing of it runs.
        slots.retain(|id, s| helpers.contains(id) || s.session.is_some());
    }
    for (id, x, why) in to_stop {
        stop_later(&id, x, why);
    }
    for (id, m, prog, log, retry) in to_start {
        start(n, &id, &m, prog, log, retry);
    }
    telemetry(n);
    let changed: Vec<Status> = {
        let slots = n.slots.lock().unwrap();
        slots
            .iter()
            .filter_map(|(id, s)| {
                let sig = s.signature();
                (shown.get(id) != Some(&sig)).then(|| {
                    shown.insert(id.clone(), sig);
                    s.status(id)
                })
            })
            .collect()
    };
    for st in changed {
        let _ = n.app.emit("plugin-native", st);
    }
}

/// Check the program and start it; the slot gets the session or the error.
fn start(
    n: &'static Natives,
    id: &str,
    m: &mavcraft_plugins::Manifest,
    prog: mavcraft_plugins::store::Program,
    log: Arc<Log>,
    retry: bool,
) {
    let _launch = n.launch.lock().unwrap();
    // Decided before a Stop, update, removal or quit that came since: not now.
    let still = !CLOSING.load(Ordering::Relaxed)
        && n.slots.lock().unwrap().get(id).is_some_and(|s| {
            s.session.is_none() && !s.stopped && !s.suspended && !s.removing && !s.tampered
        });
    if !still {
        return;
    }
    // A registry plugin's program must still be the one the registry signed.
    if let Some(want) = &prog.sha256 {
        let got = mavcraft_plugins::package::file_sha256(&prog.path).ok();
        if got.as_deref() != Some(want.as_str()) {
            let mut slots = n.slots.lock().unwrap();
            if let Some(s) = slots.get_mut(id) {
                s.state = Some(State::Held);
                s.held = Some("tampered");
                s.tampered = true;
                s.log
                    .push("(host) the program isn't the one the registry signed; not started");
            }
            log::warn!("plugin native {id}: program hash mismatch, not started");
            return;
        }
    }
    let data = crate::plugins::plugin_data_dir(id);
    let host = Arc::new(Host {
        id: id.to_string(),
        alive: AtomicBool::new(true),
        subs: Mutex::new(None),
        notified: Mutex::new(VecDeque::new()),
        info: Mutex::new(None),
        info_seq: AtomicU64::new(0),
        data: data.clone(),
    });
    let mut env = vec![
        ("MAVCRAFT_PLUGIN_ID".into(), id.to_string()),
        ("MAVCRAFT_PLUGIN_VERSION".into(), m.version.clone()),
        ("MAVCRAFT_HOST_API".into(), native_api::API.to_string()),
    ];
    if let Some(d) = &data {
        env.push((native_api::DATA_ENV.into(), d.display().to_string()));
    }
    let launch = Launch {
        program: prog.path.clone(),
        args: prog.args.clone(),
        dir: prog.dir.clone(),
        env,
    };
    log.push(format!("(host) starting {}", m.version));
    let r = Session::start(&launch, host.clone(), log.clone());
    let mut slots = n.slots.lock().unwrap();
    let Some(s) = slots.get_mut(id) else {
        host.alive.store(false, Ordering::Relaxed);
        if let Ok(x) = r {
            stop_later(id, Some(x), "the plugin was removed");
        }
        return;
    };
    match r {
        Ok(x) => {
            log::info!("plugin native {id} started (pid {})", x.pid());
            if retry {
                s.restarts += 1;
            }
            s.session = Some(x);
            s.host = Some(host);
            s.state = Some(State::Running);
            s.error = None;
        }
        Err(e) => {
            let e = format!("can't start {}: {e}", prog.path.display());
            s.log.push(format!("(host) {e}"));
            s.attempts += 1;
            s.error = Some(e);
            match retry_delay(s.attempts) {
                Some(wait) => {
                    s.state = Some(State::Retrying);
                    s.next_try = Some(Instant::now() + wait);
                }
                None => {
                    s.state = Some(State::Failed);
                    s.next_try = None;
                }
            }
        }
    }
}

// ------------------------------------------------------------- telemetry

fn fleet(app: &AppHandle) -> Vec<(mavcraft_core::fleet::FleetVehicle, bool)> {
    let Some(s) = app.try_state::<crate::AppState>() else {
        return Vec::new();
    };
    s.gcs
        .fleet()
        .into_iter()
        .map(|v| {
            let sim = v.sim || s.gcs.is_sim_link(&v.link);
            (v, sim)
        })
        .collect()
}

fn field(v: &mavcraft_core::fleet::FleetVehicle, f: &str) -> Value {
    let num = |x: f64| {
        if x.is_finite() {
            json!(x)
        } else {
            Value::Null
        }
    };
    match f {
        "lat" if v.has_position => num(v.lat),
        "lon" if v.has_position => num(v.lon),
        "lat" | "lon" => Value::Null,
        "alt_rel" => num(v.alt_rel as f64),
        "alt_msl" => num(v.alt_msl as f64),
        "has_position" => json!(v.has_position),
        "heading" => num(v.heading as f64),
        "groundspeed" => num(v.groundspeed as f64),
        "airspeed" => num(v.airspeed as f64),
        "climb" => num(v.climb as f64),
        "armed" => json!(v.armed),
        "mode" => json!(v.mode),
        "battery_voltage" => num(v.battery_voltage as f64),
        "battery_remaining" if v.battery_remaining >= 0 => json!(v.battery_remaining),
        "battery_remaining" => Value::Null,
        "gps_fix" => json!(v.gps_fix),
        "gps_sats" => json!(v.gps_sats),
        _ => Value::Null,
    }
}

/// Every subscribed program gets its fields of every vehicle.
fn telemetry(n: &'static Natives) {
    let subs: Vec<(String, Arc<Session>, Vec<String>)> = {
        let slots = n.slots.lock().unwrap();
        slots
            .iter()
            .filter_map(|(id, s)| {
                let fields = s.host.as_ref()?.subs.lock().unwrap().clone()?;
                Some((id.clone(), s.session.clone()?, fields))
            })
            .collect()
    };
    if subs.is_empty() {
        return;
    }
    let vehicles = fleet(&n.app);
    for (id, session, fields) in subs {
        if !crate::plugins::native_granted(&id, Permission::TelemetryRead) {
            continue;
        }
        let frame = TelemetryFrame {
            vehicles: vehicles
                .iter()
                .map(|(v, sim)| VehicleValues {
                    sysid: v.sysid,
                    active: v.active,
                    sim: *sim,
                    values: fields
                        .iter()
                        .map(|f| (f.clone(), field(v, f)))
                        .collect::<BTreeMap<_, _>>(),
                })
                .collect(),
        };
        session.notify(
            event::TELEMETRY,
            serde_json::to_value(frame).unwrap_or_default(),
        );
    }
}

// ------------------------------------------------------------- the host API

/// One program's side of the host API.
struct Host {
    id: String,
    /// Its program is still the plugin's running one: false once it is
    /// stopped, so a call still on its way does nothing.
    alive: AtomicBool,
    /// Subscribed telemetry fields.
    subs: Mutex<Option<Vec<String>>>,
    notified: Mutex<VecDeque<Instant>>,
    /// Its `status.set` block, and a count of changes (for the page).
    info: Mutex<Option<StatusInfo>>,
    info_seq: AtomicU64,
    /// Its own data folder.
    data: Option<std::path::PathBuf>,
}

fn refused(e: crate::CmdError) -> RpcError {
    let v = serde_json::to_value(&e).unwrap_or_default();
    let msg = v
        .get("detail")
        .and_then(Value::as_str)
        .or_else(|| v.get("code").and_then(Value::as_str))
        .unwrap_or("refused")
        .to_string();
    RpcError::new(code::REFUSED, msg)
}

fn bad(m: &str) -> RpcError {
    RpcError::new(code::INVALID_PARAMS, m)
}

impl Handler for Host {
    fn call(&self, m: &str, params: Value) -> Result<Value, RpcError> {
        let id = self.id.as_str();
        if !self.alive.load(Ordering::Relaxed) {
            return Err(RpcError::new(code::UNAVAILABLE, "this plugin is stopping"));
        }
        let need = permission_for(m)
            .ok_or_else(|| RpcError::new(code::METHOD_NOT_FOUND, format!("unknown method {m}")))?;
        // Every call: it still runs with system.full agreed, and the
        // method's own permission.
        if !crate::plugins::native_granted(id, Permission::SystemFull) {
            return Err(RpcError::new(code::UNAVAILABLE, "this plugin is stopping"));
        }
        if let Some(p) = need {
            if !crate::plugins::native_granted(id, p) {
                return Err(RpcError::new(
                    code::NOT_PERMITTED,
                    format!("needs the {} permission", p.name()),
                ));
            }
        }
        let n = NATIVE
            .get()
            .ok_or_else(|| RpcError::new(code::UNAVAILABLE, "not ready"))?;
        match m {
            method::HELLO => {
                let (app_version, man, permissions) = crate::plugins::native_hello(id)
                    .ok_or_else(|| RpcError::new(code::UNAVAILABLE, "not installed"))?;
                let h = Hello {
                    api: native_api::API,
                    app_version,
                    plugin: PluginInfo {
                        id: man.id.clone(),
                        name: man.name.clone(),
                        version: man.version.clone(),
                    },
                    permissions,
                    limits: Limits::default(),
                    revision: native_api::REVISION,
                    data_dir: self.data.as_ref().map(|d| d.display().to_string()),
                };
                Ok(serde_json::to_value(h).unwrap_or_default())
            }
            method::VEHICLES => Ok(Value::Array(
                fleet(&n.app)
                    .into_iter()
                    .map(|(v, sim)| {
                        serde_json::to_value(native_api::Vehicle {
                            sysid: v.sysid,
                            class: serde_json::to_value(v.class)
                                .ok()
                                .and_then(|c| c.as_str().map(str::to_string))
                                .unwrap_or_default(),
                            firmware: serde_json::to_value(v.firmware)
                                .ok()
                                .and_then(|c| c.as_str().map(str::to_string))
                                .unwrap_or_default(),
                            armed: v.armed,
                            sim,
                            active: v.active,
                            mode: v.mode.clone(),
                            lat: v.has_position.then_some(v.lat),
                            lon: v.has_position.then_some(v.lon),
                        })
                        .unwrap_or_default()
                    })
                    .collect(),
            )),
            method::TELEMETRY_SUBSCRIBE => {
                let sub: Subscribe = serde_json::from_value(params)
                    .map_err(|_| bad("{ fields: [\"alt_rel\", ...] }"))?;
                let fields: Vec<String> = sub
                    .fields
                    .into_iter()
                    .filter(|f| TELEMETRY_FIELDS.contains(&f.as_str()))
                    .take(TELEMETRY_FIELDS.len())
                    .collect();
                *self.subs.lock().unwrap() = Some(fields.clone());
                Ok(json!({ "fields": fields }))
            }
            method::TELEMETRY_UNSUBSCRIBE => {
                *self.subs.lock().unwrap() = None;
                Ok(Value::Null)
            }
            method::NOTIFY => {
                let p: Notify =
                    serde_json::from_value(params).map_err(|_| bad("{ text, level? }"))?;
                {
                    let mut q = self.notified.lock().unwrap();
                    while q
                        .front()
                        .is_some_and(|t| t.elapsed() >= Duration::from_secs(60))
                    {
                        q.pop_front();
                    }
                    if q.len() >= NOTIFY_PER_MIN {
                        return Err(RpcError::new(code::RATE_LIMITED, "too many pop-ups"));
                    }
                    q.push_back(Instant::now());
                }
                let level = p
                    .level
                    .as_deref()
                    .filter(|l| ["info", "ok", "warn", "error"].contains(l))
                    .unwrap_or("info");
                let text: String = p
                    .text
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(200)
                    .collect();
                if !text.is_empty() {
                    let _ = n.app.emit_to(
                        "main",
                        "plugin-native-notify",
                        json!({ "plugin": id, "level": level, "text": text }),
                    );
                }
                Ok(Value::Null)
            }
            method::STORAGE_GET => crate::plugins::storage_rw(id, None).map_err(refused),
            method::STORAGE_SET => {
                let v = params
                    .get("value")
                    .cloned()
                    .ok_or_else(|| bad("{ value }"))?;
                crate::plugins::storage_rw(id, Some(v)).map_err(refused)?;
                Ok(Value::Null)
            }
            method::PARAMS_GET
            | method::PARAMS_PROPOSE
            | method::MISSION_GET
            | method::MISSION_PROPOSE
            | method::FILES_PROPOSAL => ui_call(n, id, m, params, UI_WAIT),
            // Read (or looked at) by the main window: a log by the same
            // reader as the Logs page, files over the shown vehicle's link.
            method::LOGS_LIST
            | method::LOGS_READ
            | method::FILES_LIST
            | method::FILES_READ
            | method::FILES_PROPOSE => ui_call(n, id, m, params, UI_WAIT_SLOW),
            method::FLIGHT_VEHICLES => {
                crate::plugin_flight::vehicles_for(id, &|| self.alive.load(Ordering::Relaxed))
                    .map_err(refused)
            }
            method::FLIGHT_RUN => {
                let plan = params.get("plan").cloned().unwrap_or(Value::Null);
                if !plan.is_object() {
                    return Err(bad("{ plan: { ... } }"));
                }
                if plan.to_string().len() > MAX_PLAN_BYTES {
                    return Err(RpcError::new(code::TOO_LARGE, "plan larger than 32 KB"));
                }
                // Admitted only while this program is the running one: a
                // call on its way when it was stopped can't fly after.
                let r =
                    crate::plugin_flight::run_for(id, plan, &|| self.alive.load(Ordering::Relaxed))
                        .map_err(refused)?;
                Ok(serde_json::to_value(r).unwrap_or_default())
            }
            method::FLIGHT_JOB | method::FLIGHT_ABORT => {
                let job = params
                    .get("id")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| bad("{ id }"))?;
                if m == method::FLIGHT_JOB {
                    let j = crate::plugin_flight::job_for(id, job).map_err(refused)?;
                    Ok(serde_json::to_value(j).unwrap_or_default())
                } else {
                    let why = params.get("reason").and_then(Value::as_str);
                    crate::plugin_flight::abort_for(id, job, why)
                        .map(Value::Bool)
                        .map_err(refused)
                }
            }
            method::FLIGHT_VALIDATE => {
                let plan = params.get("plan").cloned().unwrap_or(Value::Null);
                if !plan.is_object() {
                    return Err(bad("{ plan: { ... } }"));
                }
                if plan.to_string().len() > MAX_PLAN_BYTES {
                    return Err(RpcError::new(code::TOO_LARGE, "plan larger than 32 KB"));
                }
                let v = crate::plugin_flight::validate_for(id, plan).map_err(refused)?;
                Ok(serde_json::to_value(v).unwrap_or_default())
            }
            method::FLIGHT_STATE => {
                let v = params
                    .get("vehicle")
                    .cloned()
                    .ok_or_else(|| bad("{ vehicle }"))?;
                crate::plugin_flight::state_for(id, v).map_err(refused)
            }
            method::FLIGHT_PARAMS => {
                let v = params
                    .get("vehicle")
                    .cloned()
                    .ok_or_else(|| bad("{ vehicle, names }"))?;
                let names: Vec<String> = params
                    .get("names")
                    .cloned()
                    .and_then(|n| serde_json::from_value(n).ok())
                    .ok_or_else(|| bad("{ vehicle, names: [\"RTL_ALT\", ...] }"))?;
                crate::plugin_flight::params_for(id, v, names).map_err(refused)
            }
            method::FLIGHT_JOBS => {
                let j = crate::plugin_flight::jobs_for(id).map_err(refused)?;
                Ok(serde_json::to_value(j).unwrap_or_default())
            }
            method::FLIGHT_RECIPES => Ok(mavcraft_agent::recipes::as_json()),
            method::SETTINGS_GET => crate::plugins::settings_of(id)
                .map(Value::Object)
                .map_err(refused),
            method::STATUS_SET => {
                let info: StatusInfo = if params.is_null() {
                    StatusInfo::default()
                } else {
                    serde_json::from_value(params)
                        .map_err(|_| bad("{ lines: [..], copy: [{ label, text }] }"))?
                };
                info.check()
                    .map_err(|e| RpcError::new(code::TOO_LARGE, e))?;
                *self.info.lock().unwrap() = (!info.is_empty()).then_some(info);
                self.info_seq.fetch_add(1, Ordering::Relaxed);
                Ok(Value::Null)
            }
            _ => Err(RpcError::new(code::METHOD_NOT_FOUND, m.to_string())),
        }
    }
}

/// A call the main window answers (`plugin-native-call`): a proposal, checked
/// with the same code as a UI plugin's and shown as the same card, or a look
/// at a log or the vehicle's files. Waits at most `wait`.
fn ui_call(
    n: &Natives,
    plugin: &str,
    m: &str,
    params: Value,
    wait: Duration,
) -> Result<Value, RpcError> {
    if n.app.get_webview_window("main").is_none() {
        return Err(RpcError::new(code::UNAVAILABLE, "no main window"));
    }
    let rid = n.next.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = channel();
    n.pending
        .lock()
        .unwrap()
        .insert(rid, (plugin.to_string(), tx));
    let sent = n.app.emit_to(
        "main",
        "plugin-native-call",
        json!({ "plugin": plugin, "rid": rid, "method": m, "params": params }),
    );
    let r = if sent.is_err() {
        Err(RpcError::new(code::UNAVAILABLE, "no main window"))
    } else {
        match rx.recv_timeout(wait) {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(RpcError::new(code::REFUSED, e)),
            Err(_) => Err(RpcError::new(
                code::UNAVAILABLE,
                "the main window didn't answer",
            )),
        }
    };
    n.pending.lock().unwrap().remove(&rid);
    r
}

/// A program's job changed: tell it (only its own, only with flight.command).
pub fn on_flight_job(ev: &PluginJob) {
    let Some(n) = NATIVE.get() else { return };
    let session = n
        .slots
        .lock()
        .unwrap()
        .get(&ev.plugin)
        .and_then(|s| s.session.clone());
    if let Some(s) = session {
        if crate::plugins::native_granted(&ev.plugin, Permission::FlightCommand) {
            s.notify(
                event::JOB,
                serde_json::to_value(&ev.job).unwrap_or_default(),
            );
        }
    }
}

/// The pilot changed a setting: the plugin's running program hears of it.
pub fn on_settings(id: &str, values: &serde_json::Map<String, Value>) {
    let Some(n) = NATIVE.get() else { return };
    let session = n
        .slots
        .lock()
        .unwrap()
        .get(id)
        .and_then(|s| s.session.clone());
    if let Some(s) = session {
        s.notify(event::SETTINGS, Value::Object(values.clone()));
    }
}

// ------------------------------------------------------------- the app's

/// Stop a plugin's program now and wait for it (update, roll back). It
/// stays held until [`resume`].
pub fn stop_now(id: &str, why: &str) {
    let Some(n) = NATIVE.get() else { return };
    let s = {
        let _launch = n.launch.lock().unwrap();
        let mut slots = n.slots.lock().unwrap();
        let slot = slots.entry(id.to_string()).or_default();
        slot.suspended = true;
        slot.retire(n, id)
    };
    crate::plugin_flight::plugin_stopped(id, why);
    if let Some(s) = s {
        s.log().push(format!("(host) stopped: {why}"));
        s.stop(why, GRACE);
    }
}

/// Its files are in place again (or a removal didn't happen): it may start.
/// A program found changed before is checked again at its next start.
pub fn resume(id: &str) {
    let Some(n) = NATIVE.get() else { return };
    if let Some(s) = n.slots.lock().unwrap().get_mut(id) {
        s.suspended = false;
        s.removing = false;
        s.tampered = false;
        s.attempts = 0;
        s.next_try = None;
        if matches!(s.state, Some(State::Failed) | Some(State::Held)) {
            s.state = Some(State::Stopped);
        }
    }
}

/// The plugin is being removed: stop its program and keep it from
/// starting until the plugin is gone (its slot goes with it).
pub fn forget(id: &str) {
    let Some(n) = NATIVE.get() else { return };
    let s = {
        let _launch = n.launch.lock().unwrap();
        let mut slots = n.slots.lock().unwrap();
        let slot = slots.entry(id.to_string()).or_default();
        slot.removing = true;
        slot.retire(n, id)
    };
    crate::plugin_flight::plugin_stopped(id, "the plugin was removed");
    if let Some(s) = s {
        s.stop("the plugin was removed", GRACE);
    }
}

/// Every program ends when the app quits (in parallel, about a second),
/// and nothing starts again.
pub fn shutdown() {
    let Some(n) = NATIVE.get() else { return };
    CLOSING.store(true, Ordering::Relaxed);
    let all: Vec<Arc<Session>> = {
        // A launch under way finishes first, then is stopped with the rest.
        let _launch = n.launch.lock().unwrap();
        let mut slots = n.slots.lock().unwrap();
        slots
            .iter_mut()
            .filter_map(|(id, s)| s.retire(n, id))
            .collect()
    };
    let threads: Vec<_> = all
        .into_iter()
        .map(|s| std::thread::spawn(move || s.stop("MavCraft is closing", GRACE)))
        .collect();
    for t in threads {
        let _ = t.join();
    }
}

fn natives() -> CmdResult<&'static Natives> {
    NATIVE
        .get()
        .ok_or_else(|| io_err("full-access plugins run on desktop only"))
}

#[tauri::command]
pub async fn plugin_native_status() -> CmdResult<Vec<Status>> {
    let Some(n) = NATIVE.get() else {
        return Ok(Vec::new());
    };
    let slots = n.slots.lock().unwrap();
    Ok(slots.iter().map(|(k, s)| s.status(k)).collect())
}

/// Start it again after Stop or a failure.
#[tauri::command]
pub async fn plugin_native_start(id: String) -> CmdResult<Status> {
    let n = natives()?;
    let mut slots = n.slots.lock().unwrap();
    let s = slots.entry(id.clone()).or_default();
    s.stopped = false;
    s.tampered = false;
    s.attempts = 0;
    s.next_try = None;
    s.error = None;
    if matches!(s.state, Some(State::Failed) | Some(State::Held)) {
        s.state = Some(State::Stopped);
    }
    Ok(s.status(&id))
}

/// Stop it (with everything it started, and its flight jobs) until Start.
#[tauri::command]
pub async fn plugin_native_stop(id: String) -> CmdResult<Status> {
    let n = natives()?;
    tauri::async_runtime::spawn_blocking(move || {
        let session = {
            let _launch = n.launch.lock().unwrap();
            let mut slots = n.slots.lock().unwrap();
            let s = slots.entry(id.clone()).or_default();
            s.stopped = true;
            s.next_try = None;
            if s.session.is_some() {
                s.log.push("(host) stopped by the pilot");
            }
            s.retire(n, &id)
        };
        crate::plugin_flight::plugin_stopped(&id, "stopped by the pilot");
        if let Some(s) = session {
            s.stop("stopped by the pilot", GRACE);
        }
        let mut slots = n.slots.lock().unwrap();
        let s = slots.entry(id.clone()).or_default();
        if s.state != Some(State::Failed) {
            s.state = Some(State::Stopped);
        }
        s.status(&id)
    })
    .await
    .map_err(io_err)
}

/// The main window's answer to a proposal call (`plugin-native-call`).
#[tauri::command]
pub async fn plugin_native_reply(
    plugin: String,
    rid: u64,
    ok: bool,
    value: Option<Value>,
    error: Option<String>,
) -> CmdResult<()> {
    let n = natives()?;
    let p = n.pending.lock().unwrap().remove(&rid);
    match p {
        Some((who, tx)) if who == plugin => {
            let _ = tx.send(if ok {
                Ok(value.unwrap_or(Value::Null))
            } else {
                Err(error
                    .unwrap_or_else(|| "refused".into())
                    .chars()
                    .take(300)
                    .collect())
            });
            Ok(())
        }
        Some(other) => {
            // Not this plugin's call: put it back.
            n.pending.lock().unwrap().insert(rid, other);
            Err(io_err("not this plugin's call"))
        }
        None => Ok(()),
    }
}
