//! Proximity sensing around the active vehicle (the radar view), and the
//! autopilot's obstacle avoidance settings that act on it.
//!
//! Two sources, both from any component of the active vehicle:
//! * `DISTANCE_SENSOR` with a yaw orientation (`MAV_SENSOR_ROTATION_NONE` to
//!   `YAW_315`): one 45° sector each. ArduPilot reports its proximity sensor
//!   this way (ids 10 to 17, one per sector, plus `PITCH_90` for upwards);
//!   rangefinders facing up (`PITCH_90`) or down (`PITCH_270`) give the up
//!   and down distances.
//! * `OBSTACLE_DISTANCE` (up to 72 bins), from PX4 or a companion computer.
//!   It is finer than the sectors, so it wins while it is fresh.
//!
//! Sectors are body frame: 0° is the vehicle's nose, clockwise. An
//! `OBSTACLE_DISTANCE` in a north-aligned frame (`MAV_FRAME_GLOBAL`,
//! `LOCAL_NED`...) is turned into body frame with the vehicle's heading,
//! except on ArduPilot, which treats every frame as body frame itself.
//!
//! Avoidance is the autopilot's: ArduPilot `AVOID_ENABLE` (bit 1, proximity),
//! `AVOID_MARGIN` and `AVOID_BEHAVE` on copters and rovers; PX4 `CP_DIST` on
//! multicopters. The view says what is set and whether an obstacle is inside
//! the margin, where the autopilot holds the vehicle back (it does not report
//! this itself).

use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;
use serde::Serialize;

use crate::autopilot::{Firmware, VehicleClass};
use crate::gcs::Gcs;

/// A reading older than this is dropped.
pub const STALE: Duration = Duration::from_millis(2500);
/// How often the radar asks for DISTANCE_SENSOR while it is open.
pub const RATE_US: f32 = 200_000.0;
/// The radar counts as closed this long after its last poll; the rate goes
/// back to the vehicle's default.
const WATCH_HOLD: Duration = Duration::from_secs(3);
/// Re-send the rate request this often while open (a reboot forgets it).
const RATE_EVERY: Duration = Duration::from_secs(10);
/// `MAVLINK_MSG_ID_DISTANCE_SENSOR`.
const MSG_DISTANCE_SENSOR: f32 = 132.0;
/// Inside this many times the margin is "caution".
const CAUTION_FACTOR: f32 = 2.0;

/// Where the sectors come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    DistanceSensor,
    ObstacleDistance,
}

/// One direction around the vehicle.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Sector {
    /// Centre of the sector, degrees clockwise from the nose (0..360).
    pub angle: f32,
    /// Width, degrees.
    pub width: f32,
    /// Distance to the nearest obstacle, m. None: nothing within range
    /// (`clear`), or no reading for this direction.
    pub distance: Option<f32>,
    /// The sensor looks this way. False: no reading (blind spot).
    pub known: bool,
}

/// The nearest obstacle around the vehicle.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Closest {
    /// Degrees clockwise from the nose.
    pub angle: f32,
    pub distance: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Behaviour {
    /// ArduPilot `AVOID_BEHAVE` 0: slide along the obstacle.
    #[default]
    Slide,
    /// Stop in front of it (ArduPilot `AVOID_BEHAVE` 1, PX4).
    Stop,
}

/// What the avoidance is doing, as far as the ground can tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum AvoidState {
    /// This vehicle has no proximity avoidance (or no parameters yet).
    #[default]
    Unavailable,
    /// Avoidance is off.
    Off,
    /// On, but no proximity data.
    NoData,
    /// On, nothing inside twice the margin.
    Clear,
    /// Something inside twice the margin.
    Caution,
    /// Something inside the margin: the autopilot holds the vehicle back.
    Holding,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct Avoidance {
    /// The vehicle type has proximity avoidance.
    pub supported: bool,
    pub enabled: bool,
    /// Stay this far from obstacles, m.
    pub margin: Option<f32>,
    pub behaviour: Behaviour,
    /// ArduPilot: a proximity sensor is configured (`PRX1_TYPE`).
    pub sensor_configured: Option<bool>,
    pub state: AvoidState,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct ProximityView {
    pub sysid: u8,
    pub source: Option<Source>,
    /// Body frame, clockwise from the nose. Empty without data.
    pub sectors: Vec<Sector>,
    pub up: Option<f32>,
    pub down: Option<f32>,
    /// What the sensor can measure, m.
    pub min_distance: f32,
    pub max_distance: f32,
    pub closest: Option<Closest>,
    /// Age of the newest reading, ms.
    pub age_ms: Option<u64>,
    /// The vehicle's heading, degrees, to draw the sectors on the map.
    pub heading: f32,
    pub avoidance: Avoidance,
    /// What the autopilot says about its proximity sensor (ArduCopter's
    /// SYS_STATUS): true healthy, false failed or silent, None not reported.
    pub sensor_healthy: Option<bool>,
}

#[derive(Debug, Clone, Copy)]
struct Reading {
    at: Instant,
    /// None: nothing within range.
    distance: Option<f32>,
    min: f32,
    max: f32,
}

#[derive(Debug, Clone)]
struct Obstacles {
    at: Instant,
    /// Body frame (true) or north-aligned (false).
    body: bool,
    increment: f32,
    offset: f32,
    min: f32,
    max: f32,
    /// One per bin: Some(Some(d)) obstacle, Some(None) clear, None unknown.
    bins: Vec<Option<Option<f32>>>,
}

#[derive(Default)]
pub(crate) struct Store {
    sysid: u8,
    sectors: [Option<Reading>; 8],
    up: Option<Reading>,
    down: Option<Reading>,
    obstacles: Option<Obstacles>,
    watched_at: Option<Instant>,
    rate_at: Option<Instant>,
    watcher: bool,
}

/// Meters from centimetres, None when the reading says "nothing in range".
fn reading(cur: u16, min: u16, max: u16) -> Option<f32> {
    if cur == 0 || cur == u16::MAX || cur >= max || cur < min {
        None
    } else {
        Some(cur as f32 / 100.0)
    }
}

fn wrap360(a: f32) -> f32 {
    let a = a % 360.0;
    if a < 0.0 {
        a + 360.0
    } else {
        a
    }
}

impl Store {
    fn for_vehicle(&mut self, sysid: u8) {
        if self.sysid != sysid {
            let watcher = self.watcher;
            *self = Store {
                sysid,
                watcher,
                ..Default::default()
            };
        }
    }

    pub(crate) fn apply(&mut self, msg: &MavMessage, firmware: Firmware, now: Instant) {
        match msg {
            MavMessage::DISTANCE_SENSOR(d) => {
                let r = Reading {
                    at: now,
                    distance: reading(d.current_distance, d.min_distance, d.max_distance),
                    min: d.min_distance as f32 / 100.0,
                    max: d.max_distance as f32 / 100.0,
                };
                let o = d.orientation as u32;
                if o <= 7 {
                    self.sectors[o as usize] = Some(r);
                } else if o == MavSensorOrientation::MAV_SENSOR_ROTATION_PITCH_90 as u32 {
                    self.up = Some(r);
                } else if o == MavSensorOrientation::MAV_SENSOR_ROTATION_PITCH_270 as u32 {
                    self.down = Some(r);
                }
            }
            MavMessage::OBSTACLE_DISTANCE(o) => {
                let increment = if o.increment_f != 0.0 {
                    o.increment_f.abs()
                } else {
                    o.increment as f32
                };
                if increment <= 0.0 {
                    return;
                }
                let n = ((360.0 / increment).round() as usize).clamp(1, o.distances.len());
                let bins = o.distances[..n]
                    .iter()
                    .map(|&d| {
                        if d == u16::MAX {
                            None
                        } else {
                            Some(reading(d, o.min_distance, o.max_distance.saturating_add(1)))
                        }
                    })
                    .collect();
                let body = firmware == Firmware::ArduPilot
                    || matches!(
                        o.frame,
                        MavFrame::MAV_FRAME_BODY_FRD | MavFrame::MAV_FRAME_BODY_NED
                    );
                self.obstacles = Some(Obstacles {
                    at: now,
                    body,
                    increment,
                    offset: o.angle_offset,
                    min: o.min_distance as f32 / 100.0,
                    max: o.max_distance as f32 / 100.0,
                    bins,
                });
            }
            _ => {}
        }
    }

    pub(crate) fn view(
        &self,
        heading: f32,
        avoid: AvoidParams,
        healthy: Option<bool>,
        now: Instant,
    ) -> ProximityView {
        let fresh = |t: Instant| now.saturating_duration_since(t) < STALE;
        let mut v = ProximityView {
            sysid: self.sysid,
            heading,
            ..Default::default()
        };
        let mut newest: Option<Instant> = None;
        let mut seen = |t: Instant| newest = Some(newest.map_or(t, |n| n.max(t)));

        if let Some(o) = self.obstacles.as_ref().filter(|o| fresh(o.at)) {
            seen(o.at);
            v.source = Some(Source::ObstacleDistance);
            v.min_distance = o.min;
            v.max_distance = o.max;
            let turn = if o.body { 0.0 } else { -heading };
            v.sectors = o
                .bins
                .iter()
                .enumerate()
                .map(|(i, b)| Sector {
                    angle: wrap360(o.offset + i as f32 * o.increment + turn),
                    width: o.increment,
                    distance: b.flatten(),
                    known: b.is_some(),
                })
                .collect();
        } else if self.sectors.iter().flatten().any(|r| fresh(r.at)) {
            v.source = Some(Source::DistanceSensor);
            v.sectors = (0..8)
                .map(|i| {
                    let r = self.sectors[i].filter(|r| fresh(r.at));
                    if let Some(r) = r {
                        seen(r.at);
                        v.min_distance = if v.min_distance == 0.0 {
                            r.min
                        } else {
                            v.min_distance.min(r.min)
                        };
                        v.max_distance = v.max_distance.max(r.max);
                    }
                    Sector {
                        angle: i as f32 * 45.0,
                        width: 45.0,
                        distance: r.and_then(|r| r.distance),
                        known: r.is_some(),
                    }
                })
                .collect();
        } else if healthy == Some(true) && avoid.firmware == Firmware::ArduPilot {
            // ArduPilot sends no sectors while none sees anything, but says
            // the sensor is healthy: all clear, as far as it reaches.
            v.source = Some(Source::DistanceSensor);
            if let Some(r) = self.sectors.iter().flatten().max_by_key(|r| r.at) {
                v.min_distance = r.min;
                v.max_distance = r.max;
            }
            v.sectors = (0..8)
                .map(|i| Sector {
                    angle: i as f32 * 45.0,
                    width: 45.0,
                    distance: None,
                    known: true,
                })
                .collect();
        }
        for (slot, r) in [(&mut v.up, self.up), (&mut v.down, self.down)] {
            if let Some(r) = r.filter(|r| fresh(r.at)) {
                seen(r.at);
                *slot = r.distance;
            }
        }
        v.closest = v
            .sectors
            .iter()
            .filter_map(|s| s.distance.map(|d| (s.angle, d)))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(angle, distance)| Closest { angle, distance });
        v.age_ms = newest.map(|t| now.saturating_duration_since(t).as_millis() as u64);
        v.avoidance = avoidance(&avoid, v.source.is_some(), v.closest.as_ref());
        v.sensor_healthy = healthy;
        v
    }
}

/// The avoidance parameters, read from the vehicle.
#[derive(Debug, Clone, Copy, Default)]
pub struct AvoidParams {
    pub firmware: Firmware,
    pub class: Option<VehicleClass>,
    /// ArduPilot `AVOID_ENABLE`, or PX4 `CP_DIST`.
    pub enable: Option<f64>,
    pub margin: Option<f64>,
    pub behave: Option<f64>,
    /// ArduPilot `PRX1_TYPE` (or `PRX_TYPE` before 4.3).
    pub prx_type: Option<f64>,
}

/// Avoidance settings and state from the parameters and the closest obstacle.
pub fn avoidance(p: &AvoidParams, has_data: bool, closest: Option<&Closest>) -> Avoidance {
    let class = p.class.unwrap_or(VehicleClass::Other);
    let mut a = Avoidance::default();
    match p.firmware {
        Firmware::ArduPilot
            if matches!(
                class,
                VehicleClass::Copter | VehicleClass::Rover | VehicleClass::Boat
            ) && p.enable.is_some() =>
        {
            a.supported = true;
            a.enabled = p.enable.is_some_and(|e| (e as i64) & 2 != 0);
            a.margin = p.margin.map(|m| m as f32);
            a.behaviour = if p.behave == Some(1.0) {
                Behaviour::Stop
            } else {
                Behaviour::Slide
            };
            a.sensor_configured = p.prx_type.map(|t| t != 0.0);
        }
        Firmware::Px4 if class == VehicleClass::Copter && p.enable.is_some() => {
            // CP_DIST: the distance to keep; negative turns it off.
            let d = p.enable.unwrap_or(-1.0);
            a.supported = true;
            a.enabled = d >= 0.0;
            a.margin = a.enabled.then_some(d as f32);
            a.behaviour = Behaviour::Stop;
        }
        _ => return a,
    }
    a.state = if !a.enabled {
        AvoidState::Off
    } else if !has_data {
        AvoidState::NoData
    } else {
        match (closest, a.margin) {
            (Some(c), Some(m)) if c.distance <= m => AvoidState::Holding,
            (Some(c), Some(m)) if c.distance <= m * CAUTION_FACTOR => AvoidState::Caution,
            _ => AvoidState::Clear,
        }
    };
    a
}

impl Gcs {
    pub(crate) fn proximity_on_message(&self, hdr: &MavHeader, msg: &MavMessage) {
        if !matches!(
            msg,
            MavMessage::DISTANCE_SENSOR(_) | MavMessage::OBSTACLE_DISTANCE(_)
        ) {
            return;
        }
        let fw = self.firmware();
        let mut s = self.inner.proximity.lock().unwrap();
        s.for_vehicle(hdr.system_id as u8);
        s.apply(msg, fw, Instant::now());
    }

    fn avoid_params(&self) -> AvoidParams {
        let firmware = self.firmware();
        let p = |n: &str| self.param(n);
        let class = self.inner.state.lock().unwrap().telemetry.class;
        match firmware {
            Firmware::ArduPilot => AvoidParams {
                firmware,
                class,
                enable: p("AVOID_ENABLE"),
                margin: p("AVOID_MARGIN"),
                behave: p("AVOID_BEHAVE"),
                prx_type: p("PRX1_TYPE").or_else(|| p("PRX_TYPE")),
            },
            Firmware::Px4 => AvoidParams {
                firmware,
                class,
                enable: p("CP_DIST"),
                ..Default::default()
            },
            Firmware::Generic | Firmware::Inav | Firmware::Betaflight => AvoidParams::default(),
        }
    }

    /// What the proximity sensors see around the active vehicle, and the
    /// avoidance state. While polled, asks for DISTANCE_SENSOR at 5 Hz.
    pub fn proximity(&self) -> ProximityView {
        let (sys, comp) = self.target();
        if sys == 0 {
            return ProximityView::default();
        }
        let avoid = self.avoid_params();
        let t = self.telemetry();
        let heading = t.heading;
        let bit = MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_PROXIMITY.bits();
        let healthy = (t.sensors_present & bit != 0).then_some(t.sensors_health & bit != 0);
        let now = Instant::now();
        let (ask, watch) = {
            let mut s = self.inner.proximity.lock().unwrap();
            s.for_vehicle(sys);
            s.watched_at = Some(now);
            // Only on vehicles with something to show: a sensor set up, or data.
            let has = avoid.prx_type.is_some_and(|t| t != 0.0)
                || avoid.firmware == Firmware::Px4
                || s.sectors.iter().any(|r| r.is_some());
            let due = s.rate_at.is_none_or(|t| now.duration_since(t) > RATE_EVERY);
            let ask = has && due && !self.is_replaying();
            if ask {
                s.rate_at = Some(now);
            }
            let watch = ask && !s.watcher;
            if watch {
                s.watcher = true;
            }
            (ask, watch)
        };
        if ask {
            self.distance_sensor_rate(sys, comp, RATE_US);
        }
        if watch {
            let me = self.clone();
            std::thread::spawn(move || me.proximity_watcher());
        }
        let s = self.inner.proximity.lock().unwrap();
        s.view(heading, avoid, healthy, now)
    }

    fn distance_sensor_rate(&self, sys: u8, comp: u8, us: f32) {
        let _ = self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            param1: MSG_DISTANCE_SENSOR,
            param2: us,
            command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
            target_system: sys,
            target_component: comp,
            ..Default::default()
        }));
    }

    /// Once the radar closes, hand DISTANCE_SENSOR back to its default rate.
    fn proximity_watcher(&self) {
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let mut s = self.inner.proximity.lock().unwrap();
            let open = s.watched_at.is_some_and(|t| t.elapsed() < WATCH_HOLD);
            if open {
                continue;
            }
            s.watcher = false;
            let asked = s.rate_at.take().is_some();
            let sys = s.sysid;
            drop(s);
            let (target, comp) = self.target();
            if asked && target == sys && sys != 0 && !self.is_replaying() {
                // 0: the default rate (the stream rate the vehicle was set to).
                self.distance_sensor_rate(sys, comp, 0.0);
            }
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ds(orientation: MavSensorOrientation, cm: u16) -> MavMessage {
        MavMessage::DISTANCE_SENSOR(DISTANCE_SENSOR_DATA {
            min_distance: 20,
            max_distance: 1000,
            current_distance: cm,
            orientation,
            id: 10,
            ..Default::default()
        })
    }

    fn copter(enable: f64, margin: f64) -> AvoidParams {
        AvoidParams {
            firmware: Firmware::ArduPilot,
            class: Some(VehicleClass::Copter),
            enable: Some(enable),
            margin: Some(margin),
            behave: Some(1.0),
            prx_type: Some(2.0),
        }
    }

    #[test]
    fn distance_sensor_sectors_up_and_down() {
        let mut s = Store::default();
        let t = Instant::now();
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_NONE, 350),
            Firmware::ArduPilot,
            t,
        );
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_YAW_90, 1000),
            Firmware::ArduPilot,
            t,
        );
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_YAW_225, 720),
            Firmware::ArduPilot,
            t,
        );
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_PITCH_90, 500),
            Firmware::ArduPilot,
            t,
        );
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_PITCH_270, 120),
            Firmware::ArduPilot,
            t,
        );
        let v = s.view(90.0, copter(3.0, 2.0), None, t);
        assert_eq!(v.source, Some(Source::DistanceSensor));
        assert_eq!(v.sectors.len(), 8);
        assert_eq!(v.sectors[0].distance, Some(3.5));
        // At the sensor's maximum: clear, but known.
        assert_eq!(v.sectors[2].distance, None);
        assert!(v.sectors[2].known);
        assert_eq!(v.sectors[5].angle, 225.0);
        assert_eq!(v.sectors[5].distance, Some(7.2));
        // Never reported: unknown.
        assert!(!v.sectors[1].known);
        assert_eq!(v.up, Some(5.0));
        assert_eq!(v.down, Some(1.2));
        assert_eq!(v.max_distance, 10.0);
        assert_eq!(
            v.closest,
            Some(Closest {
                angle: 0.0,
                distance: 3.5
            })
        );
        assert_eq!(v.avoidance.state, AvoidState::Caution);
        assert_eq!(v.avoidance.behaviour, Behaviour::Stop);
    }

    #[test]
    fn old_readings_are_dropped() {
        let mut s = Store::default();
        let t = Instant::now();
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_NONE, 150),
            Firmware::ArduPilot,
            t,
        );
        let v = s.view(0.0, copter(2.0, 2.0), None, t + Duration::from_millis(100));
        assert_eq!(v.avoidance.state, AvoidState::Holding);
        let later = t + STALE + Duration::from_millis(1);
        let v = s.view(0.0, copter(2.0, 2.0), None, later);
        assert!(v.sectors.is_empty());
        assert_eq!(v.closest, None);
        assert_eq!(v.avoidance.state, AvoidState::NoData);
        // ArduPilot goes quiet when nothing is in range; healthy means clear.
        let v = s.view(0.0, copter(2.0, 2.0), Some(true), later);
        assert_eq!(v.sectors.len(), 8);
        assert!(v.sectors.iter().all(|s| s.known && s.distance.is_none()));
        assert_eq!(v.max_distance, 10.0);
        assert_eq!(v.avoidance.state, AvoidState::Clear);
        let v = s.view(0.0, copter(2.0, 2.0), Some(false), later);
        assert_eq!(v.avoidance.state, AvoidState::NoData);
    }

    fn obstacles(frame: MavFrame) -> MavMessage {
        let mut distances = [u16::MAX; 72];
        for d in distances.iter_mut().take(8) {
            *d = 1501; // beyond max: clear
        }
        distances[2] = 400;
        MavMessage::OBSTACLE_DISTANCE(OBSTACLE_DISTANCE_DATA {
            distances,
            min_distance: 30,
            max_distance: 1500,
            increment_f: 45.0,
            angle_offset: 0.0,
            frame,
            ..Default::default()
        })
    }

    #[test]
    fn obstacle_distance_body_and_north_frames() {
        let mut s = Store::default();
        let t = Instant::now();
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_NONE, 150),
            Firmware::Px4,
            t,
        );
        s.apply(&obstacles(MavFrame::MAV_FRAME_BODY_FRD), Firmware::Px4, t);
        let v = s.view(30.0, AvoidParams::default(), None, t);
        assert_eq!(v.source, Some(Source::ObstacleDistance));
        assert_eq!(v.sectors.len(), 8);
        assert_eq!(v.sectors[2].angle, 90.0);
        assert_eq!(v.sectors[2].distance, Some(4.0));
        assert!(v.sectors[3].known && v.sectors[3].distance.is_none());
        assert_eq!(v.closest.as_ref().unwrap().angle, 90.0);

        // North aligned: east is 60° right of a nose pointing 30°.
        s.apply(&obstacles(MavFrame::MAV_FRAME_LOCAL_NED), Firmware::Px4, t);
        let v = s.view(30.0, AvoidParams::default(), None, t);
        assert_eq!(v.closest.as_ref().unwrap().angle, 60.0);
        // ArduPilot treats every frame as body frame, and so do we.
        s.apply(
            &obstacles(MavFrame::MAV_FRAME_LOCAL_NED),
            Firmware::ArduPilot,
            t,
        );
        let v = s.view(30.0, AvoidParams::default(), None, t);
        assert_eq!(v.closest.as_ref().unwrap().angle, 90.0);
        // 72 bins of 5°, with 65535 for blind spots.
        let mut d = [u16::MAX; 72];
        d[10] = 250;
        s.apply(
            &MavMessage::OBSTACLE_DISTANCE(OBSTACLE_DISTANCE_DATA {
                distances: d,
                min_distance: 20,
                max_distance: 2000,
                increment: 5,
                frame: MavFrame::MAV_FRAME_BODY_FRD,
                ..Default::default()
            }),
            Firmware::Px4,
            t,
        );
        let v = s.view(0.0, AvoidParams::default(), None, t);
        assert_eq!(v.sectors.len(), 72);
        assert_eq!(v.sectors.iter().filter(|s| s.known).count(), 1);
        assert_eq!(
            v.closest,
            Some(Closest {
                angle: 50.0,
                distance: 2.5
            })
        );
    }

    #[test]
    fn avoidance_states() {
        let near = Closest {
            angle: 0.0,
            distance: 1.5,
        };
        let far = Closest {
            angle: 0.0,
            distance: 9.0,
        };
        // AVOID_ENABLE 1: fence only.
        assert_eq!(
            avoidance(&copter(1.0, 2.0), true, Some(&near)).state,
            AvoidState::Off
        );
        assert_eq!(
            avoidance(&copter(3.0, 2.0), true, Some(&near)).state,
            AvoidState::Holding
        );
        assert_eq!(
            avoidance(&copter(3.0, 2.0), true, Some(&far)).state,
            AvoidState::Clear
        );
        assert_eq!(
            avoidance(&copter(3.0, 2.0), false, None).state,
            AvoidState::NoData
        );
        // Planes have no proximity avoidance.
        let plane = AvoidParams {
            class: Some(VehicleClass::Plane),
            ..copter(3.0, 2.0)
        };
        assert!(!avoidance(&plane, true, Some(&near)).supported);
        // PX4: CP_DIST, negative is off.
        let px4 = |d: f64| AvoidParams {
            firmware: Firmware::Px4,
            class: Some(VehicleClass::Copter),
            enable: Some(d),
            ..Default::default()
        };
        assert_eq!(
            avoidance(&px4(-1.0), true, Some(&near)).state,
            AvoidState::Off
        );
        let a = avoidance(&px4(2.0), true, Some(&near));
        assert_eq!(
            (a.state, a.margin, a.behaviour),
            (AvoidState::Holding, Some(2.0), Behaviour::Stop)
        );
    }

    #[test]
    fn a_new_vehicle_starts_empty() {
        let mut s = Store::default();
        s.for_vehicle(1);
        s.apply(
            &ds(MavSensorOrientation::MAV_SENSOR_ROTATION_NONE, 150),
            Firmware::ArduPilot,
            Instant::now(),
        );
        s.for_vehicle(2);
        assert!(s.sectors.iter().all(|r| r.is_none()));
    }
}
