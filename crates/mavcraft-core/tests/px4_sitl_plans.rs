//! Plans from the Plan view, flown on real PX4 SITL (SIH, no Gazebo) and
//! checked on where the vehicle went, not on what it accepted. The same as
//! `ardupilot_sitl_plans.rs`, which says where the plans come from and what
//! is compared:
//!
//!   - Quad: a tour with a speed, a stop, heights from home and sea level, a
//!     camera target beside the route and a landing away from home, then a
//!     second, shorter plan; a jump and Return; a survey.
//!   - Plane and standard VTOL: takeoff, two waypoints and the landing
//!     tool's pattern, down on the planned point.
//!   - Geofence: a plan through a keep-out zone isn't started, Fly here
//!     outside the area is refused, and a flight into the zone returns.
//!   - Rally point: Return goes there instead of home, and so does the quad
//!     by itself when the ground station's link is gone, but not before.
//!   - The Fly view's buttons: Fly here, Change speed, Set home, and Return
//!     at a chosen height to the new home.
//!
//! Each test has its own PX4 instance on its own port, so they can run side
//! by side. Runs only when `PX4_SITL` points at a PX4 SITL build directory
//! (with `bin/px4` and `etc/`); otherwise each test skips.

use std::net::{SocketAddr, UdpSocket};
use std::ops::Deref;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::mission::MissionType;
use mavcraft_core::LinkConfig;

#[path = "support/flown.rs"]
mod flown;
use flown::{plan, wait_until, Pilot, Sample, Tolerance};

// PX4 instances: system id one higher, ground station port 18570 + instance.
// 0 is px4_sitl_flight's.
const TOUR: u8 = 1;
const JUMP: u8 = 2;
const SURVEY: u8 = 3;
const PLANE: u8 = 4;
const VTOL: u8 = 5;
const FENCE: u8 = 6;
const RALLY: u8 = 7;
const BUTTONS: u8 = 8;

// PX4 1.16 comes in to a planned Land without stopping and swings up to 12 m
// to the sides on the way down, whatever else is in the plan. With a stop
// before it, or on 1.18, it comes straight down. A Return ends on the place.
const QUAD: Tolerance = Tolerance {
    // PX4 1.16 flies up to the point. 1.18 takes it as reached from NAV_ACC_RAD away, 10 m.
    reach: 3.0,
    height: 1.5,
    beside: 5.0,
    landing: 3.0,
    descent: 15.0,
    speed: 0.7,
    speed_a_leg_late: false,
};
const WING: Tolerance = Tolerance {
    reach: 60.0,
    height: 10.0,
    beside: 100.0,
    landing: 60.0,
    descent: 100.0,
    speed: 5.0,
    speed_a_leg_late: false,
};

struct Vehicle {
    pilot: Pilot,
    radio_up: Arc<AtomicBool>,
    _px4: Px4,
}

impl Deref for Vehicle {
    type Target = Pilot;
    fn deref(&self) -> &Pilot {
        &self.pilot
    }
}

struct Px4 {
    child: Child,
    dir: PathBuf,
}

impl Drop for Px4 {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// The radio between the app and PX4: passes everything on while `up`.
fn radio(px4: u16, up: Arc<AtomicBool>) -> u16 {
    let app_side = UdpSocket::bind("127.0.0.1:0").unwrap();
    let px4_side = UdpSocket::bind("127.0.0.1:0").unwrap();
    px4_side.connect(("127.0.0.1", px4)).unwrap();
    let port = app_side.local_addr().unwrap().port();
    let app: Arc<Mutex<Option<SocketAddr>>> = Default::default();
    let (a, p) = (app_side.try_clone().unwrap(), px4_side.try_clone().unwrap());
    let (app2, up2) = (app.clone(), up.clone());
    std::thread::spawn(move || {
        let mut buf = [0; 2048];
        while let Ok((n, from)) = app_side.recv_from(&mut buf) {
            *app.lock().unwrap() = Some(from);
            if up.load(Ordering::Relaxed) {
                let _ = p.send(&buf[..n]);
            }
        }
    });
    std::thread::spawn(move || {
        let mut buf = [0; 2048];
        loop {
            // An error is PX4 not listening yet.
            let Ok(n) = px4_side.recv(&mut buf) else {
                sleep(Duration::from_millis(50));
                continue;
            };
            let to = *app2.lock().unwrap();
            if let (true, Some(to)) = (up2.load(Ordering::Relaxed), to) {
                let _ = a.send_to(&buf[..n], to);
            }
        }
    });
    port
}

/// Start PX4 with one of the SIH airframes and connect to it, or `None` when
/// `PX4_SITL` isn't set.
fn start(airframe: &str, model: &str, i: u8) -> Option<Vehicle> {
    let Ok(build) = std::env::var("PX4_SITL") else {
        eprintln!("PX4_SITL not set: skipping");
        return None;
    };
    let build = PathBuf::from(build);
    let dir = std::env::temp_dir().join(format!("mavcraft-px4-plans-{i}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let child = Command::new(build.join("bin/px4"))
        .current_dir(&dir)
        .arg("-d")
        .arg(build.join("etc"))
        .args(["-s", "etc/init.d-posix/rcS", "-w", dir.to_str().unwrap()])
        .args(["-i", &i.to_string()])
        .env("PX4_SYS_AUTOSTART", airframe)
        .env("PX4_SIM_MODEL", model)
        // The plans' home.
        .env("PX4_HOME_LAT", "-35.363261")
        .env("PX4_HOME_LON", "149.165230")
        .env("PX4_HOME_ALT", "584")
        .env("HEADLESS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start PX4 SITL");
    let px4 = Px4 { child, dir };
    let radio_up = Arc::new(AtomicBool::new(true));
    let link = LinkConfig::UdpOut {
        host: "127.0.0.1".into(),
        port: radio(18570 + i as u16, radio_up.clone()),
    };
    Some(Vehicle {
        pilot: Pilot::new(link, i + 1),
        radio_up,
        _px4: px4,
    })
}

fn quad(i: u8) -> Option<Vehicle> {
    start("10040", "sihsim_quadx", i)
}

#[test]
fn px4_quad_flies_the_plan() {
    let Some(v) = quad(TOUR) else { return };
    let p = plan("px4_copter_tour");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 300);
    // It can touch down while it still swings (see QUAD). Home is 45 m away.
    let tol = Tolerance {
        landing: 12.0,
        ..QUAD
    };
    flown::check(&p, &track, &tol, true);

    // A shorter plan written over the flown one starts at its own first row.
    let p = plan("px4_copter_out");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 300);
    flown::check(&p, &track, &QUAD, true);
}

#[test]
fn px4_quad_flies_a_jump_and_return() {
    let Some(v) = quad(JUMP) else { return };
    let p = plan("px4_copter_jump");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 300);
    flown::check(&p, &track, &QUAD, true);
}

#[test]
fn px4_quad_flies_a_survey() {
    let Some(v) = quad(SURVEY) else { return };
    let p = plan("px4_copter_survey");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 400);
    flown::check(&p, &track, &QUAD, true);
}

#[test]
fn px4_plane_flies_the_plan_and_its_landing() {
    let Some(v) = start("10041", "sihsim_airplane", PLANE) else {
        return;
    };
    let p = plan("px4_plane");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 500);
    // It flares about 40 m past the point and rolls out from there, to 45 to
    // 65 m. Home is 100 m away.
    let tol = Tolerance {
        landing: 85.0,
        ..WING
    };
    flown::check(&p, &track, &tol, false);
}

#[test]
fn px4_vtol_flies_the_plan_and_its_landing() {
    let Some(v) = start("10043", "sihsim_standard_vtol", VTOL) else {
        return;
    };
    let p = plan("px4_vtol");
    v.gcs.mission_upload(&p).unwrap();
    let track = v.fly(&p[0], 500);
    let tol = Tolerance {
        landing: 8.0,
        ..WING
    };
    flown::check(&p, &track, &tol, true);
}

#[test]
fn px4_quad_turns_back_at_the_geofence() {
    let Some(v) = quad(FENCE) else { return };
    let gcs = &v.gcs;
    let p = plan("px4_copter_tour");
    let home = &p[0];
    gcs.mission_upload_of(&plan("fence"), MissionType::Fence)
        .unwrap();
    v.set("GF_ACTION", 3.0);
    v.set("RTL_RETURN_ALT", 20.0);

    // PX4 checks a plan against the fence: this one's first row is in the
    // middle of the keep-out circle, so it isn't flown.
    gcs.mission_upload(&p).unwrap();
    sleep(Duration::from_secs(3));
    let r = gcs.arm_and_start_mission();
    eprintln!("start: {r:?}; {:?}", v.said(6));
    assert!(r.is_err(), "started a plan through a keep-out zone");
    sleep(Duration::from_secs(5));
    let s = flown::sample(gcs, home, Instant::now());
    assert!(s.alt < 1.0, "{s:?}");

    // Fly here outside the area is refused, and the quad stays.
    v.hover_at(home, 0.0, 25.0, 15.0);
    let step = v.fly_to(home, 0.0, 120.0, 15.0);
    eprintln!("outside: {step:?}");
    sleep(Duration::from_secs(8));
    let s = flown::sample(gcs, home, Instant::now());
    assert!(s.to((0.0, 25.0)) < 3.0, "{s:?} after {step:?}");
    // PX4 acknowledges the command and says no in a message.
    assert!(
        v.said(10).iter().any(|m| m.contains("outside geofence")),
        "{:?}",
        v.said(10)
    );

    // Behind the circle, 45 to 75 m north: the point is allowed, the way
    // there isn't.
    let step = v.fly_to(home, 0.0, 78.0, 15.0);
    eprintln!("behind the circle: {step:?}");
    let track = v.until_down(home, 180);
    let north = track.iter().map(|s| s.north).fold(0.0, f64::max);
    eprintln!("{north:.1} m north at most");
    assert!((35.0..75.0).contains(&north), "{north:.1} m north");
    assert!(track.iter().any(|s| s.mode == "RTL"));
    let end = &track[track.len() - 1];
    assert!(end.home_dist() < 3.0, "ended {end:?}");
}

#[test]
fn px4_quad_returns_to_the_rally_point_also_without_a_link() {
    let Some(v) = quad(RALLY) else { return };
    let gcs = &v.gcs;
    let home = &plan("px4_copter_tour")[0];
    let rally = plan("rally");
    let spot = flown::local((home.x, home.y), rally[0].x, rally[0].y);
    gcs.mission_upload_of(&rally, MissionType::Rally).unwrap();
    v.set("RTL_RETURN_ALT", 20.0);
    v.set("NAV_DLL_ACT", 2.0);
    v.set("COM_DL_LOSS_T", 5.0);
    let at_spot = |s: &Sample| s.to(spot) < 3.0;

    v.hover_at(home, 90.0, 0.0, 15.0);
    gcs.return_to_launch().unwrap();
    let track = v.until_down(home, 180);
    let end = &track[track.len() - 1];
    assert!(at_spot(end), "Return ended {end:?}");

    // Again, but now nobody presses Return: the link goes. First three
    // timeouts long with the link up: it must not fail safe then.
    v.hover_at(home, 90.0, 0.0, 15.0);
    // It took off from the rally point: without this, home would be there too.
    v.home_back(home);
    for _ in 0..150 {
        let s = flown::sample(gcs, home, Instant::now());
        assert!(
            s.mode == "HOLD" && s.to((90.0, 0.0)) < 3.0,
            "left its place with the link up: {s:?} {:?}",
            v.said(6)
        );
        sleep(Duration::from_millis(100));
    }
    v.radio_up.store(false, Ordering::Relaxed);
    sleep(Duration::from_secs(12));
    assert_eq!(gcs.telemetry().mode, "HOLD", "nothing heard since");
    v.radio_up.store(true, Ordering::Relaxed);
    wait_until("Return shown", Duration::from_secs(10), || {
        gcs.telemetry().mode == "RTL"
    });
    let track = v.until_down(home, 180);
    let end = &track[track.len() - 1];
    assert!(at_spot(end), "without a link it ended {end:?}");
}

#[test]
fn px4_quad_does_what_the_fly_view_says() {
    let Some(v) = quad(BUTTONS) else { return };
    let gcs = &v.gcs;
    let home = &plan("px4_copter_tour")[0];
    v.hover_at(home, 60.0, 0.0, 20.0);

    // Slower, on the next Fly here.
    v.does(FleetAction::ChangeSpeed { speed: 2.0 });
    let step = v.fly_to(home, 60.0, 40.0, 25.0);
    assert!(matches!(step, FleetStep::Done), "{step:?}");
    let track = v.arrives(home, 60.0, 40.0, 25.0);
    let top = track.iter().map(|s| s.speed).fold(0.0, f64::max);
    eprintln!("{top:.1} m/s at most");
    assert!((1.5..2.6).contains(&top), "{top:.1} m/s, set 2");

    // Home moves; Return climbs to the height asked for, keeps it on the way
    // and lands at the new home.
    let (lat, lon) = flown::place(home, 0.0, 40.0);
    v.does(FleetAction::SetHome {
        lat,
        lon,
        alt: None,
    });
    let moved = |t: &mavcraft_core::state::Telemetry| (t.home_lat - lat).abs() < 1e-5;
    wait_until("the new home", Duration::from_secs(10), || {
        moved(&gcs.telemetry())
    });
    v.does(FleetAction::Rtl {
        alts: vec![(BUTTONS + 1, 35.0)],
    });
    let track = v.until_down(home, 240);
    for s in track.iter().filter(|s| (10.0..50.0).contains(&s.east)) {
        assert!((s.alt - 35.0).abs() < 2.0, "returns at {s:?}, not 35 m");
    }
    let end = &track[track.len() - 1];
    assert!(end.to((0.0, 40.0)) < 3.0, "ended {end:?}");
}
