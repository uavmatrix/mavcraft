//! The proximity radar against the simulator's lidar: a hangar wall 11 m
//! north of home and two trees, reported like ArduPilot reports its
//! proximity sensor (eight DISTANCE_SENSOR sectors).

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::proximity::{AvoidState, Behaviour, Source};
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::Sim;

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

#[test]
fn radar_shows_the_simulated_lidar() {
    let port = 14693;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let _sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    gcs.fetch_params().unwrap();

    // The sim's nose points about 34°: the wall (north) is ahead-left.
    // Wait for the heading too, so the north sector is the right one.
    let north_wall = |gcs: &Gcs| {
        let v = gcs.proximity();
        let hdg = gcs.telemetry().heading;
        if v.sectors.len() != 8 || hdg == 0.0 {
            return None;
        }
        let north = ((360.0 - hdg) / 45.0).round() as usize % 8;
        v.sectors[north].distance
    };
    // Heading now comes from ATTITUDE, which can arrive before the first
    // SYS_STATUS and the parameters: wait for sensor health and PRX_TYPE too.
    wait_until("the wall to the north", Duration::from_secs(5), || {
        let p = gcs.proximity();
        north_wall(&gcs).is_some_and(|d| (10.4..11.5).contains(&d))
            && p.sensor_healthy.is_some()
            && p.avoidance.sensor_configured.is_some()
    });
    let v = gcs.proximity();
    assert_eq!(v.source, Some(Source::DistanceSensor));
    assert!(v.sectors.iter().all(|s| s.known));
    assert_eq!(v.max_distance, 20.0);
    // The wall (it can span two sectors) and two trees; the rest is clear.
    let seen = v.sectors.iter().filter(|s| s.distance.is_some()).count();
    assert!((3..=4).contains(&seen), "{:?}", v.sectors);
    assert!(v.closest.as_ref().is_some_and(|c| c.distance < 10.0));
    assert_eq!(v.sensor_healthy, Some(true));
    let a = v.avoidance;
    assert!(a.supported && a.enabled);
    assert_eq!(a.margin, Some(2.0));
    assert_eq!(a.behaviour, Behaviour::Slide);
    assert_eq!(a.sensor_configured, Some(true));
    assert_eq!(a.state, AvoidState::Clear);

    // Avoidance turned off on the vehicle (fence only).
    gcs.set_param("AVOID_ENABLE", 1.0).unwrap();
    assert_eq!(gcs.proximity().avoidance.state, AvoidState::Off);
    gcs.disconnect();
}
