//! Harmonic notch setup from a real ArduCopter SITL log.
//!
//! SITL simulates motor vibration (`SIM_VIB_MOT_MAX`) that moves with motor
//! speed, and logs IMU batches from before and after the filters
//! (`INS_LOG_BAT_OPT` = 4). The test hovers once with no notch, reads the
//! log the way Setup > Tuning > Notch filter does and checks:
//! - the noise peak and the suggestion match the simulated motors,
//! - the filter estimate matches what ArduPilot's own filters logged.
//!
//! Then it writes the suggestion to the vehicle, flies again and checks that
//! ArduPilot's notch takes the noise down the way the estimate said.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::review::notch::{Analysis, Finding, NotchLog, Spectrum, Tracking};
use mavcraft_core::review::ReviewLog;
use mavcraft_core::{Gcs, LinkConfig};

const INSTANCE: u16 = 7;
/// Simulated motor vibration at full command, Hz.
const VIB_MOT_MAX: f64 = 250.0;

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

struct Sitl(Child);

impl Sitl {
    fn start(bin: &Path, dir: &Path, wipe: bool) -> Sitl {
        // Motor vibration, gyro noise and batch logging before and after the filters.
        let extra = dir.join("notch.parm");
        std::fs::write(
            &extra,
            format!(
                "SIM_VIB_MOT_MAX {VIB_MOT_MAX}\nSIM_GYR1_RND 20\nSIM_GYR2_RND 20\n\
                 INS_LOG_BAT_MASK 1\nINS_LOG_BAT_OPT 4\nLOG_DISARMED 0\n"
            ),
        )
        .unwrap();
        let mut defaults = extra.to_string_lossy().into_owned();
        if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
            defaults = format!("{p},{defaults}");
        }
        let mut c = Command::new(bin);
        c.current_dir(dir)
            .args(["--model", "+", "--speedup", "1"])
            .arg(format!("-I{INSTANCE}"))
            .args(["--home", "-35.363261,149.165230,584,353"])
            .args(["--defaults", &defaults])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if wipe {
            c.arg("-w");
        }
        Sitl(c.spawn().expect("start arducopter SITL"))
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn connect(gcs: &Gcs) {
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * INSTANCE,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
}

/// Take off, hover at two heights (two throttle levels on the way), land.
fn hover(gcs: &Gcs) {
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
    gcs.takeoff(8.0).unwrap();
    wait_until("climb to 7 m", Duration::from_secs(40), || {
        gcs.telemetry().alt_rel > 7.0
    });
    sleep(Duration::from_secs(25));
    gcs.land().unwrap();
    wait_until("landed and disarmed", Duration::from_secs(90), || {
        !gcs.telemetry().armed
    });
    // The log closes on disarm.
    sleep(Duration::from_secs(2));
}

fn newest_log(dir: &Path) -> PathBuf {
    let mut logs: Vec<PathBuf> = std::fs::read_dir(dir.join("logs"))
        .expect("SITL wrote a logs folder")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("bin")))
        .collect();
    logs.sort_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok());
    logs.pop().expect("SITL wrote a .BIN log")
}

/// Mean roll+pitch amplitude within ±`w` Hz of `hz`.
fn around(a: &Analysis, s: &Spectrum, hz: f64, w: f64) -> f64 {
    let rp = s.roll_pitch();
    let lo = ((hz - w) / a.bin_hz).max(0.0) as usize;
    let hi = (((hz + w) / a.bin_hz) as usize).min(rp.len() - 1);
    rp[lo..=hi].iter().sum::<f64>() / (hi - lo + 1) as f64
}

fn db(r: f64) -> f64 {
    20.0 * r.max(1e-12).log10()
}

/// The logged post-filter spectrum's floor: the batch sampler stores int16
/// samples, and the rounding noise is all that is left between 35 % and 48 %
/// of the sample rate, where the 20 Hz gyro filter has taken out everything.
fn logged_floor(a: &Analysis, post: &[f64]) -> f64 {
    let fs = a.bin_hz * 2.0 * (post.len() - 1) as f64;
    let mut v: Vec<f64> = (0..post.len())
        .filter(|&k| {
            let f = k as f64 * a.bin_hz;
            f > fs * 0.35 && f < fs * 0.48
        })
        .map(|k| post[k])
        .collect();
    v.sort_by(|a, b| a.total_cmp(b));
    v[v.len() / 2]
}

/// The estimate of the filters the log flew with must agree with what
/// ArduPilot logged after its filters, around the motor noise (where the
/// notch works). The log can't record anything below its int16 rounding
/// noise, so that floor is added to the estimate (as power) before the
/// two are compared; deep in the notch the estimate is far below it.
fn check_estimate(a: &Analysis, label: &str, noise_hz: f64) {
    let post = a.post.as_ref().expect("post-filter batches in the log");
    let real = post.roll_pitch();
    let floor = logged_floor(a, &real);
    println!(
        "notch {label}: logged post-filter floor {:.1} dB",
        db(floor)
    );
    let est: Vec<f64> = a
        .logged_est
        .roll_pitch()
        .iter()
        .map(|e| e.hypot(floor))
        .collect();
    let pre = a.pre.roll_pitch();
    for (lo, hi) in [(30.0, 100.0), (100.0, 200.0), (200.0, 400.0)] {
        let mut d: Vec<f64> = (0..est.len())
            .filter(|&k| {
                let f = k as f64 * a.bin_hz;
                f >= lo && f < hi && pre[k] > 0.05
            })
            .map(|k| db(est[k] / real[k].max(1e-9)))
            .collect();
        d.sort_by(|a, b| a.total_cmp(b));
        if let Some(m) = d.get(d.len() / 2) {
            println!(
                "notch {label}: {lo:.0}-{hi:.0} Hz estimate vs logged {m:+.1} dB ({} bins)",
                d.len()
            );
        }
    }
    let mut diffs: Vec<f64> = (0..est.len())
        .filter(|&k| {
            let f = k as f64 * a.bin_hz;
            // Around the motor noise, where it stands out of the floor.
            f > noise_hz * 0.6 && f < noise_hz * 1.6 && pre[k] > 0.05
        })
        .map(|k| db(est[k] / real[k].max(1e-9)))
        .collect();
    diffs.sort_by(|a, b| a.total_cmp(b));
    assert!(diffs.len() > 10, "{label}: too few bins with noise");
    let med = diffs[diffs.len() / 2];
    println!(
        "notch {label}: estimate vs logged post-filter, median {med:+.1} dB over {} bins",
        diffs.len()
    );
    assert!(med.abs() < 3.0, "{label}: estimate off by {med:.1} dB");
}

#[test]
fn ardupilot_notch_from_log_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let bin = PathBuf::from(bin);
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-notch-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut sitl = Some(Sitl::start(&bin, &dir, true));
    let gcs = Gcs::new(Arc::new(|_| {}));
    connect(&gcs);
    wait_until("params", Duration::from_secs(60), || {
        gcs.params().len() > 800
    });
    assert_eq!(gcs.param("INS_LOG_BAT_OPT"), Some(4.0));
    assert_eq!(gcs.param("INS_HNTCH_ENABLE"), Some(0.0));

    // Flight 1: no notch.
    hover(&gcs);
    let path = newest_log(&dir);
    let log = ReviewLog::open(&path).expect("open the SITL log");
    let nl = NotchLog::new(&log, None).expect("gyro batches in the log");
    let a = nl.analyze();
    println!(
        "notch: {} {:?} windows {} (flight {}), {:.0} Hz, findings {:?}",
        path.display(),
        a.source.kind,
        a.source.windows,
        a.source.flight_windows,
        a.source.rate_hz,
        a.findings
    );
    assert!(a.source.post && !a.source.post_only);
    assert!(a.source.flight_windows >= 8, "{}", a.source.flight_windows);

    let s = a
        .suggestion
        .clone()
        .expect("a notch suggestion for the motor noise");
    println!("notch: suggestion {s:?}");
    // SITL's motor noise is at motor command × VIB_MOT_MAX, which the ESC
    // telemetry reports as RPM: the noise is the motor frequency itself.
    let mut esc: Vec<f64> = a.points.iter().filter_map(|p| p.esc_hz).collect();
    esc.sort_by(|a, b| a.total_cmp(b));
    let motor_hz = esc
        .get(esc.len() / 2)
        .copied()
        .expect("ESC telemetry in the log");
    assert!(
        (s.hover_hz - motor_hz).abs() < motor_hz * 0.08,
        "noise at {:.0} Hz, motors at {motor_hz:.0} Hz",
        s.hover_hz
    );
    assert!(motor_hz > 0.2 * VIB_MOT_MAX && motor_hz < 0.9 * VIB_MOT_MAX);
    check_estimate(&a, "flight 1", motor_hz);
    assert_eq!(s.tracking, Tracking::Esc);
    assert!(s.notch.hmncs & 1 == 1);
    let (logged_db, suggested_db) = a
        .findings
        .iter()
        .find_map(|f| match f {
            Finding::AtPeak {
                logged_db,
                suggested_db,
            } => Some((*logged_db, *suggested_db)),
            _ => None,
        })
        .unwrap();
    assert!(
        suggested_db < logged_db - 10.0,
        "{logged_db} {suggested_db}"
    );
    let before =
        db(around(&a, a.post.as_ref().unwrap(), motor_hz, 6.0) / around(&a, &a.pre, motor_hz, 6.0));

    // Write the suggestion as the page does: ENABLE first (the other
    // parameters appear once it is set, after a reboot), then the rest.
    assert_eq!(gcs.set_param("INS_HNTCH_ENABLE", 1.0).unwrap(), 1.0);
    sitl.take();
    sleep(Duration::from_secs(1));
    sitl = Some(Sitl::start(&bin, &dir, false));
    let gcs = Gcs::new(Arc::new(|_| {}));
    connect(&gcs);
    wait_until("params", Duration::from_secs(60), || {
        gcs.param("INS_HNTCH_FREQ").is_some()
    });
    for (name, v) in &s.params {
        let got = gcs
            .set_param(name, *v)
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(
            (got - v).abs() < 1e-3,
            "{name}: wrote {v}, vehicle has {got}"
        );
    }

    // Flight 2: with the suggested notch.
    hover(&gcs);
    drop(sitl);
    let path2 = newest_log(&dir);
    assert_ne!(path, path2);
    let log2 = ReviewLog::open(&path2).unwrap();
    let a2 = NotchLog::new(&log2, None).unwrap().analyze();
    assert!(a2.logged.notches[0].enable);
    check_estimate(&a2, "flight 2", motor_hz);
    let after =
        db(around(&a2, a2.post.as_ref().unwrap(), motor_hz, 6.0)
            / around(&a2, &a2.pre, motor_hz, 6.0));
    println!("notch: at the motor frequency, after/before the filters: flight 1 {before:+.1} dB, flight 2 {after:+.1} dB");
    assert!(
        after < before - 10.0,
        "the notch took off only {:.1} dB",
        before - after
    );
    if std::env::var_os("MAVCRAFT_KEEP_SITL").is_none() {
        let _ = std::fs::remove_dir_all(&dir);
    }
}
