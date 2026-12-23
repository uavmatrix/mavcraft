//! The plane and QuadPlane setup wizard steps against real ArduPlane SITL.
//! Each step is done with the core calls its Setup page makes, then the
//! parameters are read back from the vehicle, and where ArduPlane itself
//! refuses a setting the pre-arm message the page warns about is checked:
//!
//! - VTOL: Q_ENABLE 1 and a reboot make the Q_ parameters appear, with
//!   SCHED_LOOP_RATE at 300 Hz and lift motors on SERVO5-8.
//! - Loop rate: below 100 Hz ArduPlane won't arm a QuadPlane.
//! - Motors and ESCs: Q_M_SPIN_ARM above Q_M_SPIN_MIN fails the motor checks.
//! - First hover: Q_M_THST_HOVER 0.25 is kept.
//! - Quicktune: QWIK_ENABLE shows the other QWIK_ parameters after a reload
//!   (no reboot), and RC7_OPTION 181 is the Quicktune switch.
//! - Servo outputs: the safe 1400-1600 µs travel on the control surfaces;
//!   tilt rotors on shows Q_TILT_TYPE / Q_TILT_MASK; tailsitter and tilt rotor
//!   both on fails "set TAILSIT_ENABLE 0 or TILT_ENABLE 0".
//! - Control surfaces: disarmed in FBWA the surfaces work against a tilt, the
//!   way `app/src/lib/surfaces.ts` tells the pilot (AHRS_TRIM stands in for
//!   tilting the airframe by hand); AUTOTUNE has its level and axes.
//!
//! When `MAVCRAFT_PLANE_WIZARD_DUMP` names a folder, the parameters are
//! written there (`plane.json`, `quadplane.json`, `quadplane-after.json`,
//! `quadplane-both.json`) and `app/src/lib/planeWizard.sitl.test.ts` checks
//! the wizard's steps and states on exactly what SITL reported.
//!
//! Runs only when `ARDUPILOT_SITL_PLANE` points at an `arduplane` SITL binary
//! (`ARDUPILOT_DEFAULTS` at a folder with plane.parm); otherwise it skips.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 76 (TCP 6520): no other SITL test uses it.
const INSTANCE: u16 = 76;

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
    fn start(bin: &str) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-plane-wizard-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", "plane", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(d) = std::env::var("ARDUPILOT_DEFAULTS") {
            let p = format!("{d}/plane.parm");
            if Path::new(&p).exists() {
                c.args(["--defaults", &p]);
            }
        }
        let child = c.spawn().expect("start arduplane SITL");
        Sitl { child, dir }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Link {
    gcs: Gcs,
    loaded: Arc<Mutex<bool>>,
    texts: Arc<Mutex<Vec<String>>>,
}

fn connect() -> Link {
    let loaded = Arc::new(Mutex::new(false));
    let texts = Arc::new(Mutex::new(Vec::new()));
    let (l, tx) = (loaded.clone(), texts.clone());
    let gcs = Gcs::new(Arc::new(move |e| match e {
        CoreEvent::ParamsLoaded { .. } => *l.lock().unwrap() = true,
        CoreEvent::StatusText(s) => tx.lock().unwrap().push(s.text.clone()),
        _ => {}
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    Link { gcs, loaded, texts }
}

impl Link {
    /// Download all parameters again, so the values come from the vehicle.
    fn reload(&self) -> BTreeMap<String, f64> {
        *self.loaded.lock().unwrap() = false;
        self.gcs.fetch_params().expect("fetch params");
        wait_until("params again", Duration::from_secs(180), || {
            *self.loaded.lock().unwrap()
        });
        self.gcs
            .params()
            .into_iter()
            .map(|p| (p.name, p.value))
            .collect()
    }

    fn set(&self, writes: &[(&str, f64)]) {
        let values: Vec<(String, f64)> = writes.iter().map(|(n, v)| (n.to_string(), *v)).collect();
        self.gcs.set_params(&values).expect("write parameters");
    }

    /// Run the pre-arm checks and wait for a STATUSTEXT containing `want`.
    fn prearm_says(&self, want: &str) {
        self.texts.lock().unwrap().clear();
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(30) {
            let _ = self.gcs.run_prearm_checks();
            sleep(Duration::from_secs(2));
            if self.texts.lock().unwrap().iter().any(|s| s.contains(want)) {
                return;
            }
        }
        panic!(
            "no pre-arm message with {want:?}; got {:?}",
            self.texts.lock().unwrap()
        );
    }

    /// Reboot as the Setup pages' Reboot button does, and come back.
    fn reboot(self) -> Link {
        // The ACK can be lost as SITL restarts; the checks after show it did.
        match self.gcs.reboot() {
            Ok(()) => eprintln!("reboot accepted"),
            Err(mavcraft_core::Error::Timeout(_)) => eprintln!("reboot: no ACK"),
            Err(e) => panic!("reboot: {e}"),
        }
        self.gcs.disconnect();
        drop(self);
        sleep(Duration::from_secs(3));
        connect()
    }
}

fn dump(name: &str, p: &BTreeMap<String, f64>) {
    if let Ok(dir) = std::env::var("MAVCRAFT_PLANE_WIZARD_DUMP") {
        std::fs::create_dir_all(&dir).unwrap();
        let path = PathBuf::from(dir).join(name);
        std::fs::write(&path, serde_json::to_string_pretty(p).unwrap()).unwrap();
        eprintln!("wrote {}", path.display());
    }
}

fn get(p: &BTreeMap<String, f64>, n: &str) -> f64 {
    *p.get(n).unwrap_or_else(|| panic!("{n} missing"))
}

/// Setup › Control surfaces, first step: with no output reversed a higher PWM is
/// the right aileron up, the elevator up and the rudder right.
fn surfaces_against_a_tilt(link: &Link) {
    let tilt = |param: &str, v: f64, what: &str, ok: &dyn Fn(&[u16]) -> bool| {
        link.set(&[(param, v)]);
        wait_until(what, Duration::from_secs(20), || {
            let t = link.gcs.telemetry();
            !t.armed && t.mode == "FBWA" && ok(&t.servo)
        });
        link.set(&[(param, 0.0)]);
    };
    link.gcs.set_mode("FBWA").expect("FBWA while disarmed");
    // A trim of the board the other way reads as a tilt: -0.17 rad is 10° right, or 10° nose up.
    let (ail, elev, rud) = (0, 1, 3);
    tilt(
        "AHRS_TRIM_X",
        -0.17,
        "roll left against a tilt right",
        &|s| s[ail] < 1400 && s[rud] < 1450,
    );
    tilt(
        "AHRS_TRIM_X",
        0.17,
        "roll right against a tilt left",
        &|s| s[ail] > 1600 && s[rud] > 1550,
    );
    tilt(
        "AHRS_TRIM_Y",
        -0.17,
        "elevator down with the nose up",
        &|s| s[elev] < 1300,
    );
    tilt(
        "AHRS_TRIM_Y",
        0.17,
        "elevator up with the nose down",
        &|s| s[elev] > 1600,
    );
    // The page puts the mode back when it closes.
    link.gcs.set_mode("MANUAL").expect("MANUAL");
}

#[test]
fn ardupilot_plane_wizard_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    let link = connect();

    // A plain plane: VTOL off, the plane loop rate, RTL_ALTITUDE in metres.
    let plane = link.reload();
    assert_eq!(get(&plane, "Q_ENABLE"), 0.0);
    assert_eq!(get(&plane, "SCHED_LOOP_RATE"), 50.0);
    assert_eq!(get(&plane, "RTL_ALTITUDE"), 100.0);
    assert!(
        !plane.contains_key("Q_M_PWM_TYPE"),
        "Q_M_ shows before VTOL is on"
    );
    dump("plane.json", &plane);
    surfaces_against_a_tilt(&link);
    assert!(plane.contains_key("AUTOTUNE_LEVEL") && plane.contains_key("AUTOTUNE_AXES"));

    // RTL altitude: the Return altitude page writes RTL_ALTITUDE.
    link.set(&[("RTL_ALTITUDE", 80.0)]);

    // VTOL: "Yes, it takes off vertically" writes Q_ENABLE 1, then a reboot.
    link.set(&[("Q_ENABLE", 1.0)]);
    let link = link.reboot();
    let quad = link.reload();
    assert_eq!(get(&quad, "Q_ENABLE"), 1.0);
    assert_eq!(get(&quad, "RTL_ALTITUDE"), 80.0);
    // ArduPlane sets 300 Hz itself once VTOL is on (Plane::load_parameters).
    assert_eq!(get(&quad, "SCHED_LOOP_RATE"), 300.0);
    for (out, motor) in [(5, 33.0), (6, 34.0), (7, 35.0), (8, 36.0)] {
        assert_eq!(
            get(&quad, &format!("SERVO{out}_FUNCTION")),
            motor,
            "SERVO{out}"
        );
    }
    for n in [
        "Q_FRAME_CLASS",
        "Q_M_PWM_TYPE",
        "Q_M_PWM_MIN",
        "Q_M_SPIN_ARM",
        "Q_A_THR_MIX_MAN",
        "Q_M_THST_HOVER",
        "Q_ESC_CAL",
        "QWIK_ENABLE",
        "Q_TILT_ENABLE",
        "Q_TAILSIT_ENABLE",
        "Q_RTL_MODE",
    ] {
        assert!(quad.contains_key(n), "{n} missing after VTOL on");
    }
    // Group switches hide their other parameters until they are on.
    assert!(!quad.contains_key("QWIK_AXES"));
    assert!(!quad.contains_key("Q_TILT_TYPE"));
    dump("quadplane.json", &quad);

    // Motors and ESCs: spin when armed above minimum throttle fails the motor checks.
    link.set(&[("Q_M_SPIN_ARM", 0.2), ("Q_M_SPIN_MIN", 0.15)]);
    link.prearm_says("Q_M_SPIN_ARM > Q_M_SPIN_MIN");
    link.set(&[("Q_M_SPIN_ARM", 0.1), ("Q_M_SPIN_MIN", 0.15)]);

    // Loop rate: below 100 Hz (after the reboot it needs) ArduPlane won't arm.
    link.set(&[("SCHED_LOOP_RATE", 50.0)]);
    let link = link.reboot();
    link.prearm_says("quadplane needs SCHED_LOOP_RATE >= 100");
    // The page's "Set 300 Hz".
    link.set(&[("SCHED_LOOP_RATE", 300.0)]);
    let link = link.reboot();

    // First hover: the page's first-flight values (only Q_M_THST_HOVER differs from the defaults).
    link.set(&[("Q_M_THST_HOVER", 0.25)]);

    // Quicktune: turn it on, read the list again, give it a switch.
    link.set(&[("QWIK_ENABLE", 1.0)]);
    let p = link.reload();
    assert_eq!(
        get(&p, "QWIK_AXES"),
        7.0,
        "QWIK_ parameters after QWIK_ENABLE"
    );
    link.set(&[("RC7_OPTION", 181.0)]);

    // Servo outputs: safe travel on the control surfaces (aileron, elevator, rudder on 1, 2, 4).
    let surfaces: Vec<u32> = (1..=16)
        .filter(|n| matches!(p.get(&format!("SERVO{n}_FUNCTION")).copied(), Some(f) if [4.0, 19.0, 21.0].contains(&f)))
        .collect();
    assert_eq!(surfaces, vec![1, 2, 4]);
    for n in &surfaces {
        link.set(&[
            (&format!("SERVO{n}_MIN"), 1400.0),
            (&format!("SERVO{n}_TRIM"), 1500.0),
            (&format!("SERVO{n}_MAX"), 1600.0),
        ]);
    }

    // Tilt rotors on: their type and mask appear on the next read, no reboot.
    link.set(&[("Q_TILT_ENABLE", 1.0)]);
    let after = link.reload();
    assert_eq!(get(&after, "Q_M_THST_HOVER"), 0.25);
    assert_eq!(get(&after, "RC7_OPTION"), 181.0);
    for n in &surfaces {
        assert_eq!(get(&after, &format!("SERVO{n}_MIN")), 1400.0);
        assert_eq!(get(&after, &format!("SERVO{n}_TRIM")), 1500.0);
        assert_eq!(get(&after, &format!("SERVO{n}_MAX")), 1600.0);
    }
    assert!(after.contains_key("Q_TILT_TYPE") && after.contains_key("Q_TILT_MASK"));
    dump("quadplane-after.json", &after);

    // Tailsitter and tilt rotor both on: refused (and at boot it would stop the autopilot).
    link.set(&[("Q_TAILSIT_ENABLE", 1.0)]);
    link.prearm_says("set TAILSIT_ENABLE 0 or TILT_ENABLE 0");
    dump("quadplane-both.json", &link.reload());
    // "It's a tiltrotor" turns the tailsitter off again before anything reboots.
    link.set(&[("Q_TAILSIT_ENABLE", 0.0)]);
    assert_eq!(link.reload().get("Q_TAILSIT_ENABLE").copied(), Some(0.0));
}
