//! End-to-end tests of the core against the built-in simulator.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::{cmd, MissionItem, MissionType, FRAME_GLOBAL};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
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
    // The target is set as the first heartbeat arrives, a moment before that
    // heartbeat's firmware and type are stored: wait for both, or a command
    // sent right away is refused as an unknown vehicle.
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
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
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), 5);
    assert_eq!(back[1].command, cmd::NAV_TAKEOFF);
    assert!((back[3].y - items[3].y).abs() < 1e-6);

    // Fence and rally lists are kept apart from the flight plan.
    let fence: Vec<MissionItem> = (0..3)
        .map(|i| MissionItem {
            command: cmd::NAV_FENCE_POLYGON_VERTEX_INCLUSION,
            frame: FRAME_GLOBAL,
            param1: 3.0,
            ..MissionItem::waypoint(
                i,
                t.home_lat + i as f64 * 0.001,
                t.home_lon + (i % 2) as f64 * 0.001,
                0.0,
            )
        })
        .collect();
    gcs.mission_upload_of(&fence, MissionType::Fence).unwrap();
    let rally = vec![MissionItem {
        command: cmd::NAV_RALLY_POINT,
        ..MissionItem::waypoint(0, t.home_lat, t.home_lon + 0.001, 30.0)
    }];
    gcs.mission_upload_of(&rally, MissionType::Rally).unwrap();
    let f = gcs.mission_download_of(MissionType::Fence).unwrap();
    assert_eq!(f.len(), 3);
    assert_eq!(f[2].command, cmd::NAV_FENCE_POLYGON_VERTEX_INCLUSION);
    assert!((f[2].x - fence[2].x).abs() < 1e-6);
    let r = gcs.mission_download_of(MissionType::Rally).unwrap();
    assert_eq!(r.len(), 1);
    assert_eq!(r[0].z, 30.0);
    assert_eq!(gcs.mission_download().unwrap().len(), 5);
    gcs.mission_clear_of(MissionType::Fence).unwrap();
    assert!(gcs
        .mission_download_of(MissionType::Fence)
        .unwrap()
        .is_empty());
    assert_eq!(
        gcs.mission_download_of(MissionType::Rally).unwrap().len(),
        1
    );
    gcs.mission_upload_of(&[], MissionType::Rally).unwrap();
    assert!(gcs
        .mission_download_of(MissionType::Rally)
        .unwrap()
        .is_empty());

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

/// One slide for a disarmed vehicle: arm, then take off. A refused arm comes back with the vehicle's reason and nothing
/// else is sent.
#[test]
fn arm_and_takeoff_from_disarmed() {
    let (_sim, gcs, _events) = setup(14681, false);
    wait_until("position", Duration::from_secs(5), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    // The simulator won't arm in RTL; its reason is what comes back.
    gcs.set_mode("RTL").unwrap();
    match gcs.arm(true, false) {
        Err(mavcraft_core::Error::Rejected(why)) => {
            assert!(why.contains("Mode not armable"), "{why}")
        }
        other => panic!("expected the vehicle's refusal, got {other:?}"),
    }
    assert!(!gcs.telemetry().armed);
    // Takeoff goes to GUIDED first, so it arms and climbs from any mode.
    gcs.arm_and_takeoff(8.0).unwrap();
    assert!(gcs.telemetry().armed);
    assert_eq!(gcs.telemetry().mode, "GUIDED");
    wait_until("climb", Duration::from_secs(15), || {
        gcs.telemetry().alt_rel > 4.0
    });
    // Already armed: it is just a takeoff (no second arm, no refusal).
    gcs.arm_and_takeoff(8.0).unwrap();
}

/// After a Return the copter stands disarmed in RTL, and in AUTO after a
/// mission. It arms in neither, so it goes to GUIDED before the arming.
#[test]
fn arm_and_start_mission_after_a_flight() {
    let (_sim, gcs, _events) = setup(14682, false);
    wait_until("position", Duration::from_secs(5), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    let (lat, lon) = (gcs.telemetry().home_lat, gcs.telemetry().home_lon);
    let mut up = MissionItem::waypoint(1, 0.0, 0.0, 8.0);
    up.command = cmd::NAV_TAKEOFF;
    gcs.mission_upload(&[
        MissionItem::waypoint(0, lat, lon, 0.0),
        up,
        MissionItem::waypoint(2, lat + 0.0005, lon, 8.0),
    ])
    .unwrap();
    for mode in ["RTL", "AUTO"] {
        gcs.set_mode(mode).unwrap();
        gcs.arm_and_start_mission().unwrap();
        assert!(gcs.telemetry().armed, "{mode}");
        assert_eq!(gcs.telemetry().mode, "AUTO");
        gcs.arm(false, true).unwrap();
        wait_until("disarmed", Duration::from_secs(5), || {
            !gcs.telemetry().armed
        });
    }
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
    wait_until("armed", Duration::from_secs(3), || gcs.telemetry().armed);
    // Never reboot or test an armed vehicle, whatever the UI sends.
    assert!(matches!(gcs.reboot(), Err(mavcraft_core::Error::Armed)));
    assert!(matches!(
        gcs.reboot_to_bootloader(),
        Err(mavcraft_core::Error::Armed)
    ));
    assert!(matches!(
        gcs.motor_test(1, 5.0, 1.0, 1),
        Err(mavcraft_core::Error::Armed)
    ));
    assert!(matches!(
        gcs.mission_clear(),
        Err(mavcraft_core::Error::Armed)
    ));
    gcs.arm(false, false).unwrap();
    // Nor erase the plan of another vehicle than the one asked about.
    let other = gcs.telemetry().sysid + 1;
    assert!(matches!(
        gcs.for_vehicle(Some(other)).mission_clear(),
        Err(mavcraft_core::Error::WrongVehicle(v)) if v == other
    ));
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
    let found = mavcraft_core::detect::autodetect(Duration::from_secs(4));
    let found = found.expect("vehicle found");
    assert_eq!(found.link.to_url(), "udpin:0.0.0.0:14550");
    assert_eq!(found.peer, Some("127.0.0.1".parse().unwrap()));
}

#[test]
fn accel_six_position_calibration() {
    use mavcraft_core::calibration::{AccelCal, ACCEL_SUCCESS};
    let (_sim, gcs, events) = setup(14661, false);
    let last_pos = |ev: &Arc<Mutex<Vec<CoreEvent>>>| {
        ev.lock().unwrap().iter().rev().find_map(|e| match e {
            CoreEvent::AccelCalPos { pos } => Some(*pos),
            _ => None,
        })
    };
    gcs.accel_cal_start(AccelCal::Full).unwrap();
    for pos in 1..=6u32 {
        wait_until(&format!("position {pos}"), Duration::from_secs(5), || {
            last_pos(&events) == Some(pos)
        });
        gcs.accel_cal_next(pos).unwrap();
    }
    wait_until("success", Duration::from_secs(5), || {
        last_pos(&events) == Some(ACCEL_SUCCESS)
    });
    gcs.accel_cal_start(AccelCal::Level).unwrap();
    gcs.gyro_cal().unwrap();
}

#[test]
fn force_calibration_and_bootloader_update() {
    let (_sim, gcs, _events) = setup(14674, false);
    let said = |text: &str| gcs.status_messages().iter().any(|s| s.text.contains(text));
    gcs.force_cal_save(true, false).unwrap();
    wait_until("accel marked", Duration::from_secs(3), || {
        said("Accel calibration marked valid")
    });
    assert!(!said("Compass calibration marked valid"));
    gcs.force_cal_save(false, true).unwrap();
    wait_until("compass marked", Duration::from_secs(3), || {
        said("Compass calibration marked valid")
    });
    // The simulator's barometer: standard atmosphere at its height.
    wait_until("pressure", Duration::from_secs(3), || {
        let p = gcs.telemetry().press_abs;
        p > 850.0 && p < 1013.3
    });
    // The GPS altitude the baro is checked against comes from GPS_RAW_INT.
    wait_until("gps altitude", Duration::from_secs(3), || {
        let t = gcs.telemetry();
        t.has_gps_alt && t.gps_alt > 0.0
    });
    gcs.flash_bootloader().unwrap();
    wait_until("bootloader", Duration::from_secs(3), || {
        said("Bootloader up to date")
    });
}

#[test]
fn accel_calibration_cancel_reboots_and_starts_over() {
    use mavcraft_core::calibration::AccelCal;
    let (_sim, gcs, events) = setup(14664, false);
    let positions = |ev: &Arc<Mutex<Vec<CoreEvent>>>| {
        ev.lock()
            .unwrap()
            .iter()
            .filter_map(|e| match e {
                CoreEvent::AccelCalPos { pos } => Some(*pos),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    gcs.accel_cal_start(AccelCal::Full).unwrap();
    wait_until("position 1", Duration::from_secs(5), || {
        positions(&events).last() == Some(&1)
    });
    gcs.accel_cal_next(1).unwrap();
    wait_until("position 2", Duration::from_secs(5), || {
        positions(&events).last() == Some(&2)
    });
    // Cancel restarts the (disarmed) vehicle: the old run is gone, so
    // confirming its position no longer moves it on to position 3.
    gcs.accel_cal_cancel().unwrap();
    let before = positions(&events).len();
    gcs.accel_cal_next(2).unwrap();
    sleep(Duration::from_secs(1));
    assert_eq!(
        positions(&events).len(),
        before,
        "old calibration still running"
    );
    // A new calibration starts from position 1.
    gcs.accel_cal_start(AccelCal::Full).unwrap();
    wait_until("fresh position 1", Duration::from_secs(5), || {
        positions(&events)[before..].first() == Some(&1)
    });
}

#[test]
fn compass_calibration_reports() {
    let (_sim, gcs, events) = setup(14662, false);
    gcs.mag_cal_start(0, true).unwrap();
    wait_until("progress", Duration::from_secs(5), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::MagCalProgress(p) if p.pct > 10))
    });
    wait_until("both reports", Duration::from_secs(15), || {
        let ev = events.lock().unwrap();
        (0..2u8).all(|id| {
            ev.iter().any(|e| {
                matches!(e, CoreEvent::MagCalReport(r) if r.compass_id == id && r.status == 4 && r.autosaved)
            })
        })
    });
    gcs.mag_cal_cancel(0).unwrap();
}

#[test]
fn motor_test_and_radio() {
    use mavcraft_core::calibration::RcChannelCal;
    let (_sim, gcs, _events) = setup(14663, false);
    wait_until("rc input", Duration::from_secs(5), || {
        let t = gcs.telemetry();
        t.rc_count == 8 && t.rc[0] > 1000
    });
    gcs.motor_test(2, 10.0, 2.0, 1).unwrap();
    wait_until("motor 2 spinning", Duration::from_secs(3), || {
        let s = gcs.telemetry().servo;
        s[1] > 1100 && s[0] == 1000
    });
    gcs.motor_test_stop(4).unwrap();
    wait_until("motors stopped", Duration::from_secs(3), || {
        gcs.telemetry().servo[1] == 1000
    });
    // Radio calibration writes RCn_MIN/MAX/TRIM, and refuses bad ranges.
    wait_until("params", Duration::from_secs(10), || {
        gcs.param("RC1_MIN").is_some()
    });
    let cal = RcChannelCal {
        ch: 1,
        min: 1012,
        max: 1987,
        trim: 1502,
    };
    assert!(gcs
        .rc_cal_save(&[RcChannelCal { max: 1050, ..cal }])
        .is_err());
    assert_eq!(gcs.rc_cal_save(&[cal]).unwrap(), 1);
    assert_eq!(gcs.param("RC1_MAX"), Some(1987.0));
    // ESC calibration is armed for the next power-up.
    gcs.esc_cal_arm().unwrap();
    assert_eq!(gcs.param("ESC_CALIBRATION"), Some(3.0));
}

#[test]
fn a_refused_param_write_is_an_error() {
    let (_sim, gcs, events) = setup(14687, false);
    wait_until("params", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    let before = gcs.param("BARO1_DEVID").unwrap();
    // The vehicle answers a write it refuses with the value it keeps.
    match gcs.set_param("BARO1_DEVID", 5.0) {
        Err(mavcraft_core::Error::ParamNotStored(name, kept)) => {
            assert_eq!(name, "BARO1_DEVID");
            assert_eq!(kept, before);
        }
        r => panic!("expected ParamNotStored, got {r:?}"),
    }
    assert_eq!(gcs.param("BARO1_DEVID"), Some(before));
    // Too large for the type (16 bits): not sent, so nothing changes.
    let alt = gcs.param("RTL_ALT");
    assert!(matches!(
        gcs.set_param("RTL_ALT", 40_000.0),
        Err(mavcraft_core::Error::BadParamValue(_))
    ));
    assert_eq!(gcs.param("RTL_ALT"), alt);
    // A whole number is rounded, not cut: ArduPilot would store 1999.
    assert_eq!(gcs.set_param("RTL_ALT", 1999.9).unwrap(), 2000.0);
}

#[test]
fn overlapping_param_refreshes_share_one_download() {
    let (_sim, gcs, events) = setup(14671, false);
    // The first download has finished, not only got far.
    wait_until("params", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    let before = events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
        .count();

    // Ten refreshes at once, as from a fast double-click: only one full download runs.
    let handles: Vec<_> = (0..10)
        .map(|_| {
            let g = gcs.clone();
            std::thread::spawn(move || g.fetch_params())
        })
        .collect();
    let counts: Vec<usize> = handles
        .into_iter()
        .map(|h| h.join().unwrap().unwrap())
        .collect();
    // Every caller waits for the whole list, also those that joined the
    // download already running (they used to get the part that had arrived).
    let total = gcs.params().len();
    assert!(total > 100);
    assert!(counts.iter().all(|&n| n == total), "{counts:?} of {total}");
    let loaded = events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
        .count()
        - before;
    assert!((1..10).contains(&loaded), "{loaded} downloads ran");
}

#[test]
fn servo_relay_and_aux() {
    let (_sim, gcs, _events) = setup(14686, false);
    wait_until("params", Duration::from_secs(10), || {
        gcs.param("SERVO9_FUNCTION").is_some()
    });
    // A free output (function 0) follows DO_SET_SERVO, all 16 are reported.
    gcs.set_servo(12, 1900).unwrap();
    wait_until("servo 12 high", Duration::from_secs(3), || {
        gcs.telemetry().servo[11] == 1900
    });
    // Gripper outputs are allowed, gimbal and motor outputs are refused.
    gcs.set_servo(9, 1100).unwrap();
    wait_until("servo 9 low", Duration::from_secs(3), || {
        gcs.telemetry().servo[8] == 1100
    });
    assert!(gcs.set_servo(6, 1900).is_err(), "gimbal output in use");
    assert!(gcs.set_servo(1, 1900).is_err(), "motor output in use");
    assert!(gcs.set_servo(17, 1500).is_err(), "out of range");
    // Relays report their state; unconfigured ones are refused.
    wait_until("relays present", Duration::from_secs(3), || {
        gcs.telemetry().relay_present == 0b11
    });
    gcs.set_relay(1, true).unwrap();
    wait_until("relay 1 on", Duration::from_secs(3), || {
        gcs.telemetry().relay_on == 0b10
    });
    gcs.set_relay(1, false).unwrap();
    wait_until("relay 1 off", Duration::from_secs(3), || {
        gcs.telemetry().relay_on == 0
    });
    assert!(gcs.set_relay(4, true).is_err());
    // Aux functions are acknowledged at each switch position.
    gcs.aux_function(9, 2).unwrap();
    gcs.aux_function(9, 0).unwrap();
    assert!(gcs.aux_function(9, 3).is_err());
}

#[test]
fn adsb_traffic_from_the_vehicle() {
    let (_sim, gcs, _events) = setup(14684, false);
    // The simulator sends seven aircraft once a second.
    wait_until("traffic", Duration::from_secs(5), || {
        gcs.traffic().len() == 7
    });
    let t = gcs.traffic();
    let heli = t
        .iter()
        .find(|x| x.callsign == "LNOHX")
        .expect("helicopter");
    assert_eq!(heli.source, mavcraft_core::adsb::Source::Vehicle);
    assert!(heli.dist.is_some(), "distance against our vehicle");
    assert!(heli.age_ms < 2000);
}

#[test]
fn tcp_link_comes_back_after_the_vehicle_restarts() {
    let port = 15771;
    let (sim, gcs, events) = setup(port, true);
    gcs.fetch_params().unwrap();
    let params = gcs.params().len();
    assert!(params > 0);
    // The vehicle's end goes away (a TCP server restart, a radio unplugged).
    drop(sim);
    wait_until("reconnecting", Duration::from_secs(10), || {
        gcs.is_reconnecting()
    });
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::LinkReconnecting { .. })));
    // Nothing the operator had is thrown away while it reconnects.
    assert_eq!(gcs.params().len(), params);
    assert_eq!(gcs.target().0, 1);
    // It comes back on its own once the vehicle listens again.
    let _sim = Sim::start(&format!("tcpin:127.0.0.1:{port}")).unwrap();
    wait_until("restored", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::LinkRestored { .. }))
    });
    assert!(gcs.is_connected() && !gcs.is_reconnecting());
    let before = gcs.telemetry().seq;
    wait_until("telemetry again", Duration::from_secs(5), || {
        gcs.telemetry().seq > before
    });
    gcs.disconnect();
}

/// An iPhone froze the app and took its sockets: the links are opened again,
/// and the vehicle stays.
#[test]
fn links_are_reopened_after_the_app_was_frozen() {
    let (_sim, gcs, events) = setup(15773, true);
    let sysid = gcs.telemetry().sysid;
    gcs.resumed();
    assert!(gcs.is_reconnecting());
    assert_eq!(gcs.telemetry().sysid, sysid);
    wait_until("told the UI", Duration::from_secs(2), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::LinkReconnecting { .. }))
    });
    gcs.disconnect();
    // Nothing open: nothing to reopen.
    gcs.resumed();
    assert!(!gcs.is_reconnecting());
}

#[test]
fn disconnect_stops_a_reconnect() {
    let port = 15772;
    let (sim, gcs, events) = setup(port, true);
    drop(sim);
    wait_until("reconnecting", Duration::from_secs(10), || {
        gcs.is_reconnecting()
    });
    // Still the user's link, but it holds no port while it waits (Link
    // Doctor tests next to it instead of closing it).
    let url = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port,
    }
    .to_url();
    assert!(gcs.link_urls().contains(&url), "{:?}", gcs.link_urls());
    assert!(!gcs.link_is_open(&url));
    gcs.disconnect();
    assert!(!gcs.is_reconnecting());
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::LinkClosed { .. })));
    // A vehicle appearing later is not connected to behind the user's back.
    let _sim = std::thread::spawn(move || Sim::start(&format!("tcpin:127.0.0.1:{port}")));
    sleep(Duration::from_secs(4));
    assert!(!gcs.is_connected());
}

#[test]
fn telemetry_radio_status_from_the_radio_ids() {
    // The simulator sends RADIO_STATUS from system 51, as a SiK radio does.
    let (_sim, gcs, _events) = setup(14665, false);
    wait_until("radio status", Duration::from_secs(5), || {
        gcs.radio_status()
            .iter()
            .any(|r| r.report.rssi >= 184 && r.report.noise >= 41 && r.report.txbuf == Some(96))
    });
    wait_until("rssi in telemetry", Duration::from_secs(5), || {
        gcs.telemetry().rssi >= 184
    });
    gcs.disconnect();
    assert!(gcs.radio_status().is_empty());
}

/// A refused command carries the vehicle's own reason when it gives one,
/// else the result code (which the UI puts in plain words).
#[test]
fn refusal_says_why() {
    let (_sim, gcs, _events) = setup(14688, false);
    // No mission: ArduCopter-style "Mode change to AUTO failed: no mission".
    match gcs.start_mission() {
        Err(mavcraft_core::Error::Rejected(why)) => {
            assert_eq!(why, "Mode change to AUTO failed: no mission")
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
    // Asked again, the same text is still the reason (it is not chatter).
    match gcs.start_mission() {
        Err(mavcraft_core::Error::Rejected(why)) => assert!(why.contains("no mission")),
        other => panic!("expected a refusal, got {other:?}"),
    }
    // Takeoff while disarmed: ArduPilot refuses without a word, so the
    // core says it needs arming before sending anything.
    assert!(matches!(
        gcs.takeoff(10.0),
        Err(mavcraft_core::Error::NotArmed)
    ));
}

#[test]
fn cursor_on_target_sends_the_fleet() {
    use mavcraft_core::cot::{CotConfig, CotOut};
    use std::net::UdpSocket;
    let (_sim, gcs, _events) = setup(14677, false);
    wait_until("position", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.has_position)
    });
    let rx = UdpSocket::bind("127.0.0.1:0").unwrap();
    rx.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
    let out = CotOut::start(
        gcs.clone(),
        CotConfig {
            target: rx.local_addr().unwrap().to_string(),
            callsign: "Test".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let mut buf = [0u8; 4096];
    let n = rx.recv(&mut buf).unwrap();
    let xml = std::str::from_utf8(&buf[..n]).unwrap();
    assert!(xml.contains("<event version=\"2.0\""), "{xml}");
    assert!(xml.contains("callsign=\"Test-1\""), "{xml}");
    assert!(xml.contains("type=\"a-f-A-M-H-Q\""), "{xml}");
    wait_until("status", Duration::from_secs(3), || out.status().sent >= 1);
    out.stop();
}

/// Disconnect forgets the vehicle: telemetry goes back to empty even while
/// the simulator keeps sending, so the UI doesn't draw the old vehicle again.
#[test]
fn disconnect_clears_the_vehicle_telemetry() {
    let (_sim, gcs, _events) = setup(14698, false);
    gcs.set_mode("GUIDED").unwrap();
    gcs.arm(true, false).unwrap();
    wait_until("armed with a position", Duration::from_secs(5), || {
        let t = gcs.telemetry();
        t.armed && t.has_position && t.mode == "GUIDED"
    });
    gcs.disconnect();
    for _ in 0..3 {
        let t = gcs.telemetry();
        assert_eq!(t.sysid, 0);
        assert!(!t.has_position);
        assert!(!t.armed);
        assert!(t.mode.is_empty(), "{}", t.mode);
        sleep(Duration::from_millis(300));
    }
}

/// The top bar shows "Uploading 2/8" until the transfer is over, however it ends.
#[test]
fn a_failed_mission_transfer_ends_its_progress() {
    let (sim, gcs, events) = setup(14689, false);
    wait_until("params", Duration::from_secs(10), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    drop(sim);
    let last = || {
        events.lock().unwrap().iter().rev().find_map(|e| match e {
            CoreEvent::MissionProgress {
                op, done, total, ..
            } => Some((*op, *done, *total)),
            _ => None,
        })
    };
    assert!(gcs.mission_download().is_err());
    assert_eq!(last(), Some(("download", 0, 0)));
    let items = [MissionItem::waypoint(0, 59.9, 10.7, 30.0)];
    assert!(gcs.mission_upload(&items).is_err());
    assert_eq!(last(), Some(("upload", 0, 0)));
}

/// The link drops while the parameters load, for longer than the download
/// waits: they load when the vehicle is heard again, without being asked for.
#[test]
fn parameters_load_when_the_link_comes_back() {
    // It gives up after ten seconds without a parameter.
    parameters_load_after(14690, &[(NOTHING, 14)]);
}

/// The vehicle is heard again while the download is still trying, but that
/// gets no further parameter and gives up.
#[test]
fn parameters_load_when_the_link_comes_back_during_the_last_try() {
    parameters_load_after(14692, &[(NOTHING, 7), (NO_PARAMETERS, 7)]);
}

const ALL: u8 = 0;
const NOTHING: u8 = 1;
const NO_PARAMETERS: u8 = 2;

/// Load the parameters over a link that lets through what `stages` say, for
/// so many seconds each, once the first 60 have arrived, and everything after.
fn parameters_load_after(relay_port: u16, stages: &[(u8, u64)]) {
    use std::net::UdpSocket;
    use std::sync::atomic::{AtomicU8, Ordering};
    const PARAM_VALUE: [u8; 3] = [22, 0, 0];
    let gcs_port = relay_port + 1;
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: gcs_port,
    })
    .unwrap();

    let lets = Arc::new(AtomicU8::new(ALL));
    let down = UdpSocket::bind(("127.0.0.1", relay_port)).unwrap();
    let up = UdpSocket::bind("127.0.0.1:0").unwrap();
    up.connect(("127.0.0.1", gcs_port)).unwrap();
    let vehicle = Arc::new(Mutex::new(None));
    {
        let (lets, vehicle) = (lets.clone(), vehicle.clone());
        let up = up.try_clone().unwrap();
        let down = down.try_clone().unwrap();
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut params = 0;
            while let Ok((n, from)) = down.recv_from(&mut buf) {
                *vehicle.lock().unwrap() = Some(from);
                let param = n > 10 && buf[0] == 0xFD && buf[7..10] == PARAM_VALUE;
                if param {
                    params += 1;
                    if params == 60 {
                        lets.store(NOTHING, Ordering::SeqCst);
                    }
                }
                let lets = lets.load(Ordering::SeqCst);
                if lets == ALL || (lets == NO_PARAMETERS && !param) {
                    let _ = up.send(&buf[..n]);
                }
            }
        });
    }
    {
        let lets = lets.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            loop {
                // An error is an earlier packet nobody was listening for.
                let Ok(n) = up.recv(&mut buf) else { continue };
                let to = *vehicle.lock().unwrap();
                if let (true, Some(to)) = (lets.load(Ordering::SeqCst) != NOTHING, to) {
                    let _ = down.send_to(&buf[..n], to);
                }
            }
        });
    }
    let _sim = Sim::start(&format!("udpout:127.0.0.1:{relay_port}")).unwrap();

    wait_until("link cut", Duration::from_secs(10), || {
        lets.load(Ordering::SeqCst) != ALL
    });
    for (what, seconds) in stages {
        lets.store(*what, Ordering::SeqCst);
        sleep(Duration::from_secs(*seconds));
    }
    let loaded = || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { count, .. } if *count > 300))
    };
    assert!(!loaded());
    assert_eq!(gcs.params_owner(), None);
    lets.store(ALL, Ordering::SeqCst);
    wait_until("parameters", Duration::from_secs(15), loaded);
    assert_eq!(gcs.params_owner(), Some(1));
}
