//! Demo mode end to end: four simulators running the demo script on their own
//! links, as the app's Demo button starts them. The lead boots with real-looking
//! messages, holds its mission, and takes off on its own; a command from the
//! ground station takes it over.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions, TourRole};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out waiting for {what}");
}

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

#[test]
fn demo_swarm_boots_and_flies_itself() {
    let base = 14870;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[1, 2, 3, 4]);
    gcs.connect(&udp(base)).unwrap();
    let mut sims = Vec::new();
    for i in 0..4u16 {
        if i > 0 {
            gcs.add_link(&udp(base + i)).unwrap();
        }
        let role = if i == 0 {
            TourRole::Lead
        } else {
            TourRole::Wingman(i as u8)
        };
        let opts = SimOptions {
            sysid: i as u8 + 1,
            home: fleet_home(i as usize),
            px4: false,
            ..Default::default()
        };
        sims.push(Sim::start_tour(&format!("udpout:127.0.0.1:{}", base + i), opts, role).unwrap());
    }
    wait_until("four vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 4
    });
    // The first heartbeat heard claims the active slot, and that can be a
    // wingman's. The app's Demo button then hands it to the lead (see
    // `launch_fleet_on`); do the same here.
    gcs.set_active(1).unwrap();
    wait_until("the lead active", Duration::from_secs(5), || {
        gcs.target().0 == 1
    });

    // Boot messages and the GPS getting its fix.
    wait_until("boot banner", Duration::from_secs(5), || {
        gcs.status_messages()
            .iter()
            .any(|m| m.text == "ArduCopter V4.6.0 (demo)")
    });
    wait_until("pre-arm failure", Duration::from_secs(8), || {
        gcs.status_messages()
            .iter()
            .any(|m| m.text.starts_with("PreArm") && m.severity == 2)
    });
    assert!(gcs.telemetry().gps_fix < 3, "no fix yet at boot");

    // The demo mission is on board: home, takeoff, 4 waypoints, a loiter, RTL.
    let mission = gcs.mission_download().unwrap();
    assert_eq!(mission.len(), 8, "{mission:?}");

    // It arms and takes off on its own, after the GPS is fixed.
    wait_until("lead takes off", Duration::from_secs(40), || {
        let t = gcs.telemetry();
        t.armed && t.mode == "AUTO" && t.alt_rel > 2.0
    });
    assert!(gcs.telemetry().gps_fix >= 5, "RTK by takeoff");
    wait_until("mission messages", Duration::from_secs(5), || {
        gcs.status_messages()
            .iter()
            .any(|m| m.text == "Mission: 1 Takeoff")
    });

    // Taking over: Loiter from the ground station, and the script lets go.
    gcs.set_mode("LOITER").unwrap();
    wait_until("loiter", Duration::from_secs(5), || {
        gcs.telemetry().mode == "LOITER"
    });
    sleep(Duration::from_secs(3));
    assert_eq!(gcs.telemetry().mode, "LOITER", "the script stays out");

    // A wingman follows a few seconds behind.
    wait_until("wingman 1 armed", Duration::from_secs(15), || {
        gcs.fleet().iter().any(|v| v.sysid == 2 && v.armed)
    });
}
