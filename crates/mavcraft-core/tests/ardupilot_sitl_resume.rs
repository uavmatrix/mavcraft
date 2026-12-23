//! Resume mission against real ArduCopter SITL: fly part of a mission, Return,
//! land, then rebuild the mission from the last waypoint reached and fly it
//! again. Checks that the vehicle keeps the rebuilt mission (home, takeoff,
//! the speed setting, then the rest), takes off and goes straight to the
//! resume waypoint, and that a flying vehicle continues at a chosen item.
//!
//! Runs when `ARDUPILOT_SITL` points at `arducopter` (+ `ARDUPILOT_PARAMS`);
//! otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::mission::{cmd, renumber, MissionItem, FRAME_GLOBAL, FRAME_MISSION};
use mavcraft_core::mission_resume::{default_from, rc};
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};

// Instance 16 (TCP 5920): clear of the other SITL tests.
const INSTANCE: u16 = 16;
const JUMP_TAG: u16 = 600;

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

fn start(bin: &str) -> Sitl {
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-resume-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(bin);
    c.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,0"])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        c.args(["--defaults", &p]);
    }
    Sitl {
        child: c.spawn().expect("start SITL"),
        dir,
    }
}

fn metres(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let k = 111_320.0;
    let dx = (lon2 - lon1) * k * lat1.to_radians().cos();
    let dy = (lat2 - lat1) * k;
    (dx * dx + dy * dy).sqrt()
}

fn arm(gcs: &Gcs) {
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
    wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
}

#[test]
fn copter_resumes_after_rtl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the resume mission test");
        return;
    };
    let _sitl = start(&bin);
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let steps: Arc<Mutex<Vec<(u64, FleetStep)>>> = Arc::default();
    let st = steps.clone();
    let gcs = Gcs::new(Arc::new(move |e| match e {
        CoreEvent::ParamsLoaded { .. } => *l.lock().unwrap() = true,
        CoreEvent::FleetJob(j) => st.lock().unwrap().push((j.job, j.step)),
        _ => {}
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    let t = gcs.telemetry();
    let (lat, lon) = (t.home_lat, t.home_lon);
    // Waypoints B-D on a line north, 40 m apart; A off to the east, so a
    // flight that skips A never comes near it.
    let wp = |n: f64| MissionItem::waypoint(0, lat + 0.00036 * n, lon, 15.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, lat, lon, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(0, 0.0, 0.0, 15.0)
        },
        MissionItem {
            command: rc::DO_CHANGE_SPEED,
            frame: FRAME_MISSION,
            param1: 1.0,
            param2: 6.0,
            param3: -1.0,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        },
        MissionItem::waypoint(0, lat + 0.00036, lon + 0.0006, 15.0), // 3 A
        wp(2.0),                                                     // 4 B
        wp(3.0),                                                     // 5 C
        wp(4.0),                                                     // 6 D
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            frame: FRAME_MISSION,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        },
    ];
    renumber(&mut items);
    gcs.mission_upload(&items).unwrap();

    // A mission with nothing flown yet has nothing to skip.
    assert!(matches!(
        gcs.mission_resume(3, None),
        Err(Error::Rejected(_))
    ));

    // Fly it from the ground with the plain Start mission: arm, then AUTO +
    // MISSION_START (without it the copter waits for the throttle stick).
    arm(&gcs);
    gcs.start_mission().unwrap();
    assert_eq!(gcs.telemetry().mode, "AUTO");
    // Rebuilding the mission of an armed vehicle is refused.
    assert!(matches!(gcs.mission_resume(4, None), Err(Error::Armed)));
    wait_until("flying to C", Duration::from_secs(120), || {
        gcs.telemetry().wp_current >= 5
    });
    // Reached so far: the takeoff (ArduPilot reports the speed change after it
    // in its place), A and B.
    wait_until("B reported reached", Duration::from_secs(3), || {
        gcs.telemetry().wp_reached == 4
    });
    assert_eq!(gcs.telemetry().wp_reached_count, 3);
    let interrupted = gcs.telemetry().wp_current;
    gcs.return_to_launch().unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    wait_until("landed and disarmed", Duration::from_secs(150), || {
        !gcs.telemetry().armed
    });

    // The app offers the last waypoint reached: B.
    let current = gcs.mission_download().unwrap();
    let from = default_from(&current, interrupted);
    assert_eq!(
        from, 4,
        "resume offered at {from} (was flying to {interrupted})"
    );
    let fp = mavcraft_core::mission_resume::fingerprint(&current);
    let r = gcs.mission_resume(from, Some(&fp)).unwrap();
    assert!(r.verified);
    // The same offer again finds the rebuilt mission, not the one it was
    // made for, and changes nothing.
    assert!(matches!(
        gcs.mission_resume(from, Some(&fp)),
        Err(Error::Rejected(_))
    ));
    assert_eq!(r.skipped, 1);
    assert_eq!(r.carried, 1);
    assert!(r.has_takeoff);
    assert_eq!(r.resume_at, 3);
    let back = gcs.mission_download().unwrap();
    let cmds: Vec<u16> = back.iter().map(|i| i.command).collect();
    assert_eq!(
        cmds,
        vec![16, cmd::NAV_TAKEOFF, rc::DO_CHANGE_SPEED, 16, 16, 16, 20]
    );
    assert!((back[3].x - items[4].x).abs() < 1e-6, "B is first");
    assert!((back[2].param2 - 6.0).abs() < 1e-3, "speed kept");

    // Fly the rebuilt mission: takeoff, then straight to B (A is skipped).
    // This time through the fleet path, with the copter already armed in
    // AUTO on the ground (where it waits for the throttle): Start mission
    // must still take off, not skip it as "already in AUTO".
    arm(&gcs);
    gcs.set_mode("AUTO").unwrap();
    sleep(Duration::from_secs(2));
    assert!(
        gcs.telemetry().armed && gcs.telemetry().alt_rel < 1.0,
        "waits on the ground in AUTO"
    );
    gcs.fleet_run(FleetAction::StartMission, vec![1]).unwrap();
    wait_until("climb", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 10.0
    });
    let mut min_a = f64::MAX;
    wait_until("reach B", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        min_a = min_a.min(metres(t.lat, t.lon, items[3].x, items[3].y));
        metres(t.lat, t.lon, back[3].x, back[3].y) < 4.0
    });
    assert!(
        min_a > 30.0,
        "flew near A ({min_a:.1} m), which was skipped"
    );
    assert!(gcs.telemetry().wp_current >= 3);

    // In the air: Return, then continue at D (item 5) without a new upload.
    gcs.return_to_launch().unwrap();
    sleep(Duration::from_secs(2));
    gcs.mission_continue_at(5).unwrap();
    assert_eq!(gcs.telemetry().mode, "AUTO");
    wait_until("flying to D", Duration::from_secs(10), || {
        gcs.telemetry().wp_current == 5
    });
    wait_until("reach D", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        metres(t.lat, t.lon, back[5].x, back[5].y) < 4.0
    });
    // The vehicle says so too: takeoff and the waypoints, not the speed change.
    wait_until("D reported reached", Duration::from_secs(20), || {
        gcs.telemetry().wp_reached == 5
    });
    gcs.land().unwrap();
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });

    // Jump to items the copter can't navigate to: it accepts, and reports the
    // next one it can. The jump is done, not timed out.
    let mut tagged = items.clone();
    tagged.insert(
        3,
        MissionItem {
            command: JUMP_TAG,
            frame: FRAME_MISSION,
            param1: 7.0,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        },
    );
    renumber(&mut tagged);
    gcs.mission_upload(&tagged).unwrap();
    let flown = gcs.telemetry().wp_reached_count;
    for (seq, reported) in [(5, 5), (2, 4), (6, 6), (3, 4), (0, 1)] {
        let job = gcs
            .fleet_run(FleetAction::MissionCurrent { seq }, vec![1])
            .unwrap();
        let mut last = None;
        wait_until("jump to finish", Duration::from_secs(20), || {
            last = steps
                .lock()
                .unwrap()
                .iter()
                .rev()
                .find(|(j, _)| *j == job)
                .map(|(_, s)| s.clone());
            matches!(last, Some(FleetStep::Done | FleetStep::Failed { .. }))
        });
        assert!(
            matches!(last, Some(FleetStep::Done)),
            "jump to {seq}: {last:?}"
        );
        wait_until("the new item", Duration::from_secs(5), || {
            gcs.telemetry().wp_current == reported
        });
    }
    // Jumping there isn't reaching it.
    assert_eq!(gcs.telemetry().wp_reached_count, flown);
}
