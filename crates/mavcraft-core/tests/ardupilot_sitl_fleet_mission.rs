//! One plan for three real ArduCopter SITL instances, each on its own link
//! with its own system id ("Send to fleet" in the Plan view):
//! - every copter gets its own copy of the plan in one upload job, moved
//!   15 m sideways and 5 m higher per copter;
//! - one spaced start (3 s apart) takes them off one after another and
//!   flies the missions;
//! - checked on what the copters report: each reaches its own waypoints,
//!   they never come closer than 10 m to each other, and all land.
//!
//! Runs when `ARDUPILOT_SITL` points at `arducopter`; otherwise it skips.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep, FleetVehicle};
use mavcraft_core::mission::{cmd, MissionItem};
use mavcraft_core::{geo, CoreEvent, Gcs, LinkConfig};

const FIRST_INSTANCE: u16 = 25;
const HOME: (f64, f64) = (-35.363261, 149.165230);
/// Metres between the copters on the ground and between their routes.
const SPACING: f64 = 15.0;
const ALT: f32 = 15.0;
const ALT_STEP: f32 = 5.0;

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
    fn start(bin: &str, sysid: u8, home: (f64, f64), params: &str) -> Sitl {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-sitl-fleet-mission-{sysid}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("extra.parm");
        std::fs::write(&file, format!("{params}\nSYSID_THISMAV {sysid}\n")).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .args(["--home", &format!("{},{},584,0", home.0, home.1)])
            .arg(format!("-I{}", FIRST_INSTANCE + sysid as u16 - 1))
            .args(["--defaults", &file.display().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|e| panic!("start SITL #{sysid}: {e}"));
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

fn item(command: u16, lat: f64, lon: f64, z: f32) -> MissionItem {
    MissionItem {
        seq: 0,
        frame: 3,
        command,
        current: false,
        autocontinue: true,
        param1: 0.0,
        param2: 0.0,
        param3: 0.0,
        param4: 0.0,
        x: lat,
        y: lon,
        z,
    }
}

/// A copter's plan and the two waypoints it should reach.
type Plan = (Vec<MissionItem>, [(f64, f64); 2]);

/// Copter `n` (0-based) gets the plan moved `n` × 15 m east and 5 m higher:
/// take off, two waypoints north, land at the second one.
fn mission_for(n: usize) -> Plan {
    let east = SPACING * n as f64;
    let alt = ALT + ALT_STEP * n as f32;
    let base = geo::offset(HOME.0, HOME.1, 90.0, east);
    let wp1 = geo::offset(base.0, base.1, 0.0, 60.0);
    let wp2 = geo::offset(base.0, base.1, 0.0, 120.0);
    let mut items = vec![
        item(cmd::NAV_WAYPOINT, base.0, base.1, 0.0),
        item(cmd::NAV_TAKEOFF, 0.0, 0.0, alt),
        item(cmd::NAV_WAYPOINT, wp1.0, wp1.1, alt),
        item(cmd::NAV_WAYPOINT, wp2.0, wp2.1, alt),
        item(cmd::NAV_LAND, wp2.0, wp2.1, 0.0),
    ];
    items[0].frame = 0;
    for (i, it) in items.iter_mut().enumerate() {
        it.seq = i as u16;
    }
    (items, [wp1, wp2])
}

fn by_id(gcs: &Gcs) -> BTreeMap<u8, FleetVehicle> {
    gcs.fleet().into_iter().map(|v| (v.sysid, v)).collect()
}

#[test]
fn ardupilot_fleet_mission_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_PARAMS")
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    // Three copters on the ground 15 m apart, west to east.
    let _sitls: Vec<Sitl> = (1..=3u8)
        .map(|s| {
            let home = geo::offset(HOME.0, HOME.1, 90.0, SPACING * (s as f64 - 1.0));
            Sitl::start(&bin, s, home, &params)
        })
        .collect();

    // Every job step, so the test can wait for a job and print why a step failed.
    let steps: Arc<Mutex<Vec<(u64, u8, FleetStep)>>> = Arc::default();
    let log = steps.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::FleetJob(j) = e {
            if matches!(j.step, FleetStep::Failed { .. }) {
                eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
            }
            log.lock().unwrap().push((j.job, j.sysid, j.step.clone()));
        }
    }));
    let finished = |job: u64| -> BTreeMap<u8, bool> {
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

    gcs.pair_trusted(&[1, 2, 3]);
    let link = |s: u8| LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * (FIRST_INSTANCE + s as u16 - 1),
    };
    wait_until("TCP #1", Duration::from_secs(30), || {
        gcs.connect(&link(1)).is_ok()
    });
    for s in 2..=3 {
        wait_until("TCP", Duration::from_secs(30), || {
            gcs.add_link(&link(s)).is_ok()
        });
    }
    wait_until("three copters", Duration::from_secs(60), || {
        gcs.fleet().len() == 3
    });
    wait_until("positions and homes", Duration::from_secs(120), || {
        gcs.fleet().iter().all(|v| v.has_position && v.has_home)
    });

    // One upload job: every copter its own plan, side by side.
    let plans: Vec<Plan> = (0..3).map(mission_for).collect();
    let missions: Vec<(u8, Vec<MissionItem>)> = plans
        .iter()
        .enumerate()
        .map(|(i, p)| (i as u8 + 1, p.0.clone()))
        .collect();
    let job = gcs
        .fleet_run(FleetAction::UploadMission { missions }, vec![1, 2, 3])
        .unwrap();
    wait_until("three uploads", Duration::from_secs(60), || {
        finished(job).len() == 3
    });
    assert!(
        finished(job).values().all(|ok| *ok),
        "uploads: {:?}",
        finished(job)
    );
    // The active copter's plan reads back as sent (ArduPilot rewrites home).
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), 5);
    let active = gcs.target().0 as usize;
    let sent = &plans[active - 1].0;
    for (a, b) in back.iter().zip(sent).skip(1) {
        assert_eq!(a.command, b.command);
        assert!((a.z - b.z).abs() < 0.1, "{a:?} vs {b:?}");
        if a.command == cmd::NAV_WAYPOINT {
            assert!(geo::distance(a.x, a.y, b.x, b.y) < 0.5);
        }
    }

    // Wait until every copter can arm (the EKF needs a position): arm in
    // Guided, then disarm, so the start below measures only the start.
    let t0 = Instant::now();
    while !gcs.fleet().iter().all(|v| v.mode == "GUIDED") {
        assert!(
            t0.elapsed() < Duration::from_secs(180),
            "never ready for Guided"
        );
        let rest: Vec<u8> = gcs
            .fleet()
            .iter()
            .filter(|v| v.mode != "GUIDED")
            .map(|v| v.sysid)
            .collect();
        let _ = gcs.fleet_run(
            FleetAction::Mode {
                mode: "GUIDED".into(),
            },
            rest,
        );
        sleep(Duration::from_secs(5));
    }
    let t0 = Instant::now();
    while !gcs.fleet().iter().all(|v| v.armed) {
        assert!(t0.elapsed() < Duration::from_secs(180), "never armed");
        let rest: Vec<u8> = gcs
            .fleet()
            .iter()
            .filter(|v| !v.armed)
            .map(|v| v.sysid)
            .collect();
        let _ = gcs.fleet_run(FleetAction::Arm, rest);
        sleep(Duration::from_secs(4));
    }
    gcs.fleet_run(FleetAction::Disarm, vec![1, 2, 3]).unwrap();
    wait_until("disarmed", Duration::from_secs(20), || {
        gcs.fleet().iter().all(|v| !v.armed)
    });

    // One spaced start, 3 s apart: take off to each plan's height, then AUTO.
    let alts: Vec<(u8, f32)> = (1..=3u8)
        .map(|s| (s, ALT + ALT_STEP * (s as f32 - 1.0)))
        .collect();
    let t0 = Instant::now();
    let start = gcs
        .fleet_run_spaced(
            FleetAction::FlyMission { alt: ALT, alts },
            vec![1, 2, 3],
            3.0,
        )
        .unwrap();

    // Fly: record when each copter leaves the ground, how close each gets
    // to its own waypoints, and how close the copters get to each other.
    let mut lifted: BTreeMap<u8, Duration> = BTreeMap::new();
    let mut reached: BTreeMap<(u8, usize), f64> = BTreeMap::new();
    let mut closest = f64::INFINITY;
    let mut auto_seen: BTreeMap<u8, bool> = BTreeMap::new();
    wait_until(
        "three missions flown and landed",
        Duration::from_secs(240),
        || {
            let vs = by_id(&gcs);
            for v in vs.values() {
                if v.alt_rel > 2.0 {
                    lifted.entry(v.sysid).or_insert(t0.elapsed());
                }
                if v.mode == "AUTO" {
                    auto_seen.insert(v.sysid, true);
                }
                for (k, wp) in plans[v.sysid as usize - 1].1.iter().enumerate() {
                    let d = geo::distance(v.lat, v.lon, wp.0, wp.1);
                    let e = reached.entry((v.sysid, k)).or_insert(f64::INFINITY);
                    *e = e.min(d);
                }
            }
            let list: Vec<&FleetVehicle> = vs.values().collect();
            for i in 0..list.len() {
                for j in i + 1..list.len() {
                    let (a, b) = (list[i], list[j]);
                    if !(a.airborne || b.airborne) {
                        continue;
                    }
                    let h = geo::distance(a.lat, a.lon, b.lat, b.lon);
                    let d = (h * h + ((a.alt_rel - b.alt_rel) as f64).powi(2)).sqrt();
                    closest = closest.min(d);
                }
            }
            lifted.len() == 3 && vs.values().all(|v| !v.armed)
        },
    );
    eprintln!("lifted: {lifted:?}");
    eprintln!("closest to own waypoints: {reached:?}");
    eprintln!("closest approach between copters: {closest:.1} m");
    assert_eq!(
        finished(start).values().filter(|ok| **ok).count(),
        3,
        "start job: {:?}",
        finished(start)
    );
    assert_eq!(auto_seen.len(), 3, "all flew in AUTO: {auto_seen:?}");
    assert!(
        lifted[&2] > lifted[&1] + Duration::from_millis(2000),
        "{lifted:?}"
    );
    assert!(
        lifted[&3] > lifted[&2] + Duration::from_millis(2000),
        "{lifted:?}"
    );
    for ((s, k), d) in &reached {
        assert!(*d < 5.0, "#{s} missed its waypoint {}: {d:.1} m", k + 1);
    }
    assert!(closest >= 10.0, "copters came within {closest:.1} m");
    // Each landed at the end of its own route.
    for v in by_id(&gcs).values() {
        let wp2 = plans[v.sysid as usize - 1].1[1];
        let d = geo::distance(v.lat, v.lon, wp2.0, wp2.1);
        assert!(
            d < 5.0,
            "#{} landed {d:.1} m from its landing spot",
            v.sysid
        );
    }
}
