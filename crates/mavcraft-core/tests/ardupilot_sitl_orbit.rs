//! "Orbit here" against a real ArduCopter SITL, which has no MAV_CMD_DO_ORBIT:
//! the copter flies to the centre in Guided, switches to CIRCLE and flies out
//! to the circle, clockwise, at the asked radius; the operator's own
//! CIRCLE_OPTIONS come back afterwards; a dragged radius changes only
//! CIRCLE_RADIUS and the copter moves out to the new circle while it stays
//! in CIRCLE; counter-clockwise turns the other way. CIRCLE keeps the pilot's
//! throttle stick for climb and descent, so the test centres it by override. Checked on what the
//! copter reports (HEARTBEAT mode, GLOBAL_POSITION_INT, PARAM_VALUE).
//!
//! Runs when `ARDUPILOT_SITL` points at `arducopter`; otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep, FleetVehicle};
use mavcraft_core::{geo, CoreEvent, Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega::{MavMessage, RC_CHANNELS_OVERRIDE_DATA};

const INSTANCE: u16 = 31;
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

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn start(bin: &str, params: &str) -> Sitl {
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-orbit-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("extra.parm");
    std::fs::write(&file, params).unwrap();
    let child = Command::new(bin)
        .current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .args(["--home", &format!("{},{},584,0", HOME.0, HOME.1)])
        .arg(format!("-I{INSTANCE}"))
        .args(["--defaults", &file.display().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|e| panic!("start SITL: {e}"));
    Sitl { child, dir }
}

fn v(gcs: &Gcs) -> FleetVehicle {
    gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap()
}

/// Run a fleet command on the copter and wait for its result.
fn run(
    gcs: &Gcs,
    results: &Arc<std::sync::Mutex<Vec<(u64, String)>>>,
    a: FleetAction,
    secs: u64,
) -> String {
    let job = gcs.fleet_run(a.clone(), vec![1]).unwrap();
    let mut out = String::new();
    wait_until(&format!("{a:?}"), Duration::from_secs(secs), || {
        if let Some((_, r)) = results.lock().unwrap().iter().find(|(j, _)| *j == job) {
            out = r.clone();
            true
        } else {
            false
        }
    });
    out
}

/// Bearing of the copter seen from the centre, degrees.
fn bearing_from(c: (f64, f64), v: &FleetVehicle) -> f64 {
    geo::bearing(c.0, c.1, v.lat, v.lon)
}

/// Signed change of bearing over `secs` s: positive is clockwise.
fn turn(gcs: &Gcs, c: (f64, f64), secs: u64) -> f64 {
    let a = bearing_from(c, &v(gcs));
    sleep(Duration::from_secs(secs));
    let b = bearing_from(c, &v(gcs));
    (b - a + 540.0) % 360.0 - 180.0
}

#[test]
fn ardupilot_orbit_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_PARAMS")
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let _sitl = start(&bin, &params);

    let results: Arc<std::sync::Mutex<Vec<(u64, String)>>> = Default::default();
    let r2 = results.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::FleetJob(j) = e {
            let r = match &j.step {
                FleetStep::Done => "done".to_string(),
                FleetStep::Skipped { reason } => format!("skipped:{reason}"),
                FleetStep::Failed { .. } => {
                    eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
                    format!("failed:{:?}", j.step)
                }
                _ => return,
            };
            r2.lock().unwrap().push((j.job, r));
        }
    }));
    gcs.pair_trusted(&[1]);
    let link = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP", Duration::from_secs(30), || {
        gcs.connect(&link).is_ok()
    });
    wait_until("the copter", Duration::from_secs(60), || {
        gcs.fleet().len() == 1
    });
    wait_until("position and home", Duration::from_secs(120), || {
        let v = v(&gcs);
        v.has_position && v.has_home
    });

    // Guided and armed, retrying until the EKF has a position.
    let t0 = Instant::now();
    while !(v(&gcs).mode == "GUIDED" && v(&gcs).armed) {
        assert!(
            t0.elapsed() < Duration::from_secs(180),
            "never armed in Guided"
        );
        let _ = gcs.fleet_run(
            FleetAction::Mode {
                mode: "GUIDED".into(),
            },
            vec![1],
        );
        sleep(Duration::from_secs(2));
        let _ = gcs.fleet_run(FleetAction::Arm, vec![1]);
        sleep(Duration::from_secs(3));
    }
    let r = run(
        &gcs,
        &results,
        FleetAction::Takeoff {
            alt: 15.0,
            alts: Vec::new(),
        },
        30,
    );
    assert_eq!(r, "done");
    wait_until("15 m", Duration::from_secs(30), || v(&gcs).alt_rel > 13.5);

    gcs.fetch_params().unwrap();
    let options = gcs.param("CIRCLE_OPTIONS").expect("CIRCLE_OPTIONS");

    // In CIRCLE the throttle stick still climbs and descends, and SITL's
    // simulated radio holds it low: centre it, as a pilot would.
    let stop = Arc::new(AtomicBool::new(false));
    let sticks = {
        let (gcs, stop) = (gcs.clone(), stop.clone());
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                let _ = gcs.send(&MavMessage::RC_CHANNELS_OVERRIDE(
                    RC_CHANNELS_OVERRIDE_DATA {
                        target_system: 1,
                        target_component: 1,
                        chan3_raw: 1500,
                        ..Default::default()
                    },
                ));
                sleep(Duration::from_millis(200));
            }
        })
    };

    // Clockwise, 20 m radius, 4 m/s, 30 m north of here, at 20 m.
    let here = v(&gcs);
    let (clat, clon) = geo::offset(here.lat, here.lon, 0.0, 30.0);
    let c = (clat, clon);
    let orbit = |radius: f32, clockwise: bool, adjust: bool| FleetAction::Orbit {
        lat: clat,
        lon: clon,
        radius,
        clockwise,
        speed: 4.0,
        alt: Some(20.0),
        adjust,
    };
    let t0 = Instant::now();
    let r = run(&gcs, &results, orbit(20.0, true, false), 90);
    assert_eq!(r, "done");
    eprintln!("orbit started after {:?}", t0.elapsed());
    assert_eq!(v(&gcs).mode, "CIRCLE");
    wait_until("on the 20 m circle", Duration::from_secs(40), || {
        let v = v(&gcs);
        (geo::distance(clat, clon, v.lat, v.lon) - 20.0).abs() < 3.0
            && (v.alt_rel - 20.0).abs() < 2.0
    });
    let d = turn(&gcs, c, 3);
    eprintln!("clockwise: {d:.1}° in 3 s");
    assert!(d > 5.0, "not clockwise: {d}");
    // 4 m/s on a 20 m circle is about 11°/s.
    assert!(d < 60.0, "too fast: {d}");

    // Start at centre was set for the switch only.
    gcs.fetch_params().unwrap();
    assert_eq!(gcs.param("CIRCLE_OPTIONS"), Some(options));
    let radius_cm = gcs
        .param("CIRCLE_RADIUS")
        .or_else(|| gcs.param("CIRCLE_RADIUS_M").map(|m| m * 100.0));
    assert!((radius_cm.unwrap() - 2000.0).abs() < 1.0, "{radius_cm:?}");

    // Dragged out to 35 m: still CIRCLE, out on the new circle.
    let r = run(&gcs, &results, orbit(35.0, true, true), 15);
    assert_eq!(r, "done");
    wait_until("on the 35 m circle", Duration::from_secs(40), || {
        let v = v(&gcs);
        (geo::distance(clat, clon, v.lat, v.lon) - 35.0).abs() < 3.0
    });
    assert_eq!(v(&gcs).mode, "CIRCLE");

    // Counter-clockwise: a new orbit, the other way round.
    let r = run(&gcs, &results, orbit(25.0, false, false), 90);
    assert_eq!(r, "done");
    wait_until("on the 25 m circle", Duration::from_secs(40), || {
        let v = v(&gcs);
        (geo::distance(clat, clon, v.lat, v.lon) - 25.0).abs() < 3.0
    });
    let d = turn(&gcs, c, 3);
    eprintln!("counter-clockwise: {d:.1}° in 3 s");
    assert!(d < -5.0, "not counter-clockwise: {d}");
    gcs.fetch_params().unwrap();
    assert_eq!(gcs.param("CIRCLE_OPTIONS"), Some(options));

    // Return ends the orbit.
    let r = run(&gcs, &results, FleetAction::Rtl { alts: Vec::new() }, 20);
    assert_eq!(r, "done");
    assert_eq!(v(&gcs).mode, "RTL");
    stop.store(true, Ordering::Relaxed);
    let _ = sticks.join();
}
