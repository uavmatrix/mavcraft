//! DroneCAN through the autopilot against real ArduPilot SITL and a SITL
//! AP_Periph GPS node on the same (multicast UDP) CAN bus:
//!   - CAN forwarding starts, and both the autopilot's own node and the
//!     peripheral show up with their node info.
//!   - The peripheral's parameters are read by index, one is written by name
//!     and read back, saved to its flash, and survives a node restart.
//!   - Stopping leaves no forwarding behind.
//!
//! Needs `ARDUPILOT_SITL` (+ `ARDUPILOT_PARAMS`) and `ARDUPILOT_PERIPH`, the
//! `sitl_periph_gps` AP_Periph binary. Without them, it skips. Firmware
//! updates need a bootloader, which SITL lacks; `dronecan::tests` covers them
//! against a simulated node.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::dronecan::codec::Value;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 7 (TCP 5830): clear of the other SITL tests.
const INSTANCE: u16 = 7;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Proc {
    child: Child,
    dir: PathBuf,
}

impl Proc {
    fn start(name: &str, mut cmd: Command) -> Proc {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-can-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        cmd.current_dir(&dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Proc {
            child: cmd.spawn().unwrap_or_else(|e| panic!("start {name}: {e}")),
            dir,
        }
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn dronecan_nodes_and_parameters() {
    let (Ok(copter), Ok(periph)) = (
        std::env::var("ARDUPILOT_SITL"),
        std::env::var("ARDUPILOT_PERIPH"),
    ) else {
        eprintln!("ARDUPILOT_SITL or ARDUPILOT_PERIPH not set: skipping");
        return;
    };
    let can_parm = std::env::temp_dir().join(format!("mavcraft-can-{}.parm", std::process::id()));
    std::fs::write(&can_parm, "CAN_P1_DRIVER 1\nCAN_D1_PROTOCOL 1\n").unwrap();
    let mut defaults: Vec<String> = std::env::var("ARDUPILOT_PARAMS")
        .ok()
        .into_iter()
        .filter(|p| Path::new(p).exists())
        .collect();
    defaults.push(can_parm.display().to_string());

    let _periph = Proc::start("periph", Command::new(&periph));
    let mut c = Command::new(&copter);
    c.args(["--model", "quad", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,353"])
        .args(["--defaults", &defaults.join(",")]);
    let _copter = Proc::start("copter", c);

    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
            *l.lock().unwrap() = true;
        }
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    assert_eq!(gcs.param("CAN_P1_DRIVER"), Some(1.0));

    gcs.can_open(vec![0]).unwrap();
    // The autopilot's own node (CAN_D1_UC_NODE, 10) and the GPS, which
    // gets its id from the autopilot's allocation server.
    let mut gps = 0;
    wait_until(
        "both nodes with their info",
        Duration::from_secs(60),
        || {
            let s = gcs.can_state(0);
            assert_eq!(s.error, None, "forwarding refused");
            let named = |pre: &str| {
                s.nodes
                    .iter()
                    .find(|n| n.online && n.info.as_ref().is_some_and(|i| i.name.starts_with(pre)))
                    .map(|n| n.id)
            };
            if let (Some(ap), Some(g)) = (named("org.ardupilot:"), named("org.ardupilot.ap_periph"))
            {
                let _ = ap;
                gps = g;
                true
            } else {
                false
            }
        },
    );
    let ap = gcs.can_state(0).nodes.iter().find(|n| n.id == 10).cloned();
    assert!(
        ap.is_some(),
        "autopilot node 10: {:?}",
        gcs.can_state(0).nodes
    );
    eprintln!("GPS node {gps}");

    // Parameters by index.
    let params = gcs.can_params(0, gps).unwrap();
    eprintln!("{} parameters", params.len());
    assert!(params.len() > 5);
    let p = params
        .iter()
        .find(|p| {
            p.name == "GPS_SAVE_CFG" || p.name == "GPS_NAVFILTER" || p.name == "GPS_GNSS_MODE"
        })
        .or_else(|| {
            params.iter().find(|p| {
                matches!(p.value, Value::Int(_)) && p.name != "CAN_NODE" && p.name != "CAN_BAUDRATE"
            })
        })
        .expect("an integer parameter")
        .clone();
    let Value::Int(old) = p.value else {
        unreachable!()
    };
    let new = if old == 0 { 1 } else { 0 };
    let back = gcs.can_set_param(0, gps, &p.name, Value::Int(new)).unwrap();
    assert_eq!(back.value, Value::Int(new), "{} after write", p.name);
    gcs.can_save_params(0, gps, false).unwrap();

    // Restart: the rebooted node asks the autopilot for its id again
    // (anonymous dynamic node id allocation, seen in the traffic view), then
    // answers with the value it saved. AP_Periph saves on every write, and
    // SITL nodes take their clock from the simulation, so neither a lost
    // change nor the uptime would show the restart.
    gcs.can_capture(true);
    wait_until("decoded traffic", Duration::from_secs(10), || {
        gcs.can_state(0)
            .traffic
            .iter()
            .any(|r| r.name == Some("uavcan.protocol.NodeStatus") && r.source == gps)
    });
    let seq = gcs.can_state(0).traffic.last().map_or(0, |r| r.seq);
    gcs.can_restart(0, gps).unwrap();
    wait_until(
        "the rebooted GPS asking for its node id",
        Duration::from_secs(30),
        || {
            gcs.can_state(seq).traffic.iter().any(|r| {
                r.source == 0 && r.name == Some("uavcan.protocol.dynamic_node_id.Allocation")
            })
        },
    );
    gcs.can_capture(false);
    wait_until(
        "GPS back with the saved value",
        Duration::from_secs(60),
        || {
            gcs.can_get_param(0, gps, &p.name)
                .is_ok_and(|q| q.value == Value::Int(new))
        },
    );
    // Put it back.
    gcs.can_set_param(0, gps, &p.name, Value::Int(old)).unwrap();
    gcs.can_save_params(0, gps, false).unwrap();

    gcs.can_close();
    assert!(!gcs.can_state(0).open);
    let _ = std::fs::remove_file(&can_parm);
}
