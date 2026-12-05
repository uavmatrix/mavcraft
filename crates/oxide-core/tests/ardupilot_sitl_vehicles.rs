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

use oxide_core::autopilot::{VehicleClass, Vtol};
use oxide_core::{CoreEvent, Error, Gcs, LinkConfig};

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
        let dir = std::env::temp_dir().join(format!("oxide-sitl-{model}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{i}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(d) = std::env::var("ARDUPILOT_DEFAULTS") {
            let files: Vec<String> = defaults
                .iter()
                .map(|f| format!("{d}/{f}"))
                .filter(|p| Path::new(p).exists())
                .collect();
            if !files.is_empty() {
                c.args(["--defaults", &files.join(",")]);
            }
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
    let _sitl = Sitl::start(Path::new(&bin), "plane", &["plane.parm"], 1);
    let gcs = connect(1);
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, VehicleClass::Plane);
    assert_eq!(k.vtol, Vtol::No, "Q_ENABLE {:?}", gcs.param("Q_ENABLE"));
    let c = k.commands();
    assert_eq!(c.rtl, Some("RTL"));
    assert_eq!(c.takeoff, None);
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
    // Fixed wing: no takeoff command, no Copter aux function, no motor test.
    assert!(matches!(gcs.takeoff(30.0), Err(Error::NotForVehicle(_))));
    assert!(!gcs.telemetry().armed, "a refused takeoff must not arm");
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
        gcs.telemetry().alt_rel > 10.0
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
