//! Link tools against real ArduCopter SITL, checked on what goes over the
//! wire:
//! - MAVLink inspector: the copter's messages grouped by sender with
//!   believable rates, and what MavCraft itself sends in its own group;
//! - board info (AUTOPILOT_VERSION) as the firmware page shows it;
//! - CoT to TAK: the copter sent as a Cursor-on-Target event at its position;
//! - message signing: a key installed with SETUP_SIGNING; with the same key
//!   MavCraft keeps flying the link (signed both ways), with no key it can
//!   still listen but the vehicle ignores its commands, and with a wrong key
//!   nothing is accepted. The key is removed again at the end.
//!
//! Runs only when `ARDUPILOT_SITL` points at `arducopter` (and
//! `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::net::UdpSocket;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::cot::{CotConfig, CotOut};
use mavcraft_core::inspector::Inspector;
use mavcraft_core::mavlink::dialects::ardupilotmega::{MavMessage, MavParamType, PARAM_SET_DATA};
use mavcraft_core::signing::SigningSettings;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 73 (TCP 6490): clear of the other SITL tests.
const INSTANCE: u16 = 73;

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

/// Where SITL's console output goes, shown when the copter goes quiet.
static SITL_LOG: OnceLock<PathBuf> = OnceLock::new();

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

fn tcp() -> LinkConfig {
    LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    }
}

/// SITL's SERIAL1. ArduPilot takes unsigned messages on SERIAL0 whenever
/// USB is connected (always in SITL), so signing is checked here.
fn serial1() -> LinkConfig {
    LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5762 + 10 * INSTANCE,
    }
}

/// Open the SERIAL1 link again (signing settings apply to links opened
/// after them).
fn reconnect(gcs: &Gcs) {
    gcs.disconnect();
    sleep(Duration::from_secs(1));
    wait_until("TCP", Duration::from_secs(30), || {
        gcs.connect(&serial1()).is_ok()
    });
}

/// Whether a heartbeat from the copter arrives within `secs` (the vehicle's
/// telemetry sequence moves on).
fn hears(gcs: &Gcs, secs: u64) -> bool {
    let seq = gcs.telemetry().seq;
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(secs) {
        if gcs.target().0 == 1 && gcs.telemetry().seq > seq + 5 {
            return true;
        }
        sleep(Duration::from_millis(200));
    }
    false
}

/// Fails with what the link looked like when the copter isn't heard within
/// `secs`: our side (link, target, telemetry count, recent link events) and
/// SITL's console (which ports it accepted or closed).
fn assert_hears(gcs: &Gcs, events: &Mutex<Vec<CoreEvent>>, secs: u64, what: &str) {
    if hears(gcs, secs) {
        return;
    }
    let link: Vec<String> = events
        .lock()
        .unwrap()
        .iter()
        .filter(|e| {
            matches!(
                e,
                CoreEvent::LinkOpened { .. }
                    | CoreEvent::LinkClosed { .. }
                    | CoreEvent::VehicleFound { .. }
                    | CoreEvent::VehicleLost { .. }
            )
        })
        .map(|e| format!("{e:?}"))
        .collect();
    let console = SITL_LOG
        .get()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let tail: Vec<&str> = console.lines().rev().take(40).collect();
    panic!(
        "{what}: the copter wasn't heard in {secs} s\n\
         link {:?}, connected {}, target {:?}, telemetry seq {}\n\
         last link events:\n  {}\n\
         SITL console (last lines):\n  {}",
        gcs.link_url(),
        gcs.is_connected(),
        gcs.target(),
        gcs.telemetry().seq,
        link[link.len().saturating_sub(12)..].join("\n  "),
        tail.into_iter().rev().collect::<Vec<_>>().join("\n  "),
    );
}

#[test]
fn ardupilot_link_tools_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-link-tools-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let log = dir.join("console.txt");
    let console = std::fs::File::create(&log).unwrap();
    let _ = SITL_LOG.set(log);
    let mut c = Command::new(bin);
    c.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,353"])
        .stdout(Stdio::from(console.try_clone().unwrap()))
        .stderr(Stdio::from(console));
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        c.args(["--defaults", &p]);
    }
    let _sitl = Sitl {
        child: c.spawn().expect("start SITL"),
        dir,
    };

    let events: Arc<Mutex<Vec<CoreEvent>>> = Default::default();
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    wait_until("TCP", Duration::from_secs(30), || {
        gcs.connect(&tcp()).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(60), || gcs.target().0 == 1);
    wait_until("parameters", Duration::from_secs(120), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    wait_until("position", Duration::from_secs(120), || {
        gcs.telemetry().has_position
    });

    // Inspector: the copter's own group, with its messages at believable
    // rates, and MavCraft's own heartbeat in the sent group.
    let insp = Inspector::start(&gcs);
    sleep(Duration::from_secs(6));
    let snap = insp.snapshot(&["HEARTBEAT".to_string()]);
    let copter = snap
        .groups
        .iter()
        .find(|g| !g.out && g.sysid == 1 && g.compid == 1)
        .unwrap_or_else(|| panic!("no group for the copter: {:#?}", snap.groups));
    assert_eq!(
        copter.autopilot.as_deref(),
        Some("MAV_AUTOPILOT_ARDUPILOTMEGA"),
        "{copter:?}"
    );
    assert_eq!(copter.kind, "autopilot");
    let rate = |g: &mavcraft_core::inspector::MsgGroup, name: &str| {
        g.messages
            .iter()
            .find(|m| m.name == name)
            .map(|m| (m.hz, m.count))
            .unwrap_or_else(|| panic!("{name} not listed: {:?}", g.messages))
    };
    let (hb, n) = rate(copter, "HEARTBEAT");
    assert!((0.5..=2.0).contains(&hb), "HEARTBEAT {hb} Hz");
    assert!(n >= 4, "{n} heartbeats in 6 s");
    let (att, _) = rate(copter, "ATTITUDE");
    assert!(att >= 2.0, "ATTITUDE {att} Hz");
    let ours = snap
        .groups
        .iter()
        .find(|g| g.out)
        .unwrap_or_else(|| panic!("no group for what MavCraft sends: {:#?}", snap.groups));
    rate(ours, "HEARTBEAT");
    drop(insp);

    // Board info, as the firmware page shows it.
    let b = gcs.board_info().expect("AUTOPILOT_VERSION");
    eprintln!("board info: {b:?}");
    assert!(b.version.starts_with("4."), "{}", b.version);
    assert!(!b.git.is_empty());

    // CoT: the copter as a TAK event at its position.
    let tak = UdpSocket::bind("127.0.0.1:0").unwrap();
    tak.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let cot = CotOut::start(
        gcs.clone(),
        CotConfig {
            target: tak.local_addr().unwrap().to_string(),
            callsign: "TEST".into(),
            affiliation: 'f',
        },
    )
    .expect("CoT sender");
    let mut buf = [0u8; 4096];
    let n = tak.recv(&mut buf).expect("a CoT event within 5 s");
    let xml = String::from_utf8_lossy(&buf[..n]).to_string();
    eprintln!("{xml}");
    assert!(xml.contains("<event"), "{xml}");
    assert!(xml.contains("TEST-1"), "callsign and uid: {xml}");
    assert!(xml.contains("type=\"a-f-A"), "a friendly air track: {xml}");
    let num = |attr: &str| -> f64 {
        let i = xml.find(&format!("{attr}=\"")).unwrap() + attr.len() + 2;
        xml[i..xml[i..].find('"').unwrap() + i].parse().unwrap()
    };
    let t = gcs.telemetry();
    assert!((num("lat") - t.lat).abs() < 1e-4, "lat");
    assert!((num("lon") - t.lon).abs() < 1e-4, "lon");
    assert!(cot.status().sent >= 1);
    cot.stop();

    // Signing: install a key, then sign with it.
    let key = [0x5au8; 32];
    let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
    let signed = |k: &str| SigningSettings {
        enabled: true,
        key: k.into(),
        allow_unsigned: false,
    };
    gcs.send_signing_key(Some(key)).unwrap();
    sleep(Duration::from_secs(1));
    gcs.set_signing(&signed(&hex)).unwrap();
    reconnect(&gcs);
    assert_hears(&gcs, &events, 20, "signed link");
    ensure_params(&gcs, "over the signed link");
    assert_eq!(
        gcs.set_param("RTL_ALT", 3000.0).unwrap(),
        3000.0,
        "signed link: the copter takes our writes"
    );

    // No key on our side: we still hear it, but it ignores what we send.
    gcs.set_signing(&SigningSettings::default()).unwrap();
    reconnect(&gcs);
    assert_hears(&gcs, &events, 20, "without a key");
    gcs.send(&param_set("RTL_ALT", 3500.0))
        .expect("sent unsigned");
    sleep(Duration::from_secs(2));

    // A wrong key: nothing the copter sends (signed with its key) is
    // accepted, and what is sent with the wrong key is ignored.
    let wrong = [0xa5u8; 32];
    let whex: String = wrong.iter().map(|b| format!("{b:02x}")).collect();
    gcs.set_signing(&signed(&whex)).unwrap();
    reconnect(&gcs);
    assert!(
        !hears(&gcs, 8),
        "telemetry signed with another key is dropped"
    );
    {
        use mavcraft_core::mavlink::{self, MavConnection};
        let mut raw =
            mavlink::connect::<MavMessage>(&format!("tcpout:127.0.0.1:{}", 5762 + 10 * INSTANCE))
                .expect("raw link");
        raw.setup_signing(Some(mavlink::SigningConfig::new(wrong, 0, true, false)));
        for _ in 0..3 {
            raw.send(
                &mavlink::MavHeader {
                    system_id: 255,
                    component_id: 190,
                    sequence: 0,
                },
                &param_set("RTL_ALT", 3500.0),
            )
            .expect("sent with the wrong key");
            sleep(Duration::from_millis(300));
        }
    }

    // Back to the right key: neither write got through.
    gcs.set_signing(&signed(&hex)).unwrap();
    reconnect(&gcs);
    assert_hears(&gcs, &events, 20, "back to the right key");
    assert_eq!(
        gcs.fetch_params().map(|_| gcs.param("RTL_ALT")).unwrap(),
        Some(3000.0),
        "unsigned and wrong-key writes were ignored"
    );

    // Remove the key from the vehicle and sign nothing. ArduPilot only
    // takes SETUP_SIGNING on its USB port (SERIAL0 in SITL), as when the
    // key was installed.
    gcs.disconnect();
    sleep(Duration::from_secs(1));
    wait_until("TCP", Duration::from_secs(30), || {
        gcs.connect(&tcp()).is_ok()
    });
    assert_hears(&gcs, &events, 20, "SERIAL0, to remove the key");
    gcs.send_signing_key(None).unwrap();
    sleep(Duration::from_secs(1));
    gcs.set_signing(&SigningSettings::default()).unwrap();
    reconnect(&gcs);
    assert_hears(&gcs, &events, 20, "key removed, unsigned");
    ensure_params(&gcs, "over the unsigned link");
    assert_eq!(
        gcs.set_param("RTL_ALT", 1500.0).unwrap(),
        1500.0,
        "key removed: unsigned writes work again"
    );
    gcs.disconnect();
}

/// The parameters, downloaded again if the reconnect dropped them.
fn ensure_params(gcs: &Gcs, how: &str) {
    if gcs.param("RTL_ALT").is_none() {
        let n = gcs
            .fetch_params()
            .unwrap_or_else(|e| panic!("parameters {how}: {e}"));
        assert!(n > 800, "{n} parameters");
    }
}

/// A PARAM_SET for the copter (system 1, autopilot).
fn param_set(name: &str, value: f32) -> MavMessage {
    let mut id = [0u8; 16];
    id[..name.len()].copy_from_slice(name.as_bytes());
    MavMessage::PARAM_SET(PARAM_SET_DATA {
        param_value: value,
        target_system: 1,
        target_component: 1,
        param_id: id.into(),
        param_type: MavParamType::MAV_PARAM_TYPE_REAL32,
    })
}
