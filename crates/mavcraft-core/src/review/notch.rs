//! Gyro noise spectrum and harmonic notch setup from an ArduPilot log.
//!
//! The log needs high-rate gyro samples: IMU batch sampling
//! (`INS_LOG_BAT_MASK`, ideally `INS_LOG_BAT_OPT` = 4 for samples from before
//! and after the filters) or raw IMU logging (`INS_RAW_LOG_OPT`, `GYR`).
//! Each batch becomes one spectrum (Hann window); the spectra from flight
//! are averaged.
//!
//! The filters are modelled from their definitions: a second-order
//! Butterworth low-pass at `INS_GYRO_FILTER` and the harmonic notches
//! (`INS_HNTCH_*`, `INS_HNTC2_*`) as RBJ notch biquads, with each notch's
//! centre worked out per batch from that batch's throttle, ESC RPM or
//! RPM-sensor reading, the way the firmware moves it. Applying a filter set
//! to every batch's spectrum gives an estimate of the noise after it, so the
//! filters the log flew and a suggestion can be compared before writing
//! anything. When the log also has post-filter samples the real result is
//! shown next to the estimate.

use std::f64::consts::PI;

use serde::{Deserialize, Serialize};

use super::{Column, Event, Inner, ReviewLog};

/// Below this is the vehicle flying, not motor noise.
pub const MIN_HZ: f64 = 20.0;
/// Highest frequency a notch can sit at, as a fraction of the sample rate.
const NYQUIST_CUTOFF: f64 = 0.48;
/// A peak must stand this far above the median of the band (amplitude ratio,
/// about 10 dB) to count as noise worth a notch.
const PROMINENCE: f64 = 3.0;
/// Spectra kept for estimates; a longer log is sampled evenly.
const MAX_WINDOWS: usize = 1500;
/// Raw (GYR) samples are cut into windows of this many samples.
const RAW_WINDOW: usize = 1024;

#[derive(Debug, thiserror::Error, Serialize, PartialEq)]
#[serde(tag = "code", content = "detail", rename_all = "snake_case")]
pub enum NotchError {
    #[error("filter setup from a log needs an ArduPilot DataFlash (.bin) log")]
    NotArduPilot,
    #[error("the log has no high-rate gyro data (IMU batch sampling or raw IMU logging)")]
    NoGyroData,
}

/// Where the gyro samples came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    /// ISBH/ISBD batch sampling.
    Batch,
    /// GYR raw IMU logging.
    Raw,
}

#[derive(Debug, Clone, Serialize)]
pub struct Source {
    pub kind: SourceKind,
    /// The IMU analysed, and every IMU the log has samples for.
    pub imu: u8,
    pub imus: Vec<u8>,
    pub rate_hz: f64,
    /// Samples per spectrum.
    pub window: usize,
    /// Pre-filter windows in the log, and how many of them were in flight.
    pub windows: usize,
    pub flight_windows: usize,
    /// The log also has samples from after the filters.
    pub post: bool,
    /// The log has only post-filter samples (`INS_LOG_BAT_OPT` = 2).
    pub post_only: bool,
}

/// One harmonic notch's settings (`INS_HNTCH_*` or `INS_HNTC2_*`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NotchParams {
    pub enable: bool,
    pub mode: u8,
    pub freq: f64,
    pub bw: f64,
    pub att: f64,
    #[serde(rename = "ref")]
    pub reference: f64,
    pub hmncs: u32,
    pub opts: u32,
    pub fm_rat: f64,
}

impl Default for NotchParams {
    fn default() -> Self {
        NotchParams {
            enable: false,
            mode: 1,
            freq: 80.0,
            bw: 40.0,
            att: 40.0,
            reference: 0.0,
            hmncs: 3,
            opts: 0,
            fm_rat: 1.0,
        }
    }
}

/// Notch modes, as `INS_HNTCH_MODE` numbers them.
pub mod mode {
    pub const FIXED: u8 = 0;
    pub const THROTTLE: u8 = 1;
    pub const RPM: u8 = 2;
    pub const ESC: u8 = 3;
    pub const FFT: u8 = 4;
    pub const RPM2: u8 = 5;
}

/// `INS_HNTCH_OPTS` bits.
pub mod opts {
    pub const DOUBLE: u32 = 1 << 0;
    pub const MULTI_SOURCE: u32 = 1 << 1;
    pub const TRIPLE: u32 = 1 << 4;
    pub const LOW_AS_MIN: u32 = 1 << 5;
}

/// Parameter prefixes of the two harmonic notches.
pub const PREFIXES: [&str; 2] = ["INS_HNTCH_", "INS_HNTC2_"];

/// The gyro filters: the low-pass and the harmonic notches.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct FilterSet {
    /// `INS_GYRO_FILTER`, Hz (0 is off).
    pub gyro_lpf: f64,
    pub notches: Vec<NotchParams>,
}

impl FilterSet {
    /// The filters from a parameter lookup (a log's PARM or the vehicle's).
    pub fn from_params(get: impl Fn(&str) -> Option<f64>) -> FilterSet {
        let notches = PREFIXES
            .iter()
            .map(|p| {
                let g = |n: &str| get(&format!("{p}{n}"));
                let d = NotchParams::default();
                NotchParams {
                    enable: g("ENABLE").unwrap_or(0.0) > 0.5,
                    mode: g("MODE").map(|v| v as u8).unwrap_or(d.mode),
                    freq: g("FREQ").unwrap_or(d.freq),
                    bw: g("BW").unwrap_or(d.bw),
                    att: g("ATT").unwrap_or(d.att),
                    reference: g("REF").unwrap_or(d.reference),
                    hmncs: g("HMNCS").map(|v| v as u32).unwrap_or(d.hmncs),
                    opts: g("OPTS").map(|v| v as u32).unwrap_or(d.opts),
                    fm_rat: g("FM_RAT").unwrap_or(d.fm_rat),
                }
            })
            .collect();
        FilterSet {
            gyro_lpf: get("INS_GYRO_FILTER").unwrap_or(20.0),
            notches,
        }
    }
}

/// Amplitude spectra (deg/s) per axis, `bins` bins of `bin_hz` from 0 Hz.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Spectrum {
    pub x: Vec<f32>,
    pub y: Vec<f32>,
    pub z: Vec<f32>,
}

impl Spectrum {
    fn zeros(n: usize) -> Self {
        Spectrum {
            x: vec![0.0; n],
            y: vec![0.0; n],
            z: vec![0.0; n],
        }
    }

    /// Roll and pitch together, which is where motor noise shows.
    pub fn roll_pitch(&self) -> Vec<f64> {
        self.x
            .iter()
            .zip(&self.y)
            .map(|(a, b)| (*a as f64 + *b as f64) / 2.0)
            .collect()
    }
}

/// One flight window, for the frequency-against-throttle plot.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Point {
    pub t: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub throttle: Option<f64>,
    /// Mean motor frequency from ESC telemetry, Hz.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub esc_hz: Option<f64>,
    pub peak_hz: f64,
    /// Peak amplitude, deg/s.
    pub amp: f64,
    /// The peak stands clear of the noise floor.
    pub clear: bool,
}

/// What the suggestion tracks the noise with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Tracking {
    Throttle,
    Esc,
    Fixed,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Suggestion {
    pub tracking: Tracking,
    pub notch: NotchParams,
    /// Noise frequency at hover, Hz.
    pub hover_hz: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hover_throttle: Option<f64>,
    /// Harmonics of the noise found in the spectrum (1 = the fundamental).
    pub harmonics: Vec<u32>,
    /// The parameters to write, in order (ENABLE first: the others only
    /// exist once it is set).
    pub params: Vec<(String, f64)>,
}

/// What the analysis found, for the UI to put in words.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Finding {
    /// The main noise peak, and how far above the floor it stands (dB).
    Peak {
        hz: f64,
        db: f64,
    },
    /// No peak clear of the floor: a notch would do little.
    NoPeak {
        rms: f64,
    },
    Harmonic {
        n: u32,
        hz: f64,
    },
    /// A clear peak that isn't a harmonic of the main one (frame resonance?).
    OtherPeak {
        hz: f64,
        db: f64,
    },
    /// The noise stays put while throttle changes.
    FixedFrequency {
        hz: f64,
    },
    /// The noise is `ratio` times the motor frequency the ESCs report.
    EscMatch {
        ratio: f64,
    },
    /// No throttle in the log: the suggestion can't follow throttle.
    NoThrottle,
    /// Few windows in flight: hover longer for a surer answer.
    ShortFlight {
        windows: usize,
    },
    /// No windows while flying: the whole log was used.
    NotFlying,
    /// Only post-filter samples: the noise before the filters is unknown.
    PostOnly,
    /// How much the filters take off at the noise peak (dB, negative is less noise).
    AtPeak {
        logged_db: f64,
        suggested_db: f64,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct Analysis {
    pub source: Source,
    pub bin_hz: f64,
    pub bins: usize,
    /// Averaged over flight: before the filters, and after them as logged.
    pub pre: Spectrum,
    pub post: Option<Spectrum>,
    /// The filters the log flew with, and the estimate of their result.
    pub logged: FilterSet,
    pub logged_est: Spectrum,
    pub suggestion: Option<Suggestion>,
    pub suggested_est: Option<Spectrum>,
    pub points: Vec<Point>,
    pub findings: Vec<Finding>,
    /// RMS noise over the band (MIN_HZ to Nyquist), roll+pitch, deg/s.
    pub rms_pre: f64,
    pub rms_logged: f64,
    pub rms_suggested: Option<f64>,
}

/// What the firmware knew at a window: what moves the notches.
#[derive(Debug, Clone, Default)]
struct Ctx {
    throttle: Option<f64>,
    /// Per-motor frequency from ESC telemetry, Hz.
    esc_hz: Vec<f64>,
    rpm_hz: [Option<f64>; 2],
    /// Notch centres the firmware logged (FTN/FTNS), per notch.
    logged_centres: [Option<Vec<f64>>; 2],
}

/// Samples read from the log: (post-filter, IMU, rate Hz, start s, xyz deg/s).
type RawWin = (bool, u8, f64, f64, [Vec<f64>; 3]);

struct Win {
    t: f64,
    amp: [Vec<f32>; 3],
    ctx: Ctx,
    flying: bool,
}

/// A log read for notch setup: every window's spectrum, kept so estimates
/// for other filter settings are quick.
pub struct NotchLog {
    source: Source,
    rate: f64,
    n: usize,
    pre: Vec<Win>,
    post: Vec<Win>,
    logged: FilterSet,
    has_throttle: bool,
    has_esc: bool,
}

// ---------------------------------------------------------------- maths

/// In-place radix-2 FFT of (re, im); `re.len()` must be a power of two.
fn fft(re: &mut [f64], im: &mut [f64]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * PI / len as f64;
        let (wr, wi) = (ang.cos(), ang.sin());
        for s in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0, 0.0);
            for k in 0..len / 2 {
                let (a, b) = (s + k, s + k + len / 2);
                let tr = re[b] * cr - im[b] * ci;
                let ti = re[b] * ci + im[b] * cr;
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
        len <<= 1;
    }
}

/// Single-sided amplitude spectrum with a Hann window and the mean removed:
/// a sine of amplitude A shows as about A at its bin.
pub fn amplitude(samples: &[f64]) -> Vec<f32> {
    let n = samples.len();
    let mean = samples.iter().sum::<f64>() / n as f64;
    let w: Vec<f64> = (0..n)
        .map(|i| 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos())
        .collect();
    let wsum: f64 = w.iter().sum();
    let mut re: Vec<f64> = samples
        .iter()
        .zip(&w)
        .map(|(s, w)| (s - mean) * w)
        .collect();
    let mut im = vec![0.0; n];
    fft(&mut re, &mut im);
    (0..=n / 2)
        .map(|k| {
            let m = (re[k] * re[k] + im[k] * im[k]).sqrt() * 2.0 / wsum;
            (if k == 0 || k == n / 2 { m / 2.0 } else { m }) as f32
        })
        .collect()
}

/// A biquad's gain at `f` Hz (b over a, a0 = 1).
fn biquad_gain(b: [f64; 3], a: [f64; 2], f: f64, fs: f64) -> f64 {
    let w = 2.0 * PI * f / fs;
    let (c1, s1, c2, s2) = (w.cos(), w.sin(), (2.0 * w).cos(), (2.0 * w).sin());
    let nr = b[0] + b[1] * c1 + b[2] * c2;
    let ni = -(b[1] * s1 + b[2] * s2);
    let dr = 1.0 + a[0] * c1 + a[1] * c2;
    let di = -(a[0] * s1 + a[1] * s2);
    ((nr * nr + ni * ni) / (dr * dr + di * di)).sqrt()
}

/// Gain of a second-order Butterworth low-pass at `fc`, sampled at `fs`.
pub fn lowpass_gain(fc: f64, fs: f64, f: f64) -> f64 {
    if fc <= 0.0 || fc >= fs / 2.0 {
        return 1.0;
    }
    let ohm = (PI * fc / fs).tan();
    let k = 2.0 * (PI / 4.0).cos();
    let c = 1.0 + k * ohm + ohm * ohm;
    let b0 = ohm * ohm / c;
    biquad_gain(
        [b0, 2.0 * b0, b0],
        [2.0 * (ohm * ohm - 1.0) / c, (1.0 - k * ohm + ohm * ohm) / c],
        f,
        fs,
    )
}

/// A notch's depth (`a`, 10^(-dB/40)) and Q from its centre and bandwidth.
pub fn notch_a_q(centre: f64, bw: f64, att_db: f64) -> (f64, f64) {
    let a = 10f64.powf(-att_db / 40.0);
    if centre <= bw / 2.0 {
        return (a, 0.0);
    }
    let octaves = (centre / (centre - bw / 2.0)).log2() * 2.0;
    let p = 2f64.powf(octaves);
    (a, p.sqrt() / (p - 1.0))
}

/// Gain of a notch biquad centred on `fc` (RBJ form, depth `a`).
pub fn notch_gain(fc: f64, a: f64, q: f64, fs: f64, f: f64) -> f64 {
    if fc <= 0.0 || fc >= fs / 2.0 || q <= 0.0 {
        return 1.0;
    }
    let w = 2.0 * PI * fc / fs;
    let alpha = w.sin() / (2.0 * q);
    let a0 = 1.0 + alpha;
    let b1 = -2.0 * w.cos() / a0;
    biquad_gain(
        [(1.0 + alpha * a * a) / a0, b1, (1.0 - alpha * a * a) / a0],
        [b1, (1.0 - alpha) / a0],
        f,
        fs,
    )
}

/// The notch filters (centre, depth, Q) one harmonic notch runs with, for
/// base frequencies `centres`, the way the firmware places them.
fn notch_filters(p: &NotchParams, centres: &[f64], fs: f64) -> Vec<(f64, f64, f64)> {
    let mut out = Vec::new();
    if !p.enable || p.hmncs == 0 {
        return out;
    }
    let nyq = fs * NYQUIST_CUTOFF;
    let composite = if p.opts & opts::DOUBLE != 0 {
        2
    } else if p.opts & opts::TRIPLE != 0 {
        3
    } else {
        1
    };
    let base = p.freq.clamp(p.bw * 0.52, nyq);
    let (a0, q) = notch_a_q(base, p.bw / composite as f64, p.att);
    let spread = if base > 0.0 {
        p.bw / (32.0 * base)
    } else {
        0.0
    };
    let low_as_min = p.opts & opts::LOW_AS_MIN != 0;
    for &c in centres {
        let c = c.clamp(0.0, nyq);
        for h in 1..=8u32 {
            if p.hmncs & (1 << (h - 1)) == 0 {
                continue;
            }
            let mut fc = c * h as f64;
            if fc >= nyq {
                continue;
            }
            let mut min = p.freq * p.fm_rat;
            let mut a = a0;
            if low_as_min {
                min *= h as f64;
            } else {
                let off = min * 0.25;
                if fc < off {
                    continue;
                }
                if fc < min {
                    // Fades out below the minimum (a goes to 1, no notch).
                    a = a0 + (1.0 - a0) * (min - fc) / (min - off);
                }
            }
            fc = fc.max(min);
            let mut spreads = vec![];
            if composite != 2 {
                spreads.push(1.0);
            }
            if composite > 1 {
                spreads.push(1.0 - spread);
                spreads.push(1.0 + spread);
            }
            for s in spreads {
                out.push((fc * s, a, q));
            }
        }
    }
    out
}

/// Base frequencies of notch `i` at a window: what its mode follows.
fn centres(p: &NotchParams, ctx: &Ctx, i: usize, use_logged: bool) -> Vec<f64> {
    if use_logged {
        if let Some(c) = &ctx.logged_centres[i] {
            if !c.is_empty() {
                return c.clone();
            }
        }
    }
    let fixed = vec![p.freq];
    // ArduPilot tracks nothing with a reference of 0, in any mode.
    if p.reference == 0.0 {
        return fixed;
    }
    match p.mode {
        mode::THROTTLE => match ctx.throttle {
            Some(t) if p.reference > 0.0 => vec![p.freq * (t.max(0.0) / p.reference).sqrt()],
            _ => fixed,
        },
        mode::RPM | mode::RPM2 => {
            let k = if p.mode == mode::RPM { 0 } else { 1 };
            match ctx.rpm_hz[k] {
                Some(hz) if hz > 0.0 => vec![hz * p.reference],
                _ => fixed,
            }
        }
        mode::ESC => {
            let on: Vec<f64> = ctx.esc_hz.iter().copied().filter(|&h| h > 0.0).collect();
            if on.is_empty() {
                fixed
            } else if p.opts & opts::MULTI_SOURCE != 0 {
                // Notches per motor follow the motors as they are; only their
                // average is scaled by the reference.
                on
            } else {
                vec![on.iter().sum::<f64>() / on.len() as f64 * p.reference]
            }
        }
        _ => fixed,
    }
}

/// Gain of the whole filter set at each bin, for one window.
fn response(
    set: &FilterSet,
    ctx: &Ctx,
    fs: f64,
    bin_hz: f64,
    bins: usize,
    logged: bool,
) -> Vec<f64> {
    let mut filters = Vec::new();
    for (i, p) in set.notches.iter().enumerate().take(2) {
        filters.extend(notch_filters(p, &centres(p, ctx, i, logged), fs));
    }
    (0..bins)
        .map(|k| {
            let f = k as f64 * bin_hz;
            let mut g = lowpass_gain(set.gyro_lpf, fs, f);
            for &(fc, a, q) in &filters {
                g *= notch_gain(fc, a, q, fs, f);
            }
            g
        })
        .collect()
}

fn median(v: &mut [f64]) -> Option<f64> {
    super::percentile(v, 50.0)
}

/// The strongest bin in `[lo, hi]` Hz, refined between bins: (Hz, amplitude,
/// median of the band).
fn peak(s: &[f64], bin_hz: f64, lo: f64, hi: f64) -> Option<(f64, f64, f64)> {
    let a = (lo / bin_hz).ceil() as usize;
    let b = ((hi / bin_hz).floor() as usize).min(s.len().saturating_sub(1));
    if b <= a + 2 {
        return None;
    }
    let mut band: Vec<f64> = s[a..=b].to_vec();
    let floor = median(&mut band)?;
    let k = (a..=b).max_by(|&i, &j| s[i].total_cmp(&s[j]))?;
    let mut hz = k as f64 * bin_hz;
    if k > 0 && k + 1 < s.len() {
        let (l, c, r) = (
            s[k - 1].max(1e-12).ln(),
            s[k].max(1e-12).ln(),
            s[k + 1].max(1e-12).ln(),
        );
        let d = l - 2.0 * c + r;
        if d.abs() > 1e-12 {
            hz += (0.5 * (l - r) / d).clamp(-0.5, 0.5) * bin_hz;
        }
    }
    Some((hz, s[k], floor))
}

fn db(r: f64) -> f64 {
    20.0 * r.max(1e-12).log10()
}

fn round_to(v: f64, step: f64) -> f64 {
    (v / step).round() * step
}

// ---------------------------------------------------------------- reading

/// Stretches in the air as `[t0, t1]`, from ArduPilot's take-off and landing
/// events (Copter logs them): NOT_LANDED (28) starts one, LAND_COMPLETE_MAYBE
/// (17), LAND_COMPLETE (18) or a disarm ends it. None when the log has no
/// take-off event, so callers fall back to armed and throttle.
pub(super) fn in_air(log: &ReviewLog) -> Option<Vec<[f64; 2]>> {
    const NOT_LANDED: u32 = 28;
    const LAND_COMPLETE_MAYBE: u32 = 17;
    const LAND_COMPLETE: u32 = 18;
    let info = log.info();
    let mut out = Vec::new();
    let mut since: Option<f64> = None;
    let mut seen = false;
    for e in &info.events {
        match *e {
            Event::Event { t, id: NOT_LANDED } => {
                seen = true;
                since.get_or_insert(t);
            }
            Event::Event {
                t,
                id: LAND_COMPLETE_MAYBE | LAND_COMPLETE,
            }
            | Event::Disarmed { t } => {
                if let Some(t0) = since.take() {
                    out.push([t0, t]);
                }
            }
            _ => {}
        }
    }
    if let Some(t0) = since {
        out.push([t0, info.duration_s]);
    }
    seen.then_some(out)
}

fn interp_or_at(col: Option<&Column>, t: f64) -> Option<f64> {
    let c = col?;
    c.interp(t).or_else(|| c.at(t))
}

/// Throttle 0..1 for the notch, as the firmware sees it.
fn throttle_column(log: &ReviewLog) -> Option<Column> {
    for (msg, field) in [("CTUN", "ThO"), ("QTUN", "ThO")] {
        if let Some(c) = log.col(msg, field) {
            if c.v.is_empty() {
                continue;
            }
            let max = c.v.iter().copied().fold(0.0, f64::max);
            // Plane logs throttle in percent.
            let k = if max > 1.5 { 0.01 } else { 1.0 };
            return Some(Column {
                t: c.t.clone(),
                v: c.v.iter().map(|v| v * k).collect(),
            });
        }
    }
    None
}

impl NotchLog {
    /// Read a log's gyro samples for IMU `imu` (the first IMU with data when None).
    pub fn new(log: &ReviewLog, imu: Option<u8>) -> Result<NotchLog, NotchError> {
        let Inner::Df(df) = &log.inner else {
            return Err(NotchError::NotArduPilot);
        };
        let gyros = log.keys("IMU").len().max(1) as u8;
        let p = |n: &str| log.param(n);
        // Raw windows (pre/post, gyro instance, rate, start, xyz in deg/s).
        let mut raw: Vec<RawWin> = Vec::new();
        let mut kind = SourceKind::Batch;
        let bat_opt = p("INS_LOG_BAT_OPT").unwrap_or(0.0) as u32;
        for b in df.imu_batches(&log.data) {
            if !b.gyro {
                continue;
            }
            let (post, inst) = if b.instance >= gyros {
                (true, b.instance - gyros)
            } else {
                // Post-filter only, without sensor-rate logging: every batch is post.
                (bat_opt & 2 != 0 && bat_opt & 5 == 0, b.instance)
            };
            let d = |v: Vec<f64>| v.into_iter().map(f64::to_degrees).collect::<Vec<_>>();
            raw.push((post, inst, b.rate_hz, b.t, [d(b.x), d(b.y), d(b.z)]));
        }
        if raw.is_empty() {
            kind = SourceKind::Raw;
            let raw_opt = p("INS_RAW_LOG_OPT").unwrap_or(0.0) as u32;
            for key in log.keys("GYR") {
                let Some(inst) = log
                    .info()
                    .messages
                    .iter()
                    .find(|m| m.key == key)
                    .and_then(|m| m.instance)
                else {
                    continue;
                };
                let inst = inst as u8;
                let (post, g) = if raw_opt & 8 != 0 && inst >= gyros {
                    (true, inst - gyros)
                } else {
                    (raw_opt & 4 != 0 && raw_opt & 8 == 0, inst)
                };
                let cols: Vec<_> = ["GyrX", "GyrY", "GyrZ"]
                    .iter()
                    .filter_map(|f| log.column(&key, f))
                    .collect();
                if cols.len() != 3 {
                    continue;
                }
                let ts: Vec<f64> = match log.column(&key, "SampleUS") {
                    Some(s) if s.v.len() == cols[0].t.len() => {
                        let s0 = s.v.first().copied().unwrap_or(0.0);
                        let t0 = cols[0].t.first().copied().unwrap_or(0.0);
                        s.v.iter().map(|us| t0 + (us - s0) / 1e6).collect()
                    }
                    _ => cols[0].t.clone(),
                };
                let n = ts.len().min(cols[1].v.len()).min(cols[2].v.len());
                if n < RAW_WINDOW {
                    continue;
                }
                let mut dts: Vec<f64> = ts
                    .windows(2)
                    .map(|w| w[1] - w[0])
                    .filter(|d| *d > 0.0)
                    .collect();
                let Some(dt) = median(&mut dts) else { continue };
                // Contiguous runs only: a gap breaks a window.
                let mut s = 0;
                while s + RAW_WINDOW <= n {
                    let e = s + RAW_WINDOW;
                    if let Some(gap) = (s + 1..e).find(|&i| ts[i] - ts[i - 1] > dt * 3.0) {
                        s = gap;
                        continue;
                    }
                    let d =
                        |c: &Column| c.v[s..e].iter().map(|v| v.to_degrees()).collect::<Vec<_>>();
                    raw.push((
                        post,
                        g,
                        1.0 / dt,
                        ts[s],
                        [d(&cols[0]), d(&cols[1]), d(&cols[2])],
                    ));
                    s = e;
                }
            }
        }
        if raw.is_empty() {
            return Err(NotchError::NoGyroData);
        }
        let mut imus: Vec<u8> = raw.iter().map(|r| r.1).collect();
        imus.sort_unstable();
        imus.dedup();
        let imu = imu.filter(|i| imus.contains(i)).unwrap_or(imus[0]);
        raw.retain(|r| r.1 == imu);
        // The usual rate and window length; anything else (a rate change mid-log) is dropped.
        let mut rates: Vec<f64> = raw.iter().map(|r| (r.2 * 10.0).round() / 10.0).collect();
        let rate = median(&mut rates).unwrap_or(1000.0);
        let mut len = raw
            .iter()
            .filter(|r| (r.2 - rate).abs() < rate * 0.02)
            .map(|r| r.4[0].len())
            .max()
            .unwrap_or(0);
        len = 1usize << (usize::BITS - 1 - len.max(2).leading_zeros());
        raw.retain(|r| (r.2 - rate).abs() < rate * 0.02 && r.4[0].len() >= len);

        let thr = throttle_column(log);
        let esc: Vec<_> = log
            .keys("ESC")
            .iter()
            .filter_map(|k| log.column(k, "RPM"))
            .collect();
        let rpm: [Option<_>; 2] = [log.col("RPM", "rpm1"), log.col("RPM", "rpm2")];
        let ftn: [Vec<(Column, usize)>; 2] = [0u32, 1].map(|i| {
            // FTN logs a centre per motor, FTNS a single centre.
            let mut cols = Vec::new();
            if let Some(k) = log.key("FTNS", i) {
                if let Some(c) = log.column(&k, "NF") {
                    cols.push(((*c).clone(), 0));
                }
            }
            if let Some(k) = log.key("FTN", i) {
                for m in 1..=12 {
                    if let Some(c) = log.column(&k, &format!("NF{m}")) {
                        if c.v.iter().any(|v| *v > 0.0) {
                            cols.push(((*c).clone(), m));
                        }
                    }
                }
            }
            cols
        });
        let ctx_at = |t: f64| Ctx {
            throttle: interp_or_at(thr.as_ref(), t),
            esc_hz: esc
                .iter()
                .filter_map(|c| interp_or_at(Some(c), t))
                .map(|rpm| rpm / 60.0)
                .collect(),
            rpm_hz: [
                interp_or_at(rpm[0].as_deref(), t).map(|r| r / 60.0),
                interp_or_at(rpm[1].as_deref(), t).map(|r| r / 60.0),
            ],
            logged_centres: [0, 1].map(|i| {
                let v: Vec<f64> = ftn[i]
                    .iter()
                    .filter_map(|(c, _)| c.at(t))
                    .filter(|v| *v > 0.0)
                    .collect();
                (!v.is_empty()).then_some(v)
            }),
        };
        let armed_known = !log.info().armed.is_empty();
        let air = in_air(log);
        let mut pre = Vec::new();
        let mut post = Vec::new();
        for (is_post, _, _, t0, xyz) in raw {
            let t1 = t0 + len as f64 / rate;
            let mid = (t0 + t1) / 2.0;
            let ctx = ctx_at(mid);
            // The whole window off the ground: a window across take-off or
            // touchdown carries the ground's knocks, not the motor noise.
            let flying = match &air {
                Some(air) => air.iter().any(|a| t0 >= a[0] && t1 <= a[1]),
                None => {
                    (!armed_known || (log.armed_at(t0) && log.armed_at(t1)))
                        && ctx.throttle.is_none_or(|t| t > 0.1)
                }
            };
            let w = Win {
                t: t0,
                amp: [0, 1, 2].map(|a| amplitude(&xyz[a][..len])),
                ctx,
                flying,
            };
            if is_post {
                post.push(w);
            } else {
                pre.push(w);
            }
        }
        let thin = |v: &mut Vec<Win>| {
            if v.len() > MAX_WINDOWS {
                let step = v.len() as f64 / MAX_WINDOWS as f64;
                let keep: Vec<usize> = (0..MAX_WINDOWS)
                    .map(|i| (i as f64 * step) as usize)
                    .collect();
                let mut i = 0;
                v.retain(|_| {
                    let k = keep.binary_search(&i).is_ok();
                    i += 1;
                    k
                });
            }
        };
        thin(&mut pre);
        thin(&mut post);
        let post_only = pre.is_empty();
        if post_only {
            std::mem::swap(&mut pre, &mut post);
        }
        let flight_windows = pre.iter().filter(|w| w.flying).count();
        Ok(NotchLog {
            source: Source {
                kind,
                imu,
                imus,
                rate_hz: rate,
                window: len,
                windows: pre.len(),
                flight_windows,
                post: !post.is_empty(),
                post_only,
            },
            rate,
            n: len,
            has_throttle: thr.is_some(),
            has_esc: esc.iter().any(|c| c.v.iter().any(|v| *v > 100.0)),
            pre,
            post,
            logged: FilterSet::from_params(|n| log.param(n)),
        })
    }

    pub fn source(&self) -> &Source {
        &self.source
    }

    pub fn bin_hz(&self) -> f64 {
        self.rate / self.n as f64
    }

    pub fn bins(&self) -> usize {
        self.n / 2 + 1
    }

    /// The band notches work in.
    fn band(&self) -> (f64, f64) {
        (MIN_HZ, (self.rate * NYQUIST_CUTOFF).min(500.0))
    }

    /// Windows to average: those in flight, or all of them when none were.
    fn chosen<'a>(&self, w: &'a [Win]) -> Vec<&'a Win> {
        let f: Vec<&Win> = w.iter().filter(|w| w.flying).collect();
        if f.is_empty() {
            w.iter().collect()
        } else {
            f
        }
    }

    fn average(&self, w: &[&Win], gain: impl Fn(&Win) -> Option<Vec<f64>>) -> Spectrum {
        let mut s = Spectrum::zeros(self.bins());
        if w.is_empty() {
            return s;
        }
        let mut acc = [0, 1, 2].map(|_| vec![0f64; self.bins()]);
        for win in w {
            let g = gain(win);
            for (a, acc) in acc.iter_mut().enumerate() {
                for (k, v) in acc.iter_mut().enumerate() {
                    *v += win.amp[a][k] as f64 * g.as_ref().map_or(1.0, |g| g[k]);
                }
            }
        }
        let n = w.len() as f64;
        for (dst, src) in [&mut s.x, &mut s.y, &mut s.z].into_iter().zip(acc) {
            *dst = src.iter().map(|v| (v / n) as f32).collect();
        }
        s
    }

    /// The noise before the filters, averaged over flight.
    pub fn pre(&self) -> Spectrum {
        self.average(&self.chosen(&self.pre), |_| None)
    }

    /// The noise after the filters as the log recorded it.
    pub fn post(&self) -> Option<Spectrum> {
        (!self.post.is_empty() && !self.source.post_only)
            .then(|| self.average(&self.chosen(&self.post), |_| None))
    }

    /// The noise after `set`, estimated from the pre-filter windows. With
    /// `logged`, notch centres the firmware logged are used where present.
    fn estimate_with(&self, set: &FilterSet, logged: bool) -> Spectrum {
        let (fs, bh, n) = (self.rate, self.bin_hz(), self.bins());
        self.average(&self.chosen(&self.pre), |w| {
            Some(response(set, &w.ctx, fs, bh, n, logged))
        })
    }

    /// The noise after `set`, estimated from the samples before the filters.
    pub fn estimate(&self, set: &FilterSet) -> Spectrum {
        self.estimate_with(set, false)
    }

    /// RMS over the band of a spectrum's roll+pitch, deg/s.
    pub fn rms(&self, s: &Spectrum) -> f64 {
        let (lo, hi) = self.band();
        let bh = self.bin_hz();
        let rp = s.roll_pitch();
        let sum: f64 = rp
            .iter()
            .enumerate()
            .filter(|(k, _)| {
                let f = *k as f64 * bh;
                f >= lo && f <= hi
            })
            .map(|(_, a)| a * a / 2.0)
            .sum();
        sum.sqrt()
    }

    fn points(&self) -> Vec<Point> {
        let (lo, hi) = self.band();
        self.pre
            .iter()
            .filter(|w| w.flying)
            .filter_map(|w| {
                let rp: Vec<f64> = w.amp[0]
                    .iter()
                    .zip(&w.amp[1])
                    .map(|(a, b)| (*a as f64 + *b as f64) / 2.0)
                    .collect();
                let (hz, amp, floor) = peak(&rp, self.bin_hz(), lo, hi)?;
                let on: Vec<f64> = w.ctx.esc_hz.iter().copied().filter(|h| *h > 1.0).collect();
                Some(Point {
                    t: w.t,
                    throttle: w.ctx.throttle,
                    esc_hz: (!on.is_empty()).then(|| on.iter().sum::<f64>() / on.len() as f64),
                    peak_hz: hz,
                    amp,
                    clear: amp >= floor * PROMINENCE,
                })
            })
            .collect()
    }

    /// The analysis: spectra, the main noise and a notch suggestion.
    pub fn analyze(&self) -> Analysis {
        let pre = self.pre();
        let post = self.post();
        let logged_est = self.estimate_with(&self.logged, true);
        let points = self.points();
        let mut findings = Vec::new();
        if self.source.post_only {
            findings.push(Finding::PostOnly);
        }
        if self.source.flight_windows == 0 {
            findings.push(Finding::NotFlying);
        } else if self.source.flight_windows < 8 {
            findings.push(Finding::ShortFlight {
                windows: self.source.flight_windows,
            });
        }
        let suggestion = if self.source.post_only {
            None
        } else {
            self.suggest(&pre, &points, &mut findings)
        };
        let mut suggested_est = None;
        let mut rms_suggested = None;
        if let Some(s) = &suggestion {
            let mut set = self.logged.clone();
            if set.notches.is_empty() {
                set.notches.push(NotchParams::default());
            }
            set.notches[0] = s.notch.clone();
            let est = self.estimate(&set);
            let rp_pre = pre.roll_pitch();
            // At the strongest peak, which can be a harmonic of the frequency
            // the notch is built on.
            let main = findings.iter().find_map(|f| match f {
                Finding::Peak { hz, .. } => Some(*hz),
                _ => None,
            });
            let at_hz = s.hover_hz * main.map_or(1.0, |hz| (hz / s.hover_hz).round().max(1.0));
            let at = |sp: &Spectrum| {
                let k = (at_hz / self.bin_hz()).round() as usize;
                let rp = sp.roll_pitch();
                let lo = k.saturating_sub(2);
                let hi = (k + 2).min(rp.len() - 1);
                let a: f64 = rp[lo..=hi].iter().sum();
                let b: f64 = rp_pre[lo..=hi].iter().sum();
                db(a / b.max(1e-12))
            };
            findings.push(Finding::AtPeak {
                logged_db: at(&logged_est),
                suggested_db: at(&est),
            });
            rms_suggested = Some(self.rms(&est));
            suggested_est = Some(est);
        }
        Analysis {
            source: self.source.clone(),
            bin_hz: self.bin_hz(),
            bins: self.bins(),
            rms_pre: self.rms(&pre),
            rms_logged: self.rms(&logged_est),
            rms_suggested,
            pre,
            post,
            logged: self.logged.clone(),
            logged_est,
            suggestion,
            suggested_est,
            points,
            findings,
        }
    }

    fn suggest(
        &self,
        pre: &Spectrum,
        points: &[Point],
        findings: &mut Vec<Finding>,
    ) -> Option<Suggestion> {
        let (lo, hi) = self.band();
        let bh = self.bin_hz();
        let rp = pre.roll_pitch();
        let Some((peak_hz, amp, floor)) = peak(&rp, bh, lo, hi) else {
            findings.push(Finding::NoPeak { rms: self.rms(pre) });
            return None;
        };
        if amp < floor * PROMINENCE {
            findings.push(Finding::NoPeak { rms: self.rms(pre) });
            return None;
        }
        findings.push(Finding::Peak {
            hz: peak_hz,
            db: db(amp / floor),
        });
        let clear: Vec<&Point> = points.iter().filter(|p| p.clear).collect();
        let mut thr: Vec<f64> = points
            .iter()
            .filter_map(|p| p.throttle)
            .filter(|t| *t > 0.05)
            .collect();
        let hover_thr = median(&mut thr).map(|t| round_to(t, 0.01).clamp(0.05, 1.0));

        // What the noise follows.
        let mut tracking = if self.has_throttle && hover_thr.is_some() {
            Tracking::Throttle
        } else {
            Tracking::Fixed
        };
        let mut esc_ratio = None;
        if self.has_esc {
            let mut r: Vec<f64> = clear
                .iter()
                .filter_map(|p| Some(p.peak_hz / p.esc_hz.filter(|h| *h > 1.0)?))
                .collect();
            if r.len() >= 3 {
                let m = median(&mut r).unwrap_or(0.0);
                let k = m.round();
                if (1.0..=4.0).contains(&k) && (m - k).abs() < 0.12 * k {
                    tracking = Tracking::Esc;
                    esc_ratio = Some((m, k));
                }
            }
        }
        // The strongest peak can be a harmonic of the motors (the blade pass
        // of two-blade props is twice their speed). When the motors' own
        // frequency stands clear as well, the notch is built on that one and
        // the strongest peak is its harmonic: built on the harmonic alone, the
        // suggestion left the motor frequency unfiltered and called it a
        // frame resonance.
        let mut main_harmonic = None;
        if let Some((m, k)) = esc_ratio.filter(|r| r.1 > 1.0) {
            let mut e: Vec<f64> = points.iter().filter_map(|p| p.esc_hz).collect();
            let motor = median(&mut e).filter(|h| h * 0.93 >= lo);
            let clear_at = |f: f64| {
                peak(&rp, bh, f * 0.93, f * 1.07).is_some_and(|(_, a, _)| a >= floor * PROMINENCE)
            };
            if motor.is_some_and(clear_at) {
                esc_ratio = Some((m / k, 1.0));
                main_harmonic = Some(k as u32);
            }
        }
        if tracking == Tracking::Throttle && clear.len() >= 6 {
            // Noise that doesn't move with throttle is a resonance: a fixed notch.
            let mut t: Vec<f64> = clear.iter().filter_map(|p| p.throttle).collect();
            let mut f: Vec<f64> = clear.iter().map(|p| p.peak_hz).collect();
            let tr = super::percentile(&t, 90.0).unwrap_or(0.0)
                / super::percentile(&t, 10.0).unwrap_or(1.0).max(1e-3);
            let fr = super::percentile(&f, 90.0).unwrap_or(0.0)
                / super::percentile(&f, 10.0).unwrap_or(1.0).max(1e-3);
            t.clear();
            f.clear();
            if tr > 1.3 && fr < 1.04 {
                tracking = Tracking::Fixed;
                findings.push(Finding::FixedFrequency { hz: peak_hz });
            }
        }
        if !self.has_throttle && tracking == Tracking::Fixed {
            findings.push(Finding::NoThrottle);
        }

        // The noise frequency at hover.
        let hover_hz = match (tracking, hover_thr) {
            (Tracking::Throttle, Some(h)) => {
                let mut k: Vec<f64> = clear
                    .iter()
                    .filter_map(|p| Some(p.peak_hz / p.throttle.filter(|t| *t > 0.05)?.sqrt()))
                    .collect();
                if k.len() >= 5 {
                    median(&mut k).unwrap_or(0.0) * h.sqrt()
                } else {
                    peak_hz
                }
            }
            (Tracking::Esc, _) => {
                let mut e: Vec<f64> = points.iter().filter_map(|p| p.esc_hz).collect();
                let k = esc_ratio.map_or(1.0, |r| r.1);
                median(&mut e).map_or(peak_hz, |h| h * k)
            }
            _ => peak_hz,
        };

        // Harmonics of the noise that stand clear of the floor.
        // Built on the motor frequency below the strongest peak (k x), the
        // search still reaches as far as it did from that peak: 4k x.
        let top = main_harmonic.map_or(4, |k| (4 * k).min(8));
        let mut harmonics = vec![1];
        for n in 2..=top {
            let f = hover_hz * n as f64;
            if f * 1.07 > hi {
                break;
            }
            if let Some((hz, a, _)) = peak(&rp, bh, f * 0.93, f * 1.07) {
                if a >= floor * PROMINENCE {
                    harmonics.push(n);
                    findings.push(Finding::Harmonic { n, hz });
                }
            }
        }
        // The strongest peak itself, when the notch is built on the motor
        // frequency below it (it may sit too close to the band's end to be searched).
        if let Some(n) = main_harmonic.filter(|n| !harmonics.contains(n)) {
            let f = hover_hz * n as f64;
            harmonics.push(n);
            harmonics.sort_unstable();
            findings.push(Finding::Harmonic {
                n,
                hz: peak(&rp, bh, f * 0.93, (f * 1.07).min(hi)).map_or(f, |p| p.0),
            });
        }
        // A clear peak that isn't one of those (frame resonance, a second rotor speed).
        let mut masked = rp.clone();
        for (k, v) in masked.iter_mut().enumerate() {
            let f = k as f64 * bh;
            let r = f / hover_hz;
            let n = r.round();
            if n >= 1.0 && (r - n).abs() < 0.12 * n.max(1.0) {
                *v = floor;
            }
        }
        if let Some((hz, a, _)) = peak(&masked, bh, lo, hi) {
            if a >= floor * PROMINENCE * 1.5 && a >= amp * 0.3 {
                findings.push(Finding::OtherPeak {
                    hz,
                    db: db(a / floor),
                });
            }
        }

        let mut n = NotchParams {
            enable: true,
            att: 40.0,
            opts: self.logged.notches.first().map_or(0, |p| p.opts),
            fm_rat: self.logged.notches.first().map_or(1.0, |p| p.fm_rat),
            ..NotchParams::default()
        };
        // Bits for the harmonics, relative to what the notch tracks.
        let mut bits = 0u32;
        match tracking {
            Tracking::Esc => {
                let (ratio, k) = esc_ratio.unwrap_or((1.0, 1.0));
                findings.push(Finding::EscMatch { ratio });
                let esc_hover = hover_hz / k;
                for h in &harmonics {
                    let m = (h * k as u32).min(8);
                    bits |= 1 << (m - 1);
                }
                n.mode = mode::ESC;
                n.reference = 1.0;
                // The notch follows the motors; FREQ is the floor it stops at.
                n.freq = round_to(esc_hover * 0.8, 1.0);
            }
            Tracking::Throttle => {
                for h in &harmonics {
                    bits |= 1 << (h - 1);
                }
                n.mode = mode::THROTTLE;
                n.reference = hover_thr.unwrap_or(0.35);
                n.freq = round_to(hover_hz, 1.0);
            }
            Tracking::Fixed => {
                for h in &harmonics {
                    bits |= 1 << (h - 1);
                }
                n.mode = mode::FIXED;
                n.reference = self.logged.notches.first().map_or(0.0, |p| p.reference);
                n.freq = round_to(hover_hz, 1.0);
            }
        }
        n.freq = n.freq.clamp(10.0, 495.0);
        n.bw = round_to(n.freq / 2.0, 1.0).clamp(5.0, 250.0);
        n.hmncs = bits.max(1);
        let p = PREFIXES[0];
        let params = vec![
            (format!("{p}ENABLE"), 1.0),
            (format!("{p}MODE"), n.mode as f64),
            (format!("{p}FREQ"), n.freq),
            (format!("{p}BW"), n.bw),
            (format!("{p}ATT"), n.att),
            (format!("{p}REF"), n.reference),
            (format!("{p}HMNCS"), n.hmncs as f64),
        ];
        Some(Suggestion {
            tracking,
            notch: n,
            hover_hz,
            hover_throttle: hover_thr,
            harmonics,
            params,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fft_finds_a_sine() {
        let fs = 1000.0;
        let s: Vec<f64> = (0..1024)
            .map(|i| 3.0 * (2.0 * PI * 125.0 * i as f64 / fs).sin() + 0.5)
            .collect();
        let a = amplitude(&s);
        let bh = fs / 1024.0;
        let k = (0..a.len()).max_by(|&i, &j| a[i].total_cmp(&a[j])).unwrap();
        assert!((k as f64 * bh - 125.0).abs() < bh, "{}", k as f64 * bh);
        // Hann window: the amplitude reads back within a few percent (125 Hz
        // sits on a bin edge here, the worst case is about -1.4 dB).
        let pk = a[k] as f64;
        assert!((2.4..=3.05).contains(&pk), "{pk}");
        assert!(a[0] < 0.01, "the mean is removed");
    }

    #[test]
    fn notch_is_deepest_at_its_centre() {
        let fs = 1000.0;
        let (a, q) = notch_a_q(100.0, 50.0, 40.0);
        let g = notch_gain(100.0, a, q, fs, 100.0);
        assert!((db(g) + 40.0).abs() < 0.5, "{}", db(g));
        // Far away it passes.
        assert!(notch_gain(100.0, a, q, fs, 20.0) > 0.9);
        assert!(notch_gain(100.0, a, q, fs, 300.0) > 0.9);
        // At the bandwidth edge, part of the way down.
        let e = db(notch_gain(100.0, a, q, fs, 75.0));
        assert!(e < -2.0 && e > -40.0, "{e}");
    }

    #[test]
    fn lowpass_is_3db_down_at_cutoff() {
        let g = lowpass_gain(20.0, 1000.0, 20.0);
        assert!((db(g) + 3.01).abs() < 0.1, "{}", db(g));
        assert!((lowpass_gain(20.0, 1000.0, 0.0) - 1.0).abs() < 1e-9);
        // Second order: about 40 dB per decade.
        let d = db(lowpass_gain(20.0, 1000.0, 200.0));
        assert!(d < -36.0 && d > -44.0, "{d}");
    }

    /// As AP_Vehicle::update_dynamic_notch does it.
    #[test]
    fn reference_scales_the_average_only_and_zero_stops_tracking() {
        let ctx = Ctx {
            throttle: Some(0.5),
            esc_hz: vec![90.0, 0.0, 110.0],
            rpm_hz: [Some(50.0), None],
            ..Default::default()
        };
        let at = |mode: u8, reference: f64, opts: u32| {
            let p = NotchParams {
                enable: true,
                mode,
                reference,
                opts,
                ..Default::default()
            };
            centres(&p, &ctx, 0, false)
        };
        assert_eq!(at(mode::ESC, 1.5, 0), [150.0]);
        assert_eq!(at(mode::ESC, 1.5, opts::MULTI_SOURCE), [90.0, 110.0]);
        for m in [mode::THROTTLE, mode::RPM, mode::ESC] {
            assert_eq!(at(m, 0.0, 0), [80.0], "mode {m}");
        }
        assert_eq!(at(mode::ESC, 0.0, opts::MULTI_SOURCE), [80.0]);
    }

    /// A log of `windows` hover windows with ESC telemetry at `motor` Hz and
    /// noise peaks of the given amplitudes at multiples of it.
    fn esc_log(motor: f64, peaks: &[(f64, f32)], windows: usize) -> NotchLog {
        let (rate, n) = (1000.0, 1024usize);
        let bin_hz = rate / n as f64;
        let mut amp = vec![0.001f32; n / 2 + 1];
        for (mult, a) in peaks {
            let k = (motor * mult / bin_hz).round() as usize;
            amp[k - 1] = a * 0.4;
            amp[k] = *a;
            amp[k + 1] = a * 0.4;
        }
        let win = |i: usize| Win {
            t: i as f64,
            amp: [amp.clone(), amp.clone(), vec![0.001; n / 2 + 1]],
            ctx: Ctx {
                throttle: Some(0.3),
                esc_hz: vec![motor; 4],
                ..Default::default()
            },
            flying: true,
        };
        NotchLog {
            source: Source {
                kind: SourceKind::Batch,
                imu: 0,
                imus: vec![0],
                rate_hz: rate,
                window: n,
                windows,
                flight_windows: windows,
                post: false,
                post_only: false,
            },
            rate,
            n,
            pre: (0..windows).map(win).collect(),
            post: Vec::new(),
            logged: FilterSet::default(),
            has_throttle: true,
            has_esc: true,
        }
    }

    #[test]
    fn a_stronger_second_harmonic_keeps_the_notch_on_the_motor_frequency() {
        // Twice the motor speed is the stronger peak, the motor speed itself is clear too.
        let a = esc_log(150.0, &[(1.0, 0.5), (2.0, 1.0)], 20).analyze();
        let s = a.suggestion.expect("a suggestion");
        assert_eq!(s.tracking, Tracking::Esc);
        assert_eq!(
            s.notch.hmncs, 0b11,
            "motor frequency and its second harmonic"
        );
        assert_eq!(s.harmonics, [1, 2]);
        assert!((s.hover_hz - 150.0).abs() < 1.0, "{}", s.hover_hz);
        assert_eq!(s.notch.freq, 120.0);
        assert!(
            !a.findings
                .iter()
                .any(|f| matches!(f, Finding::OtherPeak { .. })),
            "the motor frequency is no frame resonance: {:?}",
            a.findings
        );
        assert!(a
            .findings
            .iter()
            .any(|f| matches!(f, Finding::EscMatch { ratio } if (ratio - 1.0).abs() < 0.02)));
        // The suggestion takes both peaks down.
        let (pre, est) = (a.rms_pre, a.rms_suggested.unwrap());
        assert!(est < pre * 0.2, "{pre} -> {est}");

        // Nothing at the motor speed itself: the notch stays on the harmonic alone.
        let a = esc_log(150.0, &[(2.0, 1.0)], 20).analyze();
        let s = a.suggestion.expect("a suggestion");
        assert_eq!(s.notch.hmncs, 0b10);
        assert_eq!(s.harmonics, [1]);
        assert!((s.hover_hz - 300.0).abs() < 1.0, "{}", s.hover_hz);

        // The motor speed is the stronger one: as before.
        let a = esc_log(150.0, &[(1.0, 1.0), (2.0, 0.5)], 20).analyze();
        assert_eq!(a.suggestion.expect("a suggestion").notch.hmncs, 0b11);
    }

    #[test]
    fn harmonics_above_the_strongest_one_stay_in_the_suggestion() {
        // Blade pass at twice a slow motor, with its 3rd and 4th harmonic (6x and 8x the motor).
        let peaks = [(1.0, 0.5), (2.0, 1.0), (6.0, 0.3), (8.0, 0.3)];
        let a = esc_log(50.0, &peaks, 20).analyze();
        let s = a.suggestion.expect("a suggestion");
        assert_eq!(s.harmonics, [1, 2, 6, 8]);
        assert_eq!(s.notch.hmncs, 0b1010_0011);
        // Without the motor frequency itself they were found from the blade pass: still so.
        let a = esc_log(50.0, &peaks[1..], 20).analyze();
        let s = a.suggestion.expect("a suggestion");
        assert_eq!(s.harmonics, [1, 3, 4]);
        assert_eq!(s.notch.hmncs, 0b1010_0010);

        // Three-blade props: the third harmonic is the stronger one.
        let a = esc_log(50.0, &[(1.0, 0.5), (3.0, 1.0)], 20).analyze();
        let s = a.suggestion.expect("a suggestion");
        assert_eq!(
            (s.harmonics.as_slice(), s.notch.hmncs),
            ([1, 3].as_slice(), 0b101)
        );
        // The filters are judged at the strongest peak, as the page says.
        let at = a.findings.iter().find_map(|f| match f {
            Finding::AtPeak { suggested_db, .. } => Some(*suggested_db),
            _ => None,
        });
        assert!(at.is_some_and(|db| db < -20.0), "{at:?}");

        // A motor frequency below the band a notch works in can't carry the notch.
        let a = esc_log(21.0, &[(1.0, 0.5), (2.0, 1.0)], 20).analyze();
        let s = a.suggestion.expect("a suggestion");
        assert_eq!(s.notch.hmncs, 0b10);
        assert!((s.hover_hz - 42.0).abs() < 1.0, "{}", s.hover_hz);
    }

    #[test]
    fn throttle_notch_moves_with_throttle() {
        let p = NotchParams {
            enable: true,
            mode: mode::THROTTLE,
            freq: 100.0,
            bw: 50.0,
            reference: 0.25,
            hmncs: 3,
            ..NotchParams::default()
        };
        let ctx = Ctx {
            throttle: Some(1.0),
            ..Default::default()
        };
        let c = centres(&p, &ctx, 0, false);
        assert!((c[0] - 200.0).abs() < 1e-9);
        let f = notch_filters(&p, &c, 2000.0);
        let fc: Vec<f64> = f.iter().map(|x| x.0).collect();
        assert_eq!(fc, vec![200.0, 400.0]);
        // Below hover the notch stops at FREQ, fading as it goes lower.
        let low = Ctx {
            throttle: Some(0.0625),
            ..Default::default()
        };
        let f = notch_filters(&p, &centres(&p, &low, 0, false), 2000.0);
        assert_eq!(f[0].0, 100.0);
        assert!(f[0].1 > notch_a_q(100.0, 50.0, 40.0).0, "fades out");
        // Double notch: two filters around each centre.
        let d = NotchParams {
            opts: opts::DOUBLE,
            hmncs: 1,
            ..p.clone()
        };
        assert_eq!(notch_filters(&d, &[100.0], 2000.0).len(), 2);
        // Above Nyquist (0.48 fs) a harmonic is left out.
        assert_eq!(notch_filters(&p, &[300.0], 1000.0).len(), 1);
    }
}
