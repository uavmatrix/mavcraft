//! Failure and wind injection on the built-in simulator, against real
//! ArduPilot SITL (`Gcs::sim_params_read` / `sim_params_write`, used by the
//! Simulator drawer's "Failures and wind").
//!
//! - Only SIM_* names, and only on a link pinned to that simulator: a plain
//!   link (what a real drone uses) is refused, so is any other parameter.
//! - Each failure the drawer offers changes what the vehicle reports: GPS
//!   lost drops the fix, a battery drop lowers the voltage, RC lost starts the
//!   radio failsafe, a dead motor brings the copter down; wind is set and
//!   read back. Clearing restores it.
//!
//! Runs with `ARDUPILOT_SITL` (an ArduCopter SITL build) and optionally
//! `ARDUPILOT_PARAMS`; skips without it.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// TCP 6530: clear of the other SITL tests.
const INSTANCE: u16 = 77;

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

fn start(bin: &Path) -> Sitl {
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-faults-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(bin);
    c.current_dir(&dir)
        .args(["--model", "quad", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,353"])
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

fn tcp() -> LinkConfig {
    LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    }
}

fn read(gcs: &Gcs, url: &str, name: &str) -> Option<f64> {
    gcs.sim_params_read(1, url, &[name.to_string()]).unwrap()[0].value
}

fn write(gcs: &Gcs, url: &str, values: &[(&str, f64)]) {
    let v: Vec<(String, f64)> = values.iter().map(|(n, x)| (n.to_string(), *x)).collect();
    for p in gcs.sim_params_write(1, url, &v).unwrap() {
        let want = v.iter().find(|x| x.0 == p.name).unwrap().1;
        let got = p
            .value
            .unwrap_or_else(|| panic!("{} missing in this SITL", p.name));
        assert!(
            (got - want).abs() < 1e-3,
            "{} = {got}, wanted {want}",
            p.name
        );
    }
}

#[test]
fn copter_failures_and_wind() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping the simulator failure test");
        return;
    };
    let _sitl = start(Path::new(&bin));
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
            *l.lock().unwrap() = true;
        }
    }));
    let cfg = tcp();
    let url = cfg.to_url();

    // A plain link, as to a real drone: refused, nothing written.
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&cfg).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    let e = gcs.sim_params_write(1, &url, &[("SIM_RC_FAIL".into(), 1.0)]);
    assert!(
        e.is_err(),
        "wrote to a vehicle on a link not pinned to a simulator"
    );

    // The simulator's own pinned link, as the Simulator drawer opens it.
    gcs.connect_pinned(&cfg, Some(1)).unwrap();
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position && t.gps_fix >= 3
    });

    // Only SIM_* names; the wrong link or vehicle is refused.
    assert!(gcs
        .sim_params_write(1, &url, &[("SERVO1_FUNCTION".into(), 0.0)])
        .is_err());
    assert!(gcs
        .sim_params_read(1, &url, &["ARMING_CHECK".into()])
        .is_err());
    assert!(gcs
        .sim_params_write(1, "tcp:127.0.0.1:1", &[("SIM_RC_FAIL".into(), 1.0)])
        .is_err());
    assert!(gcs
        .sim_params_write(2, &url, &[("SIM_RC_FAIL".into(), 1.0)])
        .is_err());
    assert!(gcs
        .sim_params_write(1, &url, &[("SIM_RC_FAIL".into(), f64::NAN)])
        .is_err());

    // Exactly one of the GPS naming schemes exists (4.6: DISABLE, 4.7: GPS1_ENABLE).
    let old = read(&gcs, &url, "SIM_GPS_DISABLE").is_some();
    let new = read(&gcs, &url, "SIM_GPS1_ENABLE").is_some();
    assert!(old != new, "SIM_GPS_DISABLE {old}, SIM_GPS1_ENABLE {new}");
    let (gps_off, gps_on) = if old {
        (("SIM_GPS_DISABLE", 1.0), ("SIM_GPS_DISABLE", 0.0))
    } else {
        (("SIM_GPS1_ENABLE", 0.0), ("SIM_GPS1_ENABLE", 1.0))
    };

    // Wind, read back.
    write(
        &gcs,
        &url,
        &[
            ("SIM_WIND_SPD", 8.0),
            ("SIM_WIND_DIR", 90.0),
            ("SIM_WIND_TURB", 1.5),
        ],
    );
    assert_eq!(read(&gcs, &url, "SIM_WIND_SPD"), Some(8.0));
    write(&gcs, &url, &[("SIM_WIND_SPD", 0.0), ("SIM_WIND_TURB", 0.0)]);

    // A small GPS glitch (10 m = 0.00009°) is really sent, not taken for "already set".
    let glitch = if old {
        "SIM_GPS_GLITCH_X"
    } else {
        "SIM_GPS1_GLTCH_X"
    };
    write(&gcs, &url, &[(glitch, 10.0 / 111_320.0)]);
    assert!(read(&gcs, &url, glitch).unwrap() > 0.00008);
    write(&gcs, &url, &[(glitch, 0.0)]);

    // GPS lost on the ground: the fix goes, and comes back once cleared.
    write(&gcs, &url, &[gps_off]);
    wait_until("GPS fix lost", Duration::from_secs(20), || {
        gcs.telemetry().gps_fix < 2
    });
    write(&gcs, &url, &[gps_on]);
    wait_until("GPS fix back", Duration::from_secs(30), || {
        gcs.telemetry().gps_fix >= 3
    });

    // Battery drop: 3 cells at 3.45 V.
    let full = read(&gcs, &url, "SIM_BATT_VOLTAGE").unwrap();
    write(&gcs, &url, &[("SIM_BATT_VOLTAGE", 10.35)]);
    wait_until("battery voltage drop", Duration::from_secs(20), || {
        gcs.telemetry().battery_voltage < 10.8
    });
    write(&gcs, &url, &[("SIM_BATT_VOLTAGE", full)]);
    wait_until("battery full again", Duration::from_secs(20), || {
        gcs.telemetry().battery_voltage > 12.0
    });

    // Fly: wait for the EKF to be happy, arm in GUIDED, take off.
    let t0 = Instant::now();
    loop {
        if gcs.set_mode("GUIDED").is_ok() && gcs.arm(true, false).is_ok() {
            break;
        }
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed");
        sleep(Duration::from_secs(2));
    }
    gcs.takeoff(20.0).unwrap();
    wait_until("climb to 18 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 18.0
    });

    // RC lost in flight: the radio failsafe takes over (RTL or LAND).
    write(&gcs, &url, &[("SIM_RC_FAIL", 1.0)]);
    wait_until("radio failsafe", Duration::from_secs(20), || {
        let m = gcs.telemetry().mode;
        m == "RTL" || m == "LAND" || m == "Land" || m == "Return"
    });
    write(&gcs, &url, &[("SIM_RC_FAIL", 0.0)]);
    gcs.set_mode("GUIDED").unwrap();
    gcs.takeoff(20.0).ok();
    sleep(Duration::from_secs(5));

    // A dead motor: the quad can't hold its height.
    let before = gcs.telemetry().alt_rel;
    write(
        &gcs,
        &url,
        &[("SIM_ENGINE_MUL", 0.0), ("SIM_ENGINE_FAIL", 1.0)],
    );
    wait_until("dead motor brings it down", Duration::from_secs(20), || {
        let t = gcs.telemetry();
        t.alt_rel < before - 5.0
    });
    write(
        &gcs,
        &url,
        &[("SIM_ENGINE_FAIL", 0.0), ("SIM_ENGINE_MUL", 1.0)],
    );
}
