//! Antenna trackers: an ArduPilot AntennaTracker heard on any link. It is
//! not a fleet vehicle (it can't fly, and must never become the active
//! vehicle); the GCS feeds it the tracked vehicle's position and shows where
//! it points. The sending side lives in `gcs/tracker.rs`.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{
    MavAutopilot, MavCmd, MavMessage, MavMissionResult, MavModeFlag, MavParamType, MavResult,
    MavType,
};
use serde::Serialize;

use crate::autopilot::FlightMode;
use crate::link::Connection;

/// AntennaTracker's modes (`AntennaTracker/mode.h`). Only these numbers are
/// ever sent to a tracker, and only to one that says it is a tracker.
pub const MODES: &[FlightMode] = &[
    FlightMode {
        custom_mode: 0,
        name: "MANUAL",
    },
    FlightMode {
        custom_mode: 1,
        name: "STOP",
    },
    FlightMode {
        custom_mode: 2,
        name: "SCAN",
    },
    FlightMode {
        custom_mode: 3,
        name: "SERVOTEST",
    },
    FlightMode {
        custom_mode: 4,
        name: "GUIDED",
    },
    FlightMode {
        custom_mode: 10,
        name: "AUTO",
    },
    FlightMode {
        custom_mode: 16,
        name: "INITIALISING",
    },
];

pub fn mode_name(custom_mode: u32) -> &'static str {
    MODES
        .iter()
        .find(|m| m.custom_mode == custom_mode)
        .map(|m| m.name)
        .unwrap_or("UNKNOWN")
}

pub fn mode(name: &str) -> Option<&'static FlightMode> {
    MODES.iter().find(|m| m.name.eq_ignore_ascii_case(name))
}

/// Whether a HEARTBEAT is an ArduPilot antenna tracker's.
pub fn is_tracker(autopilot: MavAutopilot, t: MavType) -> bool {
    t == MavType::MAV_TYPE_ANTENNA_TRACKER && autopilot == MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA
}

/// After this long without a message the tracker is shown as lost.
pub const LOST_AFTER: Duration = Duration::from_secs(5);

pub(crate) struct Entry {
    pub(crate) compid: u8,
    pub(crate) link_id: u32,
    pub(crate) link_url: String,
    pub(crate) conn: Arc<Connection>,
    pub(crate) last_seen: Instant,
    custom_mode: u32,
    armed: bool,
    /// Where it points (ATTITUDE), degrees.
    yaw: Option<f32>,
    pitch: Option<f32>,
    /// Where it wants to point and how far the vehicle is (NAV_CONTROLLER_OUTPUT).
    want_bearing: Option<f32>,
    want_pitch: Option<f32>,
    distance: Option<f32>,
    /// Its own position (GLOBAL_POSITION_INT); 0,0 is "none".
    lat: f64,
    lon: f64,
    pub(crate) streams_asked: Option<Instant>,
    /// The vehicle it is fed (system id), chosen by the user; `None`: the active vehicle.
    pub(crate) target: Option<u8>,
    /// SYSID_TARGET was set to this id (so the tracker listens to it).
    pub(crate) target_set: Option<u8>,
    /// Positions forwarded to it, and when the last went.
    pub(crate) forwarded: u64,
    pub(crate) last_forward: Option<Instant>,
    /// The last MISSION_ACK (setting its position) and when it came.
    pub(crate) mission_ack: Option<(Instant, MavMissionResult)>,
    /// The last COMMAND_ACK (a servo test) and when it came.
    pub(crate) command_ack: Option<(Instant, MavCmd, MavResult)>,
    /// Parameters it reported (PARAM_VALUE): value, type and when.
    pub(crate) params: HashMap<String, (f32, MavParamType, Instant)>,
    /// Its servo outputs (SERVO_OUTPUT_RAW), PWM per channel 1..16, and when.
    servo_out: Option<([u16; 16], Instant)>,
    /// Bumped by every mode change the user asks for, so a servo test still
    /// retrying stops instead of moving the tracker again after Stop.
    pub(crate) mode_gen: u64,
    pub(crate) restart: Restart,
    /// When ATTITUDE last came.
    attitude_at: Option<Instant>,
}

/// How AntennaTracker numbers its axes in MAV_CMD_DO_SET_SERVO (servo test).
pub fn test_axis(name: &str) -> Option<u8> {
    match name {
        "yaw" => Some(1),
        "pitch" => Some(2),
        _ => None,
    }
}

/// The PWM range a servo test may send: what any hobby servo takes.
pub const TEST_PWM: std::ops::RangeInclusive<u16> = 800..=2200;

/// Whether AntennaTracker reads this parameter only when it starts. The pan
/// and tilt ranges are turned into servo travel in its `init_servos`, and only
/// for the outputs that have the pan and tilt function then: a new range moves
/// the servo by the old one, and a servo moved to another output stays at the
/// end of its travel (4.7.3).
pub fn boot_only(name: &str) -> bool {
    matches!(name, "YAW_RANGE" | "PITCH_MIN" | "PITCH_MAX")
        || name
            .strip_prefix("SERVO")
            .and_then(|r| r.strip_suffix("_FUNCTION"))
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// A clock this much lower than the last one means a restart, not messages out of order.
const RESTART_MS: u32 = 1000;

/// Whether to ask a tracker for its message rates, `asked` ago for the last
/// time and with the last ATTITUDE `attitude` ago. Asked again when none has
/// come lately: a request sent while it starts is lost.
fn streams_due(asked: Option<Duration>, attitude: Option<Duration>) -> bool {
    asked.is_none_or(|t| {
        t > Duration::from_secs(10) && attitude.is_none_or(|a| a > Duration::from_secs(3))
    })
}

/// Which settings wait for the tracker to restart.
#[derive(Debug, Default)]
pub(crate) struct Restart {
    /// Its clock since it started (ATTITUDE, ms).
    boot_ms: Option<u32>,
    /// Settings written that it only uses after a restart, with the value it
    /// started with.
    waiting: BTreeMap<String, f32>,
}

impl Restart {
    /// `name` was written: it had `before`, and now reports `now`.
    pub(crate) fn written(&mut self, name: &str, before: Option<f32>, now: f32) {
        if !boot_only(name) {
            return;
        }
        let Some(started) = self.waiting.get(name).copied().or(before) else {
            return;
        };
        if started == now {
            self.waiting.remove(name);
        } else {
            self.waiting.insert(name.to_string(), started);
        }
    }

    /// Its clock says `ms`. True when that shows a restart.
    fn clock(&mut self, ms: u32) -> bool {
        let last = self.boot_ms.replace(ms);
        last.is_some_and(|t| ms.saturating_add(RESTART_MS) < t)
    }

    /// It restarted, and uses every setting it has.
    fn done(&mut self) {
        self.waiting.clear();
    }
}

impl Entry {
    pub(crate) fn new(compid: u8, link_id: u32, link_url: String, conn: Arc<Connection>) -> Self {
        Entry {
            compid,
            link_id,
            link_url,
            conn,
            last_seen: Instant::now(),
            custom_mode: 0,
            armed: false,
            yaw: None,
            pitch: None,
            want_bearing: None,
            want_pitch: None,
            distance: None,
            lat: 0.0,
            lon: 0.0,
            streams_asked: None,
            target: None,
            target_set: None,
            forwarded: 0,
            last_forward: None,
            mission_ack: None,
            command_ack: None,
            params: HashMap::new(),
            servo_out: None,
            mode_gen: 0,
            restart: Restart::default(),
            attitude_at: None,
        }
    }

    /// It took the restart command: it will use every setting it has.
    pub(crate) fn restarting(&mut self) {
        self.restart.done();
    }

    /// Whether to ask for its message rates: they were never asked for, it
    /// restarted since, or they were asked for and nothing comes.
    pub(crate) fn wants_streams(&self) -> bool {
        streams_due(
            self.streams_asked.map(|t| t.elapsed()),
            self.attitude_at.map(|t| t.elapsed()),
        )
    }

    /// One message from the tracker's autopilot.
    pub(crate) fn apply(&mut self, msg: &MavMessage) {
        self.last_seen = Instant::now();
        match msg {
            MavMessage::HEARTBEAT(h) => {
                self.custom_mode = h.custom_mode;
                self.armed = h
                    .base_mode
                    .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
            }
            MavMessage::ATTITUDE(a) => {
                self.attitude_at = Some(Instant::now());
                if self.restart.clock(a.time_boot_ms) {
                    // Its message rates are back to its own.
                    self.restart.done();
                    self.streams_asked = None;
                }
                self.yaw = Some((a.yaw.to_degrees() + 360.0) % 360.0);
                self.pitch = Some(a.pitch.to_degrees());
            }
            MavMessage::NAV_CONTROLLER_OUTPUT(n) => {
                self.want_bearing = Some((n.nav_bearing as f32 + 360.0) % 360.0);
                self.want_pitch = Some(n.nav_pitch);
                self.distance = Some(n.wp_dist as f32);
            }
            MavMessage::GLOBAL_POSITION_INT(p) => {
                self.lat = p.lat as f64 / 1e7;
                self.lon = p.lon as f64 / 1e7;
            }
            MavMessage::PARAM_VALUE(p) => {
                self.params.insert(
                    crate::params::id_str(&p.param_id),
                    (p.param_value, p.param_type, Instant::now()),
                );
            }
            MavMessage::COMMAND_ACK(a) => {
                self.command_ack = Some((Instant::now(), a.command, a.result));
            }
            MavMessage::SERVO_OUTPUT_RAW(o) if o.port == 0 => {
                let out = [
                    o.servo1_raw,
                    o.servo2_raw,
                    o.servo3_raw,
                    o.servo4_raw,
                    o.servo5_raw,
                    o.servo6_raw,
                    o.servo7_raw,
                    o.servo8_raw,
                    o.servo9_raw,
                    o.servo10_raw,
                    o.servo11_raw,
                    o.servo12_raw,
                    o.servo13_raw,
                    o.servo14_raw,
                    o.servo15_raw,
                    o.servo16_raw,
                ];
                self.servo_out = Some((out, Instant::now()));
            }
            _ => {}
        }
    }

    pub(crate) fn view(&self, sysid: u8, active: u8) -> TrackerView {
        let age = self.last_seen.elapsed();
        let target = self.target.or((active != 0).then_some(active));
        let err = |a: Option<f32>, b: Option<f32>, wrap: bool| match (a, b) {
            (Some(a), Some(b)) => Some(if wrap {
                crate::geo::angle_diff(b as f64, a as f64).abs() as f32
            } else {
                (b - a).abs()
            }),
            _ => None,
        };
        TrackerView {
            sysid,
            compid: self.compid,
            link: self.link_url.clone(),
            age_ms: age.as_millis() as u64,
            lost: age > LOST_AFTER,
            mode: mode_name(self.custom_mode).to_string(),
            armed: self.armed,
            yaw: self.yaw,
            pitch: self.pitch,
            want_bearing: self.want_bearing,
            want_pitch: self.want_pitch,
            distance: self.distance,
            yaw_error: err(self.yaw, self.want_bearing, true),
            pitch_error: err(self.pitch, self.want_pitch, false),
            has_position: self.lat != 0.0 || self.lon != 0.0,
            lat: self.lat,
            lon: self.lon,
            target,
            target_chosen: self.target.is_some(),
            forwarded: self.forwarded,
            forward_age_ms: self.last_forward.map(|t| t.elapsed().as_millis() as u64),
            servo_out: self
                .servo_out
                .filter(|(_, t)| t.elapsed() < LOST_AFTER)
                .map(|(o, _)| o.to_vec())
                .unwrap_or_default(),
            waiting: self.restart.waiting.keys().cloned().collect(),
        }
    }
}

/// One tracker as the UI shows it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackerView {
    pub sysid: u8,
    pub compid: u8,
    pub link: String,
    pub age_ms: u64,
    pub lost: bool,
    pub mode: String,
    pub armed: bool,
    /// Where it points now, degrees (yaw 0..360 true, pitch up positive).
    pub yaw: Option<f32>,
    pub pitch: Option<f32>,
    /// Where it wants to point.
    pub want_bearing: Option<f32>,
    pub want_pitch: Option<f32>,
    /// Metres to the tracked vehicle, as the tracker sees it.
    pub distance: Option<f32>,
    pub yaw_error: Option<f32>,
    pub pitch_error: Option<f32>,
    pub has_position: bool,
    pub lat: f64,
    pub lon: f64,
    /// The vehicle it is fed.
    pub target: Option<u8>,
    /// The user picked the target (else it follows the active vehicle).
    pub target_chosen: bool,
    /// Positions the GCS passed on to it (0 when it hears the vehicle itself).
    pub forwarded: u64,
    pub forward_age_ms: Option<u64>,
    /// PWM on its outputs 1..16 (SERVO_OUTPUT_RAW); empty when it doesn't say.
    pub servo_out: Vec<u16>,
    /// Settings written that it uses only after a restart.
    pub waiting: Vec<String>,
}

#[derive(Default)]
pub(crate) struct Store {
    pub(crate) trackers: BTreeMap<u8, Entry>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mode_numbers() {
        assert_eq!(mode("auto").unwrap().custom_mode, 10);
        assert_eq!(mode("STOP").unwrap().custom_mode, 1);
        assert_eq!(mode_name(16), "INITIALISING");
        assert_eq!(mode_name(7), "UNKNOWN");
        assert!(mode("RTL").is_none());
    }

    #[test]
    fn only_ardupilot_trackers() {
        assert!(is_tracker(
            MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            MavType::MAV_TYPE_ANTENNA_TRACKER
        ));
        assert!(!is_tracker(
            MavAutopilot::MAV_AUTOPILOT_PX4,
            MavType::MAV_TYPE_ANTENNA_TRACKER
        ));
        assert!(!is_tracker(
            MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            MavType::MAV_TYPE_QUADROTOR
        ));
    }

    #[test]
    fn settings_wait_for_a_restart() {
        let names = |r: &Restart| r.waiting.keys().cloned().collect::<Vec<_>>();
        let mut r = Restart::default();
        assert!(!r.clock(60_000));
        // Used at once.
        r.written("YAW_TRIM", Some(0.0), 5.0);
        r.written("SERVO1_MIN", Some(1100.0), 1000.0);
        assert!(names(&r).is_empty());
        r.written("YAW_RANGE", Some(360.0), 180.0);
        r.written("SERVO3_FUNCTION", Some(0.0), 71.0);
        assert_eq!(names(&r), ["SERVO3_FUNCTION", "YAW_RANGE"]);
        // Back to what it started with.
        r.written("YAW_RANGE", Some(180.0), 270.0);
        r.written("YAW_RANGE", Some(270.0), 360.0);
        assert_eq!(names(&r), ["SERVO3_FUNCTION"]);
        // A message out of order is no restart.
        assert!(!r.clock(61_000));
        assert!(!r.clock(60_900));
        assert!(r.clock(2_000));
        r.done();
        assert!(names(&r).is_empty());
        assert!(!r.clock(3_000));
    }

    #[test]
    fn asks_for_streams_until_they_come() {
        let s = |n: u64| Some(Duration::from_secs(n));
        assert!(streams_due(None, None));
        assert!(!streams_due(s(2), None));
        assert!(streams_due(s(11), None));
        assert!(!streams_due(s(11), s(0)));
        // Asked while it was starting: what came is from before.
        assert!(streams_due(s(11), s(12)));
    }

    #[test]
    fn a_clock_going_back_is_a_restart() {
        let link = crate::LinkConfig::parse("udpin:127.0.0.1:0")
            .unwrap()
            .open();
        let mut e = Entry::new(1, 1, "udp".into(), Arc::new(link.unwrap()));
        let at = |ms: u32| {
            MavMessage::ATTITUDE(mavlink::dialects::ardupilotmega::ATTITUDE_DATA {
                time_boot_ms: ms,
                ..Default::default()
            })
        };
        e.apply(&at(90_000));
        e.streams_asked = Some(Instant::now());
        e.restart.written("PITCH_MAX", Some(90.0), 80.0);
        e.apply(&at(90_200));
        assert_eq!(e.view(2, 1).waiting, ["PITCH_MAX"]);
        assert!(!e.wants_streams());
        e.apply(&at(4_000));
        assert!(e.view(2, 1).waiting.is_empty());
        assert!(e.wants_streams());
    }

    #[test]
    fn servo_test_axes() {
        assert_eq!(test_axis("yaw"), Some(1));
        assert_eq!(test_axis("pitch"), Some(2));
        assert_eq!(test_axis("roll"), None);
        assert!(TEST_PWM.contains(&1500));
        assert!(!TEST_PWM.contains(&0) && !TEST_PWM.contains(&3000));
    }
}
