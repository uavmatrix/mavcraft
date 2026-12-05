//! Traditional helicopter setup against real ArduCopter heli SITL (single
//! rotor, H3-120 swashplate): the Setup pages' servo test, collective range,
//! collective direction and rotor speed controller must move the vehicle's
//! outputs the way the page says. Checked on SERVO_OUTPUT_RAW, not on what
//! was sent.
//!
//! Runs only when `ARDUPILOT_SITL_HELI` points at an `arducopter-heli` SITL
//! binary (and `ARDUPILOT_HELI_PARAMS` at copter-heli.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mavlink::dialects::ardupilotmega::{MavMessage, RC_CHANNELS_OVERRIDE_DATA};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 11 (TCP 5870): its own port, away from the other SITL tests.
const INSTANCE: u16 = 11;

// Swash servos on 1-3 (Motor1-3), tail on 4 (Motor4), main rotor on 8
// (HeliRSC), interlock on RC8: spelled out so the test doesn't depend on
// the firmware's defaults.
const EXTRA_PARAMS: &str = "\
SERVO1_FUNCTION 33
SERVO2_FUNCTION 34
SERVO3_FUNCTION 35
SERVO4_FUNCTION 36
SERVO8_FUNCTION 31
RC8_OPTION 32
H_RSC_RAMP_TIME 1
H_RSC_RUNUP_TIME 3
";

const SWASH: [usize; 3] = [0, 1, 2];
const TAIL: usize = 3;
const RSC: usize = 7;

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
        let dir = std::env::temp_dir().join(format!("mavcraft-sitl-heli-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let extra = dir.join("extra.parm");
        std::fs::write(&extra, EXTRA_PARAMS).unwrap();
        let mut defaults = vec![extra.display().to_string()];
        if let Ok(p) = std::env::var("ARDUPILOT_HELI_PARAMS") {
            defaults.insert(0, p);
        }
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "heli", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &defaults.join(",")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start arducopter-heli SITL");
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

fn connect() -> Gcs {
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::ParamsLoaded { .. } = e {
            *l.lock().unwrap() = true;
        }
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
    gcs
}

fn servo(gcs: &Gcs, i: usize) -> i32 {
    gcs.telemetry().servo[i] as i32
}

/// Wait until output `i` sits within `tol` µs of `want`.
fn servo_near(gcs: &Gcs, what: &str, i: usize, want: f64, tol: f64) {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(15) {
        if (servo(gcs, i) as f64 - want).abs() <= tol {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!(
        "{what}: output {} is {} µs, expected {want:.0} ± {tol}",
        i + 1,
        servo(gcs, i)
    );
}

fn set(gcs: &Gcs, name: &str, v: f64) {
    let got = gcs
        .set_param(name, v)
        .unwrap_or_else(|e| panic!("write {name} = {v}: {e:?}"));
    assert!(
        (got - v).abs() < 1e-3,
        "{name}: wrote {v}, vehicle has {got}"
    );
}

/// The pilot's sticks: collective (RC3) and the interlock switch (RC8).
fn sticks(gcs: &Gcs, collective: u16, interlock: u16) {
    let (sys, comp) = gcs.target();
    gcs.send(&MavMessage::RC_CHANNELS_OVERRIDE(
        RC_CHANNELS_OVERRIDE_DATA {
            target_system: sys,
            target_component: comp,
            chan1_raw: 1500,
            chan2_raw: 1500,
            chan3_raw: collective,
            chan4_raw: 1500,
            chan8_raw: interlock,
            ..Default::default()
        },
    ))
    .unwrap();
}

#[test]
fn ardupilot_heli_setup_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_HELI") else {
        eprintln!("ARDUPILOT_SITL_HELI not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    let gcs = connect();

    // What the UI uses to tell a heli (lib/heli.ts heliFrame): H_RSC_MODE,
    // and H_SW_TYPE / H_TAIL_TYPE for a single rotor.
    for p in [
        "H_RSC_MODE",
        "H_SW_TYPE",
        "H_TAIL_TYPE",
        "H_COL_MIN",
        "H_SV_MAN",
    ] {
        assert!(gcs.param(p).is_some(), "heli firmware has {p}");
    }
    assert_eq!(gcs.param("FRAME_CLASS"), Some(6.0));
    assert_eq!(gcs.param("H_SW_TYPE"), Some(3.0), "H3-120 by default");
    assert!(gcs.param("H_SW2_TYPE").is_none(), "single rotor");
    wait_until("servo outputs", Duration::from_secs(10), || {
        servo(&gcs, 0) > 0
    });

    // Servo test: the swashplate holds min, zero-thrust and max collective.
    // With trims at 1500 each swash servo sits at H_COL_MIN / H_COL_MAX.
    let col_min = gcs.param("H_COL_MIN").unwrap();
    let col_max = gcs.param("H_COL_MAX").unwrap();
    set(&gcs, "H_SV_MAN", 4.0);
    for i in SWASH {
        servo_near(&gcs, "servo test min", i, col_min, 8.0);
    }
    let tail_min = servo(&gcs, TAIL);
    set(&gcs, "H_SV_MAN", 2.0);
    for i in SWASH {
        servo_near(&gcs, "servo test max", i, col_max, 8.0);
    }
    // Min and max also push the tail to either end.
    assert!(
        servo(&gcs, TAIL) - tail_min > 300,
        "tail moves across: {tail_min} -> {}",
        servo(&gcs, TAIL)
    );
    // Zero thrust: the blade pitch the page shows maps back to this PWM.
    let (a0, a1) = (
        gcs.param("H_COL_ANG_MIN").unwrap(),
        gcs.param("H_COL_ANG_MAX").unwrap(),
    );
    set(&gcs, "H_COL_ZERO_THRST", 0.0);
    set(&gcs, "H_SV_MAN", 3.0);
    let zero = col_min + (0.0 - a0) / (a1 - a0) * (col_max - col_min);
    for i in SWASH {
        servo_near(&gcs, "servo test zero thrust", i, zero, 8.0);
    }

    // Collective range from the page: a new minimum moves the plate there.
    set(&gcs, "H_COL_MIN", 1400.0);
    set(&gcs, "H_SV_MAN", 4.0);
    for i in SWASH {
        servo_near(&gcs, "new collective minimum", i, 1400.0, 8.0);
    }
    // Collective direction reversed: minimum collective now drives the plate up.
    set(&gcs, "H_SW_COL_DIR", 1.0);
    for i in SWASH {
        servo_near(&gcs, "collective reversed", i, 3000.0 - 1400.0, 8.0);
    }
    set(&gcs, "H_SW_COL_DIR", 0.0);
    set(&gcs, "H_COL_MIN", col_min);

    // Servo test off: the plate is back under flight control, near the middle.
    set(&gcs, "H_SV_MAN", 0.0);
    sticks(&gcs, 1000, 1000);

    // Rotor speed controller, external governor setpoint (mode 2): armed
    // with the interlock off the rotor output idles; interlock on, it ramps
    // to the setpoint; a new setpoint from the page takes effect.
    set(&gcs, "H_RSC_MODE", 2.0);
    set(&gcs, "H_RSC_SETPOINT", 66.0);
    set(&gcs, "H_RSC_IDLE", 0.0);
    let (lo, hi) = (
        gcs.param("SERVO8_MIN").unwrap(),
        gcs.param("SERVO8_MAX").unwrap(),
    );
    let at = |pct: f64| lo + pct / 100.0 * (hi - lo);
    let t0 = Instant::now();
    loop {
        sticks(&gcs, 1000, 1000);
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
    sticks(&gcs, 1000, 1000);
    servo_near(&gcs, "rotor idle", RSC, at(0.0), 10.0);

    let keep = |interlock: u16, what: &str, want: f64| {
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(15) {
            sticks(&gcs, 1000, interlock);
            if (servo(&gcs, RSC) as f64 - want).abs() <= 10.0 {
                return;
            }
            sleep(Duration::from_millis(100));
        }
        panic!(
            "{what}: rotor output is {} µs, expected {want:.0}",
            servo(&gcs, RSC)
        );
    };
    keep(2000, "interlock on, setpoint 66%", at(66.0));
    set(&gcs, "H_RSC_SETPOINT", 80.0);
    keep(2000, "setpoint 80%", at(80.0));
    keep(1000, "interlock off", at(0.0));

    gcs.arm(false, false).unwrap();
    wait_until("disarmed", Duration::from_secs(5), || {
        !gcs.telemetry().armed
    });

    // The rest of the pages' values write and read back.
    for (p, v) in [
        ("H_RSC_THRCRV_50", 45.0),
        ("H_RSC_RUNUP_TIME", 12.0),
        ("H_TAIL_SPEED", 60.0),
        ("H_COL2YAW", 0.5),
        ("H_CYC_MAX", 2500.0),
    ] {
        set(&gcs, p, v);
    }

    // H3 generic: its servo positions and phase angle exist only once the
    // type is picked, and show after a parameter refresh (the page asks
    // for one when the type changes to H3 generic).
    assert!(gcs.param("H_SW_H3_PHANG").is_none());
    set(&gcs, "H_SW_TYPE", 0.0);
    let t = Instant::now();
    while gcs.param("H_SW_H3_PHANG").is_none() {
        assert!(
            t.elapsed() < Duration::from_secs(60),
            "H3 generic settings never appeared"
        );
        sleep(Duration::from_secs(1));
        gcs.fetch_params().unwrap();
    }
    set(&gcs, "H_SW_H3_PHANG", 5.0);
    set(&gcs, "H_SW_H3_SV3_POS", 175.0);
    set(&gcs, "H_SW_TYPE", 3.0);
}
