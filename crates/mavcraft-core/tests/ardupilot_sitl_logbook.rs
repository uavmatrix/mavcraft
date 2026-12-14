//! The flight logbook against real ArduCopter SITL: the vehicle answers the
//! logbook's AUTOPILOT_VERSION request the way ArduPilot fills it (`uid` 0,
//! the board's unique id in `uid2`), so its flights go on an aircraft keyed
//! by that serial; a GUIDED take-off to 10 m, a short hover and a LAND that
//! ends in ArduPilot's own disarm are logged as one flight with its times,
//! height and the telemetry log that holds it.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::logbook::Op;
use mavcraft_core::logging::LogOptions;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 45 (TCP 6210): its own port, clear of the other SITL tests.
const INSTANCE: u16 = 45;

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

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &str) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-logbook-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cmd = Command::new(bin);
        cmd.current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,0"]);
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            cmd.args(["--defaults", &p]);
        }
        let child = cmd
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

#[test]
fn a_real_copter_flight_is_logged() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set; skipping");
        return;
    };
    let sitl = Sitl::start(&bin);
    let book = sitl.dir.join("book").join("logbook.json");
    let tlogs = sitl.dir.join("tlogs");

    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::ParamsLoaded { .. } = e {
            *l.lock().unwrap() = true;
        }
    }));
    gcs.configure_logging(true, Some(tlogs.clone()), LogOptions::default());
    gcs.open_logbook(book.clone());
    gcs.logbook_apply(Op::SetPilot {
        name: "SITL Pilot".into(),
    })
    .unwrap();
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

    // The logbook asked for AUTOPILOT_VERSION and keys the aircraft by its
    // serial. ArduPilot leaves uid 0, so a "fc:" key means uid2 carried it.
    wait_until("aircraft key", Duration::from_secs(20), || {
        gcs.logbook()
            .fleet
            .get(&1)
            .is_some_and(|k| k.starts_with("fc:"))
    });
    let want = gcs.logbook().fleet[&1].clone();
    let board = gcs.board_info().expect("AUTOPILOT_VERSION");
    assert_eq!(board.uid, 0, "ArduPilot leaves uid 0");
    println!("aircraft {want}");

    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    gcs.set_mode("GUIDED").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed");
        sleep(Duration::from_secs(2));
    }
    let armed_at = Instant::now();
    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 9 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 9.0
    });
    sleep(Duration::from_secs(5));
    gcs.land().unwrap();
    // ArduCopter disarms by itself after touching down in LAND.
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });
    let armed_for = armed_at.elapsed().as_secs_f64();
    wait_until("the flight logged", Duration::from_secs(5), || {
        gcs.logbook().data.flights.len() == 1
    });

    let view = gcs.logbook();
    let f = &view.data.flights[0];
    println!("{f:#?}");
    assert_eq!(f.aircraft, want);
    assert_eq!(f.pilot, "SITL Pilot");
    assert!(
        !f.simulated,
        "a plain TCP link is not marked as a simulator"
    );
    assert!(
        f.air_s > 10.0 && f.air_s < armed_for + 1.0,
        "{f:?} armed {armed_for}"
    );
    assert!(f.max_alt_m > 9.0 && f.max_alt_m < 12.0, "{f:?}");
    assert!(f.takeoff_ms >= f.arm_ms && f.landing_ms <= f.disarm_ms);
    let p = f.takeoff.unwrap();
    assert!((p.lat + 35.363261).abs() < 1e-3 && (p.lon - 149.165230).abs() < 1e-3);
    let tlog = f.tlog.as_deref().expect("the telemetry log");
    assert!(tlog.starts_with(&tlogs.display().to_string()), "{tlog}");
    assert!(book.exists());
    gcs.disconnect();
}
