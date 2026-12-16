//! Remote ID against real ArduCopter SITL, with this test playing the
//! Remote ID transmitter on SERIAL1 (DID_MAVPORT 1) and Remote ID enforced
//! at arming (DID_OPTIONS 1):
//! * without the ground station's ids and operator location the vehicle
//!   refuses to arm, and says why;
//! * once MavCraft sends them, the autopilot passes them on to the
//!   transmitter (checked on what arrives on SERIAL1), and it arms;
//! * a transmitter that reports a fault blocks arming, and MavCraft shows its
//!   reason;
//! * when MavCraft stops sending the operator location, arming is refused again.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::ground::{DevicePosition, Source};
use mavcraft_core::mavlink::dialects::ardupilotmega::*;
use mavcraft_core::mavlink::{self, MavConnection};
use mavcraft_core::remote_id::{BasicId, Level, LocationSource, Region, Settings};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 12 (TCP 5880, SERIAL1 on 5882): its own ports.
const INSTANCE: u16 = 12;

const EXTRA_PARAMS: &str = "\
SERIAL1_PROTOCOL 2
DID_ENABLE 1
DID_MAVPORT 1
DID_OPTIONS 1
";

// Where the operator stands: 200 m south of the SITL home.
const OP_LAT: f64 = -35.365061;
const OP_LON: f64 = 149.165230;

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

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &str) -> Sitl {
        let dir = std::env::temp_dir().join(format!("mavcraft-sitl-rid-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let extra = dir.join("extra.parm");
        std::fs::write(&extra, EXTRA_PARAMS).unwrap();
        let mut defaults = vec![extra.display().to_string()];
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            defaults.insert(0, p);
        }
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &defaults.join(",")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start arducopter SITL");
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

fn connect() -> Gcs {
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::ParamsLoaded { .. } = e {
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
    gcs
}

/// What the transmitter received from the autopilot.
#[derive(Default)]
struct Received {
    basic_id: Option<OPEN_DRONE_ID_BASIC_ID_DATA>,
    operator_id: Option<String>,
    self_id: Option<String>,
    system: Option<OPEN_DRONE_ID_SYSTEM_DATA>,
}

/// A Remote ID transmitter on the autopilot's SERIAL1: reports its arm
/// status twice a second and records what the autopilot sends it.
struct Transmitter {
    /// `None`: good to arm; `Some(reason)`: not.
    fault: Arc<Mutex<Option<String>>>,
    got: Arc<Mutex<Received>>,
    stop: Arc<AtomicBool>,
}

impl Transmitter {
    fn start() -> Transmitter {
        let addr = format!("tcpout:127.0.0.1:{}", 5762 + 10 * INSTANCE);
        let t0 = Instant::now();
        let conn = loop {
            match mavlink::connect::<MavMessage>(&addr) {
                Ok(mut c) => {
                    c.set_protocol_version(mavlink::MavlinkVersion::V2);
                    break Arc::new(c);
                }
                Err(e) if t0.elapsed() > Duration::from_secs(30) => {
                    panic!("transmitter connect: {e}")
                }
                Err(_) => sleep(Duration::from_millis(300)),
            }
        };
        let tx = Transmitter {
            fault: Arc::new(Mutex::new(None)),
            got: Arc::new(Mutex::new(Received::default())),
            stop: Arc::new(AtomicBool::new(false)),
        };
        // The transmitter shares the vehicle's system id.
        let hdr = mavlink::MavHeader {
            system_id: 1,
            component_id: 236, // MAV_COMP_ID_ODID_TXRX_1
            sequence: 0,
        };
        {
            let (conn, fault, stop) = (conn.clone(), tx.fault.clone(), tx.stop.clone());
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let _ = conn.send(
                        &hdr,
                        &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                            custom_mode: 0,
                            mavtype: MavType::MAV_TYPE_ODID,
                            autopilot: MavAutopilot::MAV_AUTOPILOT_INVALID,
                            base_mode: MavModeFlag::empty(),
                            system_status: MavState::MAV_STATE_ACTIVE,
                            mavlink_version: 3,
                        }),
                    );
                    let f = fault.lock().unwrap().clone();
                    let mut error = [0u8; 50];
                    for (d, b) in error.iter_mut().zip(f.as_deref().unwrap_or("").bytes()) {
                        *d = b;
                    }
                    let _ = conn.send(
                        &hdr,
                        &MavMessage::OPEN_DRONE_ID_ARM_STATUS(OPEN_DRONE_ID_ARM_STATUS_DATA {
                            status: if f.is_some() {
                                MavOdidArmStatus::MAV_ODID_ARM_STATUS_PRE_ARM_FAIL_GENERIC
                            } else {
                                MavOdidArmStatus::MAV_ODID_ARM_STATUS_GOOD_TO_ARM
                            },
                            error: error.into(),
                        }),
                    );
                    sleep(Duration::from_millis(500));
                }
            });
        }
        {
            let (got, stop) = (tx.got.clone(), tx.stop.clone());
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let Ok((_, msg)) = conn.recv() else {
                        sleep(Duration::from_millis(10));
                        continue;
                    };
                    let mut g = got.lock().unwrap();
                    match msg {
                        MavMessage::OPEN_DRONE_ID_BASIC_ID(b) => g.basic_id = Some(b),
                        MavMessage::OPEN_DRONE_ID_OPERATOR_ID(o) => {
                            g.operator_id = Some(o.operator_id.to_str().unwrap_or("").to_string())
                        }
                        MavMessage::OPEN_DRONE_ID_SELF_ID(s) => {
                            g.self_id = Some(s.description.to_str().unwrap_or("").to_string())
                        }
                        MavMessage::OPEN_DRONE_ID_SYSTEM(s) => g.system = Some(s),
                        _ => {}
                    }
                }
            });
        }
        tx
    }
}

impl Drop for Transmitter {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

fn said_since(gcs: &Gcs, from: usize, text: &str) -> bool {
    gcs.status_messages()
        .iter()
        .skip(from)
        .any(|m| m.text.contains(text))
}

/// Try to arm until it works or `timeout` passes. Gives whether it armed.
fn try_arm(gcs: &Gcs, timeout: Duration) -> bool {
    let t0 = Instant::now();
    while t0.elapsed() < timeout {
        if gcs.arm(true, false).is_ok() {
            wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
            return true;
        }
        sleep(Duration::from_secs(2));
    }
    false
}

/// Arming is refused, with a Remote ID reason containing `why`.
fn refused_for(gcs: &Gcs, why: &str) {
    let t0 = Instant::now();
    loop {
        let from = gcs.status_messages().len();
        assert!(
            gcs.arm(true, false).is_err(),
            "armed, but Remote ID should block it ({why})"
        );
        sleep(Duration::from_millis(500));
        if said_since(gcs, from, &format!("OpenDroneID: {why}")) {
            return;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "never refused for {why:?}: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(8)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
}

#[test]
fn ardupilot_remote_id_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    // SITL opens SERIAL1 once the ground station is on SERIAL0.
    let gcs = connect();
    let tx = Transmitter::start();

    // The vehicle has Remote ID, and its transmitter is heard through it.
    wait_until("transmitter arm status", Duration::from_secs(10), || {
        gcs.remote_id()
            .arm_status
            .is_some_and(|a| a.good && !a.stale)
    });
    let v = gcs.remote_id();
    assert!(v.fitted);
    let p = v.params.expect("DID_ parameters");
    assert_eq!(
        (p.enable, p.mav_port, p.enforce),
        (Some(1.0), Some(1.0), true)
    );
    assert_eq!(v.suggested_ua_type, 2);
    // Nothing sent yet: red, and the autopilot won't arm.
    assert_eq!(v.level, Level::Error);
    refused_for(&gcs, "UA_TYPE required in BasicID");

    // The operator's setup, with the live position of the ground station.
    gcs.ground_source(Some(Source::Device));
    let pushing = Arc::new(AtomicBool::new(true));
    {
        let (gcs, pushing) = (gcs.clone(), pushing.clone());
        thread::spawn(move || {
            while pushing.load(Ordering::SeqCst) {
                gcs.ground_push(DevicePosition {
                    lat: OP_LAT,
                    lon: OP_LON,
                    alt_msl: Some(590.0),
                    accuracy: Some(3.0),
                    speed: None,
                    course: None,
                });
                sleep(Duration::from_millis(500));
            }
        });
    }
    let settings = Settings {
        enabled: true,
        region: Region::Eu,
        location: LocationSource::Live,
        operator_id: "FIN87astrdge12k8-xyz".into(),
        self_id: "SITL Remote ID test".into(),
        eu_category: 1,
        eu_class: 3,
        basic_ids: vec![BasicId {
            sysid: 1,
            id_type: 1,
            ua_type: 2,
            uas_id: "1596F3A9B2K7XYZ12345".into(),
        }],
        ..Default::default()
    };
    gcs.remote_id_configure(settings.clone());

    // The autopilot passes everything on to its transmitter.
    wait_until(
        "ids and location at the transmitter",
        Duration::from_secs(15),
        || {
            let g = tx.got.lock().unwrap();
            g.basic_id
                .as_ref()
                .is_some_and(|b| &b.uas_id == b"1596F3A9B2K7XYZ12345")
                && g.operator_id.as_deref() == Some("FIN87astrdge12k8")
                && g.self_id.as_deref() == Some("SITL Remote ID test")
                && g.system
                    .as_ref()
                    .is_some_and(|s| (s.operator_latitude - (OP_LAT * 1e7) as i32).abs() < 2)
        },
    );
    {
        let g = tx.got.lock().unwrap();
        let b = g.basic_id.as_ref().unwrap();
        assert_eq!(b.id_type, MavOdidIdType::MAV_ODID_ID_TYPE_SERIAL_NUMBER);
        assert_eq!(
            b.ua_type,
            MavOdidUaType::MAV_ODID_UA_TYPE_HELICOPTER_OR_MULTIROTOR
        );
        let s = g.system.as_ref().unwrap();
        assert!((s.operator_longitude - (OP_LON * 1e7) as i32).abs() < 2);
        assert_eq!(
            s.operator_location_type,
            MavOdidOperatorLocationType::MAV_ODID_OPERATOR_LOCATION_TYPE_LIVE_GNSS
        );
        assert_eq!(s.category_eu, MavOdidCategoryEu::MAV_ODID_CATEGORY_EU_OPEN);
        assert_eq!(s.class_eu, MavOdidClassEu::MAV_ODID_CLASS_EU_CLASS_2);
    }
    wait_until("green", Duration::from_secs(10), || {
        gcs.remote_id().level == Level::Ok
    });

    // Now it arms (once the EKF and GPS are ready).
    assert!(
        try_arm(&gcs, Duration::from_secs(120)),
        "never armed with Remote ID ready: {:?}",
        gcs.status_messages()
            .iter()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
    );
    gcs.arm(false, false).unwrap();
    wait_until("disarmed", Duration::from_secs(5), || {
        !gcs.telemetry().armed
    });

    // The transmitter reports a fault: shown, and arming is blocked for it.
    *tx.fault.lock().unwrap() = Some("TX self-test failed".into());
    wait_until("fault shown", Duration::from_secs(5), || {
        let v = gcs.remote_id();
        v.level == Level::Error
            && v.arm_status
                .is_some_and(|a| !a.good && a.error == "TX self-test failed")
    });
    refused_for(&gcs, "TX self-test failed");
    *tx.fault.lock().unwrap() = None;

    // The operator location stops (the ground GPS is lost): red, and the
    // autopilot refuses once its copy is 3 s old.
    pushing.store(false, Ordering::SeqCst);
    wait_until("location stale", Duration::from_secs(10), || {
        gcs.remote_id()
            .location
            .is_some_and(|l| l.problem.is_some())
    });
    assert_eq!(gcs.remote_id().level, Level::Error);
    // The autopilot's copy is good for 3 s after the last one MavCraft sent.
    sleep(Duration::from_secs(4));
    refused_for(&gcs, "SYSTEM not available");

    // A fixed operator location (allowed outside the US) brings it back.
    gcs.remote_id_configure(Settings {
        location: LocationSource::Fixed,
        fixed: Some(mavcraft_core::remote_id::FixedPoint {
            lat: OP_LAT,
            lon: OP_LON,
            alt: None,
        }),
        ..settings
    });
    assert!(
        try_arm(&gcs, Duration::from_secs(30)),
        "never armed with a fixed operator location: {:?}",
        gcs.status_messages()
            .iter()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
    );
    gcs.arm(false, false).unwrap();
}
