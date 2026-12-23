//! Per-vehicle command meanings against real ArduPilot SITL: Plane,
//! QuadPlane and Rover. The same buttons must send each vehicle its own mode
//! numbers (Plane RTL is 11, Copter's 6 is FBWB on a plane), and commands
//! that don't apply must be refused before anything is sent.
//!
//! Each test runs only when its SITL binary is given, otherwise it skips:
//! `ARDUPILOT_SITL_PLANE` (an `arduplane` binary, used for Plane and
//! QuadPlane) and `ARDUPILOT_SITL_ROVER` (`ardurover`). `ARDUPILOT_DEFAULTS`
//! points at ArduPilot's `Tools/autotest/default_params` (or a copy).
//! CI sets them in `.github/workflows/sitl.yml`.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{Takeoff, VehicleClass, Vtol};
use mavcraft_core::servo::Release;
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};

#[path = "support/sane.rs"]
mod sane;

/// A parachute released by a servo on output 9 (and nothing on output 10,
/// for a plain release servo).
const PARACHUTE: &str = "\
CHUTE_ENABLED 1
CHUTE_TYPE 10
CHUTE_ALT_MIN 0
CHUTE_SERVO_ON 1300
CHUTE_SERVO_OFF 1100
SERVO9_FUNCTION 27
SERVO10_FUNCTION 0
";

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
    dir: PathBuf,
}

impl Sitl {
    /// Start SITL instance `i` (TCP port 5760 + 10 i) with a model and its default parameter files.
    fn start(bin: &Path, model: &str, defaults: &[&str], i: u16) -> Sitl {
        Self::start_with(bin, model, defaults, "", i)
    }

    /// `start`, with `extra` parameters (".parm" lines) on top of the
    /// defaults, set at boot (output functions only take effect then).
    fn start_with(bin: &Path, model: &str, defaults: &[&str], extra: &str, i: u16) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-{model}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{i}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut files: Vec<String> = match std::env::var("ARDUPILOT_DEFAULTS") {
            Ok(d) => defaults
                .iter()
                .map(|f| format!("{d}/{f}"))
                .filter(|p| Path::new(p).exists())
                .collect(),
            Err(_) => vec![],
        };
        if !extra.is_empty() {
            let p = dir.join("extra.parm");
            std::fs::write(&p, extra).unwrap();
            files.push(p.display().to_string());
        }
        if !files.is_empty() {
            c.args(["--defaults", &files.join(",")]);
        }
        Sitl {
            child: c.spawn().expect("start SITL"),
            dir,
        }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Connect to SITL instance `i` and wait for the vehicle and its parameters.
fn connect(i: u16) -> Gcs {
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
            *l.lock().unwrap() = true;
        }
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * i,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    // A full parameter list over SITL's TCP link is slow on a small CI runner.
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    gcs
}

/// Set a mode by name and return the custom_mode number the vehicle then reports.
fn mode_number(gcs: &Gcs, name: &str) -> u32 {
    gcs.set_mode(name)
        .unwrap_or_else(|e| panic!("set {name}: {e}"));
    let t = gcs.telemetry();
    assert_eq!(t.mode, name);
    t.custom_mode
}

fn wait_ready(gcs: &Gcs) {
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    sane::check(&gcs.telemetry());
}

/// Arm, retrying while pre-arm checks (EKF, GPS) settle.
fn arm(gcs: &Gcs) {
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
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
}

#[test]
fn ardupilot_plane_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    // A servo-released parachute on output 9, as a balloon or rocket
    // payload would have it.
    let _sitl = Sitl::start_with(Path::new(&bin), "plane", &["plane.parm"], PARACHUTE, 1);
    let gcs = connect(1);
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, VehicleClass::Plane);
    assert_eq!(k.vtol, Vtol::No, "Q_ENABLE {:?}", gcs.param("Q_ENABLE"));
    let c = k.commands();
    assert_eq!(c.rtl, Some("RTL"));
    // Takeoff on a fixed wing is TAKEOFF mode at TKOFF_ALT, never NAV_TAKEOFF
    // (flown in ardupilot_sitl_plane_takeoff.rs).
    assert_eq!(c.takeoff, Some(Takeoff::PlaneTakeoffMode));
    // No Q modes on a plain plane.
    assert!(gcs
        .available_modes()
        .iter()
        .all(|m| !m.name.starts_with('Q')));

    wait_ready(&gcs);
    // The vehicle itself confirms each number means what we think.
    assert_eq!(mode_number(&gcs, "FBWA"), 5);
    assert_eq!(mode_number(&gcs, "LOITER"), 12);
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    assert_eq!(gcs.telemetry().custom_mode, 11);
    // Copter-only modes are refused by name, never sent as a number.
    assert!(matches!(
        gcs.set_mode("ALT_HOLD"),
        Err(Error::UnknownMode(_))
    ));
    assert!(matches!(gcs.set_mode("QLAND"), Err(Error::UnknownMode(_))));
    // Fixed wing: takeoff wants the plane armed first and never arms it
    // itself; no Copter aux function, no motor test.
    assert!(matches!(gcs.takeoff(30.0), Err(Error::NotArmed)));
    assert!(!gcs.telemetry().armed, "a refused takeoff must not arm");
    assert_eq!(
        gcs.telemetry().mode,
        "RTL",
        "a refused takeoff must not change mode"
    );
    assert!(matches!(
        gcs.aux_function(2, 2),
        Err(Error::NotForVehicle(_))
    ));
    assert!(matches!(
        gcs.motor_test(1, 5.0, 1.0, 1),
        Err(Error::NotForVehicle(_))
    ));
    // Land is the mission's landing sequence: none is loaded, so the plane
    // refuses it, and its mode doesn't change.
    assert!(matches!(gcs.land(), Err(Error::Rejected(_))));
    assert_eq!(gcs.telemetry().mode, "RTL");

    // The flight card's release button: the plane says so, and output 9
    // moves to CHUTE_SERVO_ON, then back after the release time.
    assert_eq!(gcs.param("SERVO9_FUNCTION"), Some(27.0));
    wait_until("chute servo off", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] == 1100
    });
    gcs.release(Release::Parachute).unwrap();
    wait_until("parachute released", Duration::from_secs(5), || {
        gcs.status_messages()
            .iter()
            .any(|s| s.text.starts_with("Parachute: Released"))
    });
    wait_until("chute servo on", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] == 1300
    });
    wait_until("chute servo back off", Duration::from_secs(10), || {
        gcs.telemetry().servo[8] == 1100
    });
    // A release servo from the card's settings goes out as set.
    gcs.release(Release::Servo {
        channel: 10,
        pwm: 1800,
    })
    .unwrap();
    wait_until("servo 10 at 1800", Duration::from_secs(5), || {
        gcs.telemetry().servo[9] == 1800
    });
    gcs.disconnect();
}

/// A QuadPlane's lift motors are on outputs 5 to 8 here. ArduPlane up to 4.6
/// refuses to end a motor test, so Stop uses the safety switch and sets it
/// back once the test has run out.
#[test]
fn ardupilot_quadplane_motor_test_stop_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let _sitl = Sitl::start(Path::new(&bin), "quadplane", &["quadplane.parm"], 9);
    let gcs = connect(9);
    let outputs_on = |t: &mavcraft_core::state::Telemetry| t.sensors_enabled & (1 << 15) != 0;
    let turning = |t: &mavcraft_core::state::Telemetry| t.servo[4..8].iter().any(|v| *v > 1100);
    wait_until("outputs on", Duration::from_secs(60), || {
        outputs_on(&gcs.telemetry())
    });
    wait_until("a motor test", Duration::from_secs(60), || {
        gcs.motor_test(1, 30.0, 6.0, 1).is_ok()
    });
    let started = Instant::now();
    wait_until("a lift motor turning", Duration::from_secs(5), || {
        turning(&gcs.telemetry())
    });

    gcs.motor_test_stop(4).unwrap();
    wait_until("motors stopped", Duration::from_secs(2), || {
        !turning(&gcs.telemetry())
    });
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "ran out by itself"
    );
    // Never on again while the vehicle's own test counts down.
    while started.elapsed() < Duration::from_millis(6500) {
        assert!(!turning(&gcs.telemetry()));
        sleep(Duration::from_millis(50));
    }
    // The switch is as it was, and the next test runs.
    wait_until("outputs on again", Duration::from_secs(10), || {
        outputs_on(&gcs.telemetry())
    });
    wait_until("the next motor test", Duration::from_secs(5), || {
        gcs.motor_test(2, 30.0, 1.0, 1).is_ok()
    });
    wait_until("a lift motor turning again", Duration::from_secs(5), || {
        turning(&gcs.telemetry())
    });
    gcs.disconnect();
}

#[test]
fn ardupilot_quadplane_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let _sitl = Sitl::start(Path::new(&bin), "quadplane", &["quadplane.parm"], 2);
    let gcs = connect(2);
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, VehicleClass::Plane);
    assert_eq!(k.vtol, Vtol::Yes, "Q_ENABLE {:?}", gcs.param("Q_ENABLE"));
    assert!(gcs.available_modes().iter().any(|m| m.name == "QLAND"));

    wait_ready(&gcs);
    assert_eq!(mode_number(&gcs, "QLOITER"), 19);
    assert_eq!(mode_number(&gcs, "QHOVER"), 18);

    // Vertical takeoff in GUIDED (15), then QLAND (20).
    gcs.set_mode("GUIDED").unwrap();
    assert_eq!(gcs.telemetry().custom_mode, 15);
    arm(&gcs);
    gcs.takeoff(15.0).unwrap();
    wait_until("climb to 10 m", Duration::from_secs(60), || {
        let t = gcs.telemetry();
        sane::check(&t);
        t.alt_rel > 10.0
    });
    gcs.land().unwrap();
    assert_eq!(gcs.telemetry().mode, "QLAND");
    assert_eq!(gcs.telemetry().custom_mode, 20);
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });
    gcs.disconnect();
}

#[test]
fn ardupilot_rover_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_ROVER") else {
        eprintln!("ARDUPILOT_SITL_ROVER not set: skipping");
        return;
    };
    let _sitl = Sitl::start(Path::new(&bin), "rover", &["rover.parm"], 3);
    let gcs = connect(3);
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, VehicleClass::Rover);
    let c = k.commands();
    assert_eq!(c.takeoff, None);

    wait_ready(&gcs);
    assert_eq!(mode_number(&gcs, "HOLD"), 4);
    assert_eq!(mode_number(&gcs, "LOITER"), 5);
    // Rover refuses RTL until its EKF uses GPS; keep asking for a while.
    let t0 = Instant::now();
    while let Err(e) = gcs.return_to_launch() {
        assert!(t0.elapsed() < Duration::from_secs(90), "rtl: {e}");
        sleep(Duration::from_secs(2));
    }
    assert_eq!(gcs.telemetry().custom_mode, 11, "Rover RTL, not Copter's 6");
    // Land on a rover means stop: HOLD.
    gcs.land().unwrap();
    assert_eq!(gcs.telemetry().mode, "HOLD");
    // Nothing that a rover can't do goes out.
    assert!(matches!(gcs.takeoff(10.0), Err(Error::NotForVehicle(_))));
    assert!(!gcs.telemetry().armed, "a refused takeoff must not arm");
    assert!(matches!(
        gcs.motor_test(1, 5.0, 1.0, 1),
        Err(Error::NotForVehicle(_))
    ));
    assert!(matches!(
        gcs.set_mode("ALT_HOLD"),
        Err(Error::UnknownMode(_))
    ));
    assert!(matches!(gcs.set_mode("FBWA"), Err(Error::UnknownMode(_))));
    gcs.disconnect();
}
