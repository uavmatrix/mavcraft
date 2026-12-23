//! End-to-end tests of the PX4 support against the simulator's PX4 personality.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::Firmware;
use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL, FRAME_GLOBAL_RELATIVE_ALT};
use mavcraft_core::px4::{CalStep, Px4Cal};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::Sim;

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

fn setup(port: u16) -> (Sim, Gcs, Events) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let sim = Sim::start_px4(&format!("udpout:127.0.0.1:{port}")).unwrap();
    wait_until("vehicle", Duration::from_secs(5), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(30), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    (sim, gcs, events)
}

fn cal_steps(events: &Events) -> Vec<CalStep> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            CoreEvent::Px4Cal(s) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

fn cal_ended(events: &Events) -> bool {
    cal_steps(events).iter().any(|s| {
        matches!(
            s,
            CalStep::Done { .. } | CalStep::Failed { .. } | CalStep::Cancelled
        )
    })
}

#[test]
fn px4_params_modes_and_flight() {
    let (_sim, gcs, _events) = setup(14671);
    assert_eq!(gcs.firmware(), Firmware::Px4);
    let n = gcs.params().len();
    assert!(n > 1500, "only {n} params");
    assert_eq!(gcs.param("SYS_AUTOSTART"), Some(4001.0));
    // Integers travel bytewise; a negative one survives the round trip.
    assert_eq!(gcs.set_param("COM_FLTMODE6", -1.0).unwrap(), -1.0);
    assert_eq!(gcs.param("COM_FLTMODE6"), Some(-1.0));
    assert_eq!(gcs.set_param("RTL_RETURN_ALT", 42.5).unwrap(), 42.5);

    wait_until("stabilized", Duration::from_secs(3), || {
        gcs.telemetry().mode == "STABILIZED"
    });
    for m in ["POSCTL", "POSCTL_SLOW", "ALTCTL", "HOLD", "MANUAL"] {
        gcs.set_mode(m).unwrap_or_else(|e| panic!("{m}: {e}"));
        assert_eq!(gcs.telemetry().mode, m);
    }

    // Mission: the UI keeps home in slot 0; PX4 gets only the real items.
    let home = MissionItem {
        seq: 0,
        frame: FRAME_GLOBAL,
        command: cmd::NAV_WAYPOINT,
        current: false,
        autocontinue: true,
        param1: 0.0,
        param2: 0.0,
        param3: 0.0,
        param4: 0.0,
        x: 59.9118,
        y: 10.7509,
        z: 30.0,
    };
    let wp = |seq, x: f64| MissionItem {
        seq,
        frame: FRAME_GLOBAL_RELATIVE_ALT,
        x,
        z: 15.0,
        ..home.clone()
    };
    let plan = vec![home.clone(), wp(1, 59.9120), wp(2, 59.9122)];
    gcs.mission_upload(&plan).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), 3, "home is put back in slot 0");
    assert_eq!(back[1].z, 15.0);
    assert!((back[2].x - 59.9122).abs() < 1e-6);

    // Arm, take off with PX4's TAKEOFF mode, then it holds by itself.
    gcs.set_mode("POSCTL").unwrap();
    gcs.arm(true, false).unwrap();
    wait_until("armed", Duration::from_secs(3), || gcs.telemetry().armed);
    gcs.takeoff(6.0).unwrap();
    wait_until("takeoff mode", Duration::from_secs(3), || {
        gcs.telemetry().mode == "TAKEOFF"
    });
    wait_until("hold at 6 m", Duration::from_secs(15), || {
        let t = gcs.telemetry();
        t.mode == "HOLD" && (t.alt_rel - 6.0).abs() < 0.6
    });
    gcs.start_mission().unwrap();
    assert_eq!(gcs.telemetry().mode, "MISSION");
    // MISSION_CURRENT counts from PX4's first item; the UI index includes home.
    wait_until("first waypoint", Duration::from_secs(5), || {
        gcs.telemetry().wp_current >= 1
    });
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
}

#[test]
fn px4_calibration_protocol() {
    let (_sim, gcs, events) = setup(14672);

    gcs.px4_cal_start(Px4Cal::Gyro).unwrap();
    wait_until("gyro done", Duration::from_secs(10), || cal_ended(&events));
    let steps = cal_steps(&events);
    assert_eq!(
        steps.first(),
        Some(&CalStep::Started {
            sensor: "gyro".into()
        })
    );
    assert!(steps.iter().any(|s| matches!(s, CalStep::Progress { .. })));
    assert_eq!(
        steps.last(),
        Some(&CalStep::Done {
            sensor: "gyro".into()
        })
    );

    // Accelerometer: six sides, each detected and finished.
    events.lock().unwrap().clear();
    gcs.px4_cal_start(Px4Cal::Accel).unwrap();
    wait_until("accel done", Duration::from_secs(30), || cal_ended(&events));
    let steps = cal_steps(&events);
    let done: Vec<_> = steps
        .iter()
        .filter_map(|s| match s {
            CalStep::SideDone { side } => Some(side.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(done.len(), 6, "{steps:?}");
    assert!(steps
        .iter()
        .any(|s| matches!(s, CalStep::Pending { sides } if sides.len() == 6)));
    assert_eq!(
        steps.last(),
        Some(&CalStep::Done {
            sensor: "accel".into()
        })
    );
    // The new offsets are on the vehicle.
    gcs.fetch_params().unwrap();
    assert!(gcs.param("CAL_ACC0_XOFF").unwrap().abs() > 0.0);

    // Compass: cancel half way.
    events.lock().unwrap().clear();
    gcs.px4_cal_start(Px4Cal::Mag).unwrap();
    wait_until("mag side progress", Duration::from_secs(10), || {
        cal_steps(&events)
            .iter()
            .any(|s| matches!(s, CalStep::SideProgress { .. }))
    });
    gcs.px4_cal_cancel().unwrap();
    wait_until("cancelled", Duration::from_secs(3), || {
        cal_steps(&events).contains(&CalStep::Cancelled)
    });
}

#[test]
fn px4_actuators_and_airframe() {
    let (_sim, gcs, _events) = setup(14673);
    wait_until("servo outputs", Duration::from_secs(3), || {
        gcs.telemetry().servo.len() >= 4
    });
    // Motor 2 at 40 % for a second shows on its output.
    gcs.actuator_test(2, 0.4, 1.0).unwrap();
    wait_until("motor 2 spins", Duration::from_secs(2), || {
        gcs.telemetry().servo.get(1).copied().unwrap_or(0) > 1300
    });
    assert!(gcs.telemetry().servo[0] < 1100, "only motor 2 runs");
    gcs.actuator_test_stop(4).unwrap();
    wait_until("motor 2 stops", Duration::from_secs(2), || {
        gcs.telemetry().servo.get(1).copied().unwrap_or(2000) < 1100
    });
    // Out of range is refused before anything is sent.
    assert!(gcs.actuator_test(1, 1.5, 1.0).is_err());

    // Airframe: hexa X, PX4 loads its defaults on the reboot.
    gcs.px4_set_airframe(6001, true).unwrap();
    assert_eq!(gcs.param("SYS_AUTOSTART"), Some(6001.0));
    sleep(Duration::from_millis(300));
    gcs.fetch_params().unwrap();
    assert_eq!(gcs.param("SYS_AUTOCONFIG"), Some(0.0));
    assert_eq!(gcs.param("SYS_AUTOSTART"), Some(6001.0));
}
