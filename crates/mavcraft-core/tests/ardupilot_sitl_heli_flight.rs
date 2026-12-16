//! A traditional helicopter flown with MavCraft against real ArduCopter heli
//! SITL: arm with the motor interlock off, interlock on and the rotor runs
//! up, Takeoff in GUIDED, Fly to a point, Return lands at home and disarms.
//! The pilot's interlock switch (RC8) and collective are sent as RC
//! override, as a radio would.
//!
//! Runs only when `ARDUPILOT_SITL_HELI` points at an `arducopter-heli` SITL
//! binary (and `ARDUPILOT_HELI_PARAMS` at copter-heli.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::mavlink::dialects::ardupilotmega::{MavMessage, RC_CHANNELS_OVERRIDE_DATA};
use mavcraft_core::{geo, CoreEvent, Gcs, LinkConfig};

#[path = "support/sane.rs"]
mod sane;

// Instance 74 (TCP 6500): clear of the other SITL tests.
const INSTANCE: u16 = 74;

// Swash servos on 1-3, tail on 4, main rotor on 8 (HeliRSC), interlock on
// RC8, as in the heli setup test.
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
const RSC: usize = 7;
// Rotor output at H_RSC_SETPOINT 66 %, between SERVO8_MIN 1000 and MAX 2000.
const RSC_RUNNING: u16 = 1650;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(200));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Sends the pilot's collective (RC3) and interlock (RC8) as RC override
/// every 200 ms until dropped.
struct Radio {
    interlock: Arc<AtomicU16>,
    stop: Arc<AtomicBool>,
}

impl Radio {
    fn start(gcs: &Gcs) -> Radio {
        let interlock = Arc::new(AtomicU16::new(1000));
        let stop = Arc::new(AtomicBool::new(false));
        let (g, il, st) = (gcs.clone(), interlock.clone(), stop.clone());
        std::thread::spawn(move || {
            while !st.load(Ordering::Relaxed) {
                let (sys, comp) = g.target();
                let _ = g.send(&MavMessage::RC_CHANNELS_OVERRIDE(
                    RC_CHANNELS_OVERRIDE_DATA {
                        target_system: sys,
                        target_component: comp,
                        chan1_raw: 1500,
                        chan2_raw: 1500,
                        // Mid collective: GUIDED holds height there.
                        chan3_raw: 1500,
                        chan4_raw: 1500,
                        chan8_raw: il.load(Ordering::Relaxed),
                        ..Default::default()
                    },
                ));
                sleep(Duration::from_millis(200));
            }
        });
        Radio { interlock, stop }
    }
}

impl Drop for Radio {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

#[test]
fn ardupilot_heli_flies_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_HELI") else {
        eprintln!("ARDUPILOT_SITL_HELI not set: skipping");
        return;
    };
    let dir =
        std::env::temp_dir().join(format!("mavcraft-sitl-heli-flight-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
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
    let _sitl = Sitl { child, dir };

    let events: Arc<Mutex<Vec<CoreEvent>>> = Default::default();
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.pair_trusted(&[1]);
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP", Duration::from_secs(30), || gcs.connect(&tcp).is_ok());
    wait_until("vehicle", Duration::from_secs(60), || gcs.target().0 == 1);
    wait_until("parameters", Duration::from_secs(180), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    wait_until("position and home", Duration::from_secs(120), || {
        let t = gcs.telemetry();
        t.has_position && t.has_home
    });
    assert_eq!(gcs.vehicle_kind().class, VehicleClass::Copter);

    // Arm in GUIDED with the interlock off (the rotor stays stopped).
    let radio = Radio::start(&gcs);
    gcs.set_mode("GUIDED").unwrap();
    let t0 = Instant::now();
    while let Err(e) = gcs.arm(true, false) {
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "never armed: {e} {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
    assert!(gcs.telemetry().servo[RSC] < 1100, "rotor stopped");

    // Interlock on: the rotor runs up to its set point.
    radio.interlock.store(2000, Ordering::Relaxed);
    wait_until("rotor run-up", Duration::from_secs(20), || {
        gcs.telemetry().servo[RSC] >= RSC_RUNNING
    });
    // The simulated rotor itself takes about 20 s to reach flying speed.
    sleep(Duration::from_secs(20));

    // Takeoff, as the Fly view's button sends it.
    gcs.takeoff(15.0).unwrap();
    let t0 = Instant::now();
    while gcs.telemetry().alt_rel <= 13.0 {
        let t = gcs.telemetry();
        sane::check(&t);
        assert!(
            t0.elapsed() < Duration::from_secs(90),
            "never climbed: {} m, {} armed {} rsc {}, {:?}",
            t.alt_rel,
            t.mode,
            t.armed,
            t.servo[RSC],
            gcs.status_messages()
                .iter()
                .rev()
                .take(8)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_millis(500));
    }

    // Fly to a point 60 m north at 20 m.
    let t = gcs.telemetry();
    let (lat, lon) = geo::offset(t.home_lat, t.home_lon, 0.0, 60.0);
    let job = gcs
        .fleet_run(
            FleetAction::FlyTo {
                lat,
                lon,
                alt: 20.0,
                points: vec![],
            },
            vec![1],
        )
        .unwrap();
    wait_until("fly-to accepted", Duration::from_secs(30), || {
        events.lock().unwrap().iter().any(|e| {
            matches!(e, CoreEvent::FleetJob(j) if j.job == job
                && matches!(j.step, FleetStep::Done | FleetStep::Failed { .. }))
        })
    });
    wait_until("at the point", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        geo::distance(t.lat, t.lon, lat, lon) < 5.0 && (t.alt_rel - 20.0).abs() < 2.0
    });

    // Return: flies home, lands and disarms.
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    wait_until("landed and disarmed", Duration::from_secs(180), || {
        let t = gcs.telemetry();
        sane::check(&t);
        !t.armed
    });
    let t = gcs.telemetry();
    let d = geo::distance(t.lat, t.lon, t.home_lat, t.home_lon);
    assert!(d < 5.0, "landed {d:.1} m from home");
    drop(radio);
    gcs.disconnect();
}
