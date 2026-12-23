//! Plans from the Plan view, flown on real ArduPilot SITL and checked on
//! where the vehicle went, not on what it accepted.
//!
//! The plans are in `app/src/lib/planFlights.fixture.json`, made by the code
//! behind the Plan view's map clicks, Add menu, landing tool and fence tools
//! (`planFlights.test.ts` keeps them up to date). They are written, armed
//! and started as the app does it. `support/flown.rs` then compares the
//! flight with the rows: places in order, height above home (rows from sea
//! level too), the line between them, speed, stops and the landing place.
//!
//!   - Copter: a tour with a speed, a stop, a camera target beside the route
//!     and a landing away from home, then a second, shorter plan written
//!     over it; a jump and Return, flown twice.
//!   - Plane and QuadPlane: takeoff, two waypoints and the landing tool's
//!     pattern, down on the planned point. Rover: a drive and Return.
//!   - Geofence: a plan into the keep-out circle and one out of the area
//!     both turn back at the fence, and Fly here outside it is refused.
//!   - Rally point: Return goes there instead of home, and so does the
//!     copter by itself when the ground station's link is gone. While the
//!     link is up it stays put, which shows our heartbeats get through.
//!
//! Runs with `ARDUPILOT_SITL` (`arducopter`), `ARDUPILOT_SITL_PLANE`,
//! `ARDUPILOT_SITL_ROVER` and `ARDUPILOT_DEFAULTS` (the folder with
//! `copter.parm`, `plane.parm`, …); a test without its binary skips.

use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::FleetStep;
use mavcraft_core::mission::MissionType;
use mavcraft_core::LinkConfig;

#[path = "support/flown.rs"]
mod flown;
use flown::{plan, wait_until, Pilot, Sample, Tolerance};

// Clear of the other SITL tests' instances.
const TOUR: u16 = 80;
const JUMP: u16 = 81;
const FENCE: u16 = 82;
const RALLY: u16 = 83;
const PLANE: u16 = 84;
const QUADPLANE: u16 = 85;
const ROVER: u16 = 86;

const COPTER: Tolerance = Tolerance {
    reach: 3.0,
    height: 1.5,
    beside: 5.0,
    landing: 3.0,
    descent: 5.0,
    speed: 0.7,
    speed_a_leg_late: true,
};
const WING: Tolerance = Tolerance {
    reach: 100.0,
    height: 12.0,
    beside: 130.0,
    landing: 60.0,
    descent: 100.0,
    speed: 5.0,
    speed_a_leg_late: false,
};

struct Vehicle {
    pilot: Pilot,
    _sitl: Sitl,
}

impl Deref for Vehicle {
    type Target = Pilot;
    fn deref(&self) -> &Pilot {
        &self.pilot
    }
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

/// Start `model` from the binary that `bin` names and connect, or `None`
/// without the binary.
fn start(bin: &str, model: &str, defaults: &[&str], i: u16) -> Option<Vehicle> {
    let Ok(path) = std::env::var(bin) else {
        eprintln!("{bin} not set: skipping");
        return None;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-plans-{i}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(path);
    c.current_dir(&dir)
        .args(["--model", model, "--speedup", "1", "-w"])
        .arg(format!("-I{i}"))
        .args(["--home", "-35.363261,149.165230,584,353"])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let folder = std::env::var("ARDUPILOT_DEFAULTS").unwrap_or_default();
    let files: Vec<String> = defaults
        .iter()
        .map(|f| format!("{folder}/{f}"))
        .filter(|p| Path::new(p).exists())
        .collect();
    assert_eq!(files.len(), defaults.len(), "{defaults:?} in {folder:?}");
    c.args(["--defaults", &files.join(",")]);
    let sitl = Sitl {
        child: c.spawn().expect("start SITL"),
        dir,
    };
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * i,
    };
    Some(Vehicle {
        pilot: Pilot::new(tcp, 1),
        _sitl: sitl,
    })
}

fn copter(i: u16) -> Option<Vehicle> {
    start("ARDUPILOT_SITL", "+", &["copter.parm"], i)
}

/// Start mission works on a vehicle that stands where Return brought it,
/// still in `mode`, where it doesn't arm.
fn starts_again(v: &Vehicle, mode: &str) {
    v.gcs.set_mode(mode).unwrap();
    v.go();
    let t = v.gcs.telemetry();
    assert!(t.armed && t.mode == "AUTO", "from {mode}: {}", t.mode);
}

#[test]
fn copter_flies_the_plan() {
    let Some(v) = copter(TOUR) else { return };
    let p = plan("ap_copter_tour");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 300);
    flown::check(&p, &track, &COPTER, true);

    // A shorter plan written over the flown one starts at its own first row.
    let p = plan("ap_copter_out");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 300);
    flown::check(&p, &track, &COPTER, true);
}

#[test]
fn copter_flies_a_jump_and_return_twice() {
    let Some(v) = copter(JUMP) else { return };
    let p = plan("ap_copter_jump");
    v.gcs.mission_upload(&p).unwrap();
    for flight in 1..=2 {
        eprintln!("flight {flight}, from {}", v.gcs.telemetry().mode);
        let track = v.fly(&p[0], 300);
        flown::check(&p, &track, &COPTER, true);
    }
}

#[test]
fn plane_flies_the_plan_and_its_landing() {
    let Some(v) = start("ARDUPILOT_SITL_PLANE", "plane", &["plane.parm"], PLANE) else {
        return;
    };
    let p = plan("ap_plane");
    v.gcs.mission_upload(&p).unwrap();
    // The landing card's "Use it": the plane won't arm with a landing
    // sequence otherwise.
    v.set("RTL_AUTOLAND", 2.0);
    let track = v.fly(&p[0], 420);
    flown::check(&p, &track, &WING, false);
}

#[test]
fn quadplane_flies_the_plan_and_its_landing() {
    let Some(v) = start(
        "ARDUPILOT_SITL_PLANE",
        "quadplane",
        &["quadplane.parm"],
        QUADPLANE,
    ) else {
        return;
    };
    let p = plan("ap_quadplane");
    v.gcs.mission_upload(&p).unwrap();
    v.set("RTL_AUTOLAND", 2.0);
    let track = v.fly(&p[0], 420);
    let tol = Tolerance {
        landing: 8.0,
        ..WING
    };
    flown::check(&p, &track, &tol, true);
    // Also with "only arm in a Q mode or Auto" (Q_OPTIONS bit 18).
    let options = v.gcs.param("Q_OPTIONS").unwrap() as u32 | 1 << 18;
    v.set("Q_OPTIONS", options as f64);
    starts_again(&v, "QRTL");
}

#[test]
fn rover_drives_the_plan() {
    let Some(v) = start("ARDUPILOT_SITL_ROVER", "rover", &["rover.parm"], ROVER) else {
        return;
    };
    let p = plan("ap_rover");
    v.gcs.mission_upload(&p).unwrap();
    v.go();
    // A rover stays armed at home.
    let mut track = flown::record(
        &v.gcs,
        &p[0],
        "return home",
        Duration::from_secs(240),
        |t| {
            let s = &t[t.len() - 1];
            s.row == 5 && s.home_dist() < 3.0 && s.speed < 0.2
        },
    );
    v.gcs.arm(false, false).unwrap();
    track.push(Sample {
        armed: false,
        ..track[track.len() - 1].clone()
    });
    let tol = Tolerance {
        speed_a_leg_late: false,
        ..COPTER
    };
    flown::check(&p, &track, &tol, false);
    starts_again(&v, "RTL");
}

#[test]
fn copter_turns_back_at_the_geofence() {
    let Some(v) = copter(FENCE) else { return };
    let gcs = &v.gcs;
    let home = &plan("ap_copter_tour")[0];
    gcs.mission_upload_of(&plan("fence"), MissionType::Fence)
        .unwrap();
    // The Fence panel's switches: zones count (bit 4), on, and Return.
    let zones = gcs.param("FENCE_TYPE").unwrap() as u32 | 4;
    v.set("FENCE_TYPE", zones as f64);
    v.set("FENCE_ACTION", 1.0);
    v.set("FENCE_ENABLE", 1.0);

    // The tour's first row is in the middle of the keep-out circle, 60 m
    // north, radius 15 m.
    let p = plan("ap_copter_tour");
    gcs.mission_upload(&p).unwrap();
    let track = v.fly(home, 240);
    let north = track.iter().map(|s| s.north).fold(0.0, f64::max);
    let returned = track.iter().find(|s| s.mode == "RTL").map(|s| s.north);
    eprintln!("Return at {returned:?} m north, {north:.1} m at most");
    assert!(returned.is_some(), "never returned: {:?}", v.said(10));
    // It brakes from 8 m/s, so it goes in some way, but never through.
    assert!((40.0..75.0).contains(&north), "{north:.1} m north");
    let end = &track[track.len() - 1];
    assert!(end.home_dist() < 3.0, "ended {end:?}");

    // Out of the area, 80 m to every side.
    gcs.set_mode("GUIDED").unwrap();
    let p = plan("ap_copter_out");
    gcs.mission_upload(&p).unwrap();
    let track = v.fly(home, 240);
    let east = track.iter().map(|s| s.east).fold(0.0, f64::max);
    eprintln!("{east:.1} m east at most");
    assert!((70.0..110.0).contains(&east), "{east:.1} m east");
    assert!(track.iter().any(|s| s.mode == "RTL"));
    let end = &track[track.len() - 1];
    assert!(end.home_dist() < 3.0, "ended {end:?}");

    // Fly here outside the area is refused, and the copter stays.
    gcs.set_mode("GUIDED").unwrap();
    v.hover_at(home, 40.0, 0.0, 15.0);
    let step = v.fly_to(home, 120.0, 0.0, 15.0);
    assert!(matches!(step, FleetStep::Failed { .. }), "{step:?}");
    sleep(Duration::from_secs(8));
    let s = flown::sample(gcs, home, Instant::now());
    assert!((s.east - 40.0).abs() < 3.0 && s.north.abs() < 3.0, "{s:?}");
    assert_eq!(s.mode, "GUIDED");
    gcs.return_to_launch().unwrap();
    v.until_down(home, 120);
}

#[test]
fn copter_returns_to_the_rally_point_also_without_a_link() {
    let Some(v) = copter(RALLY) else { return };
    let gcs = &v.gcs;
    let home = &plan("ap_copter_tour")[0];
    // 40 m east of home; the copter is beyond it, so it is the nearer one.
    let rally = plan("rally");
    let spot = flown::local((home.x, home.y), rally[0].x, rally[0].y);
    gcs.mission_upload_of(&rally, MissionType::Rally).unwrap();
    v.set("FS_GCS_ENABLE", 1.0);
    v.set("FS_GCS_TIMEOUT", 5.0);
    let at_spot = |s: &Sample| s.to(spot) < 3.0;

    v.hover_at(home, 90.0, 0.0, 15.0);
    gcs.return_to_launch().unwrap();
    let track = v.until_down(home, 180);
    let end = &track[track.len() - 1];
    assert!(at_spot(end), "Return ended {end:?}");

    // Again, but now nobody presses Return: the link goes. First three
    // timeouts long with the link up: it must not fail safe then.
    gcs.set_mode("GUIDED").unwrap();
    v.hover_at(home, 90.0, 0.0, 15.0);
    // It took off from the rally point: without this, home would be there too.
    v.home_back(home);
    for _ in 0..150 {
        let s = flown::sample(gcs, home, Instant::now());
        assert!(
            s.mode == "GUIDED" && (s.east - 90.0).abs() < 3.0,
            "left its place with the link up: {s:?} {:?}",
            v.said(6)
        );
        sleep(Duration::from_millis(100));
    }
    gcs.disconnect();
    sleep(Duration::from_secs(9));
    v.connect();
    wait_until("telemetry again", Duration::from_secs(20), || {
        gcs.telemetry().has_position && !gcs.telemetry().mode.is_empty()
    });
    assert_eq!(gcs.telemetry().mode, "RTL", "{:?}", v.said(6));
    let track = v.until_down(home, 180);
    let end = &track[track.len() - 1];
    assert!(at_spot(end), "without a link it ended {end:?}");
}
