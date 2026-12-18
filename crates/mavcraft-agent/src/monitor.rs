//! Contract monitors: the expectations and never-conditions of one step for
//! one vehicle, checked on every telemetry tick. Pure (time is passed in).

use serde::Serialize;

use crate::model::VehicleView;
use crate::plan::{Expect, Never};
use crate::policy::Limits;
use crate::recipes;

/// A never-condition must hold this long before it counts, seconds, so one
/// noisy sample doesn't abort a flight.
pub const BREACH_PERSIST_S: f32 = 0.5;

/// MISSION_CURRENT.mission_state: the mission was flown to its end.
const MISSION_STATE_COMPLETE: u8 = 5;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "verdict", rename_all = "snake_case")]
pub enum Verdict {
    /// Still running: some expectation not met yet, nothing broken.
    Pending,
    /// Every expectation met (or none), nothing broken.
    Met,
    /// A never-condition held: what and the measured value.
    Breach { what: String, battery: bool },
    /// An expectation was not met in time.
    Missed { what: String },
}

#[derive(Debug, Clone)]
struct Watched {
    expect: Expect,
    met: bool,
}

#[derive(Debug, Clone)]
struct Guard {
    never: Never,
    /// Since when it has held (seconds into the step), if it holds now.
    since: Option<f32>,
}

/// The contract of one step on one vehicle.
#[derive(Debug, Clone)]
pub struct StepMonitor {
    expects: Vec<Watched>,
    guards: Vec<Guard>,
    start: Option<(f64, f64)>,
    /// Whether the mission was seen not complete since the step began. A
    /// "complete" left over from the last mission (before AUTO restarted it)
    /// is not this mission ending.
    mission_live: bool,
}

/// The smallest tilt limit for a plane: it banks 45° and more in every turn
/// (a QuadPlane SITL loitering banked to 60°), so the copter default would
/// stop it for flying normally.
pub const PLANE_MIN_TILT_DEG: f32 = 75.0;

/// The never-conditions every step gets from the limits in force, with a
/// small margin for overshoot (a plane circles its target).
pub fn envelope_guards(limits: &Limits, v: &VehicleView) -> Vec<Never> {
    let fp = &v.fingerprint;
    let tilt = if fp.class == mavcraft_core::autopilot::VehicleClass::Plane {
        limits.max_tilt_deg.max(PLANE_MIN_TILT_DEG)
    } else {
        limits.max_tilt_deg
    };
    let mut g = vec![
        Never::FarFromHome {
            m: limits.max_radius_m + recipes::reach_tol_m(fp),
        },
        Never::TiltOver { deg: tilt },
        Never::BatteryUnder {
            pct: limits.min_battery_pct,
        },
    ];
    // Altitude means nothing on the ground or water (a rover's height above
    // home is not even known until it arms), so only flying vehicles get it.
    if flies(fp) {
        g.insert(
            0,
            Never::AltAbove {
                alt_m: limits.max_alt_m + 3.0_f32.max(limits.max_alt_m * 0.05),
            },
        );
    }
    g
}

/// Copters and planes: the vehicles altitude limits and checks apply to.
pub fn flies(fp: &crate::model::Fingerprint) -> bool {
    matches!(
        fp.class,
        mavcraft_core::autopilot::VehicleClass::Copter
            | mavcraft_core::autopilot::VehicleClass::Plane
    )
}

impl StepMonitor {
    pub fn new(expects: Vec<Expect>, nevers: Vec<Never>, v: &VehicleView) -> StepMonitor {
        StepMonitor {
            expects: expects
                .into_iter()
                .map(|expect| Watched { expect, met: false })
                .collect(),
            guards: nevers
                .into_iter()
                .map(|never| Guard { never, since: None })
                .collect(),
            start: v.has_position.then_some((v.lat, v.lon)),
            mission_live: v.mission_state != MISSION_STATE_COMPLETE,
        }
    }

    /// Replace the never-conditions (the operator changed the limits while
    /// the step runs). A condition that stays keeps its breach timer.
    pub fn set_nevers(&mut self, nevers: Vec<Never>) {
        let old = std::mem::take(&mut self.guards);
        self.guards = nevers
            .into_iter()
            .map(|never| {
                let since = old.iter().find(|g| g.never == never).and_then(|g| g.since);
                Guard { never, since }
            })
            .collect();
    }

    /// Check the vehicle as it is now, `t` seconds after the step's command
    /// was accepted (expectation deadlines count from there).
    pub fn check(&mut self, v: &VehicleView, t: f32) -> Verdict {
        if v.mission_state != MISSION_STATE_COMPLETE {
            self.mission_live = true;
        }
        for g in &mut self.guards {
            match breached(&g.never, v, self.start) {
                Some(what) => {
                    let since = *g.since.get_or_insert(t);
                    if t - since >= BREACH_PERSIST_S {
                        let battery = matches!(g.never, Never::BatteryUnder { .. });
                        return Verdict::Breach { what, battery };
                    }
                }
                None => g.since = None,
            }
        }
        let mut all = true;
        for w in &mut self.expects {
            if !w.met && met(&w.expect, v, self.mission_live) {
                w.met = true;
            }
            if !w.met {
                if t > w.expect.within_s() {
                    return Verdict::Missed {
                        what: missed_text(&w.expect, v),
                    };
                }
                all = false;
            }
        }
        // A limit breach still timing its persistence holds the step open:
        // it must not count as met (and move on) while it may yet breach.
        if all && self.guards.iter().all(|g| g.since.is_none()) {
            Verdict::Met
        } else {
            Verdict::Pending
        }
    }
}

fn met(e: &Expect, v: &VehicleView, mission_live: bool) -> bool {
    match e {
        Expect::Armed { .. } => v.armed,
        Expect::Disarmed { .. } => !v.armed,
        Expect::Altitude { alt_m, tol_m, .. } => {
            let tol = tol_m.unwrap_or_else(|| recipes::alt_tol_m(&v.fingerprint, *alt_m));
            (v.alt_rel - alt_m).abs() <= tol
        }
        Expect::Reach {
            lat, lon, tol_m, ..
        } => {
            let tol = tol_m.unwrap_or_else(|| recipes::reach_tol_m(&v.fingerprint)) as f64;
            v.has_position && mavcraft_core::state::haversine_m(v.lat, v.lon, *lat, *lon) <= tol
        }
        Expect::Landed { .. } => !v.airborne,
        Expect::MissionDone { .. } => {
            (mission_live && v.mission_state == MISSION_STATE_COMPLETE)
                || (!v.armed && !(flies(&v.fingerprint) && v.airborne))
        }
    }
}

fn missed_text(e: &Expect, v: &VehicleView) -> String {
    match e {
        Expect::Armed { within_s } => format!("not armed within {within_s} s"),
        Expect::Disarmed { within_s } => format!("not disarmed within {within_s} s"),
        Expect::Altitude {
            alt_m, within_s, ..
        } => format!(
            "not at {alt_m} m within {within_s} s (at {:.1} m)",
            v.alt_rel
        ),
        Expect::Reach {
            lat, lon, within_s, ..
        } => format!(
            "not at the point within {within_s} s ({:.0} m away)",
            mavcraft_core::state::haversine_m(v.lat, v.lon, *lat, *lon)
        ),
        Expect::Landed { within_s } => format!("not landed within {within_s} s"),
        Expect::MissionDone { within_s } => format!("the mission did not end within {within_s} s"),
    }
}

/// What breaks `n` now, or None.
fn breached(n: &Never, v: &VehicleView, start: Option<(f64, f64)>) -> Option<String> {
    let vertical = matches!(
        n,
        Never::AltAbove { .. } | Never::AltBelow { .. } | Never::VerticalSpeedOver { .. }
    );
    if vertical && !flies(&v.fingerprint) {
        return None;
    }
    match n {
        Never::AltAbove { alt_m } => (v.alt_rel > *alt_m)
            .then(|| format!("altitude {:.1} m above the {alt_m:.1} m limit", v.alt_rel)),
        Never::AltBelow { alt_m } => (v.airborne && v.alt_rel < *alt_m)
            .then(|| format!("altitude {:.1} m below {alt_m:.1} m", v.alt_rel)),
        Never::TiltOver { deg } => {
            let t = v.tilt_deg();
            (t > *deg).then(|| format!("tilt {t:.0}° over {deg:.0}°"))
        }
        Never::VerticalSpeedOver { m_s } => (v.climb.abs() > *m_s)
            .then(|| format!("vertical speed {:.1} m/s over {m_s} m/s", v.climb)),
        Never::SpeedOver { m_s } => (v.groundspeed > *m_s)
            .then(|| format!("ground speed {:.1} m/s over {m_s} m/s", v.groundspeed)),
        Never::DriftOver { m } => {
            let (lat, lon) = start?;
            if !v.has_position {
                return None;
            }
            let d = mavcraft_core::state::haversine_m(lat, lon, v.lat, v.lon);
            (d > *m as f64).then(|| format!("drifted {d:.1} m, over {m} m"))
        }
        Never::BatteryUnder { pct } => (v.battery_remaining >= 0
            && (v.battery_remaining as f32) < *pct)
            .then(|| format!("battery {}% under {pct}%", v.battery_remaining)),
        Never::FarFromHome { m } => {
            if !v.has_position {
                return None;
            }
            let d = v.from_home_m(v.lat, v.lon)?;
            (d > *m as f64).then(|| format!("{d:.0} m from home, beyond {m:.0} m"))
        }
    }
}
