//! The ADS-B transponder controls against real ArduCopter SITL with its
//! simulated Sagetech MX transponder on SERIAL5 (ADSB_TYPE 4): the Setup
//! page's parameters, the callsign, and the top bar's squawk, mode and IDENT.
//! Checked on what the vehicle reports back: the MX driver keeps the
//! operating squawk and ADSB_SQUAWK in step, and says which callsign it uses.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::transponder::{Control, Emergency, Kind, Mode};
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};

// Instance 7 (TCP 5830): its own port, next to the other SITL tests.
const INSTANCE: u16 = 7;

const EXTRA_PARAMS: &str = "\
SERIAL5_PROTOCOL 35
ADSB_TYPE 4
SIM_ADSB_TYPES 8
SIM_ADSB_COUNT 3
";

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
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-transponder-{}", std::process::id()));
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
            .arg("--serial5=sim:sagetech_mxs")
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

fn said(gcs: &Gcs, text: &str) -> bool {
    gcs.status_messages().iter().any(|m| m.text.contains(text))
}

#[test]
fn ardupilot_transponder_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    let gcs = connect();

    let v = gcs.transponder();
    assert_eq!(v.kind, Kind::SagetechMxs);
    assert!(v.controllable);

    // Setup page: a fixed ICAO address and the emitter type, read back.
    let icao = 0xA1B2C3_u32;
    assert_eq!(
        gcs.set_param("ADSB_ICAO_ID", icao as f64).unwrap(),
        icao as f64
    );
    assert_eq!(gcs.set_param("ADSB_EMIT_TYPE", 14.0).unwrap(), 14.0);

    // The callsign goes out with the setup; the autopilot says what it uses.
    assert_eq!(gcs.transponder_callsign("oxt 1").unwrap(), "OXT 1");
    wait_until("callsign in use", Duration::from_secs(10), || {
        said(
            &gcs,
            &format!("ADSB: Using ICAO_id {icao} and Callsign OXT 1"),
        )
    });

    // The MX driver needs to finish talking to the transponder first.
    sleep(Duration::from_secs(3));

    // Squawk and mode from the top bar: the driver moves the operating
    // squawk into ADSB_SQUAWK, which the vehicle reports back.
    gcs.transponder_control(Control {
        squawk: 4521,
        mode: Mode::Alt,
        emergency: Emergency::None,
        ident: false,
    })
    .unwrap();
    wait_until("ADSB_SQUAWK 4521", Duration::from_secs(10), || {
        gcs.param("ADSB_SQUAWK") == Some(4521.0)
    });

    // IDENT keeps the squawk and mode.
    gcs.transponder_control(Control {
        squawk: 4521,
        mode: Mode::Alt,
        emergency: Emergency::None,
        ident: true,
    })
    .unwrap();
    assert!(gcs.transponder().ident_active);
    sleep(Duration::from_secs(2));
    assert_eq!(gcs.param("ADSB_SQUAWK"), Some(4521.0));

    // Back to a VFR code in standby.
    gcs.transponder_control(Control {
        squawk: 7000,
        mode: Mode::Standby,
        emergency: Emergency::None,
        ident: false,
    })
    .unwrap();
    wait_until("ADSB_SQUAWK 7000", Duration::from_secs(10), || {
        gcs.param("ADSB_SQUAWK") == Some(7000.0)
    });

    // The status the driver reports reaches the ground station.
    wait_until("transponder status", Duration::from_secs(15), || {
        gcs.transponder().status.is_some()
    });

    // Never sent: a code with an 8 in it.
    assert!(matches!(
        gcs.transponder_control(Control {
            squawk: 1280,
            mode: Mode::Alt,
            emergency: Emergency::None,
            ident: false,
        }),
        Err(Error::Rejected(_))
    ));
}
