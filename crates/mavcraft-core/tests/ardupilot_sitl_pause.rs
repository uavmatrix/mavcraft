//! Pause / Continue and Change altitude (the Fly view's flight controls)
//! against real ArduCopter SITL, checked on what the copter reports:
//! - Pause in a mission stops it in place and it stays in AUTO
//!   (MAV_CMD_DO_PAUSE_CONTINUE); Continue flies the mission on;
//! - Pause while flying to a point in GUIDED stops it, Continue flies on;
//!   paused there, Change altitude still climbs (the pause is resumed);
//! - Pause in another mode (LOITER) switches to BRAKE and there is nothing
//!   to continue;
//! - Change altitude climbs and descends at the copter's position in GUIDED.
//!
//! And on ArduPlane, which doesn't pause in place: Pause in a mission is
//! LOITER, Continue goes back to AUTO at the same item; Change altitude
//! circles in GUIDED at the new height.
//!
//! The copter test runs when `ARDUPILOT_SITL` points at `arducopter`
//! (`ARDUPILOT_PARAMS`: copter.parm), the plane test with
//! `ARDUPILOT_SITL_PLANE` and `ARDUPILOT_DEFAULTS` (the folder with
//! plane.parm). Without them they skip.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep, FleetVehicle, PauseHow};
use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use mavcraft_core::{geo, CoreEvent, Gcs, LinkConfig};

// Clear of the other SITL tests' instances.
const INSTANCE: u16 = 31;
const PLANE_INSTANCE: u16 = 32;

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
    fn start(bin: &str, model: &str, params: &str, i: u16) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-pause-{model}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("extra.parm");
        std::fs::write(&file, params).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{i}"))
            .args(["--defaults", &file.display().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start SITL");
        Sitl { child, dir }
    }
}

/// Connect to SITL instance `i`; fleet job failures go into the list.
fn connect(i: u16, failed: Arc<Mutex<Vec<String>>>) -> Gcs {
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::FleetJob(j) = e {
            if matches!(j.step, FleetStep::Failed { .. }) {
                eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
                failed.lock().unwrap().push(format!("{:?}", j.step));
            }
        }
    }));
    gcs.pair_trusted(&[1]);
    let link = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * i,
    };
    wait_until("TCP", Duration::from_secs(30), || {
        gcs.connect(&link).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(60), || {
        gcs.fleet().len() == 1
    });
    wait_until("position and home", Duration::from_secs(120), || {
        let v = v(&gcs);
        v.has_position && v.has_home
    });
    gcs
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn v(gcs: &Gcs) -> FleetVehicle {
    gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap()
}

fn dist(a: &FleetVehicle, b: (f64, f64)) -> f64 {
    geo::distance(a.lat, a.lon, b.0, b.1)
}

#[test]
fn ardupilot_pause_and_change_alt_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_PARAMS")
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let _sitl = Sitl::start(&bin, "+", &params, INSTANCE);
    let failed: Arc<Mutex<Vec<String>>> = Default::default();
    let gcs = connect(INSTANCE, failed.clone());
    let run = |a: FleetAction| {
        failed.lock().unwrap().clear();
        gcs.fleet_run(a, vec![1]).unwrap();
    };

    // A mission that flies 300 m north and back.
    let h = v(&gcs);
    let (n_lat, n_lon) = geo::offset(h.home_lat, h.home_lon, 0.0, 300.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, h.home_lat, h.home_lon, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, 0.0, 0.0, 20.0)
        },
        MissionItem::waypoint(2, n_lat, n_lon, 20.0),
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            ..MissionItem::waypoint(3, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();

    // Not armed: Pause and Change altitude send nothing.
    run(FleetAction::Pause);
    sleep(Duration::from_secs(1));
    assert!(failed.lock().unwrap().is_empty());
    assert_ne!(v(&gcs).mode, "BRAKE");

    // Guided, arm and take off (retrying until the EKF has a position).
    let t0 = Instant::now();
    while !v(&gcs).airborne || v(&gcs).alt_rel < 15.0 {
        assert!(t0.elapsed() < Duration::from_secs(240), "never took off");
        let now = v(&gcs);
        if now.mode != "GUIDED" {
            run(FleetAction::Mode {
                mode: "GUIDED".into(),
            });
        } else if !now.airborne {
            run(FleetAction::Takeoff {
                alt: 20.0,
                alts: Vec::new(),
            });
        }
        sleep(Duration::from_secs(5));
    }
    wait_until("20 m", Duration::from_secs(30), || v(&gcs).alt_rel > 18.5);

    // Mission: on its way north.
    run(FleetAction::StartMission);
    wait_until("flying the mission", Duration::from_secs(30), || {
        let v = v(&gcs);
        v.mode == "AUTO" && v.wp_current == 2 && v.groundspeed > 4.0
    });

    // Pause: stops in place, still in AUTO.
    run(FleetAction::Pause);
    wait_until("paused in AUTO", Duration::from_secs(20), || {
        let v = v(&gcs);
        v.paused == Some(PauseHow::Command) && v.groundspeed < 0.5
    });
    let at = v(&gcs);
    assert_eq!(at.mode, "AUTO");
    sleep(Duration::from_secs(5));
    let still = v(&gcs);
    assert!(dist(&still, (at.lat, at.lon)) < 3.0, "drifted while paused");
    assert_eq!(still.paused, Some(PauseHow::Command));
    eprintln!(
        "mission paused {:.0} m from home",
        dist(&still, (h.home_lat, h.home_lon))
    );

    // Continue: flies the mission on.
    run(FleetAction::Continue);
    wait_until("mission continues", Duration::from_secs(20), || {
        let v = v(&gcs);
        v.groundspeed > 3.0 && dist(&v, (at.lat, at.lon)) > 10.0
    });
    let on = v(&gcs);
    assert_eq!(on.mode, "AUTO");
    assert_eq!(on.paused, None);

    // Change altitude: climbs at its position in GUIDED, then descends.
    run(FleetAction::ChangeAlt { alt: 35.0 });
    wait_until("climbed to 35 m", Duration::from_secs(45), || {
        let v = v(&gcs);
        v.mode == "GUIDED" && (v.alt_rel - 35.0).abs() < 1.5 && v.groundspeed < 1.0
    });
    let here = v(&gcs);
    run(FleetAction::ChangeAlt { alt: 25.0 });
    wait_until("descended to 25 m", Duration::from_secs(45), || {
        (v(&gcs).alt_rel - 25.0).abs() < 1.5
    });
    assert!(
        dist(&v(&gcs), (here.lat, here.lon)) < 5.0,
        "Change altitude moved the copter sideways"
    );

    // Guided flight to a point: Pause stops it there, Continue flies on.
    let (w_lat, w_lon) = geo::offset(here.lat, here.lon, 270.0, 200.0);
    run(FleetAction::FlyTo {
        lat: w_lat,
        lon: w_lon,
        alt: 25.0,
        points: Vec::new(),
    });
    wait_until("flying west", Duration::from_secs(20), || {
        v(&gcs).groundspeed > 3.0
    });
    run(FleetAction::Pause);
    wait_until("paused in GUIDED", Duration::from_secs(20), || {
        let v = v(&gcs);
        v.paused == Some(PauseHow::Command) && v.groundspeed < 0.5
    });
    assert_eq!(v(&gcs).mode, "GUIDED");
    run(FleetAction::Continue);
    wait_until("flies on west", Duration::from_secs(20), || {
        v(&gcs).groundspeed > 3.0
    });

    // Paused in GUIDED, then Change altitude: the copter must not stay
    // paused (ArduCopter keeps a Guided pause across new targets), it climbs.
    run(FleetAction::Pause);
    wait_until("paused again", Duration::from_secs(20), || {
        let v = v(&gcs);
        v.paused == Some(PauseHow::Command) && v.groundspeed < 0.5
    });
    let before = v(&gcs).alt_rel;
    run(FleetAction::ChangeAlt { alt: before + 10.0 });
    wait_until("climbed after a pause", Duration::from_secs(45), || {
        (v(&gcs).alt_rel - (before + 10.0)).abs() < 1.5
    });
    assert_eq!(v(&gcs).paused, None);

    // In LOITER, Pause is Brake, and there is nothing to continue.
    run(FleetAction::Mode {
        mode: "LOITER".into(),
    });
    wait_until("LOITER", Duration::from_secs(10), || {
        v(&gcs).mode == "LOITER"
    });
    run(FleetAction::Pause);
    wait_until("BRAKE", Duration::from_secs(10), || v(&gcs).mode == "BRAKE");
    assert_eq!(v(&gcs).paused, None);
    run(FleetAction::Continue);
    sleep(Duration::from_secs(2));
    assert_eq!(v(&gcs).mode, "BRAKE");
    assert!(
        failed.lock().unwrap().is_empty(),
        "{:?}",
        failed.lock().unwrap()
    );
}

#[test]
fn arduplane_pause_and_change_alt_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_DEFAULTS")
        .ok()
        .and_then(|d| std::fs::read_to_string(format!("{d}/plane.parm")).ok())
        .unwrap_or_default();
    let _sitl = Sitl::start(&bin, "plane", &params, PLANE_INSTANCE);
    let failed: Arc<Mutex<Vec<String>>> = Default::default();
    let gcs = connect(PLANE_INSTANCE, failed.clone());
    let run = |a: FleetAction| {
        failed.lock().unwrap().clear();
        gcs.fleet_run(a, vec![1]).unwrap();
    };
    assert!(v(&gcs).commands.pause_in.is_empty());
    assert!(v(&gcs).commands.change_alt);

    // Take off and fly 1.5 km north.
    let h = v(&gcs);
    let (n_lat, n_lon) = geo::offset(h.home_lat, h.home_lon, 0.0, 1500.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, h.home_lat, h.home_lon, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            param1: 15.0,
            ..MissionItem::waypoint(1, 0.0, 0.0, 40.0)
        },
        MissionItem::waypoint(2, n_lat, n_lon, 60.0),
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            ..MissionItem::waypoint(3, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    gcs.start_mission().unwrap();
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
    wait_until("on the way north", Duration::from_secs(120), || {
        let v = v(&gcs);
        v.wp_current == 2 && v.alt_rel > 30.0
    });

    // Pause: Loiter (the plane can't stop), Continue: back to AUTO at item 2.
    run(FleetAction::Pause);
    wait_until("loitering", Duration::from_secs(10), || {
        let v = v(&gcs);
        v.mode == "LOITER" && v.paused == Some(PauseHow::Mode)
    });
    sleep(Duration::from_secs(5));
    assert_eq!(v(&gcs).paused, Some(PauseHow::Mode));
    run(FleetAction::Continue);
    wait_until("mission again", Duration::from_secs(10), || {
        let v = v(&gcs);
        v.mode == "AUTO" && v.paused.is_none()
    });
    assert_eq!(v(&gcs).wp_current, 2, "Continue resumes at the same item");

    // Change altitude: circles here in GUIDED and climbs to 90 m.
    run(FleetAction::ChangeAlt { alt: 90.0 });
    wait_until("climbed to 90 m in GUIDED", Duration::from_secs(90), || {
        let v = v(&gcs);
        v.mode == "GUIDED" && (v.alt_rel - 90.0).abs() < 5.0
    });
    assert!(
        failed.lock().unwrap().is_empty(),
        "{:?}",
        failed.lock().unwrap()
    );
}
