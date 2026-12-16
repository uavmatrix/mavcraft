//! Change speed (MAV_CMD_DO_CHANGE_SPEED) against real ArduPilot SITL: the
//! vehicle must actually fly at the speed the operator set, checked on the
//! speed it reports back (VFR_HUD), not on what was sent.
//!
//! - ArduCopter (`ARDUPILOT_SITL`): flying to a far point in Guided, it
//!   slows to 3 m/s ground speed and speeds up to 9 m/s when told.
//! - ArduPlane (`ARDUPILOT_SITL_PLANE`, `ARDUPILOT_DEFAULTS`): it refuses
//!   in TAKEOFF mode (only Auto and Guided take it); circling in Guided, its
//!   airspeed follows the set airspeed down and up.
//!
//! Each part skips when its binary isn't set.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::{geo, CoreEvent, Gcs, LinkConfig};

// Their own instances, so they never collide with another SITL test.
const COPTER_INSTANCE: u16 = 31;
const PLANE_INSTANCE: u16 = 32;
const HOME: (f64, f64) = (-35.363261, 149.165230);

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

impl Sitl {
    fn start(bin: &str, model: &str, defaults: &[String], instance: u16) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-speed-{model}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{instance}"))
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

type Jobs = Arc<Mutex<Vec<(u64, FleetStep)>>>;

fn connect(instance: u16) -> (Gcs, Jobs) {
    let loaded = Arc::new(Mutex::new(false));
    let jobs: Jobs = Arc::default();
    let (l, j) = (loaded.clone(), jobs.clone());
    let gcs = Gcs::new(Arc::new(move |e| match e {
        CoreEvent::ParamsLoaded { .. } => *l.lock().unwrap() = true,
        CoreEvent::FleetJob(f) => j.lock().unwrap().push((f.job, f.step)),
        _ => {}
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * instance,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    wait_until("fleet entry", Duration::from_secs(10), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 1 && v.commands.speed.is_some())
    });
    (gcs, jobs)
}

/// Run a Change speed job on vehicle 1 and return how it ended.
fn change_speed(gcs: &Gcs, jobs: &Jobs, speed: f32) -> FleetStep {
    let job = gcs
        .fleet_run(FleetAction::ChangeSpeed { speed }, vec![1])
        .unwrap();
    let mut end = None;
    wait_until("speed job", Duration::from_secs(15), || {
        end = jobs.lock().unwrap().iter().find_map(|(id, s)| {
            (*id == job
                && matches!(
                    s,
                    FleetStep::Done | FleetStep::Failed { .. } | FleetStep::Skipped { .. }
                ))
            .then(|| s.clone())
        });
        end.is_some()
    });
    end.unwrap()
}

/// Wait until `speed()` stays within `lo..=hi` for 3 s in a row.
fn holds(what: &str, timeout: Duration, lo: f32, hi: f32, speed: impl Fn() -> f32) {
    let mut since: Option<Instant> = None;
    let t0 = Instant::now();
    let mut last = 0.0;
    while t0.elapsed() < timeout {
        last = speed();
        if (lo..=hi).contains(&last) {
            let s = *since.get_or_insert_with(Instant::now);
            if s.elapsed() >= Duration::from_secs(3) {
                eprintln!("{what}: {last:.1} m/s");
                return;
            }
        } else {
            since = None;
        }
        sleep(Duration::from_millis(200));
    }
    panic!("{what}: never held {lo}..{hi} m/s (last {last:.1})");
}

/// Arm, retrying while pre-arm checks (EKF, GPS) settle.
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
fn ardupilot_copter_change_speed_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_PARAMS").into_iter().collect();
    let _sitl = Sitl::start(&bin, "+", &defaults, COPTER_INSTANCE);
    let (gcs, jobs) = connect(COPTER_INSTANCE);
    wait_until("position", Duration::from_secs(120), || {
        gcs.telemetry().has_position
    });

    // Disarmed on the ground: the core still sends it (the UI skips it), and
    // a speed out of range never goes out.
    assert!(matches!(
        change_speed(&gcs, &jobs, 0.0),
        FleetStep::Failed { .. }
    ));

    gcs.set_mode("GUIDED").unwrap();
    arm(&gcs);
    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 9 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 9.0
    });

    // A point 1 km north: far enough to still be on the way at the end.
    let (lat, lon) = geo::offset(HOME.0, HOME.1, 0.0, 1000.0);
    let job = gcs
        .fleet_run(
            FleetAction::FlyTo {
                lat,
                lon,
                alt: 10.0,
                points: vec![],
            },
            vec![1],
        )
        .unwrap();
    wait_until("fly to accepted", Duration::from_secs(15), || {
        jobs.lock()
            .unwrap()
            .iter()
            .any(|(id, s)| *id == job && matches!(s, FleetStep::Done))
    });
    wait_until("on the way", Duration::from_secs(30), || {
        gcs.telemetry().groundspeed > 2.0
    });

    let done = change_speed(&gcs, &jobs, 3.0);
    assert!(matches!(done, FleetStep::Done), "{done:?}");
    holds("slowed down", Duration::from_secs(40), 2.3, 3.7, || {
        gcs.telemetry().groundspeed
    });

    let done = change_speed(&gcs, &jobs, 9.0);
    assert!(matches!(done, FleetStep::Done), "{done:?}");
    holds("sped up", Duration::from_secs(40), 7.8, 10.0, || {
        gcs.telemetry().groundspeed
    });

    let _ = gcs.land();
}

#[test]
fn ardupilot_plane_change_speed_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_DEFAULTS")
        .map(|d| vec![format!("{d}/plane.parm")])
        .unwrap_or_default()
        .into_iter()
        .filter(|p| std::path::Path::new(p).exists())
        .collect();
    let _sitl = Sitl::start(&bin, "plane", &defaults, PLANE_INSTANCE);
    let (gcs, jobs) = connect(PLANE_INSTANCE);
    wait_until("position", Duration::from_secs(120), || {
        gcs.telemetry().has_position
    });

    // TAKEOFF mode climbs out and then loiters, holding the set airspeed.
    gcs.set_param("TKOFF_ALT", 60.0).unwrap();
    arm(&gcs);
    gcs.set_mode("TAKEOFF").unwrap();
    wait_until("climbing out", Duration::from_secs(90), || {
        gcs.telemetry().alt_rel > 50.0
    });

    // ArduPlane takes a speed change only in Auto and Guided: refused here.
    let done = change_speed(&gcs, &jobs, 16.0);
    assert!(matches!(done, FleetStep::Failed { .. }), "{done:?}");
    gcs.set_mode("GUIDED").unwrap();
    wait_until("guided", Duration::from_secs(10), || {
        gcs.telemetry().mode == "GUIDED"
    });

    let done = change_speed(&gcs, &jobs, 16.0);
    assert!(matches!(done, FleetStep::Done), "{done:?}");
    holds(
        "slower airspeed",
        Duration::from_secs(60),
        14.0,
        18.0,
        || gcs.telemetry().airspeed,
    );

    let done = change_speed(&gcs, &jobs, 26.0);
    assert!(matches!(done, FleetStep::Done), "{done:?}");
    holds(
        "faster airspeed",
        Duration::from_secs(60),
        24.0,
        28.5,
        || gcs.telemetry().airspeed,
    );
}
