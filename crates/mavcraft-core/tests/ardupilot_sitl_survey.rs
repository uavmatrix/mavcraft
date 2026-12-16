//! Survey missions from the Plan view against real ArduPilot SITL.
//!
//! The missions come from `app/src/lib/survey.fixture.json`, which the UI's
//! survey generator writes and its Vitest test keeps up to date, so this
//! checks the items the app really produces:
//!   - ArduCopter accepts a grid and a structure scan (every item comes back
//!     as sent), flies the grid in AUTO to its end, and the distance camera
//!     trigger fires the camera servo along the lanes.
//!   - ArduPlane accepts a plane grid (takeoff pitch, airspeed, turnarounds).
//!
//! The copter's flight is also timed from the mission start to touchdown, and
//! its average current in the air recorded. When `MAVCRAFT_MISSION_STATS_DUMP`
//! names a folder, that goes to `survey-flight.json` there with the mission and
//! the vehicle's parameters; `app/src/lib/missionStats.sitl.test.ts` then checks
//! the Plan view's predicted flight time against it. When `MAVCRAFT_FLIGHT_TRACE`
//! names a folder, the telemetry and fleet row are recorded four times a
//! second from before arming to after landing into `flight-trace.json`;
//! `app/src/lib/warnRules.sitl.test.ts` runs the user warning rules on it.
//!
//! Copter runs with `ARDUPILOT_SITL` (+ `ARDUPILOT_PARAMS`), the plane with
//! `ARDUPILOT_SITL_PLANE` (+ `ARDUPILOT_DEFAULTS`). Without them, it skips.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::MissionItem;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instances 5 and 6 (TCP 5810, 5820): clear of the other SITL tests.
const COPTER_INSTANCE: u16 = 5;
const PLANE_INSTANCE: u16 = 6;
const CAMERA_SERVO: usize = 9;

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

fn fixture(name: &str) -> Vec<MissionItem> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../app/src/lib/survey.fixture.json"
    );
    let text = std::fs::read_to_string(path).expect("read survey fixture");
    let mut all: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&text).unwrap();
    serde_json::from_value(all.remove(name).unwrap_or_else(|| panic!("fixture {name}"))).unwrap()
}

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &Path, model: &str, defaults: &[String], i: u16) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-survey-{model}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = Command::new(bin);
        c.current_dir(&dir)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{i}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let files: Vec<&String> = defaults.iter().filter(|p| Path::new(p).exists()).collect();
        if !files.is_empty() {
            let joined: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
            c.args(["--defaults", &joined.join(",")]);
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

/// Upload, read back, and check the vehicle kept every item as sent.
fn round_trip(gcs: &Gcs, items: &[MissionItem]) {
    gcs.mission_upload(items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), items.len(), "item count");
    // Item 0 is home, which the vehicle owns.
    for (a, b) in items.iter().zip(&back).skip(1) {
        assert_eq!(a.command, b.command, "command of item {}", a.seq);
        // ArduPilot hands back commands without a position (frame MISSION) as frame 0.
        if a.frame != mavcraft_core::mission::FRAME_MISSION {
            assert_eq!(a.frame, b.frame, "frame of item {}", a.seq);
        }
        for (p, q) in [
            (a.param1, b.param1),
            (a.param2, b.param2),
            (a.param3, b.param3),
        ] {
            assert!(
                (p - q).abs() < 1e-3,
                "item {} param {p} came back as {q}",
                a.seq
            );
        }
        assert!(
            (a.x - b.x).abs() < 1e-6 && (a.y - b.y).abs() < 1e-6,
            "position of item {}",
            a.seq
        );
        assert!((a.z - b.z).abs() < 0.01, "altitude of item {}", a.seq);
    }
}

#[test]
fn copter_flies_a_survey_grid() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the copter survey test");
        return;
    };
    // A servo camera on output 9, held long enough that SERVO_OUTPUT_RAW sees
    // each shot. Camera backends start at boot, so these go in as defaults.
    let camera = std::env::temp_dir().join(format!(
        "mavcraft-survey-camera-{}.parm",
        std::process::id()
    ));
    std::fs::write(
        &camera,
        "SERVO9_FUNCTION 10\nCAM1_TYPE 1\nCAM1_DURATION 0.6\n",
    )
    .unwrap();
    let mut defaults: Vec<String> = std::env::var("ARDUPILOT_PARAMS").into_iter().collect();
    defaults.push(camera.to_string_lossy().into_owned());
    let _sitl = Sitl::start(Path::new(&bin), "+", &defaults, COPTER_INSTANCE);
    let gcs = connect(COPTER_INSTANCE);
    assert_eq!(gcs.param("CAM1_TYPE"), Some(1.0), "camera set up");
    // The servo sits at CAM1_SERVO_OFF and jumps to CAM1_SERVO_ON for a shot.
    let shot_pwm = gcs.param("CAM1_SERVO_ON").expect("CAM1_SERVO_ON") as u16;

    // The structure scan: ROI per layer, rings, camera on/off, ROI none.
    round_trip(&gcs, &fixture("copter_structure"));

    let grid = fixture("copter_grid");
    round_trip(&gcs, &grid);
    let last = (grid.len() - 1) as u16;
    assert_eq!(
        grid[last as usize].command,
        mavcraft_core::mission::cmd::NAV_RETURN_TO_LAUNCH
    );

    let trace = std::env::var("MAVCRAFT_FLIGHT_TRACE")
        .ok()
        .map(|dir| Trace::start(&gcs, dir));
    gcs.set_mode("GUIDED").unwrap();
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
    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 8 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 8.0
    });
    let start_alt = gcs.telemetry().alt_rel;
    gcs.start_mission().unwrap();
    let started = Instant::now();
    assert_eq!(gcs.telemetry().mode, "AUTO");
    // Average current while airborne, for the battery estimate.
    let mut amp_samples = 0.0f64;
    let mut amp_n = 0u32;
    // Where the copter is from the mission start, for the Plan view's preview.
    let mut path = Path4::new(started);

    // Fly the lanes, counting camera shots (servo 9 rising edges).
    let mut shots = 0;
    let mut high = false;
    let mut max_wp = 0;
    let t = Instant::now();
    while gcs.telemetry().wp_current < last {
        assert!(
            t.elapsed() < Duration::from_secs(300),
            "survey stuck at item {}",
            gcs.telemetry().wp_current
        );
        let tel = gcs.telemetry();
        path.sample(&tel);
        max_wp = max_wp.max(tel.wp_current);
        let on = tel.servo[CAMERA_SERVO - 1].abs_diff(shot_pwm) < 20;
        if on && !high {
            shots += 1;
        }
        high = on;
        amp_samples += f64::from(tel.battery_current);
        amp_n += 1;
        sleep(Duration::from_millis(50));
    }
    println!("survey grid flown: {shots} camera shots, last item {max_wp}");
    // Three 80 m lanes, a photo every 12 m: about 21. Allow for missed samples.
    assert!(
        (15..=30).contains(&shots),
        "{shots} camera shots, expected about 21"
    );

    // The mission ends in RTL: the copter comes home and lands. Touchdown is
    // when it is down to 0.3 m (the disarm comes a moment later).
    let mut landed_at: Option<Duration> = None;
    wait_until("landed and disarmed", Duration::from_secs(180), || {
        let tel = gcs.telemetry();
        if landed_at.is_none() {
            path.sample(&tel);
        }
        if landed_at.is_none() && tel.alt_rel < 0.3 {
            landed_at = Some(started.elapsed());
        }
        if landed_at.is_none() {
            amp_samples += f64::from(tel.battery_current);
            amp_n += 1;
        }
        !tel.armed
    });
    let flown = landed_at.unwrap_or_else(|| started.elapsed()).as_secs_f64();
    let amps = amp_samples / f64::from(amp_n.max(1));
    println!("survey grid: {flown:.1} s from mission start to touchdown, {amps:.1} A average");
    if let Ok(dir) = std::env::var("MAVCRAFT_MISSION_STATS_DUMP") {
        std::fs::create_dir_all(&dir).unwrap();
        let params: serde_json::Map<String, serde_json::Value> = gcs
            .params()
            .into_iter()
            .map(|p| (p.name, serde_json::json!(p.value)))
            .collect();
        let out = serde_json::json!({
            "mission": grid,
            "startAlt": start_alt,
            "seconds": flown,
            "amps": amps,
            "params": params,
            "path": path.out,
        });
        let path = PathBuf::from(dir).join("survey-flight.json");
        std::fs::write(&path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
        eprintln!("wrote {}", path.display());
    }
    if let Some(trace) = trace {
        // A few seconds on the ground after the disarm, as the rules see it.
        sleep(Duration::from_secs(3));
        trace.finish();
    }
    gcs.disconnect();
}

/// The copter's position, height, heading and mission row every 250 ms from the mission start.
struct Path4 {
    started: Instant,
    last: Option<Duration>,
    out: Vec<serde_json::Value>,
}

impl Path4 {
    fn new(started: Instant) -> Path4 {
        Path4 {
            started,
            last: None,
            out: Vec::new(),
        }
    }

    fn sample(&mut self, tel: &mavcraft_core::state::Telemetry) {
        let at = self.started.elapsed();
        if self
            .last
            .is_some_and(|l| at < l + Duration::from_millis(250))
        {
            return;
        }
        self.last = Some(at);
        self.out.push(serde_json::json!({
            "t": at.as_secs_f64(),
            "lat": tel.lat,
            "lon": tel.lon,
            "alt": tel.alt_rel,
            "heading": tel.heading,
            "wp": tel.wp_current,
        }));
    }
}

/// Telemetry and the vehicle's fleet row every 250 ms (the warning rules' tick).
struct Trace {
    stop: Arc<std::sync::atomic::AtomicBool>,
    thread: std::thread::JoinHandle<Vec<serde_json::Value>>,
    dir: String,
}

impl Trace {
    fn start(gcs: &Gcs, dir: String) -> Trace {
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (gcs, flag) = (gcs.clone(), stop.clone());
        let thread = std::thread::spawn(move || {
            let t0 = Instant::now();
            let mut out = Vec::new();
            while !flag.load(std::sync::atomic::Ordering::Relaxed) {
                let t = gcs.telemetry();
                let row = gcs.fleet().into_iter().find(|v| v.sysid == t.sysid);
                out.push(serde_json::json!({
                    "ms": t0.elapsed().as_millis() as u64,
                    "t": t,
                    "fleet": row,
                }));
                sleep(Duration::from_millis(250));
            }
            out
        });
        Trace { stop, thread, dir }
    }

    fn finish(self) {
        self.stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let samples = self.thread.join().unwrap();
        std::fs::create_dir_all(&self.dir).unwrap();
        let path = PathBuf::from(&self.dir).join("flight-trace.json");
        std::fs::write(&path, serde_json::to_string(&samples).unwrap()).unwrap();
        eprintln!("wrote {} ({} samples)", path.display(), samples.len());
    }
}

#[test]
fn plane_accepts_a_survey_grid() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping the plane survey test");
        return;
    };
    let defaults: Vec<String> = std::env::var("ARDUPILOT_DEFAULTS")
        .map(|d| vec![format!("{d}/plane.parm")])
        .unwrap_or_default();
    let _sitl = Sitl::start(Path::new(&bin), "plane", &defaults, PLANE_INSTANCE);
    let gcs = connect(PLANE_INSTANCE);
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, mavcraft_core::autopilot::VehicleClass::Plane);
    let grid = fixture("plane_grid");
    // Takeoff with a climb pitch, airspeed (type 0), lead-in/out around each lane.
    assert_eq!((grid[1].command, grid[1].param1), (22, 15.0));
    assert_eq!((grid[2].command, grid[2].param1), (178, 0.0));
    round_trip(&gcs, &grid);
    gcs.disconnect();
}
