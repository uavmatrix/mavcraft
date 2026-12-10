//! The battery panel against real ArduCopter SITL with two batteries: the
//! first is SITL's simulated SMBus smart battery (BATT_MONITOR 7 on I2C bus
//! 3), which reports its cells one by one and its temperature; the second is
//! the usual analog voltage and current monitor, which knows the pack voltage
//! only. Checks that both show on the panel with the right shape (cells,
//! spread, temperature, no cells for the analog one), that the first
//! battery's cells reach the telemetry for gadgets and warnings, and that once
//! the copter flies and draws current every battery has a time left.
//!
//! ArduPilot 4.6 sends neither BATTERY_INFO nor SMART_BATTERY_INFO, so cycles
//! and serial numbers are covered by the unit tests in `battery.rs`.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::battery::BatteriesView;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 44 (TCP 6200): its own port, clear of the other SITL tests.
const INSTANCE: u16 = 44;

const EXTRA_PARAMS: &str = "\
BATT_MONITOR 7
BATT_I2C_BUS 3
BATT_I2C_ADDR 11
BATT2_MONITOR 4
BATT2_VOLT_PIN 13
BATT2_CURR_PIN 12
BATT2_CAPACITY 3300
";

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
            std::env::temp_dir().join(format!("mavcraft-sitl-battery-{}", std::process::id()));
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
            .args(["--home", "-35.363261,149.165230,584,0"])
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

fn two_batteries(v: &BatteriesView) -> bool {
    let has = |id: u8| v.batteries.iter().any(|b| b.id == id);
    has(0) && has(1)
}

#[test]
fn ardupilot_battery_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    let gcs = connect();

    // Both batteries on the panel, the smart one with its cells.
    let mut v = gcs.batteries();
    wait_until("two batteries with cells", Duration::from_secs(30), || {
        v = gcs.batteries();
        two_batteries(&v)
            && v.batteries.iter().any(|b| b.cells.len() >= 3)
            && v.batteries
                .iter()
                .all(|b| b.voltage.is_some_and(|v| v > 10.0))
    });
    println!("{v:#?}");
    let smart = v.batteries.iter().find(|b| b.id == 0).unwrap();
    let analog = v.batteries.iter().find(|b| b.id == 1).unwrap();

    // SITL's SMBus battery: cells 100 mV above and below the mean in turn.
    assert!(smart.cells.len() >= 3, "{smart:?}");
    let sum: f32 = smart.cells.iter().sum();
    let pack = smart.voltage.expect("pack voltage");
    assert!((sum - pack).abs() < 0.05, "cells {sum} vs pack {pack}");
    let spread = smart.cell_spread.expect("spread");
    assert!((0.15..=0.25).contains(&spread), "spread {spread}");
    assert_eq!(smart.cell_min, smart.cells.iter().copied().reduce(f32::min));
    // 15 °C, as SITL sets it.
    let temp = smart.temperature.expect("temperature");
    assert!((temp - 15.0).abs() < 1.0, "temperature {temp}");

    // The analog monitor: a pack voltage, no cells.
    assert!(analog.cells.is_empty(), "{analog:?}");
    assert!(analog.voltage.is_some_and(|v| v > 10.0), "{analog:?}");
    assert_eq!(analog.cell_spread, None);
    // Its capacity comes from BATT2_CAPACITY for the estimate.
    assert_eq!(analog.capacity_mah, Some(3300.0));

    // The first battery's cells and temperature reach the telemetry, where
    // gadgets, warning rules and the spread alert read them.
    let t = gcs.telemetry();
    assert!(t.has_cells && t.has_battery_temp, "{t:?}");
    assert!((t.battery_cell_spread - spread).abs() < 0.05);
    assert!((t.battery_temp - temp).abs() < 1.0);

    // Fly: the motors draw current, and every battery gets a time left
    // (the vehicle's own, or worked out from the charge left).
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    gcs.set_mode("GUIDED").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "never armed: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
    gcs.takeoff(10.0).unwrap();
    wait_until("climb to 8 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 8.0
    });
    wait_until(
        "time left on every battery",
        Duration::from_secs(30),
        || {
            v = gcs.batteries();
            two_batteries(&v)
                && v.batteries.iter().all(|b| {
                    b.current.is_some_and(|a| a > 0.5) && b.time_left.is_some_and(|s| s > 0.0)
                })
        },
    );
    println!("{v:#?}");
    let analog = v.batteries.iter().find(|b| b.id == 1).unwrap();
    // The estimate matches the charge left at this draw.
    if analog.time_left_source == Some("estimate") {
        let left = 3300.0 - analog.used_mah.unwrap_or(0.0);
        let want = left / (analog.current.unwrap() * 1000.0) * 3600.0;
        assert!((analog.time_left.unwrap() - want).abs() < 1.0, "{analog:?}");
    }

    gcs.land().unwrap();
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });
    gcs.disconnect();
}
