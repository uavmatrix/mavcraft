//! MAVLink shell (PX4) and serial passthrough (ArduPilot) against the simulator.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::shell::{Device, ShellEvent, ShellSink, ShellSlot};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::Sim;

/// Set once the parameter download that starts on connect has finished.
type Loaded = Arc<AtomicBool>;

fn setup(port: u16, px4: bool) -> (Sim, Gcs, Loaded) {
    let loaded = Loaded::default();
    let done = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
            done.store(true, Ordering::SeqCst);
        }
    }));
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
    while gcs.target().0 != 1 || gcs.firmware() == mavcraft_core::autopilot::Firmware::Generic {
        assert!(t.elapsed() < Duration::from_secs(5), "vehicle");
        sleep(Duration::from_millis(20));
    }
    (sim, gcs, loaded)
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

/// Wait until the parameters (and with them the serial port protocols) are in.
/// A download asked for here could finish before the one from connecting
/// starts, which then empties the list again: so wait for that one instead.
fn wait_params(loaded: &Loaded) {
    let t = Instant::now();
    while !loaded.load(Ordering::SeqCst) {
        assert!(t.elapsed() < Duration::from_secs(30), "parameters");
        sleep(Duration::from_millis(50));
    }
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
    let (sim, gcs, loaded) = setup(14961, true);
    // The simulator answers one message at a time: let the parameter
    // download that starts on connect finish first.
    wait_params(&loaded);
    let (sink, seen) = sink();
    let slot = ShellSlot::default();
    slot.open(&gcs, Device::Shell, 0, sink).unwrap();
    wait_for(&seen, "nsh> ");
    slot.write(b"echo hello from mavcraft\n").unwrap();
    wait_for(&seen, "hello from mavcraft\r\nnsh> ");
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
    let (sim, gcs, loaded) = setup(14962, false);
    // Before the parameters arrive no port's protocol is known: all refused.
    let (s, _) = sink();
    assert!(ShellSlot::default().open(&gcs, Device::Gps1, 0, s).is_err());
    wait_params(&loaded);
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
        Err(mavcraft_core::Error::Armed)
    ));
}

#[test]
fn ardupilot_ports_carrying_mavlink_are_refused() {
    let (_sim, gcs, loaded) = setup(14963, false);
    // A port whose protocol isn't in yet is "params", not "mavlink".
    wait_params(&loaded);
    let info = gcs.shell_devices();
    let blocked = |d: Device| info.iter().find(|i| i.device == d).unwrap().blocked;
    // The simulator sets SERIAL0..2 to MAVLink2 and SERIAL3 to GPS.
    for d in [
        Device::Serial(0),
        Device::Serial(1),
        Device::Serial(2),
        Device::Telem1,
        Device::Telem2,
    ] {
        assert_eq!(blocked(d), Some("mavlink"), "{d:?}");
        let (s, seen) = sink();
        assert!(matches!(
            ShellSlot::default().open(&gcs, d, 0, s),
            Err(mavcraft_core::Error::MavlinkPort)
        ));
        assert!(seen.lock().unwrap().1.is_empty());
    }
    assert_eq!(blocked(Device::Gps1), None);
    assert_eq!(blocked(Device::Serial(3)), None);
    assert_eq!(
        info.iter()
            .find(|i| i.device == Device::Serial(3))
            .unwrap()
            .protocol,
        Some(5)
    );
    // Nothing reached the vehicle.
    assert_eq!(_sim.shell.lock().unwrap().requests, 0);
}

#[test]
fn ardupilot_gps_passthrough_over_tcp() {
    use mavcraft_core::shell_tcp::TcpBridge;
    use std::io::{Read, Write};
    use std::net::TcpStream;
    let (sim, gcs, loaded) = setup(14964, false);
    wait_params(&loaded);
    let bridge = TcpBridge::start(gcs.clone(), Device::Gps1, 0, 0).unwrap();
    let addr = bridge.addr().unwrap();
    assert!(addr.ip().is_loopback());
    // Nothing is held until a client connects.
    sleep(Duration::from_millis(200));
    assert!(sim.shell.lock().unwrap().open.is_none());

    let mut c = TcpStream::connect(addr).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    c.write_all(b"$PUBX,00*33\r\n").unwrap();
    // The simulated GPS's NMEA comes back over TCP.
    let mut got = Vec::new();
    let mut buf = [0u8; 512];
    let t = Instant::now();
    while !String::from_utf8_lossy(&got).contains("$GPGGA") {
        assert!(t.elapsed() < Duration::from_secs(5), "nmea over tcp");
        if let Ok(n) = c.read(&mut buf) {
            got.extend_from_slice(&buf[..n]);
        }
    }
    let t = Instant::now();
    while !String::from_utf8_lossy(&sim.shell.lock().unwrap().received).contains("$PUBX") {
        assert!(t.elapsed() < Duration::from_secs(3), "bytes to the gps");
        sleep(Duration::from_millis(20));
    }
    let st = bridge.status();
    assert!(st.client.is_some() && st.to_device >= 13 && st.from_device > 0);

    // The client leaving releases the port.
    drop(c);
    let t = Instant::now();
    while sim.shell.lock().unwrap().open.is_some() {
        assert!(t.elapsed() < Duration::from_secs(3), "port released");
        sleep(Duration::from_millis(20));
    }
    let t = Instant::now();
    while bridge.status().client.is_some() {
        assert!(t.elapsed() < Duration::from_secs(3), "client gone");
        sleep(Duration::from_millis(20));
    }
    assert_eq!(bridge.status().last_end.as_deref(), Some("client"));
}
