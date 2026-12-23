//! Loiter radius in flight (the Fly view's Loiter radius control) against
//! real ArduPlane SITL, checked on what the plane flies:
//! - in LOITER, 150 m makes it circle at 150 m from the loiter centre
//!   (NAV_CONTROLLER_OUTPUT wp_dist), banked right (clockwise);
//! - -150 m flips it to anticlockwise (banked left) on the same circle;
//! - a Fly to after an orbit circles at this radius, not the orbit's;
//! - the old radius can be written back (what "only this flight" does).
//!
//! Runs with `ARDUPILOT_SITL_PLANE` and `ARDUPILOT_DEFAULTS` (the folder with
//! plane.parm). Without them it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep, FleetVehicle};
use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use mavcraft_core::{geo, CoreEvent, Gcs, LinkConfig};

// Clear of the other SITL tests' instances.
const INSTANCE: u16 = 33;
/// Seconds for one 150 m circle at the SITL plane's ~25 m/s, rounded up.
const LAP: u64 = 40;
/// ArduPlane widens the circle by the true/equivalent airspeed ratio
/// squared (EAS2TAS) and when the bank limit needs it, so it flies a few
/// percent wider than the parameter: 150 m flies about 160 m in SITL.
const TOLERANCE: f64 = 25.0;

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
    fn start(bin: &str, params: &str, i: u16) -> Sitl {
        let dir = std::env::temp_dir().join(format!("mavcraft-sitl-loiter-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("extra.parm");
        std::fs::write(&file, params).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "plane", "--speedup", "1", "-w"])
            .arg(format!("-I{i}"))
            .args(["--defaults", &file.display().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start SITL");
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

fn v(gcs: &Gcs) -> FleetVehicle {
    gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap()
}

/// Fly `secs` seconds (at least one full circle) and return the radius of
/// the circle flown, from the position track (mean distance to the track's
/// centre), and the mean bank angle (radians, positive = right = clockwise).
fn sample(gcs: &Gcs, secs: u64) -> (f64, f32) {
    let mut pts = Vec::new();
    let mut roll = 0.0;
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(secs) {
        let v = v(gcs);
        pts.push((v.lat, v.lon));
        roll += v.roll;
        sleep(Duration::from_millis(250));
    }
    let n = pts.len() as f64;
    let c = (
        pts.iter().map(|p| p.0).sum::<f64>() / n,
        pts.iter().map(|p| p.1).sum::<f64>() / n,
    );
    let r = pts
        .iter()
        .map(|p| geo::distance(c.0, c.1, p.0, p.1))
        .sum::<f64>()
        / n;
    (r, roll / n as f32)
}

#[test]
fn arduplane_loiter_radius_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_DEFAULTS")
        .ok()
        .and_then(|d| std::fs::read_to_string(format!("{d}/plane.parm")).ok())
        .unwrap_or_default();
    let _sitl = Sitl::start(&bin, &params, INSTANCE);
    let failed: Arc<Mutex<Vec<String>>> = Default::default();
    let steps: Arc<Mutex<Vec<FleetStep>>> = Default::default();
    let gcs = {
        let (failed, steps) = (failed.clone(), steps.clone());
        Gcs::new(Arc::new(move |e| {
            if let CoreEvent::FleetJob(j) = e {
                if matches!(j.step, FleetStep::Failed { .. }) {
                    eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
                    failed.lock().unwrap().push(format!("{:?}", j.step));
                }
                steps.lock().unwrap().push(j.step.clone());
            }
        }))
    };
    gcs.pair_trusted(&[1]);
    let link = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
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
    let lr = v(&gcs)
        .commands
        .loiter_radius
        .expect("a plane has a loiter radius");
    assert_eq!(lr.param, "WP_LOITER_RAD");
    // Run a fleet job and wait for it to end.
    let run = |a: FleetAction| {
        failed.lock().unwrap().clear();
        steps.lock().unwrap().clear();
        gcs.fleet_run(a, vec![1]).unwrap();
        wait_until("the job to end", Duration::from_secs(30), || {
            steps.lock().unwrap().iter().any(|s| {
                matches!(
                    s,
                    FleetStep::Done | FleetStep::Failed { .. } | FleetStep::Skipped { .. }
                )
            })
        });
    };
    let param_step = || {
        steps.lock().unwrap().iter().find_map(|s| match s {
            FleetStep::Param { name, from, to } => Some((name.clone(), *from, *to)),
            _ => None,
        })
    };

    // Take off and climb out north, then loiter where it is.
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
            ..MissionItem::waypoint(1, 0.0, 0.0, 60.0)
        },
        MissionItem::waypoint(2, n_lat, n_lon, 80.0),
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
        v.wp_current == 2 && v.alt_rel > 50.0
    });
    run(FleetAction::Mode {
        mode: "LOITER".into(),
    });
    wait_until("loitering", Duration::from_secs(10), || {
        v(&gcs).mode == "LOITER"
    });

    // 150 m, clockwise.
    run(FleetAction::LoiterRadius {
        radius: 150.0,
        exact: false,
    });
    assert!(
        failed.lock().unwrap().is_empty(),
        "{:?}",
        failed.lock().unwrap()
    );
    let (name, old, to) = param_step().expect("a Param step");
    assert_eq!(name, "WP_LOITER_RAD");
    assert_eq!(to, 150.0);
    let old = old.expect("the old radius");
    sleep(Duration::from_secs(30));
    let (d, roll) = sample(&gcs, 2 * LAP);
    eprintln!(
        "150 m: circle radius {d:.1} m, mean bank {:.1}°",
        roll.to_degrees()
    );
    assert!((d - 150.0).abs() < TOLERANCE, "flew a {d} m circle");
    assert!(roll > 0.1, "banked {roll} rad: not clockwise");

    // -150 m: the same circle, anticlockwise.
    run(FleetAction::LoiterRadius {
        radius: -150.0,
        exact: false,
    });
    assert!(
        failed.lock().unwrap().is_empty(),
        "{:?}",
        failed.lock().unwrap()
    );
    sleep(Duration::from_secs(30));
    let (d, roll) = sample(&gcs, 2 * LAP);
    eprintln!(
        "-150 m: circle radius {d:.1} m, mean bank {:.1}°",
        roll.to_degrees()
    );
    assert!((d - 150.0).abs() < TOLERANCE, "flew a {d} m circle");
    assert!(roll < -0.1, "banked {roll} rad: not anticlockwise");

    // An orbit has its own radius and direction. The next Fly to circles its
    // point at the plane's own again: 150 m, anticlockwise.
    let here = v(&gcs);
    run(FleetAction::Orbit {
        lat: here.lat,
        lon: here.lon,
        radius: 250.0,
        clockwise: true,
        speed: 0.0,
        alt: None,
        adjust: false,
    });
    sleep(Duration::from_secs(40));
    let (_, roll) = sample(&gcs, 10);
    assert!(roll > 0.05, "the orbit banked {roll} rad: not clockwise");
    run(FleetAction::FlyTo {
        lat: here.lat,
        lon: here.lon,
        alt: here.alt_rel,
        points: Vec::new(),
    });
    assert!(
        failed.lock().unwrap().is_empty(),
        "{:?}",
        failed.lock().unwrap()
    );
    sleep(Duration::from_secs(40));
    let (d, roll) = sample(&gcs, 2 * LAP);
    eprintln!("Fly to after an orbit: circle radius {d:.1} m");
    assert!((d - 150.0).abs() < TOLERANCE, "flew a {d} m circle");
    assert!(roll < -0.1, "banked {roll} rad: not anticlockwise");

    // Put the old radius back.
    run(FleetAction::LoiterRadius {
        radius: old as f32,
        exact: true,
    });
    assert!(
        failed.lock().unwrap().is_empty(),
        "{:?}",
        failed.lock().unwrap()
    );
    assert_eq!(param_step().map(|p| p.2), Some(old));
}
