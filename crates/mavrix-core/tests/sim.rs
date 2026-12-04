//! End-to-end tests of the core against the built-in simulator.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavrix_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use mavrix_core::{CoreEvent, Gcs, LinkConfig};
use mavrix_sim::Sim;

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

fn setup(port: u16, tcp: bool) -> (Sim, Gcs, Arc<Mutex<Vec<CoreEvent>>>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    let sim = if tcp {
        // tcpin blocks until the GCS connects, so start it on its own thread.
        let h = std::thread::spawn(move || Sim::start(&format!("tcpin:127.0.0.1:{port}")).unwrap());
        let t = Instant::now();
        while gcs
            .connect(&LinkConfig::Tcp {
                host: "127.0.0.1".into(),
                port,
            })
            .is_err()
        {
            assert!(t.elapsed() < Duration::from_secs(5), "tcp connect");
            sleep(Duration::from_millis(50));
        }
        h.join().unwrap()
    } else {
        gcs.connect(&LinkConfig::Udp {
            bind: "127.0.0.1".into(),
            port,
        })
        .unwrap();
        Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap()
    };
    wait_until("vehicle", Duration::from_secs(5), || gcs.target().0 == 1);
    (sim, gcs, events)
}

#[test]
fn udp_full_flight() {
    let (_sim, gcs, events) = setup(14651, false);
    // Params are fetched automatically after the vehicle shows up.
    wait_until("params", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    let n = gcs.params().len();
    assert!(n > 300, "only {n} params");
    assert_eq!(gcs.param("RTL_ALT"), Some(1500.0));
    assert_eq!(gcs.set_param("RTL_ALT", 2000.0).unwrap(), 2000.0);
    assert_eq!(gcs.param("RTL_ALT"), Some(2000.0));

    // Home and position arrive in the 1 Hz status burst, which can come after the params.
    wait_until("home", Duration::from_secs(5), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    let t = gcs.telemetry();
    assert_eq!(t.mode, "STABILIZE");

    // Mission round trip.
    let home = MissionItem {
        frame: FRAME_GLOBAL,
        ..MissionItem::waypoint(0, t.home_lat, t.home_lon, 0.0)
    };
    let mut items = vec![
        home,
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, 0.0, 0.0, 15.0)
        },
        MissionItem::waypoint(2, t.home_lat + 0.0003, t.home_lon, 15.0),
        MissionItem::waypoint(3, t.home_lat + 0.0003, t.home_lon + 0.0005, 20.0),
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            ..MissionItem::waypoint(4, 0.0, 0.0, 0.0)
        },
    ];
    mavrix_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), 5);
    assert_eq!(back[1].command, cmd::NAV_TAKEOFF);
    assert!((back[3].y - items[3].y).abs() < 1e-6);

    // Fly it: arm in GUIDED, take off, then AUTO.
    gcs.set_mode("GUIDED").unwrap();
    gcs.arm(true, false).unwrap();
    wait_until("armed", Duration::from_secs(3), || gcs.telemetry().armed);
    gcs.takeoff(10.0).unwrap();
    wait_until("climb", Duration::from_secs(15), || {
        gcs.telemetry().alt_rel > 5.0
    });
    gcs.start_mission().unwrap();
    wait_until("waypoint 3", Duration::from_secs(40), || {
        gcs.telemetry().wp_current >= 3
    });
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    let msgs = gcs.status_messages();
    assert!(msgs.iter().any(|m| m.text.contains("Arming")), "{msgs:?}");
    gcs.disconnect();
    assert!(!gcs.is_connected());
}

#[test]
fn tcp_connect_and_modes() {
    let (_sim, gcs, _events) = setup(15761, true);
    wait_until("heartbeat", Duration::from_secs(3), || {
        gcs.telemetry().mode == "STABILIZE"
    });
    assert!(gcs.available_modes().iter().any(|m| m.name == "LOITER"));
    gcs.set_mode("LOITER").unwrap();
    assert!(gcs.set_mode("NOPE").is_err());
    // Mission clear then download returns only home.
    gcs.mission_clear().unwrap();
    assert_eq!(gcs.mission_download().unwrap().len(), 1);
    // Rejected arm in AUTO-less mode is fine; arming in LOITER works.
    gcs.arm(true, false).unwrap();
    gcs.arm(false, false).unwrap();
    gcs.disconnect();
}

#[test]
fn reconnect_same_udp_port() {
    let (_sim, gcs, _events) = setup(14652, false);
    gcs.disconnect();
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: 14652,
    })
    .unwrap();
    wait_until("vehicle again", Duration::from_secs(5), || {
        gcs.target().0 == 1
    });
}

#[test]
fn autodetect_finds_udp_vehicle() {
    // A vehicle sending to the standard GCS port is found without configuration.
    let _sim = Sim::start("udpout:127.0.0.1:14550").unwrap();
    let found = mavrix_core::detect::autodetect(Duration::from_secs(4));
    let found = found.expect("vehicle found");
    assert_eq!(found.link.to_url(), "udpin:0.0.0.0:14550");
    assert_eq!(found.peer, Some("127.0.0.1".parse().unwrap()));
}
