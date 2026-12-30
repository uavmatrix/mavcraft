#![allow(deprecated)] // REQUEST_DATA_STREAM etc. are still what ArduPilot honours
//! A small simulated ArduCopter-like vehicle that speaks enough MAVLink for the
//! ground station to be tried and tested without hardware: heartbeat and
//! telemetry, arming, flight modes, takeoff, missions (upload, download, AUTO),
//! RTL, LAND, the parameter protocol, and the setup flows: 6-position
//! accelerometer calibration, onboard compass calibration, motor test,
//! live RC input, and flying from a joystick (RC_CHANNELS_OVERRIDE or
//! MANUAL_CONTROL) in the pilot-controlled modes.
//!
//! The flight model is deliberately simple kinematics, not physics. For real
//! testing use ArduPilot or PX4 SITL.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavConnection, MavHeader, Message as _};
use num_traits::FromPrimitive;

mod camera;
pub mod files;
pub mod highalt;
pub mod params;
mod payload;
mod proximity;
mod px4;
mod remote_log;
mod renames;
pub mod rtk;
pub mod scripting;
pub mod shell;
mod tour;
mod transponder;
pub mod wifi_bridge;

pub use tour::TourRole;
mod traffic;

const COMPID: u8 = 1;
/// Default home position: Oslo, near the fjord. Latitude, longitude, altitude (m AMSL).
const DEFAULT_HOME: (f64, f64, f32) = (59.91180, 10.75090, 30.0);

/// How a simulated vehicle identifies itself.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SimOptions {
    /// MAVLink system id (1..=250). Also written to `SYSID_THISMAV` (or PX4's `MAV_SYS_ID`).
    pub sysid: u8,
    /// Home position: latitude and longitude in degrees, altitude in metres AMSL.
    pub home: (f64, f64, f32),
    /// Speak PX4 instead of ArduPilot.
    pub px4: bool,
    /// ArduPilot 4.7 parameter names and units (`RTL_ALT_M`, `MAV_SYSID`,
    /// `ARMING_SKIPCHK`...) instead of 4.6's.
    pub ardupilot_47: bool,
    /// A little noise on the reported attitude, like a real IMU: two
    /// simulators then never send the same ATTITUDE. Off by default, so
    /// a vehicle standing still reports the same attitude every time.
    pub imu_noise: bool,
    /// Another number is another flight controller: with the same `sysid` it
    /// still reports a serial number of its own.
    pub board: u8,
    /// Say in MISSION_CURRENT whether there is a mission on board, as newer
    /// autopilots do. Off by default, like older ones.
    pub tells_mission: bool,
}

impl Default for SimOptions {
    fn default() -> Self {
        Self {
            sysid: 1,
            home: DEFAULT_HOME,
            px4: false,
            ardupilot_47: false,
            imu_noise: false,
            board: 0,
            tells_mission: false,
        }
    }
}

/// Home position for the `index`th vehicle of a demo fleet: the default home
/// shifted about 12 m east per index, so the vehicles sit side by side.
/// Index 0 is the default home.
pub fn fleet_home(index: usize) -> (f64, f64, f32) {
    fleet_layout_home(index, index + 1, FleetLayout::Line, 12.0)
}

/// How a simulated swarm stands on the ground before takeoff.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum FleetLayout {
    /// Side by side, west to east.
    #[default]
    Line,
    /// Rows from the north-west corner, as square as the count allows.
    Grid,
    /// On a circle around the default home, neighbours `spacing` apart.
    Circle,
}

impl FleetLayout {
    /// "line", "grid" or "circle"; anything else is a line.
    pub fn parse(s: &str) -> FleetLayout {
        match s {
            "grid" => FleetLayout::Grid,
            "circle" => FleetLayout::Circle,
            _ => FleetLayout::Line,
        }
    }
}

/// Smallest and largest ground spacing of a simulated swarm, metres.
pub const MIN_FLEET_SPACING: f32 = 3.0;
pub const MAX_FLEET_SPACING: f32 = 50.0;

/// Home of the `index`th of `count` vehicles in `layout`, neighbours
/// `spacing` metres apart (clamped to 3-50 m).
pub fn fleet_layout_home(
    index: usize,
    count: usize,
    layout: FleetLayout,
    spacing: f32,
) -> (f64, f64, f32) {
    let sp = if spacing.is_finite() {
        spacing.clamp(MIN_FLEET_SPACING, MAX_FLEET_SPACING)
    } else {
        12.0
    };
    let count = count.max(1);
    let (dn, de) = match layout {
        FleetLayout::Line => (0.0, sp * index as f32),
        FleetLayout::Grid => {
            let cols = (count as f32).sqrt().ceil().max(1.0) as usize;
            (-sp * (index / cols) as f32, sp * (index % cols) as f32)
        }
        FleetLayout::Circle => {
            if count == 1 {
                (0.0, 0.0)
            } else {
                // Chord between neighbours = spacing.
                let r = if count == 2 {
                    sp / 2.0
                } else {
                    sp / (2.0 * (std::f32::consts::PI / count as f32).sin())
                };
                let a = std::f32::consts::TAU * index as f32 / count as f32;
                (r * a.cos(), r * a.sin())
            }
        }
    };
    let (lat, lon) = offset_ll(DEFAULT_HOME.0, DEFAULT_HOME.1, dn, de);
    (lat, lon, DEFAULT_HOME.2)
}

// ArduCopter custom modes
const STABILIZE: u32 = 0;
const ALT_HOLD: u32 = 2;
const AUTO: u32 = 3;
const GUIDED: u32 = 4;
const LOITER: u32 = 5;
const RTL: u32 = 6;
const CIRCLE: u32 = 7;
const LAND: u32 = 9;
const POSHOLD: u32 = 16;
const BRAKE: u32 = 17;
const SMART_RTL: u32 = 21;

const ACCEL_SUCCESS: u32 = 16_777_215;
const MAG_CAL_SECS: f32 = 6.0;

/// A circle the vehicle flies around (see `Vehicle::orbit`).
#[derive(Debug, Clone, Copy)]
struct SimOrbit {
    lat: f64,
    lon: f64,
    radius: f32,
    rate: f32,
    alt: f32,
    angle: f32,
}

#[derive(Clone)]
struct Item {
    command: MavCmd,
    frame: MavFrame,
    p: [f32; 4],
    x: i32,
    y: i32,
    z: f32,
}

/// Heading offset while flying to a point, as if holding against a crosswind.
const CRAB_RAD: f32 = 0.14;

struct Vehicle {
    armed: bool,
    mode: u32,
    lat: f64,
    lon: f64,
    alt: f32, // relative to home
    vn: f32,
    ve: f32,
    vd: f32,
    yaw: f32,
    roll: f32,
    pitch: f32,
    target_alt: Option<f32>,
    battery: f32, // 0..1
    mission: Vec<Item>,
    /// Geofence and rally items (MAV_MISSION_TYPE_FENCE / _RALLY), stored as sent.
    fence: Vec<Item>,
    rally: Vec<Item>,
    wp: u16,
    rtl_phase: u8,
    params: Vec<(String, f32, MavParamType)>,
    texts: Vec<(MavSeverity, String)>,
    t0: Instant,
    /// Messages to send on the next tick (e.g. accel-cal position requests).
    outbox: Vec<MavMessage>,
    /// DataFlash streaming to the ground station (LOG_BACKEND_TYPE MAVLink).
    remote_log: remote_log::RemoteLog,
    /// 6-position accelerometer calibration: the position we are waiting for.
    accel_pos: Option<u32>,
    /// Onboard compass calibration: start time and autosave flag.
    mag_cal: Option<(Instant, bool)>,
    /// Motor test: first motor (1-based), percent, end time, motor count.
    motor_test: Option<(u8, f32, Instant, u8, f32)>,
    /// PWM set by hand on outputs 1-16 (MAV_CMD_DO_SET_SERVO); 0 = not set.
    servo_set: [u16; 16],
    /// Relays switched on, one bit per instance (MAV_CMD_DO_SET_RELAY).
    relays: u16,
    /// Speak PX4 instead of ArduPilot.
    px4: bool,
    /// Show parameters under ArduPilot 4.7 names (see `renames`).
    ap47: bool,
    /// PX4: the mode reported in HEARTBEAT, and the behaviour it was chosen for.
    px4_mode: u32,
    px4_for: u32,
    /// PX4: the calibration being narrated.
    cal: Option<px4::CalRun>,
    /// Ground station sticks: when they last arrived, roll, pitch (forward
    /// positive), throttle and yaw in -1..1 (throttle 0 = hover), and the
    /// overridden PWM per channel (0 = not overridden) to echo in RC_CHANNELS.
    pilot: Option<(Instant, [f32; 4], [u16; 8])>,
    /// MAVLink system id this vehicle sends as and accepts targeted messages for.
    sysid: u8,
    board: u8,
    /// Reports whether it holds a mission ([`SimOptions::tells_mission`]).
    tells_mission: bool,
    /// Home position (lat, lon, alt AMSL).
    home: (f64, f64, f32),
    /// EKF origin (lat, lon, alt AMSL): set from the first GPS fix, which the
    /// simulator has from the start, so it starts at home.
    origin: Option<(f64, f64, f32)>,
    /// Guided target from DO_REPOSITION (lat, lon, alt above home).
    guided: Option<(f64, f64, f32)>,
    /// Circling (ArduCopter CIRCLE, PX4 Orbit): centre, radius (m), rate
    /// (rad/s, positive clockwise), altitude above home and the current angle
    /// from the centre (radians from north).
    orbit: Option<SimOrbit>,
    /// GPS fix, satellites and HDOP x100.
    gps: (GpsFixType, u8, u16),
    /// Simulated seconds since start (advances with `step`).
    clock: f32,
    /// When it was switched on, for the time since boot in its messages.
    boot: Instant,
    /// A timed loiter in AUTO ends at this clock time.
    hold_until: Option<f32>,
    /// Demo mode: the scripted show, while it runs.
    tour: Option<tour::Tour>,
    /// The gimbal and camera on board.
    payload: payload::Payload,
    /// A MAVLink camera on its own component, with a definition file.
    cam: Option<camera::SimCamera>,
    /// A MavESP8266 WiFi module on component 240.
    wifi: Option<wifi_bridge::SimBridge>,
    /// The ADS-B transponder (used while ADSB_TYPE is 3 or 4).
    pub(crate) transponder: transponder::Transponder,
    /// Cruise speed from DO_CHANGE_SPEED, m/s, until the next mode change.
    speed: Option<f32>,
}

impl Vehicle {
    fn new(opts: &SimOptions) -> Self {
        let mut v = Self {
            armed: false,
            mode: STABILIZE,
            lat: opts.home.0,
            lon: opts.home.1,
            alt: 0.0,
            vn: 0.0,
            ve: 0.0,
            vd: 0.0,
            yaw: 0.6,
            roll: 0.0,
            pitch: 0.0,
            target_alt: None,
            battery: 1.0,
            mission: Vec::new(),
            fence: Vec::new(),
            rally: Vec::new(),
            wp: 0,
            rtl_phase: 0,
            params: params::defaults(),
            texts: vec![
                (
                    MavSeverity::MAV_SEVERITY_INFO,
                    "ArduCopter V4.6.0 (mavcraft-sim)".into(),
                ),
                (MavSeverity::MAV_SEVERITY_INFO, "Frame: QUAD/X".into()),
                (
                    MavSeverity::MAV_SEVERITY_NOTICE,
                    "EKF3 IMU0 is using GPS".into(),
                ),
            ],
            t0: Instant::now(),
            outbox: Vec::new(),
            remote_log: Default::default(),
            accel_pos: None,
            mag_cal: None,
            motor_test: None,
            servo_set: [0; 16],
            relays: 0,
            px4: false,
            ap47: false,
            px4_mode: 0,
            px4_for: 0,
            cal: None,
            pilot: None,
            sysid: opts.sysid,
            board: opts.board,
            tells_mission: opts.tells_mission,
            home: opts.home,
            origin: Some(opts.home),
            guided: None,
            orbit: None,
            gps: (GpsFixType::GPS_FIX_TYPE_RTK_FIXED, 18, 70),
            clock: 0.0,
            boot: Instant::now(),
            hold_until: None,
            tour: None,
            payload: Default::default(),
            cam: None,
            wifi: None,
            transponder: Default::default(),
            speed: None,
        };
        if opts.px4 {
            v.px4 = true;
            v.params = px4::params();
            v.px4_mode = px4::reported(v.mode);
            v.px4_for = v.mode;
            v.texts = vec![
                (
                    MavSeverity::MAV_SEVERITY_INFO,
                    "PX4 v1.18.0 (mavcraft-sim)".into(),
                ),
                (
                    MavSeverity::MAV_SEVERITY_INFO,
                    "Airframe: 4001 Generic Quadcopter".into(),
                ),
                (MavSeverity::MAV_SEVERITY_INFO, "[ekf2] using GPS".into()),
            ];
            v.set_param("MAV_SYS_ID", opts.sysid as f32);
        } else {
            v.set_param("SYSID_THISMAV", opts.sysid as f32);
            v.ap47 = opts.ardupilot_47;
        }
        v
    }

    /// Set a parameter's value if this vehicle has it.
    fn set_param(&mut self, name: &str, value: f32) {
        if let Some(p) = self.params.iter_mut().find(|p| p.0 == name) {
            p.1 = value;
        }
    }

    /// HEARTBEAT.custom_mode: ArduCopter's number, or PX4's packed mode.
    fn custom_mode(&mut self) -> u32 {
        if !self.px4 {
            return self.mode;
        }
        if self.mode != self.px4_for {
            // The simulator changed behaviour on its own (mission end, RTL landing...).
            self.px4_mode = px4::reported(self.mode);
            self.px4_for = self.mode;
        }
        self.px4_mode
    }

    /// Enter a PX4 mode. False when the mode can't be entered now.
    fn set_px4_mode(&mut self, custom_mode: u32) -> bool {
        let Some(b) = px4::behaviour(custom_mode) else {
            return false;
        };
        if custom_mode == px4::TAKEOFF {
            if !self.armed {
                return false;
            }
            let alt = self.param("MIS_TAKEOFF_ALT").max(1.0);
            self.mode = GUIDED;
            self.target_alt = Some(alt);
        } else if !self.set_mode(b) {
            return false;
        } else if b == LOITER || b == POSHOLD || b == ALT_HOLD {
            self.target_alt = Some(self.alt);
        }
        self.px4_mode = custom_mode;
        self.px4_for = self.mode;
        true
    }

    /// Cruise speed in m/s and return altitude in metres, from either firmware's parameters.
    fn wp_speed(&self) -> f32 {
        if let Some(s) = self.speed {
            return s;
        }
        if self.px4 {
            self.param("MPC_XY_CRUISE").max(1.0)
        } else {
            self.param("WPNAV_SPEED") / 100.0
        }
    }

    fn rtl_alt(&self) -> f32 {
        if self.px4 {
            self.param("RTL_RETURN_ALT")
        } else {
            self.param("RTL_ALT") / 100.0
        }
    }

    /// PX4 per-tick behaviour: takeoff hands over to Hold, calibrations narrate.
    fn px4_tick(&mut self) {
        if !self.px4 {
            return;
        }
        if self.px4_mode == px4::TAKEOFF {
            if let Some(t) = self.target_alt {
                if (self.alt - t).abs() < 0.3 {
                    self.say(MavSeverity::MAV_SEVERITY_INFO, "Takeoff complete, holding");
                    self.mode = LOITER;
                    self.px4_mode = px4::HOLD;
                    self.px4_for = LOITER;
                }
            }
        }
        if let Some(mut run) = self.cal.take() {
            let mut texts = Vec::new();
            let finished = run.due(&mut texts);
            for t in texts {
                let sev = if t.contains("failed") || t.contains("cancelled") {
                    MavSeverity::MAV_SEVERITY_CRITICAL
                } else {
                    MavSeverity::MAV_SEVERITY_INFO
                };
                self.say(sev, t);
            }
            if finished {
                for (name, v) in run.effects.iter() {
                    if let Some(p) = self.params.iter_mut().find(|p| p.0 == *name) {
                        p.1 = *v;
                    }
                }
            } else {
                self.cal = Some(run);
            }
        }
    }

    fn accel_request(&mut self, pos: u32) {
        self.accel_pos = if pos <= 6 { Some(pos) } else { None };
        let text = match pos {
            1 => "Place vehicle level and press any key.",
            2 => "Place vehicle on its LEFT side and press any key.",
            3 => "Place vehicle on its RIGHT side and press any key.",
            4 => "Place vehicle nose DOWN and press any key.",
            5 => "Place vehicle nose UP and press any key.",
            6 => "Place vehicle on its BACK and press any key.",
            ACCEL_SUCCESS => "Calibration successful",
            _ => "Calibration FAILED",
        };
        self.say(MavSeverity::MAV_SEVERITY_CRITICAL, text);
        self.outbox
            .push(MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: pos as f32,
                command: MavCmd::MAV_CMD_ACCELCAL_VEHICLE_POS,
                target_system: 255,
                target_component: 190,
                ..Default::default()
            }));
    }

    /// PWM on motor output `n` (1-based) right now.
    fn motor_pwm(&self, n: u8) -> u16 {
        if let Some((first, pct, until, count, secs)) = self.motor_test {
            let now = Instant::now();
            if now < until {
                // Sequence: each motor runs `secs` in turn.
                let elapsed = secs * count as f32 - (until - now).as_secs_f32();
                let cur = first + (elapsed / secs.max(0.1)) as u8;
                if cur == n {
                    return 1100 + (pct * 8.0) as u16;
                }
            }
        }
        if self.armed {
            1100 + ((45.0 - self.vd * 8.0).clamp(0.0, 100.0) * 8.0) as u16
        } else {
            1000
        }
    }

    /// PWM on a non-motor output `n` (1-based): what was set by hand, else trim.
    fn output_pwm(&self, n: usize) -> u16 {
        match self.servo_set[n - 1] {
            0 => self.param(&format!("SERVO{n}_TRIM")) as u16,
            pwm => pwm,
        }
    }

    /// Relays with a function, as RELAY_STATUS reports them.
    fn relays_present(&self) -> u16 {
        (0..16u16)
            .filter(|i| self.param(&format!("RELAY{}_FUNCTION", i + 1)) > 0.0)
            .fold(0, |m, i| m | (1 << i))
    }

    /// PARAM_VALUE for a stored parameter, under its 4.7 name when asked to.
    fn param_value(&self, name: &str, val: f32, t: MavParamType, i: u16, n: u16) -> MavMessage {
        if self.ap47 {
            let (name, val, t) = renames::out(name, val, t);
            return param_value(false, &name, val, t, i, n);
        }
        param_value(self.px4, name, val, t, i, n)
    }

    /// The stored name for a name a ground station sent (`None`: no such parameter).
    fn stored_name(&self, name: &str) -> Option<String> {
        if self.ap47 {
            renames::stored_name(name).map(String::from)
        } else {
            Some(name.into())
        }
    }

    /// ArduPilot runs a transponder driver that takes GCS control.
    fn transponder_on(&self) -> bool {
        !self.px4 && matches!(self.param("ADSB_TYPE") as i32, 3 | 4)
    }

    fn param(&self, name: &str) -> f32 {
        self.params
            .iter()
            .find(|p| p.0 == name)
            .map(|p| p.1)
            .unwrap_or(0.0)
    }

    /// Keep an uploaded (or cleared) list. ArduPilot keeps its own home in
    /// slot 0 of the flight plan.
    fn store_list(&mut self, mt: MavMissionType, mut items: Vec<Item>) {
        match mt {
            MavMissionType::MAV_MISSION_TYPE_FENCE => self.fence = items,
            MavMissionType::MAV_MISSION_TYPE_RALLY => self.rally = items,
            _ => {
                let received = !items.is_empty();
                if received && !self.px4 {
                    items[0] = home_item(self.home);
                }
                self.mission = items;
                if received {
                    self.say(MavSeverity::MAV_SEVERITY_INFO, "Mission received");
                }
            }
        }
    }

    fn say(&mut self, sev: MavSeverity, s: impl Into<String>) {
        self.texts.push((sev, s.into()));
    }

    fn on_ground(&self) -> bool {
        self.alt <= 0.05
    }

    fn set_mode(&mut self, mode: u32) -> bool {
        let ok = matches!(
            mode,
            STABILIZE
                | ALT_HOLD
                | AUTO
                | GUIDED
                | LOITER
                | RTL
                | LAND
                | POSHOLD
                | BRAKE
                | SMART_RTL
                | CIRCLE
        );
        if !ok {
            return false;
        }
        let first = if self.px4 { 0 } else { 1 };
        if mode == AUTO && self.mission.len() < first + 1 {
            self.say(
                MavSeverity::MAV_SEVERITY_WARNING,
                "Mode change to AUTO failed: no mission",
            );
            return false;
        }
        // A new destination in the same mode keeps the speed; a mode change resets it.
        if mode != self.mode {
            self.speed = None;
        }
        self.mode = mode;
        self.target_alt = None;
        self.guided = None;
        self.orbit = None;
        if mode == CIRCLE && !self.px4 {
            // Like ArduCopter: the centre is CIRCLE_RADIUS ahead, or here with
            // "start at centre" (CIRCLE_OPTIONS bit 2).
            let r = self.param("CIRCLE_RADIUS") / 100.0;
            let ahead = if self.param("CIRCLE_OPTIONS") as i32 & 4 != 0 {
                0.0
            } else {
                r
            };
            let (lat, lon) = offset_ll(
                self.lat,
                self.lon,
                ahead * self.yaw.cos(),
                ahead * self.yaw.sin(),
            );
            let rate = self.param("CIRCLE_RATE").to_radians();
            self.start_orbit(lat, lon, r, rate, self.alt);
        }
        if mode == AUTO {
            // Like ArduPilot with MIS_RESTART = 0 (and PX4): an airborne
            // vehicle resumes its mission at the current item. It starts over
            // only on the ground, or when the mission is finished.
            let done = self.wp < first as u16
                || self.wp as usize >= self.mission.len()
                || self.mission[self.wp as usize].command == MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH;
            if done || self.on_ground() {
                self.wp = first as u16;
            }
        }
        if mode == RTL || mode == SMART_RTL {
            self.rtl_phase = 0;
        }
        true
    }

    /// Start circling a centre: `rate` rad/s, positive clockwise.
    fn start_orbit(&mut self, lat: f64, lon: f64, radius: f32, rate: f32, alt: f32) {
        let (dn, de) = ne_offset(lat, lon, self.lat, self.lon);
        let angle = if dn.abs() + de.abs() < 0.1 {
            self.yaw
        } else {
            de.atan2(dn)
        };
        self.orbit = Some(SimOrbit {
            lat,
            lon,
            radius: radius.max(0.0),
            rate,
            alt: alt.max(1.0),
            angle,
        });
    }

    /// One step around the orbit: the target point moves along the circle
    /// once the vehicle is on it; until then it flies out to it.
    fn step_orbit(&mut self, dt: f32) {
        let Some(mut o) = self.orbit else {
            return self.hold(dt);
        };
        if !self.px4 && self.mode == CIRCLE {
            // ArduCopter takes radius changes live (rate only on entry).
            o.radius = self.param("CIRCLE_RADIUS") / 100.0;
        }
        let (dn, de) = ne_offset(o.lat, o.lon, self.lat, self.lon);
        let off = ((dn * dn + de * de).sqrt() - o.radius).abs();
        if off < 3.0 && o.radius > 0.5 {
            o.angle = (o.angle + o.rate * dt).rem_euclid(std::f32::consts::TAU);
        }
        let (lat, lon) = offset_ll(
            o.lat,
            o.lon,
            o.radius * o.angle.cos(),
            o.radius * o.angle.sin(),
        );
        let speed = (o.rate.abs() * o.radius).max(2.0) * 1.5;
        self.fly_to(lat, lon, o.alt, speed, dt);
        // Nose to the centre, like both autopilots' default.
        if off < 3.0 {
            self.yaw = (-de).atan2(-dn);
        }
        self.orbit = Some(o);
    }

    /// Move towards a target position at `speed` m/s horizontally. Returns remaining distance.
    fn fly_to(&mut self, lat: f64, lon: f64, alt: f32, speed: f32, dt: f32) -> f32 {
        let (dn, de) = ne_offset(self.lat, self.lon, lat, lon);
        let dist = (dn * dn + de * de).sqrt();
        let s = speed.min(dist / dt.max(1e-3));
        if dist > 0.5 {
            let k = s / dist;
            self.vn += (dn * k - self.vn) * (dt * 1.5).min(1.0);
            self.ve += (de * k - self.ve) * (dt * 1.5).min(1.0);
            // Crab a little into a steady crosswind, so heading and course
            // over ground differ the way they do on a real vehicle.
            self.yaw = de.atan2(dn) - CRAB_RAD;
        } else {
            self.vn *= 0.8;
            self.ve *= 0.8;
        }
        self.climb_to(alt, 2.5, dt);
        dist
    }

    fn climb_to(&mut self, alt: f32, rate: f32, _dt: f32) {
        let err = alt - self.alt;
        let vz = err.clamp(-rate, rate);
        self.vd = -vz;
    }

    fn hold(&mut self, dt: f32) {
        self.vn *= (1.0 - 2.0 * dt).max(0.0);
        self.ve *= (1.0 - 2.0 * dt).max(0.0);
        if let Some(t) = self.target_alt {
            self.climb_to(t, 2.5, dt);
        } else {
            self.vd = 0.0;
        }
    }

    /// Fresh ground station sticks (an override times out after a second).
    fn sticks(&self) -> Option<[f32; 4]> {
        self.pilot
            .filter(|(t, _, _)| t.elapsed() < Duration::from_secs(1))
            .map(|(_, s, _)| s)
    }

    /// Pilot-controlled modes follow the sticks: velocity, climb rate and yaw rate.
    fn fly_sticks(&mut self, s: [f32; 4], dt: f32) {
        let [roll, pitch, thr, yaw] = s.map(|v| if v.abs() < 0.05 { 0.0 } else { v });
        let max = if self.mode == STABILIZE { 12.0 } else { 8.0 };
        let (sy, cy) = self.yaw.sin_cos();
        let (fwd, right) = (pitch * max, roll * max);
        let k = (dt * 2.0).min(1.0);
        self.vn += (fwd * cy - right * sy - self.vn) * k;
        self.ve += (fwd * sy + right * cy - self.ve) * k;
        self.yaw = (self.yaw + yaw * 1.5 * dt).rem_euclid(std::f32::consts::TAU);
        self.vd = -thr * 3.0;
        if self.on_ground() && self.vd > 0.0 {
            self.vd = 0.0;
        }
        if thr != 0.0 {
            self.target_alt = None;
        } else if self.target_alt.is_none() {
            self.target_alt = Some(self.alt);
        }
    }

    fn step(&mut self, dt: f32) {
        self.clock += dt;
        let pilot_mode = matches!(self.mode, STABILIZE | ALT_HOLD | LOITER | POSHOLD);
        if let (true, true, Some(s)) = (self.armed, pilot_mode, self.sticks()) {
            self.fly_sticks(s, dt);
        } else if !self.armed {
            self.vn = 0.0;
            self.ve = 0.0;
            self.vd = 0.0;
        } else {
            let wp_speed = self.wp_speed();
            match self.mode {
                AUTO => self.step_auto(wp_speed, dt),
                RTL | SMART_RTL => self.step_rtl(wp_speed, dt),
                CIRCLE => self.step_orbit(dt),
                POSHOLD if self.px4 && self.orbit.is_some() => self.step_orbit(dt),
                GUIDED | LOITER if self.guided.is_some() => {
                    let (lat, lon, alt) = self.guided.unwrap();
                    self.fly_to(lat, lon, alt, wp_speed, dt);
                }
                LAND => {
                    self.vn *= 0.9;
                    self.ve *= 0.9;
                    self.vd = if self.alt > 10.0 { 2.5 } else { 0.7 };
                }
                _ => self.hold(dt),
            }
        }
        let (lat, lon) = offset_ll(self.lat, self.lon, self.vn * dt, self.ve * dt);
        self.lat = lat;
        self.lon = lon;
        self.alt = (self.alt - self.vd * dt).max(0.0);
        if self.armed
            && self.on_ground()
            && self.vd > 0.0
            && matches!(self.mode, LAND | RTL | SMART_RTL | AUTO)
        {
            self.armed = false;
            self.vd = 0.0;
            self.say(MavSeverity::MAV_SEVERITY_INFO, "Land complete, disarming");
        }
        // Attitude follows acceleration demand, with a little turbulence.
        let t = self.t0.elapsed().as_secs_f32();
        let flying = self.armed && self.alt > 0.2;
        let turb = if flying { 0.02 } else { 0.002 };
        let (sy, cy) = self.yaw.sin_cos();
        let fwd = self.vn * cy + self.ve * sy;
        let right = -self.vn * sy + self.ve * cy;
        self.pitch = -(fwd / 45.0).clamp(-0.35, 0.35) + turb * (t * 1.7).sin();
        self.roll = (right / 30.0).clamp(-0.45, 0.45) + turb * (t * 2.3).cos();
        if self.armed {
            let draw = if flying { 1.0 / 900.0 } else { 1.0 / 7200.0 };
            self.battery = (self.battery - draw * dt).max(0.0);
        }
    }

    fn step_auto(&mut self, speed: f32, dt: f32) {
        let Some(it) = self.mission.get(self.wp as usize).cloned() else {
            self.mode = LOITER;
            return;
        };
        let advance = match it.command {
            // Already flying above the takeoff altitude: nothing to climb, so
            // the item completes at once (ArduCopter does the same).
            MavCmd::MAV_CMD_NAV_TAKEOFF if !self.on_ground() && self.alt >= it.z - 0.5 => true,
            MavCmd::MAV_CMD_NAV_TAKEOFF => {
                self.climb_to(it.z, 2.5, dt);
                self.vn *= 0.9;
                self.ve *= 0.9;
                (self.alt - it.z).abs() < 0.5
            }
            MavCmd::MAV_CMD_NAV_WAYPOINT
            | MavCmd::MAV_CMD_NAV_LOITER_TIME
            | MavCmd::MAV_CMD_NAV_SPLINE_WAYPOINT => {
                let (lat, lon) = if it.x == 0 && it.y == 0 {
                    (self.lat, self.lon)
                } else {
                    (it.x as f64 / 1e7, it.y as f64 / 1e7)
                };
                let d = self.fly_to(lat, lon, it.z, speed, dt);
                let there = d < 2.0 && (self.alt - it.z).abs() < 1.0;
                if there && it.command == MavCmd::MAV_CMD_NAV_LOITER_TIME {
                    // Hold for param1 seconds once there.
                    let until = *self.hold_until.get_or_insert(self.clock + it.p[0].max(0.0));
                    self.clock >= until
                } else {
                    there
                }
            }
            MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH => {
                self.mode = RTL;
                self.rtl_phase = 0;
                false
            }
            MavCmd::MAV_CMD_NAV_LAND => {
                if it.x != 0 || it.y != 0 {
                    let d = self.fly_to(it.x as f64 / 1e7, it.y as f64 / 1e7, self.alt, speed, dt);
                    if d < 2.0 {
                        self.vd = if self.alt > 10.0 { 2.5 } else { 0.7 };
                    }
                } else {
                    self.vd = if self.alt > 10.0 { 2.5 } else { 0.7 };
                }
                false
            }
            _ => true, // DO_ commands complete immediately
        };
        if advance {
            self.hold_until = None;
            let reached = self.wp;
            self.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Reached command #{reached}"),
            );
            // PX4 says so for the items it flies to only; ArduPilot for a
            // finished command too.
            if !self.px4 || (it.command as u32) < MavCmd::MAV_CMD_NAV_LAST as u32 {
                self.outbox.push(MavMessage::MISSION_ITEM_REACHED(
                    MISSION_ITEM_REACHED_DATA { seq: reached },
                ));
            }
            self.wp += 1;
            if self.wp as usize >= self.mission.len() {
                self.say(
                    MavSeverity::MAV_SEVERITY_INFO,
                    "Mission complete, loitering",
                );
                self.mode = LOITER;
                self.target_alt = Some(self.alt);
            }
        }
    }

    fn step_rtl(&mut self, speed: f32, dt: f32) {
        let rtl_alt = self.rtl_alt().max(self.alt);
        match self.rtl_phase {
            0 => {
                self.climb_to(rtl_alt, 2.5, dt);
                self.vn *= 0.9;
                self.ve *= 0.9;
                if (self.alt - rtl_alt).abs() < 0.5 {
                    self.rtl_phase = 1;
                }
            }
            1 => {
                if self.fly_to(self.home.0, self.home.1, rtl_alt, speed, dt) < 1.5 {
                    self.rtl_phase = 2;
                }
            }
            _ => {
                self.vn *= 0.8;
                self.ve *= 0.8;
                self.vd = if self.alt > 10.0 { 2.5 } else { 0.7 };
            }
        }
    }
}

fn ne_offset(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> (f32, f32) {
    let r = 6_371_000.0;
    let dn = (lat2 - lat1).to_radians() * r;
    let de = (lon2 - lon1).to_radians() * r * lat1.to_radians().cos();
    (dn as f32, de as f32)
}

fn offset_ll(lat: f64, lon: f64, dn: f32, de: f32) -> (f64, f64) {
    let r = 6_371_000.0;
    (
        lat + (dn as f64 / r).to_degrees(),
        lon + (de as f64 / (r * lat.to_radians().cos())).to_degrees(),
    )
}

/// A running simulator. Dropping it stops the threads.
pub struct Sim {
    stop: Arc<AtomicBool>,
    pub address: String,
    /// The MAVLink system id of the simulated vehicle.
    pub sysid: u8,
    /// The vehicle's file system (MAVFTP and onboard logs).
    pub files: Arc<Mutex<files::Files>>,
    /// RTK corrections received.
    pub corrections: Arc<Mutex<rtk::Corrections>>,
    /// The MAVLink shell (PX4) or GPS1 passthrough (ArduPilot).
    pub shell: Arc<Mutex<shell::Shell>>,
    v: Arc<Mutex<Vehicle>>,
}

impl Drop for Sim {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Sim {
    /// Put a MAVLink camera on component 100, with settings described by a
    /// definition file. It serves the file from its own MAVFTP server unless
    /// `uri` names another place (an HTTP server, say).
    pub fn add_camera(&self, uri: Option<String>) {
        self.v.lock().unwrap().cam = Some(camera::SimCamera::new(uri));
    }

    /// Put a MavESP8266 WiFi module on component 240.
    pub fn add_wifi_bridge(&self) {
        self.v.lock().unwrap().wifi = Some(wifi_bridge::SimBridge::new());
    }

    /// A WiFi module setting: (running, saved) 32 bits, and how many times
    /// it restarted.
    pub fn wifi_bridge_value(&self, name: &str) -> Option<(u32, u32, u32)> {
        let v = self.v.lock().unwrap();
        let w = v.wifi.as_ref()?;
        Some((w.value(name)?, w.saved(name)?, w.restarts))
    }

    /// The camera's definition file.
    pub fn camera_definition() -> &'static str {
        camera::DEFINITION
    }

    /// A setting of the camera on component 100, as the camera has it.
    pub fn camera_setting(&self, name: &str) -> Option<f64> {
        self.v.lock().unwrap().cam.as_ref()?.value(name)
    }

    /// Pictures taken and MiB used on its card.
    pub fn camera_card(&self) -> Option<(i32, f32)> {
        let v = self.v.lock().unwrap();
        let c = v.cam.as_ref()?;
        Some((c.images, c.used))
    }

    /// Start a simulator on a MAVLink address, e.g. `udpout:127.0.0.1:14550`
    /// (the GCS listens on udpin 14550) or `tcpin:127.0.0.1:5760`.
    pub fn start(address: &str) -> std::io::Result<Sim> {
        Self::start_with(address, SimOptions::default())
    }

    /// Like [`Sim::start`], but the vehicle is a PX4 quadcopter: PX4 modes,
    /// parameters and calibration protocol.
    pub fn start_px4(address: &str) -> std::io::Result<Sim> {
        Self::start_with(
            address,
            SimOptions {
                px4: true,
                ..SimOptions::default()
            },
        )
    }

    /// Start a simulator with its own system id, home position and firmware.
    /// Several simulators can run at once, each on its own address.
    pub fn start_with(address: &str, opts: SimOptions) -> std::io::Result<Sim> {
        Self::launch(address, opts, None)
    }

    /// Start a simulator in demo mode: it boots like a real autopilot and
    /// flies a mission on its own (see [`TourRole`]) until the ground
    /// station commands it. ArduPilot only.
    pub fn start_tour(address: &str, opts: SimOptions, role: TourRole) -> std::io::Result<Sim> {
        Self::launch(address, SimOptions { px4: false, ..opts }, Some(role))
    }

    fn launch(address: &str, opts: SimOptions, role: Option<TourRole>) -> std::io::Result<Sim> {
        let conn: Arc<mavlink::Connection<MavMessage>> = Arc::new(mavlink::connect(address)?);
        let stop = Arc::new(AtomicBool::new(false));
        let mut vehicle = Vehicle::new(&opts);
        if let Some(role) = role {
            tour::prepare(&mut vehicle, role);
        }
        let v = Arc::new(Mutex::new(vehicle));
        // Outgoing: physics + telemetry
        {
            let (conn, stop, v) = (conn.clone(), stop.clone(), v.clone());
            let (sysid, noise) = (opts.sysid, opts.imu_noise);
            thread::Builder::new()
                .name("sim-tx".into())
                .spawn(move || tx_loop(conn, stop, v, sysid, noise))?;
        }
        let files = Arc::new(Mutex::new(files::Files::new()));
        {
            // Scripts run at boot, like ArduPilot with SCR_ENABLE set.
            let mut v = v.lock().unwrap();
            if !v.px4 && v.param("SCR_ENABLE") > 0.5 {
                let scripts = files.lock().unwrap().scripts();
                for (sev, text) in scripting::run_all(&scripts) {
                    v.say(sev, text);
                }
            }
        }
        let corrections = Arc::new(Mutex::new(rtk::Corrections::default()));
        let shell = Arc::new(Mutex::new(shell::Shell::default()));
        {
            let (conn, stop, v, f) = (conn.clone(), stop.clone(), v.clone(), files.clone());
            let rtk = corrections.clone();
            let sh = shell.clone();
            let sysid = opts.sysid;
            thread::Builder::new()
                .name("sim-rx".into())
                .spawn(move || rx_loop(conn, stop, v, f, rtk, sh, sysid))?;
        }
        Ok(Sim {
            stop,
            address: address.to_string(),
            sysid: opts.sysid,
            files,
            corrections,
            shell,
            v,
        })
    }
}

/// Messages by which the ground station flies the vehicle itself, which ends
/// the demo script for that vehicle. Requests for data and parameters don't.
fn takes_control(msg: &MavMessage) -> bool {
    match msg {
        MavMessage::SET_MODE(_)
        | MavMessage::MISSION_COUNT(_)
        | MavMessage::MISSION_SET_CURRENT(_)
        | MavMessage::MISSION_CLEAR_ALL(_)
        | MavMessage::SET_POSITION_TARGET_GLOBAL_INT(_)
        | MavMessage::MANUAL_CONTROL(_)
        | MavMessage::RC_CHANNELS_OVERRIDE(_) => true,
        MavMessage::COMMAND_LONG(c) => matches!(
            c.command,
            MavCmd::MAV_CMD_COMPONENT_ARM_DISARM
                | MavCmd::MAV_CMD_DO_SET_MODE
                | MavCmd::MAV_CMD_NAV_TAKEOFF
                | MavCmd::MAV_CMD_NAV_LAND
                | MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH
                | MavCmd::MAV_CMD_MISSION_START
                | MavCmd::MAV_CMD_DO_REPOSITION
                | MavCmd::MAV_CMD_DO_CHANGE_SPEED
                | MavCmd::MAV_CMD_DO_SET_HOME
                | MavCmd::MAV_CMD_DO_MOTOR_TEST
        ),
        MavMessage::COMMAND_INT(c) => matches!(
            c.command,
            MavCmd::MAV_CMD_DO_REPOSITION
                | MavCmd::MAV_CMD_DO_SET_ROI_LOCATION
                | MavCmd::MAV_CMD_DO_ORBIT
                | MavCmd::MAV_CMD_DO_SET_HOME
        ),
        _ => false,
    }
}

fn hdr(sysid: u8) -> MavHeader {
    MavHeader {
        system_id: sysid as u32,
        component_id: COMPID,
        sequence: 0,
    }
}

/// The target system of a message the simulator acts on, if it has one.
fn target_system(msg: &MavMessage) -> Option<u8> {
    Some(match msg {
        MavMessage::COMMAND_LONG(m) => m.target_system,
        MavMessage::COMMAND_INT(m) => m.target_system,
        MavMessage::SET_MODE(m) => m.target_system,
        MavMessage::PARAM_REQUEST_LIST(m) => m.target_system,
        MavMessage::PARAM_REQUEST_READ(m) => m.target_system,
        MavMessage::PARAM_SET(m) => m.target_system,
        MavMessage::MISSION_REQUEST_LIST(m) => m.target_system,
        MavMessage::MISSION_REQUEST_INT(m) => m.target_system,
        MavMessage::MISSION_COUNT(m) => m.target_system,
        MavMessage::MISSION_ITEM_INT(m) => m.target_system,
        MavMessage::MISSION_CLEAR_ALL(m) => m.target_system,
        MavMessage::MISSION_SET_CURRENT(m) => m.target_system,
        MavMessage::FILE_TRANSFER_PROTOCOL(m) => m.target_system,
        MavMessage::LOG_REQUEST_LIST(m) => m.target_system,
        MavMessage::LOG_REQUEST_DATA(m) => m.target_system,
        MavMessage::LOG_ERASE(m) => m.target_system,
        MavMessage::SERIAL_CONTROL(m) => m.target_system,
        _ => return None,
    })
}

fn wrap_pi(a: f32) -> f32 {
    let tau = std::f32::consts::TAU;
    (a + std::f32::consts::PI).rem_euclid(tau) - std::f32::consts::PI
}

/// PID_TUNING for the axes in GCS_PID_MASK (bit 0 roll, 1 pitch, 2 yaw), as
/// ArduPilot sends it: desired and achieved rate in deg/s and the terms. The
/// target leads the measured rate a little, so the graph looks like a
/// controller following it.
fn pid_tuning(
    mask: u32,
    rate: [f32; 3],
    prev: [f32; 3],
    gains: [f32; 3],
    t: f32,
) -> Vec<MavMessage> {
    let axes = [
        PidTuningAxis::PID_TUNING_ROLL,
        PidTuningAxis::PID_TUNING_PITCH,
        PidTuningAxis::PID_TUNING_YAW,
    ];
    (0..3)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| {
            let achieved = rate[i].to_degrees();
            let lead = (rate[i] - prev[i]).to_degrees() * 2.0;
            let wiggle = (t * (5.0 + i as f32 * 1.7)).sin() * 1.5;
            let desired = achieved + lead + wiggle;
            let err = desired - achieved;
            MavMessage::PID_TUNING(PID_TUNING_DATA {
                axis: axes[i],
                desired,
                achieved,
                FF: 0.0,
                P: gains[i] * err * 0.01,
                I: (t * 0.3 + i as f32).sin() * 0.02,
                D: -lead * gains[i] * 0.0005,
                SRate: 0.0,
                PDmod: 1.0,
            })
        })
        .collect()
}

fn tx_loop(
    conn: Arc<mavlink::Connection<MavMessage>>,
    stop: Arc<AtomicBool>,
    v: Arc<Mutex<Vehicle>>,
    _sysid: u8,
    imu_noise: bool,
) {
    let dt = 0.04; // 25 Hz
    let mut tick: u64 = 0;
    let start = v.lock().unwrap().boot;
    // Seeded from the clock: each simulator gets its own noise.
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(1, |d| d.as_nanos() as u64)
        | 1;
    let mut jitter = move || {
        if !imu_noise {
            return 0.0;
        }
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        ((seed >> 40) as f32 / (1u64 << 24) as f32 - 0.5) * 0.002
    };
    let mut prev_att: Option<[f32; 3]> = None;
    let mut prev_rate = [0.0f32; 3];
    while !stop.load(Ordering::SeqCst) {
        let msgs = {
            let mut v = v.lock().unwrap();
            v.step(dt);
            v.px4_tick();
            let mut out = tour::tick(&mut v, dt);
            let (heading, clock) = (v.yaw.to_degrees(), v.clock);
            out.extend(v.payload.tick(dt, heading, clock));
            let boot_ms = start.elapsed().as_millis() as u32;
            let att = [v.roll, v.pitch, v.yaw];
            let rate = prev_att.map_or([0.0; 3], |p| {
                let d = |i: usize| wrap_pi(att[i] - p[i]) / dt;
                [d(0), d(1), d(2)]
            });
            prev_att = Some(att);
            out.push(MavMessage::ATTITUDE(ATTITUDE_DATA {
                time_boot_ms: boot_ms,
                roll: v.roll + jitter(),
                pitch: v.pitch + jitter(),
                yaw: v.yaw + jitter(),
                rollspeed: rate[0],
                pitchspeed: rate[1],
                yawspeed: rate[2],
            }));
            if !v.px4 {
                let mask = v.param("GCS_PID_MASK") as u32;
                let gains = [
                    v.param("ATC_RAT_RLL_P"),
                    v.param("ATC_RAT_PIT_P"),
                    v.param("ATC_RAT_YAW_P"),
                ];
                out.extend(pid_tuning(
                    mask,
                    rate,
                    prev_rate,
                    gains,
                    start.elapsed().as_secs_f32(),
                ));
            }
            prev_rate = rate;
            let hdg = (v.yaw.to_degrees() + 360.0) % 360.0;
            // Position every tick (25 Hz, about what the ground station asks
            // of ArduPilot): at 5 Hz views that move with the vehicle stepped.
            out.push(MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                time_boot_ms: boot_ms,
                lat: (v.lat * 1e7) as i32,
                lon: (v.lon * 1e7) as i32,
                alt: ((v.home.2 + v.alt) * 1000.0) as i32,
                relative_alt: (v.alt * 1000.0) as i32,
                vx: (v.vn * 100.0) as i16,
                vy: (v.ve * 100.0) as i16,
                vz: (v.vd * 100.0) as i16,
                hdg: (hdg * 100.0) as u16,
            }));
            if tick % 5 == 0 {
                let gs = (v.vn * v.vn + v.ve * v.ve).sqrt();
                // Standard atmosphere at the vehicle's height above sea level.
                let amsl = v.home.2 + v.alt;
                out.push(MavMessage::SCALED_PRESSURE(SCALED_PRESSURE_DATA {
                    time_boot_ms: 0,
                    press_abs: 1013.25 * (1.0 - amsl / 44_330.8).max(0.0).powf(5.255_88),
                    press_diff: 0.0,
                    temperature: 2_150,
                    ..Default::default()
                }));
                out.push(MavMessage::VFR_HUD(VFR_HUD_DATA {
                    airspeed: gs,
                    groundspeed: gs,
                    alt: v.home.2 + v.alt,
                    climb: -v.vd,
                    heading: hdg as i16,
                    throttle: if v.armed {
                        (45.0 - v.vd * 8.0).clamp(0.0, 100.0) as u16
                    } else {
                        0
                    },
                }));
                if v.mode == AUTO {
                    if let Some(it) = v.mission.get(v.wp as usize) {
                        let (dn, de) =
                            ne_offset(v.lat, v.lon, it.x as f64 / 1e7, it.y as f64 / 1e7);
                        let brg = (de.atan2(dn).to_degrees() + 360.0) % 360.0;
                        out.push(MavMessage::NAV_CONTROLLER_OUTPUT(
                            NAV_CONTROLLER_OUTPUT_DATA {
                                nav_roll: 0.0,
                                nav_pitch: 0.0,
                                alt_error: it.z - v.alt,
                                aspd_error: 0.0,
                                xtrack_error: 0.0,
                                nav_bearing: ((brg - CRAB_RAD.to_degrees() + 360.0) % 360.0) as i16,
                                target_bearing: brg as i16,
                                wp_dist: (dn * dn + de * de).sqrt() as u16,
                            },
                        ));
                    }
                }
            }
            if tick % 25 == 6 && v.transponder_on() {
                let on_ground = !v.armed || v.alt < 0.5;
                out.push(v.transponder.status(v.clock, on_ground));
            }
            // Demo wingmen leave the traffic to the lead, so each aircraft has one source.
            if tick % 25 == 12 && v.tour.as_ref().is_none_or(|t| t.lead()) {
                // ADS-B traffic at 1 Hz, as from a vehicle with a receiver.
                out.extend(traffic::adsb_at(
                    start.elapsed().as_secs_f32(),
                    (v.home.0, v.home.1),
                ));
            }
            if tick % 25 == 0 {
                let mut base = MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED
                    | MavModeFlag::MAV_MODE_FLAG_STABILIZE_ENABLED;
                if v.armed {
                    base |= MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED;
                }
                out.push(MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                    custom_mode: v.custom_mode(),
                    mavtype: MavType::MAV_TYPE_QUADROTOR,
                    autopilot: if v.px4 {
                        MavAutopilot::MAV_AUTOPILOT_PX4
                    } else {
                        MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA
                    },
                    base_mode: base,
                    system_status: if v.armed {
                        MavState::MAV_STATE_ACTIVE
                    } else {
                        MavState::MAV_STATE_STANDBY
                    },
                    mavlink_version: 3,
                }));
                if !v.px4 && v.param("PRX1_TYPE") != 0.0 {
                    let (n, e) = ne_offset(v.home.0, v.home.1, v.lat, v.lon);
                    let s = proximity::sectors(n, e, v.alt, v.yaw.to_degrees());
                    out.extend(proximity::messages(boot_ms, &s));
                }
                let all = MavSysStatusSensor::all();
                out.push(MavMessage::SYS_STATUS(SYS_STATUS_DATA {
                    onboard_control_sensors_present: all,
                    onboard_control_sensors_enabled: all,
                    onboard_control_sensors_health: all,
                    load: 180,
                    voltage_battery: ((13.2 + 3.6 * v.battery) * 1000.0) as u16,
                    current_battery: if v.armed {
                        if v.alt > 0.2 {
                            1450
                        } else {
                            120
                        }
                    } else {
                        40
                    },
                    battery_remaining: (v.battery * 100.0) as i8,
                    ..Default::default()
                }));
                out.push(battery_status(&v));
                out.push(MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
                    time_usec: 0,
                    lat: (v.lat * 1e7) as i32,
                    lon: (v.lon * 1e7) as i32,
                    alt: ((v.home.2 + v.alt) * 1000.0) as i32,
                    eph: v.gps.2,
                    epv: v.gps.2.saturating_add(40),
                    vel: ((v.vn * v.vn + v.ve * v.ve).sqrt() * 100.0) as u16,
                    cog: (((v.ve.atan2(v.vn).to_degrees() + 360.0) % 360.0) * 100.0) as u16,
                    fix_type: v.gps.0,
                    satellites_visible: v.gps.1,
                    ..Default::default()
                }));
                out.push(MavMessage::HOME_POSITION(HOME_POSITION_DATA {
                    latitude: (v.home.0 * 1e7) as i32,
                    longitude: (v.home.1 * 1e7) as i32,
                    altitude: (v.home.2 * 1000.0) as i32,
                    ..Default::default()
                }));
                out.push(MavMessage::MISSION_CURRENT(MISSION_CURRENT_DATA {
                    seq: v.wp,
                    mission_state: match (v.tells_mission, v.mission.is_empty()) {
                        (false, _) => MissionState::MISSION_STATE_UNKNOWN,
                        (true, true) => MissionState::MISSION_STATE_NO_MISSION,
                        (true, false) => MissionState::MISSION_STATE_NOT_STARTED,
                    },
                    ..Default::default()
                }));
                out.push(MavMessage::EKF_STATUS_REPORT(EKF_STATUS_REPORT_DATA {
                    velocity_variance: 0.05,
                    pos_horiz_variance: 0.04,
                    pos_vert_variance: 0.06,
                    compass_variance: 0.03,
                    terrain_alt_variance: 0.0,
                    flags: EkfStatusFlags::from_bits_truncate(0x3ff),
                    ..Default::default()
                }));
                // A light westerly that veers and gusts a little, so the wind
                // arrow on the HUD and map has something to show.
                let ws = start.elapsed().as_secs_f32();
                let from = (265.0 + 20.0 * (ws / 47.0).sin()).rem_euclid(360.0);
                let speed = 4.2 + 1.3 * (ws / 9.0).sin() + 0.4 * (ws / 2.3).sin();
                if v.px4 {
                    // WIND_COV is where the air goes, NED.
                    let to = (from + 180.0).to_radians();
                    out.push(MavMessage::WIND_COV(WIND_COV_DATA {
                        wind_x: speed * to.cos(),
                        wind_y: speed * to.sin(),
                        wind_z: 0.0,
                        ..Default::default()
                    }));
                } else {
                    out.push(MavMessage::WIND(WIND_DATA {
                        direction: if from > 180.0 { from - 360.0 } else { from },
                        speed,
                        speed_z: 0.0,
                    }));
                }
                let vib = if v.armed { 8.0 } else { 0.5 };
                out.push(MavMessage::VIBRATION(VIBRATION_DATA {
                    vibration_x: vib,
                    vibration_y: vib * 0.9,
                    vibration_z: vib * 1.4,
                    ..Default::default()
                }));
                // Like a SiK ground radio: RSSI and noise wander a little.
                let w = ((tick / 3) % 11) as u8;
                out.push(MavMessage::RADIO_STATUS(RADIO_STATUS_DATA {
                    rssi: 184 + w,
                    remrssi: 190 - w,
                    noise: 41 + w % 4,
                    remnoise: 45 + w % 3,
                    txbuf: 96,
                    rxerrors: 0,
                    fixed: (tick / 200) as u16,
                }));
            }
            // Live RC input: sticks wander so radio calibration has something to show.
            if tick % 4 == 0 {
                let ts = start.elapsed().as_secs_f32();
                let stick = |period: f32, phase: f32| {
                    (1500.0 + 400.0 * ((ts / period + phase) * std::f32::consts::TAU).sin()) as u16
                };
                // Overridden channels show the ground station's values.
                let ov = v
                    .pilot
                    .filter(|(t, _, _)| t.elapsed() < Duration::from_secs(1))
                    .map(|(_, _, p)| p)
                    .unwrap_or([0; 8]);
                let ch = |i: usize, own: u16| if ov[i] != 0 { ov[i] } else { own };
                out.push(MavMessage::RC_CHANNELS(RC_CHANNELS_DATA {
                    time_boot_ms: boot_ms,
                    chancount: 8,
                    chan1_raw: ch(0, stick(7.0, 0.0)),
                    chan2_raw: ch(1, stick(9.0, 0.3)),
                    chan3_raw: ch(2, stick(13.0, 0.75)),
                    chan4_raw: ch(3, stick(11.0, 0.5)),
                    chan5_raw: ch(4, 1165), // flight mode slot 1
                    chan6_raw: ch(5, 1000),
                    chan7_raw: ch(6, 1000),
                    chan8_raw: ch(7, 1500),
                    rssi: 230,
                    ..Default::default()
                }));
                let m = |n| v.motor_pwm(n);
                let o = |n: usize| v.output_pwm(n);
                out.push(MavMessage::SERVO_OUTPUT_RAW(SERVO_OUTPUT_RAW_DATA {
                    time_usec: boot_ms.wrapping_mul(1000),
                    servo1_raw: m(1),
                    servo2_raw: m(2),
                    servo3_raw: m(3),
                    servo4_raw: m(4),
                    servo5_raw: o(5),
                    servo6_raw: o(6),
                    servo7_raw: o(7),
                    servo8_raw: o(8),
                    servo9_raw: o(9),
                    servo10_raw: o(10),
                    servo11_raw: o(11),
                    servo12_raw: o(12),
                    servo13_raw: o(13),
                    servo14_raw: o(14),
                    servo15_raw: o(15),
                    servo16_raw: o(16),
                    ..Default::default()
                }));
                if !v.px4 {
                    out.push(MavMessage::RELAY_STATUS(RELAY_STATUS_DATA {
                        time_boot_ms: boot_ms,
                        on: v.relays,
                        present: v.relays_present(),
                    }));
                }
            }
            // Onboard compass calibration: two compasses, the second a bit slower.
            if let Some((t0, autosave)) = v.mag_cal {
                let secs = t0.elapsed().as_secs_f32();
                if tick % 3 == 0 {
                    for id in 0..2u8 {
                        let span = MAG_CAL_SECS * (1.0 + id as f32 * 0.25);
                        let pct = (secs / span * 100.0).min(100.0) as u8;
                        if pct < 100 {
                            let mut mask = [0u8; 10];
                            let bits = (pct as usize * 80) / 100;
                            for b in 0..bits {
                                // Spread the filled sectors around the sphere.
                                let k = (b * 37) % 80;
                                mask[k / 8] |= 1 << (k % 8);
                            }
                            out.push(MavMessage::MAG_CAL_PROGRESS(MAG_CAL_PROGRESS_DATA {
                                compass_id: id,
                                cal_mask: 3,
                                cal_status: if pct < 50 {
                                    MagCalStatus::MAG_CAL_RUNNING_STEP_ONE
                                } else {
                                    MagCalStatus::MAG_CAL_RUNNING_STEP_TWO
                                },
                                attempt: 1,
                                completion_pct: pct,
                                completion_mask: mask,
                                direction_x: (secs * 1.3).cos(),
                                direction_y: (secs * 1.3).sin(),
                                direction_z: (secs * 0.7).sin(),
                            }));
                        } else if tick % 12 == 0 {
                            out.push(MavMessage::MAG_CAL_REPORT(MAG_CAL_REPORT_DATA {
                                compass_id: id,
                                cal_mask: 3,
                                cal_status: MagCalStatus::MAG_CAL_SUCCESS,
                                autosaved: autosave as u8,
                                fitness: 6.5 + id as f32 * 3.2,
                                ofs_x: 21.0 - id as f32 * 30.0,
                                ofs_y: -8.0 + id as f32 * 11.0,
                                ofs_z: 44.0 - id as f32 * 10.0,
                                diag_x: 1.01,
                                diag_y: 0.99,
                                diag_z: 1.02,
                                ..Default::default()
                            }));
                        }
                    }
                }
                if secs > MAG_CAL_SECS * 1.25 + 2.0 {
                    v.mag_cal = None;
                    if autosave {
                        v.say(MavSeverity::MAV_SEVERITY_INFO, "Compass calibration saved");
                    }
                }
            }
            out.append(&mut v.outbox);
            for (sev, text) in v.texts.drain(..) {
                out.push(MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                    severity: sev,
                    text: text.as_str().into(),
                    ..Default::default()
                }));
            }
            out
        };
        // The id can change at a reboot (SYSID_THISMAV / MAV_SYS_ID).
        let sysid = v.lock().unwrap().sysid;
        for m in msgs {
            // A SiK radio reports with its own ids (51, 68), not the vehicle's.
            let h = if matches!(m, MavMessage::RADIO_STATUS(_)) {
                MavHeader {
                    system_id: 51,
                    component_id: 68,
                    sequence: 0,
                }
            } else {
                hdr(sysid)
            };
            if conn.send(&h, &m).is_err() {
                break;
            }
        }
        let blocks = v.lock().unwrap().remote_log.tick();
        for b in &blocks {
            let _ = conn.send_raw(&remote_log::frame(hdr(sysid), b));
        }
        let cam = v.lock().unwrap().cam.as_mut().map(|c| c.tick(dt));
        for m in cam.unwrap_or_default() {
            let _ = conn.send(&camera::hdr(sysid), &m);
        }
        let wifi = v.lock().unwrap().wifi.as_mut().map(|w| w.tick(dt));
        for m in wifi.unwrap_or_default() {
            let _ = conn.send(&wifi_bridge::hdr(sysid), &m);
        }
        tick += 1;
        thread::sleep(Duration::from_secs_f32(dt));
    }
}

fn rx_loop(
    conn: Arc<mavlink::Connection<MavMessage>>,
    stop: Arc<AtomicBool>,
    v: Arc<Mutex<Vehicle>>,
    files: Arc<Mutex<files::Files>>,
    rtk: Arc<Mutex<rtk::Corrections>>,
    shell: Arc<Mutex<shell::Shell>>,
    _sysid: u8,
) {
    let mut upload: Option<(MavMissionType, u16, Vec<Item>)> = None;
    while !stop.load(Ordering::SeqCst) {
        let Ok((_h, msg)) = conn.recv() else {
            thread::sleep(Duration::from_millis(5));
            continue;
        };
        if let MavMessage::GPS_RTCM_DATA(d) = &msg {
            let len = (d.len as usize).min(d.data.len());
            rtk.lock().unwrap().push(d.flags, &d.data[..len]);
            continue;
        }
        // Messages addressed to another vehicle (or to a system id that is not ours)
        // are not ours to act on. 0 means broadcast.
        let mut sysid = v.lock().unwrap().sysid;
        if let Some(t) = target_system(&msg) {
            if t != 0 && t != sysid {
                continue;
            }
        }
        // The camera component: what is addressed to it, and broadcast requests.
        {
            let to_cam = msg.target_component_id() == Some(camera::COMPID);
            let broadcast = matches!(&msg, MavMessage::COMMAND_LONG(c)
                if c.target_component == 0 && c.command == MavCmd::MAV_CMD_REQUEST_MESSAGE);
            if to_cam || broadcast {
                let out = v.lock().unwrap().cam.as_mut().map(|c| c.handle(&msg));
                for r in out.unwrap_or_default() {
                    let _ = conn.send(&camera::hdr(sysid), &r);
                }
                if to_cam {
                    continue;
                }
            }
        }
        // The WiFi module: what is addressed to it.
        if msg.target_component_id() == Some(wifi_bridge::COMPID) {
            let out = v.lock().unwrap().wifi.as_mut().map(|w| w.handle(&msg));
            for r in out.unwrap_or_default() {
                let _ = conn.send(&wifi_bridge::hdr(sysid), &r);
            }
            continue;
        }
        let mut replies: Vec<MavMessage> = Vec::new();
        if let MavMessage::REMOTE_LOG_BLOCK_STATUS(d) = &msg {
            let mut v = v.lock().unwrap();
            // Only ArduPilot with the MAVLink backend in LOG_BACKEND_TYPE streams.
            if !v.px4 && (v.param("LOG_BACKEND_TYPE") as i32) & 2 != 0 {
                v.remote_log.status(d);
            }
        }
        if let MavMessage::SERIAL_CONTROL(d) = &msg {
            let px4 = v.lock().unwrap().px4;
            replies.extend(shell.lock().unwrap().handle(px4, d, _h.system_id as u8));
        }
        {
            let mut v = v.lock().unwrap();
            if takes_control(&msg) {
                if let Some(t) = v.tour.as_mut() {
                    t.release();
                }
            }
            {
                let mut f = files.lock().unwrap();
                f.armed(v.armed);
                replies.extend(f.handle(&msg));
            }
            match msg {
                MavMessage::COMMAND_LONG(c) => {
                    let (heading, clock) = (v.yaw.to_degrees(), v.clock);
                    let mut out = Vec::new();
                    let sender = (_h.system_id as u8, _h.component_id);
                    let result = match v.payload.command(&c, sender, heading, clock, &mut out) {
                        Some((r, text)) => {
                            if let Some(text) = text {
                                v.say(MavSeverity::MAV_SEVERITY_INFO, text);
                            }
                            r
                        }
                        None if c.command == MavCmd::MAV_CMD_SCRIPTING && !v.px4 => {
                            // SCRIPTING_CMD_STOP_AND_RESTART; the engine only runs with SCR_ENABLE.
                            if c.param1 as i32 == 3 && v.param("SCR_ENABLE") > 0.5 {
                                let scripts = files.lock().unwrap().scripts();
                                for (sev, text) in scripting::start(&scripts) {
                                    v.say(sev, text);
                                }
                            }
                            MavResult::MAV_RESULT_ACCEPTED
                        }
                        None => handle_command(&mut v, &c),
                    };
                    v.outbox.extend(out);
                    replies.push(MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                        command: c.command,
                        result,
                        ..Default::default()
                    }));
                }
                MavMessage::COMMAND_INT(c) => {
                    let result = handle_command_int(&mut v, &c);
                    replies.push(MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                        command: c.command,
                        result,
                        ..Default::default()
                    }));
                }
                MavMessage::UAVIONIX_ADSB_OUT_CFG(c) if v.param("ADSB_TYPE") > 0.0 => {
                    let id: [u8; 9] = c.callsign.into();
                    let end = id.iter().position(|&b| b == 0).unwrap_or(8).min(8);
                    let mut fid = [0u8; 8];
                    fid[..end].copy_from_slice(&id[..end]);
                    v.transponder.flight_id = fid;
                    let text = format!(
                        "ADSB: Using ICAO_id {} and Callsign {}",
                        c.ICAO,
                        String::from_utf8_lossy(&id[..end])
                    );
                    v.say(MavSeverity::MAV_SEVERITY_INFO, text);
                }
                MavMessage::UAVIONIX_ADSB_OUT_CONTROL(c) if v.transponder_on() => {
                    let clock = v.clock;
                    v.transponder.control(&c, clock);
                }
                // Guided position targets (follow-me, formation flight):
                // a copter in GUIDED flies to the point, as ArduCopter does.
                MavMessage::SET_POSITION_TARGET_GLOBAL_INT(m)
                    if m.target_system == sysid
                        && !v.px4
                        && v.armed
                        && v.mode == GUIDED
                        && m.coordinate_frame == MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT
                        && !m.type_mask.contains(
                            PositionTargetTypemask::POSITION_TARGET_TYPEMASK_X_IGNORE,
                        ) =>
                {
                    let alt = m.alt.max(1.0);
                    v.guided = Some((m.lat_int as f64 / 1e7, m.lon_int as f64 / 1e7, alt));
                    v.target_alt = Some(alt);
                }
                // ArduPilot takes an EKF origin only while it has none; PX4
                // moves it. Both answer with GPS_GLOBAL_ORIGIN when they take it.
                MavMessage::SET_GPS_GLOBAL_ORIGIN(m) if m.target_system == sysid => {
                    if v.px4 || v.origin.is_none() {
                        let o = (
                            m.latitude as f64 / 1e7,
                            m.longitude as f64 / 1e7,
                            m.altitude as f32 / 1000.0,
                        );
                        v.origin = Some(o);
                        replies.push(origin_msg(o));
                    }
                }
                // PX4 has no handler for it, and takes the attitude instead.
                MavMessage::GIMBAL_MANAGER_SET_PITCHYAW(m)
                    if m.target_system == sysid && !v.px4 =>
                {
                    let heading = v.yaw.to_degrees();
                    v.payload.set_pitchyaw(&m, heading);
                }
                MavMessage::GIMBAL_MANAGER_SET_ATTITUDE(m) if m.target_system == sysid && v.px4 => {
                    let heading = v.yaw.to_degrees();
                    v.payload.set_attitude(&m, heading);
                }
                MavMessage::RC_CHANNELS_OVERRIDE(o) if o.target_system == sysid => {
                    let p = [
                        o.chan1_raw,
                        o.chan2_raw,
                        o.chan3_raw,
                        o.chan4_raw,
                        o.chan5_raw,
                        o.chan6_raw,
                        o.chan7_raw,
                        o.chan8_raw,
                    ]
                    .map(|c| if c == u16::MAX { 0 } else { c });
                    if p.iter().all(|c| *c == 0) {
                        v.pilot = None; // released
                    } else {
                        let n = |c: u16| {
                            if c == 0 {
                                0.0
                            } else {
                                ((c as f32 - 1500.0) / 400.0).clamp(-1.0, 1.0)
                            }
                        };
                        // Channel 2 low is pitch forward.
                        let s = [n(p[0]), -n(p[1]), n(p[2]), n(p[3])];
                        v.pilot = Some((Instant::now(), s, p));
                    }
                }
                MavMessage::MANUAL_CONTROL(m) if m.target == sysid => {
                    let n = |x: i16| {
                        if x == i16::MAX {
                            0.0
                        } else {
                            (x as f32 / 1000.0).clamp(-1.0, 1.0)
                        }
                    };
                    let thr = if m.z == i16::MAX {
                        0.0
                    } else {
                        (m.z as f32 / 500.0 - 1.0).clamp(-1.0, 1.0)
                    };
                    let s = [n(m.y), n(m.x), thr, n(m.r)];
                    let pwm = |v: f32| (1500.0 + v * 400.0) as u16;
                    let p = [pwm(s[0]), pwm(-s[1]), pwm(s[2]), pwm(s[3]), 0, 0, 0, 0];
                    v.pilot = Some((Instant::now(), s, p));
                }
                MavMessage::SET_MODE(s) => {
                    if v.px4 {
                        v.set_px4_mode(s.custom_mode);
                    } else {
                        v.set_mode(s.custom_mode);
                    }
                }
                MavMessage::PARAM_REQUEST_LIST(_) => {
                    let n = v.params.len() as u16;
                    for (i, (name, val, t)) in v.params.iter().enumerate() {
                        replies.push(v.param_value(name, *val, *t, i as u16, n));
                    }
                }
                MavMessage::PARAM_REQUEST_READ(r) => {
                    let n = v.params.len() as u16;
                    let name = r.param_id.to_str().unwrap_or("").to_string();
                    let name = v.stored_name(&name);
                    let found = if r.param_index >= 0 {
                        v.params
                            .get(r.param_index as usize)
                            .map(|p| (r.param_index as usize, p))
                    } else {
                        v.params
                            .iter()
                            .enumerate()
                            .find(|(_, p)| Some(p.0.as_str()) == name.as_deref())
                    };
                    if let Some((i, (name, val, t))) = found {
                        replies.push(v.param_value(name, *val, *t, i as u16, n));
                    }
                }
                MavMessage::PARAM_SET(s) => {
                    let name = s.param_id.to_str().unwrap_or("").to_string();
                    let name = v.stored_name(&name);
                    let n = v.params.len() as u16;
                    if let Some(i) = v
                        .params
                        .iter()
                        .position(|p| Some(p.0.as_str()) == name.as_deref())
                    {
                        let t = v.params[i].2;
                        // Like ArduPilot, refuse what only the vehicle itself
                        // may write, and answer with the value it keeps.
                        let refused = !v.px4 && v.params[i].0.ends_with("_DEVID");
                        v.params[i].1 = if refused {
                            v.params[i].1
                        } else if v.px4 {
                            px4::decode(t, s.param_value)
                        } else if v.ap47 {
                            renames::stored_value(&v.params[i].0, s.param_value)
                        } else {
                            s.param_value
                        };
                        let (name, val, t) = v.params[i].clone();
                        // ArduPilot 4.7 uses a new MAV_SYSID at once, without a
                        // reboot, and already answers with it (4.6 and PX4 wait
                        // for the reboot).
                        if v.ap47 && name == "SYSID_THISMAV" && (1.0..=250.0).contains(&val) {
                            v.sysid = val as u8;
                            sysid = v.sysid;
                        }
                        replies.push(v.param_value(&name, val, t, i as u16, n));
                    }
                }
                MavMessage::MISSION_REQUEST_LIST(r) => {
                    let mt = r.mission_type;
                    let count = match mt {
                        MavMissionType::MAV_MISSION_TYPE_FENCE => v.fence.len(),
                        MavMissionType::MAV_MISSION_TYPE_RALLY => v.rally.len(),
                        _ if v.px4 => v.mission.len(),
                        _ => v.mission.len().max(1),
                    };
                    replies.push(MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
                        count: count as u16,
                        target_system: 255,
                        target_component: 190,
                        mission_type: mt,
                        ..Default::default()
                    }));
                }
                MavMessage::MISSION_REQUEST_INT(r) => {
                    let mt = r.mission_type;
                    let it = match mt {
                        MavMissionType::MAV_MISSION_TYPE_FENCE => {
                            v.fence.get(r.seq as usize).cloned()
                        }
                        MavMissionType::MAV_MISSION_TYPE_RALLY => {
                            v.rally.get(r.seq as usize).cloned()
                        }
                        _ if r.seq == 0 && v.mission.is_empty() && !v.px4 => {
                            Some(home_item(v.home))
                        }
                        _ => v.mission.get(r.seq as usize).cloned(),
                    };
                    if let Some(it) = it {
                        let mut out = item_int(r.seq, &it);
                        if let MavMessage::MISSION_ITEM_INT(d) = &mut out {
                            d.mission_type = mt;
                        }
                        replies.push(out);
                    }
                }
                MavMessage::MISSION_COUNT(c) => {
                    let mt = c.mission_type;
                    if c.count == 0 {
                        v.store_list(mt, Vec::new());
                        upload = None;
                        replies.push(mission_ack(mt));
                    } else {
                        upload = Some((mt, c.count, Vec::with_capacity(c.count as usize)));
                        replies.push(MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                            seq: 0,
                            target_system: 255,
                            target_component: 190,
                            mission_type: mt,
                        }));
                    }
                }
                MavMessage::MISSION_ITEM_INT(it) => {
                    if let Some((mt, count, items)) = upload.as_mut() {
                        let mt = *mt;
                        if it.mission_type == mt && it.seq as usize == items.len() {
                            items.push(Item {
                                command: it.command,
                                frame: it.frame,
                                p: [it.param1, it.param2, it.param3, it.param4],
                                x: it.x,
                                y: it.y,
                                z: it.z,
                            });
                        }
                        if items.len() as u16 >= *count {
                            let items = std::mem::take(items);
                            v.store_list(mt, items);
                            upload = None;
                            replies.push(mission_ack(mt));
                        } else {
                            replies.push(MavMessage::MISSION_REQUEST_INT(
                                MISSION_REQUEST_INT_DATA {
                                    seq: items.len() as u16,
                                    target_system: 255,
                                    target_component: 190,
                                    mission_type: mt,
                                },
                            ));
                        }
                    }
                }
                MavMessage::MISSION_CLEAR_ALL(c) => {
                    v.store_list(c.mission_type, Vec::new());
                    replies.push(mission_ack(c.mission_type));
                }
                MavMessage::MISSION_SET_CURRENT(s) => v.wp = s.seq,
                _ => {}
            }
        }
        for (i, r) in replies.iter().enumerate() {
            let _ = conn.send(&hdr(sysid), r);
            // A full parameter list is thousands of packets; let the receiver keep up.
            if i % 4 == 3 {
                thread::sleep(Duration::from_millis(1));
            }
        }
    }
}

/// The demo battery: a 4S smart pack whose cells drift apart a little under
/// load, as worn packs do, so the battery panel has something to show.
fn battery_status(v: &Vehicle) -> MavMessage {
    let pack = 13.2 + 3.6 * v.battery;
    let load = if v.armed && v.alt > 0.2 { 1.0 } else { 0.0 };
    // Cell offsets, V: the third cell is the weak one.
    let offsets = [0.006, -0.004, -0.018 - 0.022 * load, 0.009];
    let mean = pack / 4.0 - offsets.iter().sum::<f32>() / 4.0;
    let mut voltages = [u16::MAX; 10];
    for (i, o) in offsets.iter().enumerate() {
        voltages[i] = ((mean + o) * 1000.0).round() as u16;
    }
    let used = (1.0 - v.battery) * 5200.0;
    MavMessage::BATTERY_STATUS(BATTERY_STATUS_DATA {
        id: 0,
        battery_function: MavBatteryFunction::MAV_BATTERY_FUNCTION_ALL,
        mavtype: MavBatteryType::MAV_BATTERY_TYPE_LIPO,
        temperature: ((24.0 + 9.0 * (1.0 - v.battery)) * 100.0) as i16,
        voltages,
        current_battery: if v.armed {
            if v.alt > 0.2 {
                1450
            } else {
                120
            }
        } else {
            40
        },
        current_consumed: used as i32,
        // mAh at the pack voltage, in hJ.
        energy_consumed: (used * pack * 3.6 / 100.0) as i32,
        battery_remaining: (v.battery * 100.0) as i8,
        charge_state: if v.battery < 0.15 {
            MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_CRITICAL
        } else if v.battery < 0.3 {
            MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_LOW
        } else {
            MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_OK
        },
        ..Default::default()
    })
}

/// AUTOPILOT_VERSION as the firmware fills it: ArduPilot leaves `uid` 0 and
/// puts the MCU's 12-byte unique id in `uid2`; PX4 fills both. The serial is
/// made up from the system id and the board number, so each simulated vehicle has its own.
fn autopilot_version(px4: bool, sysid: u8, board: u8) -> MavMessage {
    let mut uid2 = [0u8; 18];
    uid2[..12].copy_from_slice(&[
        0x4d, 0x43, 0x53, 0x49, 0x4d, sysid, board, 0x2a, 0x10, 0x20, 0x30, 0x40,
    ]);
    let (major, minor) = if px4 { (1, 18) } else { (4, 6) };
    MavMessage::AUTOPILOT_VERSION(AUTOPILOT_VERSION_DATA {
        capabilities: MavProtocolCapability::MAV_PROTOCOL_CAPABILITY_MAVLINK2,
        flight_sw_version: (major << 24) | (minor << 16) | 255,
        uid: if px4 {
            0x4d43_5349_4d00_0000 | sysid as u64
        } else {
            0
        },
        uid2,
        ..Default::default()
    })
}

fn battery_info() -> MavMessage {
    MavMessage::BATTERY_INFO(BATTERY_INFO_DATA {
        id: 0,
        battery_function: MavBatteryFunction::MAV_BATTERY_FUNCTION_ALL,
        mavtype: MavBatteryType::MAV_BATTERY_TYPE_LIPO,
        state_of_health: 91,
        cells_in_series: 4,
        cycle_count: 38,
        weight: 545,
        discharge_minimum_voltage: 3.3,
        charging_maximum_voltage: 4.2,
        nominal_voltage: 14.8,
        design_capacity: 5.2,
        full_charge_capacity: 4.9,
        manufacture_date: "14032025".into(),
        serial_number: "DEMO-4S-0042".into(),
        name: "UAVmatrix_Demo 4S 5200".into(),
        ..Default::default()
    })
}

fn handle_command(v: &mut Vehicle, c: &COMMAND_LONG_DATA) -> MavResult {
    use mavlink::dialects::ardupilotmega::MavResult::*;
    match c.command {
        MavCmd::MAV_CMD_COMPONENT_ARM_DISARM => {
            if c.param1 > 0.5 {
                if v.cal.is_some() {
                    return MAV_RESULT_TEMPORARILY_REJECTED;
                }
                // PX4 arms in Mission (it takes off from the mission); ArduPilot doesn't in AUTO.
                if (v.mode == AUTO && !v.px4) || v.mode == RTL || v.mode == LAND {
                    v.say(MavSeverity::MAV_SEVERITY_CRITICAL, "Arm: Mode not armable");
                    return MAV_RESULT_FAILED;
                }
                v.armed = true;
                v.say(MavSeverity::MAV_SEVERITY_INFO, "Arming motors");
            } else {
                if !v.on_ground() && c.param2 != 21196.0 {
                    v.say(
                        MavSeverity::MAV_SEVERITY_CRITICAL,
                        "Disarm: vehicle is flying",
                    );
                    return MAV_RESULT_FAILED;
                }
                v.armed = false;
                v.say(MavSeverity::MAV_SEVERITY_INFO, "Disarming motors");
            }
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_MODE if v.px4 => {
            let custom = ((c.param2 as u32) << 16) | ((c.param3 as u32) << 24);
            if v.set_px4_mode(custom) {
                MAV_RESULT_ACCEPTED
            } else {
                MAV_RESULT_FAILED
            }
        }
        MavCmd::MAV_CMD_DO_SET_MODE => {
            if v.set_mode(c.param2 as u32) {
                MAV_RESULT_ACCEPTED
            } else {
                MAV_RESULT_FAILED
            }
        }
        MavCmd::MAV_CMD_NAV_TAKEOFF if v.px4 => {
            // PX4: param7 is AMSL; NaN means MIS_TAKEOFF_ALT above home.
            if !v.armed || !v.set_px4_mode(px4::TAKEOFF) {
                return MAV_RESULT_FAILED;
            }
            if c.param7.is_finite() {
                v.target_alt = Some((c.param7 - v.home.2).max(1.0));
            }
            v.say(MavSeverity::MAV_SEVERITY_INFO, "Takeoff detected");
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_NAV_TAKEOFF => {
            if !v.armed || v.mode != GUIDED {
                return MAV_RESULT_FAILED;
            }
            v.target_alt = Some(c.param7.max(1.0));
            v.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Takeoff to {:.0} m", c.param7),
            );
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_MISSION_START if v.px4 => {
            v.wp = 0;
            if v.set_px4_mode(px4::MISSION) {
                MAV_RESULT_ACCEPTED
            } else {
                MAV_RESULT_FAILED
            }
        }
        MavCmd::MAV_CMD_MISSION_START => {
            // Like ArduCopter: ignored while the mission runs; otherwise it
            // begins at the first item.
            if v.mode == AUTO && v.armed {
                return MAV_RESULT_ACCEPTED;
            }
            v.wp = 0;
            if v.set_mode(AUTO) {
                MAV_RESULT_ACCEPTED
            } else {
                MAV_RESULT_FAILED
            }
        }
        // Its flight controller's version and serial number.
        MavCmd::MAV_CMD_REQUEST_MESSAGE if c.param1 as u32 == 148 => {
            let msg = autopilot_version(v.px4, v.sysid, v.board);
            v.outbox.push(msg);
            MAV_RESULT_ACCEPTED
        }
        // Its clocks, as every autopilot answers.
        MavCmd::MAV_CMD_REQUEST_MESSAGE if c.param1 as u32 == 2 => {
            let msg = MavMessage::SYSTEM_TIME(SYSTEM_TIME_DATA {
                time_unix_usec: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.as_micros() as u64),
                time_boot_ms: v.boot.elapsed().as_millis() as u32,
            });
            v.outbox.push(msg);
            MAV_RESULT_ACCEPTED
        }
        // The demo's smart battery answers with its serial, cycles and health.
        MavCmd::MAV_CMD_REQUEST_MESSAGE if c.param1 as u32 == 372 && c.param2 as u32 == 0 => {
            v.outbox.push(battery_info());
            MAV_RESULT_ACCEPTED
        }
        // The EKF origin, once it has one (ArduPilot denies the request before).
        MavCmd::MAV_CMD_REQUEST_MESSAGE if c.param1 as u32 == 49 => match v.origin {
            Some(o) => {
                v.outbox.push(origin_msg(o));
                MAV_RESULT_ACCEPTED
            }
            None => MAV_RESULT_DENIED,
        },
        MavCmd::MAV_CMD_REQUEST_MESSAGE | MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL => {
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION if v.px4 => {
            let p = [
                c.param1, c.param2, c.param3, c.param4, c.param5, c.param6, c.param7,
            ];
            if p.iter().all(|x| x.round() == 0.0) {
                // All zero cancels the running calibration.
                if v.cal.take().is_some() {
                    v.say(
                        MavSeverity::MAV_SEVERITY_CRITICAL,
                        "[cal] calibration cancelled",
                    );
                }
                return MAV_RESULT_ACCEPTED;
            }
            if v.armed || v.cal.is_some() {
                return MAV_RESULT_TEMPORARILY_REJECTED;
            }
            match px4::calibration(p) {
                Some(run) => {
                    v.cal = Some(run);
                    MAV_RESULT_ACCEPTED
                }
                None => MAV_RESULT_UNSUPPORTED,
            }
        }
        MavCmd::MAV_CMD_ACTUATOR_TEST if v.px4 => {
            if v.armed {
                return MAV_RESULT_DENIED;
            }
            let f = c.param5.round() as i32;
            if !(1..=12).contains(&f) {
                return MAV_RESULT_UNSUPPORTED;
            }
            let secs = c.param2.clamp(0.0, 3.0);
            if c.param1.is_nan() || secs <= 0.0 {
                v.motor_test = None;
            } else {
                v.motor_test = Some((
                    f as u8,
                    c.param1.clamp(0.0, 1.0) * 100.0,
                    Instant::now() + Duration::from_secs_f32(secs),
                    1,
                    secs,
                ));
            }
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION => {
            if v.armed {
                return MAV_RESULT_TEMPORARILY_REJECTED;
            }
            // 76 in param2 (compass) and/or param5 (accel) marks the stored
            // calibration as valid after a parameter restore.
            let (mag76, acc76) = (c.param2 as u8 == 76, c.param5 as u8 == 76);
            if mag76 || acc76 {
                if acc76 {
                    v.say(
                        MavSeverity::MAV_SEVERITY_INFO,
                        "Accel calibration marked valid",
                    );
                }
                if mag76 {
                    v.say(
                        MavSeverity::MAV_SEVERITY_INFO,
                        "Compass calibration marked valid",
                    );
                }
                return MAV_RESULT_ACCEPTED;
            }
            match (c.param1 as u8, c.param3 as u8, c.param5 as u8) {
                (1, _, _) => v.say(MavSeverity::MAV_SEVERITY_INFO, "Gyro calibration done"),
                (_, 1, _) => v.say(MavSeverity::MAV_SEVERITY_INFO, "Barometer calibration done"),
                (_, _, 1) => v.accel_request(1),
                (_, _, 2) => v.say(
                    MavSeverity::MAV_SEVERITY_INFO,
                    "Trim OK: roll=0.01 pitch=-0.02",
                ),
                (_, _, 4) => v.say(MavSeverity::MAV_SEVERITY_INFO, "Calibration successful"),
                _ => return MAV_RESULT_UNSUPPORTED,
            }
            MAV_RESULT_ACCEPTED
        }
        // The bootloader is written from the copy inside the firmware; only
        // with the magic number, and never while armed.
        MavCmd::MAV_CMD_FLASH_BOOTLOADER if !v.px4 => {
            if v.armed {
                return MAV_RESULT_TEMPORARILY_REJECTED;
            }
            if c.param5 as u32 != 290876 {
                v.say(MavSeverity::MAV_SEVERITY_INFO, "Magic not set");
                return MAV_RESULT_FAILED;
            }
            v.say(MavSeverity::MAV_SEVERITY_INFO, "Bootloader up to date");
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_ACCELCAL_VEHICLE_POS => match v.accel_pos {
            Some(p) if p == c.param1 as u32 => {
                v.accel_request(if p >= 6 { ACCEL_SUCCESS } else { p + 1 });
                MAV_RESULT_ACCEPTED
            }
            _ => MAV_RESULT_FAILED,
        },
        MavCmd::MAV_CMD_DO_START_MAG_CAL => {
            if v.armed {
                return MAV_RESULT_TEMPORARILY_REJECTED;
            }
            v.mag_cal = Some((Instant::now(), c.param3 > 0.5));
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_CANCEL_MAG_CAL => {
            v.mag_cal = None;
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_ACCEPT_MAG_CAL => {
            v.say(MavSeverity::MAV_SEVERITY_INFO, "Compass calibration saved");
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_FIXED_MAG_CAL_YAW => {
            if v.armed {
                return MAV_RESULT_TEMPORARILY_REJECTED;
            }
            v.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Fixed yaw calibration done ({:.0}°)", c.param1),
            );
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_SERVO if !v.px4 => {
            let ch = c.param1 as usize;
            if !(1..=16).contains(&ch) {
                return MAV_RESULT_FAILED;
            }
            // Like ArduPilot: only outputs nothing else drives.
            let f = v.param(&format!("SERVO{ch}_FUNCTION")) as i32;
            if !matches!(f, 0 | 1 | 22 | 23 | 28 | 51..=66 | 140..=155) {
                v.say(
                    MavSeverity::MAV_SEVERITY_INFO,
                    format!("ServoRelayEvent: Channel {ch} is already in use"),
                );
                return MAV_RESULT_FAILED;
            }
            v.servo_set[ch - 1] = c.param2.clamp(500.0, 2500.0) as u16;
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_RELAY if !v.px4 => {
            let i = c.param1 as u16;
            if i >= 16 || v.relays_present() & (1 << i) == 0 {
                return MAV_RESULT_FAILED;
            }
            if c.param2 > 0.5 {
                v.relays |= 1 << i;
            } else {
                v.relays &= !(1 << i);
            }
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_AUX_FUNCTION if !v.px4 => {
            let pos = ["low", "middle", "high"].get(c.param2 as usize);
            match pos {
                Some(p) => {
                    v.say(
                        MavSeverity::MAV_SEVERITY_INFO,
                        format!("Aux function {} {p}", c.param1 as u32),
                    );
                    MAV_RESULT_ACCEPTED
                }
                None => MAV_RESULT_DENIED,
            }
        }
        MavCmd::MAV_CMD_DO_MOTOR_TEST => {
            if v.armed {
                v.say(
                    MavSeverity::MAV_SEVERITY_CRITICAL,
                    "Motor Test: vehicle armed",
                );
                return MAV_RESULT_FAILED;
            }
            let (motor, pct, secs) = (c.param1 as u8, c.param3, c.param4);
            if motor == 0 || motor > 8 {
                return MAV_RESULT_FAILED;
            }
            let count = (c.param5 as u8).max(1);
            if pct <= 0.0 || secs <= 0.0 {
                v.motor_test = None;
            } else {
                let secs = secs.min(30.0);
                v.motor_test = Some((
                    motor,
                    pct,
                    Instant::now() + Duration::from_secs_f32(secs * count as f32),
                    count,
                    secs,
                ));
            }
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN => {
            if v.armed {
                return MAV_RESULT_FAILED;
            }
            // ArduPilot runs a pending ESC calibration at boot, then clears it.
            if let Some(p) = v.params.iter_mut().find(|p| p.0 == "ESC_CALIBRATION") {
                p.1 = 0.0;
            }
            // PX4 loads the selected airframe's defaults once, then clears the request.
            if let Some(p) = v.params.iter_mut().find(|p| p.0 == "SYS_AUTOCONFIG") {
                p.1 = 0.0;
            }
            // A new system id takes effect at boot, as on a real autopilot.
            let id_param = if v.px4 { "MAV_SYS_ID" } else { "SYSID_THISMAV" };
            let sysid = v
                .params
                .iter()
                .find(|p| p.0 == id_param)
                .map(|p| p.1 as u8)
                .filter(|id| *id != 0)
                .unwrap_or(v.sysid);
            *v = Vehicle {
                params: std::mem::take(&mut v.params),
                mission: std::mem::take(&mut v.mission),
                ..Vehicle::new(&SimOptions {
                    sysid,
                    home: v.home,
                    px4: v.px4,
                    ardupilot_47: v.ap47,
                    ..Default::default()
                })
            };
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_RELAY => {
            let on = if c.param2 > 0.5 { "on" } else { "off" };
            v.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Relay {} {on}", c.param1 as u32),
            );
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_REPEAT_RELAY => {
            v.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!(
                    "Relay {} cycling {} times",
                    c.param1 as u32, c.param2 as u32
                ),
            );
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_SERVO | MavCmd::MAV_CMD_DO_REPEAT_SERVO => {
            v.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Servo {} to {}", c.param1 as u32, c.param2 as u32),
            );
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_MOUNT_CONFIGURE => {
            v.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Mount mode {}", c.param1 as u32),
            );
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_ROI_NONE => {
            v.say(MavSeverity::MAV_SEVERITY_INFO, "ROI cleared");
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_MISSION_CURRENT => {
            let seq = c.param1.max(0.0) as usize;
            if seq >= v.mission.len() {
                return MAV_RESULT_DENIED;
            }
            v.wp = seq as u16;
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_JUMP_TAG => {
            let tag = c.param1;
            match v
                .mission
                .iter()
                .position(|it| it.command == MavCmd::MAV_CMD_JUMP_TAG && it.p[0] == tag)
            {
                Some(i) => {
                    v.wp = i as u16;
                    MAV_RESULT_ACCEPTED
                }
                None => MAV_RESULT_DENIED,
            }
        }
        // Ground speed or airspeed: the simulated vehicle has no wind, so both are the same.
        MavCmd::MAV_CMD_DO_CHANGE_SPEED => {
            if !(c.param2 > 0.0 && c.param2 <= 100.0) {
                return MAV_RESULT_DENIED;
            }
            v.speed = Some(c.param2);
            v.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Speed set to {:.1} m/s", c.param2),
            );
            MAV_RESULT_ACCEPTED
        }
        // PX4 without a position: stop where it is.
        MavCmd::MAV_CMD_DO_REPOSITION if v.px4 && c.param5.is_nan() && c.param6.is_nan() => {
            if !v.armed || v.on_ground() || !v.set_px4_mode(px4::HOLD) {
                return MAV_RESULT_FAILED;
            }
            let at = (v.lat, v.lon, v.alt);
            v.guided = Some(at);
            v.target_alt = Some(at.2);
            MAV_RESULT_ACCEPTED
        }
        _ => MAV_RESULT_UNSUPPORTED,
    }
}

/// COMMAND_INT: the commands that carry a position.
fn handle_command_int(v: &mut Vehicle, c: &COMMAND_INT_DATA) -> MavResult {
    use mavlink::dialects::ardupilotmega::MavResult::*;
    let (lat, lon) = (c.x as f64 / 1e7, c.y as f64 / 1e7);
    match c.command {
        MavCmd::MAV_CMD_DO_REPOSITION => {
            if !v.armed || v.on_ground() {
                return MAV_RESULT_FAILED;
            }
            let alt = if sea_level(c.frame) {
                c.z - v.home.2
            } else {
                c.z
            };
            if v.px4 {
                if !v.set_px4_mode(px4::HOLD) {
                    return MAV_RESULT_FAILED;
                }
            } else if v.mode != GUIDED && (c.param2 as u32 & 1 == 0 || !v.set_mode(GUIDED)) {
                return MAV_RESULT_FAILED;
            }
            v.guided = Some((lat, lon, alt.max(1.0)));
            v.target_alt = Some(alt.max(1.0));
            MAV_RESULT_ACCEPTED
        }
        // PX4 orbit: param1 radius (negative: counter-clockwise), param2
        // speed, z altitude (NaN: keep). Multicopters switch to Orbit.
        MavCmd::MAV_CMD_DO_ORBIT if v.px4 => {
            if !v.armed || v.on_ground() {
                return MAV_RESULT_FAILED;
            }
            let r = if c.param1.is_finite() && c.param1 != 0.0 {
                c.param1
            } else {
                50.0
            };
            let speed = if c.param2.is_finite() && c.param2 > 0.0 {
                c.param2
            } else {
                1.0
            };
            let alt = if !c.z.is_finite() {
                v.alt
            } else if sea_level(c.frame) {
                c.z - v.home.2
            } else {
                c.z
            };
            if !v.set_px4_mode(px4::ORBIT) {
                return MAV_RESULT_FAILED;
            }
            let rate = speed / r.abs() * r.signum();
            v.start_orbit(lat, lon, r.abs(), rate, alt);
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_ROI_LOCATION => {
            let (dn, de) = ne_offset(v.lat, v.lon, lat, lon);
            // PX4 reads the height as above sea level, whatever the frame.
            let ground = if v.px4 || sea_level(c.frame) {
                c.z - v.home.2
            } else {
                c.z
            };
            let alt = v.alt - ground;
            let heading = v.yaw.to_degrees();
            v.payload.point_at(dn, de, alt, heading);
            v.say(MavSeverity::MAV_SEVERITY_INFO, "ROI set");
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_DO_SET_HOME => {
            // param1 = 1: where the vehicle is now. The simulator keeps its
            // home altitude, so the vehicle doesn't jump.
            v.home = if c.param1 == 1.0 {
                (v.lat, v.lon, v.home.2)
            } else {
                (lat, lon, v.home.2)
            };
            v.say(MavSeverity::MAV_SEVERITY_INFO, "Home set");
            MAV_RESULT_ACCEPTED
        }
        _ => MAV_RESULT_UNSUPPORTED,
    }
}

/// Whether a command's height in this frame counts from sea level, not home.
fn sea_level(frame: MavFrame) -> bool {
    matches!(
        frame,
        MavFrame::MAV_FRAME_GLOBAL | MavFrame::MAV_FRAME_GLOBAL_INT
    )
}

fn param_value(
    px4: bool,
    name: &str,
    val: f32,
    t: MavParamType,
    index: u16,
    count: u16,
) -> MavMessage {
    MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
        param_value: if px4 { px4::encode(t, val) } else { val },
        param_count: count,
        param_index: index,
        param_id: name.into(),
        param_type: t,
    })
}

fn origin_msg(o: (f64, f64, f32)) -> MavMessage {
    MavMessage::GPS_GLOBAL_ORIGIN(GPS_GLOBAL_ORIGIN_DATA {
        latitude: (o.0 * 1e7).round() as i32,
        longitude: (o.1 * 1e7).round() as i32,
        altitude: (o.2 * 1000.0).round() as i32,
        ..Default::default()
    })
}

fn home_item(home: (f64, f64, f32)) -> Item {
    Item {
        command: MavCmd::MAV_CMD_NAV_WAYPOINT,
        frame: MavFrame::MAV_FRAME_GLOBAL,
        p: [0.0; 4],
        x: (home.0 * 1e7) as i32,
        y: (home.1 * 1e7) as i32,
        z: home.2,
    }
}

fn item_int(seq: u16, it: &Item) -> MavMessage {
    MavMessage::MISSION_ITEM_INT(MISSION_ITEM_INT_DATA {
        param1: it.p[0],
        param2: it.p[1],
        param3: it.p[2],
        param4: it.p[3],
        x: it.x,
        y: it.y,
        z: it.z,
        seq,
        command: it.command,
        target_system: 255,
        target_component: 190,
        frame: it.frame,
        current: (seq == 0) as u8,
        autocontinue: 1,
        ..Default::default()
    })
}

fn mission_ack(mission_type: MavMissionType) -> MavMessage {
    MavMessage::MISSION_ACK(MISSION_ACK_DATA {
        target_system: 255,
        target_component: 190,
        mavtype: MavMissionResult::MAV_MISSION_ACCEPTED,
        mission_type,
        ..Default::default()
    })
}

#[allow(dead_code)]
fn cmd_from(n: u16) -> Option<MavCmd> {
    MavCmd::from_u16(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    /// Two simulators with different system ids, each on its own port: the
    /// heartbeats from each port carry that simulator's system id.
    #[test]
    fn pid_tuning_only_for_masked_axes() {
        let m = pid_tuning(0b101, [0.1, 0.2, 0.3], [0.0; 3], [0.1; 3], 1.0);
        let axes: Vec<_> = m
            .iter()
            .map(|m| match m {
                MavMessage::PID_TUNING(p) => p.axis,
                _ => unreachable!(),
            })
            .collect();
        assert_eq!(
            axes,
            vec![
                PidTuningAxis::PID_TUNING_ROLL,
                PidTuningAxis::PID_TUNING_YAW
            ]
        );
        assert!(pid_tuning(0, [0.1; 3], [0.0; 3], [0.1; 3], 1.0).is_empty());
        assert!((wrap_pi(7.0) - (7.0 - std::f32::consts::TAU)).abs() < 1e-5);
    }

    #[test]
    fn two_sims_have_their_own_sysid() {
        let ports = [(14791u16, 1u8), (14792, 2)];
        let mut listeners = Vec::new();
        let mut sims = Vec::new();
        for (port, sysid) in ports {
            // Listen first so the first heartbeat is not lost.
            let conn =
                mavlink::connect::<MavMessage>(&format!("udpin:127.0.0.1:{port}")).expect("listen");
            let (tx, rx) = mpsc::channel();
            thread::spawn(move || loop {
                let Ok((h, msg)) = conn.recv() else { continue };
                if let MavMessage::HEARTBEAT(_) = msg {
                    if tx.send(h.system_id).is_err() {
                        return;
                    }
                }
            });
            listeners.push((port, sysid, rx));
            let opts = SimOptions {
                sysid,
                home: fleet_home(sysid as usize - 1),
                px4: false,
                ..Default::default()
            };
            sims.push(Sim::start_with(&format!("udpout:127.0.0.1:{port}"), opts).expect("sim"));
        }
        for (port, sysid, rx) in &listeners {
            let got = rx
                .recv_timeout(Duration::from_secs(3))
                .unwrap_or_else(|_| panic!("no heartbeat on port {port}"));
            assert_eq!(got, *sysid as u32, "heartbeat on port {port}");
        }
        assert_eq!(sims[0].sysid, 1);
        assert_eq!(sims[1].sysid, 2);
    }

    #[test]
    fn fleet_layouts_keep_neighbours_apart() {
        let dist = |a: (f64, f64, f32), b: (f64, f64, f32)| {
            let dn = (a.0 - b.0).to_radians() * 6_371_000.0;
            let de = (a.1 - b.1).to_radians() * 6_371_000.0 * a.0.to_radians().cos();
            (dn * dn + de * de).sqrt()
        };
        for layout in [FleetLayout::Line, FleetLayout::Grid, FleetLayout::Circle] {
            for n in [2usize, 3, 7, 20] {
                let homes: Vec<_> = (0..n)
                    .map(|i| fleet_layout_home(i, n, layout, 8.0))
                    .collect();
                let mut closest = f64::MAX;
                for i in 0..n {
                    for j in i + 1..n {
                        closest = closest.min(dist(homes[i], homes[j]));
                    }
                }
                assert!(
                    (closest - 8.0).abs() < 0.2,
                    "{layout:?} x{n}: closest {closest:.2} m"
                );
            }
        }
        // Line with 12 m is the classic demo fleet.
        assert_eq!(
            fleet_layout_home(3, 5, FleetLayout::Line, 12.0),
            fleet_home(3)
        );
        // A 20-drone grid is 5 x 4.
        let last = fleet_layout_home(19, 20, FleetLayout::Grid, 10.0);
        let first = fleet_layout_home(0, 20, FleetLayout::Grid, 10.0);
        assert!((dist(first, last) - (40.0f64.powi(2) + 30.0f64.powi(2)).sqrt()).abs() < 0.3);
        assert_eq!(FleetLayout::parse("circle"), FleetLayout::Circle);
        assert_eq!(FleetLayout::parse("?"), FleetLayout::Line);
    }

    #[test]
    fn fleet_homes_line_up_east() {
        assert_eq!(fleet_home(0), DEFAULT_HOME);
        let (lat1, lon1, alt1) = fleet_home(1);
        assert!((lat1 - DEFAULT_HOME.0).abs() < 1e-9);
        assert_eq!(alt1, DEFAULT_HOME.2);
        let (dn, de) = ne_offset(DEFAULT_HOME.0, DEFAULT_HOME.1, lat1, lon1);
        assert!(dn.abs() < 0.01, "dn {dn}");
        assert!((de - 12.0).abs() < 0.05, "de {de}");
    }

    /// 12 m up over home (itself 30 m above sea level), looking at the ground
    /// 12 m away: 45° down. PX4 counts the height from sea level.
    #[test]
    fn roi_height_is_read_as_each_autopilot_does() {
        let aim = |px4: bool, frame, z| {
            let mut v = Vehicle::new(&SimOptions {
                px4,
                ..Default::default()
            });
            assert_eq!(v.home.2, 30.0);
            v.alt = 12.0;
            let (lat, lon, _) = fleet_home(1);
            let c = COMMAND_INT_DATA {
                command: MavCmd::MAV_CMD_DO_SET_ROI_LOCATION,
                frame,
                x: (lat * 1e7).round() as i32,
                y: (lon * 1e7).round() as i32,
                z,
                ..Default::default()
            };
            assert_eq!(
                handle_command_int(&mut v, &c),
                MavResult::MAV_RESULT_ACCEPTED
            );
            for _ in 0..100 {
                v.payload.tick(0.1, 0.0, 0.0);
            }
            v.payload.pitch
        };
        let relative = MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT;
        let global = MavFrame::MAV_FRAME_GLOBAL_INT;
        for (px4, frame, z) in [
            (false, relative, 0.0),
            (false, global, 30.0),
            (false, MavFrame::MAV_FRAME_GLOBAL, 30.0),
            (true, global, 30.0),
        ] {
            let pitch = aim(px4, frame, z);
            assert!((pitch + 45.0).abs() < 0.5, "px4 {px4}: {pitch}");
        }
    }

    #[test]
    fn vehicle_carries_its_identity() {
        let opts = SimOptions {
            sysid: 7,
            home: fleet_home(2),
            px4: false,
            ..Default::default()
        };
        let v = Vehicle::new(&opts);
        assert_eq!(v.param("SYSID_THISMAV"), 7.0);
        assert_eq!(v.home, fleet_home(2));
        let p = Vehicle::new(&SimOptions { px4: true, ..opts });
        assert_eq!(p.param("MAV_SYS_ID"), 7.0);
    }
}
