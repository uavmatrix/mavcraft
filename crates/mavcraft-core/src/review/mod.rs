//! Review of onboard flight logs: ArduPilot DataFlash (`.bin`) and PX4 ULog
//! (`.ulg`). Opening a log reads it into memory and indexes every message in
//! one pass; a field is only decoded when someone asks for it (a graph, a
//! check), and then kept, so a 100+ MB log opens in well under a second and
//! graphs stay smooth.
//!
//! - [`ReviewLog`]: open a log, list its messages and fields, get a field as
//!   time/value columns, or a decimated slice of one for a graph.
//! - [`analysis`]: the automatic report (vibration, compass, power, GPS, EKF,
//!   motors, errors) with PASS/WARN/FAIL per check.
//! - [`export`]: KML and GPX of the flight path.
//! - [`geotag`]: match photos to camera triggers (or a clock offset) and
//!   write the position into their EXIF.

pub mod analysis;
pub mod dataflash;
pub mod digest;
pub mod exif;
pub mod export;
pub mod formula;
pub mod geotag;
pub mod notch;
pub mod params;
pub mod tlog;
pub mod ulog;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::autopilot::VehicleClass;

/// Which kind of log this is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    DataFlash,
    ULog,
    Tlog,
}

#[derive(Debug, thiserror::Error, Serialize)]
#[serde(tag = "code", content = "detail", rename_all = "snake_case")]
pub enum ReviewError {
    #[error("could not read the log: {0}")]
    Io(String),
    #[error("not a DataFlash (.bin), ULog (.ulg) or telemetry (.tlog) file")]
    UnknownFormat,
    #[error("the log has no readable messages")]
    Empty,
}

/// One field of a message, as listed in the field picker.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FieldInfo {
    pub name: String,
    /// Unit label from the log, when it has one ("m", "V", "deg/s"...).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
}

/// A message (one instance of it) in the log.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct MsgInfo {
    /// What to ask for: `GPS[0]`, `ATT`, `vehicle_status`, `sensor_accel[1]`.
    pub key: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance: Option<u32>,
    pub fields: Vec<FieldInfo>,
    pub count: usize,
    /// Average rate over the time the message was logged.
    pub rate_hz: f64,
}

/// Something that happened, for the timeline and the event list.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    Armed {
        t: f64,
    },
    Disarmed {
        t: f64,
    },
    /// An ArduPilot ERR: subsystem and code (code 0 means it cleared).
    Error {
        t: f64,
        subsys: u32,
        code: u32,
    },
    /// An ArduPilot EV event id.
    Event {
        t: f64,
        id: u32,
    },
    /// A text message; `level` is the MAVLink severity (0 emergency .. 7 debug).
    Text {
        t: f64,
        level: u8,
        text: String,
    },
}

impl Event {
    pub fn t(&self) -> f64 {
        match self {
            Event::Armed { t }
            | Event::Disarmed { t }
            | Event::Error { t, .. }
            | Event::Event { t, .. }
            | Event::Text { t, .. } => *t,
        }
    }
}

/// A stretch of the log in one flight mode.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ModeSpan {
    pub t0: f64,
    pub t1: f64,
    /// Machine name (`LOITER`, `POSCTL`); the UI translates it like the live mode.
    pub name: String,
}

/// Headline numbers for the log.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Stats {
    pub flight_time_s: f64,
    pub distance_m: f64,
    pub max_alt_m: f64,
    pub max_speed_ms: f64,
}

/// Everything the UI shows when a log opens.
#[derive(Debug, Clone, Serialize)]
pub struct LogInfo {
    pub path: String,
    pub name: String,
    pub format: Format,
    pub size: u64,
    /// "ArduCopter V4.5.7 (abc123)" or "PX4 v1.15.0".
    pub firmware: String,
    pub vehicle: VehicleClass,
    pub duration_s: f64,
    /// UTC of the log's t=0 in microseconds, when the log has GPS time.
    pub start_utc_us: Option<u64>,
    pub messages: Vec<MsgInfo>,
    pub modes: Vec<ModeSpan>,
    pub events: Vec<Event>,
    /// Armed stretches as `[t0, t1]`.
    pub armed: Vec<[f64; 2]>,
    pub params: usize,
    /// Outputs that drive a motor, counted from 1, lift motors first. Empty
    /// when the log doesn't say which do.
    pub motors: Vec<usize>,
    pub stats: Stats,
}

/// A field as two columns: time (s from the log start) and value.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Column {
    pub t: Vec<f64>,
    pub v: Vec<f64>,
}

impl Column {
    /// The value at time `t` (the last sample at or before it).
    pub fn at(&self, t: f64) -> Option<f64> {
        let i = self.t.partition_point(|&x| x <= t);
        if i == 0 {
            None
        } else {
            Some(self.v[i - 1])
        }
    }

    /// Linear interpolation at `t`, None outside the column.
    pub fn interp(&self, t: f64) -> Option<f64> {
        let i = self.t.partition_point(|&x| x < t);
        if i == 0 {
            return (self.t.first() == Some(&t)).then(|| self.v[0]);
        }
        if i >= self.t.len() {
            return None;
        }
        let (t0, t1) = (self.t[i - 1], self.t[i]);
        let (v0, v1) = (self.v[i - 1], self.v[i]);
        if t1 <= t0 {
            return Some(v1);
        }
        Some(v0 + (v1 - v0) * (t - t0) / (t1 - t0))
    }

    /// Samples within `[t0, t1]`.
    pub fn slice(&self, t0: f64, t1: f64) -> (&[f64], &[f64]) {
        let a = self.t.partition_point(|&x| x < t0);
        let b = self.t.partition_point(|&x| x <= t1);
        (&self.t[a..b], &self.v[a..b])
    }
}

/// What a field did between two moments: the graph's measure tool.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct Measure {
    /// Samples with a value between the two moments.
    pub n: usize,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub mean: Option<f64>,
    /// The value at the first and at the second moment.
    pub a: Option<f64>,
    pub b: Option<f64>,
}

/// A field's values at `t0` and `t1`, and its lowest, highest and average
/// between them, from every sample.
pub fn measure(col: &Column, t0: f64, t1: f64) -> Measure {
    let at = |t: f64| col.at(t).filter(|v| v.is_finite());
    let mut n = 0;
    let (mut lo, mut hi, mut mean) = (f64::INFINITY, f64::NEG_INFINITY, 0.0);
    for &v in col.slice(t0, t1).1.iter().filter(|v| v.is_finite()) {
        n += 1;
        lo = lo.min(v);
        hi = hi.max(v);
        mean += (v - mean) / n as f64;
    }
    let some = |v: f64| (n > 0).then_some(v);
    Measure {
        n,
        min: some(lo),
        max: some(hi),
        mean: some(mean),
        a: at(t0),
        b: at(t1),
    }
}

/// A field ready to draw: at most about `max_points` samples, keeping each
/// bucket's first, min, max and last so spikes never vanish when zoomed out.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Decimated {
    pub t: Vec<f64>,
    pub v: Vec<f64>,
    /// Samples in the range before decimation.
    pub raw: usize,
}

/// Min/max decimation of `[t0, t1]` into `buckets` buckets.
pub fn decimate(col: &Column, t0: f64, t1: f64, max_points: usize) -> Decimated {
    let (ts, vs) = col.slice(t0, t1);
    // One sample either side, so the line runs to the edges of the view.
    let a = col.t.partition_point(|&x| x < t0);
    let pre = a.checked_sub(1);
    let post = (a + ts.len() < col.t.len()).then_some(a + ts.len());
    let mut out = Decimated {
        raw: ts.len(),
        ..Default::default()
    };
    let push = |o: &mut Decimated, i: usize| {
        o.t.push(col.t[i]);
        o.v.push(col.v[i]);
    };
    if let Some(i) = pre {
        push(&mut out, i);
    }
    let buckets = (max_points / 4).max(1);
    if ts.len() <= max_points.max(4) {
        out.t.extend_from_slice(ts);
        out.v.extend_from_slice(vs);
    } else {
        let span = (t1 - t0).max(f64::EPSILON);
        let mut i = 0;
        while i < ts.len() {
            let b = (((ts[i] - t0) / span) * buckets as f64) as usize;
            let mut j = i;
            let (mut lo, mut hi) = (i, i);
            while j < ts.len() && ((((ts[j] - t0) / span) * buckets as f64) as usize) == b {
                if vs[j] < vs[lo] || vs[lo].is_nan() {
                    lo = j;
                }
                if vs[j] > vs[hi] || vs[hi].is_nan() {
                    hi = j;
                }
                j += 1;
            }
            let mut idx = [i, lo, hi, j - 1];
            idx.sort_unstable();
            let mut last = usize::MAX;
            for k in idx {
                if k != last {
                    out.t.push(ts[k]);
                    out.v.push(vs[k]);
                    last = k;
                }
            }
            i = j;
        }
    }
    if let Some(i) = post {
        push(&mut out, i);
    }
    out
}

/// The flight path, for the map and for KML/GPX.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Track {
    pub t: Vec<f64>,
    pub lat: Vec<f64>,
    pub lon: Vec<f64>,
    /// Altitude above mean sea level, m.
    pub alt: Vec<f64>,
}

impl Track {
    pub fn len(&self) -> usize {
        self.t.len()
    }
    pub fn is_empty(&self) -> bool {
        self.t.is_empty()
    }

    /// Interpolated position at `t`, None outside the track.
    pub fn at(&self, t: f64) -> Option<(f64, f64, f64)> {
        if self.t.is_empty() || t < self.t[0] || t > *self.t.last()? {
            return None;
        }
        let i = self.t.partition_point(|&x| x < t);
        if i == 0 {
            return Some((self.lat[0], self.lon[0], self.alt[0]));
        }
        let (t0, t1) = (self.t[i - 1], self.t[i]);
        let f = if t1 > t0 { (t - t0) / (t1 - t0) } else { 1.0 };
        let l = |v: &[f64]| v[i - 1] + (v[i] - v[i - 1]) * f;
        Some((l(&self.lat), l(&self.lon), l(&self.alt)))
    }

    /// [`Track::at`], but None in a hole in the track of more than `gap` seconds:
    /// nobody knows where the vehicle was there.
    pub fn at_within(&self, t: f64, gap: f64) -> Option<(f64, f64, f64)> {
        let i = self.t.partition_point(|&x| x < t);
        if i > 0 && i < self.t.len() && self.t[i] - self.t[i - 1] > gap {
            return None;
        }
        self.at(t)
    }

    /// At most `max` points, evenly spread over the samples.
    pub fn thin(&self, max: usize) -> Track {
        if self.len() <= max || max < 2 {
            return self.clone();
        }
        let step = self.len() as f64 / (max - 1) as f64;
        let mut out = Track::default();
        let mut k = 0.0;
        while (k as usize) < self.len() {
            let i = k as usize;
            out.t.push(self.t[i]);
            out.lat.push(self.lat[i]);
            out.lon.push(self.lon[i]);
            out.alt.push(self.alt[i]);
            k += step;
        }
        let last = self.len() - 1;
        if out.t.last() != Some(&self.t[last]) {
            out.t.push(self.t[last]);
            out.lat.push(self.lat[last]);
            out.lon.push(self.lon[last]);
            out.alt.push(self.alt[last]);
        }
        out
    }
}

/// The longest hole in the track (s) a camera shot without a position is placed in.
const SHOT_GAP_S: f64 = 10.0;

/// A camera shot the vehicle logged.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Trigger {
    pub t: f64,
    pub lat: f64,
    pub lon: f64,
    pub alt: f64,
    /// Heading in degrees, when logged.
    pub yaw: Option<f64>,
}

impl Trigger {
    /// Whether the shot has a place on the map. 0, 0 is what vehicles and
    /// cameras send when they don't know where they are.
    pub fn has_position(&self) -> bool {
        self.lat != 0.0 || self.lon != 0.0
    }
}

pub(crate) enum Inner {
    Df(dataflash::DataFlash),
    Ul(ulog::ULog),
    Tl(Box<tlog::TlogLog>),
}

/// An opened log.
pub struct ReviewLog {
    pub(crate) data: Vec<u8>,
    pub(crate) inner: Inner,
    info: LogInfo,
    track: Track,
    cache: Mutex<HashMap<(String, String), Arc<Column>>>,
}

/// Great-circle distance in metres.
pub fn haversine(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let r = 6_371_000.0;
    let (p1, p2) = (lat1.to_radians(), lat2.to_radians());
    let dp = p2 - p1;
    let dl = (lon2 - lon1).to_radians();
    let a = (dp / 2.0).sin().powi(2) + p1.cos() * p2.cos() * (dl / 2.0).sin().powi(2);
    2.0 * r * a.sqrt().asin()
}

impl ReviewLog {
    pub fn open(path: &Path) -> Result<Self, ReviewError> {
        let data = std::fs::read(path).map_err(|e| ReviewError::Io(e.to_string()))?;
        Self::from_bytes(path.to_path_buf(), data)
    }

    pub fn from_bytes(path: PathBuf, data: Vec<u8>) -> Result<Self, ReviewError> {
        let inner = if data.starts_with(ulog::MAGIC) {
            Inner::Ul(ulog::ULog::index(&data)?)
        } else if dataflash::looks_like(&data) {
            Inner::Df(dataflash::DataFlash::index(&data)?)
        } else if tlog::looks_like(&data) {
            // The tlog keeps its own copy of the bytes.
            let size = data.len() as u64;
            let t = tlog::TlogLog::index(data)?;
            return Self::finish(path, Vec::new(), Inner::Tl(Box::new(t)), size);
        } else {
            return Err(ReviewError::UnknownFormat);
        };
        let size = data.len() as u64;
        Self::finish(path, data, inner, size)
    }

    fn finish(path: PathBuf, data: Vec<u8>, inner: Inner, size: u64) -> Result<Self, ReviewError> {
        let mut log = ReviewLog {
            info: LogInfo {
                path: path.to_string_lossy().into_owned(),
                name: path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                format: match inner {
                    Inner::Df(_) => Format::DataFlash,
                    Inner::Ul(_) => Format::ULog,
                    Inner::Tl(_) => Format::Tlog,
                },
                size,
                firmware: String::new(),
                vehicle: VehicleClass::Other,
                duration_s: 0.0,
                start_utc_us: None,
                messages: Vec::new(),
                modes: Vec::new(),
                events: Vec::new(),
                armed: Vec::new(),
                params: 0,
                motors: Vec::new(),
                stats: Stats::default(),
            },
            data,
            inner,
            track: Track::default(),
            cache: Mutex::new(HashMap::new()),
        };
        log.info.messages = match &log.inner {
            Inner::Df(d) => d.messages(&log.data),
            Inner::Ul(u) => u.messages(),
            Inner::Tl(t) => t.messages(),
        };
        if log.info.messages.is_empty() {
            return Err(ReviewError::Empty);
        }
        log.summarise();
        Ok(log)
    }

    fn summarise(&mut self) {
        let (firmware, vehicle, duration) = match &self.inner {
            Inner::Df(d) => (
                d.firmware(&self.data),
                d.vehicle(&self.data),
                d.duration_s(),
            ),
            Inner::Ul(u) => (u.firmware(), u.vehicle(&self.data), u.duration_s()),
            Inner::Tl(t) => (t.firmware(), t.vehicle(), t.duration_s()),
        };
        // A parameter set again in the log is still one parameter.
        let params = self
            .params()
            .iter()
            .map(|p| p.0.as_str())
            .collect::<std::collections::HashSet<_>>()
            .len();
        self.info.firmware = firmware;
        self.info.vehicle = vehicle;
        self.info.duration_s = duration;
        self.info.params = params;
        let (events, modes, armed) = match &self.inner {
            Inner::Df(d) => d.timeline(&self.data, vehicle),
            Inner::Ul(u) => u.timeline(self),
            Inner::Tl(t) => t.timeline(),
        };
        self.info.events = events;
        self.info.modes = modes;
        self.info.armed = armed;
        self.info.start_utc_us = match &self.inner {
            Inner::Df(_) => dataflash::utc_start(self),
            Inner::Ul(_) => ulog::utc_start(self),
            Inner::Tl(t) => t.start_utc_us(),
        };
        self.track = match &self.inner {
            Inner::Df(_) => dataflash::track(self),
            Inner::Ul(_) => ulog::track(self),
            Inner::Tl(t) => t.track(),
        };
        self.info.stats = self.stats();
        self.info.motors = analysis::motor_outputs(self);
    }

    fn stats(&self) -> Stats {
        let tr = &self.track;
        let mut s = Stats {
            flight_time_s: self.info.armed.iter().map(|a| a[1] - a[0]).sum(),
            ..Default::default()
        };
        let in_air = |t: f64| self.info.armed.is_empty() || self.armed_at(t);
        // Measured in steps of at least 0.1 s, however often the positions
        // come. A telemetry log has the times they arrived, and a radio link
        // delivers them in bursts: over a millisecond any move looks like a
        // jump.
        let mut from = 0;
        for i in 1..tr.len() {
            if !in_air(tr.t[i]) {
                from = i;
                continue;
            }
            let dt = tr.t[i] - tr.t[from];
            if (0.0..0.1).contains(&dt) {
                continue;
            }
            let d = haversine(tr.lat[from], tr.lon[from], tr.lat[i], tr.lon[i]);
            from = i;
            // A jump faster than any drone is a GPS glitch, not distance.
            if dt > 0.0 && d / dt < 150.0 {
                s.distance_m += d;
                s.max_speed_ms = s.max_speed_ms.max(d / dt);
            }
        }
        // For the same reason, the speed the vehicle said it had goes first.
        if let Inner::Tl(t) = &self.inner {
            if let Some(v) = t.top_speed(in_air) {
                s.max_speed_ms = v;
            }
        }
        // Height above the take-off point, not MSL: every flight from where
        // it armed, and nothing from before or after. A log can start long
        // before that, before the vehicle knows its height.
        let whole = [[f64::NEG_INFINITY, f64::INFINITY]];
        let flights = if self.info.armed.is_empty() {
            &whole[..]
        } else {
            &self.info.armed
        };
        for f in flights {
            // The position before arming is still on the ground; the first
            // one after it may not be.
            let from = tr.t.partition_point(|&t| t <= f[0]).saturating_sub(1);
            let to = tr.t.partition_point(|&t| t <= f[1]).max(from);
            let alt = &tr.alt[from..to];
            if let Some(&a0) = alt.first() {
                s.max_alt_m = alt.iter().map(|a| a - a0).fold(s.max_alt_m, f64::max);
            }
        }
        s
    }

    pub fn info(&self) -> &LogInfo {
        &self.info
    }

    pub fn track(&self) -> &Track {
        &self.track
    }

    /// Whether the vehicle was armed at `t`.
    pub fn armed_at(&self, t: f64) -> bool {
        self.info.armed.iter().any(|a| t >= a[0] && t <= a[1])
    }

    /// Parameters as (name, value), the last value each one had.
    pub fn params(&self) -> Vec<(String, f64)> {
        match &self.inner {
            Inner::Df(d) => d.params(&self.data),
            Inner::Ul(u) => u.params(),
            Inner::Tl(t) => t.params(),
        }
    }

    /// An ArduPilot log's values of a parameter over time: where it started
    /// and each change. Empty for other logs.
    pub(crate) fn param_history(&self, name: &str) -> Vec<(f64, f64)> {
        match &self.inner {
            Inner::Df(d) => d.param_history(&self.data, name),
            _ => Vec::new(),
        }
    }

    pub fn param(&self, name: &str) -> Option<f64> {
        self.params()
            .into_iter()
            .rev()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v)
    }

    pub fn has(&self, key: &str) -> bool {
        self.info.messages.iter().any(|m| m.key == key)
    }

    /// The key of message `name` instance `instance` (0 also finds a message
    /// without instances).
    pub fn key(&self, name: &str, instance: u32) -> Option<String> {
        self.info
            .messages
            .iter()
            .find(|m| m.name == name && m.instance.unwrap_or(0) == instance)
            .map(|m| m.key.clone())
    }

    /// Keys of every instance of message `name`.
    pub fn keys(&self, name: &str) -> Vec<String> {
        self.info
            .messages
            .iter()
            .filter(|m| m.name == name)
            .map(|m| m.key.clone())
            .collect()
    }

    pub fn fields(&self, key: &str) -> Vec<String> {
        self.info
            .messages
            .iter()
            .find(|m| m.key == key)
            .map(|m| m.fields.iter().map(|f| f.name.clone()).collect())
            .unwrap_or_default()
    }

    /// A field as columns, decoded on first use and kept.
    pub fn column(&self, key: &str, field: &str) -> Option<Arc<Column>> {
        let k = (key.to_string(), field.to_string());
        if let Some(c) = self.cache.lock().ok()?.get(&k) {
            return Some(c.clone());
        }
        let col = match &self.inner {
            // A calculated graph: the "field" is its formula.
            _ if key == formula::CALC_KEY => self.formula(field).ok()?,
            Inner::Df(d) => d.column(&self.data, key, field)?,
            Inner::Ul(u) => u.column(&self.data, key, field)?,
            Inner::Tl(t) => t.column(key, field)?,
        };
        let col = Arc::new(col);
        self.cache.lock().ok()?.insert(k, col.clone());
        Some(col)
    }

    /// Shorthand for the first instance of `name`.
    pub fn col(&self, name: &str, field: &str) -> Option<Arc<Column>> {
        self.column(&self.key(name, 0)?, field)
    }

    /// A field for a graph: the samples in `[t0, t1]`, decimated.
    pub fn series(
        &self,
        key: &str,
        field: &str,
        t0: f64,
        t1: f64,
        max_points: usize,
    ) -> Option<Decimated> {
        Some(decimate(
            &*self.column(key, field)?,
            t0,
            t1,
            max_points.clamp(16, 20_000),
        ))
    }

    /// A field at `t0` and `t1`, and what it did between them.
    pub fn measure(&self, key: &str, field: &str, t0: f64, t1: f64) -> Option<Measure> {
        Some(measure(&*self.column(key, field)?, t0, t1))
    }

    /// Camera shots the log recorded (ArduPilot CAM/TRIG, PX4 camera_capture).
    ///
    /// A shot logged without a position (ArduPilot before its first position,
    /// a MAVLink camera without a GPS) says 0, 0. It gets the vehicle's place
    /// on the track, or stays without one ([`Trigger::has_position`]): it is
    /// still a shot, so the photos after it keep their number.
    pub fn triggers(&self) -> Vec<Trigger> {
        let mut out = match &self.inner {
            Inner::Df(_) => dataflash::triggers(self),
            Inner::Ul(_) => ulog::triggers(self),
            Inner::Tl(t) => t.triggers(),
        };
        for tr in out.iter_mut().filter(|tr| !tr.has_position()) {
            if let Some((lat, lon, alt)) = self.track.at_within(tr.t, SHOT_GAP_S) {
                (tr.lat, tr.lon, tr.alt) = (lat, lon, alt);
            }
        }
        out
    }

    /// UTC (µs) at log time `t`, when the log has GPS time.
    pub fn utc_at(&self, t: f64) -> Option<u64> {
        let s = self.info.start_utc_us? as f64 + t * 1e6;
        (s > 0.0).then_some(s as u64)
    }

    /// Log time of UTC `us`.
    pub fn t_of_utc(&self, us: u64) -> Option<f64> {
        Some((us as f64 - self.info.start_utc_us? as f64) / 1e6)
    }
}

/// What the Logs page shows for a log without opening it in Review.
#[derive(Debug, Clone, Serialize)]
pub struct LogSummary {
    pub format: Format,
    pub firmware: String,
    pub vehicle: VehicleClass,
    pub duration_s: f64,
    /// Time armed.
    pub flight_s: f64,
    pub start_utc_us: Option<u64>,
    pub distance_m: f64,
    pub max_alt_m: f64,
    /// The path as `[lat, lon]`, at most ~150 points, for a thumbnail.
    pub track: Vec<[f64; 2]>,
    pub report: analysis::Status,
    /// Worst check, when the report isn't a pass: its id (`vibration`).
    pub worst: Option<&'static str>,
}

/// Open a log and sum it up. Reads the whole file: call off the UI thread.
pub fn summary(path: &Path) -> Result<LogSummary, ReviewError> {
    let log = ReviewLog::open(path)?;
    let info = log.info();
    let tr = log.track().thin(150);
    let report = analysis::analyze(&log);
    let worst = report
        .checks
        .iter()
        .filter(|c| c.status > analysis::Status::Pass)
        .max_by_key(|c| c.status)
        .map(|c| c.id);
    Ok(LogSummary {
        format: info.format,
        firmware: info.firmware.clone(),
        vehicle: info.vehicle,
        duration_s: info.duration_s,
        flight_s: info.stats.flight_time_s,
        start_utc_us: info.start_utc_us,
        distance_m: info.stats.distance_m,
        max_alt_m: info.stats.max_alt_m,
        track: tr.lat.iter().zip(&tr.lon).map(|(a, b)| [*a, *b]).collect(),
        report: report.overall,
        worst,
    })
}

/// Percentile (0..=100) of finite values.
pub(crate) fn percentile(v: &[f64], p: f64) -> Option<f64> {
    let mut s: Vec<f64> = v.iter().copied().filter(|x| x.is_finite()).collect();
    if s.is_empty() {
        return None;
    }
    s.sort_by(|a, b| a.total_cmp(b));
    let i = ((p / 100.0) * (s.len() - 1) as f64).round() as usize;
    Some(s[i.min(s.len() - 1)])
}

/// GPS week + milliseconds of week to UTC microseconds (18 leap seconds,
/// right since 2017).
pub(crate) fn gps_to_utc_us(week: u32, ms: u32) -> u64 {
    const GPS_EPOCH: u64 = 315_964_800;
    (GPS_EPOCH + week as u64 * 604_800 - 18) * 1_000_000 + ms as u64 * 1000
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimation_keeps_spikes_and_edges() {
        let n = 100_000;
        let mut c = Column::default();
        for i in 0..n {
            c.t.push(i as f64 * 0.01);
            c.v.push(if i == 54_321 { 100.0 } else { 0.0 });
        }
        let d = decimate(&c, 0.0, 1000.0, 800);
        assert!(d.t.len() <= 800 + 2, "{}", d.t.len());
        assert_eq!(d.raw, n);
        assert!(d.v.contains(&100.0));
        // Zoomed in: raw samples plus one either side.
        let z = decimate(&c, 10.0, 10.5, 800);
        assert_eq!(z.raw, 51);
        assert_eq!(z.t.len(), 53);
        assert!(z.t[0] < 10.0 && *z.t.last().unwrap() > 10.5);
    }

    #[test]
    fn measure_between_two_moments() {
        let c = Column {
            t: vec![0.0, 1.0, 2.0, 3.0, 4.0],
            v: vec![100.0, 2.0, f64::NAN, 6.0, -50.0],
        };
        let m = measure(&c, 1.0, 3.5);
        assert_eq!(
            (m.n, m.min, m.max, m.mean),
            (2, Some(2.0), Some(6.0), Some(4.0))
        );
        assert_eq!((m.a, m.b), (Some(2.0), Some(6.0)));
        // Nothing logged in between: only the values at the two moments.
        let m = measure(&c, 3.2, 3.8);
        assert_eq!((m.n, m.min, m.mean), (0, None, None));
        assert_eq!((m.a, m.b), (Some(6.0), Some(6.0)));
        // Before the first sample, and on one without a value.
        assert_eq!(
            (measure(&c, -1.0, 2.0).a, measure(&c, -1.0, 2.0).b),
            (None, None)
        );
    }

    #[test]
    fn interpolation() {
        let c = Column {
            t: vec![0.0, 1.0, 2.0],
            v: vec![0.0, 10.0, 30.0],
        };
        assert_eq!(c.interp(1.5), Some(20.0));
        assert_eq!(c.at(1.5), Some(10.0));
        assert_eq!(c.interp(3.0), None);
    }

    #[test]
    fn gps_time() {
        // 2024-01-01T00:00:00Z is GPS week 2295, 86418 s into the week.
        assert_eq!(gps_to_utc_us(2295, 86_418_000), 1_704_067_200_000_000);
    }
}
