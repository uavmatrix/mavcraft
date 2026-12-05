//! End-to-end test against real ArduCopter SITL (not the built-in simulator).
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary;
//! otherwise it skips, so a plain `cargo test` stays fast and offline.
//! `ARDUPILOT_PARAMS` can point at the default parameter file (copter.parm).
//! CI sets both in `.github/workflows/sitl.yml`.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use oxide_core::autopilot::VehicleClass;
use oxide_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use oxide_core::{CoreEvent, Error, Gcs, LinkConfig};

const PORT: u16 = 5760;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Sitl {
    child: Child,
}

impl Sitl {
    /// Start ArduCopter SITL. `wipe` starts from the default parameters.
    fn start(bin: &PathBuf, dir: &PathBuf, wipe: bool) -> Sitl {
        let mut c = Command::new(bin);
        c.current_dir(dir)
            .args(["--model", "+", "--speedup", "1", "-I0"])
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            c.args(["--defaults", &p]);
        }
        if wipe {
            c.arg("-w");
        }
        Sitl {
            child: c.spawn().expect("start arducopter SITL"),
        }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Set a mode by name and return the custom_mode number the vehicle then reports.
fn mode_number(gcs: &Gcs, name: &str) -> u32 {
    gcs.set_mode(name)
        .unwrap_or_else(|e| panic!("set {name}: {e}"));
    let t = gcs.telemetry();
    assert_eq!(t.mode, name);
    t.custom_mode
}

fn has_event(events: &Mutex<Vec<CoreEvent>>, f: impl Fn(&CoreEvent) -> bool) -> bool {
    events.lock().unwrap().iter().any(f)
}

#[test]
fn ardupilot_copter_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the ArduPilot SITL test");
        return;
    };
    let bin = PathBuf::from(bin);
    let dir = std::env::temp_dir().join(format!("oxide-sitl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut sitl = Some(Sitl::start(&bin, &dir, true));

    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: PORT,
    };
    // SITL listens on 5760 once it has started.
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(20), || gcs.target().0 == 1);
    assert_eq!(
        gcs.telemetry().firmware,
        Some(oxide_core::autopilot::Firmware::ArduPilot)
    );

    // Parameters: the full set, and a write that the autopilot confirms.
    wait_until("params", Duration::from_secs(60), || {
        has_event(&events, |e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    let n = gcs.params().len();
    assert!(n > 800, "only {n} parameters");
    assert_eq!(gcs.set_param("RTL_ALT", 2500.0).unwrap(), 2500.0);
    assert_eq!(gcs.param("RTL_ALT"), Some(2500.0));
    // Copter 4.7 renamed many parameters (RTL_ALT in cm is RTL_ALT_M in m):
    // either name works on either release, in that name's unit.
    let renamed = gcs.params().iter().any(|p| p.name == "RTL_ALT_M");
    println!(
        "parameter names: ArduPilot {}",
        if renamed { "4.7" } else { "4.6" }
    );
    assert_eq!(gcs.param("RTL_ALT_M"), Some(25.0));
    assert_eq!(gcs.param("SYSID_THISMAV"), gcs.param("MAV_SYSID"));
    assert!(gcs.param("SYSID_THISMAV").is_some());
    assert_eq!(
        gcs.param("ARMING_CHECK").is_some(),
        gcs.param("ARMING_SKIPCHK").is_some()
    );
    assert_eq!(gcs.set_param("WPNAV_SPEED", 750.0).unwrap(), 750.0);
    assert_eq!(gcs.param("WP_SPD"), Some(7.5));

    // Mission round trip.
    wait_until("home and position", Duration::from_secs(60), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    let t = gcs.telemetry();
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, t.home_lat, t.home_lon, 0.0)
        },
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
    oxide_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), items.len());
    assert_eq!(back[1].command, cmd::NAV_TAKEOFF);
    assert!((back[3].y - items[3].y).abs() < 1e-6);

    // What each generic button does on a copter, from the core's own table.
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, VehicleClass::Copter);
    let c = k.commands();
    assert_eq!(c.rtl, Some("RTL"));
    assert!(c.takeoff.is_some());

    // Mode changes: the vehicle itself reports the number we meant.
    assert_eq!(mode_number(&gcs, "STABILIZE"), 0);
    assert_eq!(mode_number(&gcs, "ALT_HOLD"), 2);
    assert_eq!(mode_number(&gcs, "LOITER"), 5);
    assert_eq!(mode_number(&gcs, "BRAKE"), 17);
    // Other vehicles' modes are refused by name, never sent as a number,
    // and the mode doesn't change.
    assert!(matches!(gcs.set_mode("FBWA"), Err(Error::UnknownMode(_))));
    assert!(matches!(gcs.set_mode("HOLD"), Err(Error::UnknownMode(_))));
    assert_eq!(gcs.telemetry().mode, "BRAKE");

    // Arm in GUIDED once the EKF and GPS are ready (pre-arm checks pass).
    assert_eq!(mode_number(&gcs, "GUIDED"), 4);
    let t0 = Instant::now();
    loop {
        if gcs.arm(true, false).is_ok() {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "never armed: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
    wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
    // Never reboot an armed vehicle.
    assert!(matches!(gcs.reboot(), Err(Error::Armed)));

    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 8 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 8.0
    });
    // Fly the uploaded mission: Start mission is AUTO (3), and the vehicle
    // works through the items we sent (takeoff, then waypoint 2).
    gcs.start_mission().unwrap();
    assert_eq!(gcs.telemetry().mode, "AUTO");
    assert_eq!(gcs.telemetry().custom_mode, 3);
    wait_until(
        "mission reaches waypoint 3",
        Duration::from_secs(90),
        || gcs.telemetry().wp_current >= 3,
    );
    // Never reboot a vehicle flying a mission.
    assert!(matches!(gcs.reboot(), Err(Error::Armed)));

    // Return (RTL is 6 on a copter), then Land (9) on the way home.
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    assert_eq!(gcs.telemetry().custom_mode, 6);
    gcs.land().unwrap();
    assert_eq!(gcs.telemetry().mode, "LAND");
    assert_eq!(gcs.telemetry().custom_mode, 9);
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });

    // Clearing the mission leaves the vehicle with none.
    gcs.mission_clear().unwrap();
    assert!(gcs.mission_download().unwrap().is_empty());

    // Link recovery: SITL goes away and comes back; the link reopens on its
    // own and the vehicle and parameters are kept.
    let params = gcs.params().len();
    sitl.take();
    wait_until("reconnecting", Duration::from_secs(15), || {
        gcs.is_reconnecting()
    });
    sitl = Some(Sitl::start(&bin, &dir, false));
    wait_until("link restored", Duration::from_secs(60), || {
        has_event(&events, |e| matches!(e, CoreEvent::LinkRestored { .. }))
    });
    assert_eq!(gcs.params().len(), params);
    let seq = gcs.telemetry().seq;
    wait_until("telemetry again", Duration::from_secs(20), || {
        gcs.telemetry().seq > seq + 20
    });

    gcs.disconnect();
    drop(sitl);
    let _ = std::fs::remove_dir_all(&dir);
}
