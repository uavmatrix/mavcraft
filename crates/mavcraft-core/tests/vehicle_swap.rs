//! Another vehicle behind the same id (a copter swapped for a plane on the
//! same radio, both SYSID 1; a board reflashed to PX4) gets its own
//! parameters, never the previous vehicle's.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};
use mavlink::dialects::ardupilotmega::{
    MavAutopilot, MavMessage, MavModeFlag, MavState, MavType, HEARTBEAT_DATA,
};
use mavlink::{MavConnection, MavHeader};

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

fn found_as(events: &Mutex<Vec<CoreEvent>>, class: VehicleClass) -> bool {
    events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::VehicleFound { class: c, .. } if *c == class))
}

#[test]
fn a_plane_after_a_copter_at_the_same_id_drops_the_copters_parameters() {
    let port = 15070;
    let events: Arc<Mutex<Vec<CoreEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.connect(&udp(port)).unwrap();
    let sim = Sim::start_with(&format!("udpout:127.0.0.1:{port}"), SimOptions::default()).unwrap();
    // The whole list: the sim sends it sorted, a few at a time.
    wait_until("the copter's parameters", Duration::from_secs(15), || {
        gcs.params_owner() == Some(1)
    });
    assert!(gcs.param("WPNAV_SPEED").is_some(), "copter parameter");
    drop(sim);
    sleep(Duration::from_millis(500));

    // The plane: same id, ArduPilot, fixed wing. It only sends HEARTBEATs,
    // so its parameter list stays empty: the copter's must be gone.
    let conn = mavlink::connect::<MavMessage>(&format!("udpout:127.0.0.1:{port}")).unwrap();
    let hb = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        custom_mode: 0,
        mavtype: MavType::MAV_TYPE_FIXED_WING,
        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
        base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
        system_status: MavState::MAV_STATE_STANDBY,
        mavlink_version: 3,
    });
    let header = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: 0,
    };
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(6)
        && !(found_as(&events, VehicleClass::Plane) && gcs.param("WPNAV_SPEED").is_none())
    {
        conn.send(&header, &hb).unwrap();
        sleep(Duration::from_millis(200));
    }
    assert!(
        found_as(&events, VehicleClass::Plane),
        "set up again as a plane"
    );
    assert_eq!(
        gcs.param("WPNAV_SPEED"),
        None,
        "the copter's parameters are dropped"
    );
}

#[test]
fn a_px4_board_after_ardupilot_at_the_same_id_loads_its_own_parameters() {
    let port = 15072;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&udp(port)).unwrap();
    let ap = Sim::start_with(&format!("udpout:127.0.0.1:{port}"), SimOptions::default()).unwrap();
    wait_until("ArduPilot parameters", Duration::from_secs(15), || {
        gcs.params_owner() == Some(1)
    });
    drop(ap);
    sleep(Duration::from_millis(500));
    let _px4 = Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            px4: true,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("PX4 parameters", Duration::from_secs(15), || {
        gcs.param("MAV_SYS_ID") == Some(1.0)
    });
    assert_eq!(
        gcs.param("SYSID_THISMAV"),
        None,
        "ArduPilot's parameters are gone"
    );
}

#[test]
fn a_vehicle_quiet_and_heard_again_gets_a_new_identity() {
    // Answers cached about a vehicle (is it a simulator?) are bound to its
    // identity: one that went quiet may come back as another vehicle.
    let port = 15077;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&udp(port)).unwrap();
    let conn = mavlink::connect::<MavMessage>(&format!("udpout:127.0.0.1:{port}")).unwrap();
    let hb = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        custom_mode: 0,
        mavtype: MavType::MAV_TYPE_QUADROTOR,
        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
        base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
        system_status: MavState::MAV_STATE_STANDBY,
        mavlink_version: 3,
    });
    let header = MavHeader {
        system_id: 7,
        component_id: 1,
        sequence: 0,
    };
    let beat = |n: usize| {
        for _ in 0..n {
            conn.send(&header, &hb).unwrap();
            sleep(Duration::from_millis(200));
        }
    };
    beat(3);
    wait_until("the vehicle", Duration::from_secs(5), || {
        gcs.fleet_identity(7).is_some()
    });
    beat(5);
    let first = gcs.fleet_identity(7).unwrap();
    beat(5);
    assert_eq!(
        gcs.fleet_identity(7).unwrap(),
        first,
        "steady heartbeats keep it"
    );
    sleep(Duration::from_millis(3200));
    beat(3);
    let after = gcs.fleet_identity(7).unwrap();
    assert_ne!(after, first, "a gap gives a new identity");
    assert_eq!(after.generation, first.generation, "same fleet entry");
}

/// A vehicle already sending when its link opens (a USB cable, a companion
/// computer) is heard at once. The app starts over on `LinkOpened`, so a
/// vehicle found just before it would be forgotten while it is connected.
#[test]
fn a_link_is_open_before_its_vehicle_is_found() {
    use std::io::Write;
    use std::net::TcpListener;

    let hb = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        custom_mode: 0,
        mavtype: MavType::MAV_TYPE_QUADROTOR,
        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
        base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
        system_status: MavState::MAV_STATE_STANDBY,
        mavlink_version: 3,
    });
    let mut frame = Vec::new();
    mavlink::write_v2_msg(
        &mut frame,
        MavHeader {
            system_id: 1,
            component_id: 1,
            sequence: 0,
        },
        &hb,
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("tcpout:127.0.0.1:{}", listener.local_addr().unwrap().port());
    std::thread::spawn(move || {
        for s in listener.incoming() {
            let (mut s, frame) = (s.unwrap(), frame.clone());
            std::thread::spawn(move || {
                while s.write_all(&frame).is_ok() {
                    sleep(Duration::from_millis(1));
                }
            });
        }
    });

    let events: Arc<Mutex<Vec<CoreEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        // Someone slow to take the news, as an app window can be.
        if matches!(e, CoreEvent::LinkOpened { .. }) {
            sleep(Duration::from_millis(100));
        }
        ev.lock().unwrap().push(e)
    }));
    let cfg = LinkConfig::parse(&url).unwrap();
    gcs.connect(&cfg).unwrap();
    wait_until("the vehicle", Duration::from_secs(5), || {
        found_as(&events, VehicleClass::Copter)
    });
    let events = events.lock().unwrap();
    let at = |f: fn(&CoreEvent) -> bool| events.iter().position(f).unwrap();
    assert!(
        at(|e| matches!(e, CoreEvent::LinkOpened { .. }))
            < at(|e| matches!(e, CoreEvent::VehicleFound { .. })),
        "found before its link was open"
    );
}
