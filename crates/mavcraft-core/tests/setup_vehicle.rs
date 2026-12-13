//! Setup, Parameters and Tools act on one drone: the one the operator picked.
//! A bound handle (`Gcs::for_vehicle`) never sends to another drone, and the
//! active vehicle can't change while a calibration or motor test holds it.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::calibration::AccelCal;
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

fn sim(port: u16, sysid: u8, index: usize) -> Sim {
    Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid,
            home: fleet_home(index),
            px4: false,
            ..Default::default()
        },
    )
    .unwrap()
}

/// Two simulators on two links, both paired, vehicle 1 active with its parameters loaded.
fn fleet2(base: u16) -> (Vec<Sim>, Gcs) {
    let events: Arc<Mutex<Vec<CoreEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(base)).unwrap();
    gcs.add_link(&udp(base + 1)).unwrap();
    let sims = vec![sim(base, 1, 0), sim(base + 1, 2, 1)];
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    wait_until("an active vehicle", Duration::from_secs(5), || {
        gcs.target().0 != 0
    });
    if gcs.target().0 != 1 {
        gcs.set_active(1).unwrap();
    }
    wait_until("params of 1", Duration::from_secs(10), || {
        gcs.param("SYSID_THISMAV") == Some(1.0)
    });
    (sims, gcs)
}

fn params_of(gcs: &Gcs, sysid: u8) {
    gcs.set_active(sysid).unwrap();
    wait_until("params", Duration::from_secs(10), || {
        gcs.param("SYSID_THISMAV") == Some(sysid as f64)
    });
}

#[test]
fn a_write_meant_for_one_drone_never_reaches_another() {
    let (_sims, gcs) = fleet2(14930);
    params_of(&gcs, 2);
    let before2 = gcs.param("RTL_ALT").unwrap();

    // The page showed drone 1; drone 2 became active before Write was pressed.
    let for1 = gcs.for_vehicle(Some(1));
    assert!(matches!(
        for1.set_param("RTL_ALT", 4321.0),
        Err(Error::WrongVehicle(1))
    ));
    assert!(matches!(
        for1.set_params(&[("RTL_ALT".into(), 4321.0)]),
        Err(Error::WrongVehicle(1))
    ));
    assert!(matches!(
        for1.accel_cal_start(AccelCal::Full),
        Err(Error::WrongVehicle(1))
    ));
    assert!(matches!(
        for1.accel_cal_next(1),
        Err(Error::WrongVehicle(1))
    ));
    assert!(matches!(
        for1.motor_test(1, 5.0, 1.0, 1),
        Err(Error::WrongVehicle(1))
    ));
    assert!(matches!(
        for1.mag_cal_start(0, true),
        Err(Error::WrongVehicle(1))
    ));
    assert!(matches!(for1.reboot(), Err(Error::WrongVehicle(1))));

    // Drone 2 kept its value.
    sleep(Duration::from_millis(500));
    assert_eq!(gcs.param("RTL_ALT"), Some(before2));

    // Bound to the active drone, the same write goes through.
    let for2 = gcs.for_vehicle(Some(2));
    assert_eq!(for2.set_param("RTL_ALT", 2500.0).unwrap(), 2500.0);
    // And drone 1 still has its own value.
    params_of(&gcs, 1);
    assert_ne!(gcs.param("RTL_ALT"), Some(2500.0));
    // An unbound handle (no vehicle picked) behaves as before.
    assert!(gcs.for_vehicle(None).expected_vehicle().is_none());
    assert!(gcs.for_vehicle(Some(0)).expected_vehicle().is_none());
}

#[test]
fn a_locked_drone_stays_active_until_released() {
    let (_sims, gcs) = fleet2(14935);
    // Only the active drone can be locked.
    assert!(matches!(
        gcs.lock_active(2, "accel", "w1"),
        Err(Error::WrongVehicle(2))
    ));
    gcs.lock_active(1, "accel", "w1").unwrap();
    assert_eq!(
        gcs.active_lock().map(|l| (l.sysid, l.what)),
        Some((1, "accel".to_string()))
    );
    match gcs.set_active(2) {
        Err(Error::ActiveLocked(1, what)) => assert_eq!(what, "accel"),
        other => panic!("switch while locked: {other:?}"),
    }
    assert_eq!(gcs.target().0, 1);
    // Renewing is fine; switching to itself is a no-op.
    gcs.lock_active(1, "accel", "w1").unwrap();
    gcs.set_active(1).unwrap();
    // Releasing someone else's lock does nothing.
    gcs.unlock_active(2, "w1");
    assert!(gcs.set_active(2).is_err());
    gcs.unlock_active(1, "w1");
    assert!(gcs.active_lock().is_none());
    gcs.set_active(2).unwrap();
    assert_eq!(gcs.target().0, 2);
}

#[test]
fn an_unrenewed_lock_lapses() {
    let (_sims, gcs) = fleet2(14940);
    gcs.lock_active(1, "motorTest", "w1").unwrap();
    assert!(gcs.set_active(2).is_err());
    // The window that held it closed: the lease runs out.
    sleep(Duration::from_millis(6300));
    assert!(gcs.active_lock().is_none());
    gcs.set_active(2).unwrap();
}

#[test]
fn a_locked_drone_that_leaves_hands_over_to_no_one() {
    let (_sims, gcs) = fleet2(14945);
    gcs.lock_active(1, "accel", "w1").unwrap();
    // It left the fleet mid-calibration (forgotten here; a lost link ends the same way).
    gcs.fleet_forget(1).unwrap();
    wait_until("left", Duration::from_secs(3), || gcs.fleet().len() == 1);
    sleep(Duration::from_millis(300));
    // Nothing meant for drone 1 can now go to drone 2.
    assert_eq!(gcs.target().0, 0);
    assert!(gcs.active_lock().is_none());
    assert!(gcs.for_vehicle(Some(1)).accel_cal_next(2).is_err());
    // Picking drone 2 by hand works.
    gcs.set_active(2).unwrap();
}

#[test]
fn each_window_holds_its_own_lease() {
    let (_sims, gcs) = fleet2(14950);
    gcs.lock_active(1, "radio", "main:radio").unwrap();
    gcs.lock_active(1, "motorTest", "page-setup-motors:motorTest")
        .unwrap();
    // One window lets go: the other still holds the drone.
    gcs.unlock_active(1, "page-setup-motors:motorTest");
    assert!(matches!(gcs.set_active(2), Err(Error::ActiveLocked(1, _))));
    // Someone else's name releases nothing.
    gcs.unlock_active(1, "page-setup-motors:motorTest");
    assert!(gcs.set_active(2).is_err());
    gcs.unlock_active(1, "main:radio");
    gcs.set_active(2).unwrap();
}

#[test]
fn a_drone_that_stopped_answering_cant_be_held() {
    let (mut sims, gcs) = fleet2(14955);
    gcs.lock_active(1, "radio", "w1").unwrap();
    // Drone 1 goes quiet (link lost): renewing fails, so the UI's loss handling runs.
    drop(sims.remove(0));
    wait_until("renewal refused", Duration::from_secs(15), || {
        gcs.lock_active(1, "radio", "w1").is_err()
    });
}
