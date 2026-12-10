//! The wind estimate the HUD and the map show, against real ArduPilot SITL.
//!
//! SITL blows a steady wind (SIM_WIND_SPD from SIM_WIND_DIR). The vehicle
//! flies until its own estimate settles, and the telemetry MavCraft builds
//! from the WIND message must then say the wind comes from that direction at
//! that speed (not where it blows to, and not in -180..180):
//!   - ArduPlane circles a loiter point; its wind estimate needs the turns.
//!   - ArduCopter only sends WIND with an airspeed estimate, which takes the
//!     EKF3 drag model; it hovers and yaws, as ArduPilot's own test does.
//!
//! Runs with `ARDUPILOT_SITL_PLANE` (and `ARDUPILOT_DEFAULTS`, the folder with
//! `plane.parm`) and `ARDUPILOT_SITL` (with `ARDUPILOT_PARAMS`). Each part
//! skips without its binary.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::MissionItem;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instances 11 and 12 (TCP 5870, 5880): clear of the other SITL tests.
const PLANE_INSTANCE: u16 = 11;
const COPTER_INSTANCE: u16 = 12;

const WIND_FROM: f32 = 250.0;
const WIND_SPEED: f32 = 7.0;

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
    /// SITL instance `i` with its default files plus `extra` (".parm" lines).
    fn start(bin: &Path, model: &str, defaults: &[String], extra: &str, i: u16) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-wind-{model}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut files: Vec<String> = defaults
            .iter()
            .filter(|p| Path::new(p).exists())
            .cloned()
            .collect();
        let p = dir.join("wind.parm");
        std::fs::write(&p, extra).unwrap();
        files.push(p.display().to_string());
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{i}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &files.join(",")])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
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
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    gcs
}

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
}

/// Difference between two directions, degrees 0..180.
fn dir_diff(a: f32, b: f32) -> f32 {
    let d = (a - b).rem_euclid(360.0);
    d.min(360.0 - d)
}

/// Wait until the vehicle's estimate matches SITL's wind, printing it as it settles.
fn wait_for_wind(gcs: &Gcs, timeout: Duration) {
    let mut last = Instant::now();
    wait_until("the wind estimate to settle", timeout, || {
        let t = gcs.telemetry();
        if last.elapsed() > Duration::from_secs(5) {
            last = Instant::now();
            println!(
                "wind: has {} from {:.0}° at {:.1} m/s ({} alt {:.0} m)",
                t.has_wind, t.wind_dir, t.wind_speed, t.mode, t.alt_rel
            );
        }
        t.has_wind
            && (0.0..360.0).contains(&t.wind_dir)
            && dir_diff(t.wind_dir, WIND_FROM) < 20.0
            // The speed estimate creeps up slowly; the direction is what
            // tells "from" and "to" apart.
            && (t.wind_speed - WIND_SPEED).abs() < 2.5
    });
    let t = gcs.telemetry();
    println!(
        "settled: from {:.0}° at {:.1} m/s (SITL {WIND_FROM}° {WIND_SPEED} m/s)",
        t.wind_dir, t.wind_speed
    );
}

fn item(seq: u16, frame: u8, command: u16, p1: f32, x: f64, y: f64, z: f32) -> MissionItem {
    MissionItem {
        seq,
        frame,
        command,
        current: false,
        autocontinue: true,
        param1: p1,
        param2: 0.0,
        param3: 0.0,
        param4: 0.0,
        x,
        y,
        z,
    }
}

fn wind_parm() -> String {
    format!("SIM_WIND_SPD {WIND_SPEED}\nSIM_WIND_DIR {WIND_FROM}\nSIM_WIND_TURB 0\nSIM_WIND_T 0\n")
}

#[test]
fn plane_reports_the_wind() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping the plane wind test");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_DEFAULTS")
        .map(|d| vec![format!("{d}/plane.parm")])
        .unwrap_or_default();
    let _sitl = Sitl::start(
        Path::new(&bin),
        "plane",
        &defaults,
        &wind_parm(),
        PLANE_INSTANCE,
    );
    let gcs = connect(PLANE_INSTANCE);
    // Take off, then circle a point 400 m north for as long as it takes.
    let (lat, lon) = (-35.363261, 149.165230);
    let mission = vec![
        item(0, 0, 16, 0.0, lat, lon, 0.0),
        item(1, 3, 22, 15.0, 0.0, 0.0, 60.0),
        item(2, 3, 17, 0.0, lat + 0.0036, lon, 80.0),
    ];
    gcs.mission_upload(&mission).unwrap();
    gcs.start_mission().unwrap();
    arm(&gcs);
    wait_until("airborne", Duration::from_secs(90), || {
        gcs.telemetry().alt_rel > 30.0
    });
    wait_for_wind(&gcs, Duration::from_secs(240));
    gcs.disconnect();
}

#[test]
fn copter_reports_the_wind() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the copter wind test");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_PARAMS")
        .map(|p| vec![p])
        .unwrap_or_default();
    // EKF3's drag model gives the copter an airspeed, and so a wind estimate.
    let extra = format!(
        "{}EK3_DRAG_BCOEF_X 0\nEK3_DRAG_BCOEF_Y 0\nEK3_DRAG_MCOEF 0.2\n",
        wind_parm()
    );
    let _sitl = Sitl::start(Path::new(&bin), "quad", &defaults, &extra, COPTER_INSTANCE);
    let gcs = connect(COPTER_INSTANCE);
    // No airspeed on the ground: ArduCopter sends no WIND, and nothing is shown.
    assert!(
        !gcs.telemetry().has_wind,
        "a copter on the ground has no wind estimate"
    );
    gcs.set_mode("GUIDED").unwrap();
    arm(&gcs);
    gcs.takeoff(20.0).unwrap();
    wait_until("at 15 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 15.0
    });
    wait_for_wind(&gcs, Duration::from_secs(180));
    gcs.disconnect();
}
