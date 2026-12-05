//! MAVLink shell (PX4) and serial passthrough (ArduPilot) against the simulator.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use oxide_core::shell::{Device, ShellEvent, ShellSink, ShellSlot};
use oxide_core::{Gcs, LinkConfig};
use oxide_sim::Sim;

fn setup(port: u16, px4: bool) -> (Sim, Gcs) {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let addr = format!("udpout:127.0.0.1:{port}");
    let sim = if px4 {
        Sim::start_px4(&addr)
    } else {
        Sim::start(&addr)
    }
    .unwrap();
    let t = Instant::now();
    while gcs.target().0 != 1 || gcs.firmware() == oxide_core::autopilot::Firmware::Generic {
        assert!(t.elapsed() < Duration::from_secs(5), "vehicle");
        sleep(Duration::from_millis(20));
    }
    (sim, gcs)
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

fn wait_for(seen: &Seen, what: &str) {
    let t = Instant::now();
    loop {
        let text = String::from_utf8_lossy(&seen.lock().unwrap().0).to_string();
        if text.contains(what) {
            return;
        }
        assert!(
            t.elapsed() < Duration::from_secs(5),
            "waiting for {what:?}, got {text:?}"
        );
        sleep(Duration::from_millis(20));
    }
}

#[test]
fn px4_nsh_runs_commands_and_closes() {
    let (sim, gcs) = setup(14691, true);
    let (sink, seen) = sink();
    let slot = ShellSlot::default();
    slot.open(&gcs, Device::Shell, 0, sink).unwrap();
    wait_for(&seen, "nsh> ");
    slot.write(b"echo hello from oxide\n").unwrap();
    wait_for(&seen, "hello from oxide\r\nnsh> ");
    // A line longer than one packet arrives whole.
    let long = format!("echo {}\n", "x".repeat(150));
    slot.write(long.as_bytes()).unwrap();
    wait_for(&seen, &"x".repeat(150));
    assert_eq!(sim.shell.lock().unwrap().commands.len(), 2);

    slot.close();
    assert_eq!(seen.lock().unwrap().1, vec!["closed"]);
    let t = Instant::now();
    while sim.shell.lock().unwrap().open.is_some() {
        assert!(t.elapsed() < Duration::from_secs(3), "shell released");
        sleep(Duration::from_millis(20));
    }
    assert!(slot.write(b"x").is_err());
}

#[test]
fn ardupilot_gps_passthrough_streams_and_refuses_while_armed() {
    let (sim, gcs) = setup(14692, false);
    let (s, seen) = sink();
    let slot = ShellSlot::default();
    slot.open(&gcs, Device::Gps1, 0, s).unwrap();
    wait_for(&seen, "$GPGGA");
    assert!(sim.shell.lock().unwrap().open.is_some());

    // Arming closes the passthrough and gives the port back to the GPS driver.
    gcs.arm(true, true).unwrap();
    let t = Instant::now();
    while !seen.lock().unwrap().1.contains(&"armed") {
        assert!(t.elapsed() < Duration::from_secs(5), "closed on arm");
        sleep(Duration::from_millis(20));
    }
    let t = Instant::now();
    while sim.shell.lock().unwrap().open.is_some() {
        assert!(t.elapsed() < Duration::from_secs(3), "port released");
        sleep(Duration::from_millis(20));
    }
    // And a new one is refused while armed.
    let (s, _) = sink();
    assert!(matches!(
        slot.open(&gcs, Device::Gps1, 0, s),
        Err(oxide_core::Error::Armed)
    ));
}
