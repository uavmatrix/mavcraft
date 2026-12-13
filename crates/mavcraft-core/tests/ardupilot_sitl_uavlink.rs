//! Flying real ArduCopter SITL over the UAVcast direct link: SITL's SERIAL0
//! goes to a stand-in for the UAVcast drone service, which carries it to
//! MavCraft by Connect ID over iroh on this machine (no relay). Once the
//! owner approves, the full parameter download, a mission round trip,
//! arming, Takeoff and Return all go through the tunnel.
//!
//! Runs only when `ARDUPILOT_SITL` points at `arducopter` (and
//! `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

#![cfg(feature = "uavmatrix")]

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL, FRAME_MISSION};
use mavcraft_core::{geo, uavlink, CoreEvent, Gcs, LinkConfig};

#[path = "support/uavlink_drone.rs"]
mod drone;
use drone::{start_drone, wait_until as wait};

#[path = "support/sane.rs"]
mod sane;

// Instance 75: clear of the other SITL tests (its SERIAL0 is UDP here).
const INSTANCE: u16 = 75;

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
fn copter_flies_over_the_direct_link() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    std::env::set_var("UAVCAST_LINK_RELAY", "off");
    let rt = tokio::runtime::Runtime::new().unwrap();
    let hello = Arc::new(Mutex::new(None));
    let (drone_id, drone_addr, fc_port) = start_drone(&rt, Duration::from_secs(2), hello);

    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-uavlink-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(bin);
    c.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,353"])
        .args(["--serial0", &format!("udpclient:127.0.0.1:{fc_port}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        c.args(["--defaults", &p]);
    }
    let _sitl = Sitl {
        child: c.spawn().expect("start SITL"),
        dir,
    };

    uavlink::add_address_hint(&drone_id, vec![drone_addr]);
    let events: Arc<Mutex<Vec<CoreEvent>>> = Default::default();
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.connect(&LinkConfig::parse(&format!("uavlink:{drone_id}")).unwrap())
        .unwrap();

    // Approved after 2 s: the copter, then all its parameters, through the tunnel.
    wait("vehicle", Duration::from_secs(60), || gcs.target().0 == 1);
    wait("parameters", Duration::from_secs(180), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    let n = gcs.params().len();
    assert!(n > 800, "only {n} parameters over the direct link");
    let link = uavlink::links()
        .into_iter()
        .find(|l| l.id == drone_id)
        .unwrap();
    assert_eq!(link.access, "granted");
    assert_eq!(link.path, Some("direct"));
    assert_eq!(gcs.set_param("RTL_ALT", 2000.0).unwrap(), 2000.0);

    wait("position and home", Duration::from_secs(120), || {
        let t = gcs.telemetry();
        t.has_position && t.has_home
    });

    // Mission round trip over the link.
    let t = gcs.telemetry();
    let (n_lat, n_lon) = geo::offset(t.home_lat, t.home_lon, 0.0, 40.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, t.home_lat, t.home_lon, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, 0.0, 0.0, 10.0)
        },
        MissionItem::waypoint(2, n_lat, n_lon, 10.0),
        MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            frame: FRAME_MISSION,
            param4: 0.0,
            ..MissionItem::waypoint(3, 0.0, 0.0, 0.0)
        },
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    let back = gcs.mission_download().unwrap();
    assert_eq!(back.len(), items.len());
    assert!((back[2].x - n_lat).abs() < 1e-6);

    // Arm, take off, fly the mission, come home.
    gcs.set_mode("GUIDED").unwrap();
    let t0 = Instant::now();
    while let Err(e) = gcs.arm(true, false) {
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed: {e}");
        sleep(Duration::from_secs(2));
    }
    gcs.takeoff(10.0).unwrap();
    wait("climb to 8 m", Duration::from_secs(60), || {
        let t = gcs.telemetry();
        sane::check(&t);
        t.alt_rel > 8.0
    });
    gcs.start_mission().unwrap();
    wait("waypoint 2 reached", Duration::from_secs(90), || {
        gcs.telemetry().wp_current >= 3
    });
    wait(
        "landed and disarmed after RTL",
        Duration::from_secs(150),
        || !gcs.telemetry().armed,
    );
    let t = gcs.telemetry();
    let d = geo::distance(t.lat, t.lon, t.home_lat, t.home_lon);
    assert!(d < 5.0, "landed {d:.1} m from home");

    gcs.disconnect();
    wait("link closed", Duration::from_secs(5), || {
        uavlink::links().is_empty()
    });
}
