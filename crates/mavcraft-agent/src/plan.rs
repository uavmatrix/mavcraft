//! A plan: steps of intents with contracts, for one or more vehicles.
//!
//! ```json
//! { "vehicles": ["Sim 1"],
//!   "envelope": { "max_alt_m": 40, "max_radius_m": 150 },
//!   "on_violation": "hold",
//!   "steps": [
//!     { "do": { "intent": "takeoff", "alt_m": 20 },
//!       "expect": [ { "check": "altitude", "alt_m": 20, "within_s": 40 } ],
//!       "never":  [ { "check": "tilt_over", "deg": 35 } ] },
//!     { "do": { "intent": "hold" }, "then_wait_s": 10 } ] }
//! ```

use serde::{Deserialize, Serialize};

use crate::intent::Intent;

/// Most steps a plan may have.
pub const MAX_STEPS: usize = 32;
/// Most vehicles one plan may name.
pub const MAX_VEHICLES: usize = 16;
/// Longest a step may wait or expect something, seconds.
pub const MAX_STEP_S: f32 = 1800.0;

/// A vehicle by system id or by the name the operator gave it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum VehicleRef {
    Id(u8),
    Name(String),
}

impl std::fmt::Display for VehicleRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VehicleRef::Id(id) => write!(f, "{id}"),
            VehicleRef::Name(n) => write!(f, "\"{n}\""),
        }
    }
}

/// Limits for the whole plan. Each may only tighten the operator's own
/// limits ([`crate::Limits`]): a looser value is ignored.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    /// Highest altitude above home, metres.
    #[serde(default)]
    pub max_alt_m: Option<f32>,
    /// Farthest from home, metres.
    #[serde(default)]
    pub max_radius_m: Option<f32>,
    /// Fastest commanded speed, m/s.
    #[serde(default)]
    pub max_speed_m_s: Option<f32>,
    /// Lowest battery, percent.
    #[serde(default)]
    pub min_battery_pct: Option<f32>,
    /// Largest roll or pitch, degrees.
    #[serde(default)]
    pub max_tilt_deg: Option<f32>,
}

/// What the supervisor does when a contract breaks: the first rung of the
/// ladder (hold, then return home, then land).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OnViolation {
    #[default]
    Hold,
    ReturnHome,
    Land,
}

/// When one vehicle of a plan fails: only it stops (`isolate`) or every
/// vehicle of the plan holds (`hold_all`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OnFailure {
    #[default]
    Isolate,
    HoldAll,
}

/// Something that must happen within a time after the step's command was
/// accepted. A miss counts as a broken contract.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "check", rename_all = "snake_case", deny_unknown_fields)]
pub enum Expect {
    Armed {
        within_s: f32,
    },
    Disarmed {
        within_s: f32,
    },
    /// Within `tol_m` of `alt_m` above home.
    Altitude {
        alt_m: f32,
        #[serde(default)]
        tol_m: Option<f32>,
        within_s: f32,
    },
    /// Within `tol_m` horizontally of a point.
    Reach {
        lat: f64,
        lon: f64,
        #[serde(default)]
        tol_m: Option<f32>,
        within_s: f32,
    },
    /// On the ground (not flying).
    Landed {
        within_s: f32,
    },
    /// The vehicle's mission flown to its end, or the vehicle back on the
    /// ground and disarmed.
    MissionDone {
        within_s: f32,
    },
}

impl Expect {
    pub fn within_s(&self) -> f32 {
        match self {
            Expect::Armed { within_s }
            | Expect::Disarmed { within_s }
            | Expect::Altitude { within_s, .. }
            | Expect::Reach { within_s, .. }
            | Expect::Landed { within_s }
            | Expect::MissionDone { within_s } => *within_s,
        }
    }
}

/// Something that must not happen while the step runs. A breach starts the
/// abort ladder at once.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "check", rename_all = "snake_case", deny_unknown_fields)]
pub enum Never {
    /// Above this altitude over home, metres.
    AltAbove { alt_m: f32 },
    /// Below this altitude over home while flying, metres.
    AltBelow { alt_m: f32 },
    /// Roll or pitch beyond, degrees.
    TiltOver { deg: f32 },
    /// Climbing or sinking faster than, m/s.
    VerticalSpeedOver { m_s: f32 },
    /// Ground speed above, m/s.
    SpeedOver { m_s: f32 },
    /// Moved more than this from where the step began, metres (for holds).
    DriftOver { m: f32 },
    /// Battery below, percent.
    BatteryUnder { pct: f32 },
    /// Farther than this from home, metres.
    FarFromHome { m: f32 },
}

/// One step: an intent for every vehicle of the plan, with its contract.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Step {
    #[serde(rename = "do")]
    pub action: Intent,
    /// Must happen. None given: the recipe's own defaults for this intent.
    #[serde(default)]
    pub expect: Vec<Expect>,
    /// Must never happen during the step (on top of the envelope).
    #[serde(default)]
    pub never: Vec<Never>,
    /// Stay in this step this long after its expectations are met, still
    /// watched (a hover, a loiter), seconds.
    #[serde(default)]
    pub then_wait_s: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub vehicles: Vec<VehicleRef>,
    #[serde(default)]
    pub envelope: Envelope,
    #[serde(default)]
    pub on_violation: OnViolation,
    #[serde(default)]
    pub on_failure: OnFailure,
    pub steps: Vec<Step>,
    /// What the agent says the plan is for (shown to the operator).
    #[serde(default)]
    pub purpose: Option<String>,
}

/// A plan that is malformed before any vehicle is looked at.
pub fn shape_errors(p: &Plan) -> Vec<String> {
    let mut e = Vec::new();
    if p.vehicles.is_empty() {
        e.push("the plan names no vehicle".to_string());
    }
    if p.vehicles.len() > MAX_VEHICLES {
        e.push(format!("at most {MAX_VEHICLES} vehicles per plan"));
    }
    if p.steps.is_empty() {
        e.push("the plan has no steps".to_string());
    }
    if p.steps.len() > MAX_STEPS {
        e.push(format!("at most {MAX_STEPS} steps per plan"));
    }
    let mut seen = Vec::new();
    for v in &p.vehicles {
        if seen.contains(v) {
            e.push(format!("vehicle {v} is named twice"));
        }
        seen.push(v.clone());
    }
    // A mission started and not watched to its end must be stopped or
    // replaced by a later step (hold, pause, go to, return, land...): a
    // speed change alone leaves it flying, and the job would end with the
    // mission still running and nobody enforcing the limits.
    let mut running: Option<usize> = None;
    for (i, st) in p.steps.iter().enumerate() {
        match st.action {
            Intent::StartMission | Intent::Resume => {
                let ends = st.expect.is_empty()
                    || st.expect.iter().any(|x| {
                        matches!(
                            x,
                            Expect::MissionDone { .. }
                                | Expect::Landed { .. }
                                | Expect::Disarmed { .. }
                        )
                    });
                running = (!ends).then_some(i + 1);
            }
            Intent::ChangeSpeed { .. } => {}
            _ => running = None,
        }
    }
    if let Some(n) = running {
        e.push(format!(
            "step {n} starts a mission that nothing after it stops: expect mission_done, landed or disarmed there (or nothing, which watches it to its end), or end with a step that takes over (hold, pause, return home, land)"
        ));
    }
    let env = &p.envelope;
    for (name, v) in [
        ("max_alt_m", env.max_alt_m),
        ("max_radius_m", env.max_radius_m),
        ("max_speed_m_s", env.max_speed_m_s),
        ("max_tilt_deg", env.max_tilt_deg),
    ] {
        if v.is_some_and(|x| !x.is_finite() || x <= 0.0) {
            e.push(format!("envelope {name} must be a number above 0"));
        }
    }
    if env
        .min_battery_pct
        .is_some_and(|x| !x.is_finite() || !(0.0..=100.0).contains(&x))
    {
        e.push("envelope min_battery_pct must be 0 to 100".into());
    }
    if let Some(p) = &p.purpose {
        if p.chars().count() > 500 {
            e.push("purpose is longer than 500 characters".into());
        }
    }
    for (i, s) in p.steps.iter().enumerate() {
        let n = i + 1;
        if s.action.kind().has_point() && p.vehicles.len() > 1 {
            e.push(format!(
                "step {n}: {} sends every vehicle to one point; name one vehicle per plan for it (fleet moves with a separation check come later)",
                s.action.kind().name()
            ));
        }
        if let Some(w) = s.then_wait_s {
            if !w.is_finite() || !(0.0..=MAX_STEP_S).contains(&w) {
                e.push(format!("step {n}: then_wait_s must be 0 to {MAX_STEP_S}"));
            }
        }
        for x in &s.expect {
            let w = x.within_s();
            if !w.is_finite() || w <= 0.0 || w > MAX_STEP_S {
                e.push(format!(
                    "step {n}: within_s must be above 0 and at most {MAX_STEP_S}"
                ));
            }
            let bad = match x {
                Expect::Altitude { alt_m, tol_m, .. } => {
                    !alt_m.is_finite() || tol_m.is_some_and(|t| !t.is_finite() || t <= 0.0)
                }
                Expect::Reach {
                    lat, lon, tol_m, ..
                } => {
                    !valid_lat_lon(*lat, *lon) || tol_m.is_some_and(|t| !t.is_finite() || t <= 0.0)
                }
                _ => false,
            };
            if bad {
                e.push(format!("step {n}: an expectation has a value out of range"));
            }
        }
        for x in &s.never {
            let v = match x {
                Never::AltAbove { alt_m } | Never::AltBelow { alt_m } => *alt_m,
                Never::TiltOver { deg } => *deg,
                Never::VerticalSpeedOver { m_s } | Never::SpeedOver { m_s } => *m_s,
                Never::DriftOver { m } | Never::FarFromHome { m } => *m,
                Never::BatteryUnder { pct } => *pct,
            };
            if !v.is_finite() || v < 0.0 {
                e.push(format!(
                    "step {n}: a never-condition has a value out of range"
                ));
            }
        }
    }
    e
}

pub fn valid_lat_lon(lat: f64, lon: f64) -> bool {
    lat.is_finite()
        && lon.is_finite()
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lon)
        && !(lat == 0.0 && lon == 0.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_documented_example() {
        let p: Plan = serde_json::from_str(
            r#"{ "vehicles": ["Sim 1", 2],
              "envelope": { "max_alt_m": 40, "max_radius_m": 150 },
              "on_violation": "hold",
              "steps": [
                { "do": { "intent": "takeoff", "alt_m": 20 },
                  "expect": [ { "check": "altitude", "alt_m": 20, "within_s": 40 } ],
                  "never":  [ { "check": "tilt_over", "deg": 35 } ] },
                { "do": { "intent": "hold" }, "then_wait_s": 10 } ] }"#,
        )
        .unwrap();
        assert_eq!(
            p.vehicles,
            vec![VehicleRef::Name("Sim 1".into()), VehicleRef::Id(2)]
        );
        assert_eq!(p.steps.len(), 2);
        assert!(shape_errors(&p).is_empty());
    }

    #[test]
    fn a_plan_never_ends_with_an_unwatched_mission() {
        let ok = [
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"start_mission"}}]}"#,
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"resume"},"expect":[{"check":"mission_done","within_s":600}]}]}"#,
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"start_mission"},"expect":[{"check":"armed","within_s":5}]},{"do":{"intent":"hold"}}]}"#,
        ];
        for p in ok {
            let p: Plan = serde_json::from_str(p).unwrap();
            assert!(shape_errors(&p).is_empty(), "{p:?}");
        }
        for bad in [
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"start_mission"},"expect":[{"check":"armed","within_s":5}]}]}"#,
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"start_mission"},"expect":[{"check":"armed","within_s":5}]},{"do":{"intent":"change_speed","m_s":4}}]}"#,
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"}},{"do":{"intent":"resume"},"expect":[{"check":"armed","within_s":5}]},{"do":{"intent":"change_speed","m_s":4}}]}"#,
        ] {
            let p: Plan = serde_json::from_str(bad).unwrap();
            assert!(
                shape_errors(&p).iter().any(|e| e.contains("mission")),
                "{bad}"
            );
        }
    }

    #[test]
    fn refuses_unknown_fields_anywhere() {
        for bad in [
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"}}],"force":true}"#,
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"mode":"GUIDED"}]}"#,
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"}}],"envelope":{"max_alt":5}}"#,
            r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"expect":[{"check":"armed","within_s":1,"x":1}]}]}"#,
        ] {
            assert!(serde_json::from_str::<Plan>(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn shape_errors_catch_bad_plans() {
        let p: Plan = serde_json::from_str(
            r#"{"vehicles":[1,2,1],"steps":[{"do":{"intent":"goto","lat":1,"lon":2,"alt_m":5},"then_wait_s":-1}],"envelope":{"max_alt_m":0}}"#,
        )
        .unwrap();
        let e = shape_errors(&p).join("\n");
        assert!(e.contains("named twice"), "{e}");
        assert!(e.contains("one point"), "{e}");
        assert!(e.contains("then_wait_s"), "{e}");
        assert!(e.contains("max_alt_m"), "{e}");
    }
}
