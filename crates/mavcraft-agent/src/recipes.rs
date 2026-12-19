//! Recipes: which intents are proven on which fingerprints, and what each
//! becomes there.
//!
//! An intent is offered on a vehicle only when a recipe set below covers its
//! firmware, flavour, class, VTOL kind and version (major.minor), and lists
//! the intent. Each set names the SITL tests that prove it: a set or intent
//! is added here only together with a passing test that flies it through
//! the agent on that firmware and version (`tests/*_sitl_agent.rs`, run by
//! the "agent" jobs of the All SITL workflow).
//!
//! What a recipe sends is the core's fleet command for the intent, whose
//! per-vehicle meaning (modes, MAV_CMDs, parameters) comes from
//! `mavcraft_core::autopilot::Kind` and is itself covered by the core's
//! SITL tests. This table adds the per-version proof on top.

use mavcraft_core::autopilot::{Firmware, Flavor, VehicleClass, Vtol};
use mavcraft_core::fleet::FleetAction;
use serde::Serialize;

use crate::intent::{Intent, IntentKind};
use crate::model::Fingerprint;
use crate::plan::Expect;

/// Which VTOL kinds a set covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VtolMatch {
    Any,
    /// Only a plane known not to hover.
    No,
    /// Only a plane known to hover (QuadPlane).
    Yes,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecipeSet {
    pub id: &'static str,
    pub firmware: Firmware,
    pub class: VehicleClass,
    pub vtol: VtolMatch,
    /// Proven (major, minor) versions.
    pub versions: &'static [(u32, u32)],
    pub intents: &'static [IntentKind],
    /// The SITL tests that fly these intents through the agent.
    pub proofs: &'static [&'static str],
}

use IntentKind as K;

/// Every proven recipe set. Keep in step with the agent SITL tests.
pub const RECIPES: &[RecipeSet] = &[
    RecipeSet {
        id: "ardupilot-copter",
        firmware: Firmware::ArduPilot,
        class: VehicleClass::Copter,
        vtol: VtolMatch::Any,
        versions: &[(4, 6), (4, 7)],
        intents: &[
            K::Takeoff,
            K::Land,
            K::ReturnHome,
            K::Hold,
            K::Goto,
            K::ChangeAlt,
            K::Orbit,
            K::StartMission,
            K::Pause,
            K::Resume,
            K::ChangeSpeed,
            K::Disarm,
        ],
        proofs: &[
            "crates/mavcraft-agent/tests/ardupilot_sitl_agent.rs::copter_plan",
            "crates/mavcraft-agent/tests/ardupilot_sitl_agent.rs::copter_contracts",
        ],
    },
    RecipeSet {
        id: "ardupilot-plane",
        firmware: Firmware::ArduPilot,
        class: VehicleClass::Plane,
        vtol: VtolMatch::No,
        versions: &[(4, 6), (4, 7)],
        intents: &[
            K::Takeoff,
            K::ReturnHome,
            K::Hold,
            K::Goto,
            K::ChangeAlt,
            K::ChangeSpeed,
        ],
        proofs: &["crates/mavcraft-agent/tests/ardupilot_sitl_agent.rs::plane_plan"],
    },
    RecipeSet {
        id: "ardupilot-quadplane",
        firmware: Firmware::ArduPilot,
        class: VehicleClass::Plane,
        vtol: VtolMatch::Yes,
        versions: &[(4, 6), (4, 7)],
        intents: &[
            K::Takeoff,
            K::Land,
            K::ReturnHome,
            K::Hold,
            K::Goto,
            K::Disarm,
        ],
        proofs: &["crates/mavcraft-agent/tests/ardupilot_sitl_agent.rs::quadplane_plan"],
    },
    RecipeSet {
        id: "ardupilot-rover",
        firmware: Firmware::ArduPilot,
        class: VehicleClass::Rover,
        vtol: VtolMatch::Any,
        versions: &[(4, 6), (4, 7)],
        intents: &[K::ReturnHome, K::Hold, K::Goto, K::ChangeSpeed, K::Disarm],
        proofs: &["crates/mavcraft-agent/tests/ardupilot_sitl_agent.rs::rover_plan"],
    },
    RecipeSet {
        id: "px4-copter",
        firmware: Firmware::Px4,
        class: VehicleClass::Copter,
        vtol: VtolMatch::Any,
        versions: &[(1, 16), (1, 18)],
        intents: &[
            K::Takeoff,
            K::Land,
            K::ReturnHome,
            K::Hold,
            K::Goto,
            K::ChangeAlt,
            K::Orbit,
            K::Disarm,
        ],
        proofs: &["crates/mavcraft-agent/tests/px4_sitl_agent.rs::px4_copter_plan"],
    },
];

/// Why no proven recipe covers an intent on a fingerprint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoRecipe {
    /// No set for this firmware, flavour, class and VTOL kind.
    Fingerprint,
    /// A set exists, but not for this version (or the version is unknown).
    Version { proven: Vec<String> },
    /// The set doesn't list this intent.
    Intent { set: &'static str },
}

const MAV_TYPE_HELICOPTER: u32 = 4;

fn vtol_ok(m: VtolMatch, v: Vtol) -> bool {
    match m {
        VtolMatch::Any => true,
        VtolMatch::No => v == Vtol::No,
        VtolMatch::Yes => v == Vtol::Yes,
    }
}

/// The recipe sets for this fingerprint's firmware, flavour, class and VTOL
/// kind, whatever the version.
pub fn sets_for(fp: &Fingerprint) -> impl Iterator<Item = &'static RecipeSet> + '_ {
    RECIPES.iter().filter(move |r| {
        r.firmware == fp.firmware
            && fp.flavor == Flavor::Stock
            // Traditional helicopters (MAV_TYPE_HELICOPTER) fly ArduCopter
            // and PX4 copter modes but no copter recipe was proven on one.
            && !(fp.class == VehicleClass::Copter && fp.mav_type == MAV_TYPE_HELICOPTER)
            && r.class == fp.class
            && vtol_ok(r.vtol, fp.vtol)
    })
}

/// The proven set that covers `intent` on `fp`, or why there is none.
pub fn find(fp: &Fingerprint, intent: IntentKind) -> Result<&'static RecipeSet, NoRecipe> {
    let mut any = false;
    let mut proven = Vec::new();
    for r in sets_for(fp) {
        any = true;
        let version_ok = fp.major_minor().is_some_and(|mm| r.versions.contains(&mm));
        if !version_ok {
            proven.extend(r.versions.iter().map(|(a, b)| format!("{a}.{b}")));
            continue;
        }
        if r.intents.contains(&intent) {
            return Ok(r);
        }
        return Err(NoRecipe::Intent { set: r.id });
    }
    if any {
        Err(NoRecipe::Version { proven })
    } else {
        Err(NoRecipe::Fingerprint)
    }
}

/// The lowest altitude above home a flying vehicle of this kind may be sent
/// to, metres (planes need room to turn; copters to stay clear of the ground).
pub fn min_alt_m(fp: &Fingerprint) -> f32 {
    match (fp.class, fp.vtol) {
        (VehicleClass::Plane, Vtol::Yes) => 10.0,
        (VehicleClass::Plane, _) => 30.0,
        (VehicleClass::Copter, _) => 2.0,
        _ => 0.0,
    }
}

/// How close a vehicle of this kind gets to a point it is sent to, metres:
/// a plane circles it.
pub fn reach_tol_m(fp: &Fingerprint) -> f32 {
    match (fp.class, fp.vtol) {
        (VehicleClass::Plane, _) => 120.0,
        (VehicleClass::Rover | VehicleClass::Boat, _) => 5.0,
        _ => 3.0,
    }
}

/// How close to a target altitude counts as there, metres.
pub fn alt_tol_m(fp: &Fingerprint, alt: f32) -> f32 {
    let base: f32 = match fp.class {
        VehicleClass::Plane => 8.0,
        _ => 1.5,
    };
    base.max(alt.abs() * 0.1)
}

/// The expectations an intent gets when the plan gives none, from where the
/// vehicle is now (`dist_m`: horizontal distance to the target, `dz`:
/// height to climb or descend). Generous on time: these catch a vehicle that
/// doesn't do it, not one that does it slowly.
pub fn default_expect(
    fp: &Fingerprint,
    intent: &Intent,
    dist_m: f64,
    dz: f32,
    home: Option<(f64, f64)>,
) -> Vec<Expect> {
    let plane = fp.class == VehicleClass::Plane;
    let climb_rate = if plane { 2.0 } else { 1.0 };
    let ground_speed = if plane { 12.0 } else { 2.0 };
    let t_alt = |dz: f32| 30.0 + dz.abs() / climb_rate;
    match intent {
        Intent::Takeoff { alt_m } => vec![
            Expect::Armed { within_s: 15.0 },
            Expect::Altitude {
                alt_m: *alt_m,
                tol_m: Some(alt_tol_m(fp, *alt_m)),
                within_s: t_alt(*alt_m) + if plane { 60.0 } else { 0.0 },
            },
        ],
        Intent::ChangeAlt { alt_m } => vec![Expect::Altitude {
            alt_m: *alt_m,
            tol_m: Some(alt_tol_m(fp, *alt_m)),
            within_s: t_alt(dz),
        }],
        Intent::Goto { lat, lon, alt_m } => {
            let mut v = vec![Expect::Reach {
                lat: *lat,
                lon: *lon,
                tol_m: Some(reach_tol_m(fp)),
                within_s: (30.0 + dist_m as f32 / ground_speed + dz.abs() / climb_rate)
                    .min(crate::plan::MAX_STEP_S),
            }];
            if matches!(fp.class, VehicleClass::Copter | VehicleClass::Plane) {
                v.push(Expect::Altitude {
                    alt_m: *alt_m,
                    tol_m: Some(alt_tol_m(fp, *alt_m)),
                    within_s: (60.0 + dist_m as f32 / ground_speed + dz.abs() / climb_rate)
                        .min(crate::plan::MAX_STEP_S),
                });
            }
            v
        }
        Intent::Land if fp.class == VehicleClass::Copter || fp.vtol == Vtol::Yes => {
            vec![Expect::Landed {
                within_s: 60.0 + dz.abs() / 0.5,
            }]
        }
        // A copter's return ends on the ground (ArduCopter and PX4 land at
        // home), so the step lasts until it has landed and a disarm after it
        // is never sent mid-air. A ground vehicle's ends at home. A plane's
        // (QuadPlane too, unless set up to land) loiters at home: nothing to
        // wait for, and the plan check keeps it flying.
        Intent::ReturnHome if fp.class == VehicleClass::Copter => vec![Expect::Landed {
            within_s: (60.0 + dist_m as f32 / 5.0 + dz.abs() / 0.5).min(crate::plan::MAX_STEP_S),
        }],
        Intent::ReturnHome if matches!(fp.class, VehicleClass::Rover | VehicleClass::Boat) => {
            match home {
                Some((lat, lon)) => vec![Expect::Reach {
                    lat,
                    lon,
                    tol_m: Some(reach_tol_m(fp)),
                    within_s: (30.0 + dist_m as f32 / ground_speed).min(crate::plan::MAX_STEP_S),
                }],
                None => Vec::new(),
            }
        }
        Intent::Disarm => vec![Expect::Disarmed { within_s: 20.0 }],
        // A mission is watched (and its limits enforced) until it ends, not
        // only until AUTO is accepted.
        Intent::StartMission | Intent::Resume => vec![Expect::MissionDone {
            within_s: crate::plan::MAX_STEP_S,
        }],
        _ => Vec::new(),
    }
}

/// The core fleet command an intent becomes. The core then picks the modes
/// and commands for the vehicle's own `Kind`.
pub fn compile(intent: &Intent) -> FleetAction {
    match intent {
        Intent::Takeoff { alt_m } => FleetAction::Takeoff {
            alt: *alt_m,
            alts: Vec::new(),
        },
        Intent::Land => FleetAction::Land,
        Intent::ReturnHome => FleetAction::Rtl { alts: Vec::new() },
        Intent::Hold => FleetAction::Hold,
        Intent::Goto { lat, lon, alt_m } => FleetAction::FlyTo {
            lat: *lat,
            lon: *lon,
            alt: *alt_m,
            points: Vec::new(),
        },
        Intent::ChangeAlt { alt_m } => FleetAction::ChangeAlt { alt: *alt_m },
        Intent::Orbit {
            lat,
            lon,
            radius_m,
            clockwise,
            alt_m,
        } => FleetAction::Orbit {
            lat: *lat,
            lon: *lon,
            radius: *radius_m,
            clockwise: *clockwise,
            speed: 0.0,
            alt: *alt_m,
            adjust: false,
        },
        Intent::StartMission => FleetAction::StartMission,
        Intent::Pause => FleetAction::Pause,
        Intent::Resume => FleetAction::Continue,
        Intent::ChangeSpeed { m_s } => FleetAction::ChangeSpeed { speed: *m_s },
        Intent::Disarm => FleetAction::Disarm,
    }
}

/// Every recipe set as JSON (for plugins and agents to read).
pub fn as_json() -> serde_json::Value {
    serde_json::to_value(RECIPES).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_set_has_versions_intents_and_proofs() {
        let mut ids = Vec::new();
        for r in RECIPES {
            assert!(!r.versions.is_empty(), "{}", r.id);
            assert!(!r.intents.is_empty(), "{}", r.id);
            assert!(!r.proofs.is_empty(), "{}", r.id);
            for p in r.proofs {
                let file = p.split("::").next().unwrap();
                let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../..")
                    .join(file);
                let src = std::fs::read_to_string(&path)
                    .unwrap_or_else(|_| panic!("{}: proof file {file} missing", r.id));
                let test = p.split("::").nth(1).unwrap();
                assert!(
                    src.contains(&format!("fn {test}(")),
                    "{}: proof {p} has no test fn {test}",
                    r.id
                );
            }
            assert!(!ids.contains(&r.id));
            ids.push(r.id);
        }
    }

    #[test]
    fn no_two_sets_overlap() {
        for (i, a) in RECIPES.iter().enumerate() {
            for b in &RECIPES[i + 1..] {
                let vtol_overlap =
                    a.vtol == VtolMatch::Any || b.vtol == VtolMatch::Any || a.vtol == b.vtol;
                if a.firmware == b.firmware && a.class == b.class && vtol_overlap {
                    assert!(
                        !a.versions.iter().any(|v| b.versions.contains(v)),
                        "{} and {} cover the same vehicles",
                        a.id,
                        b.id
                    );
                }
            }
        }
    }
}
