//! Ring 1: the step monitor and default contracts, without a vehicle.

mod common;

use common::*;
use mavcraft_agent::intent::{Intent, IntentKind};
use mavcraft_agent::monitor::{StepMonitor, Verdict};
use mavcraft_agent::plan::{Expect, Never};
use mavcraft_agent::recipes;
use mavcraft_core::autopilot::{Firmware, Flavor, VehicleClass};

fn copter() -> mavcraft_agent::Fingerprint {
    fingerprint(
        Firmware::ArduPilot,
        Flavor::Stock,
        VehicleClass::Copter,
        QUAD,
        None,
        Some("4.6.2"),
    )
}

#[test]
fn a_breach_still_timing_keeps_the_step_open() {
    let v = flying(view(1, copter()), 20.0);
    let mut m = StepMonitor::new(
        vec![Expect::Armed { within_s: 5.0 }],
        vec![Never::AltAbove { alt_m: 30.0 }],
        &v,
    );
    let mut high = v.clone();
    high.alt_rel = 35.0;
    // Over the limit for less than the persistence time: not met, not yet a breach.
    assert_eq!(m.check(&high, 0.1), Verdict::Pending);
    assert!(matches!(m.check(&high, 0.7), Verdict::Breach { .. }));
    // Back under: met again.
    let mut m = StepMonitor::new(vec![], vec![Never::AltAbove { alt_m: 30.0 }], &v);
    assert_eq!(m.check(&high, 0.1), Verdict::Pending);
    assert_eq!(m.check(&v, 0.2), Verdict::Met);
}

#[test]
fn a_mission_complete_left_from_the_last_mission_is_not_this_one_ending() {
    let mut v = flying(view(1, copter()), 20.0);
    v.mission_state = 5;
    let mut m = StepMonitor::new(vec![Expect::MissionDone { within_s: 600.0 }], vec![], &v);
    assert_eq!(m.check(&v, 1.0), Verdict::Pending, "stale complete");
    let mut running = v.clone();
    running.mission_state = 3;
    assert_eq!(m.check(&running, 2.0), Verdict::Pending);
    assert_eq!(m.check(&v, 3.0), Verdict::Met, "complete after running");
    // Without a mission state at all, landing and disarming ends it.
    let mut m = StepMonitor::new(vec![Expect::MissionDone { within_s: 600.0 }], vec![], &v);
    let mut down = view(1, copter());
    down.mission_state = 5;
    assert_eq!(m.check(&down, 4.0), Verdict::Met);
}

#[test]
fn a_copter_return_waits_for_the_landing_and_a_rover_for_home() {
    let fp = copter();
    let e = recipes::default_expect(&fp, &Intent::ReturnHome, 400.0, 30.0, Some(HOME));
    assert!(matches!(e.as_slice(), [Expect::Landed { .. }]), "{e:?}");
    let rover = fingerprint(
        Firmware::ArduPilot,
        Flavor::Stock,
        VehicleClass::Rover,
        GROUND_ROVER,
        None,
        Some("4.6.2"),
    );
    let e = recipes::default_expect(&rover, &Intent::ReturnHome, 50.0, 0.0, Some(HOME));
    assert!(matches!(e.as_slice(), [Expect::Reach { .. }]), "{e:?}");
    let plane = fingerprint(
        Firmware::ArduPilot,
        Flavor::Stock,
        VehicleClass::Plane,
        FIXED_WING,
        None,
        Some("4.6.2"),
    );
    assert!(recipes::default_expect(&plane, &Intent::ReturnHome, 50.0, 0.0, Some(HOME)).is_empty());
}

#[test]
fn a_traditional_helicopter_has_no_proven_recipe() {
    let heli = fingerprint(
        Firmware::ArduPilot,
        Flavor::Stock,
        VehicleClass::Copter,
        HELI,
        None,
        Some("4.6.2"),
    );
    assert!(recipes::find(&heli, IntentKind::Takeoff).is_err());
    assert!(recipes::find(&copter(), IntentKind::Takeoff).is_ok());
}
