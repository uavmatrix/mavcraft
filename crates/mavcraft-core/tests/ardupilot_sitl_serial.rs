//! Setup > Serial ports against real ArduCopter SITL. SITL's SERIAL0, SERIAL1
//! and SERIAL2 are MAVLink on TCP 5760, 5762 and 5763 (+10 per instance):
//!
//! - connected to SERIAL0, then to SERIAL1, MavCraft must name that very port as
//!   the one carrying its link (an earlier connection on another port must
//!   not confuse it), and leave the probe stream's rate as it was;
//! - the page's writes (protocol, baud, options) must stick, and after a
//!   reboot the vehicle must use them: SERIAL2 set to None stops talking
//!   MAVLink on its TCP port, and the MAVLink channels move up.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::serial_ports::Found;
use mavcraft_core::{Gcs, LinkConfig};

// Instance 4 (TCP 5800 and up): apart from the other SITL tests.
const INSTANCE: u16 = 4;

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
        // On a failure, show what SITL said: why it did not come back.
        if std::thread::panicking() {
            let log = std::fs::read_to_string(self.dir.join("sitl.log")).unwrap_or_default();
            let lines: Vec<&str> = log.lines().collect();
            eprintln!("--- SITL output (last 80 lines) ---");
            for l in &lines[lines.len().saturating_sub(80)..] {
                eprintln!("{l}");
            }
            eprintln!("--- end of SITL output ---");
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// TCP port of SITL's SERIALn (SERIAL0 5760, SERIAL1 5762, SERIAL2 5763).
fn tcp(serial: u16) -> LinkConfig {
    let off = match serial {
        0 => 0,
        1 => 2,
        2 => 3,
        _ => unreachable!(),
    };
    LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE + off,
    }
}

/// Connect to SITL's SERIALn and load the parameters.
fn connect(serial: u16) -> Gcs {
    // Around a reboot a TCP connect can reach the old process just before it
    // goes: start over when no vehicle shows up.
    let mut tries = 0;
    let gcs = loop {
        tries += 1;
        let gcs = Gcs::new(Arc::new(|_| {}));
        wait_until("TCP connect", Duration::from_secs(60), || {
            gcs.connect(&tcp(serial)).is_ok()
        });
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(15) && gcs.target().0 != 1 {
            sleep(Duration::from_millis(100));
        }
        if gcs.target().0 == 1 {
            break gcs;
        }
        assert!(tries < 4, "no vehicle on SERIAL{serial}");
        eprintln!("no vehicle on SERIAL{serial} yet, connecting again");
        gcs.disconnect();
    };
    // A download may already be running (started on connect); ask again
    // now and then in case one stalled.
    let mut asked: Option<Instant> = None;
    wait_until("parameters", Duration::from_secs(120), || {
        if asked.is_none_or(|t| t.elapsed() > Duration::from_secs(15)) {
            asked = Some(Instant::now());
            let g = gcs.clone();
            std::thread::spawn(move || {
                let _ = g.fetch_params();
            });
        }
        // 4.7 has stream rate parameters only for the channels in use.
        gcs.params().len() > 1000
            && ["SERIAL0_PROTOCOL", "SERIAL4_BAUD", "SR0_RAW_CTRL"]
                .iter()
                .all(|n| gcs.param(n).is_some())
    });
    eprintln!("{} parameters", gcs.params().len());
    gcs
}

#[test]
fn ardupilot_serial_ports_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-serial-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut cmd = Command::new(&bin);
    cmd.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,353"]);
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        cmd.args(["--defaults", &p]);
    }
    let log = std::fs::File::create(dir.join("sitl.log")).unwrap();
    let child = cmd
        .stdout(Stdio::from(log.try_clone().unwrap()))
        .stderr(Stdio::from(log))
        .spawn()
        .expect("start arducopter SITL");
    let _sitl = Sitl { child, dir };

    // Over SERIAL0: the probe finds SERIAL0.
    let gcs = connect(0);
    let before = gcs.param("SR0_RAW_CTRL");
    let found = gcs.gcs_serial_ports().unwrap();
    eprintln!("on SERIAL0: {found:?}");
    assert_eq!(found.found, Found::Probe);
    assert_eq!(found.ports, vec![0]);
    assert_eq!(&found.channels[..3], &[0, 1, 2]);
    // The probe stream's rate is back where it was.
    let mut back = None;
    wait_until("probe rate restored", Duration::from_secs(5), || {
        back = gcs
            .read_params_now(&["SR0_RAW_CTRL".to_string()])
            .get("SR0_RAW_CTRL")
            .copied();
        back == before
    });
    gcs.disconnect();
    drop(gcs);

    // Over SERIAL1 now: SERIAL1, though SERIAL0 had a connection before.
    let gcs = connect(1);
    let found = gcs.gcs_serial_ports().unwrap();
    eprintln!("on SERIAL1: {found:?}");
    assert_eq!(found.found, Found::Probe);
    assert_eq!(found.ports, vec![1]);

    // What the page writes: protocol, baud (ArduPilot's short code), options.
    assert_eq!(gcs.set_param("SERIAL2_PROTOCOL", 0.0).unwrap(), 0.0);
    assert_eq!(gcs.set_param("SERIAL4_BAUD", 230.0).unwrap(), 230.0);
    assert_eq!(gcs.set_param("SERIAL4_OPTIONS", 1.0).unwrap(), 1.0);

    // Reboot: SERIAL2 stops speaking MAVLink, the channels follow, and the
    // link over SERIAL1 comes back as SERIAL1.
    //
    // SERIAL0 needs a client while SITL reboots, as it always has under
    // Mission Planner or sim_vehicle.py. On reboot SITL flushes SERIAL0, and
    // with nobody connected there that flush can hang on SERIAL0's write lock
    // for good (seen about 1 run in 10 under load, gdb: AP_Vehicle::reboot ->
    // UARTDriver::_flush -> handle_writing_from_writebuffer_to_device). The
    // vehicle then never ACKs and never restarts. A real flight controller
    // has no such path; it is a SITL-only hang.
    let usb = connect(0);
    // The ACK can be lost as SITL restarts; the checks below show it did.
    match gcs.reboot() {
        Ok(()) => eprintln!("reboot accepted"),
        Err(mavcraft_core::Error::Timeout(_)) => eprintln!("reboot: no ACK"),
        Err(e) => panic!("reboot: {e}"),
    }
    gcs.disconnect();
    drop(gcs);
    usb.disconnect();
    drop(usb);
    sleep(Duration::from_secs(3));
    // SITL waits for a connection on SERIAL0 before it starts.
    let usb = connect(0);
    let gcs = connect(1);
    assert_eq!(gcs.param("SERIAL2_PROTOCOL"), Some(0.0));
    assert_eq!(gcs.param("SERIAL4_BAUD"), Some(230.0));
    assert_eq!(gcs.param("SERIAL4_OPTIONS"), Some(1.0));
    let found = gcs.gcs_serial_ports().unwrap();
    eprintln!("after reboot: {found:?}");
    assert_eq!(found.ports, vec![1]);
    assert!(!found.channels.contains(&2));

    let probe = Gcs::new(Arc::new(|_| {}));
    let start = Instant::now();
    let mut heard = false;
    while start.elapsed() < Duration::from_secs(10) {
        if probe.connect(&tcp(2)).is_ok() {
            sleep(Duration::from_secs(5));
            heard = probe.target().0 != 0;
            break;
        }
        sleep(Duration::from_millis(500));
    }
    assert!(!heard, "SERIAL2 still speaks MAVLink after set to None");
    drop(usb);
}
