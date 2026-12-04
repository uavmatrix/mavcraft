#![allow(deprecated)] // REQUEST_DATA_STREAM etc. are still what ArduPilot honours
//! A small simulated ArduCopter-like vehicle that speaks enough MAVLink for the
//! ground station to be tried and tested without hardware: heartbeat and
//! telemetry, arming, flight modes, takeoff, missions (upload, download, AUTO),
//! RTL, LAND and the parameter protocol.
//!
//! The flight model is deliberately simple kinematics, not physics. For real
//! testing use ArduPilot or PX4 SITL.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavConnection, MavHeader};
use num_traits::FromPrimitive;

pub mod params;

const SYSID: u8 = 1;
const COMPID: u8 = 1;
const HOME: (f64, f64, f32) = (59.91180, 10.75090, 30.0); // Oslo, near the fjord

// ArduCopter custom modes
const STABILIZE: u32 = 0;
const ALT_HOLD: u32 = 2;
const AUTO: u32 = 3;
const GUIDED: u32 = 4;
const LOITER: u32 = 5;
const RTL: u32 = 6;
const LAND: u32 = 9;
const POSHOLD: u32 = 16;
const BRAKE: u32 = 17;
const SMART_RTL: u32 = 21;

#[derive(Clone)]
struct Item {
    command: MavCmd,
    frame: MavFrame,
    p: [f32; 4],
    x: i32,
    y: i32,
    z: f32,
}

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
    wp: u16,
    rtl_phase: u8,
    params: Vec<(String, f32, MavParamType)>,
    texts: Vec<(MavSeverity, String)>,
    t0: Instant,
}

impl Vehicle {
    fn new() -> Self {
        Self {
            armed: false,
            mode: STABILIZE,
            lat: HOME.0,
            lon: HOME.1,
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
            wp: 0,
            rtl_phase: 0,
            params: params::defaults(),
            texts: vec![
                (
                    MavSeverity::MAV_SEVERITY_INFO,
                    "ArduCopter V4.6.0 (mavrix-sim)".into(),
                ),
                (MavSeverity::MAV_SEVERITY_INFO, "Frame: QUAD/X".into()),
                (
                    MavSeverity::MAV_SEVERITY_NOTICE,
                    "EKF3 IMU0 is using GPS".into(),
                ),
            ],
            t0: Instant::now(),
        }
    }

    fn param(&self, name: &str) -> f32 {
        self.params
            .iter()
            .find(|p| p.0 == name)
            .map(|p| p.1)
            .unwrap_or(0.0)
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
        );
        if !ok {
            return false;
        }
        if mode == AUTO && self.mission.len() < 2 {
            self.say(
                MavSeverity::MAV_SEVERITY_WARNING,
                "Mode change to AUTO failed: no mission",
            );
            return false;
        }
        self.mode = mode;
        self.target_alt = None;
        if mode == AUTO {
            self.wp = 1;
        }
        if mode == RTL || mode == SMART_RTL {
            self.rtl_phase = 0;
        }
        true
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
            self.yaw = de.atan2(dn);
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

    fn step(&mut self, dt: f32) {
        if !self.armed {
            self.vn = 0.0;
            self.ve = 0.0;
            self.vd = 0.0;
        } else {
            let wp_speed = self.param("WPNAV_SPEED") / 100.0;
            match self.mode {
                AUTO => self.step_auto(wp_speed, dt),
                RTL | SMART_RTL => self.step_rtl(wp_speed, dt),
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
                d < 2.0 && (self.alt - it.z).abs() < 1.0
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
            let reached = self.wp;
            self.say(
                MavSeverity::MAV_SEVERITY_INFO,
                format!("Reached command #{reached}"),
            );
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
        let rtl_alt = (self.param("RTL_ALT") / 100.0).max(self.alt);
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
                if self.fly_to(HOME.0, HOME.1, rtl_alt, speed, dt) < 1.5 {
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
}

impl Drop for Sim {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Sim {
    /// Start a simulator on a MAVLink address, e.g. `udpout:127.0.0.1:14550`
    /// (the GCS listens on udpin 14550) or `tcpin:127.0.0.1:5760`.
    pub fn start(address: &str) -> std::io::Result<Sim> {
        let conn: Arc<mavlink::Connection<MavMessage>> = Arc::new(mavlink::connect(address)?);
        let stop = Arc::new(AtomicBool::new(false));
        let v = Arc::new(Mutex::new(Vehicle::new()));
        // Outgoing: physics + telemetry
        {
            let (conn, stop, v) = (conn.clone(), stop.clone(), v.clone());
            thread::Builder::new()
                .name("sim-tx".into())
                .spawn(move || tx_loop(conn, stop, v))?;
        }
        {
            let (conn, stop, v) = (conn.clone(), stop.clone(), v.clone());
            thread::Builder::new()
                .name("sim-rx".into())
                .spawn(move || rx_loop(conn, stop, v))?;
        }
        Ok(Sim {
            stop,
            address: address.to_string(),
        })
    }
}

fn hdr() -> MavHeader {
    MavHeader {
        system_id: SYSID as u32,
        component_id: COMPID,
        sequence: 0,
    }
}

fn tx_loop(
    conn: Arc<mavlink::Connection<MavMessage>>,
    stop: Arc<AtomicBool>,
    v: Arc<Mutex<Vehicle>>,
) {
    let dt = 0.04; // 25 Hz
    let mut tick: u64 = 0;
    let start = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        let msgs = {
            let mut v = v.lock().unwrap();
            v.step(dt);
            let mut out = Vec::new();
            let boot_ms = start.elapsed().as_millis() as u32;
            out.push(MavMessage::ATTITUDE(ATTITUDE_DATA {
                time_boot_ms: boot_ms,
                roll: v.roll,
                pitch: v.pitch,
                yaw: v.yaw,
                rollspeed: 0.0,
                pitchspeed: 0.0,
                yawspeed: 0.0,
            }));
            if tick % 5 == 0 {
                let gs = (v.vn * v.vn + v.ve * v.ve).sqrt();
                let hdg = (v.yaw.to_degrees() + 360.0) % 360.0;
                out.push(MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                    time_boot_ms: boot_ms,
                    lat: (v.lat * 1e7) as i32,
                    lon: (v.lon * 1e7) as i32,
                    alt: ((HOME.2 + v.alt) * 1000.0) as i32,
                    relative_alt: (v.alt * 1000.0) as i32,
                    vx: (v.vn * 100.0) as i16,
                    vy: (v.ve * 100.0) as i16,
                    vz: (v.vd * 100.0) as i16,
                    hdg: (hdg * 100.0) as u16,
                }));
                out.push(MavMessage::VFR_HUD(VFR_HUD_DATA {
                    airspeed: gs,
                    groundspeed: gs,
                    alt: HOME.2 + v.alt,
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
                                nav_bearing: brg as i16,
                                target_bearing: brg as i16,
                                wp_dist: (dn * dn + de * de).sqrt() as u16,
                            },
                        ));
                    }
                }
            }
            if tick % 25 == 0 {
                let mut base = MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED
                    | MavModeFlag::MAV_MODE_FLAG_STABILIZE_ENABLED;
                if v.armed {
                    base |= MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED;
                }
                out.push(MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                    custom_mode: v.mode,
                    mavtype: MavType::MAV_TYPE_QUADROTOR,
                    autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                    base_mode: base,
                    system_status: if v.armed {
                        MavState::MAV_STATE_ACTIVE
                    } else {
                        MavState::MAV_STATE_STANDBY
                    },
                    mavlink_version: 3,
                }));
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
                out.push(MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
                    time_usec: 0,
                    lat: (v.lat * 1e7) as i32,
                    lon: (v.lon * 1e7) as i32,
                    alt: ((HOME.2 + v.alt) * 1000.0) as i32,
                    eph: 70,
                    epv: 110,
                    vel: 0,
                    cog: 0,
                    fix_type: GpsFixType::GPS_FIX_TYPE_RTK_FIXED,
                    satellites_visible: 18,
                }));
                out.push(MavMessage::HOME_POSITION(HOME_POSITION_DATA {
                    latitude: (HOME.0 * 1e7) as i32,
                    longitude: (HOME.1 * 1e7) as i32,
                    altitude: (HOME.2 * 1000.0) as i32,
                    ..Default::default()
                }));
                out.push(MavMessage::MISSION_CURRENT(MISSION_CURRENT_DATA {
                    seq: v.wp,
                }));
                out.push(MavMessage::EKF_STATUS_REPORT(EKF_STATUS_REPORT_DATA {
                    velocity_variance: 0.05,
                    pos_horiz_variance: 0.04,
                    pos_vert_variance: 0.06,
                    compass_variance: 0.03,
                    terrain_alt_variance: 0.0,
                    flags: EkfStatusFlags::from_bits_truncate(0x3ff),
                }));
                let vib = if v.armed { 8.0 } else { 0.5 };
                out.push(MavMessage::VIBRATION(VIBRATION_DATA {
                    vibration_x: vib,
                    vibration_y: vib * 0.9,
                    vibration_z: vib * 1.4,
                    ..Default::default()
                }));
                out.push(MavMessage::RADIO_STATUS(RADIO_STATUS_DATA {
                    rssi: 190,
                    remrssi: 185,
                    ..Default::default()
                }));
            }
            for (sev, text) in v.texts.drain(..) {
                out.push(MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                    severity: sev,
                    text: text.as_str().into(),
                }));
            }
            out
        };
        for m in msgs {
            if conn.send(&hdr(), &m).is_err() {
                break;
            }
        }
        tick += 1;
        thread::sleep(Duration::from_secs_f32(dt));
    }
}

fn rx_loop(
    conn: Arc<mavlink::Connection<MavMessage>>,
    stop: Arc<AtomicBool>,
    v: Arc<Mutex<Vehicle>>,
) {
    let mut upload: Option<(u16, Vec<Item>)> = None;
    while !stop.load(Ordering::SeqCst) {
        let Ok((_h, msg)) = conn.recv() else {
            thread::sleep(Duration::from_millis(5));
            continue;
        };
        let mut replies: Vec<MavMessage> = Vec::new();
        {
            let mut v = v.lock().unwrap();
            match msg {
                MavMessage::COMMAND_LONG(c) => {
                    let result = handle_command(&mut v, &c);
                    replies.push(MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                        command: c.command,
                        result,
                    }));
                }
                MavMessage::SET_MODE(s) => {
                    v.set_mode(s.custom_mode);
                }
                MavMessage::PARAM_REQUEST_LIST(_) => {
                    let n = v.params.len() as u16;
                    for (i, (name, val, t)) in v.params.iter().enumerate() {
                        replies.push(param_value(name, *val, *t, i as u16, n));
                    }
                }
                MavMessage::PARAM_REQUEST_READ(r) => {
                    let n = v.params.len() as u16;
                    let name = r.param_id.to_str().unwrap_or("").to_string();
                    let found = if r.param_index >= 0 {
                        v.params
                            .get(r.param_index as usize)
                            .map(|p| (r.param_index as usize, p))
                    } else {
                        v.params.iter().enumerate().find(|(_, p)| p.0 == name)
                    };
                    if let Some((i, (name, val, t))) = found {
                        replies.push(param_value(name, *val, *t, i as u16, n));
                    }
                }
                MavMessage::PARAM_SET(s) => {
                    let name = s.param_id.to_str().unwrap_or("").to_string();
                    let n = v.params.len() as u16;
                    if let Some(i) = v.params.iter().position(|p| p.0 == name) {
                        v.params[i].1 = s.param_value;
                        let (name, val, t) = v.params[i].clone();
                        replies.push(param_value(&name, val, t, i as u16, n));
                    }
                }
                MavMessage::MISSION_REQUEST_LIST(_) => {
                    replies.push(MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
                        count: v.mission.len().max(1) as u16,
                        target_system: 255,
                        target_component: 190,
                    }));
                }
                MavMessage::MISSION_REQUEST_INT(r) => {
                    let it = if r.seq == 0 && v.mission.is_empty() {
                        Some(home_item())
                    } else {
                        v.mission.get(r.seq as usize).cloned()
                    };
                    if let Some(it) = it {
                        replies.push(item_int(r.seq, &it));
                    }
                }
                MavMessage::MISSION_COUNT(c) => {
                    upload = Some((c.count, Vec::with_capacity(c.count as usize)));
                    if c.count == 0 {
                        v.mission.clear();
                        upload = None;
                        replies.push(mission_ack());
                    } else {
                        replies.push(MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                            seq: 0,
                            target_system: 255,
                            target_component: 190,
                        }));
                    }
                }
                MavMessage::MISSION_ITEM_INT(it) => {
                    if let Some((count, items)) = upload.as_mut() {
                        if it.seq as usize == items.len() {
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
                            let mut items = std::mem::take(items);
                            items[0] = home_item(); // ArduPilot keeps its own home in slot 0
                            v.mission = items;
                            upload = None;
                            v.say(MavSeverity::MAV_SEVERITY_INFO, "Mission received");
                            replies.push(mission_ack());
                        } else {
                            replies.push(MavMessage::MISSION_REQUEST_INT(
                                MISSION_REQUEST_INT_DATA {
                                    seq: items.len() as u16,
                                    target_system: 255,
                                    target_component: 190,
                                },
                            ));
                        }
                    }
                }
                MavMessage::MISSION_CLEAR_ALL(_) => {
                    v.mission.clear();
                    replies.push(mission_ack());
                }
                MavMessage::MISSION_SET_CURRENT(s) => v.wp = s.seq,
                _ => {}
            }
        }
        for r in replies {
            let _ = conn.send(&hdr(), &r);
        }
    }
}

fn handle_command(v: &mut Vehicle, c: &COMMAND_LONG_DATA) -> MavResult {
    use mavlink::dialects::ardupilotmega::MavResult::*;
    match c.command {
        MavCmd::MAV_CMD_COMPONENT_ARM_DISARM => {
            if c.param1 > 0.5 {
                if v.mode == AUTO || v.mode == RTL || v.mode == LAND {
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
        MavCmd::MAV_CMD_DO_SET_MODE => {
            if v.set_mode(c.param2 as u32) {
                MAV_RESULT_ACCEPTED
            } else {
                MAV_RESULT_FAILED
            }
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
        MavCmd::MAV_CMD_MISSION_START => {
            if v.set_mode(AUTO) {
                MAV_RESULT_ACCEPTED
            } else {
                MAV_RESULT_FAILED
            }
        }
        MavCmd::MAV_CMD_REQUEST_MESSAGE | MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL => {
            MAV_RESULT_ACCEPTED
        }
        MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN => {
            if v.armed {
                return MAV_RESULT_FAILED;
            }
            *v = Vehicle {
                params: std::mem::take(&mut v.params),
                mission: std::mem::take(&mut v.mission),
                ..Vehicle::new()
            };
            MAV_RESULT_ACCEPTED
        }
        _ => MAV_RESULT_UNSUPPORTED,
    }
}

fn param_value(name: &str, val: f32, t: MavParamType, index: u16, count: u16) -> MavMessage {
    MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
        param_value: val,
        param_count: count,
        param_index: index,
        param_id: name.into(),
        param_type: t,
    })
}

fn home_item() -> Item {
    Item {
        command: MavCmd::MAV_CMD_NAV_WAYPOINT,
        frame: MavFrame::MAV_FRAME_GLOBAL,
        p: [0.0; 4],
        x: (HOME.0 * 1e7) as i32,
        y: (HOME.1 * 1e7) as i32,
        z: HOME.2,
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
    })
}

fn mission_ack() -> MavMessage {
    MavMessage::MISSION_ACK(MISSION_ACK_DATA {
        target_system: 255,
        target_component: 190,
        mavtype: MavMissionResult::MAV_MISSION_ACCEPTED,
    })
}

#[allow(dead_code)]
fn cmd_from(n: u16) -> Option<MavCmd> {
    MavCmd::from_u16(n)
}
