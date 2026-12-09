//! A flight controller whose GPS has no fix, against real ArduCopter SITL.
//! SITL's u-blox keeps reporting where it is (as a real receiver with a
//! backup battery reports its last position) but never locks, so the EKF has
//! no position: GLOBAL_POSITION_INT stays at 0,0. The core keeps the GPS's
//! own position apart, for the map to show the vehicle there as "last known",
//! without treating it as a position estimate.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};

// Instance 15 (TCP 5910): apart from the other SITL tests.
const INSTANCE: u16 = 15;
const HOME: (f64, f64) = (59.9118, 10.7509);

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

#[test]
fn ardupilot_no_gps_fix_keeps_last_known_position() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-nogps-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // The GPS locks only after an hour.
    let nogps = dir.join("nogps.parm");
    std::fs::write(&nogps, "SIM_GPS_LOCKTIME 3600\n").unwrap();
    let mut defaults = vec![nogps.display().to_string()];
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        defaults.insert(0, p);
    }
    let child = Command::new(&bin)
        .current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", &format!("{},{},100,35", HOME.0, HOME.1)])
        .args(["--defaults", &defaults.join(",")])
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
    wait_until("the GPS's position", Duration::from_secs(90), || {
        gcs.telemetry().has_gps_pos
    });
    // A few more seconds: still no fix, and still no position estimate.
    sleep(Duration::from_secs(5));
    let t = gcs.telemetry();
    assert!(t.gps_fix < 2, "no fix, got fix type {}", t.gps_fix);
    assert!(!t.has_position, "the EKF has no position without a fix");
    assert!(t.has_gps_pos);
    assert!(
        (t.gps_lat - HOME.0).abs() < 1e-4 && (t.gps_lon - HOME.1).abs() < 1e-4,
        "the GPS's last known position is where the vehicle is: {},{}",
        t.gps_lat,
        t.gps_lon
    );
    // The fleet entry the map draws other vehicles from carries it too.
    let v = gcs
        .fleet()
        .into_iter()
        .find(|v| v.sysid == 1)
        .expect("vehicle in the fleet");
    assert!(v.has_gps_pos && !v.has_position);
    assert!((v.gps_lat - HOME.0).abs() < 1e-4 && (v.gps_lon - HOME.1).abs() < 1e-4);
}
