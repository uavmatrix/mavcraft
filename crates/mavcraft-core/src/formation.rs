//! Formation flight: one leader, the other vehicles (wingmen) keep a slot
//! around it. The shape turns with the leader's heading, and each wingman
//! flies its own altitude layer above the leader, so wingmen are separated
//! vertically even if a slot is wrong.
//!
//! This file is the geometry and the state the UI shows, so it can be tested
//! without a vehicle. The loop that sends the slots lives in `gcs/formation.rs`.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::follow::Target;
use crate::geo;

/// The shape the wingmen make around the leader. Slots are measured from the
/// leader, "forward" being where its nose points.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Shape {
    /// A V opening backwards, the leader at its point.
    #[default]
    Vee,
    /// Side by side with the leader, alternating right and left.
    LineAbreast,
    /// In a row behind the leader.
    Column,
    /// A diagonal line back and to the right.
    EchelonRight,
    /// A diagonal line back and to the left.
    EchelonLeft,
    /// Right, left and behind the leader; more vehicles make bigger diamonds.
    Diamond,
    /// A square grid, the leader at the front left corner.
    Box,
    /// A ring around the leader, `gap` metres out.
    Circle,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub shape: Shape,
    /// Metres between neighbouring slots.
    pub gap: f32,
    /// Metres each wingman flies above the one before it: wingman 1 at
    /// leader + step, wingman 2 at leader + 2 × step...
    pub alt_step: f32,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            shape: Shape::Vee,
            gap: 15.0,
            alt_step: 5.0,
        }
    }
}

/// Limits that keep a bad setting from packing vehicles together or sending
/// them far away.
pub const MIN_GAP: f32 = 5.0;
pub const MAX_GAP: f32 = 200.0;
pub const MAX_ALT_STEP: f32 = 20.0;
/// A wingman never goes lower than this above its own home.
pub const MIN_HEIGHT: f32 = 5.0;
/// Nor higher than this above the leader.
pub const MAX_ABOVE_LEADER: f32 = 100.0;
/// Up to this many wingmen follow one leader.
pub const MAX_WINGMEN: usize = 20;
/// Refuse a wingman that is further than this from its slot at the start.
pub const MAX_START_GAP: f64 = 1000.0;
/// Hold a wingman whose slot jumps further than this from it (a bad position).
pub const MAX_SLOT_GAP: f64 = 1500.0;

impl Settings {
    pub fn clamped(mut self) -> Self {
        self.gap = if self.gap.is_finite() {
            self.gap.clamp(MIN_GAP, MAX_GAP)
        } else {
            15.0
        };
        self.alt_step = if self.alt_step.is_finite() {
            self.alt_step.clamp(0.0, MAX_ALT_STEP)
        } else {
            5.0
        };
        self
    }
}

/// Where slot `i` (0 = the first wingman) sits, as metres (forward, right)
/// from the leader, for `n` wingmen in all.
pub fn slot(shape: Shape, i: usize, n: usize, gap: f32) -> (f64, f64) {
    let g = gap as f64;
    let k = (i / 2 + 1) as f64;
    let side = if i % 2 == 0 { 1.0 } else { -1.0 };
    let r = (i + 1) as f64;
    match shape {
        Shape::Vee => (-k * g, side * k * g),
        Shape::LineAbreast => (0.0, side * k * g),
        Shape::Column => (-r * g, 0.0),
        Shape::EchelonRight => (-r * g, r * g),
        Shape::EchelonLeft => (-r * g, -r * g),
        Shape::Diamond => {
            // Rings of three: right, left, tail; each ring one gap bigger.
            let ring = (i / 3 + 1) as f64;
            match i % 3 {
                0 => (-ring * g, ring * g),
                1 => (-ring * g, -ring * g),
                _ => (-2.0 * ring * g, 0.0),
            }
        }
        Shape::Box => {
            // The smallest square that holds everyone, filled row by row.
            let cols = ((n + 1) as f64).sqrt().ceil().max(2.0) as usize;
            let j = i + 1;
            (-((j / cols) as f64) * g, (j % cols) as f64 * g)
        }
        Shape::Circle => {
            // Out far enough that neighbours on the ring are a gap apart.
            let n = n.max(1);
            let r = if n > 2 {
                g.max(g / (2.0 * (std::f64::consts::PI / n as f64).sin()))
            } else {
                g
            };
            let a = (360.0 * i as f64 / n as f64 + 180.0).to_radians();
            (a.cos() * r, a.sin() * r)
        }
    }
}

/// What the loop needs of a vehicle.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pose {
    pub lat: f64,
    pub lon: f64,
    /// Metres above mean sea level.
    pub alt_msl: f32,
    /// Metres above the vehicle's own home.
    pub alt_rel: f32,
    /// Degrees true, where the nose points.
    pub heading: f32,
}

/// The point wingman `i` of `n` should fly to. The altitude is above the
/// wingman's own home (homes differ), worked out from mean sea level so each
/// layer is `alt_step` above the leader whatever the ground does.
pub fn target(leader: &Pose, wingman: &Pose, i: usize, n: usize, s: &Settings) -> Target {
    let s = s.clamped();
    let (fwd, right) = slot(s.shape, i, n, s.gap);
    let h = leader.heading as f64;
    let (lat, lon) = {
        let (a, b) = geo::offset(leader.lat, leader.lon, h, fwd);
        geo::offset(a, b, h + 90.0, right)
    };
    let above = (s.alt_step * (i + 1) as f32).min(MAX_ABOVE_LEADER);
    let wingman_home = wingman.alt_msl - wingman.alt_rel;
    let height = (leader.alt_msl + above - wingman_home).max(MIN_HEIGHT);
    Target {
        lat,
        lon,
        height,
        yaw: Some(leader.heading),
    }
}

// --------------------------------------------------------------- joining

/// A joining wingman is on its height layer within this many metres.
pub const LAYER_REACHED: f32 = 1.0;
/// A joining wingman that got no closer to its layer for this long is as
/// near as it gets (a height limit, a leader that climbs away from it): the
/// others don't wait for it any longer.
pub const LAYER_STALL: Duration = Duration::from_secs(10);

/// A joining wingman's way to its height layer.
///
/// Wingmen usually start at one height (a group takeoff) and next to each
/// other, and the straight lines to their slots cross: flown at once, two of
/// them meet at the same height. So a wingman that can stop in the air first
/// climbs or descends to its own layer above where it is, and only when all
/// of them are there do they fly to their slots, each on its own layer.
#[derive(Debug, Clone, Copy)]
pub struct Layering {
    /// The closest it got to its layer (m) and when it last got closer.
    best: f32,
    at: Instant,
    /// It has been on its layer. That stays: one that overshoots or bobs a
    /// little after arriving doesn't hold the others up again.
    reached: bool,
}

impl Layering {
    pub fn new(now: Instant) -> Self {
        Layering {
            best: f32::INFINITY,
            at: now,
            reached: false,
        }
    }

    /// Whether the wingman, `off` metres above or below its layer at `now`,
    /// has finished: it is or was there, or it stopped getting closer.
    pub fn done(&mut self, off: f32, now: Instant) -> bool {
        let off = off.abs();
        if off.is_nan() || off <= LAYER_REACHED {
            self.reached = true;
        }
        if self.reached {
            return true;
        }
        if off < self.best - 0.5 {
            self.best = off;
            self.at = now;
        }
        now.duration_since(self.at) >= LAYER_STALL
    }
}

/// The point a wingman is sent while the joining wingmen go to their
/// layers: straight up or down from `held`, where it was when that began,
/// to its slot's height.
pub fn layer_point(held: (f64, f64), slot: &Target) -> Target {
    Target {
        lat: held.0,
        lon: held.1,
        ..*slot
    }
}

// ------------------------------------------------------------ fixed-wing

/// A plane can't stop on its slot: in Guided it circles any point it
/// reaches. So a plane wingman is sent a point this far ahead of its slot,
/// along the leader's heading, which moves on before the plane gets there,
/// and its airspeed is set to close the gap along the leader's track.
pub const PLANE_LEAD: f64 = 300.0;
/// Below this leader ground speed (m/s) a plane wingman can't keep a slot
/// (the leader hovers or circles slowly): it circles its slot instead, at
/// its own cruise speed.
pub const PLANE_MIN_LEADER_SPEED: f32 = 6.0;
/// Airspeed per metre behind the slot, (m/s)/m.
pub const PLANE_SPEED_GAIN: f32 = 0.08;
/// A plane wingman flies at most this much slower or faster than the leader.
pub const PLANE_SPEED_SPAN: f32 = 8.0;

/// Metres the wingman is behind its slot, measured along the leader's
/// heading (negative: ahead of it).
pub fn behind_slot(leader_heading: f32, wingman: (f64, f64), slot: (f64, f64)) -> f64 {
    let d = geo::distance(wingman.0, wingman.1, slot.0, slot.1);
    if d < 0.01 {
        return 0.0;
    }
    let b = geo::bearing(wingman.0, wingman.1, slot.0, slot.1);
    d * (b - leader_heading as f64).to_radians().cos()
}

/// The point a plane wingman is sent: `PLANE_LEAD` ahead of its slot along
/// the leader's heading, at the slot's height.
pub fn plane_lead(leader_heading: f32, slot: &Target) -> Target {
    let (lat, lon) = geo::offset(slot.lat, slot.lon, leader_heading as f64, PLANE_LEAD);
    Target {
        lat,
        lon,
        height: slot.height,
        yaw: None,
    }
}

/// The airspeed (m/s) for a plane wingman `behind` metres behind its slot
/// while the leader flies at `leader` m/s: faster when behind, slower when
/// ahead, within `PLANE_SPEED_SPAN` of the leader. The wingman's own limits
/// (`min`..`max`, its airspeed min/max when known) come last and win, the
/// minimum above all, so it never stalls or overspeeds to keep up.
pub fn plane_speed(leader: f32, behind: f64, min: Option<f32>, max: Option<f32>) -> f32 {
    let want = leader + PLANE_SPEED_GAIN * behind as f32;
    let mut v = want.clamp(
        (leader - PLANE_SPEED_SPAN).max(1.0),
        leader + PLANE_SPEED_SPAN,
    );
    if let Some(m) = max.filter(|m| m.is_finite() && *m > 0.0) {
        v = v.min(m);
    }
    if let Some(m) = min.filter(|m| m.is_finite() && *m > 0.0) {
        v = v.max(m);
    }
    v
}

/// Why a wingman left the formation.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum Leave {
    /// Not armed and flying when the formation started.
    NotFlying,
    /// This kind of vehicle can't be sent position targets.
    CantFollow,
    /// No position from the vehicle.
    NoPosition,
    /// Too far from its slot to start (metres).
    TooFar {
        metres: u32,
    },
    /// The pilot, a failsafe or another command changed its mode.
    ModeChanged {
        mode: String,
    },
    /// You sent it a command of its own that takes over where it goes
    /// (Fly to, Return, Land, a mode...): `command` is the fleet command's
    /// kind ("flyTo"), as the app names it.
    OtherCommand {
        command: String,
    },
    Disarmed,
    VehicleLost,
    VehicleChanged,
    /// The slot jumped far from the vehicle; it was told to hold.
    SlotJumped {
        hold: Option<String>,
    },
    /// Taken out by the user.
    Removed,
    /// Leads a formation of its own, so it can't fly in this one.
    LeadsFormation,
    /// Moved to the formation led by `leader`.
    JoinedOther {
        leader: u8,
    },
    Error {
        detail: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum WingState {
    /// Being switched to the mode it follows in.
    Joining,
    /// Flying its slot.
    InSlot,
    /// Out of the formation; it keeps doing what it was last told.
    Dropped(Leave),
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Wing {
    pub sysid: u8,
    /// 0 for the first wingman: its altitude layer is slot + 1.
    pub slot: usize,
    #[serde(flatten)]
    pub state: WingState,
    /// The point it was last sent.
    pub target: Option<Target>,
    /// Metres from its slot, on the map.
    pub off_by: Option<f32>,
}

/// Why the formation stopped.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum StopReason {
    User,
    /// Nothing heard from the leader; the wingmen were told to hold.
    LeaderLost,
    /// The leader disarmed (landed); the wingmen were told to hold.
    LeaderDisarmed,
    /// The leader's id now belongs to another kind of vehicle.
    LeaderChanged,
    /// Every wingman left.
    NoWingmen,
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum State {
    #[default]
    Off,
    /// Running. `waiting`: the leader is on the ground, so the wingmen hold
    /// where they are until it flies.
    Running {
        waiting: bool,
    },
    Stopped(StopReason),
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub state: State,
    pub leader: Option<u8>,
    pub settings: Option<Settings>,
    pub wingmen: Vec<Wing>,
    /// Position targets sent so far.
    pub sent: u64,
}

impl Status {
    pub fn running(&self) -> bool {
        matches!(self.state, State::Running { .. })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plane_speeds_up_when_behind_and_slows_when_ahead() {
        // Leader flying north; wingman 50 m south of its slot = 50 m behind.
        let slot = (60.0, 10.0);
        let (blat, blon) = geo::offset(slot.0, slot.1, 180.0, 50.0);
        let b = behind_slot(0.0, (blat, blon), slot);
        assert!((b - 50.0).abs() < 0.5, "{b}");
        let (alat, alon) = geo::offset(slot.0, slot.1, 0.0, 40.0);
        assert!((behind_slot(0.0, (alat, alon), slot) + 40.0).abs() < 0.5);
        // Beside the slot: not behind at all.
        let (slat, slon) = geo::offset(slot.0, slot.1, 90.0, 30.0);
        assert!(behind_slot(0.0, (slat, slon), slot).abs() < 0.5);

        assert!(plane_speed(20.0, 50.0, None, None) > 20.0);
        assert!(plane_speed(20.0, -50.0, None, None) < 20.0);
        assert_eq!(plane_speed(20.0, 0.0, None, None), 20.0);
        // Never further than the span from the leader, nor outside min/max.
        assert_eq!(
            plane_speed(20.0, 10_000.0, None, None),
            20.0 + PLANE_SPEED_SPAN
        );
        assert_eq!(plane_speed(20.0, -10_000.0, Some(15.0), None), 15.0);
        assert_eq!(plane_speed(20.0, 10_000.0, None, Some(25.0)), 25.0);
        // A leader faster than the wingman can fly: its own maximum wins.
        assert_eq!(plane_speed(40.0, 0.0, Some(15.0), Some(25.0)), 25.0);
        assert_eq!(plane_speed(8.0, 0.0, Some(15.0), Some(25.0)), 15.0);
        // A broken min > max still gives the safe (higher) speed.
        assert_eq!(plane_speed(20.0, 0.0, Some(30.0), Some(22.0)), 30.0);
    }

    #[test]
    fn plane_lead_is_ahead_of_the_slot_on_the_leaders_heading() {
        let slot = Target {
            lat: 60.0,
            lon: 10.0,
            height: 80.0,
            yaw: Some(90.0),
        };
        let p = plane_lead(90.0, &slot);
        assert!((geo::distance(slot.lat, slot.lon, p.lat, p.lon) - PLANE_LEAD).abs() < 1.0);
        let b = geo::bearing(slot.lat, slot.lon, p.lat, p.lon);
        assert!((b - 90.0).abs() < 0.5, "{b}");
        assert_eq!(p.height, 80.0);
        assert_eq!(p.yaw, None);
    }

    fn pose(lat: f64, lon: f64, alt_msl: f32, alt_rel: f32, heading: f32) -> Pose {
        Pose {
            lat,
            lon,
            alt_msl,
            alt_rel,
            heading,
        }
    }

    #[test]
    fn slots_never_share_a_spot_or_sit_on_the_leader() {
        for shape in [
            Shape::Vee,
            Shape::LineAbreast,
            Shape::Column,
            Shape::EchelonRight,
            Shape::EchelonLeft,
            Shape::Diamond,
            Shape::Box,
            Shape::Circle,
        ] {
            for n in 1..=MAX_WINGMEN {
                let pts: Vec<_> = (0..n).map(|i| slot(shape, i, n, 10.0)).collect();
                for (i, a) in pts.iter().enumerate() {
                    assert!(
                        a.0.hypot(a.1) >= 9.9,
                        "{shape:?} n={n} slot {i} on the leader"
                    );
                    for b in &pts[i + 1..] {
                        let d = (a.0 - b.0).hypot(a.1 - b.1);
                        assert!(d >= 4.0, "{shape:?} n={n}: two slots {d:.1} m apart");
                    }
                }
            }
        }
    }

    #[test]
    fn vee_alternates_right_and_left_behind_the_leader() {
        assert_eq!(slot(Shape::Vee, 0, 4, 15.0), (-15.0, 15.0));
        assert_eq!(slot(Shape::Vee, 1, 4, 15.0), (-15.0, -15.0));
        assert_eq!(slot(Shape::Vee, 2, 4, 15.0), (-30.0, 30.0));
        assert_eq!(slot(Shape::Column, 1, 4, 15.0), (-30.0, 0.0));
        assert_eq!(slot(Shape::LineAbreast, 1, 4, 15.0), (0.0, -15.0));
    }

    #[test]
    fn the_shape_turns_with_the_leader() {
        let s = Settings {
            shape: Shape::Column,
            gap: 20.0,
            alt_step: 0.0,
        };
        let w = pose(60.0, 10.0, 100.0, 50.0, 0.0);
        // Leader facing east: the column trails west of it.
        let l = pose(60.0, 10.0, 100.0, 50.0, 90.0);
        let t = target(&l, &w, 0, 1, &s);
        assert!((geo::distance(l.lat, l.lon, t.lat, t.lon) - 20.0).abs() < 0.1);
        assert!((geo::bearing(l.lat, l.lon, t.lat, t.lon) - 270.0).abs() < 0.5);
        assert_eq!(t.yaw, Some(90.0));
        // Facing north: it trails south.
        let l = pose(60.0, 10.0, 100.0, 50.0, 0.0);
        let t = target(&l, &w, 0, 1, &s);
        assert!((geo::bearing(l.lat, l.lon, t.lat, t.lon) - 180.0).abs() < 0.5);
    }

    #[test]
    fn each_wingman_flies_its_own_layer_above_the_leader() {
        let s = Settings {
            shape: Shape::Vee,
            gap: 15.0,
            alt_step: 5.0,
        };
        // Leader 30 m above its home at 100 m MSL. The wingman's home is 4 m
        // higher, so its own altitudes read 4 m less.
        let l = pose(60.0, 10.0, 130.0, 30.0, 0.0);
        let w = pose(60.0, 10.0, 134.0, 30.0, 0.0);
        assert_eq!(target(&l, &w, 0, 3, &s).height, 31.0);
        assert_eq!(target(&l, &w, 2, 3, &s).height, 41.0);
    }

    #[test]
    fn a_joining_wingman_goes_to_its_layer_before_its_slot() {
        let slot = Target {
            lat: 60.001,
            lon: 10.002,
            height: 35.0,
            yaw: Some(90.0),
        };
        // Straight up from where it is: only the height is the slot's.
        let p = layer_point((60.0, 10.0), &slot);
        assert_eq!(
            (p.lat, p.lon, p.height, p.yaw),
            (60.0, 10.0, 35.0, Some(90.0))
        );

        let t = Instant::now();
        let s = Duration::from_secs;
        let mut l = Layering::new(t);
        assert!(!l.done(-15.0, t), "15 m below its layer");
        assert!(!l.done(-8.0, t + s(4)));
        assert!(!l.done(1.1, t + s(8)));
        assert!(l.done(0.9, t + s(9)), "on its layer");
        assert!(l.done(-0.2, t + s(10)));
        // Bobbing off it again doesn't hold the others up a second time.
        assert!(l.done(1.3, t + s(11)), "was on its layer");

        // One that can't get there holds the others up for a while only.
        let mut l = Layering::new(t);
        assert!(!l.done(20.0, t));
        assert!(!l.done(12.0, t + s(5)), "still climbing");
        assert!(!l.done(12.0, t + s(14)), "stopped 9 s ago");
        assert!(l.done(11.8, t + s(15)), "stopped 10 s ago");
        // No height from it at all: nothing to wait for.
        assert!(Layering::new(t).done(f32::NAN, t));
    }

    #[test]
    fn a_wingman_never_goes_below_the_floor() {
        let s = Settings {
            alt_step: 0.0,
            ..Default::default()
        };
        let l = pose(60.0, 10.0, 100.0, 0.0, 0.0);
        let w = pose(60.0, 10.0, 120.0, 20.0, 0.0);
        assert_eq!(target(&l, &w, 0, 1, &s).height, MIN_HEIGHT);
    }

    #[test]
    fn bad_settings_are_clamped() {
        let s = Settings {
            shape: Shape::Box,
            gap: 0.5,
            alt_step: f32::NAN,
        }
        .clamped();
        assert_eq!(s.gap, MIN_GAP);
        assert_eq!(s.alt_step, 5.0);
        assert_eq!(
            Settings {
                gap: 10_000.0,
                alt_step: 99.0,
                ..Default::default()
            }
            .clamped(),
            Settings {
                gap: MAX_GAP,
                alt_step: MAX_ALT_STEP,
                shape: Shape::Vee
            }
        );
    }
}
