//! Follow-me: where a vehicle should be, given the ground station's position.
//! The loop that sends it lives in `gcs/follow.rs`; this file is the geometry
//! and the state the UI shows, so it can be tested without a vehicle.

use serde::{Deserialize, Serialize};

use crate::geo;
use crate::ground::{Fix, MOVING};

/// Where the vehicle keeps itself relative to the ground station. "Behind"
/// and the sides are relative to the way the ground station moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum Placement {
    /// Right over the ground station (fixed-wing always circles it).
    Above,
    #[default]
    Behind,
    Ahead,
    Left,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub placement: Placement,
    /// Metres from the ground station (not used for `Above`).
    pub distance: f32,
    /// Metres above the vehicle's home.
    pub height: f32,
    /// Point the vehicle's nose at the ground station (multicopters).
    #[serde(default = "yes")]
    pub face_me: bool,
    /// Seconds without a ground position before the vehicle is told to hold.
    #[serde(default = "lost_default")]
    pub lost_after: f32,
}

fn yes() -> bool {
    true
}

fn lost_default() -> f32 {
    3.0
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            placement: Placement::Behind,
            distance: 10.0,
            height: 20.0,
            face_me: true,
            lost_after: 3.0,
        }
    }
}

/// Limits that keep a bad setting or a bad GPS from sending a vehicle far away.
pub const MAX_DISTANCE: f32 = 200.0;
pub const MIN_HEIGHT: f32 = 2.0;
pub const MAX_HEIGHT: f32 = 120.0;
/// Refuse to start when the vehicle is further than this from its target.
pub const MAX_START_GAP: f64 = 1000.0;
/// Hold when the target jumps further than this from the vehicle (a bad fix).
pub const MAX_GAP: f64 = 1500.0;

impl Settings {
    /// Within the limits; lost_after between 1 and 30 s.
    pub fn clamped(mut self) -> Self {
        self.distance = if self.distance.is_finite() {
            self.distance.clamp(0.0, MAX_DISTANCE)
        } else {
            10.0
        };
        self.height = if self.height.is_finite() {
            self.height.clamp(MIN_HEIGHT, MAX_HEIGHT)
        } else {
            20.0
        };
        self.lost_after = if self.lost_after.is_finite() {
            self.lost_after.clamp(1.0, 30.0)
        } else {
            3.0
        };
        self
    }
}

/// Keeps the "forward" direction the placement is measured from: the ground
/// station's course while it moves, the last one while it stands still.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Reference {
    pub bearing: f64,
}

impl Reference {
    /// At the start, "forward" points from the vehicle to the ground station,
    /// so a vehicle placed behind stays on the side it is already on.
    pub fn start(vehicle: (f64, f64), you: &Fix) -> Self {
        let d = geo::distance(vehicle.0, vehicle.1, you.lat, you.lon);
        Reference {
            bearing: match you.course {
                Some(c) if you.speed >= MOVING => c as f64,
                _ if d > 1.0 => geo::bearing(vehicle.0, vehicle.1, you.lat, you.lon),
                _ => 0.0,
            },
        }
    }

    pub fn update(&mut self, you: &Fix) {
        if let Some(c) = you.course.filter(|_| you.speed >= MOVING) {
            self.bearing = c as f64;
        }
    }
}

/// A point to send: position, altitude above home and, for multicopters, the yaw.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub lat: f64,
    pub lon: f64,
    /// Metres above home.
    pub height: f32,
    /// Degrees true, when the vehicle should turn to face the ground station.
    pub yaw: Option<f32>,
}

/// Where the vehicle should be. `circles`: a fixed-wing, which can only
/// circle a point, so it circles the ground station.
pub fn target(you: &Fix, r: &Reference, s: &Settings, circles: bool) -> Target {
    let s = s.clamped();
    let turn = match s.placement {
        _ if circles => None,
        Placement::Above => None,
        Placement::Behind => Some(180.0),
        Placement::Ahead => Some(0.0),
        Placement::Left => Some(-90.0),
        Placement::Right => Some(90.0),
    };
    let (lat, lon) = match turn {
        Some(t) if s.distance > 0.0 => {
            geo::offset(you.lat, you.lon, r.bearing + t, s.distance as f64)
        }
        _ => (you.lat, you.lon),
    };
    let yaw = (s.face_me && !circles).then(|| {
        if geo::distance(lat, lon, you.lat, you.lon) > 2.0 {
            geo::bearing(lat, lon, you.lat, you.lon) as f32
        } else {
            r.bearing as f32
        }
    });
    Target {
        lat,
        lon,
        height: s.height,
        yaw,
    }
}

/// Why following stopped.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "reason", rename_all = "camelCase")]
pub enum StopReason {
    /// The user stopped it.
    User,
    /// The pilot (or a failsafe) changed the vehicle's mode.
    ModeChanged {
        mode: String,
    },
    /// The user sent the vehicle somewhere else (`command`: a fleet command's
    /// kind). Following on would turn it straight back.
    OtherCommand {
        command: String,
    },
    Disarmed,
    /// The ground position was lost or went stale; the vehicle was told to hold.
    #[serde(rename_all = "camelCase")]
    PositionLost {
        hold: Option<String>,
    },
    /// The target jumped too far from the vehicle (a bad fix); told to hold.
    #[serde(rename_all = "camelCase")]
    TooFar {
        hold: Option<String>,
    },
    /// Nothing heard from the vehicle.
    VehicleLost,
    /// The system id now belongs to another kind of vehicle.
    VehicleChanged,
    /// Sending failed or the vehicle refused.
    Error {
        detail: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum State {
    #[default]
    Off,
    Starting,
    Following,
    Stopped(StopReason),
}

/// What the UI shows about follow-me.
#[derive(Debug, Clone, PartialEq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    pub state: State,
    /// The vehicle following (or that followed last).
    pub sysid: Option<u8>,
    pub settings: Option<Settings>,
    /// The point last sent.
    pub target: Option<Target>,
    /// Metres from the vehicle to the ground station.
    pub distance: Option<f32>,
    /// Points sent so far.
    pub sent: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nmea::FixQuality;

    fn fix(lat: f64, lon: f64, speed: f32, course: Option<f32>) -> Fix {
        Fix {
            lat,
            lon,
            alt_msl: Some(500.0),
            quality: FixQuality::Fix3d,
            sats: Some(10),
            hdop: Some(1.0),
            accuracy: None,
            speed,
            course,
            age_ms: 0,
        }
    }

    #[test]
    fn behind_is_opposite_the_course() {
        let you = fix(-35.0, 149.0, 3.0, Some(90.0));
        let r = Reference::start((-35.0, 148.99), &you);
        assert_eq!(r.bearing, 90.0);
        let s = Settings {
            distance: 15.0,
            ..Default::default()
        };
        let t = target(&you, &r, &s, false);
        assert!((geo::distance(you.lat, you.lon, t.lat, t.lon) - 15.0).abs() < 0.01);
        assert!(geo::angle_diff(geo::bearing(you.lat, you.lon, t.lat, t.lon), 270.0).abs() < 0.1);
        // Facing the ground station: east.
        assert!((t.yaw.unwrap() - 90.0).abs() < 0.1);
        assert_eq!(t.height, 20.0);
    }

    #[test]
    fn sides_and_ahead() {
        let you = fix(10.0, 10.0, 2.0, Some(0.0));
        let r = Reference { bearing: 0.0 };
        let at = |p| {
            let t = target(
                &you,
                &r,
                &Settings {
                    placement: p,
                    ..Default::default()
                },
                false,
            );
            geo::bearing(you.lat, you.lon, t.lat, t.lon)
        };
        assert!(geo::angle_diff(at(Placement::Left), 270.0).abs() < 0.1);
        assert!(geo::angle_diff(at(Placement::Right), 90.0).abs() < 0.1);
        assert!(geo::angle_diff(at(Placement::Ahead), 0.0).abs() < 0.1);
    }

    #[test]
    fn standing_still_keeps_the_last_direction() {
        let mut r = Reference { bearing: 45.0 };
        r.update(&fix(0.0, 0.0, 0.2, Some(200.0)));
        assert_eq!(r.bearing, 45.0);
        r.update(&fix(0.0, 0.0, 2.0, Some(200.0)));
        assert_eq!(r.bearing, 200.0);
    }

    #[test]
    fn at_the_start_the_vehicle_stays_on_its_side() {
        // Vehicle north of a standing ground station: "forward" points south,
        // so "behind" is north, where the vehicle already is.
        let you = fix(0.0, 0.0, 0.0, None);
        let r = Reference::start((0.001, 0.0), &you);
        let t = target(&you, &r, &Settings::default(), false);
        assert!(t.lat > 0.0);
    }

    #[test]
    fn fixed_wing_circles_overhead_without_yaw() {
        let you = fix(1.0, 1.0, 5.0, Some(10.0));
        let t = target(
            &you,
            &Reference { bearing: 10.0 },
            &Settings::default(),
            true,
        );
        assert_eq!((t.lat, t.lon, t.yaw), (1.0, 1.0, None));
    }

    #[test]
    fn settings_are_clamped() {
        let s = Settings {
            distance: 5000.0,
            height: 0.0,
            lost_after: f32::NAN,
            ..Default::default()
        }
        .clamped();
        assert_eq!(s.distance, MAX_DISTANCE);
        assert_eq!(s.height, MIN_HEIGHT);
        assert_eq!(s.lost_after, 3.0);
    }
}
