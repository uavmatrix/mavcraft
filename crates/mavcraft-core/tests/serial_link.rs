//! Serial links over a pseudo terminal: a cable that is pulled out and put
//! back, and closing a link whose reader never gets a message.
#![cfg(target_os = "linux")]

use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{sleep, spawn, JoinHandle};
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega as apm;
use mavlink::{MAVLinkV2MessageRaw, MavHeader};
use serialport::{SerialPort, TTYPort};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(20));
    }
    panic!("timed out waiting for {what}");
}

fn heartbeat() -> Vec<u8> {
    let mut raw = MAVLinkV2MessageRaw::new();
    raw.serialize_message(
        MavHeader {
            system_id: 1,
            component_id: 1,
            sequence: 0,
        },
        &apm::MavMessage::HEARTBEAT(apm::HEARTBEAT_DATA {
            custom_mode: 0,
            mavtype: apm::MavType::MAV_TYPE_QUADROTOR,
            autopilot: apm::MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            base_mode: apm::MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
            system_status: apm::MavState::MAV_STATE_STANDBY,
            mavlink_version: 3,
        }),
    );
    raw.raw_bytes().to_vec()
}

/// A plugged-in serial device that sends `bytes` every 50 ms, at a path that
/// stays the same when it is plugged in again. Dropping it pulls the cable.
struct Device {
    path: PathBuf,
    unplug: Arc<AtomicBool>,
    /// Somebody has the port open.
    held: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Device {
    fn plug_in(name: &str, bytes: Vec<u8>) -> Self {
        let (mut master, slave) = TTYPort::pair().unwrap();
        let path = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        std::os::unix::fs::symlink(slave.name().unwrap(), &path).unwrap();
        drop(slave);
        let unplug = Arc::new(AtomicBool::new(false));
        let held = Arc::new(AtomicBool::new(false));
        let (gone, open) = (unplug.clone(), held.clone());
        let thread = spawn(move || {
            let _ = master.set_timeout(Duration::from_millis(50));
            let mut buf = [0u8; 4096];
            while !gone.load(Ordering::SeqCst) {
                // Fails while nobody has the other end open.
                let closed = matches!(master.read(&mut buf),
                    Err(e) if e.kind() != std::io::ErrorKind::TimedOut);
                open.store(!closed, Ordering::SeqCst);
                if closed {
                    sleep(Duration::from_millis(10));
                } else if !bytes.is_empty() {
                    let _ = master.write(&bytes);
                }
            }
        });
        Self {
            path,
            unplug,
            held,
            thread: Some(thread),
        }
    }

    fn link(&self) -> LinkConfig {
        LinkConfig::Serial {
            port: self.path.to_str().unwrap().into(),
            baud: 57600,
        }
    }

    fn held(&self) -> bool {
        self.held.load(Ordering::SeqCst)
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        self.unplug.store(true, Ordering::SeqCst);
        let _ = self.thread.take().unwrap().join();
    }
}

#[test]
fn a_cable_put_back_brings_the_vehicle_back() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    let saw = |f: fn(&CoreEvent) -> bool| events.lock().unwrap().iter().any(f);

    let device = Device::plug_in("mavcraft-cable", heartbeat());
    gcs.connect(&device.link()).unwrap();
    wait_until("the vehicle", Duration::from_secs(5), || {
        gcs.fleet().iter().any(|v| v.sysid == 1)
    });

    drop(device);
    wait_until("the lost port", Duration::from_secs(5), || {
        saw(|e| matches!(e, CoreEvent::LinkReconnecting { .. }))
    });
    sleep(Duration::from_secs(3));

    let _device = Device::plug_in("mavcraft-cable", heartbeat());
    wait_until("the port again", Duration::from_secs(5), || {
        saw(|e| matches!(e, CoreEvent::LinkRestored { .. }))
    });
    wait_until("the vehicle again", Duration::from_secs(3), || {
        gcs.fleet().iter().any(|v| v.sysid == 1 && v.age_ms < 1000)
    });
    gcs.disconnect();
}

/// The firmware page looks for the bootloader of a board that is plugged in
/// again: a link that waits for its cable must leave it the port meanwhile,
/// also when it is not the only link, and come back afterwards.
#[test]
fn a_waiting_link_leaves_the_port_to_the_bootloader() {
    for second in [false, true] {
        let (lost, back) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let (l, b) = (lost.clone(), back.clone());
        let gcs = Gcs::new(Arc::new(move |e| match e {
            CoreEvent::LinkReconnecting { .. } => l.store(true, Ordering::SeqCst),
            CoreEvent::LinkRestored { .. } => b.store(true, Ordering::SeqCst),
            _ => {}
        }));
        let device = Device::plug_in("mavcraft-boot", heartbeat());
        if second {
            let other = LinkConfig::Udp {
                bind: "127.0.0.1".into(),
                port: 0,
            };
            gcs.connect(&other).unwrap();
        }
        gcs.add_link(&device.link()).unwrap();
        wait_until("the vehicle", Duration::from_secs(5), || {
            !gcs.fleet().is_empty()
        });
        drop(device);
        wait_until("the lost port", Duration::from_secs(5), || {
            lost.load(Ordering::SeqCst)
        });

        let pause = gcs.pause_serial_reopening();
        let device = Device::plug_in("mavcraft-boot", heartbeat());
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(4) {
            assert!(!device.held(), "the link took the port");
            sleep(Duration::from_millis(20));
        }
        drop(pause);
        wait_until("the port again", Duration::from_secs(5), || {
            device.held() && back.load(Ordering::SeqCst)
        });
        gcs.disconnect();
    }
}

/// Closing the link gives the port back when no message ever came: the device
/// is silent, or its baud rate is another one and only garbage arrives.
#[test]
fn closing_gives_the_port_back() {
    for (name, bytes) in [
        ("mavcraft-silent", vec![]),
        ("mavcraft-garbage", vec![0x5A; 40]),
    ] {
        let device = Device::plug_in(name, bytes);
        let gcs = Gcs::new(Arc::new(|_| {}));
        gcs.connect(&device.link()).unwrap();
        wait_until("the open port", Duration::from_secs(2), || device.held());
        sleep(Duration::from_millis(500));
        let t = Instant::now();
        gcs.disconnect();
        assert!(t.elapsed() < Duration::from_secs(1), "{name}: slow");
        wait_until("the closed port", Duration::from_secs(1), || !device.held());
    }
}
