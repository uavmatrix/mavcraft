//! Parachute (CHUTE_*) against real ArduCopter SITL (`ARDUPILOT_SITL`), checked
//! on what the vehicle reports back (SERVO_OUTPUT_RAW, RELAY_STATUS, HEARTBEAT,
//! its "Parachute: ..." text), not on what was sent:
//!
//! - set up on a servo output (SERVO9_FUNCTION 27), it rests at CHUTE_SERVO_OFF;
//! - a release on the ground is refused ("Parachute: Landed"), and one with
//!   the parachute off is refused before it goes out;
//! - the ground test moves output 9 to CHUTE_SERVO_ON and back, and gives the
//!   output its Parachute function back;
//! - the same with a relay (RELAY2_FUNCTION 3): RELAY_STATUS shows it on, then off;
//! - flying at 30 m, a release stops the motors (disarms), moves the output to
//!   the release position after CHUTE_DELAY_MS and is reported as released.
//!
//! Skips when `ARDUPILOT_SITL` isn't set.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::parachute::{ChuteAction, ChuteOutput};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

const INSTANCE: u16 = 35;
const HOME: (f64, f64) = (-35.363261, 149.165230);
const ON: u16 = 1900;
const OFF: u16 = 1100;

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
    fn start(bin: &str, defaults: &[String]) -> Sitl {
        let dir = std::env::temp_dir().join(format!("mavcraft-sitl-chute-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", &format!("{},{},584,353", HOME.0, HOME.1)])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if !defaults.is_empty() {
            c.args(["--defaults", &defaults.join(",")]);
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

fn servo9(gcs: &Gcs) -> u16 {
    gcs.telemetry().servo[8]
}

/// Watch output 9 (or relay 2) on another thread while `f` runs: the highest
/// PWM seen, and whether the relay was seen on.
fn watching<T>(gcs: &Gcs, f: impl FnOnce() -> T) -> (T, u16, bool) {
    let stop = Arc::new(AtomicBool::new(false));
    let max = Arc::new(AtomicU16::new(0));
    let relay = Arc::new(AtomicBool::new(false));
    let (s, m, r, g) = (stop.clone(), max.clone(), relay.clone(), gcs.clone());
    let h = std::thread::spawn(move || {
        while !s.load(Ordering::SeqCst) {
            let t = g.telemetry();
            m.fetch_max(t.servo[8], Ordering::SeqCst);
            if t.relay_on & 0b10 != 0 {
                r.store(true, Ordering::SeqCst);
            }
            sleep(Duration::from_millis(20));
        }
    });
    let out = f();
    sleep(Duration::from_millis(300));
    stop.store(true, Ordering::SeqCst);
    h.join().unwrap();
    (
        out,
        max.load(Ordering::SeqCst),
        relay.load(Ordering::SeqCst),
    )
}

fn arm(gcs: &Gcs) {
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(
            t0.elapsed() < Duration::from_secs(150),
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
fn ardupilot_copter_parachute_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_PARAMS").into_iter().collect();
    let _sitl = Sitl::start(&bin, &defaults);
    let gcs = connect();

    // Off: a release is refused here, before it reaches the vehicle.
    assert_eq!(gcs.param("CHUTE_ENABLED"), Some(0.0));
    assert!(gcs.parachute(ChuteAction::Release, None).is_err());

    // Switched on, the rest of CHUTE_* appears after a parameter refresh.
    gcs.set_param("CHUTE_ENABLED", 1.0).unwrap();
    gcs.fetch_params().unwrap();
    for (n, v) in [
        ("CHUTE_TYPE", 10.0),
        ("CHUTE_SERVO_ON", ON as f64),
        ("CHUTE_SERVO_OFF", OFF as f64),
        ("CHUTE_ALT_MIN", 10.0),
        ("CHUTE_DELAY_MS", 500.0),
        ("SERVO9_FUNCTION", 27.0),
    ] {
        gcs.set_param(n, v).unwrap();
    }
    wait_until("output 9 at rest", Duration::from_secs(10), || {
        servo9(&gcs) == OFF
    });

    // On the ground a copter refuses a release, and says so.
    let refused = gcs.parachute(ChuteAction::Release, None);
    assert!(format!("{refused:?}").contains("Landed"), "{refused:?}");
    assert!(!gcs.telemetry().chute.released);
    assert_eq!(servo9(&gcs), OFF);

    // Ground test on the servo: to the release position and back, function restored.
    let (out, max, _) = watching(&gcs, || gcs.parachute_test(1500));
    assert_eq!(
        out.unwrap(),
        ChuteOutput::Servo {
            channel: 9,
            on: ON,
            off: OFF
        }
    );
    assert!(
        (ON - 20..=ON + 20).contains(&max),
        "output 9 peaked at {max}"
    );
    assert_eq!(gcs.param("SERVO9_FUNCTION"), Some(27.0));
    wait_until("output 9 back at rest", Duration::from_secs(5), || {
        servo9(&gcs) == OFF
    });
    assert!(!gcs.telemetry().chute.released);

    // The same on a relay (ArduPilot 4.5+: RELAYn_FUNCTION 3).
    if gcs.param("RELAY2_FUNCTION").is_some() {
        gcs.set_param("CHUTE_TYPE", 0.0).unwrap();
        gcs.set_param("RELAY2_FUNCTION", 3.0).unwrap();
        // RELAYn_PIN only shows up once the relay has a function.
        gcs.fetch_params().unwrap();
        if gcs.param("RELAY2_PIN").unwrap_or(-1.0) == -1.0 {
            gcs.set_param("RELAY2_PIN", 13.0).unwrap();
        }
        // ArduPilot sends RELAY_STATUS on request, as the Parachute page asks.
        gcs.set_message_rate(376, 10.0).unwrap();
        let (out, _, seen_on) = watching(&gcs, || gcs.parachute_test(1500));
        assert_eq!(out.unwrap(), ChuteOutput::Relay { instance: 1 });
        assert!(seen_on, "relay 2 never reported on");
        assert_eq!(gcs.param("RELAY2_FUNCTION"), Some(3.0));
        assert_eq!(gcs.telemetry().relay_on & 0b10, 0, "relay 2 left on");
        gcs.set_param("RELAY2_FUNCTION", 0.0).unwrap();
        gcs.set_param("CHUTE_TYPE", 10.0).unwrap();
    }

    // Armed, the ground test is refused.
    wait_until("position", Duration::from_secs(120), || {
        gcs.telemetry().has_position
    });
    gcs.set_mode("GUIDED").unwrap();
    arm(&gcs);
    assert!(gcs.parachute_test(1000).is_err());

    // In flight above CHUTE_ALT_MIN: released, motors stopped, output at release.
    gcs.takeoff(30.0).unwrap();
    wait_until("climb to 28 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 28.0
    });
    gcs.parachute(ChuteAction::Release, None).unwrap();
    wait_until("reported released", Duration::from_secs(5), || {
        gcs.telemetry().chute.released
    });
    wait_until("motors stopped", Duration::from_secs(5), || {
        !gcs.telemetry().armed
    });
    wait_until("output 9 at release", Duration::from_secs(5), || {
        (ON - 20..=ON + 20).contains(&servo9(&gcs))
    });
    // ArduPilot won't arm again until it reboots.
    assert!(gcs.arm(true, false).is_err());
    assert!(gcs.telemetry().chute.released);
}
