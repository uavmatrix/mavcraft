//! The joystick engine: one thread reads the device, shapes the inputs with the
//! device's profile and, while enabled, sends RC_CHANNELS_OVERRIDE or
//! MANUAL_CONTROL at a steady rate. Button actions run on a second thread so a
//! slow command acknowledgement never delays stick output.
//!
//! Safety rules:
//! * Never enabled on its own: off at start, and off again after any stop.
//! * Enabling needs a connected device and vehicle, the throttle low or
//!   centred, and an explicit confirmation if the vehicle is already armed.
//! * Unplugging the device, closing or changing the link, or starting a log
//!   replay stops output and hands control back to the RC transmitter.
//! * Making another fleet vehicle active moves the joystick to it: the vehicle
//!   it drove gets its overrides released, and nothing is sent to the new one
//!   until its type is supported, the sticks are centred (throttle low or
//!   centred) and, if it is armed, the user confirmed taking it over (not
//!   needed again for a vehicle the joystick was flying when it left it).
//! * Where the device can't be read without focus (Windows), output follows
//!   the profile's focus policy while no app window has focus.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{same_vehicle, Firmware, Kind, VehicleClass};
use mavcraft_core::mavlink::dialects::ardupilotmega::MavCmd;
use mavcraft_core::payload::{GimbalMode, PartRef, Zoom};
use mavcraft_core::Gcs;
use serde::Serialize;

use crate::input::{Backend, BackendFactory, RawDevice};
use crate::mix::{self, ButtonChannels, Values};
use crate::profile::{Action, FocusPolicy, OutputMode, Profile, Store, CHANNELS};

/// Why output stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    User,
    /// A "disable joystick" button.
    Button,
    DeviceLost,
    LinkLost,
    /// The vehicle on the target id turned out to be another kind of vehicle.
    VehicleChanged,
    Replay,
    Shutdown,
}

/// Why enabling was refused. The UI translates `code`.
#[derive(Debug, Clone, PartialEq, Serialize, thiserror::Error)]
#[serde(tag = "code", content = "detail", rename_all = "snake_case")]
pub enum JoyError {
    #[error("joystick input is unavailable: {0}")]
    NoBackend(String),
    #[error("no joystick selected or it is unplugged")]
    NoDevice,
    #[error("no vehicle connected")]
    NoVehicle,
    #[error("not available while replaying a log")]
    Replaying,
    #[error("throttle is not low or centred")]
    ThrottleHigh,
    /// Roll, pitch or yaw is not centred for a handover to another vehicle, or
    /// the throttle of one that stands still with it at centre (rover, boat, sub).
    #[error("centre the sticks first")]
    SticksOff,
    /// Turned on for, or moved to, a vehicle whose parameters (RC map,
    /// accepted GCS id) are still loading.
    #[error("the vehicle's parameters are still loading")]
    ParamsLoading,
    /// A confirmation was for another vehicle than the one now waiting.
    #[error("the joystick moved to another vehicle")]
    VehicleMoved,
    #[error("the vehicle is armed: confirm to take control")]
    ArmedNeedsConfirm,
    /// ArduPilot only accepts RC overrides from the GCS with system id SYSID_MYGCS.
    #[error("the vehicle only accepts RC override from system id {0}")]
    MyGcs(u32),
    /// Another device is sending; stop it first.
    #[error("another joystick is in use")]
    Busy,
    /// The vehicle type isn't known (or supported): stick channels and
    /// buttons mean different things per vehicle, so nothing is sent.
    #[error("the vehicle type is not known")]
    UnsupportedVehicle,
}

/// The on-screen sticks: a device like any other, present only while the UI
/// keeps feeding it (so a hidden, frozen or backgrounded window drops it, and
/// output stops as if it were unplugged).
pub const VIRTUAL_KEY: &str = "virtual";
const VIRTUAL_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct Status {
    /// Sending to the vehicle.
    pub enabled: bool,
    pub device: Option<String>,
    pub device_name: Option<String>,
    /// The selected device is plugged in.
    pub connected: bool,
    /// What is sent (resolved from Auto for the connected vehicle).
    pub output: Option<OutputMode>,
    /// Input paused because no app window has focus (Windows).
    pub focus_paused: bool,
    /// Why output last stopped, until it is enabled again.
    pub stopped: Option<StopReason>,
    /// The system id of the vehicle the joystick drives (or waits to drive).
    pub vehicle: Option<u8>,
    /// Set while the joystick is on but waits before driving the vehicle it
    /// moved to (the active vehicle changed): why nothing is sent yet.
    pub waiting: Option<JoyError>,
    /// Set when the system's joystick support could not start.
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InputView {
    pub id: String,
    pub label: String,
    pub value: f32,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeviceView {
    pub key: String,
    pub name: String,
    pub connected: bool,
    pub has_profile: bool,
}

/// Everything the Joystick page shows, refreshed every tick.
#[derive(Debug, Clone, Serialize, Default)]
pub struct Live {
    pub status: Status,
    pub devices: Vec<DeviceView>,
    pub axes: Vec<InputView>,
    pub buttons: Vec<InputView>,
    /// Per channel: shaped value -1..1 (None = unmapped).
    pub norm: Vec<Option<f32>>,
    /// Per channel: PWM that is (or would be) sent.
    pub pwm: Vec<Option<u16>>,
    /// The PWM range in use per channel.
    pub range: Vec<(u16, u16)>,
    /// 0-based channels for roll, pitch, throttle, yaw (the vehicle's RCMAP).
    pub roles: [usize; 4],
    /// The vehicle whose own channel map `roles` is (None: the default one).
    #[serde(skip)]
    roles_of: Option<u8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum JoyEvent {
    Status(Status),
    /// A button action finished.
    Action {
        action: Action,
        ok: bool,
        code: Option<String>,
        /// The error's detail (the vehicle's own reason for a refusal).
        detail: Option<serde_json::Value>,
    },
}

pub type JoySink = Arc<dyn Fn(JoyEvent) + Send + Sync>;

struct Session {
    key: String,
    url: Option<String>,
    target: (u8, u8),
    /// The vehicle's kind when sending started; output stops if it changes.
    kind: Kind,
    output: OutputMode,
    /// Last values sent, for holding while unfocused.
    last: [Option<f32>; CHANNELS],
    /// The vehicle was armed on the last tick output went to it.
    armed: bool,
    /// On, or moved to this vehicle, but not sending to it yet, and why.
    waiting: Option<JoyError>,
    /// It has driven a vehicle since it was turned on.
    drove: bool,
    /// Armed vehicles the user is flying with the joystick: taken over with
    /// a confirmation, or left while armed. Moving back to one of them while
    /// it is still armed needs no new confirmation.
    armed_ok: HashSet<u8>,
}

struct Shared {
    store: Store,
    path: Option<PathBuf>,
    session: Option<Session>,
    focused: bool,
    status: Status,
    live: Live,
    /// Discovered inputs to save.
    dirty: Option<Instant>,
}

struct Inner {
    gcs: Gcs,
    sink: JoySink,
    shared: Mutex<Shared>,
    stop: AtomicBool,
    /// What to do, and the vehicle the joystick drove when it was asked for.
    actions: Mutex<Sender<(u8, Action)>>,
    /// On-screen sticks: when last fed, and left x/y, right x/y in -1..1.
    virt: Mutex<Option<(Instant, [f32; 4])>>,
}

#[derive(Clone)]
pub struct Joystick {
    inner: Arc<Inner>,
}

/// Per binding: when it went down and whether it already fired.
#[derive(Default, Clone)]
struct Press {
    since: Option<Instant>,
    fired: bool,
    /// What letting go must send (a held servo or zoom), and to which vehicle.
    held: Option<((u8, u8), Action)>,
}

impl Joystick {
    /// Start with the system's joysticks.
    #[cfg(feature = "gilrs")]
    pub fn start(gcs: Gcs, path: Option<PathBuf>, sink: JoySink) -> Self {
        Self::with_backend(gcs, path, sink, crate::input::system())
    }

    pub fn with_backend(
        gcs: Gcs,
        path: Option<PathBuf>,
        sink: JoySink,
        backend: BackendFactory,
    ) -> Self {
        let store = path
            .as_ref()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice::<Store>(&b).ok())
            .map(|mut s| {
                s.profiles.values_mut().for_each(Profile::sanitize);
                s
            })
            .unwrap_or_default();
        let (tx, rx) = channel::<(u8, Action)>();
        let me = Joystick {
            inner: Arc::new(Inner {
                gcs,
                sink,
                shared: Mutex::new(Shared {
                    status: Status {
                        device: store.selected.clone(),
                        ..Default::default()
                    },
                    store,
                    path,
                    session: None,
                    focused: true,
                    live: Live::default(),
                    dirty: None,
                }),
                stop: AtomicBool::new(false),
                actions: Mutex::new(tx),
                virt: Mutex::new(None),
            }),
        };
        {
            let me = me.clone();
            thread::Builder::new()
                .name("joystick".into())
                .spawn(move || me.run(backend))
                .expect("joystick thread");
        }
        {
            let me = me.clone();
            thread::Builder::new()
                .name("joystick-actions".into())
                .spawn(move || {
                    while let Ok((sysid, a)) = rx.recv() {
                        me.do_action(sysid, a);
                    }
                })
                .expect("joystick actions thread");
        }
        me
    }

    // ------------------------------------------------------------ API

    pub fn live(&self) -> Live {
        self.inner.shared.lock().unwrap().live.clone()
    }

    pub fn status(&self) -> Status {
        self.inner.shared.lock().unwrap().status.clone()
    }

    /// The device's profile (a fresh default if it has none yet).
    pub fn profile(&self, key: &str) -> Profile {
        let sh = self.inner.shared.lock().unwrap();
        match sh.store.profiles.get(key) {
            Some(p) => p.clone(),
            // The on-screen sticks can be set up before they were ever shown.
            None if key == VIRTUAL_KEY => virtual_profile(),
            None => Profile::default(),
        }
    }

    pub fn profiles(&self) -> BTreeMap<String, Profile> {
        self.inner.shared.lock().unwrap().store.profiles.clone()
    }

    pub fn set_profile(&self, key: &str, mut p: Profile) {
        p.sanitize();
        let mut sh = self.inner.shared.lock().unwrap();
        sh.store.profiles.insert(key.to_string(), p);
        save(&sh);
    }

    pub fn delete_profile(&self, key: &str) {
        let mut sh = self.inner.shared.lock().unwrap();
        if sh.session.as_ref().is_some_and(|s| s.key == key) {
            return;
        }
        sh.store.profiles.remove(key);
        save(&sh);
    }

    /// Choose the device to use. Switching devices stops output.
    pub fn select(&self, key: Option<String>) {
        let mut sh = self.inner.shared.lock().unwrap();
        if sh.store.selected == key {
            return;
        }
        let was = sh.session.is_some();
        sh.store.selected = key.clone();
        sh.status.device = key;
        save(&sh);
        drop(sh);
        if was {
            self.stop(StopReason::User);
        }
    }

    /// Feed the on-screen sticks (left x, left y, right x, right y; up is +1).
    /// Call at least every 500 ms while they are shown; `None` hides them.
    pub fn set_virtual(&self, sticks: Option<[f32; 4]>) {
        *self.inner.virt.lock().unwrap() =
            sticks.map(|v| (Instant::now(), v.map(|x| x.clamp(-1.0, 1.0))));
    }

    /// Switch to `key` and start sending, unless another device is sending.
    pub fn enable_device(&self, key: &str, armed_ok: bool) -> Result<(), JoyError> {
        if let Some(cur) = self
            .inner
            .shared
            .lock()
            .unwrap()
            .session
            .as_ref()
            .map(|s| s.key.clone())
        {
            return if cur == key {
                Ok(())
            } else {
                Err(JoyError::Busy)
            };
        }
        self.select(Some(key.to_string()));
        // Let the engine take one look at the device (its throttle, mainly).
        let t = Instant::now();
        while t.elapsed() < Duration::from_millis(400) {
            {
                let sh = self.inner.shared.lock().unwrap();
                if sh.live.status.device.as_deref() == Some(key) && sh.live.status.connected {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(10));
        }
        self.enable(armed_ok)
    }

    /// The user confirmed taking over armed vehicle `sysid`, which the
    /// joystick moved to and waits for. Refused if it now waits for another
    /// vehicle (the active vehicle changed while the user confirmed).
    pub fn take_over(&self, sysid: u8) -> Result<(), JoyError> {
        let mut sh = self.inner.shared.lock().unwrap();
        let Some(s) = sh.session.as_mut() else {
            return Err(JoyError::NoVehicle);
        };
        if s.target.0 != sysid {
            return Err(JoyError::VehicleMoved);
        }
        s.armed_ok.insert(sysid);
        Ok(())
    }

    /// Whether any window of the app has focus.
    pub fn set_focused(&self, focused: bool) {
        self.inner.shared.lock().unwrap().focused = focused;
    }

    /// Start sending. `armed_ok` confirms taking over an armed vehicle.
    pub fn enable(&self, armed_ok: bool) -> Result<(), JoyError> {
        let gcs = &self.inner.gcs;
        let mut sh = self.inner.shared.lock().unwrap();
        if sh.session.is_some() {
            return Ok(());
        }
        // The on-screen sticks need no joystick support of the system: Android
        // has none here (gilrs), and they are its only sticks.
        let on_screen = sh.store.selected.as_deref() == Some(VIRTUAL_KEY);
        if let (Some(e), false) = (&sh.status.error, on_screen) {
            return Err(JoyError::NoBackend(e.clone()));
        }
        let key = match (&sh.store.selected, sh.status.connected) {
            (Some(k), true) => k.clone(),
            _ => return Err(JoyError::NoDevice),
        };
        if gcs.is_replaying() {
            return Err(JoyError::Replaying);
        }
        let target = gcs.target();
        if target.0 == 0 {
            return Err(JoyError::NoVehicle);
        }
        let profile = sh.store.profiles.get(&key).cloned().unwrap_or_default();
        let (kind, output) = vehicle_check(gcs, profile.output)?;
        // Its channel map says which stick is the throttle: turned on before
        // that has arrived, the joystick waits for it and checks the sticks then.
        let waiting = map_unknown(gcs, target.0, kind, output, sh.live.roles_of)
            .then_some(JoyError::ParamsLoading);
        let thr = sh.live.norm.get(sh.live.roles[2]).copied().flatten();
        if let (None, Some(e)) = (&waiting, thr.and_then(|v| throttle_off_rest(v, kind.class))) {
            return Err(e);
        }
        let armed = gcs.telemetry().armed;
        if armed && !armed_ok {
            return Err(JoyError::ArmedNeedsConfirm);
        }
        sh.session = Some(Session {
            key,
            url: open_link(gcs),
            target,
            kind,
            output,
            last: [None; CHANNELS],
            armed,
            waiting: waiting.clone(),
            drove: waiting.is_none(),
            armed_ok: if armed {
                HashSet::from([target.0])
            } else {
                HashSet::new()
            },
        });
        sh.status.enabled = true;
        sh.status.output = Some(output);
        sh.status.stopped = None;
        sh.status.vehicle = Some(target.0);
        sh.status.waiting = waiting;
        let st = sh.status.clone();
        drop(sh);
        if st.waiting.is_none() {
            gcs.log_joystick(true, "user");
        }
        (self.inner.sink)(JoyEvent::Status(st));
        Ok(())
    }

    /// Stop sending and hand control back to the RC transmitter.
    pub fn disable(&self) {
        self.stop(StopReason::User);
    }

    /// Stop on app exit (releases overrides).
    pub fn shutdown(&self) {
        self.stop(StopReason::Shutdown);
        self.inner.stop.store(true, Ordering::SeqCst);
    }

    fn stop(&self, why: StopReason) {
        let mut sh = self.inner.shared.lock().unwrap();
        let Some(s) = sh.session.take() else {
            return;
        };
        sh.status.enabled = false;
        sh.status.focus_paused = false;
        sh.status.stopped = Some(why);
        sh.status.vehicle = None;
        sh.status.waiting = None;
        let st = sh.status.clone();
        drop(sh);
        // Screen presses for an ArduSub stop riding on the joystick's frames.
        self.inner.gcs.joystick_stopped();
        // Nothing was sent to a vehicle it was still waiting for.
        if s.output == OutputMode::RcOverride && why != StopReason::LinkLost && s.waiting.is_none()
        {
            // Several times: one lost UDP packet must not leave the override in place
            // (ArduPilot would still time it out after RC_OVERRIDE_TIME).
            for _ in 0..3 {
                let _ = self.inner.gcs.send(&mix::release(s.target.0, s.target.1));
            }
        }
        let reason = serde_json::to_value(why)
            .ok()
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_default();
        // Turned off while it still waited for its first vehicle: it was never on.
        if s.drove {
            self.inner.gcs.log_joystick(false, &reason);
        }
        (self.inner.sink)(JoyEvent::Status(st));
    }

    // ------------------------------------------------------------ loop

    fn run(&self, factory: BackendFactory) {
        let mut backend: Option<Box<dyn Backend>> = match factory() {
            Ok(b) => Some(b),
            Err(e) => {
                log::warn!("joystick input unavailable: {e}");
                let mut sh = self.inner.shared.lock().unwrap();
                sh.status.error = Some(e);
                let st = sh.status.clone();
                drop(sh);
                (self.inner.sink)(JoyEvent::Status(st));
                None
            }
        };
        let mut next = Instant::now();
        let mut mem = ButtonChannels::default();
        let mut presses: Vec<Press> = Vec::new();
        // Relays this joystick toggled, and when.
        let mut relays: HashMap<u8, (bool, Instant)> = HashMap::new();
        // The gimbal axes were off centre last tick (a stop is still owed).
        let mut gimbal_moving = false;
        let mut ranges: [Option<(u16, u16)>; CHANNELS] = [None; CHANNELS];
        let mut trims: [Option<u16>; CHANNELS] = [None; CHANNELS];
        let mut roles = [0usize, 1, 2, 3];
        let mut roles_of: Option<u8> = None;
        let mut params_at = Instant::now() - Duration::from_secs(10);
        let mut last_status = Status::default();
        let mut last_target = (0u8, 0u8);
        // The vehicle the joystick just left, to hand back to its RC transmitter.
        let mut release: Option<(u8, u8)> = None;
        // ... and to stop the gimbal it was turning there.
        let mut stop_gimbal: Option<(u8, u8)> = None;
        while !self.inner.stop.load(Ordering::SeqCst) {
            let rate = {
                let sh = self.inner.shared.lock().unwrap();
                sh.store
                    .selected
                    .as_ref()
                    .and_then(|k| sh.store.profiles.get(k))
                    .map(|p| p.rate_hz)
                    .unwrap_or(25)
                    .clamp(10, 50)
            };
            let period = Duration::from_secs_f32(1.0 / rate as f32);
            let wait = next.saturating_duration_since(Instant::now());
            match backend.as_mut() {
                Some(b) => b.pump(wait),
                // Nothing to read but the on-screen sticks, at the profile's rate while shown.
                None if self.inner.virt.lock().unwrap().is_some() => thread::sleep(wait),
                None => thread::sleep(wait.max(Duration::from_millis(100))),
            }
            next = (next + period).max(Instant::now());
            let mut devices = backend.as_ref().map(|b| b.devices()).unwrap_or_default();
            if let Some((at, v)) = *self.inner.virt.lock().unwrap() {
                if at.elapsed() < VIRTUAL_TIMEOUT {
                    devices.push(virtual_device(v));
                }
            }

            // A newly active vehicle: read its calibration and channel map now.
            let target_now = self.inner.gcs.target();
            let waiting = {
                let sh = self.inner.shared.lock().unwrap();
                sh.session
                    .as_ref()
                    .map(|s| s.waiting.is_some() || s.target != target_now)
            };
            if target_now != last_target {
                last_target = target_now;
                params_at = Instant::now() - Duration::from_secs(10);
                // Latched button channels belong to the vehicle it left.
                mem = ButtonChannels::default();
                relays.clear();
            }
            // Waiting to drive a newly active vehicle: follow its parameters
            // as they arrive, so the stick check uses its channel map.
            if waiting == Some(true) {
                params_at = Instant::now() - Duration::from_secs(10);
            }
            // The vehicle's radio calibration and channel map, once a second.
            if params_at.elapsed() > Duration::from_secs(1) {
                params_at = Instant::now();
                let g = &self.inner.gcs;
                // Before the values: one that arrives meanwhile is read next time.
                let own =
                    g.param("RCMAP_THROTTLE").is_some() || g.params_owner() == Some(target_now.0);
                roles_of = own.then_some(target_now.0);
                for (i, r) in ranges.iter_mut().enumerate() {
                    let n = i + 1;
                    *r = match (
                        g.param(&format!("RC{n}_MIN")),
                        g.param(&format!("RC{n}_MAX")),
                    ) {
                        (Some(lo), Some(hi)) => Some((lo as u16, hi as u16)),
                        _ => None,
                    };
                    trims[i] = g.param(&format!("RC{n}_TRIM")).map(|v| v as u16);
                }
                let rc = |name: &str, d: usize| {
                    g.param(name)
                        .map(|v| v as usize)
                        .filter(|v| (1..=CHANNELS).contains(v))
                        .map(|v| v - 1)
                        .unwrap_or(d)
                };
                roles = [
                    rc("RCMAP_ROLL", 0),
                    rc("RCMAP_PITCH", 1),
                    rc("RCMAP_THROTTLE", 2),
                    rc("RCMAP_YAW", 3),
                ];
            }

            let mut to_fire: Vec<Action> = Vec::new();
            // The vehicle the joystick drives on this tick (not one it waits for).
            let driven: Option<u8>;
            // Releases for a vehicle the joystick no longer drives.
            let mut let_go: Vec<((u8, u8), Action)> = Vec::new();
            let mut stop_why: Option<StopReason> = None;
            let mut send: Option<mavcraft_core::mavlink::dialects::ardupilotmega::MavMessage> =
                None;
            {
                let mut sh = self.inner.shared.lock().unwrap();
                let sel = sh.store.selected.clone();
                let dev: Option<&RawDevice> = sel
                    .as_ref()
                    .and_then(|k| devices.iter().find(|d| &d.key == k));
                sh.status.connected = dev.is_some();
                let needs_focus = dev.is_some_and(|d| d.needs_focus);
                sh.status.device_name = dev.map(|d| d.name.clone()).or_else(|| {
                    sel.as_ref()
                        .and_then(|k| sh.store.profiles.get(k))
                        .map(|p| p.name.clone())
                });
                if sh.status.error.is_none() && backend.is_none() {
                    sh.status.error = Some("unavailable".into());
                }

                // A first-seen device gets a profile; inputs it reports are remembered.
                if let (Some(k), Some(d)) = (&sel, dev) {
                    let p =
                        sh.store
                            .profiles
                            .entry(k.clone())
                            .or_insert_with(|| match &d.gamepad {
                                _ if k == VIRTUAL_KEY => virtual_profile(),
                                Some(s) => Profile::gamepad_default(&d.name, s),
                                None => Profile {
                                    name: d.name.clone(),
                                    ..Default::default()
                                },
                            });
                    let mut changed = false;
                    for a in &d.axes {
                        if !p.axes.contains(&a.id) {
                            p.axes.push(a.id.clone());
                            changed = true;
                        }
                    }
                    for b in &d.buttons {
                        if !p.button_ids.contains(&b.id) {
                            p.button_ids.push(b.id.clone());
                            changed = true;
                        }
                    }
                    if changed && sh.dirty.is_none() {
                        sh.dirty = Some(Instant::now());
                    }
                }
                if sh
                    .dirty
                    .is_some_and(|t| t.elapsed() > Duration::from_secs(2))
                {
                    sh.dirty = None;
                    save(&sh);
                }

                let profile = sel
                    .as_ref()
                    .and_then(|k| sh.store.profiles.get(k))
                    .cloned()
                    .unwrap_or_default();
                let kind = self.inner.gcs.vehicle_kind();
                // MANUAL_CONTROL carries roll, pitch, throttle and yaw from
                // channels 1-4, whatever the vehicle's channel map says.
                // While sending, by what is sent: the profile can change meanwhile.
                let output = match sh.session.as_ref().filter(|s| s.waiting.is_none()) {
                    Some(s) => s.output,
                    None => resolve_output(profile.output, kind.firmware, kind.class),
                };
                let roles = match output {
                    OutputMode::ManualControl => [0, 1, 2, 3],
                    _ => roles,
                };
                let mut values: Values = HashMap::new();
                if let Some(d) = dev {
                    for i in d.axes.iter().chain(d.buttons.iter()) {
                        values.insert(i.id.clone(), i.value);
                    }
                }
                let norm = mix::channels(&profile, &values, &mut mem);
                let mut range = [(0u16, 0u16); CHANNELS];
                let mut pwm = [None; CHANNELS];
                let mut centre = if kind.firmware == Firmware::ArduPilot {
                    let ground = matches!(kind.class, VehicleClass::Rover | VehicleClass::Boat);
                    mix::centres(&trims, roles, ground)
                } else {
                    [None; CHANNELS]
                };
                for i in 0..CHANNELS {
                    range[i] = mix::range(&profile.channels[i], ranges[i]);
                    // The profile's own range has no trim to go with it.
                    if !profile.channels[i].vehicle_range {
                        centre[i] = None;
                    }
                    pwm[i] = norm[i].map(|v| mix::pwm(v, range[i].0, range[i].1, centre[i]));
                }

                // Session checks.
                let g = &self.inner.gcs;
                if let Some(s) = sh.session.as_mut() {
                    let target = g.target();
                    let link = open_link(g);
                    // Heard over another of its links now, with the one it
                    // was driven over still open: carry on.
                    if target == s.target
                        && link != s.url
                        && s.url.as_ref().is_some_and(|u| g.link_is_open(u))
                    {
                        s.url = link.clone();
                    }
                    if dev.is_none() {
                        stop_why = Some(StopReason::DeviceLost);
                    } else if g.is_replaying() {
                        stop_why = Some(StopReason::Replay);
                    } else if target.0 == 0 || (target == s.target && link != s.url) {
                        stop_why = Some(StopReason::LinkLost);
                    } else if target != s.target && !g.fleet().iter().any(|v| v.sysid == s.target.0)
                    {
                        // The vehicle it drove left (its link closed) and
                        // another became active on its own: stop, don't move.
                        stop_why = Some(StopReason::LinkLost);
                    } else if target != s.target {
                        // Another vehicle is active: move to it, and hand the
                        // one it drove back to its RC transmitter.
                        let old = s.target;
                        if s.waiting.is_none() {
                            if s.output == OutputMode::RcOverride {
                                release = Some(s.target);
                            }
                            if s.armed {
                                s.armed_ok.insert(s.target.0);
                            } else {
                                s.armed_ok.remove(&s.target.0);
                            }
                        }
                        log::info!("joystick: vehicle {} -> {}", s.target.0, target.0);
                        s.target = target;
                        s.url = link;
                        s.last = [None; CHANNELS];
                        s.armed = false;
                        s.waiting = Some(JoyError::SticksOff);
                        // A gimbal it was turning stops (on the vehicle it left).
                        if gimbal_moving {
                            gimbal_moving = false;
                            stop_gimbal = Some(old);
                        }
                    } else if s.waiting.is_none() && !same_vehicle(g.vehicle_kind(), s.kind) {
                        stop_why = Some(StopReason::VehicleChanged);
                    }
                    // Moved to this vehicle: send once it is safe to.
                    if stop_why.is_none() && s.waiting.is_some() {
                        let armed = g.telemetry().armed;
                        s.waiting = match vehicle_check(g, profile.output) {
                            Err(e) => Some(e),
                            Ok((kind, output))
                                if map_unknown(g, target.0, kind, output, roles_of) =>
                            {
                                Some(JoyError::ParamsLoading)
                            }
                            Ok(_) if armed && !s.armed_ok.contains(&target.0) => {
                                Some(JoyError::ArmedNeedsConfirm)
                            }
                            Ok((kind, output)) => match handover_sticks(&norm, roles, kind.class) {
                                Some(e) => Some(e),
                                None => {
                                    s.kind = kind;
                                    s.output = output;
                                    None
                                }
                            },
                        };
                        if s.waiting.is_none() {
                            g.log_joystick(true, if s.drove { "vehicle_changed" } else { "user" });
                            s.drove = true;
                        }
                    }
                    if stop_why.is_none() && s.waiting.is_none() {
                        s.armed = g.telemetry().armed;
                    }
                }
                driven = sh
                    .session
                    .as_ref()
                    .filter(|s| s.waiting.is_none())
                    .map(|s| s.target.0);
                let (vehicle, waiting, output) = match &sh.session {
                    Some(s) => (Some(s.target.0), s.waiting.clone(), Some(s.output)),
                    None => (None, None, sh.status.output),
                };
                sh.status.vehicle = vehicle;
                sh.status.waiting = waiting;
                sh.status.output = output;

                // Buttons fire only while sending.
                presses.resize(profile.buttons.len(), Press::default());
                // On, and (unless waiting to drive a newly active vehicle) sending.
                let on = sh.session.is_some() && stop_why.is_none();
                let driving = sh
                    .session
                    .as_ref()
                    .filter(|s| on && s.waiting.is_none())
                    .map(|s| s.target);
                let enabled = driving.is_some();
                // Stopped, or driving another vehicle, with a button still
                // held: the vehicle it was pressed for gets its release now.
                for p in presses.iter_mut() {
                    if p.held.as_ref().is_some_and(|(v, _)| Some(*v) != driving) {
                        let_go.extend(p.held.take());
                    }
                }
                for (b, p) in profile.buttons.iter().zip(presses.iter_mut()) {
                    let down = !b.input.is_empty() && mix::pressed(&values, &b.input);
                    match (down, p.since) {
                        (true, None) => {
                            *p = Press {
                                since: Some(Instant::now()),
                                ..Default::default()
                            }
                        }
                        (false, Some(_)) => {
                            if let Some((_, a)) = p.held.take() {
                                to_fire.push(a);
                            }
                            *p = Press::default();
                        }
                        _ => {}
                    }
                    if let Some(t) = p.since {
                        if !p.fired && t.elapsed() >= Duration::from_millis(b.hold_ms as u64) {
                            p.fired = true;
                            // The disable button works while waiting too.
                            if on && b.action == Action::DisableJoystick {
                                stop_why = Some(StopReason::Button);
                            } else if enabled {
                                match &b.action {
                                    Action::None | Action::DisableJoystick => {}
                                    Action::RelayToggle { relay } => {
                                        let t = self.inner.gcs.telemetry();
                                        let own =
                                            relays.get(relay).map(|&(on, at)| (on, at.elapsed()));
                                        let on =
                                            !relay_is_on(*relay, t.relay_present, t.relay_on, own);
                                        relays.insert(*relay, (on, Instant::now()));
                                        to_fire.push(Action::Relay { relay: *relay, on });
                                    }
                                    a => {
                                        p.held = on_release(a).zip(driving).map(|(a, v)| (v, a));
                                        to_fire.push(a.clone());
                                    }
                                }
                            }
                        }
                    }
                }

                // Output.
                let paused = needs_focus && !sh.focused;
                // Gimbal axes: rates while off centre, then one stop.
                if profile.gimbal.active() || gimbal_moving {
                    let (pitch, yaw) = if enabled && !paused {
                        mix::gimbal_rates(&profile, &values)
                    } else {
                        (0.0, 0.0)
                    };
                    let moving = pitch != 0.0 || yaw != 0.0;
                    if moving || gimbal_moving {
                        to_fire.push(Action::GimbalRate { pitch, yaw });
                    }
                    gimbal_moving = moving;
                }
                if stop_why.is_none() {
                    if let Some(s) = sh.session.as_mut().filter(|s| s.waiting.is_none()) {
                        let mut out = norm;
                        if paused {
                            match profile.focus {
                                FocusPolicy::Hold => out = s.last,
                                FocusPolicy::Neutral => {
                                    out = s.last;
                                    for r in [roles[0], roles[1], roles[3]] {
                                        if out[r].is_some() {
                                            out[r] = Some(0.0);
                                        }
                                    }
                                }
                                FocusPolicy::Release => out = [None; CHANNELS],
                            }
                        } else {
                            s.last = norm;
                        }
                        let released = paused && profile.focus == FocusPolicy::Release;
                        send = match s.output {
                            // Nothing to release with MANUAL_CONTROL: just stop sending.
                            OutputMode::ManualControl if released => None,
                            _ if released => Some(mix::release(s.target.0, s.target.1)),
                            OutputMode::ManualControl => {
                                let mut bits = 0u32;
                                for (n, id) in profile.button_ids.iter().take(32).enumerate() {
                                    if !paused && mix::pressed(&values, id) {
                                        bits |= 1 << n;
                                    }
                                }
                                // ArduSub buttons pressed on the screen ride along once.
                                bits |= g.take_sub_buttons(s.target.0, bits);
                                Some(mix::manual_control(&out, bits, s.target.0))
                            }
                            _ => {
                                let mut p = [None; CHANNELS];
                                for i in 0..CHANNELS {
                                    p[i] = out[i]
                                        .map(|v| mix::pwm(v, range[i].0, range[i].1, centre[i]));
                                }
                                Some(mix::rc_override(&p, s.target.0, s.target.1))
                            }
                        };
                    }
                }
                sh.status.focus_paused = paused && sh.session.is_some();

                sh.live = Live {
                    status: sh.status.clone(),
                    devices: device_views(&devices, &sh.store),
                    axes: dev.map(|d| views(&d.axes)).unwrap_or_default(),
                    buttons: dev.map(|d| views(&d.buttons)).unwrap_or_default(),
                    norm: norm.to_vec(),
                    pwm: pwm.to_vec(),
                    range: range.to_vec(),
                    roles,
                    roles_of,
                };
            }
            if let Some((sys, comp)) = stop_gimbal.take() {
                if let Err(e) = self
                    .inner
                    .gcs
                    .send_to_vehicle(sys, &mix::gimbal_stop(sys, comp))
                {
                    log::debug!("joystick gimbal stop {sys}: {e}");
                }
            }
            if let Some((sys, comp)) = release.take() {
                // Several times, as when stopping. A vehicle that left the
                // fleet has nothing to release.
                for _ in 0..3 {
                    if let Err(e) = self
                        .inner
                        .gcs
                        .send_to_vehicle(sys, &mix::release(sys, comp))
                    {
                        log::debug!("joystick release {sys}: {e}");
                        break;
                    }
                }
            }
            for ((sys, comp), a) in let_go {
                if self.inner.gcs.target().0 == sys {
                    let _ = self.inner.actions.lock().unwrap().send((sys, a));
                } else if let Action::Servo { servo, pwm } = a {
                    for _ in 0..3 {
                        let m = mix::set_servo(sys, comp, servo, pwm);
                        if let Err(e) = self.inner.gcs.send_to_vehicle(sys, &m) {
                            log::debug!("joystick servo release {sys}: {e}");
                            break;
                        }
                    }
                }
            }
            if let Some(m) = send {
                if let Err(e) = self.inner.gcs.send(&m) {
                    log::debug!("joystick send: {e}");
                }
            }
            if let Some(why) = stop_why {
                // Not to a vehicle it only waited to drive: nobody flew that
                // one with the joystick, and it may be on a mission.
                let loss_mode = (why == StopReason::DeviceLost && driven.is_some())
                    .then(|| {
                        let sh = self.inner.shared.lock().unwrap();
                        sh.store
                            .selected
                            .as_ref()
                            .and_then(|k| sh.store.profiles.get(k))
                            .map(|p| p.loss_mode.clone())
                    })
                    .flatten()
                    .filter(|m| !m.is_empty());
                self.stop(why);
                if let Some(mode) = loss_mode {
                    to_fire.push(Action::Mode { mode });
                }
                presses.iter_mut().for_each(|p| *p = Press::default());
            }
            if !to_fire.is_empty() {
                let tx = self.inner.actions.lock().unwrap();
                // While it waits, only a gimbal is told to stop, on the active vehicle.
                let to = driven.unwrap_or(target_now.0);
                for a in to_fire {
                    let _ = tx.send((to, a));
                }
            }
            let st = self.status();
            if st != last_status {
                // Session changes were announced by enable/stop already; this covers the rest.
                if st.enabled == last_status.enabled {
                    (self.inner.sink)(JoyEvent::Status(st.clone()));
                }
                last_status = st;
            }
        }
    }

    #[allow(deprecated)] // DO_MOUNT_CONFIGURE: still what ArduPilot mounts take for a mode
    fn do_action(&self, sysid: u8, a: Action) {
        // An action waits here while an earlier one waits for its answer. If
        // another vehicle became active meanwhile, it is refused, not sent there.
        let g = &self.inner.gcs.for_vehicle(Some(sysid));
        // Streams from the sticks: no event per tick, only failures logged.
        match a {
            Action::GimbalRate { pitch, yaw } => {
                if let Some(part) = g.first_gimbal() {
                    if let Err(e) = g.gimbal_rate(part, pitch, yaw) {
                        log::debug!("joystick gimbal: {e}");
                    }
                }
                return;
            }
            Action::ZoomStop => {
                if let Some(part) = g.payload().cameras.iter().find(|c| c.can_zoom) {
                    let part = PartRef {
                        comp: part.comp,
                        device: part.device,
                    };
                    let _ = g.camera_zoom(part, Zoom::Step(0));
                }
                return;
            }
            _ => {}
        }
        let gimbal = || {
            g.first_gimbal()
                .ok_or(mavcraft_core::Error::NotForVehicle("gimbal".into()))
        };
        let zoom_cam = || {
            g.payload()
                .cameras
                .iter()
                .find(|c| c.can_zoom)
                .map(|c| PartRef {
                    comp: c.comp,
                    device: c.device,
                })
                .ok_or(mavcraft_core::Error::NotForVehicle("zoom".into()))
        };
        let c = |cmd: MavCmd, p: [f32; 7]| g.command_long(cmd, p);
        let r = match &a {
            Action::None | Action::DisableJoystick | Action::RelayToggle { .. } => Ok(()),
            // TAKEOFF / AUTO / Start mission on a disarmed vehicle would
            // do nothing (and a copter in AUTO then can't be armed): not
            // sent; the app asks "Needs arming first" on `not_armed`.
            Action::Mode { mode } if arm_first(g, Some(mode)) => {
                Err(mavcraft_core::Error::NotArmed)
            }
            Action::StartMission if arm_first(g, None) => Err(mavcraft_core::Error::NotArmed),
            Action::Mode { mode } => g.set_mode(mode),
            Action::Arm => g.arm(true, false),
            Action::Disarm => g.arm(false, false),
            Action::Rtl => g.return_to_launch(),
            Action::Land => g.land(),
            Action::StartMission => g.start_mission(),
            Action::Relay { relay, on } => g.set_relay(*relay, *on),
            Action::RelayRepeat {
                relay,
                count,
                period_s,
            } => c(
                MavCmd::MAV_CMD_DO_REPEAT_RELAY,
                [*relay as f32, *count as f32, *period_s, 0.0, 0.0, 0.0, 0.0],
            ),
            Action::Servo { servo, pwm } | Action::ServoHold { servo, pwm, .. } => c(
                MavCmd::MAV_CMD_DO_SET_SERVO,
                [*servo as f32, *pwm as f32, 0.0, 0.0, 0.0, 0.0, 0.0],
            ),
            Action::ServoRepeat {
                servo,
                pwm,
                count,
                period_s,
            } => c(
                MavCmd::MAV_CMD_DO_REPEAT_SERVO,
                [
                    *servo as f32,
                    *pwm as f32,
                    *count as f32,
                    *period_s,
                    0.0,
                    0.0,
                    0.0,
                ],
            ),
            // A camera found on the vehicle takes it the way it speaks;
            // otherwise the autopilot's camera trigger, as before.
            Action::CameraTrigger => match g.first_camera(false) {
                Some((part, _)) => g.camera_photo(part),
                None => c(
                    MavCmd::MAV_CMD_DO_DIGICAM_CONTROL,
                    [0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                ),
            },
            Action::GimbalCenter => gimbal().and_then(|p| g.gimbal_point(p, 0.0, 0.0, false, true)),
            Action::GimbalNadir => {
                gimbal().and_then(|p| g.gimbal_point(p, -90.0, 0.0, false, true))
            }
            Action::GimbalRetract => gimbal().and_then(|p| g.gimbal_mode(p, GimbalMode::Retract)),
            Action::VideoToggle => match g.first_camera(true) {
                Some((part, recording)) => g.camera_video(part, !recording),
                None => Err(mavcraft_core::Error::NotForVehicle("video".into())),
            },
            Action::ZoomIn => zoom_cam().and_then(|p| g.camera_zoom(p, Zoom::Step(1))),
            Action::ZoomOut => zoom_cam().and_then(|p| g.camera_zoom(p, Zoom::Step(-1))),
            Action::GimbalRate { .. } | Action::ZoomStop => Ok(()),
            Action::GimbalMode { mode } => g.aiming().command_long(
                MavCmd::MAV_CMD_DO_MOUNT_CONFIGURE,
                [*mode as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            ),
        };
        let err = r.as_ref().err().and_then(|e| serde_json::to_value(e).ok());
        let code = r.as_ref().err().map(|_| {
            err.as_ref()
                .and_then(|v| v.get("code").and_then(|c| c.as_str().map(String::from)))
                .unwrap_or_else(|| "io".into())
        });
        let detail = err.and_then(|v| v.get("detail").cloned());
        (self.inner.sink)(JoyEvent::Action {
            action: a,
            ok: r.is_ok(),
            code,
            detail,
        });
    }
}

/// What letting go of a button sends, for one that acts for as long as it is held.
fn on_release(a: &Action) -> Option<Action> {
    match *a {
        Action::ServoHold {
            servo, release_pwm, ..
        } => Some(Action::Servo {
            servo,
            pwm: release_pwm,
        }),
        Action::ZoomIn | Action::ZoomOut => Some(Action::ZoomStop),
        _ => None,
    }
}

/// How long the joystick's own last toggle of a relay is newer than what the
/// vehicle reports.
const RELAY_REPORT_LAG: Duration = Duration::from_secs(1);

/// Whether `relay` is on: as the vehicle reports it (`present` and `on` of
/// RELAY_STATUS), so a relay switched some other way toggles right. `own` is
/// what the joystick last set, and how long ago: it counts for a moment, until
/// the report catches up, and where the vehicle reports nothing.
fn relay_is_on(relay: u8, present: u16, on: u16, own: Option<(bool, Duration)>) -> bool {
    let bit = 1u16.checked_shl(relay.into()).unwrap_or(0);
    match own {
        Some((set, ago)) if ago < RELAY_REPORT_LAG || present & bit == 0 => set,
        _ => on & bit != 0,
    }
}

/// Disarmed, and `mode` (or Start mission when `None`) waits for arming.
fn arm_first(g: &Gcs, mode: Option<&str>) -> bool {
    if g.telemetry().armed {
        return false;
    }
    let kind = g.vehicle_kind();
    match mode {
        Some(m) => mavcraft_core::autopilot::waits_for_arming(kind, m).is_some(),
        None => kind.commands().mission.is_some(),
    }
}

const VIRTUAL_NAME: &str = "On-screen sticks";
const VIRTUAL_AXES: [&str; 4] = ["a0", "a1", "a2", "a3"];

fn virtual_sticks() -> crate::profile::GamepadSticks {
    crate::profile::GamepadSticks {
        left_x: Some("a0".into()),
        left_y: Some("a1".into()),
        right_x: Some("a2".into()),
        right_y: Some("a3".into()),
    }
}

/// The on-screen sticks' starting profile: mode 2 like a gamepad, with its
/// four axes known up front and no deadzone (the sticks are exact).
pub fn virtual_profile() -> Profile {
    let mut p = Profile::gamepad_default(VIRTUAL_NAME, &virtual_sticks());
    p.channels.iter_mut().for_each(|c| c.deadzone = 0.0);
    p.axes = VIRTUAL_AXES.iter().map(|a| a.to_string()).collect();
    p
}

fn virtual_device(v: [f32; 4]) -> RawDevice {
    let ids = VIRTUAL_AXES;
    let labels = ["LeftStickX", "LeftStickY", "RightStickX", "RightStickY"];
    RawDevice {
        key: VIRTUAL_KEY.into(),
        name: VIRTUAL_NAME.into(),
        axes: (0..4)
            .map(|i| crate::input::RawInput {
                id: ids[i].into(),
                label: labels[i].into(),
                value: v[i],
            })
            .collect(),
        buttons: Vec::new(),
        gamepad: Some(virtual_sticks()),
        needs_focus: false,
    }
}

/// The link of the active vehicle while it is open: not one that failed and is
/// being opened again, where another vehicle may answer.
fn open_link(gcs: &Gcs) -> Option<String> {
    gcs.vehicle_link().filter(|u| gcs.link_is_open(u))
}

/// Auto: MANUAL_CONTROL for PX4 and ArduSub, RC override otherwise.
/// The active vehicle can be driven with this profile: its type is supported
/// and, for RC override on ArduPilot, it accepts overrides from this GCS.
fn vehicle_check(gcs: &Gcs, output: OutputMode) -> Result<(Kind, OutputMode), JoyError> {
    let kind = gcs.vehicle_kind();
    if !kind.supported() {
        return Err(JoyError::UnsupportedVehicle);
    }
    let output = resolve_output(output, kind.firmware, kind.class);
    if output == OutputMode::RcOverride && gcs.firmware() == Firmware::ArduPilot {
        // SYSID_MYGCS (MAV_GCS_SYSID from 4.7, which can also accept a
        // range up to MAV_GCS_SYSID_HI).
        if let Some(id) = gcs.param("SYSID_MYGCS") {
            let ours = mavcraft_core::gcs::our_sysid() as f64;
            let hi = gcs.param("MAV_GCS_SYSID_HI").unwrap_or(0.0);
            let accepted = id.round() == ours || (hi >= id && (id..=hi).contains(&ours));
            if !accepted {
                return Err(JoyError::MyGcs(id.round() as u32));
            }
        }
    }
    Ok((kind, output))
}

/// RC override on ArduPilot: whether its channel map and the GCS id it accepts
/// have yet to arrive, or the map to be read (`roles_of`: the vehicle whose map
/// the sticks are checked by). Nothing is sent before they have. A firmware
/// built without them has its whole list held and goes by the defaults.
fn map_unknown(gcs: &Gcs, sysid: u8, kind: Kind, output: OutputMode, roles_of: Option<u8>) -> bool {
    output == OutputMode::RcOverride
        && kind.firmware == Firmware::ArduPilot
        && (roles_of != Some(sysid)
            || (gcs.param("SYSID_MYGCS").is_none() && gcs.params_owner() != Some(sysid)))
}

/// Sticks off centre by more than this hold a handover to another vehicle.
const HANDOVER_CENTRE: f32 = 0.1;

/// Why a vehicle can't be driven with the throttle at `v`. A low throttle is
/// idle in the air, but full reverse on a rover or boat and full descent on a
/// sub: those stand still at centre.
fn throttle_off_rest(v: f32, class: VehicleClass) -> Option<JoyError> {
    match class {
        VehicleClass::Rover | VehicleClass::Boat | VehicleClass::Sub => {
            (v.abs() > HANDOVER_CENTRE).then_some(JoyError::SticksOff)
        }
        _ => (v > 0.05).then_some(JoyError::ThrottleHigh),
    }
}

/// Why the sticks can't be handed to another vehicle yet: throttle not at rest
/// for its `class`, or roll, pitch or yaw off centre. `norm` is the shaped
/// channels, `roles` the roll, pitch, throttle and yaw channels.
pub fn handover_sticks(
    norm: &[Option<f32>],
    roles: [usize; 4],
    class: VehicleClass,
) -> Option<JoyError> {
    let at = |i: usize| norm.get(i).copied().flatten();
    if let Some(e) = at(roles[2]).and_then(|v| throttle_off_rest(v, class)) {
        return Some(e);
    }
    [roles[0], roles[1], roles[3]]
        .into_iter()
        .any(|r| at(r).is_some_and(|v| v.abs() > HANDOVER_CENTRE))
        .then_some(JoyError::SticksOff)
}

pub fn resolve_output(o: OutputMode, fw: Firmware, class: VehicleClass) -> OutputMode {
    match o {
        OutputMode::Auto if fw == Firmware::Px4 || class == VehicleClass::Sub => {
            OutputMode::ManualControl
        }
        OutputMode::Auto => OutputMode::RcOverride,
        o => o,
    }
}

fn views(list: &[crate::input::RawInput]) -> Vec<InputView> {
    list.iter()
        .map(|i| InputView {
            id: i.id.clone(),
            label: i.label.clone(),
            value: (i.value * 1000.0).round() / 1000.0,
        })
        .collect()
}

/// Connected devices first, then saved profiles of unplugged ones.
fn device_views(devices: &[RawDevice], store: &Store) -> Vec<DeviceView> {
    let mut out: Vec<DeviceView> = devices
        .iter()
        .map(|d| DeviceView {
            key: d.key.clone(),
            name: d.name.clone(),
            connected: true,
            has_profile: store.profiles.contains_key(&d.key),
        })
        .collect();
    for (k, p) in &store.profiles {
        if !out.iter().any(|d| &d.key == k) {
            out.push(DeviceView {
                key: k.clone(),
                name: p.name.clone(),
                connected: false,
                has_profile: true,
            });
        }
    }
    // The on-screen sticks are always listed, so they can be set up while
    // hidden (not connected until they are shown on the Fly view).
    if !out.iter().any(|d| d.key == VIRTUAL_KEY) {
        out.push(DeviceView {
            key: VIRTUAL_KEY.into(),
            name: VIRTUAL_NAME.into(),
            connected: false,
            has_profile: false,
        });
    }
    out
}

fn save(sh: &Shared) {
    let Some(path) = &sh.path else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    match serde_json::to_vec_pretty(&sh.store) {
        Ok(b) => {
            // Write then rename, so a crash never leaves half a file.
            let tmp = path.with_extension("json.tmp");
            if std::fs::write(&tmp, b)
                .and_then(|_| std::fs::rename(&tmp, path))
                .is_err()
            {
                log::warn!("could not save joystick profiles to {}", path.display());
            }
        }
        Err(e) => log::warn!("joystick profiles: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::Source;

    #[test]
    fn a_relay_toggles_from_what_the_vehicle_reports() {
        let ago = Duration::from_secs;
        // Switched on in the Outputs drawer or by the mission.
        assert!(relay_is_on(1, 0b11, 0b10, None));
        assert!(relay_is_on(1, 0b11, 0b10, Some((false, ago(5)))));
        assert!(!relay_is_on(0, 0b11, 0b10, Some((true, ago(5)))));
        // Pressed again before the next report.
        assert!(relay_is_on(0, 0b11, 0, Some((true, ago(0)))));
        // Nothing reported: what the joystick set.
        assert!(!relay_is_on(0, 0, 0, None));
        assert!(relay_is_on(0, 0, 0, Some((true, ago(60)))));
        assert!(!relay_is_on(200, 0xffff, 0xffff, None));
    }

    #[test]
    fn handover_needs_centred_sticks() {
        let roles = [0, 1, 2, 3];
        let handover_sticks =
            |n: &[Option<f32>], r| super::handover_sticks(n, r, VehicleClass::Copter);
        let mut n = vec![Some(0.0); CHANNELS];
        assert_eq!(handover_sticks(&n, roles), None);
        // Throttle low is fine, above centre is not.
        n[2] = Some(-1.0);
        assert_eq!(handover_sticks(&n, roles), None);
        n[2] = Some(0.3);
        assert_eq!(handover_sticks(&n, roles), Some(JoyError::ThrottleHigh));
        n[2] = Some(0.0);
        // Small wobble passes; a pushed stick holds it.
        n[3] = Some(-0.05);
        assert_eq!(handover_sticks(&n, roles), None);
        n[0] = Some(0.5);
        assert_eq!(handover_sticks(&n, roles), Some(JoyError::SticksOff));
        // Channels follow the vehicle's RCMAP; unmapped ones don't count.
        assert_eq!(handover_sticks(&n, [4, 1, 2, 3]), None);
        n[0] = None;
        assert_eq!(handover_sticks(&n, roles), None);
    }

    #[test]
    fn a_low_throttle_is_reverse_on_the_ground_and_in_water() {
        use VehicleClass::*;
        for class in [Rover, Boat, Sub] {
            for v in [-1.0, -0.2, 0.2, 1.0] {
                assert_eq!(throttle_off_rest(v, class), Some(JoyError::SticksOff));
            }
            assert_eq!(throttle_off_rest(0.05, class), None);
        }
        for class in [Copter, Plane] {
            assert_eq!(throttle_off_rest(-1.0, class), None);
            assert_eq!(throttle_off_rest(0.2, class), Some(JoyError::ThrottleHigh));
        }
        let mut n = vec![Some(0.0); CHANNELS];
        n[2] = Some(-1.0);
        assert!(handover_sticks(&n, [0, 1, 2, 3], Rover).is_some());
    }

    #[test]
    fn on_screen_sticks_always_listed() {
        let v = device_views(&[], &Store::default());
        assert_eq!(v.len(), 1);
        assert_eq!(v[0].key, VIRTUAL_KEY);
        assert!(!v[0].connected);

        // Shown: listed once, connected.
        let v = device_views(&[virtual_device([0.0; 4])], &Store::default());
        assert_eq!(v.iter().filter(|d| d.key == VIRTUAL_KEY).count(), 1);
        assert!(v[0].connected);
    }

    #[test]
    fn on_screen_profile_is_mode_2_without_deadzone() {
        let p = virtual_profile();
        let axis = |ch: usize| match &p.channels[ch].source {
            Source::Axis { input } => input.clone(),
            _ => String::new(),
        };
        assert_eq!(
            [axis(0), axis(1), axis(2), axis(3)],
            ["a2", "a3", "a1", "a0"]
        );
        assert!(p.channels[1].reverse);
        assert!(p.channels.iter().all(|c| c.deadzone == 0.0));
        assert_eq!(p.axes, ["a0", "a1", "a2", "a3"]);
    }
}
