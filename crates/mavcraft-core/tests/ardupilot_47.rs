//! ArduPilot 4.7 renamed many parameters (RTL_ALT in cm is RTL_ALT_M in m,
//! SYSID_THISMAV is MAV_SYSID, ARMING_CHECK is ARMING_SKIPCHK with inverted
//! bits...). Code asks by either name and gets the value in that name's unit,
//! on a 4.6 or a 4.7 vehicle. These run against the simulator showing 4.7
//! names; `sitl.yml` runs the SITL tests against real Copter 4.7 too.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};

type Events = Arc<Mutex<Vec<CoreEvent>>>;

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

fn sim47(port: u16, sysid: u8, index: usize) -> Sim {
    Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid,
            home: fleet_home(index),
            ardupilot_47: true,
            ..Default::default()
        },
    )
    .unwrap()
}

fn gcs() -> (Gcs, Events) {
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    (
        Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e))),
        events,
    )
}

#[test]
fn old_and_new_names_on_a_47_vehicle() {
    let (gcs, events) = gcs();
    gcs.connect(&udp(14910)).unwrap();
    let _sim = sim47(14910, 1, 0);
    wait_until("params", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    let names: Vec<String> = gcs.params().into_iter().map(|p| p.name).collect();
    assert!(names.iter().any(|n| n == "RTL_ALT_M"));
    assert!(!names.iter().any(|n| n == "RTL_ALT" || n == "SYSID_THISMAV"));

    // Reads: the 4.6 name in its old unit, the 4.7 name as the vehicle has it.
    assert_eq!(gcs.param("RTL_ALT_M"), Some(15.0));
    assert_eq!(gcs.param("RTL_ALT"), Some(1500.0));
    assert_eq!(gcs.param("SYSID_THISMAV"), Some(1.0));
    assert_eq!(gcs.param("SYSID_MYGCS"), Some(255.0));
    assert_eq!(gcs.param("ARMING_SKIPCHK"), Some(0.0));
    assert_eq!(gcs.param("ARMING_CHECK"), Some(1.0));
    let wp = gcs.param("WPNAV_SPEED").unwrap();
    assert!((wp - gcs.param("WP_SPD").unwrap() * 100.0).abs() < 1e-3);

    // Writes under the old name land on the new one, converted.
    assert_eq!(gcs.set_param("RTL_ALT", 2500.0).unwrap(), 2500.0);
    assert_eq!(gcs.param("RTL_ALT_M"), Some(25.0));
    assert_eq!(gcs.set_param("RTL_ALT_M", 30.0).unwrap(), 30.0);
    assert_eq!(gcs.param("RTL_ALT"), Some(3000.0));
    let v = gcs.set_param("RTL_ALT_M", 15.1).unwrap();
    assert!((v - 15.1).abs() < 1e-4, "{v}");

    // Arming checks off and on again, through the inverted 4.7 bitmask.
    assert_eq!(gcs.set_param("ARMING_CHECK", 0.0).unwrap(), 0.0);
    assert_eq!(gcs.param("ARMING_SKIPCHK"), Some(-1.0));
    assert_eq!(gcs.set_param("ARMING_CHECK", 1.0).unwrap(), 1.0);
    assert_eq!(gcs.param("ARMING_SKIPCHK"), Some(0.0));
}

#[test]
fn fleet_return_altitude_on_47_vehicles() {
    let (gcs, events) = gcs();
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(14912)).unwrap();
    gcs.add_link(&udp(14913)).unwrap();
    let _sims = [sim47(14912, 1, 0), sim47(14913, 2, 1)];
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    gcs.fleet_run(FleetAction::Arm, vec![1, 2]).unwrap();
    wait_until("armed", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.armed)
    });
    gcs.fleet_run(
        FleetAction::Takeoff {
            alt: 10.0,
            alts: vec![(1, 10.0), (2, 12.0)],
        },
        vec![1, 2],
    )
    .unwrap();
    wait_until("airborne", Duration::from_secs(20), || {
        gcs.fleet().iter().all(|v| v.airborne)
    });

    let job = gcs
        .fleet_run(
            FleetAction::Rtl {
                alts: vec![(1, 20.0), (2, 25.0)],
            },
            vec![1, 2],
        )
        .unwrap();
    // Each vehicle reports the return altitude set under its 4.7 name, in metres.
    let steps = || -> BTreeMap<u8, (String, f64)> {
        events
            .lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                CoreEvent::FleetJob(j) if j.job == job => match &j.step {
                    FleetStep::Param { name, to, .. } => Some((j.sysid, (name.clone(), *to))),
                    _ => None,
                },
                _ => None,
            })
            .collect()
    };
    wait_until("return altitudes", Duration::from_secs(15), || {
        steps().len() == 2
    });
    let s = steps();
    assert_eq!(s[&1], ("RTL_ALT_M".to_string(), 20.0));
    assert_eq!(s[&2], ("RTL_ALT_M".to_string(), 25.0));
    wait_until("RTL", Duration::from_secs(5), || {
        gcs.fleet().iter().all(|v| v.mode == "RTL")
    });
}
