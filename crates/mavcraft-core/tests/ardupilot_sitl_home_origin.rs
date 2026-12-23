//! Home and the EKF origin against a real ArduCopter SITL, checked on what
//! the copter reports back (HOME_POSITION, GPS_GLOBAL_ORIGIN, HEARTBEAT).
//!
//! - With GPS: home set on the ground stays put when the copter arms
//!   (ArduPilot locks a home set by command), "home at the vehicle" moves it
//!   to where the copter is, and a new EKF origin is refused because the GPS
//!   already set one.
//! - Without GPS (non-GPS EKF sources): no origin until the ground station
//!   sets one; the origin is taken once, a second one is refused, and home
//!   can be set after it.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep, FleetVehicle};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

const HOME: (f64, f64) = (-35.363261, 149.165230);
const HOME_ALT: f32 = 584.0;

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

/// Metres between two points (flat earth, fine for a few hundred metres).
fn dist_m(a: (f64, f64), b: (f64, f64)) -> f64 {
    let dy = (b.0 - a.0) * 111_320.0;
    let dx = (b.1 - a.1) * 111_320.0 * a.0.to_radians().cos();
    (dx * dx + dy * dy).sqrt()
}

/// `m` metres north of `p`.
fn north(p: (f64, f64), m: f64) -> (f64, f64) {
    (p.0 + m / 111_320.0, p.1)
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

fn start(bin: &str, instance: u16, extra: &str) -> Sitl {
    let dir = std::env::temp_dir().join(format!(
        "mavcraft-sitl-home-{instance}-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("extra.parm");
    std::fs::write(&file, extra).unwrap();
    let mut defaults = vec![file.display().to_string()];
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        defaults.insert(0, p);
    }
    let child = Command::new(bin)
        .current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{instance}"))
        .args(["--home", &format!("{},{},{HOME_ALT},0", HOME.0, HOME.1)])
        .args(["--defaults", &defaults.join(",")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start arducopter SITL");
    Sitl { child, dir }
}

type Results = Arc<Mutex<Vec<(u64, String)>>>;

fn connect(instance: u16) -> (Gcs, Results) {
    let results: Results = Default::default();
    let r2 = results.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::FleetJob(j) = e {
            let r = match &j.step {
                FleetStep::Done => "done".to_string(),
                FleetStep::Skipped { reason } => format!("skipped:{reason}"),
                FleetStep::Failed { reason, detail } => {
                    eprintln!("job {} #{}: {reason} {detail:?}", j.job, j.sysid);
                    format!("failed:{reason}")
                }
                _ => return,
            };
            r2.lock().unwrap().push((j.job, r));
        }
    }));
    gcs.pair_trusted(&[1]);
    let link = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * instance,
    };
    wait_until("TCP", Duration::from_secs(30), || {
        gcs.connect(&link).is_ok()
    });
    wait_until("the copter", Duration::from_secs(60), || {
        gcs.fleet().len() == 1
    });
    (gcs, results)
}

fn v(gcs: &Gcs) -> FleetVehicle {
    gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap()
}

fn run(gcs: &Gcs, results: &Results, a: FleetAction) -> String {
    let job = gcs.fleet_run(a.clone(), vec![1]).unwrap();
    let mut out = String::new();
    wait_until(&format!("{a:?}"), Duration::from_secs(20), || match results
        .lock()
        .unwrap()
        .iter()
        .find(|(j, _)| *j == job)
    {
        Some((_, r)) => {
            out = r.clone();
            true
        }
        None => false,
    });
    out
}

#[test]
fn ardupilot_home_set_on_the_ground_survives_arming() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = start(&bin, 17, "");
    let (gcs, results) = connect(17);
    wait_until(
        "position, home and EKF origin",
        Duration::from_secs(120),
        || {
            let v = v(&gcs);
            v.has_position && v.has_home && v.has_origin
        },
    );
    // The GPS set the origin where the copter is.
    let o = v(&gcs);
    assert!(dist_m((o.origin_lat, o.origin_lon), HOME) < 5.0);
    let origin = (o.origin_lat, o.origin_lon);

    // Home 60 m north, set while disarmed.
    let set = north(HOME, 60.0);
    let r = run(
        &gcs,
        &results,
        FleetAction::SetHome {
            lat: set.0,
            lon: set.1,
            alt: Some(HOME_ALT + 2.0),
        },
    );
    assert_eq!(r, "done");
    let h = v(&gcs);
    assert!(
        dist_m((h.home_lat, h.home_lon), set) < 0.5,
        "home moved to the point"
    );
    assert!((h.home_alt - (HOME_ALT + 2.0)).abs() < 0.1);

    // An origin the GPS already set can't be moved: refused, and said so.
    let r = run(
        &gcs,
        &results,
        FleetAction::SetOrigin {
            lat: set.0,
            lon: set.1,
            alt: Some(HOME_ALT),
        },
    );
    assert_eq!(r, "failed:originSet");
    assert!(dist_m((v(&gcs).origin_lat, v(&gcs).origin_lon), origin) < 0.5);

    // Arm (Guided, retrying until the EKF is happy): home stays where it was set.
    let t0 = Instant::now();
    while !v(&gcs).armed {
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed");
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
    // A few seconds armed: a home moved on arming would have been sent by now.
    sleep(Duration::from_secs(3));
    let h = v(&gcs);
    assert!(
        dist_m((h.home_lat, h.home_lon), set) < 0.5,
        "arming kept the home that was set, got {},{}",
        h.home_lat,
        h.home_lon
    );

    // Home at the vehicle: where the copter is now (armed, on the ground),
    // at the ground's height and not the 2 m above it set before.
    assert_eq!(run(&gcs, &results, FleetAction::SetHomeCurrent), "done");
    let h = v(&gcs);
    assert!(dist_m((h.home_lat, h.home_lon), (h.lat, h.lon)) < 2.0);
    assert!(dist_m((h.home_lat, h.home_lon), set) > 50.0);
    assert!(
        (h.home_alt - HOME_ALT).abs() < 1.0,
        "home at {}",
        h.home_alt
    );

    // The same in the air: home moves below the copter, and heights still
    // count from the ground.
    let takeoff = FleetAction::Takeoff {
        alt: 10.0,
        alts: vec![],
    };
    assert_eq!(run(&gcs, &results, takeoff), "done");
    let here = north((h.lat, h.lon), 20.0);
    let fly = FleetAction::FlyTo {
        lat: here.0,
        lon: here.1,
        alt: 10.0,
        points: vec![],
    };
    assert_eq!(run(&gcs, &results, fly), "done");
    wait_until("there", Duration::from_secs(40), || {
        let c = v(&gcs);
        dist_m((c.lat, c.lon), here) < 1.0 && c.groundspeed < 0.3
    });
    let ground = v(&gcs).home_alt;
    assert_eq!(run(&gcs, &results, FleetAction::SetHomeCurrent), "done");
    sleep(Duration::from_secs(1));
    let c = v(&gcs);
    assert!(dist_m((c.home_lat, c.home_lon), here) < 2.0);
    assert!((c.home_alt - ground).abs() < 0.5, "home at {}", c.home_alt);
    assert!((c.alt_rel - 10.0).abs() < 1.5, "now {} m", c.alt_rel);
    assert!(c.airborne);
    assert_eq!(run(&gcs, &results, FleetAction::Land), "done");
    wait_until("landed", Duration::from_secs(60), || !v(&gcs).armed);
}

#[test]
fn ardupilot_ekf_origin_without_gps() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    // No GPS at all, and an EKF that doesn't wait for one (as with optical
    // flow or a beacon system that gives no global position).
    let _sitl = start(
        &bin,
        18,
        "GPS1_TYPE 0\nEK3_SRC1_POSXY 0\nEK3_SRC1_VELXY 0\nEK3_SRC1_VELZ 0\n",
    );
    let (gcs, results) = connect(18);
    // Time for the EKF to start: still no origin, no home.
    sleep(Duration::from_secs(15));
    let n = v(&gcs);
    assert!(!n.has_origin, "no origin without GPS");
    assert!(!n.has_home);

    // Set it on the map: the copter takes it and reports it back.
    let here = north(HOME, 25.0);
    let r = run(
        &gcs,
        &results,
        FleetAction::SetOrigin {
            lat: here.0,
            lon: here.1,
            alt: Some(HOME_ALT),
        },
    );
    assert_eq!(r, "done");
    let o = v(&gcs);
    assert!(o.has_origin);
    assert!(dist_m((o.origin_lat, o.origin_lon), here) < 0.5);
    assert!((o.origin_alt - HOME_ALT).abs() < 0.1);

    // Once per boot: a second one is refused, and the first stays.
    let r = run(
        &gcs,
        &results,
        FleetAction::SetOrigin {
            lat: north(here, 100.0).0,
            lon: here.1,
            alt: Some(HOME_ALT),
        },
    );
    assert_eq!(r, "failed:originSet");
    assert!(dist_m((v(&gcs).origin_lat, v(&gcs).origin_lon), here) < 0.5);

    // With an origin, home can be set too (for Return to launch).
    let r = run(
        &gcs,
        &results,
        FleetAction::SetHome {
            lat: here.0,
            lon: here.1,
            alt: Some(HOME_ALT),
        },
    );
    assert_eq!(r, "done");
    let h = v(&gcs);
    assert!(h.has_home && dist_m((h.home_lat, h.home_lon), here) < 0.5);
}
