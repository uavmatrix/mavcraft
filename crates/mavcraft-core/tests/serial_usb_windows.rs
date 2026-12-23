//! Serial links on Windows over an emulated USB flight controller
//! (scripts/win-usb-check). Temporary: run by win-usb-check.yml only.
#![cfg(windows)]

use std::io::Read;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread::{sleep, spawn};
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

const USBIP: &str = r"C:\Program Files\USBip\usbip.exe";

fn usbip(args: &[&str]) {
    let o = Command::new(USBIP).args(args).output().unwrap();
    println!(
        "usbip {args:?}: {}",
        String::from_utf8_lossy(&o.stdout).trim()
    );
}
fn plug() {
    usbip(&["attach", "-r", "127.0.0.1", "-b", "1-1"]);
}
fn unplug() {
    usbip(&["detach", "-a"]);
}
fn port() -> Option<String> {
    serialport::available_ports()
        .unwrap()
        .into_iter()
        .find(|p| matches!(&p.port_type, serialport::SerialPortType::UsbPort(u) if u.vid == 0x1209))
        .map(|p| p.port_name)
}
fn wait(what: &str, s: u64, mut f: impl FnMut() -> bool) -> Duration {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(s) {
        if f() {
            println!("{what}: after {:?}", t.elapsed());
            return t.elapsed();
        }
        sleep(Duration::from_millis(20));
    }
    panic!("timed out waiting for {what}");
}
fn open(p: &str) -> serialport::Result<Box<dyn serialport::SerialPort>> {
    serialport::new(p, 57600)
        .timeout(Duration::from_millis(200))
        .open()
}
fn silent(on: bool) {
    let p = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../scripts/win-usb-check/silent"
    );
    if on {
        std::fs::write(p, "").unwrap();
    } else {
        let _ = std::fs::remove_file(p);
    }
}

#[test]
fn all() {
    silent(false);
    let root = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");
    let mut server = Command::new("python")
        .args(["-u", "scripts/win-usb-check/fakeacm.py"])
        .current_dir(root)
        .spawn()
        .unwrap();
    sleep(Duration::from_secs(2));
    plug();
    let t = Instant::now();
    while port().is_none() && t.elapsed() < Duration::from_secs(20) {
        sleep(Duration::from_millis(100));
    }
    println!("found: {:?}", serialport::available_ports());
    println!(
        "as the app lists them: {:?}",
        mavcraft_core::link::list_serial_ports().len()
    );
    let name = port().unwrap_or("COM3".into());
    println!("port {name}");

    // 1. What a read answers when the device goes away.
    for quiet in [false, true] {
        silent(quiet);
        let mut p = open(&name).unwrap();
        println!("second open: {:?}", open(&name).err());
        let h = spawn(move || {
            let (t, mut last, mut n) = (Instant::now(), String::new(), 0);
            let mut buf = [0u8; 512];
            while t.elapsed() < Duration::from_secs(5) {
                let s = Instant::now();
                let r = p.read(&mut buf);
                let took = s.elapsed().as_millis();
                let r = match r {
                    Ok(_) => "bytes".to_string(),
                    Err(e) => format!(
                        "{:?} os {:?} fast={}",
                        e.kind(),
                        e.raw_os_error(),
                        took < 50
                    ),
                };
                if r != last {
                    println!("  {:>5} ms: {last} x{n} -> {r}", t.elapsed().as_millis());
                    (last, n) = (r, 0);
                }
                n += 1;
            }
            println!("  end: {last} x{n}");
        });
        sleep(Duration::from_secs(2));
        println!("unplug, quiet={quiet}");
        unplug();
        h.join().unwrap();
        println!("open while gone: {:?}", open(&name).err());
        plug();
        wait("the port again", 30, || open(&name).is_ok());
    }

    // 2. The app's link.
    silent(false);
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(
            e,
            CoreEvent::LinkReconnecting { .. }
                | CoreEvent::LinkRestored { .. }
                | CoreEvent::LinkClosed { .. }
        ) {
            println!("  event {e:?}");
            ev.lock().unwrap().push(e)
        }
    }));
    let cfg = LinkConfig::Serial {
        port: name.clone(),
        baud: 57600,
    };
    let fresh = |g: &Gcs| g.fleet().iter().any(|v| v.sysid == 1 && v.age_ms < 1000);
    let count = |f: fn(&CoreEvent) -> bool| events.lock().unwrap().iter().filter(|e| f(e)).count();
    let lost = |e: &CoreEvent| matches!(e, CoreEvent::LinkReconnecting { attempt: 1, .. });
    let back = |e: &CoreEvent| matches!(e, CoreEvent::LinkRestored { .. });
    gcs.connect(&cfg).unwrap();
    wait("the vehicle", 5, || fresh(&gcs));
    println!(
        "busy port: {:?}",
        Gcs::new(Arc::new(|_| {})).connect(&cfg).err()
    );
    for (i, gone) in [1u64, 5, 20].into_iter().enumerate() {
        unplug();
        wait("lost", 10, || count(lost) == i + 1);
        sleep(Duration::from_secs(gone));
        plug();
        wait("restored", 30, || count(back) == i + 1);
        wait("the vehicle again", 5, || fresh(&gcs));
        sleep(Duration::from_secs(1));
        assert!(fresh(&gcs));
    }
    let t = Instant::now();
    gcs.disconnect();
    println!("disconnect took {:?}", t.elapsed());
    assert!(t.elapsed() < Duration::from_secs(1));
    open(&name).unwrap();

    // 3. Silent device: closing gives the port back at once.
    silent(true);
    gcs.connect(&cfg).unwrap();
    sleep(Duration::from_secs(2));
    let t = Instant::now();
    gcs.disconnect();
    println!("disconnect, silent, took {:?}", t.elapsed());
    assert!(t.elapsed() < Duration::from_secs(1));
    open(&name).unwrap();
    silent(false);
    // 4. Disconnect while it is unplugged.
    gcs.connect(&cfg).unwrap();
    wait("the vehicle", 5, || fresh(&gcs));
    unplug();
    sleep(Duration::from_millis(300));
    let t = Instant::now();
    gcs.disconnect();
    println!("disconnect, unplugged, took {:?}", t.elapsed());
    plug();
    wait("the port again", 30, || open(&name).is_ok());
    unplug();
    let _ = server.kill();
}
