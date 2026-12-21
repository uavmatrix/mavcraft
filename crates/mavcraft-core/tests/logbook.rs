//! The flight logbook against two simulated copters: each is asked for its
//! flight controller serial (AUTOPILOT_VERSION) and gets its own aircraft,
//! both flights (arm, take off, land, disarm) are logged for the pilot with
//! sensible numbers and saved to the file; a simulator's link is logged as
//! simulated, and an arming without a take-off is not a flight.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::FleetAction;
use mavcraft_core::logbook::{Data, EndReason, Op};
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::{fleet_home, Sim, SimOptions};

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

#[test]
fn flights_are_logged_per_aircraft_and_pilot() {
    let dir = std::env::temp_dir().join(format!("mavcraft-logbook-it-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("logbook.json");

    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.open_logbook(path.clone());
    gcs.logbook_apply(Op::SetPilot {
        name: "Test Pilot".into(),
    })
    .unwrap();
    gcs.pair_trusted(&[1, 2]);
    let (a, b) = (14870, 14871);
    // The second vehicle comes from a simulator the app started (demo).
    gcs.mark_sim_link(&udp(b).to_url());
    gcs.connect(&udp(a)).unwrap();
    gcs.add_link(&udp(b)).unwrap();
    let _sims = [sim(a, 1, 0), sim(b, 2, 1)];
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    // The demo's vehicle is on a simulator link, the other is real; neither
    // is pinned.
    let on = |sys: u8| {
        gcs.fleet()
            .iter()
            .find(|v| v.sysid == sys)
            .map(|v| (v.sim, v.on_sim_link))
    };
    assert_eq!(on(1), Some((false, false)));
    assert_eq!(on(2), Some((false, true)));

    // Each is asked for AUTOPILOT_VERSION and keyed by its serial (uid2,
    // ArduPilot style); the simulator's by system id.
    wait_until("serials", Duration::from_secs(10), || {
        gcs.logbook()
            .fleet
            .get(&1)
            .is_some_and(|k| k.starts_with("fc:"))
    });
    let keys = gcs.logbook().fleet;
    assert_eq!(keys[&1], "fc:4d4353494d01002a10203040");
    assert_eq!(keys[&2], "sim:ardupilot/copter/2");

    // Arm without taking off, then disarm: not a flight.
    gcs.fleet_run(FleetAction::Arm, vec![1]).unwrap();
    wait_until("armed", Duration::from_secs(10), || {
        gcs.fleet().iter().any(|v| v.sysid == 1 && v.armed)
    });
    sleep(Duration::from_secs(2));
    gcs.fleet_run(FleetAction::Disarm, vec![1]).unwrap();
    wait_until("disarmed", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| !v.armed)
    });
    sleep(Duration::from_secs(1));
    assert!(gcs.logbook().data.flights.is_empty());

    // Fly both: take off to 10 m, hover, land; they disarm on the ground.
    gcs.fleet_run(FleetAction::Arm, vec![1, 2]).unwrap();
    wait_until("both armed", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.armed)
    });
    gcs.fleet_run(
        FleetAction::Takeoff {
            alt: 10.0,
            alts: vec![(1, 10.0), (2, 10.0)],
        },
        vec![1, 2],
    )
    .unwrap();
    wait_until("airborne", Duration::from_secs(20), || {
        gcs.fleet().iter().all(|v| v.alt_rel > 8.0)
    });
    // In flight: the logbook shows them flying.
    wait_until("flying", Duration::from_secs(5), || {
        gcs.logbook().flying.len() == 2
    });
    sleep(Duration::from_secs(6));
    gcs.fleet_run(FleetAction::Land, vec![1, 2]).unwrap();
    wait_until("landed and disarmed", Duration::from_secs(60), || {
        gcs.fleet().iter().all(|v| !v.armed)
    });
    wait_until("two flights", Duration::from_secs(5), || {
        gcs.logbook().data.flights.len() == 2
    });

    let view = gcs.logbook();
    for f in &view.data.flights {
        assert_eq!(f.pilot, "Test Pilot");
        assert!(f.air_s > 8.0 && f.air_s < 90.0, "{f:?}");
        assert!(f.max_alt_m > 8.0 && f.max_alt_m < 15.0, "{f:?}");
        assert!(
            f.takeoff_ms >= f.arm_ms && f.landing_ms <= f.disarm_ms,
            "{f:?}"
        );
        assert!(f.takeoff.is_some() && f.landing.is_some());
        assert!(view.light.contains_key(&f.id));
    }
    let real = view.data.flights.iter().find(|f| f.sysid == 1).unwrap();
    let simulated = view.data.flights.iter().find(|f| f.sysid == 2).unwrap();
    assert!(!real.simulated && simulated.simulated);
    assert_eq!(real.aircraft, keys[&1]);
    assert_eq!(
        view.data.aircraft[&keys[&1]].fc_serial,
        "4d4353494d01002a10203040"
    );
    // Simulated flights are not in the totals.
    let (n, s) = view.data.totals(&keys[&1]);
    assert_eq!(n, 1);
    assert!((s - real.air_s).abs() < 1e-9);
    assert_eq!(view.data.totals(&keys[&2]), (0, 0.0));

    // Saved to the file.
    let saved: Data = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(saved.flights, view.data.flights);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_simulator_link_opened_with_connect_stays_simulated() {
    // Demo mode and the built-in simulator mark the link, then connect().
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[3]);
    let port = 14872;
    gcs.mark_sim_link(&udp(port).to_url());
    gcs.connect(&udp(port)).unwrap();
    let _sim = sim(port, 3, 0);
    wait_until("vehicle", Duration::from_secs(5), || gcs.fleet().len() == 1);
    wait_until("keyed", Duration::from_secs(5), || {
        gcs.logbook().fleet.contains_key(&3)
    });
    assert_eq!(gcs.logbook().fleet[&3], "sim:ardupilot/copter/3");
}

#[test]
fn a_flight_ends_as_link_lost_when_its_vehicle_is_replaced() {
    // In the air, the operator connects another link at once; a vehicle with
    // the same system id answers there before the next logbook tick. The
    // flight must end where the old link left it, not run on into the new
    // vehicle's samples.
    let dir = std::env::temp_dir().join(format!("mavcraft-logbook-gen-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.open_logbook(dir.join("logbook.json"));
    gcs.pair_trusted(&[4]);
    let (a, b) = (14873, 14874);
    gcs.connect(&udp(a)).unwrap();
    let _first = sim(a, 4, 0);
    wait_until("vehicle", Duration::from_secs(5), || gcs.fleet().len() == 1);
    gcs.fleet_run(FleetAction::Arm, vec![4]).unwrap();
    wait_until("armed", Duration::from_secs(10), || {
        gcs.fleet().iter().any(|v| v.armed)
    });
    gcs.fleet_run(
        FleetAction::Takeoff {
            alt: 10.0,
            alts: vec![(4, 10.0)],
        },
        vec![4],
    )
    .unwrap();
    wait_until("airborne", Duration::from_secs(20), || {
        gcs.fleet().iter().any(|v| v.alt_rel > 8.0)
    });
    sleep(Duration::from_secs(6));

    let _second = sim(b, 4, 1);
    gcs.connect(&udp(b)).unwrap();
    wait_until("flight logged", Duration::from_secs(10), || {
        !gcs.logbook().data.flights.is_empty()
    });
    let f = &gcs.logbook().data.flights[0];
    assert_eq!(
        f.ended,
        mavcraft_core::logbook::EndReason::LinkLost,
        "{f:?}"
    );
    assert!(f.air_s > 5.0, "{f:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn demo_flights_stay_simulated_when_the_demo_is_stopped_in_the_air() {
    // Stopping the demo disconnects its links while the copters fly. The
    // flights end as link lost, and must still be logged as simulated: the
    // links' simulator marks go with the links, but the vehicles were
    // simulators all the same.
    let dir = std::env::temp_dir().join(format!("mavcraft-logbook-stop-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.open_logbook(dir.join("logbook.json"));
    let ids = [5u8, 6, 7, 8];
    gcs.pair_trusted(&ids);
    let ports = [14875u16, 14876, 14877, 14878];
    let mut sims = Vec::new();
    for (i, (&id, &port)) in ids.iter().zip(&ports).enumerate() {
        gcs.mark_sim_link(&udp(port).to_url());
        if i == 0 {
            gcs.connect(&udp(port)).unwrap();
        } else {
            gcs.add_link(&udp(port)).unwrap();
        }
        sims.push(sim(port, id, i));
    }
    wait_until("four vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 4
    });
    gcs.fleet_run(FleetAction::Arm, ids.to_vec()).unwrap();
    wait_until("armed", Duration::from_secs(10), || {
        gcs.fleet().iter().all(|v| v.armed)
    });
    gcs.fleet_run(
        FleetAction::Takeoff {
            alt: 10.0,
            alts: ids.iter().map(|&i| (i, 10.0)).collect(),
        },
        ids.to_vec(),
    )
    .unwrap();
    wait_until("airborne", Duration::from_secs(20), || {
        gcs.fleet().iter().all(|v| v.alt_rel > 8.0)
    });
    wait_until("flying", Duration::from_secs(5), || {
        gcs.logbook().flying.len() == 4
    });
    sleep(Duration::from_secs(3));

    // Stop: the links close while the simulators still send.
    gcs.disconnect();
    wait_until("four flights", Duration::from_secs(10), || {
        gcs.logbook().data.flights.len() == 4
    });
    let view = gcs.logbook();
    for f in &view.data.flights {
        assert!(f.simulated, "{f:?}");
        assert!(f.aircraft.starts_with("sim:"), "{f:?}");
    }
    drop(sims);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A copter that only says it is there, armed at 20 m, and answers
/// AUTOPILOT_VERSION requests with `serial`; `asked` counts them. Stops when
/// dropped.
struct Bare(Arc<std::sync::atomic::AtomicBool>);

impl Bare {
    fn start(port: u16, sysid: u8, serial: u8, asked: Arc<std::sync::atomic::AtomicUsize>) -> Bare {
        use mavlink::dialects::ardupilotmega::*;
        use std::sync::atomic::{AtomicBool, Ordering};
        let stop = Arc::new(AtomicBool::new(false));
        let done = stop.clone();
        std::thread::spawn(move || {
            let sock = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
            sock.set_read_timeout(Some(Duration::from_millis(100)))
                .unwrap();
            let mut sequence = 0u8;
            let mut send = |msg: &MavMessage| {
                let mut frame = Vec::new();
                let header = mavlink::MavHeader {
                    system_id: sysid.into(),
                    component_id: 1,
                    sequence,
                };
                sequence = sequence.wrapping_add(1);
                mavlink::write_v2_msg(&mut frame, header, msg).unwrap();
                let _ = sock.send_to(&frame, ("127.0.0.1", port));
            };
            let mut buf = [0u8; 600];
            while !done.load(Ordering::SeqCst) {
                send(&MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                    autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                    mavtype: MavType::MAV_TYPE_QUADROTOR,
                    base_mode: MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED,
                    ..Default::default()
                }));
                send(&MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                    lat: 600_000_000,
                    lon: 100_000_000,
                    alt: 120_000,
                    relative_alt: 20_000,
                    ..Default::default()
                }));
                while let Ok(n) = sock.recv(&mut buf) {
                    // MAVLink 2 COMMAND_LONG (76) with param1 148.
                    if n > 14 && buf[7..10] == [76, 0, 0] && buf[10..14] == 148f32.to_le_bytes() {
                        asked.fetch_add(1, Ordering::SeqCst);
                        let mut uid2 = [0u8; 18];
                        uid2[..12].fill(serial);
                        send(&MavMessage::AUTOPILOT_VERSION(AUTOPILOT_VERSION_DATA {
                            uid2,
                            ..Default::default()
                        }));
                    }
                }
            }
        });
        Bare(stop)
    }
}

impl Drop for Bare {
    fn drop(&mut self) {
        self.0.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

#[test]
fn another_drone_on_the_same_link_and_id_is_its_own_aircraft() {
    // One drone is switched off and the next one on, on the same radio. Both
    // have system id 1; nobody touches the connection. Both fly, so the swap
    // also has to end the first one's flight.
    use std::sync::atomic::{AtomicUsize, Ordering};
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[1]);
    let port = 14879;
    gcs.connect(&udp(port)).unwrap();
    let key = || gcs.logbook().fleet.get(&1).cloned().unwrap_or_default();
    let asked = Arc::new(AtomicUsize::new(0));
    let first = Bare::start(port, 1, 0x11, asked.clone());
    wait_until("the first drone", Duration::from_secs(10), || {
        key() == format!("fc:{}", "11".repeat(12))
    });
    drop(first);
    sleep(Duration::from_secs(3));

    // The same one back after a gap: asked again, still the same aircraft.
    asked.store(0, Ordering::SeqCst);
    let first = Bare::start(port, 1, 0x11, asked.clone());
    wait_until("asked again", Duration::from_secs(10), || {
        asked.load(Ordering::SeqCst) > 0
    });
    // Long enough in the air to count as a flight.
    sleep(Duration::from_secs(5));
    assert_eq!(key(), format!("fc:{}", "11".repeat(12)));
    drop(first);
    sleep(Duration::from_secs(3));

    // Still in the air as far as anyone heard: no flight logged yet.
    assert!(gcs.logbook().data.flights.is_empty());
    let second = Bare::start(port, 1, 0x22, asked);
    wait_until("the second drone", Duration::from_secs(10), || {
        key() == format!("fc:{}", "22".repeat(12))
    });
    let flights = || gcs.logbook().data.flights;
    wait_until("the first drone's flight", Duration::from_secs(5), || {
        flights().len() == 1
    });
    let first = &flights()[0];
    assert_eq!(first.aircraft, format!("fc:{}", "11".repeat(12)));
    assert_eq!(first.ended, EndReason::LinkLost);

    // The second one's flight is its own.
    sleep(Duration::from_secs(7));
    drop(second);
    gcs.disconnect();
    wait_until("the second drone's flight", Duration::from_secs(10), || {
        flights().len() == 2
    });
    assert!(flights()
        .iter()
        .any(|f| f.aircraft == format!("fc:{}", "22".repeat(12))));
}
