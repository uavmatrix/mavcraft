//! View only against real ArduCopter SITL: with it on, arming, a mode
//! change, a parameter write and a mission upload are refused by the core
//! and the copter reports nothing changed, while telemetry and parameter
//! reads still work. Turned off again, the same mode change goes through,
//! which shows the refusals came from view only and not from the copter.
//!
//! Runs when `ARDUPILOT_SITL` points at `arducopter` (`ARDUPILOT_PARAMS`:
//! copter.parm). Without it the test skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::FleetVehicle;
use mavcraft_core::mission::MissionItem;
use mavcraft_core::{Error, Gcs, LinkConfig};

// Clear of the other SITL tests' instances.
const INSTANCE: u16 = 33;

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
    fn start(bin: &str, params: &str) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-viewonly-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("extra.parm");
        std::fs::write(&file, params).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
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

fn view_only_refused<T: std::fmt::Debug>(what: &str, r: Result<T, Error>) {
    assert!(
        matches!(r, Err(Error::ViewOnly)),
        "{what}: expected a view-only refusal, got {r:?}"
    );
}

#[test]
fn ardupilot_view_only_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_PARAMS")
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let _sitl = Sitl::start(&bin, &params);
    let gcs = Gcs::new(Arc::new(|_| {}));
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
    wait_until("parameters", Duration::from_secs(120), || {
        gcs.param("WPNAV_SPEED").is_some()
    });
    let speed = gcs.param("WPNAV_SPEED").unwrap();
    let mode = v(&gcs).mode;

    gcs.set_view_only(true);
    view_only_refused("arm", gcs.arm(true, true));
    view_only_refused("mode", gcs.set_mode("GUIDED"));
    view_only_refused("param", gcs.set_param("WPNAV_SPEED", speed + 100.0));
    let h = v(&gcs);
    let wp = MissionItem::waypoint(1, h.home_lat, h.home_lon, 20.0);
    view_only_refused(
        "mission",
        gcs.mission_upload(&[MissionItem::waypoint(0, h.home_lat, h.home_lon, 0.0), wp]),
    );

    // Give the copter time to act on anything that slipped through.
    sleep(Duration::from_secs(4));
    let now = v(&gcs);
    assert!(!now.armed, "the copter armed");
    assert_eq!(now.mode, mode, "the mode changed");
    assert!(now.age_ms < 2_000, "telemetry stopped in view only");
    // Reading still works, and shows the old value.
    let read = gcs.read_params_now(&["WPNAV_SPEED".to_string()]);
    assert_eq!(
        read.get("WPNAV_SPEED").copied(),
        Some(speed),
        "the parameter changed"
    );

    // View only off: the same mode change goes through.
    gcs.set_view_only(false);
    gcs.set_mode("GUIDED").expect("mode change after view only");
    wait_until("GUIDED", Duration::from_secs(10), || {
        v(&gcs).mode == "GUIDED"
    });
}
