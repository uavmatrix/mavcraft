//! The first-run setup wizard against real ArduCopter SITL, started as a
//! board that was never set up (no frame, uncalibrated sensors and radio, no
//! failsafe actions). Each wizard step is done with the same core calls its
//! Setup page makes, then the parameters are downloaded again to prove the
//! vehicle kept them.
//!
//! When `MAVCRAFT_WIZARD_DUMP` names a folder, the parameters before and after
//! are written there as `before.json` and `after.json`; the UI test
//! `app/src/lib/setupWizard.sitl.test.ts` then checks the wizard's step
//! states and its top bar reminder on exactly what SITL reported.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::calibration::{AccelCal, RcChannelCal};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 4 (TCP 5800): no other SITL test uses it.
const INSTANCE: u16 = 4;

/// What a freshly flashed board reports, on top of copter.parm (which
/// otherwise looks calibrated so SITL can fly).
const FRESH_BOARD: &str = "\
FRAME_CLASS 0
INS_ACCOFFS_X 0
INS_ACCOFFS_Y 0
INS_ACCOFFS_Z 0
INS_ACCSCAL_X 1
INS_ACCSCAL_Y 1
INS_ACCSCAL_Z 1
COMPASS_OFS_X 0
COMPASS_OFS_Y 0
COMPASS_OFS_Z 0
RC1_MIN 1100
RC1_MAX 1900
RC2_MIN 1100
RC2_MAX 1900
RC3_MIN 1100
RC3_MAX 1900
RC4_MIN 1100
RC4_MAX 1900
FS_THR_ENABLE 0
BATT_FS_LOW_ACT 0
FLTMODE1 0
FLTMODE2 0
FLTMODE3 0
FLTMODE4 0
FLTMODE5 0
FLTMODE6 0
";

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
        let dir = std::env::temp_dir().join(format!("mavcraft-sitl-wizard-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let fresh = dir.join("fresh.parm");
        std::fs::write(&fresh, FRESH_BOARD).unwrap();
        let mut defaults = vec![fresh.display().to_string()];
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            defaults.insert(0, p);
        }
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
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

/// Every parameter as name → value, the shape the UI keeps them in.
fn snapshot(gcs: &Gcs) -> BTreeMap<String, f64> {
    gcs.params()
        .into_iter()
        .map(|p| (p.name, p.value))
        .collect()
}

/// Download all parameters again, so the values come from the vehicle and not
/// from the GCS's copy of what it wrote.
fn reload(gcs: &Gcs, loaded: &Arc<Mutex<bool>>) -> BTreeMap<String, f64> {
    *loaded.lock().unwrap() = false;
    gcs.fetch_params().expect("fetch params");
    wait_until("params again", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    snapshot(gcs)
}

fn dump(name: &str, p: &BTreeMap<String, f64>) {
    if let Ok(dir) = std::env::var("MAVCRAFT_WIZARD_DUMP") {
        std::fs::create_dir_all(&dir).unwrap();
        let path = PathBuf::from(dir).join(name);
        std::fs::write(&path, serde_json::to_string_pretty(p).unwrap()).unwrap();
        eprintln!("wrote {}", path.display());
    }
}

fn get(p: &BTreeMap<String, f64>, n: &str) -> f64 {
    *p.get(n).unwrap_or_else(|| panic!("{n} missing"))
}

#[test]
fn ardupilot_setup_wizard_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let _sitl = Sitl::start(&bin);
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

    // SITL puts its simulated compass offsets back on boot whatever the
    // defaults say, so write the fresh-board values over anything that differs.
    for line in FRESH_BOARD.lines() {
        let (name, v) = line.split_once(' ').unwrap();
        let v: f64 = v.parse().unwrap();
        if gcs.param(name) != Some(v) {
            gcs.set_param(name, v).expect("fresh-board value");
        }
    }

    // The board looks never set up: this is what the wizard opens on.
    let before = reload(&gcs, &loaded);
    assert_eq!(get(&before, "FRAME_CLASS"), 0.0);
    assert_eq!(get(&before, "INS_ACCOFFS_X"), 0.0);
    assert_eq!(get(&before, "COMPASS_OFS_X"), 0.0);
    assert_eq!(get(&before, "RC1_MIN"), 1100.0);
    dump("before.json", &before);

    // Frame: the Frame page writes FRAME_CLASS / FRAME_TYPE.
    gcs.set_param("FRAME_CLASS", 1.0).expect("FRAME_CLASS");
    gcs.set_param("FRAME_TYPE", 1.0).expect("FRAME_TYPE");

    // Accelerometer: the one-position ("simple") calibration the Accel page offers.
    wait_until(
        "accel calibration accepted",
        Duration::from_secs(60),
        || gcs.accel_cal_start(AccelCal::Simple).is_ok(),
    );

    // Compass: the Compass page's large-vehicle calibration, from a known
    // heading and the GPS position (SITL can't be turned by hand).
    wait_until("GPS position", Duration::from_secs(90), || {
        gcs.telemetry().has_position
    });
    let yaw = gcs.telemetry().yaw.to_degrees().rem_euclid(360.0);
    wait_until(
        "fixed-yaw compass calibration",
        Duration::from_secs(60),
        || gcs.mag_cal_fixed_yaw(yaw).is_ok(),
    );

    // Radio: the Radio page saves each channel's captured range.
    let rc: Vec<RcChannelCal> = (1..=4)
        .map(|ch| RcChannelCal {
            ch,
            min: 982,
            max: 2006,
            trim: if ch == 3 { 982 } else { 1494 },
        })
        .collect();
    gcs.rc_cal_save(&rc).expect("radio calibration");

    // Flight modes: Stabilize, AltHold, Loiter, RTL, Land, Auto.
    for (slot, mode) in [0.0, 2.0, 5.0, 6.0, 9.0, 3.0].iter().enumerate() {
        gcs.set_param(&format!("FLTMODE{}", slot + 1), *mode)
            .expect("flight mode slot");
    }

    // Failsafe: RTL on RC loss, RTL on low battery.
    gcs.set_param("FS_THR_ENABLE", 1.0).expect("FS_THR_ENABLE");
    gcs.set_param("BATT_FS_LOW_ACT", 2.0)
        .expect("BATT_FS_LOW_ACT");

    // Everything comes back from the vehicle, not from what was sent.
    let after = reload(&gcs, &loaded);
    assert_eq!(get(&after, "FRAME_CLASS"), 1.0);
    assert_eq!(get(&after, "FRAME_TYPE"), 1.0);
    let accel = ["INS_ACCOFFS_X", "INS_ACCOFFS_Y", "INS_ACCOFFS_Z"].map(|n| get(&after, n));
    assert!(
        accel.iter().any(|v| *v != 0.0),
        "accel offsets still zero: {accel:?}"
    );
    let mag = ["COMPASS_OFS_X", "COMPASS_OFS_Y", "COMPASS_OFS_Z"].map(|n| get(&after, n));
    assert!(mag.iter().any(|v| *v != 0.0), "compass offsets still zero");
    assert_eq!(get(&after, "RC1_MIN"), 982.0);
    assert_eq!(get(&after, "RC1_MAX"), 2006.0);
    assert_eq!(get(&after, "FLTMODE2"), 2.0);
    assert_eq!(get(&after, "FS_THR_ENABLE"), 1.0);
    assert_eq!(get(&after, "BATT_FS_LOW_ACT"), 2.0);
    dump("after.json", &after);
}
