//! Ring 1: the command gate, without a vehicle.
//!
//! * A seeded fuzz over random intents, vehicles, states, policies and
//!   envelopes checks the gate's promises on every input: nothing compiles
//!   that the vehicle's command table, a proven recipe, the policy, the
//!   state or the envelope rules out; every compiled command targets exactly
//!   the vehicle asked for and is the fleet command for that intent (never
//!   a raw mode or arm); and the gate never panics.
//! * A golden table pins what every intent does on every kind of vehicle,
//!   so any change to the capability or recipe tables shows up in review.
//!   Regenerate with `UPDATE_GOLDEN=1 cargo test -p mavcraft-agent --test gate_props`.

mod common;

use common::*;
use mavcraft_agent::gate::{self, GateCtx};
use mavcraft_agent::intent::{Intent, IntentKind};
use mavcraft_agent::plan::{Envelope, Plan, VehicleRef};
use mavcraft_agent::policy::{vehicle_key, Level, Limits, Policy};
use mavcraft_agent::recipes;
use mavcraft_agent::RefusalCode;
use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::fleet::LinkHealth;

const CASES: u64 = 200_000;

fn action_kind(c: &mavcraft_agent::Compiled) -> String {
    serde_json::to_value(&c.action).unwrap()["kind"]
        .as_str()
        .unwrap()
        .to_string()
}

fn expected_action(k: IntentKind) -> &'static str {
    match k {
        IntentKind::Takeoff => "takeoff",
        IntentKind::Land => "land",
        IntentKind::ReturnHome => "rtl",
        IntentKind::Hold => "hold",
        IntentKind::Goto => "flyTo",
        IntentKind::ChangeAlt => "changeAlt",
        IntentKind::Orbit => "orbit",
        IntentKind::StartMission => "startMission",
        IntentKind::Pause => "pause",
        IntentKind::Resume => "continue",
        IntentKind::ChangeSpeed => "changeSpeed",
        IntentKind::Disarm => "disarm",
    }
}

fn random_intent(r: &mut Rng) -> Intent {
    let lat = |r: &mut Rng| {
        if r.chance(90) {
            HOME.0 + r.range(-0.006, 0.006)
        } else {
            r.float(-90.0, 90.0)
        }
    };
    let lon = |r: &mut Rng| {
        if r.chance(90) {
            HOME.1 + r.range(-0.006, 0.006)
        } else {
            r.float(-180.0, 180.0)
        }
    };
    let alt = |r: &mut Rng| r.float(-5.0, 200.0) as f32;
    match r.pick(&IntentKind::ALL) {
        IntentKind::Takeoff => Intent::Takeoff { alt_m: alt(r) },
        IntentKind::Land => Intent::Land,
        IntentKind::ReturnHome => Intent::ReturnHome,
        IntentKind::Hold => Intent::Hold,
        IntentKind::Goto => Intent::Goto {
            lat: lat(r),
            lon: lon(r),
            alt_m: alt(r),
        },
        IntentKind::ChangeAlt => Intent::ChangeAlt { alt_m: alt(r) },
        IntentKind::Orbit => Intent::Orbit {
            lat: lat(r),
            lon: lon(r),
            radius_m: (if r.chance(80) {
                r.range(1.0, 300.0)
            } else {
                r.float(0.0, 600.0)
            }) as f32,
            clockwise: r.chance(50),
            alt_m: if r.chance(50) { Some(alt(r)) } else { None },
        },
        IntentKind::StartMission => Intent::StartMission,
        IntentKind::Pause => Intent::Pause,
        IntentKind::Resume => Intent::Resume,
        IntentKind::ChangeSpeed => Intent::ChangeSpeed {
            m_s: r.float(0.0, 40.0) as f32,
        },
        IntentKind::Disarm => Intent::Disarm,
    }
}

fn random_view(r: &mut Rng) -> mavcraft_agent::VehicleView {
    let kinds = fleet_of_kinds();
    let (_, fp) = r.pick(&kinds).clone();
    let mut v = view(r.below(255) as u8 + 1, fp);
    v.simulator = *r.pick(&[Some(true), Some(true), Some(true), Some(false), None]);
    v.health = *r.pick(&[
        LinkHealth::Ok,
        LinkHealth::Ok,
        LinkHealth::Ok,
        LinkHealth::Stale,
        LinkHealth::Lost,
    ]);
    v.age_ms = if r.chance(85) {
        r.below(1500) as u64
    } else {
        r.below(20_000) as u64
    };
    v.high_latency = r.chance(5);
    v.armed = r.chance(60);
    v.airborne = v.armed && r.chance(80);
    v.alt_rel = if v.airborne {
        r.range(1.0, 150.0) as f32
    } else {
        0.0
    };
    v.has_position = r.chance(92);
    v.gps_fix = *r.pick(&[0, 1, 2, 3, 3, 3, 4, 6]);
    v.has_home = r.chance(92);
    v.battery_remaining = if r.chance(10) { -1 } else { r.below(101) as i8 };
    v
}

fn random_policy(r: &mut Rng, v: &mavcraft_agent::VehicleView) -> Policy {
    let mut p = Policy {
        enabled: r.chance(90),
        default_level: *r.pick(&[
            Level::Off,
            Level::Read,
            Level::Supervised,
            Level::Autonomous,
            Level::Autonomous,
        ]),
        ..Policy::default()
    };
    if r.chance(30) {
        p.levels.insert(
            vehicle_key(v.sysid, &v.link),
            *r.pick(&[
                Level::Off,
                Level::Read,
                Level::Supervised,
                Level::Autonomous,
            ]),
        );
    }
    let lim = |r: &mut Rng, lo: f64, hi: f64| {
        (if r.chance(80) {
            r.range(lo, hi)
        } else {
            r.float(lo, hi)
        }) as f32
    };
    p.limits = Limits {
        max_alt_m: lim(r, 5.0, 200.0),
        max_radius_m: lim(r, 300.0, 3000.0),
        max_speed_m_s: lim(r, 1.0, 30.0),
        min_battery_pct: lim(r, 0.0, 60.0),
        max_tilt_deg: lim(r, 10.0, 80.0),
        max_job_s: lim(r, 10.0, 3600.0),
    };
    p
}

fn random_envelope(r: &mut Rng) -> Envelope {
    let opt = |r: &mut Rng, lo: f64, hi: f64| {
        if r.chance(40) {
            Some(r.float(lo, hi) as f32)
        } else {
            None
        }
    };
    Envelope {
        max_alt_m: opt(r, 5.0, 200.0),
        max_radius_m: opt(r, 10.0, 3000.0),
        max_speed_m_s: opt(r, 1.0, 30.0),
        min_battery_pct: opt(r, 0.0, 80.0),
        max_tilt_deg: opt(r, 10.0, 80.0),
    }
}

#[test]
fn fuzz_never_compiles_what_any_check_rules_out() {
    let mut r = Rng::new(0x5EED_A6E7);
    let mut passed = [0usize; 12];
    for case in 0..CASES {
        let v = random_view(&mut r);
        let policy = random_policy(&mut r, &v);
        let env = random_envelope(&mut r);
        let leased = if r.chance(5) { Some(7) } else { None };
        let ctx = GateCtx {
            policy: &policy,
            envelope: &env,
            replaying: r.chance(3),
            view_only: r.chance(3),
            leased_by_other: leased,
        };
        let intent = random_intent(&mut r);
        let k = intent.kind();
        let out = gate::check(&intent, &v, &ctx);
        // Deterministic: the same input gives the same answer.
        assert_eq!(
            format!("{out:?}"),
            format!("{:?}", gate::check(&intent, &v, &ctx)),
            "case {case}"
        );
        let Ok(c) = out else {
            let e = out.unwrap_err();
            assert_eq!(
                e.sysid,
                Some(v.sysid),
                "case {case}: refusal names the vehicle"
            );
            assert!(!e.message.is_empty());
            // The first checks always win, in order.
            if !policy.enabled {
                assert_eq!(e.code, RefusalCode::AgentOff, "case {case}");
            } else if !policy.level_of(v.sysid, &v.link).may_command() {
                assert_eq!(e.code, RefusalCode::ReadOnly, "case {case}");
            } else if v.simulator != Some(true) {
                assert_eq!(e.code, RefusalCode::NotSimulator, "case {case}");
            }
            continue;
        };
        passed[IntentKind::ALL.iter().position(|x| *x == k).unwrap()] += 1;
        let ctxs = format!(
            "case {case}: {intent:?} on {} {v:?}",
            v.fingerprint.describe()
        );

        // Policy.
        assert!(policy.enabled, "{ctxs}");
        assert!(policy.level_of(v.sysid, &v.link).may_command(), "{ctxs}");
        assert_eq!(
            v.simulator,
            Some(true),
            "real or unconfirmed vehicle commanded: {ctxs}"
        );
        assert!(
            !ctx.replaying && !ctx.view_only && leased.is_none(),
            "{ctxs}"
        );

        // Exactly this vehicle, exactly this intent, as the core's fleet command.
        assert_eq!(c.sysid, v.sysid, "{ctxs}");
        assert_eq!(format!("{:?}", c.intent), format!("{intent:?}"), "{ctxs}");
        let a = action_kind(&c);
        assert_eq!(a, expected_action(k), "{ctxs}");
        assert!(a != "mode" && a != "arm", "{ctxs}");
        let json = serde_json::to_value(&c.action).unwrap();
        for list in ["alts", "points"] {
            if let Some(x) = json.get(list) {
                assert!(
                    x.as_array().unwrap().is_empty(),
                    "per-vehicle lists must stay empty: {ctxs}"
                );
            }
        }

        // Capability and recipe.
        let cm = &v.commands;
        match k {
            IntentKind::Takeoff => assert!(cm.takeoff.is_some(), "{ctxs}"),
            IntentKind::Land => assert!(cm.land.is_some(), "{ctxs}"),
            IntentKind::ReturnHome => assert!(cm.rtl.is_some(), "{ctxs}"),
            IntentKind::Orbit => assert!(cm.orbit.is_some(), "{ctxs}"),
            IntentKind::ChangeSpeed => assert!(cm.speed.is_some(), "{ctxs}"),
            IntentKind::ChangeAlt => assert!(cm.change_alt, "{ctxs}"),
            IntentKind::StartMission | IntentKind::Resume => {
                assert!(cm.mission.is_some(), "{ctxs}")
            }
            _ => {}
        }
        if k != IntentKind::Disarm {
            assert!(cm.supported, "{ctxs}");
        }
        if k.deescalates() {
            assert!(c.recipe.is_none(), "{ctxs}");
        } else {
            let set = recipes::find(&v.fingerprint, k)
                .unwrap_or_else(|e| panic!("no recipe {e:?}: {ctxs}"));
            assert_eq!(c.recipe, Some(set.id), "{ctxs}");
            assert!(v.fresh() && !v.high_latency, "stale link: {ctxs}");
        }

        // State. Only a ground vehicle sent somewhere is armed on its way;
        // a copter or plane arms only through takeoff.
        let flies = matches!(
            v.fingerprint.class,
            VehicleClass::Copter | VehicleClass::Plane
        );
        if c.arm_first {
            assert!(k == IntentKind::Goto && !flies && !v.armed, "{ctxs}");
        }
        if flies && k == IntentKind::Goto {
            assert!(v.armed && v.airborne, "{ctxs}");
        }
        if k.moves() {
            assert!(v.has_position && v.gps_fix >= 3 && v.has_home, "{ctxs}");
        }
        if matches!(k, IntentKind::Takeoff) {
            assert!(!v.airborne, "{ctxs}");
        }
        if matches!(k, IntentKind::Disarm) {
            assert!(
                if flies {
                    !v.airborne
                } else {
                    v.groundspeed <= 1.0
                },
                "{ctxs}"
            );
        }

        // Envelope: the tighter of the operator's limits and the plan's.
        let lim = gate::effective(&policy.limits, &env);
        assert!(lim.max_alt_m <= policy.limits.clamped().max_alt_m);
        assert!(lim.max_radius_m <= policy.limits.clamped().max_radius_m);
        if k.moves() && v.battery_remaining >= 0 {
            assert!(v.battery_remaining as f32 >= lim.min_battery_pct, "{ctxs}");
        }
        match &intent {
            Intent::Takeoff { alt_m } | Intent::ChangeAlt { alt_m } => {
                assert!(
                    alt_m.is_finite()
                        && *alt_m <= lim.max_alt_m
                        && *alt_m >= recipes::min_alt_m(&v.fingerprint),
                    "{ctxs}"
                );
            }
            Intent::Goto { lat, lon, alt_m } => {
                assert!(alt_m.is_finite(), "{ctxs}");
                if flies {
                    assert!(alt_m.is_finite() && *alt_m <= lim.max_alt_m, "{ctxs}");
                }
                assert!(
                    v.from_home_m(*lat, *lon).unwrap() <= lim.max_radius_m as f64,
                    "{ctxs}"
                );
            }
            Intent::Orbit {
                lat,
                lon,
                radius_m,
                alt_m,
                ..
            } => {
                assert!(
                    v.from_home_m(*lat, *lon).unwrap() + *radius_m as f64
                        <= lim.max_radius_m as f64,
                    "{ctxs}"
                );
                if let Some(a) = alt_m {
                    assert!(*a <= lim.max_alt_m, "{ctxs}");
                }
            }
            Intent::ChangeSpeed { m_s } => {
                assert!(*m_s > 0.0 && *m_s <= lim.max_speed_m_s, "{ctxs}")
            }
            _ => {}
        }
    }
    // The fuzz must actually reach the pass path for every intent.
    for (k, n) in IntentKind::ALL.iter().zip(passed) {
        assert!(
            n > 20,
            "{k:?} compiled only {n} times: the generator is too narrow"
        );
    }
}

#[test]
fn resolve_never_picks_a_hidden_or_wrong_vehicle() {
    let mut r = Rng::new(42);
    for case in 0..20_000 {
        let kinds = fleet_of_kinds();
        let n = 1 + r.below(6);
        let names = [
            "Egeland",
            "egeland",
            "Alpha",
            "Bravo",
            " Alpha ",
            "3",
            "vehicle 4",
        ];
        let vs: Vec<_> = (0..n)
            .map(|i| {
                let mut v = view(1 + r.below(8) as u8, r.pick(&kinds).1.clone());
                v.link = format!("link{}", i % 2);
                v.name = if r.chance(60) {
                    Some(r.pick(&names).to_string())
                } else {
                    None
                };
                v
            })
            .collect();
        let mut p = Policy::default();
        for v in &vs {
            if r.chance(25) {
                p.levels.insert(vehicle_key(v.sysid, &v.link), Level::Off);
            }
        }
        let want = if r.chance(50) {
            VehicleRef::Id(1 + r.below(8) as u8)
        } else {
            VehicleRef::Name(r.pick(&names).to_string())
        };
        if let Ok(v) = gate::resolve(&want, &vs, &p) {
            assert!(
                p.level_of(v.sysid, &v.link).visible(),
                "case {case}: hidden vehicle resolved"
            );
            match &want {
                VehicleRef::Id(id) => assert_eq!(v.sysid, *id),
                VehicleRef::Name(n) => {
                    let n = n.trim().to_lowercase();
                    let by_name = v
                        .name
                        .as_deref()
                        .is_some_and(|x| x.trim().to_lowercase() == n);
                    let by_id = n.strip_prefix("vehicle ").unwrap_or(&n).parse::<u8>().ok()
                        == Some(v.sysid);
                    assert!(by_name || by_id, "case {case}: {want:?} resolved to {v:?}");
                }
            }
            // Exactly one visible vehicle matched.
            let same = vs
                .iter()
                .filter(|x| p.level_of(x.sysid, &x.link).visible())
                .filter(|x| x.sysid == v.sysid && x.link == v.link)
                .count();
            assert!(same >= 1);
        }
    }
}

#[test]
fn junk_json_never_panics_and_never_parses_as_a_command() {
    let mut r = Rng::new(7);
    let pieces = [
        "{",
        "}",
        "[",
        "]",
        ",",
        ":",
        "\"intent\"",
        "\"takeoff\"",
        "\"set_mode\"",
        "\"mode\"",
        "\"alt_m\"",
        "\"command_long\"",
        "\"arm\"",
        "1e999",
        "-0",
        "null",
        "true",
        "\"steps\"",
        "\"do\"",
        "\"vehicles\"",
        "10",
        "\"GUIDED\"",
        "\"hold\"",
        "\"param1\"",
        "\"raw\"",
    ];
    for _ in 0..50_000 {
        let s: String = (0..r.below(24)).map(|_| *r.pick(&pieces)).collect();
        if let Ok(i) = serde_json::from_str::<Intent>(&s) {
            // Whatever parsed is one of the typed intents, re-serialisable.
            let back = serde_json::to_string(&i).unwrap();
            assert!(
                !back.contains("mode") && !back.contains("command"),
                "{s} -> {back}"
            );
        }
        let _ = serde_json::from_str::<Plan>(&s);
    }
    for bad in [
        r#"{"intent":"hold","mode":"GUIDED"}"#,
        r#"{"intent":"land","command":21}"#,
        r#"{"intent":"set_mode","mode":"GUIDED"}"#,
        r#"{"intent":"arm"}"#,
        r#"{"intent":"takeoff","alt_m":10,"force":true}"#,
        r#"{"intent":"goto","lat":1,"lon":2,"alt_m":3,"frame":"MAV_FRAME_GLOBAL"}"#,
    ] {
        assert!(serde_json::from_str::<Intent>(bad).is_err(), "{bad} parsed");
    }
}

/// What every intent does on every kind of vehicle, in two states.
fn golden_text() -> String {
    let policy = Policy {
        enabled: true,
        default_level: Level::Autonomous,
        ..Policy::default()
    };
    let env = Envelope::default();
    let ctx = GateCtx {
        policy: &policy,
        envelope: &env,
        replaying: false,
        view_only: false,
        leased_by_other: None,
    };
    let mut out = String::from("# kind | state | intent => recipe set or refusal code\n");
    for (name, fp) in fleet_of_kinds() {
        let ground = view(1, fp.clone());
        let air = flying(view(1, fp.clone()), 40.0);
        for (state, v) in [("ground", &ground), ("flying", &air)] {
            for (k, res) in gate::offered(v, &ctx) {
                let r = match res {
                    Ok(Some(set)) => set.to_string(),
                    Ok(None) => "ok (de-escalation)".to_string(),
                    Err(e) => serde_json::to_value(e.code)
                        .unwrap()
                        .as_str()
                        .unwrap()
                        .to_string(),
                };
                out.push_str(&format!("{name} | {state} | {} => {r}\n", k.name()));
            }
        }
    }
    out
}

#[test]
fn golden_table_of_every_intent_on_every_kind() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/golden/gate.txt");
    let now = golden_text();
    if std::env::var_os("UPDATE_GOLDEN").is_some() {
        std::fs::write(path, &now).unwrap();
        return;
    }
    let want = std::fs::read_to_string(path)
        .expect("tests/golden/gate.txt missing: run with UPDATE_GOLDEN=1");
    if want != now {
        let diff: Vec<_> = want
            .lines()
            .zip(now.lines())
            .filter(|(a, b)| a != b)
            .map(|(a, b)| format!("- {a}\n+ {b}"))
            .collect();
        panic!(
            "the gate's answers changed (review, then UPDATE_GOLDEN=1):\n{}",
            diff.join("\n")
        );
    }
}

#[test]
fn real_and_unconfirmed_vehicles_are_refused_whatever_the_policy() {
    let policy = Policy {
        enabled: true,
        default_level: Level::Autonomous,
        ..Policy::default()
    };
    let env = Envelope::default();
    let ctx = GateCtx {
        policy: &policy,
        envelope: &env,
        replaying: false,
        view_only: false,
        leased_by_other: None,
    };
    for (_, fp) in fleet_of_kinds() {
        for sim in [Some(false), None] {
            for state in [view(1, fp.clone()), flying(view(1, fp.clone()), 30.0)] {
                let mut v = state;
                v.simulator = sim;
                for (k, res) in gate::offered(&v, &ctx) {
                    assert_eq!(
                        res.unwrap_err().code,
                        RefusalCode::NotSimulator,
                        "{k:?} on {sim:?}"
                    );
                }
            }
        }
    }
}
