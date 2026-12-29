//! Takeoff on a fixed-wing ArduPlane, flown on real ArduPilot SITL.
//!
//! ArduPlane refuses MAV_CMD_NAV_TAKEOFF unless it is a QuadPlane, so the
//! Takeoff button sets TKOFF_ALT and switches to TAKEOFF mode: the plane runs
//! up the runway, climbs to that height and circles there.
//!   - Plane 1 (the active vehicle): arm, then `Gcs::takeoff`.
//!   - Plane 2 (a second link): the fleet Takeoff action arms it and takes
//!     it off at its own height.
//!   - Both are then disarmed in TAKEOFF mode and taken off again, higher:
//!     each must climb to the new height. Plane 2 once more with the plain
//!     Arm, which starts a takeoff in that mode.
//!
//! Runs with `ARDUPILOT_SITL_PLANE` (an `arduplane` binary). Without it, skips.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instances 40 and 41: clear of the other SITL tests.
const FIRST_INSTANCE: u16 = 40;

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
    fn start(bin: &str, sysid: u8) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-plane-takeoff-{sysid}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let defaults = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../mavcraft-firmware/sitl-defaults/plane.parm"
        );
        let mut text = std::fs::read_to_string(defaults).unwrap_or_default();
        text.push_str(&format!("\nSYSID_THISMAV {sysid}\n"));
        let file = dir.join("defaults.parm");
        std::fs::write(&file, text).unwrap();
        // Two runways side by side, both pointing north.
        let lon = 149.165230 + 0.0003 * (sysid as f64 - 1.0);
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "plane", "--speedup", "1", "-w"])
            .args(["--home", &format!("-35.363261,{lon},584,0")])
            .arg(format!("-I{}", FIRST_INSTANCE + sysid as u16 - 1))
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

#[test]
fn ardupilot_plane_takeoff_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_PLANE") else {
        eprintln!("ARDUPILOT_SITL_PLANE not set: skipping");
        return;
    };
    let _sitls: Vec<Sitl> = (1..=2u8).map(|s| Sitl::start(&bin, s)).collect();

    let steps: Arc<Mutex<Vec<(u64, u8, FleetStep)>>> = Arc::default();
    let loaded = Arc::new(Mutex::new(false));
    let (log, l) = (steps.clone(), loaded.clone());
    let gcs = Gcs::new(Arc::new(move |e| match e {
        CoreEvent::FleetJob(j) => {
            if matches!(j.step, FleetStep::Failed { .. } | FleetStep::Skipped { .. }) {
                eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
            }
            log.lock().unwrap().push((j.job, j.sysid, j.step.clone()));
        }
        CoreEvent::ParamsLoaded { .. } => *l.lock().unwrap() = true,
        _ => {}
    }));
    gcs.pair_trusted(&[1, 2]);
    let link = |s: u8| LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * (FIRST_INSTANCE + s as u16 - 1),
    };
    wait_until("TCP #1", Duration::from_secs(30), || {
        gcs.connect(&link(1)).is_ok()
    });
    wait_until("TCP #2", Duration::from_secs(30), || {
        gcs.add_link(&link(2)).is_ok()
    });
    wait_until("two planes", Duration::from_secs(60), || {
        gcs.fleet().len() == 2
    });
    // Plane 1 is the active vehicle: the button acts on it.
    *loaded.lock().unwrap() = false;
    wait_until("plane 1 active", Duration::from_secs(30), || {
        gcs.set_active(1).is_ok() && gcs.target().0 == 1
    });
    wait_until("params of plane 1", Duration::from_secs(180), || {
        *loaded.lock().unwrap() || gcs.param("TKOFF_ALT").is_some()
    });
    wait_until("positions and homes", Duration::from_secs(120), || {
        gcs.fleet().iter().all(|v| v.has_position && v.has_home)
    });

    // Not a QuadPlane: the Takeoff button is offered and means TAKEOFF mode.
    let p = gcs.vehicle_profile();
    assert!(p.commands.takeoff.is_some(), "{:?}", p.commands);

    // Disarmed: refused with "arm first", nothing changes.
    assert!(gcs.takeoff(40.0).is_err());
    assert!(!gcs.telemetry().armed);

    // Plane 1: arm, then Takeoff.
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed");
        sleep(Duration::from_secs(2));
    }
    gcs.takeoff(40.0).expect("takeoff");
    assert_eq!(gcs.target().0, 1);
    assert_eq!(gcs.telemetry().mode, "TAKEOFF");
    assert_eq!(gcs.param("TKOFF_ALT").map(|v| v.round()), Some(40.0));
    wait_until("plane 1 climbs past 35 m", Duration::from_secs(90), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 1 && v.alt_rel > 35.0 && v.mode == "TAKEOFF")
    });
    // Plane 2 stayed on the ground, disarmed.
    assert!(gcs.fleet().iter().any(|v| v.sysid == 2 && !v.armed));

    // Plane 2: the fleet action arms it and takes it off at 60 m.
    let job = gcs
        .fleet_run(
            FleetAction::Takeoff {
                alt: 30.0,
                alts: vec![(2, 60.0)],
            },
            vec![2],
        )
        .unwrap();
    let done = || -> BTreeMap<u8, bool> {
        let mut out = BTreeMap::new();
        for (j, s, step) in steps.lock().unwrap().iter() {
            if *j == job {
                match step {
                    FleetStep::Done => {
                        out.insert(*s, true);
                    }
                    FleetStep::Failed { .. } | FleetStep::Skipped { .. } => {
                        out.insert(*s, false);
                    }
                    _ => {}
                }
            }
        }
        out
    };
    wait_until("fleet takeoff job", Duration::from_secs(120), || {
        !done().is_empty()
    });
    assert_eq!(done().get(&2), Some(&true), "fleet takeoff of plane 2");
    wait_until("plane 2 climbs past 55 m", Duration::from_secs(120), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 2 && v.armed && v.alt_rel > 55.0 && v.mode == "TAKEOFF")
    });

    // Disarmed in TAKEOFF mode (a crash, a forced disarm): ArduPlane keeps the
    // old takeoff's target until the mode is entered again. The next takeoff
    // must climb to the height it was given, not to the one before.
    let down = |sysid: u8| {
        wait_until("the plane to lie still", Duration::from_secs(180), || {
            gcs.fleet()
                .iter()
                .any(|v| v.sysid == sysid && !v.armed && v.alt_rel < 3.0 && v.groundspeed < 0.5)
        });
        assert!(
            gcs.fleet()
                .iter()
                .any(|v| v.sysid == sysid && v.mode == "TAKEOFF"),
            "plane {sysid} is still in TAKEOFF mode"
        );
    };
    // Plane 1, the button: 40 m before, 70 m now.
    gcs.arm(false, true).expect("force disarm plane 1");
    down(1);
    let t0 = Instant::now();
    while let Err(e) = gcs.arm_and_takeoff(70.0) {
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "arm and take off again: {e:?}"
        );
        sleep(Duration::from_secs(2));
    }
    assert_eq!(gcs.telemetry().mode, "TAKEOFF");
    assert_eq!(gcs.param("TKOFF_ALT").map(|v| v.round()), Some(70.0));
    wait_until("plane 1 climbs past 62 m", Duration::from_secs(120), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 1 && v.armed && v.alt_rel > 62.0 && v.mode == "TAKEOFF")
    });

    // Plane 2, the fleet action: 60 m before, 85 m now.
    wait_until("plane 2 active", Duration::from_secs(30), || {
        gcs.set_active(2).is_ok() && gcs.target().0 == 2
    });
    gcs.arm(false, true).expect("force disarm plane 2");
    down(2);
    let t0 = Instant::now();
    loop {
        let job = gcs
            .fleet_run(
                FleetAction::Takeoff {
                    alt: 30.0,
                    alts: vec![(2, 85.0)],
                },
                vec![2],
            )
            .unwrap();
        let result = || {
            steps.lock().unwrap().iter().find_map(|(j, s, step)| {
                if *j != job || *s != 2 {
                    return None;
                }
                match step {
                    FleetStep::Done => Some(true),
                    FleetStep::Failed { .. } | FleetStep::Skipped { .. } => Some(false),
                    _ => None,
                }
            })
        };
        wait_until("fleet takeoff job again", Duration::from_secs(120), || {
            result().is_some()
        });
        if result() == Some(true) {
            break;
        }
        // Not ready to arm yet after the hard landing.
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "fleet takeoff of plane 2 again"
        );
        sleep(Duration::from_secs(2));
    }
    wait_until("plane 2 climbs past 77 m", Duration::from_secs(120), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 2 && v.armed && v.alt_rel > 77.0 && v.mode == "TAKEOFF")
    });

    // The same with the plain Arm: a plane armed in TAKEOFF takes off at once,
    // so the mode is entered again before the arm. Plane 2, the Arm button:
    // 85 m before, 100 m now.
    gcs.arm(false, true).expect("force disarm plane 2 again");
    down(2);
    wait_until("TKOFF_ALT 100 on plane 2", Duration::from_secs(30), || {
        gcs.set_param("TKOFF_ALT", 100.0).is_ok()
    });
    let t0 = Instant::now();
    while let Err(e) = gcs.arm(true, false) {
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "arm plane 2 again: {e:?}"
        );
        sleep(Duration::from_secs(2));
    }
    wait_until("plane 2 climbs past 92 m", Duration::from_secs(120), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 2 && v.armed && v.alt_rel > 92.0 && v.mode == "TAKEOFF")
    });
}
