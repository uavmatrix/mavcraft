//! The battery panel against real ArduCopter SITL with three batteries: the
//! first is SITL's simulated SMBus smart battery (BATT_MONITOR 7 on I2C bus
//! 3), which reports its cells one by one and its temperature; the second is
//! the usual analog voltage and current monitor, which knows the pack voltage
//! only. Checks that both show on the panel with the right shape (cells,
//! spread, temperature, no cells for the analog one), that the first
//! battery's cells reach the telemetry for gadgets and warnings, and that once
//! the copter flies and draws current every battery has a time left.
//!
//! Then the battery monitor Setup page's maths against the real firmware: a
//! third analog monitor (BATT3, the page's "Add monitor") on the same pins as
//! BATT2 must read what BATT2 reads, and its calibration must move it the way
//! the page works it out: VOLT_MULT × k scales the voltage by k, AMP_PERVLT ×
//! k the current, and AMP_OFFSET + x lowers the current by x × AMP_PERVLT
//! (the "zero current offset" button). All 16 monitors' parameters exist
//! under the page's names (BATT … BATT9, and BATTA … BATTG from 4.7).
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
BATT3_MONITOR 4
BATT3_VOLT_PIN 13
BATT3_CURR_PIN 12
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
    has(0) && has(1) && has(2)
}

/// BATT3 / BATT2 for a reading (both on the same pins): sums over a few
/// seconds of statuses, so a changing load and the two monitors' statuses
/// arriving at different moments even out.
fn ratio(gcs: &Gcs, what: impl Fn(&mavcraft_core::battery::BatteryView) -> Option<f32>) -> f32 {
    let (mut a, mut b) = (0.0, 0.0);
    for _ in 0..15 {
        let v = gcs.batteries();
        let get = |id: u8| v.batteries.iter().find(|x| x.id == id).and_then(&what);
        if let (Some(x), Some(y)) = (get(2), get(1)) {
            a += x;
            b += y;
        }
        sleep(Duration::from_millis(500));
    }
    assert!(b.abs() > 0.1, "no readings");
    println!("BATT3/BATT2 = {}", a / b);
    a / b
}

/// BATT3/BATT2 current over the next two seconds.
fn ratio_now(gcs: &Gcs) -> f32 {
    let (mut a, mut b) = (0.0, 0.0);
    for _ in 0..4 {
        let v = gcs.batteries();
        let get = |id: u8| {
            v.batteries
                .iter()
                .find(|x| x.id == id)
                .and_then(|x| x.current)
        };
        if let (Some(x), Some(y)) = (get(2), get(1)) {
            a += x;
            b += y;
        }
        sleep(Duration::from_millis(500));
    }
    if b.abs() > 0.1 {
        a / b
    } else {
        f32::NAN
    }
}

/// Mean BATT2 − BATT3 current, A.
fn current_gap(gcs: &Gcs) -> f32 {
    let mut sum = 0.0;
    let mut n = 0;
    for _ in 0..8 {
        let v = gcs.batteries();
        let get = |id: u8| {
            v.batteries
                .iter()
                .find(|b| b.id == id)
                .and_then(|b| b.current)
        };
        if let (Some(a), Some(b)) = (get(1), get(2)) {
            sum += a - b;
            n += 1;
        }
        sleep(Duration::from_millis(500));
    }
    assert!(n > 0, "no readings");
    println!("BATT2 - BATT3 = {} A", sum / n as f32);
    sum / n as f32
}

/// Set a parameter and wait until the vehicle has it.
fn set(gcs: &Gcs, name: &str, value: f64) {
    gcs.set_param(name, value)
        .unwrap_or_else(|e| panic!("{name}: {e:?}"));
    wait_until(name, Duration::from_secs(10), || {
        gcs.param(name)
            .is_some_and(|v| (v - value).abs() < 1e-4 * value.abs().max(1.0))
    });
    // One status at the new scale.
    sleep(Duration::from_millis(1500));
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

    // Every monitor the page offers is there, under the page's names: 9 on
    // 4.6 (AP_BATT_MONITOR_MAX_INSTANCES), BATTA … BATTG too from 4.7.
    for p in [
        "BATT_MONITOR",
        "BATT2_MONITOR",
        "BATT9_MONITOR",
        "BATT3_LOW_VOLT",
        "BATT3_FS_LOW_ACT",
        "BATT3_AMP_OFFSET",
    ] {
        assert!(gcs.param(p).is_some(), "{p} missing");
    }
    assert_eq!(
        gcs.param("BATTA_MONITOR").is_some(),
        gcs.param("BATTG_MONITOR").is_some(),
        "BATTA without BATTG or the other way round"
    );
    // Voltage calibration: BATT3 reads what BATT2 does, then × 1.05.
    let r0 = ratio(&gcs, |b| b.voltage);
    assert!((r0 - 1.0).abs() < 0.01, "BATT3/BATT2 voltage {r0}");
    let mult = gcs.param("BATT3_VOLT_MULT").expect("BATT3_VOLT_MULT");
    set(&gcs, "BATT3_VOLT_MULT", mult * 1.05);
    let r1 = ratio(&gcs, |b| b.voltage);
    assert!((r1 - 1.05).abs() < 0.01, "after × 1.05: {r1}");
    set(&gcs, "BATT3_VOLT_MULT", mult);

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

    // Current calibration while the motors draw: AMP_PERVLT × 1.2 → current × 1.2.
    // The two monitors' statuses are read a moment apart while the load
    // moves, so compare the change, not the raw ratio.
    let r0 = ratio(&gcs, |b| b.current);
    assert!((r0 - 1.0).abs() < 0.1, "BATT3/BATT2 current {r0}");
    let apv = gcs.param("BATT3_AMP_PERVLT").expect("BATT3_AMP_PERVLT");
    set(&gcs, "BATT3_AMP_PERVLT", apv * 1.2);
    let r1 = ratio(&gcs, |b| b.current);
    assert!((r1 / r0 - 1.2).abs() < 0.06, "after × 1.2: {r1} (was {r0})");
    set(&gcs, "BATT3_AMP_PERVLT", apv);
    // The vehicle has the old scale back, but BATT3's reported current takes
    // a moment to follow; measuring the gap before that reads the × 1.2 one.
    let t0 = Instant::now();
    while (ratio_now(&gcs) / r0 - 1.0).abs() > 0.05 {
        assert!(
            t0.elapsed() < Duration::from_secs(20),
            "BATT3 current never went back to its old scale"
        );
        sleep(Duration::from_millis(500));
    }
    // Offset: current = (pin V − offset) × A/V, so +0.02 V reads 0.02 × A/V less.
    let off = gcs.param("BATT3_AMP_OFFSET").expect("BATT3_AMP_OFFSET");
    let g0 = current_gap(&gcs);
    set(&gcs, "BATT3_AMP_OFFSET", off + 0.02);
    let want = 0.02 * apv as f32;
    // BATT3's current follows a moment later here too, so measure again until
    // no reading from before the change is left in the mean.
    let t0 = Instant::now();
    loop {
        let g1 = current_gap(&gcs) - g0;
        if (g1 - want).abs() < want * 0.15 + 0.1 {
            break;
        }
        assert!(
            t0.elapsed() < Duration::from_secs(20),
            "offset +0.02 V: {g1} A less, want {want}"
        );
    }
    set(&gcs, "BATT3_AMP_OFFSET", off);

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

    // A 16 cell pack: over what SYS_STATUS and BATTERY2 can count to (65.5 V),
    // where their voltage starts again from 0.
    set(&gcs, "SIM_BATT_VOLTAGE", 67.2);
    wait_until("67.2 V", Duration::from_secs(15), || {
        let t = gcs.telemetry();
        (t.battery_voltage - 67.2).abs() < 1.0 && (t.battery2_voltage - 67.2).abs() < 1.0
    });
    for _ in 0..30 {
        let t = gcs.telemetry();
        assert!(
            t.battery_voltage > 60.0 && t.battery2_voltage > 60.0,
            "{t:?}"
        );
        sleep(Duration::from_millis(100));
    }

    // Told to report heights above the ground in VFR_HUD (DEV_OPTIONS bit 1),
    // the copter's height above sea level is still the home field's 584 m.
    set(&gcs, "DEV_OPTIONS", 2.0);
    let t = gcs.telemetry();
    assert!((t.alt_msl - 584.0).abs() < 5.0, "{} m", t.alt_msl);
    gcs.disconnect();
}
