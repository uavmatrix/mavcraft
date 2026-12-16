//! PX4's events protocol and health and arming checks, against real PX4 SITL
//! with the SIH simulator (no Gazebo). The metadata file comes from the
//! vehicle over MAVFTP; turning the simulated GPS off (SIM_GPS_USED below 4
//! satellites) must show up as a decoded arming check that blocks Position
//! mode, and go away again when the GPS comes back.
//!
//! The vehicle's parameter metadata (`parameters.json` over MAVFTP) must be
//! its own release's: on PX4 1.16 the mode slots lack 1.18's Altitude Cruise
//! and the battery failsafe's value 3 has 1.16's meaning.
//!
//! Runs only when `PX4_SITL` points at a PX4 SITL build directory (the one
//! with `bin/px4` and `etc/`, e.g. `build/px4_sitl_default`); otherwise it skips.
//! Next to another PX4 SITL, set `PX4_SITL_INSTANCE` (PX4's `-i`; the vehicle
//! is then system id instance + 1) and `PX4_SITL_GCS_PORT` (the UDP port to
//! listen on, 14550 by default; PX4 sends there from its `px4-rc.mavlink`).

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::gcs::MetaSource;
use mavcraft_core::{Gcs, LinkConfig};

#[path = "support/sane.rs"]
mod sane;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(250));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Px4 {
    child: Child,
    dir: PathBuf,
}

impl Drop for Px4 {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// PX4's custom mode for Hold (main mode Auto 4, sub mode Loiter 3). Hold
/// needs a position but no RC (Position mode also wants RC, which SITL lacks).
const HOLD: u32 = (4 << 16) | (3 << 24);

#[test]
fn px4_health_checks_follow_the_gps() {
    let Ok(build) = std::env::var("PX4_SITL") else {
        eprintln!("PX4_SITL not set: skipping");
        return;
    };
    let build = PathBuf::from(build);
    let dir = std::env::temp_dir().join(format!("mavcraft-px4-events-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let instance: u8 = std::env::var("PX4_SITL_INSTANCE")
        .ok()
        .and_then(|i| i.parse().ok())
        .unwrap_or(0);
    let port: u16 = std::env::var("PX4_SITL_GCS_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(14550);
    let child = Command::new(build.join("bin/px4"))
        .current_dir(&dir)
        .arg(build.join("etc"))
        .args(["-s", "etc/init.d-posix/rcS", "-w", dir.to_str().unwrap()])
        .args(["-i", &instance.to_string()])
        .env("PX4_SYS_AUTOSTART", "10040") // SIH quadcopter
        .env("PX4_SIM_MODEL", "sihsim_quadx")
        .env("HEADLESS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start PX4 SITL");
    let _px4 = Px4 { child, dir };

    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "0.0.0.0".into(),
        port,
    })
    .expect("listen for PX4");
    let sysid = instance + 1;
    wait_until("vehicle", Duration::from_secs(60), || {
        gcs.target().0 == sysid
    });

    // The metadata is the vehicle's own file, and a first report arrives.
    wait_until("events metadata", Duration::from_secs(60), || {
        gcs.health_status().metadata != MetaSource::Loading
            && gcs.health_status().metadata != MetaSource::None
    });
    assert_eq!(
        gcs.health_status().metadata,
        MetaSource::Vehicle,
        "read over MAVFTP"
    );
    check_param_meta(&gcs);

    wait_until("a health report", Duration::from_secs(30), || {
        gcs.health_status().report.is_some()
    });
    let can_arm_pos = |g: &Gcs| {
        let r = g.health_status().report?;
        r.modes
            .iter()
            .find(|m| m.custom_modes.contains(&HOLD))
            .map(|m| m.can_arm)
    };
    let t = Instant::now();
    while can_arm_pos(&gcs) != Some(true) {
        assert!(
            t.elapsed() < Duration::from_secs(60),
            "Hold never armable: {:#?}",
            gcs.health_status().report
        );
        sleep(Duration::from_millis(250));
    }

    // PX4's values in the same ranges and units as ArduPilot's.
    wait_until("home and position", Duration::from_secs(60), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    sane::check(&gcs.telemetry());

    // GPS off: fewer than 4 satellites gives no fix.
    gcs.set_param("SIM_GPS_USED", 0.0)
        .expect("set SIM_GPS_USED");
    wait_until("a check that blocks Hold", Duration::from_secs(60), || {
        can_arm_pos(&gcs) == Some(false)
    });
    let r = gcs.health_status().report.unwrap();
    let pos = r
        .modes
        .iter()
        .find(|m| m.custom_modes.contains(&HOLD))
        .unwrap();
    let why: Vec<_> = r.checks_for(pos.index).collect();
    assert!(!why.is_empty(), "a decoded reason: {r:?}");
    assert!(
        why.iter()
            .all(|c| !c.text.is_empty() && !c.text.contains('{')),
        "texts are formatted: {why:?}"
    );
    eprintln!(
        "checks with no GPS: {:#?}",
        why.iter()
            .map(|c| (&c.text, &c.component))
            .collect::<Vec<_>>()
    );
    assert!(
        why.iter().any(|c| matches!(
            c.component.as_deref(),
            Some("gps" | "global_position_estimate" | "local_position_estimate")
        )),
        "blamed on the GPS or the position estimate: {why:?}"
    );
    assert!(
        r.components.iter().any(|c| c.name == "gps" && c.present),
        "health components listed"
    );

    // Arming in Hold is refused, and the vehicle's events say why.
    let _ = gcs.set_mode("HOLD");
    let refused = gcs.arm(true, false);
    eprintln!("arm: {refused:?}");
    let why = match refused {
        Err(mavcraft_core::Error::Rejected(why)) => why,
        r => panic!("arming without GPS in Hold is refused, got {r:?}"),
    };
    assert!(
        why.contains("position estimate") || why.contains("GPS"),
        "the refusal names the failing checks: {why}"
    );
    sleep(Duration::from_secs(1));
    // Said as both a STATUSTEXT and an event: listed once.
    let msgs = gcs.status_messages();
    let denied = msgs
        .iter()
        .filter(|m| m.text.starts_with("Arming denied"))
        .count();
    assert_eq!(denied, 1, "{msgs:#?}");

    // GPS back: the check clears.
    gcs.set_param("SIM_GPS_USED", 10.0)
        .expect("set SIM_GPS_USED");
    wait_until("Hold armable again", Duration::from_secs(90), || {
        can_arm_pos(&gcs) == Some(true)
    });
}

/// The vehicle's own parameter metadata, read over MAVFTP and converted for
/// the UI: its release's enum lists, not the bundled ones.
fn check_param_meta(gcs: &Gcs) {
    let meta = gcs
        .vehicle_param_meta()
        .expect("parameter metadata from the vehicle");
    eprintln!(
        "parameter metadata: PX4 {:?}, crc {:?}, {} bytes",
        meta.version,
        meta.crc,
        meta.params.len()
    );
    assert!(meta.crc.is_some(), "the general file names its CRC");
    let params: serde_json::Value = serde_json::from_str(&meta.params).unwrap();
    let slots = &params["COM_FLTMODE1"];
    assert_eq!(slots["t"], "e", "{slots}");
    assert_eq!(slots["v"]["2"], "Position");
    let bat = &params["COM_LOW_BAT_ACT"]["v"];
    assert_eq!(params["BAT_LOW_THR"]["u"], "norm");
    // Every parameter the vehicle has is described.
    wait_until("parameters", Duration::from_secs(90), || {
        gcs.params_owner().is_some()
    });
    let names: Vec<String> = gcs.params().into_iter().map(|p| p.name).collect();
    let missing: Vec<_> = names
        .iter()
        .filter(|n| params.get(n.as_str()).is_none())
        .collect();
    assert!(
        missing.len() * 20 < names.len(),
        "{} of {} parameters without metadata: {missing:?}",
        missing.len(),
        names.len()
    );
    if meta
        .version
        .as_deref()
        .is_some_and(|v| v.starts_with("1.16."))
    {
        // 1.18 added Altitude Cruise (16) and changed what 3 does.
        assert!(slots["v"].get("16").is_none(), "{slots}");
        assert_eq!(slots["v"]["13"], "Precision Land");
        assert_eq!(
            bat["3"], "Return at critical level, land at emergency level",
            "{bat}"
        );
    }
    // Asked again: the same file, from the cache.
    let again = gcs.vehicle_param_meta().unwrap();
    assert_eq!(again.crc, meta.crc);
    assert_eq!(again.params, meta.params);
}
