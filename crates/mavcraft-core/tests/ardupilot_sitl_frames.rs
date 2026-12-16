//! More ArduPilot frames against real SITL, checked on what each vehicle
//! reports:
//! - copter frames beyond the quad (hexa, octa, Y6, tri, octaquad, deca):
//!   MavCraft knows the frame from its HEARTBEAT (the map icon), arms in
//!   GUIDED, takes off, lands and disarms;
//! - ground and water vehicles (Rover, skid-steer Rover, motorboat,
//!   sailboat): a mission from the Plan view driven in AUTO, Pause (HOLD)
//!   and Continue (back to AUTO at the same item), then Return home.
//!
//! Copter frames run when `ARDUPILOT_SITL` points at `arducopter`, the
//! others when `ARDUPILOT_SITL_ROVER` points at `ardurover`.
//! `ARDUPILOT_DEFAULTS` points at ArduPilot's `Tools/autotest/default_params`
//! (or a copy). Without them each test skips. One SITL at a time
//! (`--test-threads 1`): several at once starve a small CI runner.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::fleet::{FleetAction, FleetStep, FleetVehicle};
use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL, FRAME_MISSION};
use mavcraft_core::{geo, CoreEvent, Error, Gcs, LinkConfig};

#[path = "support/sane.rs"]
mod sane;

// Instances 70-79 (TCP 6460-6550): clear of the other SITL tests.
const INSTANCE: u16 = 70;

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
    /// Start `bin` as `model` with ArduPilot's default parameter files
    /// `defaults` (from `ARDUPILOT_DEFAULTS`), or `None` to skip.
    fn start(bin_var: &str, model: &str, defaults: &[&str]) -> Option<Sitl> {
        let (Ok(bin), Ok(dir)) = (std::env::var(bin_var), std::env::var("ARDUPILOT_DEFAULTS"))
        else {
            eprintln!("{bin_var} or ARDUPILOT_DEFAULTS not set: skipping");
            return None;
        };
        let files: Vec<String> = defaults
            .iter()
            .map(|f| format!("{dir}/{f}"))
            .inspect(|p| assert!(Path::new(p).exists(), "{p} missing"))
            .collect();
        let work = std::env::temp_dir().join(format!(
            "mavcraft-sitl-frames-{model}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).unwrap();
        let child = Command::new(bin)
            .current_dir(&work)
            .args(["--model", model, "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &files.join(",")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start SITL");
        Some(Sitl { child, dir: work })
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Link {
    gcs: Gcs,
    events: Arc<Mutex<Vec<CoreEvent>>>,
    failed: Arc<Mutex<Vec<String>>>,
}

impl Link {
    fn open() -> Link {
        let events: Arc<Mutex<Vec<CoreEvent>>> = Default::default();
        let failed: Arc<Mutex<Vec<String>>> = Default::default();
        let (ev, fl) = (events.clone(), failed.clone());
        let gcs = Gcs::new(Arc::new(move |e| {
            if let CoreEvent::FleetJob(j) = &e {
                if matches!(j.step, FleetStep::Failed { .. }) {
                    eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
                    fl.lock().unwrap().push(format!("{:?}", j.step));
                }
            }
            ev.lock().unwrap().push(e);
        }));
        gcs.pair_trusted(&[1]);
        let tcp = LinkConfig::Tcp {
            host: "127.0.0.1".into(),
            port: 5760 + 10 * INSTANCE,
        };
        wait_until("TCP", Duration::from_secs(30), || gcs.connect(&tcp).is_ok());
        // Built before the waits, so a failure still disconnects.
        let l = Link {
            gcs,
            events,
            failed,
        };
        wait_until("vehicle", Duration::from_secs(60), || {
            l.gcs.target().0 == 1 && l.gcs.telemetry().firmware.is_some()
        });
        wait_until("parameters", Duration::from_secs(120), || {
            l.events
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
        });
        wait_until("position and home", Duration::from_secs(120), || {
            let t = l.gcs.telemetry();
            t.has_position && t.has_home
        });
        l
    }

    fn v(&self) -> FleetVehicle {
        self.gcs.fleet().into_iter().find(|v| v.sysid == 1).unwrap()
    }

    /// A fleet action, as the Fly view's buttons send it; it must not fail.
    fn run(&self, a: FleetAction) {
        self.failed.lock().unwrap().clear();
        let what = format!("{a:?}");
        let job = self.gcs.fleet_run(a, vec![1]).unwrap();
        wait_until(&format!("{what} done"), Duration::from_secs(60), || {
            self.events.lock().unwrap().iter().any(|e| {
                matches!(e, CoreEvent::FleetJob(j) if j.job == job
                    && matches!(j.step, FleetStep::Done | FleetStep::Failed { .. }))
            })
        });
        let f = self.failed.lock().unwrap().clone();
        assert!(f.is_empty(), "{what} failed: {f:?}");
    }

    /// Arm, retrying while the EKF and GPS settle (pre-arm checks).
    fn arm(&self) {
        let t0 = Instant::now();
        while let Err(e) = self.gcs.arm(true, false) {
            assert!(
                t0.elapsed() < Duration::from_secs(120),
                "never armed: {e} {:?}",
                self.gcs
                    .status_messages()
                    .iter()
                    .rev()
                    .take(5)
                    .collect::<Vec<_>>()
            );
            sleep(Duration::from_secs(2));
        }
        wait_until("armed", Duration::from_secs(5), || {
            self.gcs.telemetry().armed
        });
    }

    fn mode_is(&self, mode: &str, secs: u64) {
        wait_until(&format!("mode {mode}"), Duration::from_secs(secs), || {
            self.gcs.telemetry().mode == mode
        });
    }
}

impl Drop for Link {
    fn drop(&mut self) {
        self.gcs.disconnect();
    }
}

fn from_home(v: &FleetVehicle) -> f64 {
    geo::distance(v.lat, v.lon, v.home_lat, v.home_lon)
}

// MAV_TYPE values each frame reports.
const QUADROTOR: u32 = 2;
const HEXAROTOR: u32 = 13;
const OCTOROTOR: u32 = 14;
const TRICOPTER: u32 = 15;
const DECAROTOR: u32 = 35;

/// A copter frame: reported as `mav_type`, arms, takes off, lands.
fn copter_frame(model: &str, parm: &str, mav_type: u32) {
    let Some(_sitl) = Sitl::start("ARDUPILOT_SITL", model, &["copter.parm", parm]) else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    assert_eq!(gcs.vehicle_kind().class, VehicleClass::Copter);
    let v = l.v();
    assert_eq!(v.mav_type, mav_type, "{model}: MAV_TYPE");
    assert_ne!(v.mav_type, QUADROTOR);

    gcs.set_mode("GUIDED").unwrap();
    l.arm();
    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 8 m", Duration::from_secs(60), || {
        let t = gcs.telemetry();
        sane::check(&t);
        t.alt_rel > 8.0
    });
    // Hovering steadily where it took off.
    sleep(Duration::from_secs(5));
    let t = gcs.telemetry();
    assert!(
        (t.alt_rel - 10.0).abs() < 1.5,
        "{model}: holds 10 m, {}",
        t.alt_rel
    );
    assert!(from_home(&l.v()) < 5.0, "{model}: drifted");
    gcs.land().unwrap();
    assert_eq!(gcs.telemetry().mode, "LAND");
    wait_until("landed and disarmed", Duration::from_secs(90), || {
        !gcs.telemetry().armed
    });
}

#[test]
fn hexa_flies() {
    copter_frame("hexa", "copter-hexa.parm", HEXAROTOR);
}

#[test]
fn octa_flies() {
    copter_frame("octa", "copter-octa.parm", OCTOROTOR);
}

#[test]
fn y6_flies() {
    // Y6 is six motors on three arms: a hexarotor to MAVLink.
    copter_frame("y6", "copter-y6.parm", HEXAROTOR);
}

#[test]
fn tri_flies() {
    copter_frame("tri", "copter-tri.parm", TRICOPTER);
}

#[test]
fn octaquad_flies() {
    copter_frame("octa-quad", "copter-octaquad.parm", OCTOROTOR);
}

#[test]
fn deca_flies() {
    copter_frame("deca", "copter-deca.parm", DECAROTOR);
}

/// A ground or water vehicle drives a mission: AUTO through the waypoints,
/// Pause holds, Continue resumes at the same item, Return comes home.
fn drives_a_mission(model: &str, defaults: &[&str], leg: f64, secs: u64) {
    let Some(_sitl) = Sitl::start("ARDUPILOT_SITL_ROVER", model, defaults) else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    let k = gcs.vehicle_kind();
    assert!(
        matches!(k.class, VehicleClass::Rover | VehicleClass::Boat),
        "{model}: {:?}",
        k.class
    );
    // Nothing that flies is offered or sent.
    assert!(matches!(gcs.takeoff(10.0), Err(Error::NotForVehicle(_))));

    let t = gcs.telemetry();
    let (hl, ho) = (t.home_lat, t.home_lon);
    let a = geo::offset(hl, ho, 0.0, leg);
    let b = geo::offset(hl, ho, 60.0, leg * 1.3);
    let c = geo::offset(hl, ho, 120.0, leg);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, hl, ho, 0.0)
        },
        MissionItem::waypoint(1, a.0, a.1, 0.0),
        MissionItem::waypoint(2, b.0, b.1, 0.0),
        MissionItem::waypoint(3, c.0, c.1, 0.0),
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            frame: FRAME_MISSION,
            param4: 0.0,
            ..MissionItem::waypoint(4, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    assert_eq!(gcs.mission_download().unwrap().len(), items.len());

    gcs.set_mode("HOLD").unwrap();
    l.arm();
    // Rover refuses AUTO until its EKF uses the GPS, which can come after
    // arming is allowed: keep asking for a while.
    let t0 = Instant::now();
    while let Err(e) = gcs.start_mission() {
        assert!(t0.elapsed() < Duration::from_secs(90), "start mission: {e}");
        sleep(Duration::from_secs(2));
    }
    assert_eq!(gcs.telemetry().mode, "AUTO");
    wait_until("driving to waypoint 2", Duration::from_secs(secs), || {
        let t = gcs.telemetry();
        sane::check(&t);
        t.wp_current >= 2
    });

    // Pause: HOLD, stopped. Continue: AUTO again, on the same item.
    let item = gcs.telemetry().wp_current;
    l.run(FleetAction::Pause);
    l.mode_is("HOLD", 10);
    if !model.starts_with("sailboat") {
        wait_until("stopped", Duration::from_secs(20), || {
            l.v().groundspeed < 0.3
        });
    }
    l.run(FleetAction::Continue);
    l.mode_is("AUTO", 10);
    assert_eq!(
        gcs.telemetry().wp_current,
        item,
        "continues at the same item"
    );
    wait_until("driving to waypoint 3", Duration::from_secs(secs), || {
        gcs.telemetry().wp_current >= 3
    });

    // Return: RTL brings it home.
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    wait_until("home", Duration::from_secs(secs * 2), || {
        from_home(&l.v()) < 10.0
    });
    gcs.set_mode("HOLD").unwrap();
    gcs.arm(false, false).unwrap();
}

#[test]
fn rover_drives_a_mission() {
    drives_a_mission("rover", &["rover.parm"], 40.0, 90);
}

#[test]
fn skid_steer_rover_drives_a_mission() {
    drives_a_mission("rover-skid", &["rover.parm", "rover-skid.parm"], 40.0, 90);
}

#[test]
fn motorboat_drives_a_mission() {
    drives_a_mission("motorboat", &["rover.parm", "motorboat.parm"], 40.0, 120);
}

#[test]
fn sailboat_sails_a_mission() {
    drives_a_mission("sailboat", &["rover.parm", "sailboat.parm"], 60.0, 240);
}

/// A rover that has driven its mission to the end sits in AUTO with nothing
/// left to do. Pause then only holds: going back to AUTO would drive the
/// whole mission again from item 1, so Continue isn't offered.
#[test]
fn rover_pause_after_a_finished_mission_does_not_offer_continue() {
    let Some(_sitl) = Sitl::start("ARDUPILOT_SITL_ROVER", "rover", &["rover.parm"]) else {
        return;
    };
    let l = Link::open();
    let gcs = &l.gcs;
    let t = gcs.telemetry();
    let (hl, ho) = (t.home_lat, t.home_lon);
    let a = geo::offset(hl, ho, 0.0, 25.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, hl, ho, 0.0)
        },
        MissionItem::waypoint(1, a.0, a.1, 0.0),
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();

    gcs.set_mode("HOLD").unwrap();
    l.arm();
    let t0 = Instant::now();
    while let Err(e) = gcs.start_mission() {
        assert!(t0.elapsed() < Duration::from_secs(90), "start mission: {e}");
        sleep(Duration::from_secs(2));
    }
    wait_until("mission finished", Duration::from_secs(90), || {
        gcs.telemetry().mission_state == mavcraft_core::autopilot::MISSION_STATE_COMPLETE
    });
    assert_eq!(gcs.telemetry().mode, "AUTO");

    l.run(FleetAction::Pause);
    l.mode_is("HOLD", 10);
    assert!(
        l.v().paused.is_none(),
        "nothing to continue: {:?}",
        l.v().paused
    );
    // Continue skips it: the rover stays put in HOLD.
    gcs.fleet_run(FleetAction::Continue, vec![1]).unwrap();
    sleep(Duration::from_secs(3));
    assert_eq!(gcs.telemetry().mode, "HOLD");
    gcs.arm(false, false).unwrap();
}
