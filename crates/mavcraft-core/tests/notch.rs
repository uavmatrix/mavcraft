//! Harmonic notch setup from a log: spectra from IMU batch samples and the
//! suggestion for each kind of noise, on logs written here (no binary
//! fixtures). A real ArduPilot log is checked in `ardupilot_sitl_notch.rs`.

use std::f64::consts::PI;
use std::path::PathBuf;

use mavcraft_core::review::dataflash::writer::{Writer, V};
use mavcraft_core::review::notch::{mode, FilterSet, Finding, NotchError, NotchLog, Tracking};
use mavcraft_core::review::ReviewLog;

const RATE: f64 = 1000.0;
const N: usize = 1024;
const MUL: f64 = 2000.0;

/// What moves the noise in a test log.
#[derive(Clone, Copy, PartialEq)]
enum Noise {
    /// Main peak at `hz` × sqrt(throttle / 0.4), with a 2nd harmonic.
    Motors { hz: f64, esc: bool },
    /// A resonance that stays at `hz`.
    Fixed { hz: f64 },
    /// Only sensor noise.
    Quiet,
}

struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> f64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((self.0 >> 11) as f64 / (1u64 << 53) as f64) * 2.0 - 1.0
    }
}

fn throttle(t: f64) -> f64 {
    0.4 + 0.12 * (t * 0.35).sin()
}

/// A copter log: armed from 1 s, 60 IMU batch pairs (before and after the
/// filters, `INS_LOG_BAT_OPT` = 4) with throttle varying around 0.4.
fn log(noise: Noise, batches: bool) -> ReviewLog {
    let mut w = Writer::new();
    w.fmt(131, "PARM", "QNf", "TimeUS,Name,Value");
    w.fmt(134, "EV", "QB", "TimeUS,Id");
    w.fmt(135, "IMU", "QBf", "TimeUS,I,GyrX");
    w.fmt(138, "CTUN", "Qff", "TimeUS,ThI,ThO");
    w.fmt(139, "ESC", "QBi", "TimeUS,Instance,RPM");
    w.fmt(
        150,
        "ISBH",
        "QHBBHHQf",
        "TimeUS,N,type,instance,mul,smp_cnt,SampleUS,smp_rate",
    );
    w.fmt(151, "ISBD", "QHHaaa", "TimeUS,N,seqno,x,y,z");
    let us = |t: f64| V::U((t * 1e6) as u64 + 1_000_000);
    for (n, v) in [
        ("INS_LOG_BAT_OPT", 4.0),
        ("INS_LOG_BAT_MASK", 1.0),
        ("INS_GYRO_FILTER", 20.0),
        ("INS_HNTCH_ENABLE", 0.0),
    ] {
        w.msg("PARM", &[us(0.0), V::S(n), V::F(v)]);
    }
    w.msg("IMU", &[us(0.0), V::U(0), V::F(0.0)]);
    w.msg("EV", &[us(1.0), V::U(10)]);
    let mut rng = Lcg(7);
    let mut seq = 0u64;
    let mut ctun_t = 0.0;
    for b in 0..120 {
        let t0 = 2.0 + b as f64 * 0.55;
        while ctun_t <= t0 + 0.6 {
            w.msg("CTUN", &[us(ctun_t), V::F(0.0), V::F(throttle(ctun_t))]);
            if let Noise::Motors { hz, esc: true } = noise {
                let f = hz * (throttle(ctun_t) / 0.4).sqrt();
                w.msg("ESC", &[us(ctun_t), V::U(0), V::I((f * 60.0) as i64)]);
            }
            ctun_t += 0.1;
        }
        if !batches {
            continue;
        }
        let post = b % 2 == 1;
        let thr = throttle(t0 + 0.5);
        let mut xs = vec![0i16; N];
        let mut ys = vec![0i16; N];
        let mut zs = vec![0i16; N];
        for i in 0..N {
            let t = t0 + i as f64 / RATE;
            let mut v = rng.next() * 0.4;
            match noise {
                Noise::Motors { hz, .. } => {
                    let f = hz * (thr / 0.4).sqrt();
                    v += 8.0 * (2.0 * PI * f * t).sin() + 3.0 * (2.0 * PI * 2.0 * f * t).sin();
                }
                Noise::Fixed { hz } => v += 8.0 * (2.0 * PI * hz * t).sin(),
                Noise::Quiet => {}
            }
            // Post-filter batches: the test only checks they're read apart.
            let v = if post { v * 0.05 } else { v };
            let q = |d: f64| (d.to_radians() * MUL).round() as i16;
            xs[i] = q(v);
            ys[i] = q(v * 0.8);
            zs[i] = q(v * 0.3);
        }
        w.msg(
            "ISBH",
            &[
                us(t0),
                V::U(seq),
                V::U(1),
                V::U(if post { 1 } else { 0 }),
                V::F(MUL),
                V::U(N as u64),
                us(t0),
                V::F(RATE),
            ],
        );
        for k in 0..N / 32 {
            let r = k * 32..k * 32 + 32;
            w.msg(
                "ISBD",
                &[
                    us(t0 + 0.5),
                    V::U(seq),
                    V::U(k as u64),
                    V::A(&xs[r.clone()]),
                    V::A(&ys[r.clone()]),
                    V::A(&zs[r]),
                ],
            );
        }
        seq += 1;
    }
    w.msg("EV", &[us(70.0), V::U(11)]);
    ReviewLog::from_bytes(PathBuf::from("test.bin"), w.buf).unwrap()
}

#[test]
fn throttle_tracked_motor_noise() {
    let l = log(
        Noise::Motors {
            hz: 150.0,
            esc: false,
        },
        true,
    );
    let nl = NotchLog::new(&l, None).unwrap();
    let a = nl.analyze();
    let src = &a.source;
    assert_eq!(src.rate_hz, RATE);
    assert_eq!(src.window, N);
    assert_eq!(src.windows, 60, "pre-filter batches only");
    assert!(src.post && !src.post_only);
    assert_eq!(src.flight_windows, 60);
    let s = a.suggestion.as_ref().expect("a suggestion");
    assert_eq!(s.tracking, Tracking::Throttle);
    assert_eq!(s.notch.mode, mode::THROTTLE);
    assert!(
        (s.notch.reference - 0.4).abs() <= 0.03,
        "{}",
        s.notch.reference
    );
    assert!((s.notch.freq - 150.0).abs() <= 4.0, "{}", s.notch.freq);
    assert_eq!(s.notch.bw, (s.notch.freq / 2.0).round());
    assert_eq!(s.notch.hmncs, 3, "fundamental and 2nd harmonic");
    assert_eq!(s.params[0], ("INS_HNTCH_ENABLE".to_string(), 1.0));
    assert!(a
        .findings
        .iter()
        .any(|f| matches!(f, Finding::Harmonic { n: 2, .. })));
    // The suggestion takes the peak down much more than the low-pass alone.
    let at = a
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
    assert!(at.1 < at.0 - 15.0, "{at:?}");
    assert!(
        a.rms_suggested.unwrap() < a.rms_logged,
        "{} {}",
        a.rms_suggested.unwrap(),
        a.rms_logged
    );
    // The logged post-filter batches are kept apart from the pre ones.
    let post = a.post.as_ref().unwrap();
    let max = |v: &[f32]| v.iter().copied().fold(0.0, f32::max);
    assert!(max(&post.x) < max(&a.pre.x) * 0.1);
    // Frequency against throttle follows sqrt(throttle).
    assert!(a.points.iter().filter(|p| p.clear).count() >= 50);
    // JSON for the UI.
    let j = serde_json::to_value(&a).unwrap();
    assert_eq!(j["suggestion"]["tracking"], "throttle");
    assert_eq!(j["suggestion"]["notch"]["ref"], s.notch.reference);

    // Estimates for other settings: a notch far away does nothing for the peak.
    let mut off = a.logged.clone();
    off.notches[0] = s.notch.clone();
    off.notches[0].freq = 400.0;
    off.notches[0].bw = 50.0;
    off.notches[0].mode = mode::FIXED;
    let est = nl.estimate(&off);
    let near = |sp: &mavcraft_core::review::notch::Spectrum| -> f64 {
        let k = (150.0 / a.bin_hz) as usize;
        sp.roll_pitch()[k - 20..k + 20].iter().sum()
    };
    let sug = near(a.suggested_est.as_ref().unwrap());
    assert!(near(&est) > sug * 3.0, "{} {sug}", near(&est));
}

#[test]
fn esc_telemetry_notch() {
    let l = log(
        Noise::Motors {
            hz: 150.0,
            esc: true,
        },
        true,
    );
    let a = NotchLog::new(&l, None).unwrap().analyze();
    let s = a.suggestion.unwrap();
    assert_eq!(s.tracking, Tracking::Esc);
    assert_eq!(s.notch.mode, mode::ESC);
    assert_eq!(s.notch.reference, 1.0);
    // FREQ is the floor below hover; the notch follows the motors above it.
    assert!((s.notch.freq - 120.0).abs() <= 4.0, "{}", s.notch.freq);
    assert_eq!(s.notch.hmncs, 3);
    assert!(a
        .findings
        .iter()
        .any(|f| matches!(f, Finding::EscMatch { ratio } if (ratio - 1.0).abs() < 0.05)));
}

#[test]
fn fixed_resonance() {
    let l = log(Noise::Fixed { hz: 90.0 }, true);
    let a = NotchLog::new(&l, None).unwrap().analyze();
    let s = a.suggestion.unwrap();
    assert_eq!(s.tracking, Tracking::Fixed);
    assert_eq!(s.notch.mode, mode::FIXED);
    assert!((s.notch.freq - 90.0).abs() <= 2.0, "{}", s.notch.freq);
    assert!(a
        .findings
        .iter()
        .any(|f| matches!(f, Finding::FixedFrequency { .. })));
}

#[test]
fn quiet_log_needs_no_notch() {
    let l = log(Noise::Quiet, true);
    let a = NotchLog::new(&l, None).unwrap().analyze();
    assert!(a.suggestion.is_none());
    assert!(a
        .findings
        .iter()
        .any(|f| matches!(f, Finding::NoPeak { .. })));
}

#[test]
fn log_without_gyro_samples() {
    let l = log(
        Noise::Motors {
            hz: 150.0,
            esc: false,
        },
        false,
    );
    assert_eq!(NotchLog::new(&l, None).err(), Some(NotchError::NoGyroData));
}

#[test]
fn filter_set_from_params() {
    let f = FilterSet::from_params(|n| match n {
        "INS_GYRO_FILTER" => Some(40.0),
        "INS_HNTCH_ENABLE" => Some(1.0),
        "INS_HNTCH_FREQ" => Some(110.0),
        "INS_HNTCH_MODE" => Some(3.0),
        _ => None,
    });
    assert_eq!(f.gyro_lpf, 40.0);
    assert!(f.notches[0].enable && !f.notches[1].enable);
    assert_eq!(f.notches[0].freq, 110.0);
    assert_eq!(f.notches[0].mode, mode::ESC);
}

/// Check a real log: `MAVCRAFT_NOTCH_LOG=/path/to.bin cargo test -p mavcraft-core
/// --test notch -- --nocapture`; `MAVCRAFT_NOTCH_JSON=out.json` also writes
/// what the page gets.
#[test]
fn real_log_from_env() {
    let Some(path) = std::env::var_os("MAVCRAFT_NOTCH_LOG") else {
        return;
    };
    let l = ReviewLog::open(std::path::Path::new(&path)).unwrap();
    let a = NotchLog::new(&l, None).unwrap().analyze();
    println!("{:?}\n{:?}\n{:?}", a.source, a.suggestion, a.findings);
    if let Some(out) = std::env::var_os("MAVCRAFT_NOTCH_JSON") {
        std::fs::write(out, serde_json::to_string(&a).unwrap()).unwrap();
    }
}
