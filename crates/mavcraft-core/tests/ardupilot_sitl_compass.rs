//! Compass priority order against real ArduCopter SITL, which simulates three
//! compasses. Writes what Setup › Compass › Priority order writes and reboots
//! each time, then reads the parameters back from the vehicle:
//!
//! 1. Swap compass 1 and 2 (COMPASS_PRIO1_ID / PRIO2_ID): after the reboot
//!    slot 1 is the other compass (COMPASS_DEV_ID, which is the compass the
//!    EKF uses first) and each compass took its calibration with it.
//! 2. Put a compass that isn't there in slot 3: it shows as not found
//!    (COMPASS_DEV_ID3 0) and the real third compass is left over, unused.
//! 3. Remove the missing one, which moves the left-over compass back up:
//!    slot 3 is the real compass again, with its calibration.
//!
//! When `MAVCRAFT_COMPASS_DUMP` names a folder, the parameters at each stage
//! are written there (`before.json`, `pending.json` for the swap written but
//! not yet rebooted, `swapped.json`, `missing.json`, `removed.json`); `app/src/lib/compassPriority.sitl.test.ts` then checks
//! the page's list and writes on exactly what SITL reported.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};

// Instance 43 (TCP 6190): no other SITL test uses it.
const INSTANCE: u16 = 43;

/// An RM3100 on I2C bus 0 at 0x20: no such compass in SITL.
const ABSENT: f64 = (1 | (0x20 << 8) | (0x11 << 16)) as f64;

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
            std::env::temp_dir().join(format!("mavcraft-sitl-compass-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = std::fs::File::create(dir.join("sitl.log")).unwrap();
        let mut cmd = Command::new(bin);
        cmd.current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"]);
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            cmd.args(["--defaults", &p]);
        }
        let child = cmd
            .stdout(Stdio::from(log.try_clone().unwrap()))
            .stderr(Stdio::from(log))
            .spawn()
            .expect("start arducopter SITL");
        Sitl { child, dir }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if std::thread::panicking() {
            let log = std::fs::read_to_string(self.dir.join("sitl.log")).unwrap_or_default();
            let lines: Vec<&str> = log.lines().collect();
            eprintln!("--- SITL output (last 60 lines) ---");
            for l in &lines[lines.len().saturating_sub(60)..] {
                eprintln!("{l}");
            }
            eprintln!("--- end of SITL output ---");
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const COMPASS_PARAMS: [&str; 12] = [
    "COMPASS_PRIO1_ID",
    "COMPASS_PRIO2_ID",
    "COMPASS_PRIO3_ID",
    "COMPASS_DEV_ID",
    "COMPASS_DEV_ID2",
    "COMPASS_DEV_ID3",
    "COMPASS_USE",
    "COMPASS_USE2",
    "COMPASS_USE3",
    "COMPASS_OFS_X",
    "COMPASS_OFS2_X",
    "COMPASS_OFS3_X",
];

/// Connect to SITL's SERIAL0 and load every parameter.
fn connect() -> Gcs {
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    // Around a reboot a TCP connect can reach the old process just before it
    // goes: start over when no vehicle shows up.
    let mut tries = 0;
    let gcs = loop {
        tries += 1;
        let gcs = Gcs::new(Arc::new(|_| {}));
        wait_until("TCP connect", Duration::from_secs(60), || {
            gcs.connect(&tcp).is_ok()
        });
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(15) && gcs.target().0 != 1 {
            sleep(Duration::from_millis(100));
        }
        if gcs.target().0 == 1 {
            break gcs;
        }
        assert!(tries < 4, "no vehicle");
        eprintln!("no vehicle yet, connecting again");
        gcs.disconnect();
    };
    let mut asked: Option<Instant> = None;
    wait_until("parameters", Duration::from_secs(120), || {
        if asked.is_none_or(|t| t.elapsed() > Duration::from_secs(15)) {
            asked = Some(Instant::now());
            let g = gcs.clone();
            std::thread::spawn(move || {
                let _ = g.fetch_params();
            });
        }
        gcs.params().len() > 1000 && COMPASS_PARAMS.iter().all(|n| gcs.param(n).is_some())
    });
    gcs
}

/// Write what the page writes, reboot (as the page's Reboot button does) and
/// come back with the parameters as the vehicle has them now.
/// `pending` names a dump of the parameters between the write and the reboot.
fn write_and_reboot(gcs: Gcs, writes: &[(&str, f64)], pending: Option<&str>) -> Gcs {
    let values: Vec<(String, f64)> = writes.iter().map(|(n, v)| (n.to_string(), *v)).collect();
    gcs.set_params(&values).expect("write compass order");
    for (n, v) in writes {
        assert_eq!(gcs.param(n), Some(*v), "{n} not written");
    }
    if let Some(name) = pending {
        dump(name, &snapshot(&gcs));
    }
    // The ACK can be lost as SITL restarts; the checks after show it did.
    match gcs.reboot() {
        Ok(()) => eprintln!("reboot accepted"),
        Err(mavcraft_core::Error::Timeout(_)) => eprintln!("reboot: no ACK"),
        Err(e) => panic!("reboot: {e}"),
    }
    gcs.disconnect();
    drop(gcs);
    sleep(Duration::from_secs(3));
    connect()
}

fn snapshot(gcs: &Gcs) -> BTreeMap<String, f64> {
    gcs.params()
        .into_iter()
        .filter(|p| p.name.starts_with("COMPASS_"))
        .map(|p| (p.name, p.value))
        .collect()
}

fn dump(name: &str, p: &BTreeMap<String, f64>) {
    if let Ok(dir) = std::env::var("MAVCRAFT_COMPASS_DUMP") {
        std::fs::create_dir_all(&dir).unwrap();
        let path = PathBuf::from(dir).join(name);
        std::fs::write(&path, serde_json::to_string_pretty(p).unwrap()).unwrap();
        eprintln!("wrote {}", path.display());
    }
}

fn get(p: &BTreeMap<String, f64>, n: &str) -> f64 {
    *p.get(n).unwrap_or_else(|| panic!("{n} missing"))
}

/// Offsets of the compass in slot `k` (1..3).
fn offsets(p: &BTreeMap<String, f64>, k: usize) -> [f64; 3] {
    let s = if k == 1 { String::new() } else { k.to_string() };
    ["X", "Y", "Z"].map(|a| get(p, &format!("COMPASS_OFS{s}_{a}")))
}

fn extras(p: &BTreeMap<String, f64>) -> Vec<f64> {
    (4..=8)
        .filter_map(|k| p.get(&format!("COMPASS_DEV_ID{k}")).copied())
        .filter(|v| *v != 0.0)
        .collect()
}

#[test]
fn ardupilot_compass_priority_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
    let gcs = connect();

    // Give the compasses different offsets, so it shows which calibration
    // follows which compass.
    let marks: [(&str, f64); 3] = [
        ("COMPASS_OFS_X", 11.0),
        ("COMPASS_OFS2_X", 22.0),
        ("COMPASS_OFS3_X", 33.0),
    ];
    gcs.set_params(&marks.map(|(n, v)| (n.to_string(), v)))
        .expect("offsets");

    let before = snapshot(&gcs);
    dump("before.json", &before);
    let ids: Vec<f64> = (1..=3)
        .map(|k| get(&before, &format!("COMPASS_PRIO{k}_ID")))
        .collect();
    eprintln!("priority list {ids:?}");
    assert!(
        ids.iter().all(|v| *v > 0.0),
        "SITL should list three compasses: {ids:?}"
    );
    assert_eq!(get(&before, "COMPASS_DEV_ID"), ids[0]);
    assert_eq!(get(&before, "COMPASS_DEV_ID2"), ids[1]);
    assert_eq!(get(&before, "COMPASS_DEV_ID3"), ids[2]);
    let ofs: Vec<[f64; 3]> = (1..=3).map(|k| offsets(&before, k)).collect();

    // 1. Swap the first two.
    let gcs = write_and_reboot(
        gcs,
        &[("COMPASS_PRIO1_ID", ids[1]), ("COMPASS_PRIO2_ID", ids[0])],
        Some("pending.json"),
    );
    let swapped = snapshot(&gcs);
    dump("swapped.json", &swapped);
    assert_eq!(get(&swapped, "COMPASS_PRIO1_ID"), ids[1]);
    assert_eq!(get(&swapped, "COMPASS_PRIO2_ID"), ids[0]);
    assert_eq!(get(&swapped, "COMPASS_PRIO3_ID"), ids[2]);
    // Slot 1, the compass the EKF uses first, is the other compass now...
    assert_eq!(get(&swapped, "COMPASS_DEV_ID"), ids[1]);
    assert_eq!(get(&swapped, "COMPASS_DEV_ID2"), ids[0]);
    // ...and each compass kept its own calibration.
    assert_eq!(offsets(&swapped, 1), ofs[1]);
    assert_eq!(offsets(&swapped, 2), ofs[0]);
    assert_eq!(offsets(&swapped, 3), ofs[2]);

    // 2. A compass that isn't there in slot 3.
    let gcs = write_and_reboot(gcs, &[("COMPASS_PRIO3_ID", ABSENT)], None);
    let missing = snapshot(&gcs);
    dump("missing.json", &missing);
    assert_eq!(get(&missing, "COMPASS_PRIO3_ID"), ABSENT);
    assert_eq!(
        get(&missing, "COMPASS_DEV_ID3"),
        0.0,
        "absent compass reported as found"
    );
    assert!(
        extras(&missing).contains(&ids[2]),
        "third compass should be left over: {:?}",
        extras(&missing)
    );

    // 3. Remove it: the left-over compass moves up into slot 3.
    let gcs = write_and_reboot(gcs, &[("COMPASS_PRIO3_ID", ids[2])], None);
    let removed = snapshot(&gcs);
    dump("removed.json", &removed);
    assert_eq!(get(&removed, "COMPASS_PRIO3_ID"), ids[2]);
    assert_eq!(get(&removed, "COMPASS_DEV_ID3"), ids[2]);
    assert_eq!(offsets(&removed, 3), ofs[2]);
    assert!(!extras(&removed).contains(&ids[2]));
    gcs.disconnect();
}
