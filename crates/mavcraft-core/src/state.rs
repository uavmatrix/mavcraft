//! The vehicle state model, updated from incoming MAVLink messages.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{MavMessage, MavModeFlag, MavSeverity, STATUSTEXT_DATA};
use serde::Serialize;

use crate::autopilot::{self, Firmware, VehicleClass};

/// A status message from the vehicle.
#[derive(Debug, Clone, Serialize)]
pub struct StatusText {
    /// 0 = emergency … 7 = debug (MAV_SEVERITY).
    pub severity: u8,
    pub text: String,
    /// Milliseconds since the link opened.
    pub t_ms: u64,
}

/// Everything the UI shows about one vehicle. Units are SI unless stated: m, m/s, rad, V, A.
#[derive(Debug, Clone, Serialize, Default)]
pub struct Telemetry {
    pub sysid: u8,
    pub compid: u8,
    pub firmware: Option<Firmware>,
    pub class: Option<VehicleClass>,
    pub mav_type: u32,
    pub armed: bool,
    pub custom_mode: u32,
    pub mode: String,
    pub system_status: u8,
    /// ms since the last heartbeat from the vehicle.
    pub heartbeat_age_ms: u64,

    // Attitude
    pub roll: f32,
    pub pitch: f32,
    pub yaw: f32,
    pub rollspeed: f32,
    pub pitchspeed: f32,
    pub yawspeed: f32,

    // VFR_HUD
    pub airspeed: f32,
    pub groundspeed: f32,
    /// degrees 0..360
    pub heading: f32,
    pub throttle: u16,
    pub alt_msl: f32,
    pub climb: f32,

    // Position
    pub lat: f64,
    pub lon: f64,
    pub alt_rel: f32,
    pub has_position: bool,

    // GPS
    pub gps_fix: u8,
    pub gps_sats: u8,
    pub gps_hdop: f32,
    /// GPS course over ground, degrees 0..360 (GPS_RAW_INT).
    pub cog: f32,
    /// A course over ground has been received.
    pub has_cog: bool,
    /// Where the GPS receiver puts the vehicle (GPS_RAW_INT), fix or not. Many
    /// receivers keep reporting their last known position without a fix, which
    /// the map shows as "last known" while the EKF has no position yet.
    pub gps_lat: f64,
    pub gps_lon: f64,
    pub has_gps_pos: bool,

    // Battery
    pub battery_voltage: f32,
    pub battery_current: f32,
    /// -1 when unknown
    pub battery_remaining: i8,

    // Home
    pub home_lat: f64,
    pub home_lon: f64,
    pub home_alt: f32,
    pub has_home: bool,
    pub dist_to_home: f32,

    // Navigation
    pub wp_current: u16,
    pub wp_dist: f32,
    pub nav_bearing: f32,
    pub target_bearing: f32,
    pub alt_error: f32,
    /// Distance off the planned track, m (NAV_CONTROLLER_OUTPUT).
    pub xtrack_error: f32,

    // Second battery (BATTERY_STATUS id 1), when the vehicle reports one.
    pub has_battery2: bool,
    pub battery2_voltage: f32,
    pub battery2_current: f32,
    pub battery2_remaining: i8,

    // Angle of attack and sideslip, degrees (ArduPilot AOA_SSA, planes).
    pub has_aoa: bool,
    pub aoa: f32,
    pub ssa: f32,
    /// NAV_CONTROLLER_OUTPUT has been received (nav and target bearing are real).
    pub has_nav: bool,

    // Wind estimate: WIND (ArduPilot) or WIND_COV (PX4).
    pub has_wind: bool,
    /// Direction the wind blows from, degrees 0..360 (meteorological, like a METAR).
    pub wind_dir: f32,
    /// Horizontal wind speed, m/s.
    pub wind_speed: f32,

    // Health
    pub ekf_flags: u32,
    pub ekf_vel_var: f32,
    pub ekf_pos_var: f32,
    pub ekf_hgt_var: f32,
    pub ekf_compass_var: f32,
    pub vibe_x: f32,
    pub vibe_y: f32,
    pub vibe_z: f32,
    pub sensors_present: u32,
    pub sensors_enabled: u32,
    pub sensors_health: u32,
    pub cpu_load: f32,

    // Radio
    pub rssi: u8,
    pub remrssi: u8,
    pub rc_rssi: u8,
    /// RC input PWM per channel (µs, 0 = no signal), from RC_CHANNELS.
    pub rc: [u16; 18],
    /// Number of RC channels the receiver delivers.
    pub rc_count: u8,
    /// Servo / motor output PWM per channel (µs), from SERVO_OUTPUT_RAW.
    pub servo: [u16; 16],
    /// Relays switched on and relays configured, one bit per instance, from RELAY_STATUS.
    pub relay_on: u16,
    pub relay_present: u16,

    // Link
    pub link_msgs_per_s: f32,
    /// Percentage of packets lost, estimated from sequence gaps.
    pub link_loss_pct: f32,

    /// Increments every time a message updates the state.
    pub seq: u64,
}

impl Telemetry {
    /// Whether the vehicle is pre-arm healthy (all enabled sensors healthy).
    pub fn sensors_ok(&self) -> bool {
        (self.sensors_enabled & !self.sensors_health) == 0
    }
}

/// Tracks link quality per sender.
#[derive(Default, Clone)]
struct LinkStats {
    last_seq: Option<u8>,
    received: u64,
    lost: u64,
    window_start: Option<Instant>,
    window_count: u32,
    rate: f32,
}

impl LinkStats {
    fn on_packet(&mut self, seq: u8, now: Instant) {
        if let Some(last) = self.last_seq {
            let expected = last.wrapping_add(1);
            let gap = seq.wrapping_sub(expected);
            // Large gaps are usually a reboot or reorder; ignore them.
            if gap < 128 {
                self.lost += gap as u64;
            }
        }
        self.last_seq = Some(seq);
        self.received += 1;
        let start = *self.window_start.get_or_insert(now);
        self.window_count += 1;
        let dt = now.duration_since(start).as_secs_f32();
        if dt >= 1.0 {
            self.rate = self.window_count as f32 / dt;
            self.window_count = 0;
            self.window_start = Some(now);
        }
    }

    fn loss_pct(&self) -> f32 {
        let total = self.received + self.lost;
        if total == 0 {
            0.0
        } else {
            self.lost as f32 * 100.0 / total as f32
        }
    }
}

/// Mutable state of one vehicle (the active one, or a fleet member).
#[derive(Clone)]
pub struct VehicleState {
    pub telemetry: Telemetry,
    pub messages: VecDeque<StatusText>,
    last_heartbeat: Option<Instant>,
    /// When the last valid WIND / WIND_COV arrived.
    last_wind: Option<Instant>,
    stats: LinkStats,
    opened: Instant,
    /// Latest copy of each message type, for gadgets showing any field.
    pub(crate) latest: crate::livefields::LatestMessages,
    text_chunks: TextJoiner,
}

impl Default for VehicleState {
    fn default() -> Self {
        Self::new()
    }
}

fn fin(v: &mut f32) {
    if !v.is_finite() {
        *v = 0.0;
    }
}

/// A wind estimate older than this is dropped. ArduPilot sends WIND with
/// EXTRA3 (1-2 Hz), PX4 WIND_COV at 1 Hz or less on slow links.
const WIND_STALE: Duration = Duration::from_secs(10);

/// Wind from a NED velocity (where the air moves to, m/s, as PX4's WIND_COV
/// sends it): the direction it blows from, degrees 0..360, and its speed.
pub fn wind_from_ned(north: f32, east: f32) -> (f32, f32) {
    let speed = north.hypot(east);
    if speed < 1e-3 {
        return (0.0, 0.0);
    }
    ((-east).atan2(-north).to_degrees().rem_euclid(360.0), speed)
}

/// Great-circle distance in metres.
pub fn haversine_m(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let r = 6_371_000.0_f64;
    let (p1, p2) = (lat1.to_radians(), lat2.to_radians());
    let dp = p2 - p1;
    let dl = (lon2 - lon1).to_radians();
    let a = (dp / 2.0).sin().powi(2) + p1.cos() * p2.cos() * (dl / 2.0).sin().powi(2);
    2.0 * r * a.sqrt().asin()
}

impl VehicleState {
    pub fn new() -> Self {
        Self {
            telemetry: Telemetry {
                battery_remaining: -1,
                battery2_remaining: -1,
                ..Default::default()
            },
            messages: VecDeque::with_capacity(200),
            last_heartbeat: None,
            last_wind: None,
            stats: LinkStats::default(),
            opened: Instant::now(),
            latest: Default::default(),
            text_chunks: TextJoiner::default(),
        }
    }

    pub fn elapsed_ms(&self) -> u64 {
        self.opened.elapsed().as_millis() as u64
    }

    /// Refresh time-dependent fields before handing out a snapshot.
    pub fn snapshot(&mut self) -> Telemetry {
        self.snapshot_at(Instant::now())
    }

    fn snapshot_at(&mut self, now: Instant) -> Telemetry {
        // A wind estimate the vehicle stopped sending (a stream turned off, a
        // copter that lost its airspeed estimate) is not shown as current,
        // even while the link itself is fine.
        if self
            .last_wind
            .is_some_and(|at| now.saturating_duration_since(at) > WIND_STALE)
        {
            self.telemetry.has_wind = false;
            self.last_wind = None;
        }
        self.telemetry.heartbeat_age_ms = self
            .last_heartbeat
            .map(|t| t.elapsed().as_millis() as u64)
            .unwrap_or(u64::MAX);
        self.telemetry.link_msgs_per_s = self.stats.rate;
        self.telemetry.link_loss_pct = self.stats.loss_pct();
        let mut t = self.telemetry.clone();
        // JSON has no NaN/inf; autopilots do send them (e.g. no airspeed sensor).
        fin(&mut t.roll);
        fin(&mut t.pitch);
        fin(&mut t.yaw);
        fin(&mut t.rollspeed);
        fin(&mut t.pitchspeed);
        fin(&mut t.yawspeed);
        fin(&mut t.airspeed);
        fin(&mut t.groundspeed);
        fin(&mut t.heading);
        fin(&mut t.alt_msl);
        fin(&mut t.climb);
        fin(&mut t.alt_rel);
        fin(&mut t.gps_hdop);
        fin(&mut t.battery_voltage);
        fin(&mut t.battery_current);
        fin(&mut t.home_alt);
        fin(&mut t.dist_to_home);
        fin(&mut t.wp_dist);
        fin(&mut t.nav_bearing);
        fin(&mut t.target_bearing);
        fin(&mut t.cog);
        fin(&mut t.alt_error);
        fin(&mut t.xtrack_error);
        fin(&mut t.battery2_voltage);
        fin(&mut t.battery2_current);
        fin(&mut t.aoa);
        fin(&mut t.ssa);
        fin(&mut t.ekf_vel_var);
        fin(&mut t.ekf_pos_var);
        fin(&mut t.ekf_hgt_var);
        fin(&mut t.ekf_compass_var);
        fin(&mut t.vibe_x);
        fin(&mut t.vibe_y);
        fin(&mut t.vibe_z);
        fin(&mut t.cpu_load);
        fin(&mut t.link_msgs_per_s);
        fin(&mut t.link_loss_pct);
        t
    }

    /// Apply one message from the vehicle. Returns a new status text if there is one.
    pub fn apply(&mut self, seq: u8, msg: &MavMessage) -> Option<StatusText> {
        let now = Instant::now();
        self.stats.on_packet(seq, now);
        self.latest.insert(msg);
        let t = &mut self.telemetry;
        t.seq += 1;
        match msg {
            MavMessage::HEARTBEAT(h) => {
                self.last_heartbeat = Some(now);
                let fw = Firmware::from_autopilot(h.autopilot);
                let class = VehicleClass::from_mav_type(h.mavtype);
                t.firmware = Some(fw);
                t.class = Some(class);
                t.mav_type = h.mavtype as u32;
                t.armed = h
                    .base_mode
                    .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                t.custom_mode = h.custom_mode;
                t.mode = autopilot::mode_name(fw, class, h.custom_mode).to_string();
                t.system_status = h.system_status as u8;
            }
            MavMessage::ATTITUDE(a) => {
                t.roll = a.roll;
                t.pitch = a.pitch;
                t.yaw = a.yaw;
                t.rollspeed = a.rollspeed;
                t.pitchspeed = a.pitchspeed;
                t.yawspeed = a.yawspeed;
            }
            MavMessage::VFR_HUD(v) => {
                t.airspeed = v.airspeed;
                t.groundspeed = v.groundspeed;
                t.heading = v.heading as f32;
                t.throttle = v.throttle;
                t.alt_msl = v.alt;
                t.climb = v.climb;
            }
            MavMessage::GLOBAL_POSITION_INT(p) => {
                t.lat = p.lat as f64 / 1e7;
                t.lon = p.lon as f64 / 1e7;
                t.alt_rel = p.relative_alt as f32 / 1000.0;
                t.has_position = p.lat != 0 || p.lon != 0;
                if p.hdg != u16::MAX {
                    t.heading = p.hdg as f32 / 100.0;
                }
                if t.has_home {
                    t.dist_to_home = haversine_m(t.lat, t.lon, t.home_lat, t.home_lon) as f32;
                }
            }
            MavMessage::GPS_RAW_INT(g) => {
                t.gps_fix = g.fix_type as u8;
                t.gps_sats = g.satellites_visible;
                let (lat, lon) = (g.lat as f64 / 1e7, g.lon as f64 / 1e7);
                t.has_gps_pos =
                    (g.lat != 0 || g.lon != 0) && lat.abs() <= 90.0 && lon.abs() <= 180.0;
                if t.has_gps_pos {
                    t.gps_lat = lat;
                    t.gps_lon = lon;
                }
                t.gps_hdop = if g.eph == u16::MAX {
                    99.99
                } else {
                    g.eph as f32 / 100.0
                };
                if g.cog != u16::MAX {
                    t.cog = g.cog as f32 / 100.0;
                    t.has_cog = true;
                }
            }
            MavMessage::SYS_STATUS(s) => {
                t.battery_voltage = if s.voltage_battery == u16::MAX {
                    0.0
                } else {
                    s.voltage_battery as f32 / 1000.0
                };
                t.battery_current = if s.current_battery < 0 {
                    0.0
                } else {
                    s.current_battery as f32 / 100.0
                };
                t.battery_remaining = s.battery_remaining;
                t.sensors_present = s.onboard_control_sensors_present.bits();
                t.sensors_enabled = s.onboard_control_sensors_enabled.bits();
                t.sensors_health = s.onboard_control_sensors_health.bits();
                t.cpu_load = s.load as f32 / 10.0;
            }
            MavMessage::HOME_POSITION(h) => {
                t.home_lat = h.latitude as f64 / 1e7;
                t.home_lon = h.longitude as f64 / 1e7;
                t.home_alt = h.altitude as f32 / 1000.0;
                t.has_home = true;
            }
            MavMessage::MISSION_CURRENT(m) => {
                // PX4 counts from the first real item; the UI keeps home in slot 0.
                let px4 = t.firmware == Some(crate::autopilot::Firmware::Px4);
                t.wp_current = m.seq + u16::from(px4);
            }
            MavMessage::NAV_CONTROLLER_OUTPUT(n) => {
                t.wp_dist = n.wp_dist as f32;
                t.nav_bearing = n.nav_bearing as f32;
                t.target_bearing = n.target_bearing as f32;
                t.has_nav = true;
                t.alt_error = n.alt_error;
                t.xtrack_error = n.xtrack_error;
            }
            MavMessage::BATTERY_STATUS(b) if b.id == 1 => {
                // Cells in mV, u16::MAX = not present.
                let mv: u32 = b
                    .voltages
                    .iter()
                    .filter(|&&v| v != u16::MAX)
                    .map(|&v| v as u32)
                    .sum();
                t.has_battery2 = true;
                t.battery2_voltage = mv as f32 / 1000.0;
                t.battery2_current = if b.current_battery < 0 {
                    0.0
                } else {
                    b.current_battery as f32 / 100.0
                };
                t.battery2_remaining = b.battery_remaining;
            }
            MavMessage::BATTERY2(b) => {
                t.has_battery2 = true;
                t.battery2_voltage = b.voltage as f32 / 1000.0;
                t.battery2_current = if b.current_battery < 0 {
                    0.0
                } else {
                    b.current_battery as f32 / 100.0
                };
            }
            MavMessage::WIND(w) if w.speed.is_finite() && w.direction.is_finite() => {
                self.last_wind = Some(now);
                t.has_wind = true;
                t.wind_speed = w.speed.max(0.0);
                t.wind_dir = w.direction.rem_euclid(360.0);
            }
            MavMessage::WIND_COV(w) if w.wind_x.is_finite() && w.wind_y.is_finite() => {
                let (dir, speed) = wind_from_ned(w.wind_x, w.wind_y);
                self.last_wind = Some(now);
                t.has_wind = true;
                t.wind_speed = speed;
                t.wind_dir = dir;
            }
            MavMessage::AOA_SSA(a) => {
                t.has_aoa = true;
                t.aoa = a.AOA;
                t.ssa = a.SSA;
            }
            MavMessage::EKF_STATUS_REPORT(e) => {
                t.ekf_flags = e.flags.bits() as u32;
                t.ekf_vel_var = e.velocity_variance;
                t.ekf_pos_var = e.pos_horiz_variance;
                t.ekf_hgt_var = e.pos_vert_variance;
                t.ekf_compass_var = e.compass_variance;
            }
            MavMessage::VIBRATION(v) => {
                t.vibe_x = v.vibration_x;
                t.vibe_y = v.vibration_y;
                t.vibe_z = v.vibration_z;
            }
            MavMessage::RADIO_STATUS(r) => {
                t.rssi = r.rssi;
                t.remrssi = r.remrssi;
            }
            MavMessage::RC_CHANNELS(r) => {
                t.rc_rssi = r.rssi;
                t.rc_count = r.chancount;
                t.rc = [
                    r.chan1_raw,
                    r.chan2_raw,
                    r.chan3_raw,
                    r.chan4_raw,
                    r.chan5_raw,
                    r.chan6_raw,
                    r.chan7_raw,
                    r.chan8_raw,
                    r.chan9_raw,
                    r.chan10_raw,
                    r.chan11_raw,
                    r.chan12_raw,
                    r.chan13_raw,
                    r.chan14_raw,
                    r.chan15_raw,
                    r.chan16_raw,
                    r.chan17_raw,
                    r.chan18_raw,
                ];
                // 65535 = channel not used.
                for c in t.rc.iter_mut() {
                    if *c == u16::MAX {
                        *c = 0;
                    }
                }
            }
            MavMessage::SERVO_OUTPUT_RAW(s) => {
                let low = [
                    s.servo1_raw,
                    s.servo2_raw,
                    s.servo3_raw,
                    s.servo4_raw,
                    s.servo5_raw,
                    s.servo6_raw,
                    s.servo7_raw,
                    s.servo8_raw,
                ];
                match s.port {
                    0 => {
                        t.servo[..8].copy_from_slice(&low);
                        // MAVLink 2 carries outputs 9-16 in the same message.
                        let high = [
                            s.servo9_raw,
                            s.servo10_raw,
                            s.servo11_raw,
                            s.servo12_raw,
                            s.servo13_raw,
                            s.servo14_raw,
                            s.servo15_raw,
                            s.servo16_raw,
                        ];
                        if high.iter().any(|&v| v != 0) {
                            t.servo[8..].copy_from_slice(&high);
                        }
                    }
                    1 => t.servo[8..].copy_from_slice(&low),
                    _ => {}
                }
            }
            MavMessage::RELAY_STATUS(r) => {
                t.relay_on = r.on;
                t.relay_present = r.present;
            }
            MavMessage::STATUSTEXT(s) => {
                let text = self.text_chunks.push(s)?;
                let st = StatusText {
                    severity: severity_u8(s.severity),
                    text,
                    t_ms: self.elapsed_ms(),
                };
                if self.messages.len() >= 200 {
                    self.messages.pop_front();
                }
                self.messages.push_back(st.clone());
                return Some(st);
            }
            _ => {}
        }
        None
    }
}

/// Puts long STATUSTEXT messages back together. Text longer than 50 characters comes in
/// chunks sharing an id (PX4 does this); a chunk with a NUL in it is the last one.
#[derive(Clone, Default)]
pub(crate) struct TextJoiner {
    /// (id, next chunk, text so far)
    pending: Option<(u16, u8, String)>,
}

impl TextJoiner {
    /// The whole text once its last chunk is in, trimmed, or None while waiting or when empty.
    pub(crate) fn push(&mut self, s: &STATUSTEXT_DATA) -> Option<String> {
        let raw = s.text.to_str().unwrap_or("");
        let part = raw.trim_end_matches('\0');
        let last = s.id == 0 || part.len() < 50 || raw.contains('\0');
        let mut text = match self.pending.take() {
            Some((id, next, mut so_far)) if s.id != 0 && id == s.id && next == s.chunk_seq => {
                so_far.push_str(part);
                so_far
            }
            _ => part.to_string(),
        };
        if !last {
            self.pending = Some((s.id, s.chunk_seq.wrapping_add(1), text));
            return None;
        }
        // PX4 puts a tab after the text, followed by an optional longer description.
        if let Some(tab) = text.find('\t') {
            text.truncate(tab);
        }
        let text = text.trim().to_string();
        (!text.is_empty()).then_some(text)
    }
}

fn severity_u8(s: MavSeverity) -> u8 {
    s as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::{GpsFixType, GPS_RAW_INT_DATA};

    #[test]
    fn haversine_known() {
        // Oslo to Bergen is about 305 km.
        let d = haversine_m(59.9139, 10.7522, 60.3913, 5.3221);
        assert!((d - 305_000.0).abs() < 5_000.0, "{d}");
    }

    #[test]
    fn wind_from_px4_ned() {
        // Air moving south comes from the north.
        let (d, s) = wind_from_ned(-5.0, 0.0);
        assert!((d - 0.0).abs() < 0.01 || (d - 360.0).abs() < 0.01, "{d}");
        assert!((s - 5.0).abs() < 1e-4);
        // Air moving north-east comes from the south-west.
        let (d, _) = wind_from_ned(3.0, 3.0);
        assert!((d - 225.0).abs() < 0.01, "{d}");
        // Air moving west comes from the east.
        let (d, _) = wind_from_ned(0.0, -2.0);
        assert!((d - 90.0).abs() < 0.01, "{d}");
        assert_eq!(wind_from_ned(0.0, 0.0), (0.0, 0.0));
    }

    #[test]
    fn wind_messages_fill_telemetry() {
        use mavlink::dialects::ardupilotmega::{WIND_COV_DATA, WIND_DATA};
        let mut v = VehicleState::new();
        assert!(!v.telemetry.has_wind);
        // ArduPilot sends -180..180.
        v.apply(
            0,
            &MavMessage::WIND(WIND_DATA {
                direction: -90.0,
                speed: 4.5,
                speed_z: 0.1,
            }),
        );
        assert!(v.telemetry.has_wind);
        assert!((v.telemetry.wind_dir - 270.0).abs() < 1e-3);
        assert!((v.telemetry.wind_speed - 4.5).abs() < 1e-3);
        // PX4: NaN means unknown and is ignored.
        v.apply(
            1,
            &MavMessage::WIND_COV(WIND_COV_DATA {
                wind_x: f32::NAN,
                wind_y: 1.0,
                ..Default::default()
            }),
        );
        assert!((v.telemetry.wind_speed - 4.5).abs() < 1e-3);
        v.apply(
            2,
            &MavMessage::WIND_COV(WIND_COV_DATA {
                wind_x: 0.0,
                wind_y: 6.0,
                ..Default::default()
            }),
        );
        assert!((v.telemetry.wind_dir - 270.0).abs() < 1e-3);
        assert!((v.telemetry.wind_speed - 6.0).abs() < 1e-3);
    }

    #[test]
    fn wind_expires_when_it_stops_coming() {
        use mavlink::dialects::ardupilotmega::WIND_DATA;
        let wind = MavMessage::WIND(WIND_DATA {
            direction: 90.0,
            speed: 3.0,
            speed_z: 0.0,
        });
        let mut v = VehicleState::new();
        v.apply(0, &wind);
        let t0 = Instant::now();
        assert!(v.snapshot_at(t0 + Duration::from_secs(5)).has_wind);
        // Heartbeats may still come, but no WIND for longer than WIND_STALE.
        assert!(!v.snapshot_at(t0 + Duration::from_secs(11)).has_wind);
        assert!(!v.snapshot_at(t0 + Duration::from_secs(12)).has_wind);
        // It comes back with the next estimate.
        v.apply(1, &wind);
        assert!(v.snapshot().has_wind);
    }

    #[test]
    fn loss_from_seq_gaps() {
        let mut s = LinkStats::default();
        let now = Instant::now();
        for seq in [0u8, 1, 2, 5, 6] {
            s.on_packet(seq, now);
        }
        assert_eq!(s.lost, 2);
        assert!((s.loss_pct() - 2.0 * 100.0 / 7.0).abs() < 0.01);
    }

    fn text(id: u16, chunk_seq: u8, t: &str) -> MavMessage {
        MavMessage::STATUSTEXT(STATUSTEXT_DATA {
            severity: MavSeverity::MAV_SEVERITY_CRITICAL,
            text: t.into(),
            id,
            chunk_seq,
        })
    }

    #[test]
    fn long_statustext_is_put_back_together() {
        let mut v = VehicleState::new();
        // What PX4 v1.16 sends when arming is refused.
        assert!(v
            .apply(
                0,
                &text(27, 0, "Arming denied: Resolve system health failures firs")
            )
            .is_none());
        let st = v.apply(1, &text(27, 1, "t\t")).expect("whole message");
        assert_eq!(
            st.text,
            "Arming denied: Resolve system health failures first"
        );
        assert_eq!(v.messages.len(), 1);
        // A single chunk and an id-0 message come out at once, without the tab.
        assert_eq!(
            v.apply(2, &text(28, 0, "GCS connection regained\t"))
                .unwrap()
                .text,
            "GCS connection regained"
        );
        assert_eq!(
            v.apply(3, &text(0, 0, "PreArm: Need Position Estimate"))
                .unwrap()
                .text,
            "PreArm: Need Position Estimate"
        );
    }
    fn gps_raw(lat: i32, lon: i32, fix: GpsFixType) -> MavMessage {
        MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
            lat,
            lon,
            fix_type: fix,
            eph: u16::MAX,
            cog: u16::MAX,
            ..Default::default()
        })
    }

    #[test]
    fn gps_position_without_a_fix_is_kept_apart() {
        let mut v = VehicleState::new();
        // No fix, but the receiver still knows where it is (u-blox does this).
        v.apply(
            0,
            &gps_raw(599_118_000, 107_509_000, GpsFixType::GPS_FIX_TYPE_NO_FIX),
        );
        let t = &v.telemetry;
        assert!(t.has_gps_pos && !t.has_position);
        assert!((t.gps_lat - 59.9118).abs() < 1e-9 && (t.gps_lon - 10.7509).abs() < 1e-9);
        // Nothing at all: 0,0 is not a position, and the last one is dropped.
        v.apply(1, &gps_raw(0, 0, GpsFixType::GPS_FIX_TYPE_NO_GPS));
        assert!(!v.telemetry.has_gps_pos);
    }
}
