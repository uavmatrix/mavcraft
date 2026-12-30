//! Follow-me against a simulated copter: it follows until another command
//! reaches it, and is not pulled back then. The real-autopilot check is
//! `ardupilot_sitl_follow.rs`.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetVehicle};
use mavcraft_core::follow::{Placement, Settings, State, StopReason};
use mavcraft_core::ground::{DevicePosition, Source};
use mavcraft_core::{geo, Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};

const PORT: u16 = 14985;

/// Wait for `f`, reporting our position (standing still) all the while.
fn wait_until(gcs: &Gcs, what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        let (lat, lon, _) = fleet_home(0);
        gcs.ground_push(DevicePosition {
            lat,
            lon,
            alt_msl: None,
            accuracy: Some(3.0),
            speed: Some(0.0),
            course: None,
        });
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out waiting for {what}");
}

fn near() -> Settings {
    Settings {
        placement: Placement::Behind,
        distance: 20.0,
        height: 10.0,
        ..Default::default()
    }
}

fn copter(gcs: &Gcs) -> FleetVehicle {
    gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap()
}

#[test]
fn a_command_that_keeps_the_mode_ends_following() {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[1]);
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: PORT,
    })
    .unwrap();
    let home = fleet_home(0);
    let _sim = Sim::start_with(
        &format!("udpout:127.0.0.1:{PORT}"),
        SimOptions {
            sysid: 1,
            home,
            px4: false,
            ..Default::default()
        },
    )
    .unwrap();
    gcs.ground_source(Some(Source::Device));
    let secs = Duration::from_secs;
    wait_until(&gcs, "the copter", secs(5), || gcs.fleet().len() == 1);
    gcs.fleet_run(FleetAction::Arm, vec![1]).unwrap();
    wait_until(&gcs, "armed", secs(10), || copter(&gcs).armed);
    let up = FleetAction::Takeoff {
        alt: 10.0,
        alts: Vec::new(),
    };
    gcs.fleet_run(up, vec![1]).unwrap();
    wait_until(&gcs, "airborne", secs(30), || copter(&gcs).alt_rel > 9.0);

    gcs.follow_start(1, near()).unwrap();
    let from_me = || geo::distance(copter(&gcs).lat, copter(&gcs).lon, home.0, home.1);
    wait_until(&gcs, "in place", secs(30), || {
        gcs.follow_status().state == State::Following && (from_me() - 20.0).abs() < 2.0
    });

    // Camera and speed commands leave it following.
    gcs.fleet_run(FleetAction::TriggerCamera, vec![1]).unwrap();
    let t = Instant::now();
    wait_until(&gcs, "a second", secs(5), || t.elapsed() > secs(1));
    assert_eq!(gcs.follow_status().state, State::Following);

    // Fly to stays in Guided, so there is no mode change to notice.
    let (lat, lon) = geo::offset(home.0, home.1, 0.0, 80.0);
    let go = FleetAction::FlyTo {
        lat,
        lon,
        alt: 10.0,
        points: Vec::new(),
    };
    gcs.fleet_run(go, vec![1]).unwrap();
    wait_until(&gcs, "there", secs(40), || {
        geo::distance(copter(&gcs).lat, copter(&gcs).lon, lat, lon) < 3.0
    });
    assert_eq!(
        gcs.follow_status().state,
        State::Stopped(StopReason::OtherCommand {
            command: "flyTo".into()
        })
    );

    // A mode picked for the fleet is named, as one picked by the pilot is.
    gcs.follow_start(1, near()).unwrap();
    wait_until(&gcs, "following again", secs(5), || {
        gcs.follow_status().state == State::Following
    });
    let mode = FleetAction::Mode {
        mode: "LOITER".into(),
    };
    gcs.fleet_run(mode, vec![1]).unwrap();
    wait_until(&gcs, "stopped by the mode", secs(6), || {
        gcs.follow_status().state != State::Following
    });
    assert_eq!(
        gcs.follow_status().state,
        State::Stopped(StopReason::ModeChanged {
            mode: "LOITER".into()
        })
    );
}
