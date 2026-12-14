//! Ground points from the video against real ArduCopter SITL, checked with
//! ArduPilot's own answer: with terrain loaded, ArduPilot follows the
//! gimbal's line of sight to the ground itself (AP_Mount point of interest)
//! and reports where it lands as CAMERA_FOV_STATUS `lat_image`/`lon_image`.
//!
//! The copter hovers with a servo gimbal (protocol v2 through ArduPilot's
//! gimbal manager) over a made-up slope that MavCraft serves to it as
//! terrain and also uses for its own lookups, so both work on the same
//! ground. Checked:
//!
//! * the centre of the picture lands where ArduPilot says the gimbal looks;
//! * a spot off the centre lands where ArduPilot says the gimbal looks once
//!   tap to aim has turned it to that spot, so the picture-to-ray maths
//!   agrees with where the gimbal really points.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::payload::{PartRef, Search};
use mavcraft_core::terrain::ElevationSource;
use mavcraft_core::video_point::{VideoPoint, VideoPointAnswer};
use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega::MavCmd;

const INSTANCE: u16 = 62;
const HOME: (f64, f64) = (-35.363261, 149.165230);
const HOME_ALT: f64 = 584.0;

const EXTRA_PARAMS: &str = "\
MNT1_TYPE 1
MNT1_PITCH_MIN -90
MNT1_PITCH_MAX 20
MNT1_YAW_MIN -90
MNT1_YAW_MAX 90
SERVO10_FUNCTION 7
SERVO11_FUNCTION 6
CAM1_TYPE 1
SERVO12_FUNCTION 10
";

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

/// Home's altitude at home, rising 5 m per 100 m north and 10 m per 100 m east.
struct Slope;
impl Slope {
    fn at(lat: f64, lon: f64) -> f64 {
        let north = (lat - HOME.0) * 111_319.49;
        let east = (lon - HOME.1) * 111_319.49 * HOME.0.to_radians().cos();
        HOME_ALT + north * 0.05 + east * 0.1
    }
}
impl ElevationSource for Slope {
    fn height(&self, lat: f64, lon: f64) -> Option<f64> {
        Some(Slope::at(lat, lon))
    }
}

/// Where ArduPilot says the gimbal looks (CAMERA_FOV_STATUS), when it has a point.
fn ardupilot_poi(gcs: &Gcs) -> Option<(f64, f64, f64)> {
    let keys = [
        "CAMERA_FOV_STATUS.lat_image",
        "CAMERA_FOV_STATUS.lon_image",
        "CAMERA_FOV_STATUS.alt_image",
    ]
    .map(String::from);
    let v = gcs.field_values(&keys);
    let (lat, lon, alt) = (v[0]?, v[1]?, v[2]?);
    let unknown = i32::MAX as f64;
    (lat != unknown && lon != unknown).then_some((lat / 1e7, lon / 1e7, alt / 1000.0))
}

fn found(a: VideoPointAnswer) -> VideoPoint {
    match a {
        VideoPointAnswer::Found(p) => p,
        VideoPointAnswer::NotFound { why } => panic!("no point: {why:?}"),
    }
}

fn metres(a: (f64, f64), b: (f64, f64)) -> f64 {
    let n = (a.0 - b.0) * 111_319.49;
    let e = (a.1 - b.1) * 111_319.49 * a.0.to_radians().cos();
    (n * n + e * e).sqrt()
}

/// Settle on ArduPilot's point: the same (to 0.3 m) on several reports in a row.
fn steady_poi(gcs: &Gcs) -> (f64, f64, f64) {
    let mut last: Option<(f64, f64, f64)> = None;
    let mut same = 0;
    let t0 = Instant::now();
    loop {
        assert!(
            t0.elapsed() < Duration::from_secs(40),
            "ArduPilot's point never settled: {last:?}"
        );
        sleep(Duration::from_millis(600));
        let Some(p) = ardupilot_poi(gcs) else {
            continue;
        };
        if last.is_some_and(|l| metres((l.0, l.1), (p.0, p.1)) < 0.3) {
            same += 1;
            if same >= 4 {
                return p;
            }
        } else {
            same = 0;
        }
        last = Some(p);
    }
}

#[test]
fn ardupilot_video_point_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir =
        std::env::temp_dir().join(format!("mavcraft-sitl-video-point-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let extra = dir.join("extra.parm");
    std::fs::write(&extra, EXTRA_PARAMS).unwrap();
    let mut defaults = vec![extra.display().to_string()];
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        defaults.insert(0, p);
    }
    let child = Command::new(&bin)
        .current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", &format!("{},{},{HOME_ALT},353", HOME.0, HOME.1)])
        .args(["--defaults", &defaults.join(",")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start arducopter SITL");
    let _sitl = Sitl { child, dir };

    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.set_terrain_source(Some(Arc::new(Slope)));
    gcs.set_elevation_source(Some(Arc::new(Slope)));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("parameters", Duration::from_secs(60), || {
        gcs.param("MNT1_TYPE").is_some()
    });
    wait_until("GPS fix", Duration::from_secs(90), || {
        gcs.telemetry().gps_fix >= 3
    });
    wait_until("terrain loaded", Duration::from_secs(90), || {
        gcs.terrain_status()
            .vehicles
            .iter()
            .any(|v| v.sysid == 1 && v.pending == 0 && v.loaded > 0 && v.terrain_height.is_some())
    });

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
    gcs.takeoff(40.0).unwrap();
    wait_until("climb to 39 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 39.0
    });
    wait_until("home", Duration::from_secs(10), || gcs.telemetry().has_home);

    wait_until("gimbal found", Duration::from_secs(20), || {
        let p = gcs.payload();
        p.search == Search::Done && !p.gimbals.is_empty()
    });
    let gv = gcs.payload().gimbals[0].clone();
    let g = PartRef {
        comp: gv.comp,
        device: gv.device,
    };
    // ArduPilot works out its point while CAMERA_FOV_STATUS is asked for: 2 Hz.
    let fov_interval = || {
        gcs.command_long_to(
            Some(1),
            MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
            [271.0, 500_000.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
        .unwrap()
    };
    fov_interval();

    // 1. The picture's centre.
    gcs.gimbal_point(g, -30.0, 60.0, false, true).unwrap();
    wait_until("gimbal at -30, 60", Duration::from_secs(10), || {
        let v = &gcs.payload().gimbals[0];
        v.pitch.is_some_and(|p| (p + 30.0).abs() < 0.5)
            && v.yaw.is_some_and(|y| (y - 60.0).abs() < 0.5)
    });
    let ap = steady_poi(&gcs);
    let ours = found(gcs.video_point(g, 0.0, 0.0, 60.0, 40.0).unwrap());
    let d = metres((ours.lat, ours.lon), (ap.0, ap.1));
    eprintln!("centre: ArduPilot {ap:?}, MavCraft {ours:?}, {d:.2} m apart");
    // Home sits on the slope's home height, give or take GPS noise.
    assert!(
        ours.ground_offset_m.abs() < 0.5,
        "ground offset {}",
        ours.ground_offset_m
    );
    assert!(ours.dist_m > 40.0 && ours.dist_m < 120.0, "{ours:?}");
    // Heading comes from telemetry (0.01° steps), position at most one report old.
    assert!(d < 2.0, "centre point {d:.2} m from ArduPilot's");
    assert!(
        (ours.ground_amsl - ap.2).abs() < 1.0,
        "ground {} vs ArduPilot {}",
        ours.ground_amsl,
        ap.2
    );
    assert!((ours.ground_amsl - Slope::at(ours.lat, ours.lon) - ours.ground_offset_m).abs() < 0.01);

    // 2. A spot right of and below the centre: find it, then turn the gimbal
    // to it with tap to aim; ArduPilot's point must then be the same spot.
    let (x, y, hfov, vfov) = (0.5, 0.3, 60.0, 40.0);
    let spot = found(gcs.video_point(g, x, y, hfov, vfov).unwrap());
    gcs.gimbal_aim_image(g, x, y, hfov, vfov).unwrap();
    sleep(Duration::from_secs(2));
    fov_interval();
    let ap = steady_poi(&gcs);
    let d = metres((spot.lat, spot.lon), (ap.0, ap.1));
    eprintln!("spot: ArduPilot {ap:?}, MavCraft {spot:?}, {d:.2} m apart");
    assert!(
        metres((spot.lat, spot.lon), (ours.lat, ours.lon)) > 10.0,
        "the spot is elsewhere than the centre"
    );
    assert!(
        d < 2.0,
        "off-centre point {d:.2} m from where ArduPilot says the gimbal now looks"
    );
}
