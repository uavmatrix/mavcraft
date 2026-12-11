//! The Fly view's controls against real ArduCopter SITL: each one must change
//! the vehicle the way the button says. Checked on what the vehicle reports
//! back (HEARTBEAT, SERVO_OUTPUT_RAW, RELAY_STATUS), not on what was sent.
//!
//! Covers the tuning pages' writes and the live tuning graph's capture, the
//! payload panel (a servo gimbal and a servo-triggered camera, found and
//! driven over gimbal and camera protocol v2), disarm, servo output, relay,
//! aux functions (and their per-vehicle check), the OSD layout write, the
//! motor test, compass-motor calibration, and stopping accelerometer and
//! compass calibration. Mode buttons, takeoff, mission, Return and Land
//! are in `ardupilot_sitl.rs`; Plane, QuadPlane and Rover in
//! `ardupilot_sitl_vehicles.rs`.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};

// Instance 2 (TCP 5780): never collides with the other copter test.
const INSTANCE: u16 = 2;

/// Outputs this test sets up on top of copter.parm.
const EXTRA_PARAMS: &str = "\
SERVO9_FUNCTION 0
RELAY1_FUNCTION 1
RELAY1_PIN 13
MNT1_TYPE 1
MNT1_PITCH_MIN -90
MNT1_PITCH_MAX 20
MNT1_YAW_MIN -90
MNT1_YAW_MAX 90
SERVO10_FUNCTION 7
SERVO11_FUNCTION 6
CAM1_TYPE 1
SERVO12_FUNCTION 10
OSD_TYPE 5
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
    fn start(bin: &str) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-controls-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let extra = dir.join("extra.parm");
        std::fs::write(&extra, EXTRA_PARAMS).unwrap();
        let mut defaults = vec![extra.display().to_string()];
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            defaults.insert(0, p);
        }
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &defaults.join(",")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start arducopter SITL");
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

/// Calibration events seen, with when they arrived.
#[derive(Default)]
struct CalLog {
    accel: Vec<(Instant, u32)>,
    mag: Vec<Instant>,
    /// Compass-motor status: when, the throttle (%) and current (A) it reported.
    mot: Vec<(Instant, f32, f32)>,
}

impl CalLog {
    fn accel_since(&self, t: Instant) -> Vec<u32> {
        self.accel
            .iter()
            .filter(|(at, _)| *at > t)
            .map(|(_, p)| *p)
            .collect()
    }
    fn mag_since(&self, t: Instant) -> usize {
        self.mag.iter().filter(|at| **at > t).count()
    }
    fn mot_since(&self, t: Instant) -> Vec<(f32, f32)> {
        self.mot
            .iter()
            .filter(|(at, _, _)| *at > t)
            .map(|(_, th, a)| (*th, *a))
            .collect()
    }
}

fn connect() -> (Gcs, Arc<Mutex<CalLog>>) {
    let loaded = Arc::new(Mutex::new(false));
    let cal = Arc::new(Mutex::new(CalLog::default()));
    let l = loaded.clone();
    let c = cal.clone();
    let gcs = Gcs::new(Arc::new(move |e| match e {
        CoreEvent::ParamsLoaded { .. } => *l.lock().unwrap() = true,
        CoreEvent::AccelCalPos { pos } => c.lock().unwrap().accel.push((Instant::now(), pos)),
        CoreEvent::MagCalProgress(_) => c.lock().unwrap().mag.push(Instant::now()),
        CoreEvent::CompassMot(m) => {
            c.lock()
                .unwrap()
                .mot
                .push((Instant::now(), m.throttle_pct, m.current))
        }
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
    (gcs, cal)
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
fn ardupilot_copter_controls_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    let (gcs, cal) = connect();
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });

    payload(&gcs);
    tuning(&gcs);
    osd(&gcs);

    // Servo output: SERVO9 has no function, so the vehicle drives it to
    // exactly the PWM we asked for, and reports it back.
    gcs.set_servo(9, 1700).unwrap();
    wait_until("servo 9 at 1700", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] == 1700
    });
    gcs.set_servo(9, 1200).unwrap();
    wait_until("servo 9 at 1200", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] == 1200
    });
    // Out-of-range values never leave the GCS.
    assert!(gcs.set_servo(9, 3000).is_err());
    assert!(gcs.set_servo(0, 1500).is_err());

    // Relay 1 (instance 0): on, then off, as RELAY_STATUS reports it.
    // ArduPilot sends RELAY_STATUS on request, as the Outputs drawer asks.
    gcs.set_message_rate(376, 2.0).unwrap();
    wait_until("relay 1 configured", Duration::from_secs(5), || {
        gcs.telemetry().relay_present & 1 == 1
    });
    gcs.set_relay(0, true).unwrap();
    wait_until("relay on", Duration::from_secs(5), || {
        gcs.telemetry().relay_on & 1 == 1
    });
    gcs.set_relay(0, false).unwrap();
    wait_until("relay off", Duration::from_secs(5), || {
        gcs.telemetry().relay_on & 1 == 0
    });

    // Aux function 18 (LAND mode) at its high position: the copter switches
    // to LAND (9). A Plane-only function is refused before sending.
    gcs.set_mode("LOITER").unwrap();
    gcs.aux_function(18, 2).unwrap();
    wait_until("LAND by aux function", Duration::from_secs(5), || {
        gcs.telemetry().custom_mode == 9
    });
    assert!(matches!(
        gcs.aux_function(183, 2), // Plane's AUTOLAND
        Err(Error::NotForVehicle(_))
    ));

    // Motor test: motor 1 is test order A, the front motor, which is
    // output 3 on a + frame. It alone runs at 20 % (1200 µs), then stops.
    gcs.motor_test(1, 20.0, 2.0, 1).unwrap();
    wait_until("motor A at 20 %", Duration::from_secs(3), || {
        let s = gcs.telemetry().servo;
        s[2] == 1200 && s[0] == 1000 && s[1] == 1000 && s[3] == 1000
    });
    wait_until("motor A stops", Duration::from_secs(6), || {
        gcs.telemetry().servo[2] == 1000
    });

    // Arm and disarm on the ground, as the slide does.
    gcs.set_mode("STABILIZE").unwrap();
    arm(&gcs);
    // Nothing that must not reach an armed vehicle gets through.
    assert!(matches!(gcs.reboot(), Err(Error::Armed)));
    assert!(matches!(gcs.motor_test(1, 20.0, 1.0, 1), Err(Error::Armed)));
    gcs.arm(false, false).unwrap();
    wait_until("disarmed", Duration::from_secs(5), || {
        !gcs.telemetry().armed
    });

    // Compass calibration: Cancel stops it on the vehicle, so progress stops.
    gcs.mag_cal_start(0, false).unwrap();
    let t = Instant::now();
    wait_until("compass progress", Duration::from_secs(10), || {
        cal.lock().unwrap().mag_since(t) > 3
    });
    gcs.mag_cal_cancel(0).unwrap();
    sleep(Duration::from_secs(1)); // messages already on the way
    let t = Instant::now();
    sleep(Duration::from_secs(3));
    assert_eq!(
        cal.lock().unwrap().mag_since(t),
        0,
        "compass calibration still running after cancel"
    );

    // Compass-motor calibration: the vehicle reports its status, runs the
    // motors from the pilot's throttle (an RC override here) and measures
    // their current, and Finish (a COMMAND_ACK) ends it with the motors
    // stopped, the vehicle disarmed and the compensation saved. While it runs
    // ArduCopter sends only COMPASSMOT_STATUS, so the current is the proof.
    gcs.compassmot_start().unwrap();
    let t = Instant::now();
    wait_until("compassmot status", Duration::from_secs(5), || {
        cal.lock().unwrap().mot_since(t).len() >= 2
    });
    let (sys, comp) = gcs.target();
    let throttle = |pwm: u16| {
        mavcraft_core::mavlink::dialects::ardupilotmega::MavMessage::RC_CHANNELS_OVERRIDE(
            mavcraft_core::mavlink::dialects::ardupilotmega::RC_CHANNELS_OVERRIDE_DATA {
                target_system: sys,
                target_component: comp,
                chan3_raw: pwm,
                ..Default::default()
            },
        )
    };
    let t = Instant::now();
    wait_until(
        "throttle reaches the vehicle",
        Duration::from_secs(10),
        || {
            gcs.send(&throttle(1500)).unwrap();
            cal.lock()
                .unwrap()
                .mot_since(t)
                .iter()
                .any(|(th, _)| *th > 30.0)
        },
    );
    // The motors draw current: the vehicle measures it while they run.
    let t = Instant::now();
    wait_until("motors draw current", Duration::from_secs(5), || {
        gcs.send(&throttle(1500)).unwrap();
        let s = cal.lock().unwrap().mot_since(t);
        s.iter().any(|(_, a)| *a > 3.0)
    });
    for _ in 0..30 {
        gcs.send(&throttle(1500)).unwrap();
        sleep(Duration::from_millis(100));
    }
    gcs.send(&throttle(1000)).unwrap();
    sleep(Duration::from_millis(500));
    gcs.compassmot_stop().unwrap();
    gcs.send(&throttle(0)).unwrap(); // hand the channel back to the radio
    sleep(Duration::from_secs(1)); // messages already on the way
    let t = Instant::now();
    sleep(Duration::from_secs(2));
    assert!(
        cal.lock().unwrap().mot_since(t).is_empty(),
        "compassmot still running after Finish"
    );
    wait_until("motors stopped", Duration::from_secs(5), || {
        gcs.telemetry().servo[..4].iter().all(|v| *v <= 1000)
    });
    assert!(!gcs.telemetry().armed);
    wait_until("compassmot result", Duration::from_secs(5), || {
        gcs.status_messages()
            .iter()
            .any(|s| s.text.starts_with("Calibration successful"))
    });

    // 6-position accelerometer calibration. ArduPilot keeps asking for the
    // position (about once a second) and has no command to stop it, so Cancel
    // reboots the vehicle. After the reboot it asks for nothing, and a new
    // calibration starts again from position 1, not where the old one was.
    gcs.accel_cal_start(mavcraft_core::calibration::AccelCal::Full)
        .unwrap();
    let t = Instant::now();
    wait_until("position 1, asked again", Duration::from_secs(10), || {
        cal.lock()
            .unwrap()
            .accel_since(t)
            .iter()
            .filter(|p| **p == 1)
            .count()
            >= 2
    });
    gcs.accel_cal_next(1).unwrap();
    let t = Instant::now();
    wait_until("position 2", Duration::from_secs(10), || {
        cal.lock().unwrap().accel_since(t).contains(&2)
    });
    let seq = gcs.telemetry().seq;
    gcs.accel_cal_cancel().unwrap();
    wait_until("vehicle back after reboot", Duration::from_secs(90), || {
        gcs.target().0 == 1 && !gcs.is_reconnecting() && gcs.telemetry().seq > seq + 50
    });
    let t = Instant::now();
    sleep(Duration::from_secs(4));
    assert!(
        cal.lock().unwrap().accel_since(t).is_empty(),
        "accelerometer calibration still asking after cancel"
    );
    let t = Instant::now();
    let t0 = Instant::now();
    while gcs
        .accel_cal_start(mavcraft_core::calibration::AccelCal::Full)
        .is_err()
    {
        assert!(
            t0.elapsed() < Duration::from_secs(60),
            "accel calibration never restarted"
        );
        sleep(Duration::from_secs(2));
    }
    wait_until("fresh position 1", Duration::from_secs(10), || {
        cal.lock().unwrap().accel_since(t).first() == Some(&1)
    });
    assert!(!cal.lock().unwrap().accel_since(t).contains(&2));
    gcs.accel_cal_cancel().unwrap();
    gcs.disconnect();
}

/// The tuning pages and graph: a gain written the way the review writes it
/// reads back, and switching on PID_TUNING for roll makes the vehicle send it,
/// captured sample by sample at the graph's rate.
fn tuning(gcs: &Gcs) {
    let was = gcs.param("ATC_RAT_RLL_P").expect("ATC_RAT_RLL_P loaded");
    let want = ((was * 1.1) * 1000.0).round() / 1000.0;
    gcs.set_param("ATC_RAT_RLL_P", want).unwrap();
    wait_until("ATC_RAT_RLL_P written", Duration::from_secs(5), || {
        gcs.param("ATC_RAT_RLL_P")
            .is_some_and(|v| (v - want).abs() < 1e-4)
    });
    gcs.set_param("ATC_RAT_RLL_P", was).unwrap();

    gcs.set_param("GCS_PID_MASK", 1.0).unwrap();
    let keys: Vec<String> = vec![
        "PID_TUNING#1.desired".into(),
        "PID_TUNING#1.achieved".into(),
        "ATTITUDE.roll".into(),
    ];
    gcs.scope_watch(&keys);
    gcs.scope_rates(&keys, Some(25.0));
    let mut counts = [0usize; 3];
    wait_until(
        "PID_TUNING roll and ATTITUDE captured",
        Duration::from_secs(10),
        || {
            let d = gcs.scope_drain();
            for (c, s) in counts.iter_mut().zip(&d.series) {
                *c += s.len() / 2;
            }
            counts.iter().all(|&c| c >= 20)
        },
    );
    // Nothing but roll: pitch PID_TUNING was not switched on.
    gcs.scope_watch(&["PID_TUNING#2.desired".into()]);
    sleep(Duration::from_secs(1));
    assert!(gcs.scope_drain().series[0].is_empty());
    gcs.scope_watch(&[]);
    gcs.scope_rates(&[], None);
    gcs.set_param("GCS_PID_MASK", 0.0).unwrap();
}

/// The OSD editor's Write: one batch of OSDn_* parameters, which the vehicle
/// must store as sent (it echoes each one back). OSD_TYPE 5 (MSP DisplayPort)
/// comes from EXTRA_PARAMS, so the screens' items exist from boot.
fn osd(gcs: &Gcs) {
    for name in [
        "OSD1_ALTITUDE_X",
        "OSD1_WIND_EN",
        "OSD2_ENABLE",
        "OSD1_TXT_RES",
        "OSD_CHAN",
    ] {
        assert!(gcs.param(name).is_some(), "{name} missing with OSD_TYPE 5");
    }
    // Moves on SD, an item switched on, screen 2 on, and an HD position past
    // column 29 (valid once screen 1 is 50x18).
    let writes: Vec<(String, f64)> = [
        ("OSD1_TXT_RES", 1.0),
        ("OSD1_ALTITUDE_X", 44.0),
        ("OSD1_ALTITUDE_Y", 17.0),
        ("OSD1_WIND_EN", 1.0),
        ("OSD1_WIND_X", 3.0),
        ("OSD1_WIND_Y", 12.0),
        ("OSD2_ENABLE", 1.0),
        ("OSD_CHAN", 8.0),
        ("OSD_SW_METHOD", 1.0),
    ]
    .iter()
    .map(|(n, v)| (n.to_string(), *v))
    .collect();
    assert_eq!(gcs.set_params(&writes).unwrap(), writes.len());
    for (name, v) in &writes {
        assert_eq!(gcs.param(name), Some(*v), "{name} after the OSD write");
    }
    // Back to the defaults so the rest of the run sees a plain vehicle.
    let undo: Vec<(String, f64)> = [
        ("OSD2_ENABLE", 0.0),
        ("OSD_CHAN", 0.0),
        ("OSD_SW_METHOD", 0.0),
    ]
    .iter()
    .map(|(n, v)| (n.to_string(), *v))
    .collect();
    gcs.set_params(&undo).unwrap();
}

/// The payload panel: the servo gimbal answers as a gimbal manager (v2) and
/// moves where it is told, as GIMBAL_DEVICE_ATTITUDE_STATUS and its servo
/// outputs report; the camera takes a picture.
fn payload(gcs: &Gcs) {
    use mavcraft_core::payload::{PartRef, Protocol, Search};
    wait_until("payload search", Duration::from_secs(20), || {
        gcs.payload().search == Search::Done
    });
    let p = gcs.payload();
    eprintln!("payload: {p:?}");
    let g = p.gimbals.first().expect("the servo gimbal is found");
    assert_eq!(g.protocol, Protocol::V2, "ArduPilot is a gimbal manager");
    assert!(
        (g.pitch_min + 90.0).abs() < 0.5 && (g.pitch_max - 20.0).abs() < 0.5,
        "{g:?}"
    );
    let gr = PartRef {
        comp: g.comp,
        device: g.device,
    };
    let at = |pitch: f32, yaw: f32| {
        let g = &gcs.payload().gimbals[0];
        g.pitch.is_some_and(|p| (p - pitch).abs() < 2.0)
            && g.yaw.is_some_and(|y| (y - yaw).abs() < 2.0)
    };
    gcs.gimbal_point(gr, 0.0, 0.0, false, true).unwrap();
    wait_until("gimbal level", Duration::from_secs(5), || at(0.0, 0.0));
    // SERVO_OUTPUT_RAW streams slower than the gimbal attitude, so let the
    // outputs catch up before reading them.
    sleep(Duration::from_secs(1));
    let tilt0 = gcs.telemetry().servo[9];
    gcs.gimbal_point(gr, -45.0, 30.0, false, true).unwrap();
    wait_until("gimbal at -45, 30", Duration::from_secs(5), || {
        at(-45.0, 30.0)
    });
    wait_until("tilt servo follows", Duration::from_secs(5), || {
        gcs.telemetry().servo[9].abs_diff(tilt0) > 50
    });
    // Rates: up for a second, then stopped.
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(1) {
        gcs.gimbal_rate(gr, 20.0, 0.0).unwrap();
        sleep(Duration::from_millis(80));
    }
    gcs.gimbal_rate(gr, 0.0, 0.0).unwrap();
    sleep(Duration::from_millis(500));
    let p1 = gcs.payload().gimbals[0].pitch.unwrap();
    assert!(p1 > -40.0, "rate moved it up from -45: {p1}");
    sleep(Duration::from_secs(1));
    let p2 = gcs.payload().gimbals[0].pitch.unwrap();
    assert!((p2 - p1).abs() < 2.0, "stopped: {p1} then {p2}");
    // Tap to aim: a click below and right of the centre of a 60° x 40°
    // picture turns the gimbal down and right by the matching angles.
    gcs.gimbal_point(gr, -30.0, 0.0, false, true).unwrap();
    wait_until("gimbal at -30, 0", Duration::from_secs(5), || {
        at(-30.0, 0.0)
    });
    gcs.gimbal_aim_image(gr, 0.5, 0.5, 60.0, 40.0).unwrap();
    wait_until(
        "gimbal aimed at the tapped spot",
        Duration::from_secs(5),
        || at(-38.5, 20.4),
    );
    // Nadir, as the panel's button sends it.
    gcs.gimbal_point(gr, -90.0, 0.0, false, true).unwrap();
    wait_until("gimbal at nadir", Duration::from_secs(5), || at(-90.0, 0.0));

    // The camera: found (protocol v2 on 4.5+) and takes a picture.
    let c = p.cameras.first().expect("the servo camera is found");
    assert!(c.can_photo, "{c:?}");
    let cr = PartRef {
        comp: c.comp,
        device: c.device,
    };
    let fb = || gcs.field_values(&["CAMERA_FEEDBACK.img_idx".to_string()])[0];
    let before = fb();
    gcs.camera_photo(cr).unwrap();
    wait_until("camera feedback", Duration::from_secs(5), || {
        fb().is_some() && fb() != before
    });
}
