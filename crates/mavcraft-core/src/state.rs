//! The vehicle state model, updated from incoming MAVLink messages.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{
    EkfStatusFlags, EstimatorStatusFlags, MavMessage, MavMissionType, MavModeFlag, MavSeverity,
    HIGH_LATENCY2_DATA,
};
use serde::Serialize;

use crate::autopilot::{self, Firmware, Flavor, VehicleClass};
use crate::statustext::{before_cut, TextJoiner};

/// A status message from the vehicle.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct StatusText {
    /// 0 = emergency … 7 = debug (MAV_SEVERITY).
    pub severity: u8,
    pub text: String,
    /// Milliseconds since the link opened.
    pub t_ms: u64,
    /// Longer explanation (decoded PX4 events carry one).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Came as a decoded event rather than a STATUSTEXT.
    #[serde(skip)]
    pub event: bool,
}

/// A message from the list the vehicle's state keeps, with how long ago it
/// came: `t_ms` alone doesn't tell once the message is no longer news.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PastText {
    #[serde(flatten)]
    pub text: StatusText,
    pub age_ms: u64,
}

/// What `VehicleState::push_text` did with a message.
#[derive(Debug, Clone, PartialEq)]
pub enum Pushed {
    Added(StatusText),
    /// It replaced the same news that came by the other route
    /// (`message` keeps the first one's time).
    Upgraded {
        old_text: String,
        message: StatusText,
    },
    /// The same news already came as an event.
    Dropped,
}

/// Everything the UI shows about one vehicle. Units are SI unless stated: m, m/s, rad, V, A.
#[derive(Debug, Clone, Serialize, Default)]
pub struct Telemetry {
    pub sysid: u8,
    pub compid: u8,
    pub firmware: Option<Firmware>,
    /// ACFLY when the vehicle said so (STATUSTEXT) or sent one of its own
    /// parameters; its HEARTBEAT says PX4.
    pub flavor: Flavor,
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
    /// Velocity north, east and down, m/s (GLOBAL_POSITION_INT): lets the UI
    /// move the vehicle smoothly between position samples.
    pub vel_n: f32,
    pub vel_e: f32,
    pub vel_d: f32,
    /// Counts position samples: a new GLOBAL_POSITION_INT arrived when it changes.
    pub pos_seq: u32,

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
    /// GPS receiver's altitude above mean sea level, m (GPS_RAW_INT), and
    /// whether it is a 3D fix's. Independent of the barometer, unlike `alt_msl`.
    pub gps_alt: f32,
    pub has_gps_alt: bool,

    // Battery
    pub battery_voltage: f32,
    pub battery_current: f32,
    /// -1 when unknown
    pub battery_remaining: i8,
    /// The first battery reports its cells one by one (BATTERY_STATUS id 0):
    /// the lowest cell and the gap to the highest, V.
    pub has_cells: bool,
    pub battery_cell_min: f32,
    pub battery_cell_spread: f32,
    /// The first battery's temperature, °C.
    pub has_battery_temp: bool,
    pub battery_temp: f32,

    // SCALED_PRESSURE (the first barometer)
    /// Static pressure, hPa; 0 until the vehicle sends it.
    pub press_abs: f32,
    /// The barometer's temperature, °C.
    pub press_temp: f32,

    // The first IMU (SCALED_IMU, RAW_IMU from ArduPilot, HIGHRES_IMU):
    // specific force on the body axes (forward, right, down), g. At rest and
    // level that is (0, 0, -1). The G-meter and the slip ball read it.
    pub has_accel: bool,
    pub accel_x: f32,
    pub accel_y: f32,
    pub accel_z: f32,

    // Home
    pub home_lat: f64,
    pub home_lon: f64,
    pub home_alt: f32,
    pub has_home: bool,
    pub dist_to_home: f32,

    // EKF origin (GPS_GLOBAL_ORIGIN): where the estimator's local frame
    // starts. Set by the first good GPS fix, or by the GCS for flying
    // without GPS. ArduPilot never moves it once set (until a reboot).
    pub origin_lat: f64,
    pub origin_lon: f64,
    /// Origin above sea level, m.
    pub origin_alt: f32,
    pub has_origin: bool,

    // Navigation
    pub wp_current: u16,
    /// The mission item last flown to (MISSION_ITEM_REACHED), and how many
    /// were so far: a jump changes `wp_current`, but reaches nothing.
    pub wp_reached: u16,
    pub wp_reached_count: u32,
    /// MAV_CMD of the mission item the vehicle is flying (`wp_current`), or
    /// 0 while it isn't known. From the vehicle's own mission as last
    /// uploaded or downloaded here, else asked for one item at a time
    /// (ArduPilot, in AUTO).
    pub nav_command: u16,
    /// The vehicle's id for the plan it holds (MISSION_CURRENT.mission_id, a
    /// checksum on newer ArduPilot and PX4), 0 when it doesn't send one. It
    /// changes when anyone replaces the plan.
    pub mission_id: u32,
    /// Items in the vehicle's plan, without home (MISSION_CURRENT.total), when
    /// it says and has some (0 can't be told apart from a field left out).
    pub mission_total: Option<u16>,
    /// MISSION_CURRENT.mission_state (MISSION_STATE: 1 no mission, 2 not
    /// started, 3 active, 4 paused, 5 complete), 0 while unknown (older
    /// autopilots leave it out, and PX4 while it holds one it can't fly).
    pub mission_state: u8,
    /// EXTENDED_SYS_STATE.vtol_state (MAV_VTOL_STATE: 1 changing to forward
    /// flight, 2 changing to hover, 3 hovering, 4 forward flight), 0 for
    /// anything but a VTOL or while unknown.
    pub vtol_state: u8,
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
    /// The vehicle reports on its EKF (EKF_STATUS_REPORT, or PX4's
    /// ESTIMATOR_STATUS): the `ekf_` fields mean something.
    pub has_ekf: bool,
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
    /// Percentage of packets lost lately (the last half minute or so),
    /// estimated from sequence gaps.
    pub link_loss_pct: f32,
    /// The vehicle is heard only over a high latency (satellite) link now:
    /// a HIGH_LATENCY2 every few seconds, so attitude and other fields it
    /// doesn't carry are old.
    pub high_latency: bool,
    /// HL_FAILURE_FLAG bits from the latest HIGH_LATENCY2.
    pub hl_failures: u16,
    /// A WiFi telemetry module on the vehicle (see `wifi_bridge.rs`).
    pub wifi_bridge: Option<crate::wifi_bridge::BridgeKind>,

    /// ArduSub: depth, water, lights, camera tilt, gain, leak (see `sub.rs`).
    pub sub: crate::sub::SubTelemetry,
    /// Parachute released or refused, from the vehicle's text (see `parachute.rs`).
    pub chute: crate::parachute::ChuteTelemetry,
    /// Gripper, winch and payload place news (see `delivery.rs`).
    pub delivery: crate::delivery::DeliveryTelemetry,

    /// Increments every time a message updates the state.
    pub seq: u64,
}

impl Telemetry {
    /// The vehicle got to mission item `seq`.
    pub(crate) fn reached(&mut self, seq: u16) {
        self.wp_reached = seq;
        self.wp_reached_count = self.wp_reached_count.wrapping_add(1);
    }

    /// Whether the vehicle is pre-arm healthy (all enabled sensors healthy).
    pub fn sensors_ok(&self) -> bool {
        (self.sensors_enabled & !self.sensors_health) == 0
    }
}

/// Tracks link quality per sender.
#[derive(Default, Clone)]
struct LinkStats {
    /// The newest sequence number heard, not the latest to come in: over the
    /// internet (4G, Starlink, a VPN) packets overtake each other.
    newest: Option<u8>,
    /// Bit n: the packet n + 1 before the newest one is counted as lost.
    holes: u128,
    /// Those of `holes` since the counts were last aged: they count in full
    /// in `lost`, the rest [`LOSS_KEEP`]. Older ones are lost for good.
    fresh: u128,
    last_at: Option<Instant>,
    /// Packets heard and missed, older ones counting less and less, so the
    /// loss is that of the last half minute or so and not of the whole flight.
    received: f32,
    lost: f32,
    /// When the counts were last aged, on the clock of `on_packet`, µs.
    aged_us: Option<u64>,
    window_start: Option<Instant>,
    window_count: u32,
    rate: f32,
}

/// A sequence number going back after this long without a packet is a vehicle
/// that restarted, not a late packet.
const SEQ_RESTART: Duration = Duration::from_secs(1);

/// How often the packet counts are aged, and what is left of them each time:
/// after 25 s a packet counts a third of a new one.
const LOSS_AGE_US: u64 = 5_000_000;
const LOSS_KEEP: f32 = 0.8;

impl LinkStats {
    /// `clock_us` is the time the packet came: log time while a log plays.
    fn on_packet(&mut self, seq: u8, now: Instant, clock_us: u64) {
        self.age(clock_us);
        self.count(seq, now);
        self.last_at = Some(now);
        let start = *self.window_start.get_or_insert(now);
        self.window_count += 1;
        let dt = now.duration_since(start).as_secs_f32();
        if dt >= 1.0 {
            self.rate = self.window_count as f32 / dt;
            self.window_count = 0;
            self.window_start = Some(now);
        }
    }

    fn age(&mut self, clock_us: u64) {
        match self.aged_us {
            Some(at) if clock_us >= at => {
                let steps = (clock_us - at) / LOSS_AGE_US;
                if steps > 0 {
                    let keep = LOSS_KEEP.powi(steps.min(1000) as i32);
                    self.received *= keep;
                    self.lost *= keep;
                    self.holes = if steps == 1 { self.fresh } else { 0 };
                    self.fresh = 0;
                    self.aged_us = Some(at + steps * LOSS_AGE_US);
                }
            }
            // The first packet, or a log went back.
            _ => self.aged_us = Some(clock_us),
        }
    }

    fn count(&mut self, seq: u8, now: Instant) {
        let Some(newest) = self.newest else {
            self.newest = Some(seq);
            self.received += 1.0;
            return;
        };
        let ahead = seq.wrapping_sub(newest);
        match ahead {
            0 => {} // the same packet again
            1..=127 => {
                let missed = u32::from(ahead) - 1;
                self.holes = (self.holes << ahead) | ((1u128 << missed) - 1);
                self.fresh = (self.fresh << ahead) | ((1u128 << missed) - 1);
                self.lost += missed as f32;
                self.newest = Some(seq);
                self.received += 1.0;
            }
            _ => {
                let quiet = self
                    .last_at
                    .is_none_or(|t| now.duration_since(t) >= SEQ_RESTART);
                if quiet {
                    self.newest = Some(seq);
                    self.holes = 0;
                    self.fresh = 0;
                    self.received += 1.0;
                    return;
                }
                // Late: it was counted as lost and isn't. One that wasn't
                // missing is the same packet again.
                let hole = 1u128 << (newest.wrapping_sub(seq) - 1);
                if self.holes & hole != 0 {
                    let counted = if self.fresh & hole != 0 {
                        1.0
                    } else {
                        LOSS_KEEP
                    };
                    self.holes &= !hole;
                    self.fresh &= !hole;
                    self.lost = (self.lost - counted).max(0.0);
                    self.received += 1.0;
                }
            }
        }
    }

    fn loss_pct(&self) -> f32 {
        let total = self.received + self.lost;
        if total > 0.0 {
            self.lost * 100.0 / total
        } else {
            0.0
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
    /// When the last NAV_CONTROLLER_OUTPUT arrived.
    last_nav: Option<Instant>,
    stats: LinkStats,
    opened: Instant,
    /// Latest copy of each message type, for gadgets showing any field.
    pub(crate) latest: crate::livefields::LatestMessages,
    text_chunks: TextJoiner,
    /// When the last EKF_STATUS_REPORT came.
    ekf_report_at: Option<Instant>,
    /// Pack voltages BATTERY_STATUS gave for batteries 1 and 2, V, and when
    /// (`clock_us`). SYS_STATUS and BATTERY2 can't carry more than 65.5 V (see
    /// [`unwrap_voltage`]).
    pack_v: [Option<(f32, u64)>; 2],
    /// SYS_STATUS.voltage_battery as it last came, mV.
    sys_battery_mv: Option<u16>,
    /// A battery was measured: some voltage or charge, or current drawn.
    battery_heard: bool,
    /// The current mission item and the one before, and whether each was
    /// reached (ArduPilot; see [`leg_reached`]).
    legs: [(u16, bool); 2],
    /// The item PX4 last said it reached, and when (`clock_us`). It repeats
    /// that ten times, once a second.
    px4_reached: Option<(u16, u64)>,
    /// When a GLOBAL_POSITION_INT last gave the height above sea level (`clock_us`).
    pos_alt_at: Option<u64>,
    /// The vehicle's flight plan as commands by seq (0 = not known yet),
    /// ArduPilot numbering (home is item 0).
    mission_cmds: Vec<u16>,
    /// When the vehicle last told us the current item itself (seq, time):
    /// the cache can go stale when another link replaces the plan with one
    /// of the same length, so the current item is checked again now and then.
    nav_checked: Option<(u16, Instant)>,
    /// MISSION_CURRENT.mission_id (a checksum of the plan), when sent (PX4,
    /// newer ArduPilot); a change means the plan changed.
    mission_id: u32,
    /// When each heading source was last heard (µs on `heading_clock`),
    /// indexed by `HeadingSrc`, whether or not it set the heading.
    heading_seen: [Option<u64>; 3],
    /// Recorded time (µs) of the message being applied, set while a log is
    /// exported or replayed so source freshness follows log time, not how
    /// fast the frames are fed. None for live telemetry (wall time).
    pub(crate) log_time_us: Option<u64>,
    /// iNav or Betaflight, when the vehicle's AUTOPILOT_VERSION came from an
    /// MSP link (its HEARTBEAT says GENERIC).
    msp_firmware: Option<Firmware>,
}

/// Where the heading comes from, best first. ArduPilot and PX4 send the same
/// yaw in all three, but some autopilots fill VFR_HUD.heading with the course
/// over ground, which wanders all over the compass while hovering. Taking
/// every message as it came made the heading flip between the two and the
/// HUD tape and map icon spin.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum HeadingSrc {
    VfrHud = 0,
    Attitude = 1,
    GlobalPosition = 2,
}

/// A better heading source stays in charge until it has been quiet this long.
const HEADING_SRC_STALE_US: u64 = 3_000_000;

impl Default for VehicleState {
    fn default() -> Self {
        Self::new()
    }
}

/// How often the command of the item being flown is confirmed with the vehicle.
const NAV_RECHECK: std::time::Duration = std::time::Duration::from_secs(10);

/// Within this many degrees of 0,0 (about 1 km) a position needs the GPS to agree.
const NULL_ISLAND_DEG: f64 = 0.01;

/// Whether GLOBAL_POSITION_INT's `lat`/`lon` is a real place. 0,0 is "none";
/// so is a point just off it while the GPS is elsewhere or has nothing: until
/// its EKF has an origin, ArduPilot (ArduPlane SITL for one) reports a
/// position dead-reckoned from 0,0, which drew a trail from the Gulf of
/// Guinea to the vehicle.
fn real_position(lat: f64, lon: f64, has_gps: bool, gps_lat: f64, gps_lon: f64) -> bool {
    let near = |a: f64, b: f64| a.abs() < NULL_ISLAND_DEG && b.abs() < NULL_ISLAND_DEG;
    if lat == 0.0 && lon == 0.0 {
        return false;
    }
    !near(lat, lon) || (has_gps && near(gps_lat, gps_lon))
}

fn nav_cmd(cmds: &[u16], seq: u16) -> u16 {
    cmds.get(usize::from(seq)).copied().unwrap_or(0)
}

fn fin(v: &mut f32) {
    if !v.is_finite() {
        *v = 0.0;
    }
}

/// A wind estimate older than this is dropped. ArduPilot sends WIND with
/// EXTRA3 (1-2 Hz), PX4 WIND_COV at 1 Hz or less on slow links.
const WIND_STALE: Duration = Duration::from_secs(10);

/// Where the vehicle is heading is dropped when it stops saying so for this
/// long while the link is fine: ArduPlane sends no NAV_CONTROLLER_OUTPUT in
/// MANUAL. It comes with EXTENDED_STATUS (1-2 Hz).
const NAV_STALE: Duration = Duration::from_secs(5);

/// ESTIMATOR_STATUS counts again after no EKF_STATUS_REPORT for this long.
const EKF_REPORT_STALE: Duration = Duration::from_secs(10);

/// VFR_HUD gives the height above sea level again after no
/// GLOBAL_POSITION_INT with a position for this long.
const POS_ALT_STALE_US: u64 = 10_000_000;

/// The mission item flown to when ArduPilot says `seq` is done, `None` if that
/// was said before. `legs` is the current item and the one before.
///
/// ArduPilot keeps one MISSION_ITEM_REACHED to send. A speed change or camera
/// command after a waypoint is done in the same loop and takes its place (seen
/// from ArduCopter 4.6.2: waypoint 2, a speed change at 3, and only 3 is
/// sent). So a command counts as the item before it, once. It also says 0 for
/// a Guided target.
fn leg_reached(legs: &mut [(u16, bool); 2], seq: u16) -> Option<u16> {
    let leg = legs
        .iter_mut()
        .filter(|(item, _)| (1..=seq).contains(item))
        .max_by_key(|(item, _)| *item)?;
    let new = !std::mem::replace(&mut leg.1, true);
    new.then_some(leg.0)
}

/// PX4 repeats MISSION_ITEM_REACHED once a second (mavlink_mission.cpp): the
/// same item after a longer pause than this, a lost repeat or two included,
/// was reached again.
const PX4_REACHED_REPEAT_US: u64 = 4_000_000;

/// One full turn of a u16 in mV, V.
const VOLTAGE_WRAP: f32 = 65.536;

/// How far the two messages about one battery may be apart, a moment later and
/// at another throttle, as a part of the pack voltage.
const VOLTAGE_MATCH: f32 = 0.1;

/// A BATTERY_STATUS pack voltage counts for this long.
const PACK_STALE_US: u64 = crate::battery::STALE.as_micros() as u64;

/// A battery voltage from a u16 mV field, V; 0 when unknown (u16::MAX). Over
/// 65.5 V (a 16S pack or more) ArduPilot lets that field wrap around: 67.2 V
/// arrives as 1.664 V. `pack` is what BATTERY_STATUS says and when, which has
/// room for it but comes less often: it tells how many turns are missing. If
/// no number of turns makes the two agree, the field is about another battery
/// (PX4's SYS_STATUS has the lowest one) and is taken as it is.
fn unwrap_voltage(mv: u16, pack: Option<(f32, u64)>, now_us: u64) -> f32 {
    if mv == u16::MAX {
        return 0.0;
    }
    let v = f32::from(mv) / 1000.0;
    let Some((p, at)) = pack else { return v };
    if now_us.saturating_sub(at) > PACK_STALE_US {
        return v;
    }
    let whole = v + ((p - v) / VOLTAGE_WRAP).round().max(0.0) * VOLTAGE_WRAP;
    if (whole - p).abs() <= p * VOLTAGE_MATCH {
        whole
    } else {
        v
    }
}

/// Whether SYS_STATUS measures a battery: a voltage (mV), or for a monitor that
/// only measures current, more of it (cA) than a sensor with nothing on it reads.
fn battery_measured(mv: u16, ca: i16) -> bool {
    (mv != u16::MAX && mv > 500) || ca >= 50
}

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
            msp_firmware: None,
            last_wind: None,
            last_nav: None,
            stats: LinkStats::default(),
            opened: Instant::now(),
            latest: Default::default(),
            text_chunks: TextJoiner::default(),
            ekf_report_at: None,
            pack_v: [None; 2],
            sys_battery_mv: None,
            battery_heard: false,
            legs: [(0, false); 2],
            px4_reached: None,
            pos_alt_at: None,
            mission_cmds: Vec::new(),
            nav_checked: None,
            mission_id: 0,
            heading_seen: [None; 3],
            log_time_us: None,
        }
    }

    /// Another vehicle behind the same system id (a plane swapped for a
    /// copter on the same radio or SITL port): forget everything about the
    /// old one (its messages, telemetry, sub/parachute state, cached plan),
    /// so none of it is shown as the new vehicle's. The link's own counters
    /// and clock stay: the link is the same.
    pub fn forget_vehicle(&mut self) {
        let fresh = Self::new();
        let seq = self.telemetry.seq;
        let (sysid, compid) = (self.telemetry.sysid, self.telemetry.compid);
        *self = Self {
            stats: std::mem::take(&mut self.stats),
            opened: self.opened,
            last_heartbeat: self.last_heartbeat,
            log_time_us: self.log_time_us,
            ..fresh
        };
        self.telemetry.seq = seq;
        self.telemetry.sysid = sysid;
        self.telemetry.compid = compid;
    }

    /// The time a message counts from, µs: log time while a log is exported or
    /// replayed, else since this state was made.
    fn clock_us(&self, now: Instant) -> u64 {
        self.log_time_us
            .unwrap_or_else(|| now.saturating_duration_since(self.opened).as_micros() as u64)
    }

    /// Whether a heading from `src` may replace the current one: only when no
    /// better source has been heard lately. Every valid message counts as
    /// heard, also one that doesn't get to set the heading.
    fn take_heading(&mut self, src: HeadingSrc, now: Instant) -> bool {
        let now_us = self.clock_us(now);
        self.heading_seen[src as usize] = Some(now_us);
        self.heading_seen[src as usize + 1..]
            .iter()
            .flatten()
            .all(|&at| now_us.saturating_sub(at) > HEADING_SRC_STALE_US)
    }

    /// The vehicle now holds this flight plan (after an upload).
    pub(crate) fn set_mission_commands(&mut self, cmds: Vec<u16>) {
        self.mission_cmds = cmds;
        // Its checksum is new too: adopt the next one the vehicle sends.
        self.mission_id = 0;
        self.nav_checked = None;
        self.update_nav_command();
    }

    /// Whether to ask the vehicle for the item it is flying: its command is
    /// unknown, or the vehicle hasn't confirmed it for this item, or not in
    /// the last 10 s (the plan may have been replaced from another link).
    pub(crate) fn nav_command_needs_check(&self) -> bool {
        match self.nav_checked {
            _ if self.telemetry.nav_command == 0 => true,
            Some((seq, at)) => seq != self.telemetry.wp_current || at.elapsed() > NAV_RECHECK,
            None => true,
        }
    }

    /// The mission it holds as commands by item (0: not known).
    pub(crate) fn mission_commands(&self) -> &[u16] {
        &self.mission_cmds
    }

    fn update_nav_command(&mut self) {
        let t = &mut self.telemetry;
        t.nav_command = nav_cmd(&self.mission_cmds, t.wp_current);
    }

    pub fn elapsed_ms(&self) -> u64 {
        self.opened.elapsed().as_millis() as u64
    }

    /// When a text came, for `StatusText::t_ms`: ms since the link opened,
    /// or, while a log is replayed, the log's own wall clock (Unix ms, which
    /// the UI shows as is), so replayed messages carry the time they were
    /// recorded rather than when the frames were fed.
    pub fn text_ms(&self) -> u64 {
        match self.log_time_us {
            // Unix time in µs (after 2001): a recorded wall clock.
            Some(us) if us > 1_000_000_000_000_000 => us / 1000,
            _ => self.elapsed_ms(),
        }
    }

    /// The messages kept so far, each with its age.
    pub fn past_texts(&self) -> Vec<PastText> {
        let now = self.text_ms();
        self.messages
            .iter()
            .map(|m| PastText {
                text: m.clone(),
                age_ms: now.saturating_sub(m.t_ms),
            })
            .collect()
    }

    /// Refresh time-dependent fields before handing out a snapshot.
    pub fn snapshot(&mut self) -> Telemetry {
        // Both against the last heartbeat, not the clock: with the link quiet
        // (or a replay paused) everything stands still together.
        //
        // A wind estimate the vehicle stopped sending (a stream turned off, a
        // copter that lost its airspeed estimate) is not shown as current,
        // even while the link itself is fine.
        if let (Some(at), Some(heard)) = (self.last_wind, self.last_heartbeat) {
            if heard.saturating_duration_since(at) > WIND_STALE {
                self.telemetry.has_wind = false;
                self.last_wind = None;
            }
        }
        if let (Some(at), Some(heard)) = (self.last_nav, self.last_heartbeat) {
            if heard.saturating_duration_since(at) > NAV_STALE {
                let t = &mut self.telemetry;
                t.has_nav = false;
                t.wp_dist = 0.0;
                t.nav_bearing = 0.0;
                t.target_bearing = 0.0;
                t.alt_error = 0.0;
                t.xtrack_error = 0.0;
                self.last_nav = None;
            }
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
        fin(&mut t.gps_alt);
        fin(&mut t.climb);
        fin(&mut t.alt_rel);
        fin(&mut t.press_abs);
        fin(&mut t.gps_hdop);
        fin(&mut t.battery_voltage);
        fin(&mut t.battery_current);
        fin(&mut t.home_alt);
        fin(&mut t.origin_alt);
        fin(&mut t.dist_to_home);
        fin(&mut t.wp_dist);
        fin(&mut t.nav_bearing);
        fin(&mut t.target_bearing);
        fin(&mut t.cog);
        fin(&mut t.alt_error);
        fin(&mut t.xtrack_error);
        fin(&mut t.battery2_voltage);
        fin(&mut t.battery2_current);
        fin(&mut t.battery_cell_min);
        fin(&mut t.battery_cell_spread);
        fin(&mut t.battery_temp);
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
        let now = self.elapsed_ms();
        t.sub.tick(&t.mode, t.has_nav, now);
        t.chute.tick(now);
        t.delivery.tick(now);
        t
    }

    /// Apply a HIGH_LATENCY2 that arrived while the vehicle is on its high
    /// latency link (its HEARTBEAT part goes through `apply`).
    pub(crate) fn apply_high_latency(&mut self, h: &HIGH_LATENCY2_DATA) {
        self.latest.insert(&MavMessage::HIGH_LATENCY2(h.clone()));
        self.latest
            .insert(&MavMessage::WIND(crate::high_latency::wind_from(h)));
        crate::high_latency::apply(&mut self.telemetry, h);
        self.telemetry.seq += 1;
    }

    /// A gimbal's own report (from its component, not the autopilot's):
    /// only the sub's camera angle takes it.
    pub(crate) fn apply_gimbal(&mut self, msg: &MavMessage) {
        let now_ms = self.elapsed_ms();
        let t = &mut self.telemetry;
        t.sub.apply(t.class, now_ms, msg);
    }

    /// Add a message to the list. PX4 sends much of its news both as
    /// STATUSTEXT and as an event (whose text may have the failing checks
    /// appended, and which carries a description): within two seconds the
    /// two are one message. An event after its STATUSTEXT replaces it; a
    /// STATUSTEXT after its event is dropped.
    pub fn push_text(&mut self, st: StatusText) -> Pushed {
        // A STATUSTEXT with its end missing: as far as it came.
        let known = |t: &StatusText| before_cut(&t.text).to_string();
        let same = |m: &StatusText| {
            m.event != st.event && st.t_ms.saturating_sub(m.t_ms) <= 2000 && {
                let (a, b) = (known(m), known(&st));
                !a.is_empty() && !b.is_empty() && (a.starts_with(&b) || b.starts_with(&a))
            }
        };
        if let Some(m) = self.messages.iter_mut().rev().take(10).find(|m| same(m)) {
            if !st.event {
                return Pushed::Dropped;
            }
            let old_text = std::mem::replace(&mut m.text, st.text);
            m.detail = st.detail;
            m.severity = m.severity.min(st.severity);
            m.event = true;
            return Pushed::Upgraded {
                old_text,
                message: m.clone(),
            };
        }
        if self.messages.len() >= 200 {
            self.messages.pop_front();
        }
        self.messages.push_back(st.clone());
        Pushed::Added(st)
    }

    /// Status texts with a chunk missing that isn't coming any more, added to
    /// the messages as far as they came. Asked for before every message, and
    /// now and then in case no more messages come.
    pub fn take_cut_texts(&mut self) -> Vec<StatusText> {
        let cut = self.text_chunks.take_cut(self.text_ms());
        cut.into_iter()
            .filter_map(|c| {
                let st = StatusText {
                    severity: c.severity,
                    text: c.text,
                    t_ms: c.at,
                    detail: None,
                    event: false,
                };
                match self.push_text(st) {
                    Pushed::Added(st) => Some(st),
                    _ => None,
                }
            })
            .collect()
    }

    /// Apply one message from the vehicle. Returns a new status text if there is one.
    pub fn apply(&mut self, seq: u8, msg: &MavMessage) -> Option<StatusText> {
        let now = Instant::now();
        self.stats.on_packet(seq, now, self.clock_us(now));
        self.apply_uncounted(msg)
    }

    /// A frame from the vehicle that can't be decoded: it did arrive.
    pub(crate) fn count_unread(&mut self, seq: u8) {
        let now = Instant::now();
        self.stats.on_packet(seq, now, self.clock_us(now));
    }

    /// As `apply`, for a message from another component of the vehicle (a
    /// companion computer): it numbers its packets on its own, so they say
    /// nothing about the autopilot's.
    pub(crate) fn apply_uncounted(&mut self, msg: &MavMessage) -> Option<StatusText> {
        let now = Instant::now();
        self.latest.insert(msg);
        let now_ms = self.elapsed_ms();
        let now_us = self.clock_us(now);
        let t = &mut self.telemetry;
        t.sub.apply(t.class, now_ms, msg);
        t.chute.apply(now_ms, msg);
        t.delivery.apply(now_ms, msg);
        t.seq += 1;
        match msg {
            MavMessage::HEARTBEAT(h) => {
                self.last_heartbeat = Some(now);
                let fw = match Firmware::from_autopilot(h.autopilot) {
                    Firmware::Generic => self.msp_firmware.unwrap_or(Firmware::Generic),
                    fw => fw,
                };
                let class = VehicleClass::from_mav_type(h.mavtype);
                t.firmware = Some(fw);
                t.class = Some(class);
                t.mav_type = h.mavtype as u32;
                t.armed = h
                    .base_mode
                    .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                t.custom_mode = h.custom_mode;
                t.flavor = t.flavor.for_firmware(fw);
                t.mode = autopilot::mode_name_in(fw, class, t.flavor, h.custom_mode).to_string();
                t.system_status = h.system_status as u8;
            }
            MavMessage::AUTOPILOT_VERSION(v) => {
                if let Some(fw) = Firmware::from_msp_variant(&v.middleware_custom_version) {
                    self.msp_firmware = Some(fw);
                    if t.firmware == Some(Firmware::Generic) {
                        let class = t.class.unwrap_or(VehicleClass::Other);
                        t.firmware = Some(fw);
                        t.mode =
                            autopilot::mode_name_in(fw, class, t.flavor, t.custom_mode).to_string();
                    }
                }
            }
            MavMessage::ATTITUDE(a) => {
                if a.yaw.is_finite() && self.take_heading(HeadingSrc::Attitude, now) {
                    self.telemetry.heading = a.yaw.to_degrees().rem_euclid(360.0);
                }
                let t = &mut self.telemetry;
                t.roll = a.roll;
                t.pitch = a.pitch;
                t.yaw = a.yaw;
                t.rollspeed = a.rollspeed;
                t.pitchspeed = a.pitchspeed;
                t.yawspeed = a.yawspeed;
            }
            MavMessage::VFR_HUD(v) => {
                if self.take_heading(HeadingSrc::VfrHud, now) {
                    // Some autopilots send -180..180; show 0..360 everywhere.
                    self.telemetry.heading = (v.heading as f32).rem_euclid(360.0);
                }
                let t = &mut self.telemetry;
                t.airspeed = v.airspeed;
                t.groundspeed = v.groundspeed;
                t.throttle = v.throttle;
                // GLOBAL_POSITION_INT is always above sea level; VFR_HUD is above
                // home on an ArduCopter with DEV_OPTIONS bit 1 set, and comes at
                // another moment than the height above home.
                if self
                    .pos_alt_at
                    .is_none_or(|at| now_us.saturating_sub(at) > POS_ALT_STALE_US)
                {
                    t.alt_msl = v.alt;
                }
                t.climb = v.climb;
            }
            MavMessage::GLOBAL_POSITION_INT(p) => {
                t.lat = p.lat as f64 / 1e7;
                t.lon = p.lon as f64 / 1e7;
                t.alt_rel = p.relative_alt as f32 / 1000.0;
                t.has_position = real_position(t.lat, t.lon, t.has_gps_pos, t.gps_lat, t.gps_lon);
                if t.has_position {
                    t.alt_msl = p.alt as f32 / 1000.0;
                    self.pos_alt_at = Some(now_us);
                }
                t.vel_n = p.vx as f32 / 100.0;
                t.vel_e = p.vy as f32 / 100.0;
                t.vel_d = p.vz as f32 / 100.0;
                t.pos_seq = t.pos_seq.wrapping_add(1);
                if p.hdg != u16::MAX && self.take_heading(HeadingSrc::GlobalPosition, now) {
                    self.telemetry.heading = (p.hdg as f32 / 100.0).rem_euclid(360.0);
                }
                let t = &mut self.telemetry;
                // Just restarted, a vehicle without GPS reports 0,0: keep the
                // last distance rather than the one from the Gulf of Guinea.
                if t.has_home && t.has_position {
                    t.dist_to_home = haversine_m(t.lat, t.lon, t.home_lat, t.home_lon) as f32;
                }
            }
            MavMessage::GPS_RAW_INT(g) => {
                t.gps_fix = g.fix_type as u8;
                // UINT8_MAX = unknown: no satellites, not 255 of them.
                t.gps_sats = if g.satellites_visible == u8::MAX {
                    0
                } else {
                    g.satellites_visible
                };
                let (lat, lon) = (g.lat as f64 / 1e7, g.lon as f64 / 1e7);
                t.has_gps_pos =
                    (g.lat != 0 || g.lon != 0) && lat.abs() <= 90.0 && lon.abs() <= 180.0;
                if t.has_gps_pos {
                    t.gps_lat = lat;
                    t.gps_lon = lon;
                }
                t.has_gps_alt = g.fix_type as u8 >= 3;
                if t.has_gps_alt {
                    t.gps_alt = g.alt as f32 / 1000.0;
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
                self.sys_battery_mv = Some(s.voltage_battery);
                t.battery_voltage = unwrap_voltage(s.voltage_battery, self.pack_v[0], now_us);
                t.battery_current = if s.current_battery < 0 {
                    0.0
                } else {
                    s.current_battery as f32 / 100.0
                };
                self.battery_heard |= battery_measured(s.voltage_battery, s.current_battery)
                    || s.battery_remaining > 0;
                // ACFLY sends 0 % with 0 V when no battery is connected to it,
                // where others send -1: that is no reading, not an empty
                // battery. Once there was a reading, 0 % is taken as sent.
                t.battery_remaining = if s.battery_remaining == 0 && !self.battery_heard {
                    -1
                } else {
                    s.battery_remaining
                };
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
            MavMessage::GPS_GLOBAL_ORIGIN(o) => {
                t.origin_lat = o.latitude as f64 / 1e7;
                t.origin_lon = o.longitude as f64 / 1e7;
                t.origin_alt = o.altitude as f32 / 1000.0;
                t.has_origin = true;
            }
            MavMessage::EXTENDED_SYS_STATE(s) => t.vtol_state = s.vtol_state as u8,
            MavMessage::MISSION_CURRENT(m) => {
                // PX4 counts from the first real item; the UI keeps home in slot 0.
                let px4 = t.firmware == Some(crate::autopilot::Firmware::Px4);
                // PX4 says seq u16::MAX while it has no valid mission (after a
                // fence or rally upload, or a clear): no current item.
                t.wp_current = if m.seq == u16::MAX {
                    0
                } else {
                    m.seq.saturating_add(u16::from(px4))
                };
                if self.legs[0].0 != t.wp_current {
                    self.legs = [(t.wp_current, false), self.legs[0]];
                }
                t.mission_id = m.mission_id;
                // 0 is also what a sender that leaves the field out (MAVLink 1,
                // older autopilots, the simulator) gives, so it counts as unknown.
                t.mission_total = (m.total != u16::MAX && m.total != 0).then_some(m.total);
                t.mission_state = match (m.mission_state as u8, m.total) {
                    // PX4 1.15 and 1.16 leave the state out, and say "no
                    // mission" with total u16::MAX. ACFLY only calls itself PX4.
                    (0, u16::MAX) if px4 && t.flavor == Flavor::Stock => {
                        crate::autopilot::MISSION_STATE_NO_MISSION
                    }
                    // PX4 also says "no mission" of one it holds but finds it
                    // can't fly (with a total): the vehicle does hold one.
                    (crate::autopilot::MISSION_STATE_NO_MISSION, _)
                        if px4 && t.mission_total.is_some() =>
                    {
                        0
                    }
                    (s, _) => s,
                };
                if px4 {
                    // PX4 numbers its items differently; not tracked.
                    self.mission_cmds.clear();
                } else if m.mission_id != 0 && m.mission_id != self.mission_id {
                    // A different plan (by its checksum): forget the cached one.
                    if self.mission_id != 0 {
                        self.mission_cmds.iter_mut().for_each(|c| *c = 0);
                    }
                    self.mission_id = m.mission_id;
                }
                if !px4
                    && m.total != u16::MAX
                    && m.total > 0
                    && usize::from(m.total) + 1 != self.mission_cmds.len()
                {
                    // The plan changed on the vehicle (another GCS, a script).
                    // ArduPilot's total leaves out home (item 0).
                    self.mission_cmds = vec![0; usize::from(m.total) + 1];
                }
                t.nav_command = nav_cmd(&self.mission_cmds, t.wp_current);
            }
            MavMessage::MISSION_ITEM_REACHED(m) => {
                let px4 = t.firmware == Some(crate::autopilot::Firmware::Px4);
                if px4 {
                    let seq = m.seq.saturating_add(1);
                    let last = self.px4_reached.replace((seq, now_us));
                    let repeat = last.is_some_and(|(s, at)| {
                        s == seq && now_us.saturating_sub(at) < PX4_REACHED_REPEAT_US
                    });
                    if !repeat {
                        t.reached(seq);
                    }
                } else if let Some(seq) = leg_reached(&mut self.legs, m.seq) {
                    let c = nav_cmd(&self.mission_cmds, seq);
                    if c == 0 || crate::mission_resume::is_nav(c) {
                        t.reached(seq);
                    }
                }
            }
            MavMessage::MISSION_COUNT(c)
                if c.mission_type == MavMissionType::MAV_MISSION_TYPE_MISSION
                    && t.firmware != Some(Firmware::Px4) =>
            {
                // Someone is downloading the plan: its items follow.
                if usize::from(c.count) != self.mission_cmds.len() {
                    self.mission_cmds = vec![0; usize::from(c.count)];
                    t.nav_command = nav_cmd(&self.mission_cmds, t.wp_current);
                }
            }
            MavMessage::MISSION_ITEM_INT(it)
                if it.mission_type == MavMissionType::MAV_MISSION_TYPE_MISSION
                    && t.firmware != Some(Firmware::Px4) =>
            {
                let seq = usize::from(it.seq);
                if seq >= self.mission_cmds.len() {
                    self.mission_cmds.resize(seq + 1, 0);
                }
                self.mission_cmds[seq] = crate::newcmd::command_of(it);
                if it.seq == t.wp_current {
                    self.nav_checked = Some((it.seq, now));
                }
                t.nav_command = nav_cmd(&self.mission_cmds, t.wp_current);
            }
            MavMessage::NAV_CONTROLLER_OUTPUT(n) => {
                t.wp_dist = n.wp_dist as f32;
                // ArduPlane sends these as -180..180.
                t.nav_bearing = (n.nav_bearing as f32).rem_euclid(360.0);
                t.target_bearing = (n.target_bearing as f32).rem_euclid(360.0);
                t.has_nav = true;
                self.last_nav = Some(now);
                t.alt_error = n.alt_error;
                t.xtrack_error = n.xtrack_error;
            }
            MavMessage::BATTERY_STATUS(b) if b.id == 0 => {
                self.pack_v[0] = crate::battery::pack_voltage(b).map(|v| (v, now_us));
                if let Some(mv) = self.sys_battery_mv {
                    t.battery_voltage = unwrap_voltage(mv, self.pack_v[0], now_us);
                }
                let cells = crate::battery::cells_of(b);
                t.has_cells = !cells.is_empty();
                if t.has_cells {
                    let lo = cells.iter().copied().fold(f32::INFINITY, f32::min);
                    let hi = cells.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                    t.battery_cell_min = lo;
                    t.battery_cell_spread = hi - lo;
                }
                t.has_battery_temp = b.temperature != i16::MAX;
                if t.has_battery_temp {
                    t.battery_temp = b.temperature as f32 / 100.0;
                }
            }
            MavMessage::SCALED_IMU(m) => {
                set_accel(t, m.xacc as f32, m.yacc as f32, m.zacc as f32, 0.001)
            }
            // ArduPilot's RAW_IMU is in mG too; other senders use raw counts.
            MavMessage::RAW_IMU(m) if t.firmware == Some(Firmware::ArduPilot) => {
                set_accel(t, m.xacc as f32, m.yacc as f32, m.zacc as f32, 0.001)
            }
            MavMessage::HIGHRES_IMU(m) => set_accel(t, m.xacc, m.yacc, m.zacc, 1.0 / 9.806_65),
            MavMessage::SCALED_PRESSURE(p) => {
                if p.press_abs.is_finite() && p.press_abs > 0.0 {
                    t.press_abs = p.press_abs;
                    t.press_temp = p.temperature as f32 / 100.0;
                }
            }
            MavMessage::BATTERY_STATUS(b) if b.id == 1 => {
                self.pack_v[1] = crate::battery::pack_voltage(b).map(|v| (v, now_us));
                t.has_battery2 = true;
                t.battery2_voltage = self.pack_v[1].map_or(0.0, |(v, _)| v);
                t.battery2_current = if b.current_battery < 0 {
                    0.0
                } else {
                    b.current_battery as f32 / 100.0
                };
                t.battery2_remaining = b.battery_remaining;
            }
            MavMessage::BATTERY2(b) => {
                t.has_battery2 = true;
                t.battery2_voltage = unwrap_voltage(b.voltage, self.pack_v[1], now_us);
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
                self.ekf_report_at = Some(now);
                t.has_ekf = true;
                t.ekf_flags = e.flags.bits() as u32;
                t.ekf_vel_var = e.velocity_variance;
                t.ekf_pos_var = e.pos_horiz_variance;
                t.ekf_hgt_var = e.pos_vert_variance;
                t.ekf_compass_var = e.compass_variance;
            }
            // PX4's EKF health. A vehicle that sends both kinds is read from
            // EKF_STATUS_REPORT.
            MavMessage::ESTIMATOR_STATUS(e)
                if self
                    .ekf_report_at
                    .is_none_or(|t| now.duration_since(t) > EKF_REPORT_STALE) =>
            {
                // NaN: this test isn't running.
                let ratio = |v: f32| if v.is_nan() { 0.0 } else { v };
                t.has_ekf = true;
                t.ekf_flags = ekf_flags_from(e.flags);
                t.ekf_vel_var = ratio(e.vel_ratio);
                t.ekf_pos_var = ratio(e.pos_horiz_ratio);
                t.ekf_hgt_var = ratio(e.pos_vert_ratio);
                t.ekf_compass_var = ratio(e.mag_ratio);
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
                    // ArduPilot: outputs 17-32 (SERVO_32_ENABLE). Not
                    // shown here, and not outputs 9-16 either.
                    1 if t.firmware == Some(Firmware::ArduPilot) => {}
                    // PX4 and MAVLink 1 senders: the second eight.
                    1 => t.servo[8..].copy_from_slice(&low),
                    _ => {}
                }
            }
            MavMessage::RELAY_STATUS(r) => {
                t.relay_on = r.on;
                t.relay_present = r.present;
            }
            MavMessage::PARAM_VALUE(p) => {
                let name = crate::params::id_str(&p.param_id);
                if let Some(f) = Flavor::from_param_name(&name) {
                    t.flavor = f.for_firmware(t.firmware.unwrap_or_default());
                }
            }
            MavMessage::STATUSTEXT(s) => {
                let text = self.text_chunks.push(s, self.text_ms())?;
                if let Some(f) = Flavor::from_status_text(&text) {
                    let t = &mut self.telemetry;
                    t.flavor = f.for_firmware(t.firmware.unwrap_or_default());
                }
                let st = StatusText {
                    severity: severity_u8(s.severity),
                    text,
                    t_ms: self.text_ms(),
                    detail: None,
                    event: false,
                };
                return match self.push_text(st) {
                    Pushed::Added(st) => Some(st),
                    _ => None,
                };
            }
            _ => {}
        }
        None
    }
}

/// ESTIMATOR_STATUS flags as EKF_STATUS_REPORT has them: the first ten are the
/// same. It has none for a bad accelerometer.
fn ekf_flags_from(f: EstimatorStatusFlags) -> u32 {
    let same = u32::from(f.bits()) & 0x3ff;
    if f.contains(EstimatorStatusFlags::ESTIMATOR_GPS_GLITCH) {
        same | u32::from(EkfStatusFlags::EKF_GPS_GLITCHING.bits())
    } else {
        same
    }
}

fn severity_u8(s: MavSeverity) -> u8 {
    s as u8
}

/// Body specific force in g from one IMU sample (`scale`: unit to g).
fn set_accel(t: &mut Telemetry, x: f32, y: f32, z: f32, scale: f32) {
    let (x, y, z) = (x * scale, y * scale, z * scale);
    if !(x.is_finite() && y.is_finite() && z.is_finite()) {
        return;
    }
    // All zero is free fall once the IMU has given a real sample; before that it is
    // a sender with no accelerometer behind the message, so it doesn't turn the
    // G meter on.
    if !t.has_accel && x == 0.0 && y == 0.0 && z == 0.0 {
        return;
    }
    t.has_accel = true;
    t.accel_x = x;
    t.accel_y = y;
    t.accel_z = z;
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::STATUSTEXT_DATA;
    use mavlink::dialects::ardupilotmega::{GpsFixType, GPS_RAW_INT_DATA};

    fn current(seq: u16, total: u16) -> MavMessage {
        MavMessage::MISSION_CURRENT(mavlink::dialects::ardupilotmega::MISSION_CURRENT_DATA {
            seq,
            total,
            ..Default::default()
        })
    }

    fn item(seq: u16, command: mavlink::dialects::ardupilotmega::MavCmd) -> MavMessage {
        MavMessage::MISSION_ITEM_INT(mavlink::dialects::ardupilotmega::MISSION_ITEM_INT_DATA {
            seq,
            command,
            ..Default::default()
        })
    }

    #[test]
    fn imu_gives_body_accel_in_g() {
        use mavlink::dialects::ardupilotmega::{HIGHRES_IMU_DATA, RAW_IMU_DATA, SCALED_IMU_DATA};
        let mut v = VehicleState::new();
        assert!(!v.telemetry.has_accel);
        v.apply(
            0,
            &MavMessage::SCALED_IMU(SCALED_IMU_DATA {
                xacc: 0,
                yacc: 250,
                zacc: -1000,
                ..Default::default()
            }),
        );
        assert!(v.telemetry.has_accel);
        assert!((v.telemetry.accel_y - 0.25).abs() < 1e-6);
        assert!((v.telemetry.accel_z + 1.0).abs() < 1e-6);
        // Raw counts from a non-ArduPilot sender are not g.
        v.apply(
            1,
            &MavMessage::RAW_IMU(RAW_IMU_DATA {
                zacc: -4096,
                ..Default::default()
            }),
        );
        assert!((v.telemetry.accel_z + 1.0).abs() < 1e-6);
        v.apply(
            2,
            &MavMessage::HIGHRES_IMU(HIGHRES_IMU_DATA {
                zacc: -2.0 * 9.806_65,
                ..Default::default()
            }),
        );
        assert!((v.telemetry.accel_z + 2.0).abs() < 1e-4);
        // Once the IMU is known, all zero is real: free fall reads 0 g.
        v.apply(3, &MavMessage::SCALED_IMU(SCALED_IMU_DATA::default()));
        assert!(v.telemetry.accel_z.abs() < 1e-6);
        // A sender whose first sample is all zero has no accelerometer behind it.
        let mut w = VehicleState::new();
        w.apply(0, &MavMessage::SCALED_IMU(SCALED_IMU_DATA::default()));
        assert!(!w.telemetry.has_accel);
    }

    #[test]
    fn same_news_by_statustext_and_event_is_listed_once() {
        let mut v = VehicleState::new();
        let st = |text: &str, t_ms: u64, event: bool| StatusText {
            severity: 4,
            text: text.into(),
            t_ms,
            detail: event.then(|| "Why".to_string()),
            event,
        };
        let denied = "Arming denied: Resolve system health failures first";
        assert!(matches!(
            v.push_text(st(denied, 1000, false)),
            Pushed::Added(_)
        ));
        // The event, with the checks appended, a moment later: replaces it.
        let fuller = format!("{denied} Compass");
        match v.push_text(st(&fuller, 1500, true)) {
            Pushed::Upgraded { old_text, message } => {
                assert_eq!(old_text, denied);
                assert_eq!(message.text, fuller);
                assert_eq!(message.t_ms, 1000, "keeps its place in the list");
                assert_eq!(message.detail.as_deref(), Some("Why"));
            }
            p => panic!("expected an upgrade, got {p:?}"),
        }
        assert_eq!(v.messages.len(), 1);
        // The STATUSTEXT after its event: dropped.
        assert_eq!(v.push_text(st(denied, 1600, false)), Pushed::Dropped);
        // Too late to be the same news.
        assert!(matches!(
            v.push_text(st(denied, 5000, false)),
            Pushed::Added(_)
        ));
        assert_eq!(v.messages.len(), 2);
    }

    #[test]
    fn another_vehicle_behind_the_id_starts_clean() {
        let mut v = VehicleState::new();
        v.telemetry.sysid = 1;
        v.telemetry.class = Some(VehicleClass::Plane);
        v.telemetry.mode = "QHOVER".into();
        v.telemetry.seq = 42;
        v.telemetry.sub.leak = true;
        v.set_mission_commands(vec![16, 16, 21]);
        v.apply(3, &text(0, 0, "Angle assist"));
        assert_eq!(v.messages.len(), 1);
        let received = v.stats.received;
        v.forget_vehicle();
        assert!(v.messages.is_empty(), "the old vehicle's messages");
        assert_eq!(v.telemetry.class, None);
        assert_eq!(v.telemetry.mode, "");
        assert!(!v.telemetry.sub.leak);
        assert_eq!(v.telemetry.battery_remaining, -1, "as for a new vehicle");
        assert!(v.mission_cmds.is_empty());
        // The link is the same: its id, counters and sequence go on.
        assert_eq!(v.telemetry.sysid, 1);
        assert_eq!(v.telemetry.seq, 43); // 42, and one for the text
        assert_eq!(v.stats.received, received);
    }

    #[test]
    fn knows_the_command_being_flown() {
        use mavlink::dialects::ardupilotmega::MavCmd;
        let mut v = VehicleState::new();
        // Uploaded here: home, waypoint, NAV_LAND. ArduPilot's total leaves out home.
        v.set_mission_commands(vec![16, 16, 21]);
        v.apply(0, &current(2, 2));
        assert_eq!(v.telemetry.nav_command, 21);
        v.apply(1, &current(1, 2));
        assert_eq!(v.telemetry.nav_command, 16);
        // The plan changed elsewhere: unknown until the item is heard.
        v.apply(2, &current(3, 4));
        assert_eq!(v.telemetry.nav_command, 0);
        v.apply(3, &item(3, MavCmd::MAV_CMD_NAV_VTOL_LAND));
        assert_eq!(v.telemetry.nav_command, 85);
        // Another item doesn't change the current one.
        v.apply(4, &item(1, MavCmd::MAV_CMD_NAV_WAYPOINT));
        assert_eq!(v.telemetry.nav_command, 85);
        assert!(!v.nav_command_needs_check(), "just confirmed");
        // Next item, known from the cache: shown at once, still confirmed with the vehicle.
        v.apply(5, &current(1, 4));
        assert_eq!(v.telemetry.nav_command, 16);
        assert!(v.nav_command_needs_check());
        // Replaced elsewhere by a plan of the same length: the answer corrects it.
        v.apply(6, &item(1, MavCmd::MAV_CMD_NAV_LAND));
        assert_eq!(v.telemetry.nav_command, 21);
    }

    #[test]
    fn a_new_mission_id_forgets_the_cached_plan() {
        let mut v = VehicleState::new();
        v.set_mission_commands(vec![16, 16, 21]);
        let with_id = |seq, id| {
            MavMessage::MISSION_CURRENT(mavlink::dialects::ardupilotmega::MISSION_CURRENT_DATA {
                seq,
                total: 2,
                mission_id: id,
                ..Default::default()
            })
        };
        v.apply(0, &with_id(2, 7));
        assert_eq!(
            v.telemetry.nav_command, 21,
            "first id after our upload is ours"
        );
        v.apply(1, &with_id(2, 8));
        assert_eq!(v.telemetry.nav_command, 0, "another plan, same length");
    }

    #[test]
    fn px4_with_no_mission_has_no_current_item() {
        // PX4 sends seq u16::MAX after a fence or rally upload or a clear;
        // its +1 (home in slot 0) must not overflow.
        let mut v = VehicleState::new();
        v.telemetry.firmware = Some(crate::autopilot::Firmware::Px4);
        let cur = |seq| {
            MavMessage::MISSION_CURRENT(mavlink::dialects::ardupilotmega::MISSION_CURRENT_DATA {
                seq,
                ..Default::default()
            })
        };
        v.apply(0, &cur(u16::MAX));
        assert_eq!(v.telemetry.wp_current, 0);
        v.apply(1, &cur(2));
        assert_eq!(v.telemetry.wp_current, 3);
    }

    #[test]
    fn px4_says_it_holds_no_mission() {
        use crate::autopilot::Firmware;
        use mavlink::dialects::ardupilotmega::MissionState;
        let state = |firmware, flavor, total, mission_state| {
            let mut v = VehicleState::new();
            v.telemetry.firmware = Some(firmware);
            v.telemetry.flavor = flavor;
            v.apply(
                0,
                &MavMessage::MISSION_CURRENT(
                    mavlink::dialects::ardupilotmega::MISSION_CURRENT_DATA {
                        total,
                        mission_state,
                        ..Default::default()
                    },
                ),
            );
            v.telemetry.mission_state
        };
        let none = MissionState::MISSION_STATE_NO_MISSION;
        let unknown = MissionState::MISSION_STATE_UNKNOWN;
        let (px4, stock) = (Firmware::Px4, Flavor::Stock);
        assert_eq!(state(px4, stock, u16::MAX, none), 1, "1.17 and newer");
        assert_eq!(state(px4, stock, u16::MAX, unknown), 1, "1.15 and 1.16");
        assert_eq!(state(px4, stock, 0, unknown), 0, "1.14 and older");
        assert_eq!(state(px4, stock, 4, unknown), 0, "holds four items");
        // It holds one, but finds that it can't fly it.
        assert_eq!(state(px4, stock, 4, none), 0);
        // Only calls itself PX4, so its total isn't taken for more than it is.
        assert_eq!(state(px4, Flavor::Acfly, u16::MAX, unknown), 0);
        // ArduPilot always says it with the state.
        let ap = Firmware::ArduPilot;
        assert_eq!(state(ap, stock, u16::MAX, unknown), 0);
        assert_eq!(state(ap, stock, 0, none), 1);
    }

    #[test]
    fn heading_ignores_vfr_hud_course_when_yaw_is_sent() {
        use mavlink::dialects::ardupilotmega::{
            ATTITUDE_DATA, GLOBAL_POSITION_INT_DATA, VFR_HUD_DATA,
        };
        // A real autopilot hovering at yaw 233°: GLOBAL_POSITION_INT.hdg and
        // ATTITUDE.yaw agree, VFR_HUD.heading carries a noisy course over
        // ground. The heading must stay at 233° instead of flipping.
        let mut v = VehicleState::new();
        for (i, course) in [49i16, -161, 109, -64, 0, 116].into_iter().enumerate() {
            v.apply(
                0,
                &MavMessage::ATTITUDE(ATTITUDE_DATA {
                    yaw: 233f32.to_radians() - std::f32::consts::TAU,
                    ..Default::default()
                }),
            );
            assert!(
                (v.telemetry.heading - 233.0).abs() < 0.1,
                "{i}: {}",
                v.telemetry.heading
            );
            v.apply(
                1,
                &MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                    hdg: 23296,
                    ..Default::default()
                }),
            );
            v.apply(
                2,
                &MavMessage::VFR_HUD(VFR_HUD_DATA {
                    heading: course,
                    ..Default::default()
                }),
            );
            assert!(
                (v.telemetry.heading - 232.96).abs() < 0.01,
                "{i}: {}",
                v.telemetry.heading
            );
        }
        // GLOBAL_POSITION_INT goes quiet: ATTITUDE takes over after 3 s, and
        // VFR_HUD still doesn't while ATTITUDE keeps coming (log time here).
        let mut v = VehicleState::new();
        let at = |v: &mut VehicleState, us: u64, m: MavMessage| {
            v.log_time_us = Some(us);
            v.apply(0, &m);
        };
        let att = |yaw: f32| {
            MavMessage::ATTITUDE(ATTITUDE_DATA {
                yaw,
                ..Default::default()
            })
        };
        let gpi = MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
            hdg: 9000,
            ..Default::default()
        });
        let vfr = MavMessage::VFR_HUD(VFR_HUD_DATA {
            heading: 10,
            ..Default::default()
        });
        at(&mut v, 0, gpi);
        at(&mut v, 2_950_000, att(1.0));
        at(&mut v, 3_010_000, vfr.clone());
        assert_eq!(
            v.telemetry.heading, 90.0,
            "GLOBAL_POSITION_INT still fresh-ish, ATTITUDE fresh"
        );
        at(&mut v, 3_100_000, att(1.0));
        assert!(
            (v.telemetry.heading - 57.2958).abs() < 0.01,
            "ATTITUDE after 3 s"
        );
        at(&mut v, 3_200_000, vfr.clone());
        assert!(
            (v.telemetry.heading - 57.2958).abs() < 0.01,
            "VFR_HUD while ATTITUDE is fresh"
        );
        at(&mut v, 6_300_000, vfr);
        assert_eq!(
            v.telemetry.heading, 10.0,
            "VFR_HUD once nothing better is sent"
        );

        // No hdg in GLOBAL_POSITION_INT (UINT16_MAX): ATTITUDE yaw still wins.
        let mut v = VehicleState::new();
        v.apply(
            0,
            &MavMessage::ATTITUDE(ATTITUDE_DATA {
                yaw: 1.0,
                ..Default::default()
            }),
        );
        v.apply(
            1,
            &MavMessage::VFR_HUD(VFR_HUD_DATA {
                heading: 10,
                ..Default::default()
            }),
        );
        assert!((v.telemetry.heading - 57.2958).abs() < 0.01);
    }

    #[test]
    fn heading_and_bearings_are_0_to_360() {
        use mavlink::dialects::ardupilotmega::{NAV_CONTROLLER_OUTPUT_DATA, VFR_HUD_DATA};
        let mut v = VehicleState::new();
        v.apply(
            0,
            &MavMessage::VFR_HUD(VFR_HUD_DATA {
                heading: -170,
                ..Default::default()
            }),
        );
        assert_eq!(v.telemetry.heading, 190.0);
        v.apply(
            1,
            &MavMessage::NAV_CONTROLLER_OUTPUT(NAV_CONTROLLER_OUTPUT_DATA {
                nav_bearing: -90,
                target_bearing: -1,
                ..Default::default()
            }),
        );
        assert_eq!(v.telemetry.nav_bearing, 270.0);
        assert_eq!(v.telemetry.target_bearing, 359.0);
    }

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
    fn the_waypoint_goes_when_the_vehicle_stops_flying_to_one() {
        use mavlink::dialects::ardupilotmega::NAV_CONTROLLER_OUTPUT_DATA;
        let nav = MavMessage::NAV_CONTROLLER_OUTPUT(NAV_CONTROLLER_OUTPUT_DATA {
            wp_dist: 634,
            xtrack_error: 12.0,
            target_bearing: 90,
            ..Default::default()
        });
        let mut v = VehicleState::new();
        v.apply(0, &nav);
        let t0 = v.last_nav.unwrap();
        let secs = Duration::from_secs;
        // The link went quiet, or a replay is paused: nothing changes.
        if let Some(at) = Instant::now().checked_sub(secs(60)) {
            v.last_nav = Some(at);
            v.last_heartbeat = Some(at + secs(1));
            assert_eq!(v.snapshot().wp_dist, 634.0);
        }
        v.last_nav = Some(t0);
        // ArduPlane in MANUAL: heartbeats, but no NAV_CONTROLLER_OUTPUT.
        v.last_heartbeat = Some(t0 + secs(6));
        let t = v.snapshot();
        assert!(!t.has_nav);
        assert_eq!(
            (t.wp_dist, t.xtrack_error, t.target_bearing),
            (0.0, 0.0, 0.0)
        );
        // Back in AUTO.
        v.apply(1, &nav);
        v.last_heartbeat = v.last_nav;
        assert_eq!(v.snapshot().wp_dist, 634.0);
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
        let t0 = v.last_wind.unwrap();
        v.last_heartbeat = Some(t0 + Duration::from_secs(5));
        assert!(v.snapshot().has_wind);
        // Heartbeats still come, but no WIND for longer than WIND_STALE.
        v.last_heartbeat = Some(t0 + Duration::from_secs(11));
        assert!(!v.snapshot().has_wind);
        assert!(!v.snapshot().has_wind);
        // It comes back with the next estimate.
        v.apply(1, &wind);
        v.last_heartbeat = v.last_wind;
        assert!(v.snapshot().has_wind);
        // Nothing comes any more (a replay is paused): it stands still.
        let quiet = Duration::from_secs(20);
        if let Some(at) = Instant::now().checked_sub(quiet) {
            v.last_wind = Some(at);
            v.last_heartbeat = Some(at);
            assert!(v.snapshot().has_wind);
        }
    }

    #[test]
    fn loss_from_seq_gaps() {
        let mut s = LinkStats::default();
        let now = Instant::now();
        for seq in [0u8, 1, 2, 5, 6] {
            s.on_packet(seq, now, 0);
        }
        assert_eq!(s.lost, 2.0);
        assert!((s.loss_pct() - 2.0 * 100.0 / 7.0).abs() < 0.01);
    }

    #[test]
    fn the_loss_is_that_of_lately() {
        // Ten minutes at 50 packets a second, then every other one is lost.
        let mut s = LinkStats::default();
        let now = Instant::now();
        let (mut seq, mut at) = (0u8, 0u64);
        let mut run = |s: &mut LinkStats, secs: u64, step: u8| {
            for _ in 0..secs * 50 / u64::from(step) {
                seq = seq.wrapping_add(step);
                at += 20_000 * u64::from(step);
                s.on_packet(seq, now, at);
            }
        };
        run(&mut s, 600, 1);
        assert_eq!(s.loss_pct(), 0.0);
        run(&mut s, 15, 2);
        assert!(s.loss_pct() > 20.0, "{}", s.loss_pct());
        run(&mut s, 60, 2);
        assert!((s.loss_pct() - 50.0).abs() < 5.0, "{}", s.loss_pct());
        // And a link that is good again says so.
        run(&mut s, 60, 1);
        assert!(s.loss_pct() < 5.0, "{}", s.loss_pct());
        // A log played back from the start.
        s.on_packet(0, now, 0);
        assert_eq!(s.aged_us, Some(0));
    }

    #[test]
    fn a_late_packet_is_not_lost() {
        let mut s = LinkStats::default();
        let now = Instant::now();
        // Every tenth packet comes after the one behind it, around the wrap too.
        for block in 0u16..100 {
            for i in [0, 1, 2, 3, 4, 5, 6, 8, 7, 9] {
                s.on_packet((block * 10 + i) as u8, now, 0);
            }
        }
        assert_eq!((s.lost, s.received), (0.0, 1000.0));
        // The same packet twice (two routes) counts once.
        s.on_packet((999u16 % 256) as u8, now, 0);
        s.on_packet((995u16 % 256) as u8, now, 0);
        assert_eq!((s.lost, s.received), (0.0, 1000.0));
        // One really lost, and one that comes 100 packets late.
        for i in (1000u16..1110).filter(|i| ![1004, 1008].contains(i)) {
            s.on_packet(i as u8, now, 0);
        }
        assert_eq!(s.lost, 2.0);
        s.on_packet(1008u16 as u8, now, 0);
        assert_eq!((s.lost, s.received), (1.0, 1109.0));
    }

    #[test]
    fn a_late_packet_takes_back_what_it_counts() {
        let mut s = LinkStats::default();
        let now = Instant::now();
        // 1 to 5 are missing, then 7 after the counts were aged.
        for (seq, at) in [(0, 0), (6, 4_900_000), (8, 5_100_000)] {
            s.on_packet(seq, now, at);
        }
        assert!((s.lost - 5.0).abs() < 1e-4, "{}", s.lost);
        for seq in 1..=5 {
            s.on_packet(seq, now, 5_200_000);
        }
        assert!((s.lost - 1.0).abs() < 1e-4, "{}", s.lost);
        // Two rounds later it isn't late any more, it is lost.
        s.on_packet(9, now, 15_100_000);
        let lost = s.lost;
        s.on_packet(7, now, 15_200_000);
        assert_eq!(s.lost, lost);
        assert!((lost - 0.64).abs() < 1e-4, "{lost}");
    }

    #[test]
    fn a_restart_starts_the_count_again() {
        let mut s = LinkStats::default();
        let now = Instant::now();
        for seq in 0..100 {
            s.on_packet(seq, now, 0);
        }
        let later = now + Duration::from_secs(3);
        for seq in [0, 1, 3] {
            s.on_packet(seq, later, 0);
        }
        assert_eq!((s.lost, s.received), (1.0, 103.0));
    }

    #[test]
    fn ardupilot_outputs_17_to_32_are_not_9_to_16() {
        use mavlink::dialects::ardupilotmega::{
            MavAutopilot, HEARTBEAT_DATA, SERVO_OUTPUT_RAW_DATA,
        };
        let hb = |autopilot| {
            MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                autopilot,
                ..Default::default()
            })
        };
        let out = |port: u8, first: u16| {
            MavMessage::SERVO_OUTPUT_RAW(SERVO_OUTPUT_RAW_DATA {
                port,
                servo1_raw: first,
                servo9_raw: if port == 0 { 1500 } else { 0 },
                ..Default::default()
            })
        };
        let mut v = VehicleState::new();
        v.apply(0, &hb(MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA));
        v.apply(1, &out(0, 1100));
        v.apply(2, &out(1, 0));
        assert_eq!((v.telemetry.servo[0], v.telemetry.servo[8]), (1100, 1500));
        // On PX4 port 1 is the AUX outputs, shown as 9-16.
        let mut v = VehicleState::new();
        v.apply(0, &hb(MavAutopilot::MAV_AUTOPILOT_PX4));
        v.apply(1, &out(0, 1100));
        v.apply(2, &out(1, 1900));
        assert_eq!((v.telemetry.servo[0], v.telemetry.servo[8]), (1100, 1900));
    }

    #[test]
    fn px4_reports_its_ekf_too() {
        use mavlink::dialects::ardupilotmega::{EKF_STATUS_REPORT_DATA, ESTIMATOR_STATUS_DATA};
        let est = |vel: f32| {
            MavMessage::ESTIMATOR_STATUS(ESTIMATOR_STATUS_DATA {
                vel_ratio: vel,
                pos_horiz_ratio: 0.2,
                pos_vert_ratio: 0.3,
                mag_ratio: f32::NAN,
                flags: EstimatorStatusFlags::ESTIMATOR_ATTITUDE
                    | EstimatorStatusFlags::ESTIMATOR_POS_HORIZ_ABS
                    | EstimatorStatusFlags::ESTIMATOR_GPS_GLITCH
                    | EstimatorStatusFlags::ESTIMATOR_ACCEL_ERROR,
                ..Default::default()
            })
        };
        let mut v = VehicleState::new();
        assert!(!v.telemetry.has_ekf);
        v.apply(0, &est(1.4));
        let t = v.snapshot();
        assert!(t.has_ekf);
        assert_eq!(
            [
                t.ekf_vel_var,
                t.ekf_pos_var,
                t.ekf_hgt_var,
                t.ekf_compass_var
            ],
            [1.4, 0.2, 0.3, 0.0]
        );
        // 1024 there is a GPS glitch, here "never healthy".
        assert_eq!(t.ekf_flags, 1 | 16 | 32768);
        // ArduPilot's own report wins while it comes.
        v.apply(
            1,
            &MavMessage::EKF_STATUS_REPORT(EKF_STATUS_REPORT_DATA {
                velocity_variance: 0.1,
                ..Default::default()
            }),
        );
        v.apply(2, &est(1.4));
        assert_eq!(v.snapshot().ekf_vel_var, 0.1);
    }

    #[test]
    fn waypoints_are_reached_not_jumped_to() {
        use mavlink::dialects::ardupilotmega::MISSION_ITEM_REACHED_DATA;
        let reached = |seq| MavMessage::MISSION_ITEM_REACHED(MISSION_ITEM_REACHED_DATA { seq });
        let at = |v: &mut VehicleState| {
            let t = v.snapshot();
            (t.wp_reached, t.wp_reached_count)
        };
        let mut v = VehicleState::new();
        // Home, takeoff, speed, waypoint, speed, camera, waypoint.
        v.set_mission_commands(vec![16, 22, 178, 16, 178, 203, 16]);
        v.apply(0, &current(1, 6));
        v.apply(1, &reached(1));
        assert_eq!(at(&mut v), (1, 1));
        // The speed change is done too, but isn't a waypoint; nor is a Guided target.
        v.apply(2, &reached(2));
        v.apply(3, &current(3, 6));
        v.apply(4, &reached(2));
        v.apply(5, &reached(0));
        assert_eq!(at(&mut v), (1, 1));
        // The waypoint, but only the speed change after it is reported, and
        // then the camera: before or after the next item becomes the current one.
        v.apply(6, &reached(4));
        assert_eq!(at(&mut v), (3, 2));
        v.apply(7, &current(6, 6));
        v.apply(8, &reached(5));
        assert_eq!(at(&mut v), (3, 2));
        // A jump back, and one forwards.
        v.apply(9, &current(3, 6));
        v.apply(10, &current(6, 6));
        assert_eq!(at(&mut v), (3, 2));
        v.apply(11, &reached(6));
        assert_eq!(at(&mut v), (6, 3));
        // The mission isn't known.
        v.set_mission_commands(vec![]);
        v.apply(12, &current(3, 0));
        v.apply(13, &current(6, 0));
        v.apply(14, &reached(4));
        assert_eq!(at(&mut v), (3, 4));

        // PX4 counts from 0, and repeats itself once a second.
        let mut v = VehicleState::new();
        v.telemetry.firmware = Some(crate::autopilot::Firmware::Px4);
        let mut say = |s: u64, m: &MavMessage| {
            v.log_time_us = Some(s * 1_000_000);
            v.apply(0, m);
            at(&mut v)
        };
        say(1, &current(1, 3));
        assert_eq!(say(2, &reached(0)), (1, 1));
        assert_eq!(say(3, &reached(0)), (1, 1));
        say(20, &current(2, 3));
        assert_eq!(say(20, &reached(2)), (3, 2));
        // A jump back while it still repeats that.
        say(21, &current(0, 3));
        assert_eq!(say(21, &reached(2)), (3, 2));
        assert_eq!(say(23, &reached(2)), (3, 2));
        assert_eq!(say(24, &reached(2)), (3, 2));
        // Flown to the end again, the last item twice.
        assert_eq!(say(40, &reached(0)), (1, 3));
        assert_eq!(say(60, &reached(2)), (3, 4));
        assert_eq!(say(61, &reached(2)), (3, 4));
        assert_eq!(say(90, &reached(2)), (3, 5));
    }

    #[test]
    fn no_battery_connected_is_not_an_empty_one() {
        use mavlink::dialects::ardupilotmega::SYS_STATUS_DATA;
        let after = |v: &mut VehicleState, mv: u16, ca: i16, pct: i8| {
            v.apply(
                0,
                &MavMessage::SYS_STATUS(SYS_STATUS_DATA {
                    voltage_battery: mv,
                    current_battery: ca,
                    battery_remaining: pct,
                    ..Default::default()
                }),
            );
            v.snapshot().battery_remaining
        };
        // ACFLY on USB power: 0 V, 0.01 A, 0 %.
        let mut v = VehicleState::new();
        assert_eq!(after(&mut v, 0, 1, 0), -1);
        // An empty battery has a voltage.
        assert_eq!(after(&mut v, 13_200, 100, 0), 0);
        // Its sensor failing later doesn't hide the warning.
        assert_eq!(after(&mut v, 0, 0, 0), 0);
        // Monitors that measure only the current: 0 V all along.
        assert_eq!(after(&mut VehicleState::new(), 0, 1_200, 0), 0);
        let mut v = VehicleState::new();
        assert_eq!(after(&mut v, 0, 0, 3), 3);
        assert_eq!(after(&mut v, 0, 0, 0), 0);
        assert_eq!(after(&mut VehicleState::new(), u16::MAX, -1, -1), -1);
    }

    /// Over 65.5 V the u16 millivolts of SYS_STATUS and BATTERY2 wrap around
    /// (seen from ArduCopter 4.6.2 SITL at 67.2 V: 1664 mV, and BATTERY_STATUS
    /// with 65534 + 1666 mV).
    #[test]
    fn battery_over_65_volts_is_not_shown_as_empty() {
        use mavlink::dialects::ardupilotmega::{
            BATTERY2_DATA, BATTERY_STATUS_DATA, SYS_STATUS_DATA,
        };
        let sys = |mv: u16| {
            MavMessage::SYS_STATUS(SYS_STATUS_DATA {
                voltage_battery: mv,
                ..Default::default()
            })
        };
        let bat = |id: u8, cells: &[u16]| {
            let mut voltages = [u16::MAX; 10];
            voltages[..cells.len()].copy_from_slice(cells);
            MavMessage::BATTERY_STATUS(BATTERY_STATUS_DATA {
                id,
                voltages,
                ..Default::default()
            })
        };
        let near = |a: f32, b: f32| assert!((a - b).abs() < 0.01, "{a} V, not {b} V");
        let mut v = VehicleState::new();
        v.apply(0, &sys(1664));
        // BATTERY_STATUS corrects it at once, and SYS_STATUS then keeps it.
        v.apply(1, &bat(0, &[65534, 1666]));
        near(v.snapshot().battery_voltage, 67.2);
        v.apply(2, &sys(1500));
        near(v.snapshot().battery_voltage, 67.036);
        // Down through the limit, before the next BATTERY_STATUS.
        v.apply(3, &sys(65400));
        near(v.snapshot().battery_voltage, 65.4);
        // Another, smaller battery.
        v.apply(4, &bat(0, &[12600]));
        v.apply(5, &sys(12600));
        near(v.snapshot().battery_voltage, 12.6);
        v.apply(6, &sys(u16::MAX));
        near(v.snapshot().battery_voltage, 0.0);
        // PX4's SYS_STATUS is about its lowest battery, here not the first.
        v.apply(6, &bat(0, &[65534, 9466]));
        v.apply(6, &sys(22_200));
        near(v.snapshot().battery_voltage, 22.2);
        // A BATTERY_STATUS that stopped coming no longer counts (log time).
        v.log_time_us = Some(1_000_000);
        v.apply(6, &bat(0, &[65534, 1666]));
        v.apply(6, &sys(1664));
        near(v.snapshot().battery_voltage, 67.2);
        v.apply(6, &sys(u16::MAX));
        near(v.snapshot().battery_voltage, 0.0);
        v.log_time_us = Some(12_000_000);
        v.apply(6, &sys(12_600));
        near(v.snapshot().battery_voltage, 12.6);
        v.apply(6, &sys(1664));
        near(v.snapshot().battery_voltage, 1.664);

        // The second battery: BATTERY2 comes in between.
        v.apply(7, &bat(1, &[65534, 1666]));
        near(v.snapshot().battery2_voltage, 67.2);
        v.apply(
            8,
            &MavMessage::BATTERY2(BATTERY2_DATA {
                voltage: 1664,
                current_battery: 100,
            }),
        );
        near(v.snapshot().battery2_voltage, 67.2);
        // Cells 11 to 14 count too (a 12S pack).
        let mut twelve = BATTERY_STATUS_DATA {
            id: 1,
            voltages: [4000; 10],
            ..Default::default()
        };
        twelve.voltages_ext[..2].copy_from_slice(&[4000, 4000]);
        v.apply(9, &MavMessage::BATTERY_STATUS(twelve));
        near(v.snapshot().battery2_voltage, 48.0);
    }

    /// ArduCopter with DEV_OPTIONS bit 1 puts the height above home in
    /// VFR_HUD (seen in SITL: VFR_HUD 0.02 m, GLOBAL_POSITION_INT 584.09 m).
    #[test]
    fn height_above_sea_level_is_the_position_messages() {
        use mavlink::dialects::ardupilotmega::{GLOBAL_POSITION_INT_DATA, VFR_HUD_DATA};
        let gpi = |alt: i32, lat: i32| {
            MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                lat,
                lon: 1_491_652_300,
                alt,
                relative_alt: 20_000,
                ..Default::default()
            })
        };
        let vfr = |alt: f32| {
            MavMessage::VFR_HUD(VFR_HUD_DATA {
                alt,
                ..Default::default()
            })
        };
        let mut v = VehicleState::new();
        // Without a position VFR_HUD is all there is.
        v.apply(0, &vfr(584.1));
        assert_eq!(v.snapshot().alt_msl, 584.1);
        v.apply(1, &gpi(604_000, -353_632_610));
        v.apply(2, &vfr(20.0));
        assert_eq!(v.snapshot().alt_msl, 604.0);
        // No position for a while, by the log's clock: VFR_HUD again.
        v.log_time_us = Some(1_000_000);
        v.apply(3, &gpi(604_000, -353_632_610));
        v.log_time_us = Some(10_000_000);
        v.apply(4, &vfr(590.0));
        assert_eq!(v.snapshot().alt_msl, 604.0);
        v.log_time_us = Some(11_500_000);
        v.apply(5, &vfr(590.0));
        assert_eq!(v.snapshot().alt_msl, 590.0);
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

    #[test]
    fn a_long_statustext_with_its_end_lost_is_shown() {
        let mut v = VehicleState::new();
        const T: u64 = 1_797_781_409_000_000;
        let start = "Arming denied: Resolve system health failures firs";
        v.log_time_us = Some(T);
        assert!(v.apply(0, &text(27, 0, start)).is_none());
        assert!(v.take_cut_texts().is_empty());
        v.log_time_us = Some(T + 1_500_000);
        let cut = v.take_cut_texts();
        assert_eq!(cut.len(), 1);
        assert_eq!(cut[0].text, format!("{start} …"));
        assert_eq!((cut[0].severity, cut[0].t_ms), (2, T / 1000));
        assert_eq!(v.messages.len(), 1);
        // The same news as a PX4 event takes its place.
        let whole = StatusText {
            severity: 2,
            text: "Arming denied: Resolve system health failures first".into(),
            t_ms: T / 1000 + 100,
            detail: None,
            event: true,
        };
        assert!(matches!(v.push_text(whole), Pushed::Upgraded { .. }));
        assert_eq!(v.messages.len(), 1);
    }

    #[test]
    fn a_replayed_text_carries_the_time_it_was_recorded() {
        let mut v = VehicleState::new();
        // A tlog frame's time: Unix µs.
        v.log_time_us = Some(1_797_781_409_487_922);
        let st = v.apply(0, &text(0, 0, "Mission: 1 Takeoff")).unwrap();
        assert_eq!(st.t_ms, 1_797_781_409_487);
        // Live (or a log without wall time): ms since the link opened.
        v.log_time_us = None;
        assert!(v.apply(1, &text(0, 0, "Arming motors")).unwrap().t_ms < 1_000_000);
        v.log_time_us = Some(5_000_000);
        assert!(v.apply(2, &text(0, 0, "Land complete")).unwrap().t_ms < 1_000_000);
    }

    #[test]
    fn a_kept_text_tells_its_age() {
        let mut v = VehicleState::new();
        v.apply(0, &text(0, 0, "Battery 1 is low"));
        v.opened -= Duration::from_secs(5);
        v.apply(1, &text(0, 0, "Mission: 3 WP"));
        let ages: Vec<_> = v.past_texts().iter().map(|p| p.age_ms / 1000).collect();
        assert_eq!(ages, [5, 0]);
        // Replayed: against the log's clock, also where that is paused.
        let mut v = VehicleState::new();
        v.log_time_us = Some(1_797_781_409_000_000);
        v.apply(0, &text(0, 0, "Land complete"));
        v.log_time_us = Some(1_797_781_439_000_000);
        let past = v.past_texts();
        assert_eq!(past[0].age_ms, 30_000);
        // The UI reads it as the message plus its age.
        let j = serde_json::to_value(&past[0]).unwrap();
        assert_eq!(
            (&j["text"], &j["age_ms"]),
            (&"Land complete".into(), &30_000.into())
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
    fn position_dead_reckoned_from_null_island_is_no_position() {
        use mavlink::dialects::ardupilotmega::GLOBAL_POSITION_INT_DATA;
        let gpi = |lat: i32, lon: i32| {
            MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                lat,
                lon,
                hdg: u16::MAX,
                ..Default::default()
            })
        };
        let mut v = VehicleState::new();
        // ArduPlane SITL before its EKF origin: 0.000099, -0.000034.
        v.apply(0, &gpi(990, -344));
        assert!(!v.telemetry.has_position);
        // The GPS is in Canberra: still nothing.
        v.apply(
            1,
            &gps_raw(-353_632_610, 1_491_652_300, GpsFixType::GPS_FIX_TYPE_3D_FIX),
        );
        v.apply(2, &gpi(990, -344));
        assert!(!v.telemetry.has_position);
        // Once the EKF has an origin, the real place.
        v.apply(3, &gpi(-353_632_610, 1_491_652_300));
        assert!(v.telemetry.has_position);
        // A vehicle really near 0,0 (its GPS says so too) keeps its position.
        let mut w = VehicleState::new();
        w.apply(0, &gps_raw(5_000, -3_000, GpsFixType::GPS_FIX_TYPE_3D_FIX));
        w.apply(1, &gpi(5_010, -3_000));
        assert!(w.telemetry.has_position);
    }

    #[test]
    fn distance_home_waits_for_a_real_position() {
        use mavlink::dialects::ardupilotmega::{GLOBAL_POSITION_INT_DATA, HOME_POSITION_DATA};
        let gpi = |lat: i32, lon: i32| {
            MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                lat,
                lon,
                hdg: u16::MAX,
                ..Default::default()
            })
        };
        let mut v = VehicleState::new();
        v.apply(
            0,
            &MavMessage::HOME_POSITION(HOME_POSITION_DATA {
                latitude: -353_632_610,
                longitude: 1_491_652_300,
                ..Default::default()
            }),
        );
        v.apply(1, &gpi(-353_632_610, 1_491_662_300));
        let d = v.telemetry.dist_to_home;
        assert!((80.0..100.0).contains(&d), "{d}");
        // It reboots: 0,0 until its GPS has a fix again, not 14,000 km away.
        v.apply(2, &gpi(0, 0));
        assert_eq!(v.telemetry.dist_to_home, d);
        // ArduPlane dead-reckons a little way from there.
        v.apply(3, &gpi(990, -344));
        assert_eq!(v.telemetry.dist_to_home, d);
        v.apply(4, &gpi(-353_632_610, 1_491_652_300));
        assert!(v.telemetry.dist_to_home < 0.1);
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

    fn heartbeat(
        autopilot: mavlink::dialects::ardupilotmega::MavAutopilot,
        custom_mode: u32,
    ) -> MavMessage {
        MavMessage::HEARTBEAT(mavlink::dialects::ardupilotmega::HEARTBEAT_DATA {
            custom_mode,
            mavtype: mavlink::dialects::ardupilotmega::MavType::MAV_TYPE_QUADROTOR,
            autopilot,
            ..Default::default()
        })
    }

    #[test]
    fn acfly_is_told_apart_from_px4() {
        use crate::autopilot::{px4_mode, Flavor, ACFLY_POSCTL_AVOID, PX4_POSCTL};
        use mavlink::dialects::ardupilotmega::MavAutopilot::*;
        let avoid = px4_mode(PX4_POSCTL, ACFLY_POSCTL_AVOID);
        let mut v = VehicleState::new();
        v.apply(0, &heartbeat(MAV_AUTOPILOT_PX4, avoid));
        assert_eq!(v.telemetry.flavor, Flavor::Stock);
        assert_eq!(v.telemetry.mode, "POSCTL_SLOW");
        v.apply(1, &text(0, 0, "Welcome to ACFLY!"));
        assert_eq!(v.telemetry.flavor, Flavor::Acfly);
        v.apply(2, &heartbeat(MAV_AUTOPILOT_PX4, avoid));
        assert_eq!(v.telemetry.mode, "POSCTL_AVOID");

        // Its own parameters give it away too.
        let mut v = VehicleState::new();
        v.apply(0, &heartbeat(MAV_AUTOPILOT_PX4, 0));
        v.apply(
            1,
            &MavMessage::PARAM_VALUE(mavlink::dialects::ardupilotmega::PARAM_VALUE_DATA {
                param_id: "Sf_SfRtMode".into(),
                ..Default::default()
            }),
        );
        assert_eq!(v.telemetry.flavor, Flavor::Acfly);

        // An ArduPilot vehicle never is.
        let mut v = VehicleState::new();
        v.apply(0, &heartbeat(MAV_AUTOPILOT_ARDUPILOTMEGA, 0));
        v.apply(1, &text(0, 0, "Welcome to ACFLY!"));
        assert_eq!(v.telemetry.flavor, Flavor::Stock);
    }

    #[test]
    fn msp_link_names_inav_and_betaflight() {
        use crate::msp::modes::{code, ALTHOLD_FLAG};
        let mut v = VehicleState::new();
        let hb = |mode| {
            MavMessage::HEARTBEAT(mavlink::dialects::ardupilotmega::HEARTBEAT_DATA {
                custom_mode: mode,
                mavtype: mavlink::dialects::ardupilotmega::MavType::MAV_TYPE_QUADROTOR,
                autopilot: mavlink::dialects::ardupilotmega::MavAutopilot::MAV_AUTOPILOT_GENERIC,
                base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
                system_status: mavlink::dialects::ardupilotmega::MavState::MAV_STATE_STANDBY,
                mavlink_version: 3,
            })
        };
        // The HEARTBEAT alone is a generic autopilot.
        v.apply(0, &hb(code::ANGLE | ALTHOLD_FLAG));
        assert_eq!(v.telemetry.firmware, Some(Firmware::Generic));
        let mut av = mavlink::dialects::ardupilotmega::AUTOPILOT_VERSION_DATA::default();
        av.middleware_custom_version[..4].copy_from_slice(b"INAV");
        v.apply(1, &MavMessage::AUTOPILOT_VERSION(av.clone()));
        assert_eq!(v.telemetry.firmware, Some(Firmware::Inav));
        assert_eq!(v.telemetry.mode, "ANGLE_ALTHOLD");
        // It stays iNav on the next HEARTBEAT.
        v.apply(2, &hb(code::RTH));
        assert_eq!(v.telemetry.firmware, Some(Firmware::Inav));
        assert_eq!(v.telemetry.mode, "RTH");
        av.middleware_custom_version[..4].copy_from_slice(b"BTFL");
        let mut b = VehicleState::new();
        b.apply(0, &MavMessage::AUTOPILOT_VERSION(av));
        b.apply(1, &hb(code::GPS_RESCUE));
        assert_eq!(b.telemetry.firmware, Some(Firmware::Betaflight));
        assert_eq!(b.telemetry.mode, "GPS_RESCUE");
    }
}
