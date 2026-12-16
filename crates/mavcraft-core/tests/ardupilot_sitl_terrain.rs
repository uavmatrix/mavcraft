//! Terrain for the vehicle against real ArduCopter SITL. With no terrain
//! files on its "SD card", the copter asks the ground station for the grid
//! around it. Without a source it gets nothing and keeps waiting; with one,
//! it loads every block, reports the source's ground under it, answers a
//! TERRAIN_CHECK for a terrain waypoint after a mission upload, and in
//! flight measures its height above that ground.
//!
//! The ground is a made-up slope (not the real Canberra hills), so a block
//! put in the wrong place or turned the wrong way shows up as a wrong height.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use mavcraft_core::terrain::ElevationSource;
use mavcraft_core::{Gcs, LinkConfig};

// Instance 8 (TCP 5840): apart from the other SITL tests.
const INSTANCE: u16 = 8;
const HOME: (f64, f64) = (-35.363261, 149.165230);
/// MAV_FRAME_GLOBAL_TERRAIN_ALT.
const FRAME_TERRAIN: u8 = 10;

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

/// 600 m at home, rising 5 m per 100 m north and 10 m per 100 m east.
struct Slope;
impl Slope {
    fn at(lat: f64, lon: f64) -> f64 {
        let north = (lat - HOME.0) * 111_319.49;
        let east = (lon - HOME.1) * 111_319.49 * HOME.0.to_radians().cos();
        600.0 + north * 0.05 + east * 0.1
    }
}
impl ElevationSource for Slope {
    fn height(&self, lat: f64, lon: f64) -> Option<f64> {
        Some(Slope::at(lat, lon))
    }
}

#[test]
fn ardupilot_terrain_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-terrain-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cmd = Command::new(&bin);
    cmd.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", &format!("{},{},584,353", HOME.0, HOME.1)]);
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        cmd.args(["--defaults", &p]);
    }
    let child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start arducopter SITL");
    let _sitl = Sitl { child, dir };

    let gcs = Gcs::new(Arc::new(|_| {}));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("parameters", Duration::from_secs(60), || {
        gcs.param("TERRAIN_ENABLE").is_some()
    });
    assert_eq!(
        gcs.param("TERRAIN_ENABLE"),
        Some(1.0),
        "terrain is on by default"
    );
    wait_until("GPS fix", Duration::from_secs(90), || {
        gcs.telemetry().gps_fix >= 3
    });

    // No source: the vehicle asks, gets nothing, and keeps waiting.
    gcs.set_terrain_source(None);
    wait_until("a terrain request", Duration::from_secs(60), || {
        gcs.terrain_status().requests > 0
    });
    sleep(Duration::from_secs(3));
    let s = gcs.terrain_status();
    assert_eq!(s.blocks_sent, 0);
    let v = s
        .vehicles
        .iter()
        .find(|v| v.sysid == 1)
        .expect("vehicle listed");
    assert!(v.pending > 0, "the vehicle should still wait: {v:?}");
    eprintln!("without a source: {} requests, vehicle {v:?}", s.requests);

    // With a source: every block arrives and the vehicle has its ground.
    gcs.set_terrain_source(Some(Arc::new(Slope)));
    wait_until("terrain loaded", Duration::from_secs(90), || {
        let s = gcs.terrain_status();
        s.vehicles
            .iter()
            .any(|v| v.sysid == 1 && v.pending == 0 && v.loaded > 0 && v.terrain_height.is_some())
    });
    let s = gcs.terrain_status();
    let v = s.vehicles.iter().find(|v| v.sysid == 1).unwrap().clone();
    let t = gcs.telemetry();
    let want = Slope::at(t.lat, t.lon);
    eprintln!(
        "loaded: {} blocks sent, {} failed, vehicle {v:?}, ground under it {want:.1}",
        s.blocks_sent, s.blocks_failed
    );
    assert!(s.blocks_sent > 0 && s.blocks_failed == 0);
    assert_eq!(v.spacing, 100);
    let got = v.terrain_height.unwrap() as f64;
    assert!(
        (got - want).abs() < 1.5,
        "ground under the vehicle {got}, expected {want}"
    );

    // A terrain waypoint 200 m north and 300 m east, 40 m above the ground
    // there (40 m higher than at home): the upload asks the vehicle to load
    // it (TERRAIN_CHECK) and its answer is the slope there.
    let m = 111_319.49;
    let (wlat, wlon) = (
        HOME.0 + 200.0 / m,
        HOME.1 + 300.0 / (m * HOME.0.to_radians().cos()),
    );
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, HOME.0, HOME.1, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, 0.0, 0.0, 20.0)
        },
        MissionItem {
            frame: FRAME_TERRAIN,
            ..MissionItem::waypoint(2, wlat, wlon, 40.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let ground_wp = Slope::at(wlat, wlon);
    let t0 = Instant::now();
    loop {
        let checks = gcs.terrain_status().checks;
        assert_eq!(checks.len(), 1, "one terrain item checked: {checks:?}");
        if let Some(h) = checks[0].terrain_height {
            eprintln!("check: ground at the waypoint {h}, expected {ground_wp:.1}");
            assert!(
                (h as f64 - ground_wp).abs() < 1.5,
                "ground at the waypoint {h}, expected {ground_wp}"
            );
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(60),
            "no answer to TERRAIN_CHECK"
        );
        // The vehicle answers a check once; ask again until it has the blocks.
        if t0.elapsed().as_secs() % 3 == 2 {
            gcs.terrain_check(wlat, wlon).unwrap();
        }
        sleep(Duration::from_secs(1));
    }

    // Fly it: at the waypoint the copter holds 40 m above our ground, which
    // is 40 m higher there than at home (10 m north, 30 m east).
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
    gcs.takeoff(20.0).unwrap();
    wait_until("climb to 18 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 18.0
    });
    gcs.start_mission().unwrap();
    let near = |t: &mavcraft_core::state::Telemetry| {
        let n = (t.lat - wlat) * m;
        let e = (t.lon - wlon) * m * HOME.0.to_radians().cos();
        (n * n + e * e).sqrt()
    };
    wait_until("at the terrain waypoint", Duration::from_secs(120), || {
        let t = gcs.telemetry();
        near(&t) < 3.0 && t.climb.abs() < 0.3
    });
    sleep(Duration::from_secs(2));
    let t = gcs.telemetry();
    let v = gcs
        .terrain_status()
        .vehicles
        .into_iter()
        .find(|v| v.sysid == 1)
        .unwrap();
    let above = v.current_height.expect("height above terrain") as f64;
    // Above home: 40 m plus how much higher the ground is here.
    let want_rel = 40.0 + ground_wp - Slope::at(HOME.0, HOME.1);
    eprintln!(
        "at the waypoint: {above:.1} m above terrain (want 40), {:.1} m above home (want {want_rel:.1})",
        t.alt_rel
    );
    assert!((above - 40.0).abs() < 3.0, "height above terrain {above}");
    assert!(
        (t.alt_rel as f64 - want_rel).abs() < 3.0,
        "height above home {}",
        t.alt_rel
    );
    let _ = gcs.land();
}
