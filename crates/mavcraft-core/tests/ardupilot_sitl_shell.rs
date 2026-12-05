//! Tools > Shell against real ArduCopter SITL: ArduPilot has no shell over
//! MAVLink, so the page passes bytes through to a serial port. GPS1 is the
//! simulated u-blox, so opening it must bring u-blox frames (0xB5 0x62) to the
//! ground station, closing it must give the port back to the GPS driver (the
//! fix returns), and the passthrough is refused while armed. Ports that carry
//! MAVLink (SERIAL0, the link this test runs over) are refused outright.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::shell::{Device, ShellEvent, ShellSink, ShellSlot};
use mavcraft_core::{Error, Gcs, LinkConfig};

// Instance 7 (TCP 5830): apart from the other SITL tests.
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

type Seen = Arc<Mutex<(Vec<u8>, Vec<&'static str>)>>;

fn sink() -> (ShellSink, Seen) {
    let seen: Seen = Default::default();
    let s = seen.clone();
    let sink: ShellSink = Arc::new(move |_, e| {
        let mut s = s.lock().unwrap();
        match e {
            ShellEvent::Data { data } => s.0.extend(data),
            ShellEvent::Closed { reason } => s.1.push(reason),
        }
    });
    (sink, seen)
}

fn has_ubx(b: &[u8]) -> bool {
    b.windows(2).any(|w| w == [0xB5, 0x62])
}

#[test]
fn ardupilot_serial_passthrough_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-shell-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cmd = Command::new(&bin);
    cmd.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,353"]);
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        cmd.args(["--defaults", &p]);
    }
    let child = cmd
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
    wait_until("GPS fix", Duration::from_secs(90), || {
        gcs.telemetry().gps_fix >= 3
    });

    // The devices ArduPilot offers: ports, no shell.
    let devices = mavcraft_core::shell::devices(gcs.firmware());
    assert!(devices.contains(&Device::Gps1));
    assert!(!devices.contains(&Device::Shell));

    // Open GPS1: the simulated u-blox's frames come through.
    let slot = ShellSlot::default();
    let (s, seen) = sink();
    slot.open(&gcs, Device::Gps1, 0, s).unwrap();
    wait_until("u-blox bytes from GPS1", Duration::from_secs(15), || {
        has_ubx(&seen.lock().unwrap().0)
    });
    eprintln!(
        "passthrough: {} bytes from GPS1",
        seen.lock().unwrap().0.len()
    );

    // Close: the GPS driver gets the port back and keeps a fix.
    slot.close();
    assert_eq!(seen.lock().unwrap().1, vec!["closed"]);
    let n = seen.lock().unwrap().0.len();
    sleep(Duration::from_secs(2));
    assert_eq!(seen.lock().unwrap().0.len(), n, "no data after close");
    wait_until("GPS fix after release", Duration::from_secs(30), || {
        gcs.telemetry().gps_fix >= 3
    });

    // Armed: refused, and an open passthrough closes itself.
    let (s, seen) = sink();
    slot.open(&gcs, Device::Gps1, 0, s).unwrap();
    wait_until("GPS1 again", Duration::from_secs(15), || {
        has_ubx(&seen.lock().unwrap().0)
    });
    let t0 = Instant::now();
    // Pre-arm checks need the GPS, which the passthrough holds: force-arm.
    while gcs.arm(true, true).is_err() {
        assert!(t0.elapsed() < Duration::from_secs(60), "never armed");
        sleep(Duration::from_secs(1));
    }
    wait_until("passthrough closed on arm", Duration::from_secs(5), || {
        seen.lock().unwrap().1.contains(&"armed")
    });
    let (s, _) = sink();
    assert!(matches!(
        slot.open(&gcs, Device::Gps1, 0, s),
        Err(Error::Armed)
    ));
    gcs.arm(false, true).unwrap();
}
