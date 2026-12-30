//! The automatic log report: one check per area, each PASS, WARN, FAIL or
//! N/A (the log doesn't have what the check needs). A check carries a reason
//! key and values; the UI words it ("Vibration peaked at 42 m/s/s on Z").
//! Only the time the vehicle was armed counts, when the log shows it.
//!
//! Thresholds follow the ArduPilot and PX4 documentation on reading logs:
//! - Vibration (ArduPilot VIBE): under 30 m/s/s is fine, over 60 is a problem; any
//!   accelerometer clipping is worth a look. PX4: accel_vibration_metric.
//! - Compass: the field should not change with throttle; a change over 30%
//!   is a warning, over 60% a failure.
//! - Power: board voltage 4.8-5.4 V and steady, and never under the voltage
//!   the vehicle arms with (ArduPilot BRD_VBUS_MIN); the servo rail likewise
//!   (BRD_VSERVO_MIN); battery under 3.5 V per cell
//!   in flight is low, under 3.3 V a failure.
//! - GPS: a 3D fix all through the flight, HDOP under 2, 6+ satellites. A
//!   flight that never had one (indoors) lost nothing: a warning, not a failure.
//! - EKF: innovation test ratios under 0.5 are good, over 1 means the EKF
//!   rejected sensor data.
//! - Motors: outputs at the top of their range for more than 5% of the
//!   flight mean the vehicle had no headroom (overweight, a weak motor).
//! - Control output (ArduPilot RATE.ROut, POut, YOut, 1 is everything the
//!   motors have): under 0.1 in calm flight, as ArduPilot's Methodic tuning
//!   guide recommends. A steady part is a lopsided vehicle, the rest is noise
//!   or a gain that is too high.
//! - ESCs: 0 RPM for a second in flight while the others turn.
//! - Arming checks: any that were off during the flight.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{json, Map, Value};

use super::digest::err_cleared;
use super::notch;
use super::{percentile, Column, Event, Format, ReviewLog};
use crate::autopilot::VehicleClass;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Na,
    Pass,
    Warn,
    Fail,
}

#[derive(Debug, Clone, Serialize)]
pub struct Check {
    /// `vibration`, `compass`, `power`, `servoRail`, `battery`, `gps`, `ekf`, `motors`,
    /// `control`, `esc`, `arming`, `errors`, `logging`. `servoRail`, `control`,
    /// `esc` and `arming` are left out when the log has nothing about them.
    pub id: &'static str,
    pub status: Status,
    /// Which sentence the UI shows: `review.check.<id>.<reason>`.
    pub reason: &'static str,
    /// Values for the sentence, already rounded for reading.
    pub values: Map<String, Value>,
    /// Where to look: the time of the worst moment, when there is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub t: Option<f64>,
    /// Message fields that show the problem, for "Show in graph".
    pub fields: Vec<[String; 2]>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Report {
    pub overall: Status,
    pub checks: Vec<Check>,
}

fn check(id: &'static str, status: Status, reason: &'static str) -> Check {
    Check {
        id,
        status,
        reason,
        values: Map::new(),
        t: None,
        fields: Vec::new(),
    }
}

impl Check {
    fn v(mut self, k: &str, v: impl Into<Value>) -> Self {
        self.values.insert(k.into(), v.into());
        self
    }
    fn at(mut self, t: Option<f64>) -> Self {
        self.t = t;
        self
    }
    fn show(mut self, key: &str, field: &str) -> Self {
        self.fields.push([key.into(), field.into()]);
        self
    }
}

fn r1(x: f64) -> Value {
    json!((x * 10.0).round() / 10.0)
}
fn r2(x: f64) -> Value {
    json!((x * 100.0).round() / 100.0)
}

/// Samples taken while armed (or all of them, when the log has no arming).
fn flying(log: &ReviewLog, c: &Column) -> Column {
    if log.info().armed.is_empty() {
        return c.clone();
    }
    let mut out = Column::default();
    for i in 0..c.t.len() {
        if log.armed_at(c.t[i]) {
            out.t.push(c.t[i]);
            out.v.push(c.v[i]);
        }
    }
    out
}

/// Whether an error at `t` belongs to a flight, not to the bench: turning the
/// transmitter off after landing logs a radio failsafe while the log still
/// runs. A crash is written right around the disarm it causes.
fn in_flight(log: &ReviewLog, t: f64) -> bool {
    let armed = &log.info().armed;
    armed.is_empty() || armed.iter().any(|a| t >= a[0] && t <= a[1] + 1.0)
}

fn max_at(c: &Column) -> Option<(f64, f64)> {
    let mut best: Option<(f64, f64)> = None;
    for i in 0..c.v.len() {
        if c.v[i].is_finite() && best.is_none_or(|b| c.v[i] > b.0) {
            best = Some((c.v[i], c.t[i]));
        }
    }
    best
}

fn min_at(c: &Column) -> Option<(f64, f64)> {
    let mut best: Option<(f64, f64)> = None;
    for i in 0..c.v.len() {
        if c.v[i].is_finite() && best.is_none_or(|b| c.v[i] < b.0) {
            best = Some((c.v[i], c.t[i]));
        }
    }
    best
}

pub fn analyze(log: &ReviewLog) -> Report {
    let df = log.info().format == Format::DataFlash;
    let tl = log.info().format == Format::Tlog;
    let mut checks = vec![
        if tl {
            vibration_tlog(log)
        } else if df {
            vibration_ap(log)
        } else {
            vibration_px4(log)
        },
        if df {
            compass_ap(log)
        } else {
            compass_px4(log)
        },
        power(log, df),
        battery(log, df),
        if tl {
            gps_tlog(log)
        } else if df {
            gps_ap(log)
        } else {
            gps_px4(log)
        },
        if tl {
            ekf_tlog(log)
        } else if df {
            ekf_ap(log)
        } else {
            ekf_px4(log)
        },
        motors(log, df),
        errors(log, df),
        logging(log, df),
    ];
    if let Some(c) = df.then(|| servo_rail(log)).flatten() {
        // Next to the board's own supply.
        let i = checks
            .iter()
            .position(|c| c.id == "power")
            .map_or(0, |i| i + 1);
        checks.insert(i, c);
    }
    if df {
        // What only ArduPilot's own log tells, after the motors.
        let i = checks
            .iter()
            .position(|c| c.id == "motors")
            .map_or(checks.len(), |i| i + 1);
        let more = [control(log), esc(log), arming(log)];
        checks.splice(i..i, more.into_iter().flatten());
    }
    let overall = checks.iter().map(|c| c.status).max().unwrap_or(Status::Na);
    Report { overall, checks }
}

// ------------------------------------------------------------------ vibration

/// Every accelerometer in use has its own VIBE (since ArduPilot 4.1). One that
/// clips upsets the EKF running on it, so the worst one counts. The ones
/// the EKF's IMU_MASK leaves out don't fly the vehicle: on some autopilots that is
/// a third one without damping, which always shakes more.
fn vibration_ap(log: &ReviewLog) -> Check {
    let mask = match log.param("AHRS_EKF_TYPE") {
        Some(2.0) => log.param("EK2_IMU_MASK"),
        _ => log.param("EK3_IMU_MASK"),
    };
    let mask = mask.map_or(3, |v| v as u32);
    let mut keys: Vec<String> = (0..32)
        .filter(|i| mask & (1 << i) != 0)
        .filter_map(|i| log.key("VIBE", i))
        .collect();
    if keys.is_empty() {
        keys.extend(log.keys("VIBE").into_iter().next());
    }
    let Some(first) = keys.first() else {
        return check("vibration", Status::Na, "noData");
    };
    let mut worst = (0.0, "X", None, first);
    // The rise of the clip counters, and which rose most: by how much, from
    // when.
    let mut clips = 0.0;
    let mut clipped = (0.0, None, first, "Clip");
    for key in &keys {
        for axis in ["X", "Y", "Z"] {
            if let Some(c) = log.column(key, &format!("Vibe{axis}")) {
                let f = flying(log, &c);
                // The 99th percentile: a single bump on landing isn't vibration.
                if let Some(p) = percentile(&f.v, 99.0) {
                    if p > worst.0 {
                        worst = (p, axis, max_at(&f).map(|m| m.1), key);
                    }
                }
            }
        }
        // Clip counters only go up; what counts is how much they rose in flight.
        for name in ["Clip", "Clip0", "Clip1", "Clip2"] {
            if let Some(c) = log.column(key, name) {
                let f = flying(log, &c);
                if let (Some(a), Some(b)) = (f.v.first(), f.v.last()) {
                    let rise = (b - a).max(0.0);
                    clips += rise;
                    if rise > clipped.0 {
                        let from = f.v.iter().position(|v| v > a).map(|i| f.t[i]);
                        clipped = (rise, from, key, name);
                    }
                }
            }
        }
    }
    let (peak, axis, mut t, mut key) = worst;
    let mut field = format!("Vibe{axis}");
    let status = if peak > 60.0 || clips > 100.0 {
        Status::Fail
    } else if peak > 30.0 || clips > 0.0 {
        Status::Warn
    } else {
        Status::Pass
    };
    let reason = match status {
        Status::Pass => "ok",
        _ if peak <= 30.0 => {
            t = clipped.1;
            key = clipped.2;
            field = clipped.3.into();
            "clipping"
        }
        _ => "high",
    };
    check("vibration", status, reason)
        .v("peak", r1(peak))
        .v("axis", axis)
        .v("clips", clips as u64)
        .at(t)
        .show(key, &field)
}

/// The IMUs a PX4 vehicle may fly on, each with the time it does (from, to).
/// With an estimator per IMU (`SENS_IMU_MODE` 0) the first `EKF2_MULTI_IMU`
/// all along; else the one its sensor voting picked, until it picks another.
/// That needn't be the first.
fn imus_px4(log: &ReviewLog) -> Vec<(String, Vec<(f64, f64)>)> {
    const TOPIC: &str = "vehicle_imu_status";
    const ALWAYS: (f64, f64) = (f64::NEG_INFINITY, f64::INFINITY);
    let first = |n: u32| -> Vec<_> {
        let keys = (0..n).filter_map(|i| log.key(TOPIC, i));
        keys.map(|k| (k, vec![ALWAYS])).collect()
    };
    if log.param("SENS_IMU_MODE") == Some(0.0) {
        let n = log.param("EKF2_MULTI_IMU").map_or(1, |v| v as u32);
        return first(n.clamp(1, 4));
    }
    let picks = log
        .key("sensor_selection", 0)
        .and_then(|k| log.column(&k, "accel_device_id"));
    let mut used = Vec::new();
    if let Some(p) = picks {
        for (key, _) in first(4) {
            let ids = log.column(&key, "accel_device_id").unwrap_or_default();
            let Some(id) = ids.v.iter().find(|id| **id > 0.0) else {
                continue;
            };
            let spans: Vec<(f64, f64)> = (0..p.v.len())
                .filter(|&i| p.v[i] == *id)
                .map(|i| {
                    let from = if i == 0 { ALWAYS.0 } else { p.t[i] };
                    (from, p.t.get(i + 1).copied().unwrap_or(ALWAYS.1))
                })
                .collect();
            if !spans.is_empty() {
                used.push((key, spans));
            }
        }
    }
    if used.is_empty() {
        return first(1);
    }
    used
}

fn vibration_px4(log: &ReviewLog) -> Check {
    const METRIC: &str = "accel_vibration_metric";
    // The IMU that shakes most counts.
    let mut worst: Option<(f64, Option<f64>, String)> = None;
    // The rise of the clip counters, and which rose most: by how much, from when.
    let mut clips = 0.0;
    let mut clipped: (f64, Option<f64>, String, String) = Default::default();
    for (key, spans) in imus_px4(log) {
        let within = |c: &Column, (from, to): (f64, f64)| {
            let mut out = Column::default();
            for (t, v) in c.t.iter().zip(&c.v) {
                if (from..to).contains(t) {
                    out.t.push(*t);
                    out.v.push(*v);
                }
            }
            out
        };
        let Some(c) = log.column(&key, METRIC) else {
            continue;
        };
        let all = flying(log, &c);
        let mut f = Column::default();
        for s in &spans {
            let part = within(&all, *s);
            f.t.extend(part.t);
            f.v.extend(part.v);
        }
        if f.v.is_empty() {
            continue; // only picked on the ground
        }
        let peak = percentile(&f.v, 99.0).unwrap_or(0.0);
        for k in 0..3 {
            let name = format!("accel_clipping[{k}]");
            if let Some(c) = log.column(&key, &name) {
                let all = flying(log, &c);
                let (mut rise, mut from) = (0.0, None);
                for s in &spans {
                    let f = within(&all, *s);
                    if let (Some(a), Some(b)) = (f.v.first(), f.v.last()) {
                        rise += (b - a).max(0.0);
                        from = from.or(f.v.iter().position(|v| v > a).map(|i| f.t[i]));
                    }
                }
                clips += rise;
                if rise > clipped.0 {
                    clipped = (rise, from, key.clone(), name);
                }
            }
        }
        if worst.as_ref().is_none_or(|w| peak > w.0) {
            worst = Some((peak, max_at(&f).map(|m| m.1), key));
        }
    }
    let Some((peak, mut t, mut key)) = worst else {
        return check("vibration", Status::Na, "noData");
    };
    let mut field = METRIC.to_string();
    // PX4 Flight Review calls a metric over 4.9 (0.5 g) high.
    let status = if peak > 9.0 || clips > 100.0 {
        Status::Fail
    } else if peak > 4.9 || clips > 0.0 {
        Status::Warn
    } else {
        Status::Pass
    };
    let reason = match status {
        Status::Pass => "okPx4",
        _ if peak <= 4.9 => {
            (_, t, key, field) = clipped;
            "clipping"
        }
        _ => "highPx4",
    };
    check("vibration", status, reason)
        .v("peak", r1(peak))
        .v("clips", clips as u64)
        .at(t)
        .show(&key, &field)
}

// ------------------------------------------------------------------ compass

/// How much the field strength changes between low and high throttle, in %.
/// A telemetry log: the VIBRATION message (ArduPilot and PX4 send it in
/// m/s/s, the same scale as ArduPilot's VIBE).
fn vibration_tlog(log: &ReviewLog) -> Check {
    let key = "VIBRATION";
    if !log.has(key) {
        return check("vibration", Status::Na, "noData");
    }
    let mut worst = (0.0, "X", None);
    for axis in ["x", "y", "z"] {
        if let Some(c) = log.column(key, &format!("vibration_{axis}")) {
            let f = flying(log, &c);
            if let Some(p) = percentile(&f.v, 99.0) {
                if p > worst.0 {
                    worst = (p, axis, max_at(&f).map(|m| m.1));
                }
            }
        }
    }
    // The rise of each accelerometer's clip counter, and the one that rose
    // most: by how much, from when.
    let mut clips = 0.0;
    let mut clipped = (0.0, None, "clipping_0");
    for name in ["clipping_0", "clipping_1", "clipping_2"] {
        if let Some(c) = log.column(key, name) {
            let f = flying(log, &c);
            if let (Some(a), Some(b)) = (f.v.first(), f.v.last()) {
                let rise = (b - a).max(0.0);
                clips += rise;
                if rise > clipped.0 {
                    let from = f.v.iter().position(|v| v > a).map(|i| f.t[i]);
                    clipped = (rise, from, name);
                }
            }
        }
    }
    let (peak, axis, mut t) = worst;
    let mut field = format!("vibration_{axis}").to_lowercase();
    let status = if peak > 60.0 || clips > 100.0 {
        Status::Fail
    } else if peak > 30.0 || clips > 0.0 {
        Status::Warn
    } else {
        Status::Pass
    };
    let reason = match status {
        Status::Pass => "ok",
        _ if peak <= 30.0 => {
            t = clipped.1;
            field = clipped.2.into();
            "clipping"
        }
        _ => "high",
    };
    let axis = match axis {
        "x" => "X",
        "y" => "Y",
        _ => "Z",
    };
    check("vibration", status, reason)
        .v("peak", r1(peak))
        .v("axis", axis)
        .v("clips", clips as u64)
        .at(t)
        .show(key, &field)
}

fn interference(field: &Column, thr: &Column) -> Option<(f64, f64)> {
    let mut lo = Vec::new();
    let mut hi = Vec::new();
    let tmax = percentile(&thr.v, 98.0)?;
    let tmin = percentile(&thr.v, 2.0)?;
    if tmax - tmin < 0.1 {
        return None;
    }
    let mut worst_t = 0.0;
    let mut worst = 0.0;
    for i in 0..field.t.len() {
        let Some(th) = thr.at(field.t[i]) else {
            continue;
        };
        let f = (th - tmin) / (tmax - tmin);
        if f < 0.2 {
            lo.push(field.v[i]);
        } else if f > 0.8 {
            hi.push(field.v[i]);
            if field.v[i] > worst {
                worst = field.v[i];
                worst_t = field.t[i];
            }
        }
    }
    if lo.len() < 10 || hi.len() < 10 {
        return None;
    }
    let a = percentile(&lo, 50.0)?;
    let b = percentile(&hi, 50.0)?;
    (a > 0.0).then(|| (((b - a) / a).abs() * 100.0, worst_t))
}

fn magnitude(x: &Column, y: &Column, z: &Column) -> Column {
    let n = x.t.len().min(y.t.len()).min(z.t.len());
    Column {
        t: x.t[..n].to_vec(),
        v: (0..n)
            .map(|i| (x.v[i].powi(2) + y.v[i].powi(2) + z.v[i].powi(2)).sqrt())
            .collect(),
    }
}

fn compass_verdict(
    key: &str,
    field: &str,
    mag: &Column,
    thr: Option<&Column>,
    lo: f64,
    hi: f64,
) -> Check {
    let med = percentile(&mag.v, 50.0).unwrap_or(0.0);
    if let Some((pct, t)) = thr.and_then(|th| interference(mag, th)) {
        let status = if pct > 60.0 {
            Status::Fail
        } else if pct > 30.0 {
            Status::Warn
        } else {
            Status::Pass
        };
        return check(
            "compass",
            status,
            if status == Status::Pass {
                "ok"
            } else {
                "interference"
            },
        )
        .v("pct", pct.round())
        .at((status != Status::Pass).then_some(t))
        .show(key, field);
    }
    // No throttle to compare with: check the field is a plausible strength.
    let status = if med < lo || med > hi {
        Status::Warn
    } else {
        Status::Pass
    };
    check(
        "compass",
        status,
        if status == Status::Pass {
            "okNoThrottle"
        } else {
            "strength"
        },
    )
    .v("field", r2(med))
    .show(key, field)
}

fn compass_ap(log: &ReviewLog) -> Check {
    let Some(key) = log.key("MAG", 0) else {
        return check("compass", Status::Na, "noData");
    };
    let (Some(x), Some(y), Some(z)) = (
        log.column(&key, "MagX"),
        log.column(&key, "MagY"),
        log.column(&key, "MagZ"),
    ) else {
        return check("compass", Status::Na, "noData");
    };
    let mag = flying(log, &magnitude(&x, &y, &z));
    if mag.v.len() < 20 {
        return check("compass", Status::Na, "noData");
    }
    let thr = log.col("CTUN", "ThO").map(|c| flying(log, &c));
    // Earth's field is 250-650 mGauss; ArduPilot calls 185-874 acceptable.
    compass_verdict(&key, "MagX", &mag, thr.as_ref(), 185.0, 874.0)
}

fn compass_px4(log: &ReviewLog) -> Check {
    for (name, fx, fy, fz) in [
        (
            "vehicle_magnetometer",
            "magnetometer_ga[0]",
            "magnetometer_ga[1]",
            "magnetometer_ga[2]",
        ),
        ("sensor_mag", "x", "y", "z"),
    ] {
        let Some(key) = log.key(name, 0) else {
            continue;
        };
        let (Some(x), Some(y), Some(z)) = (
            log.column(&key, fx),
            log.column(&key, fy),
            log.column(&key, fz),
        ) else {
            continue;
        };
        let mag = flying(log, &magnitude(&x, &y, &z));
        if mag.v.len() < 20 {
            continue;
        }
        let thr = log
            .col("vehicle_thrust_setpoint", "xyz[2]")
            .map(|c| Column {
                t: c.t.clone(),
                v: c.v.iter().map(|v| v.abs()).collect(),
            })
            .map(|c| flying(log, &c));
        return compass_verdict(&key, fx, &mag, thr.as_ref(), 0.185, 0.874);
    }
    check("compass", Status::Na, "noData")
}

// ------------------------------------------------------------------ power

fn power(log: &ReviewLog, df: bool) -> Check {
    let (key, field) = if df {
        match log.key("POWR", 0) {
            Some(k) => (k, "Vcc"),
            None => return check("power", Status::Na, "noData"),
        }
    } else {
        match log.key("system_power", 0) {
            Some(k) => (k, "voltage5v_v"),
            None => return check("power", Status::Na, "noData"),
        }
    };
    let Some(c) = log.column(&key, field) else {
        return check("power", Status::Na, "noData");
    };
    // Only the time armed: on the bench the board often runs from USB. 0 and
    // NaN mean the board doesn't measure its supply.
    let c = measured(flying(log, &c), 0.5);
    // The extremes themselves, not percentiles: a dip of one reading is
    // enough to restart the board.
    let (Some((lo, lo_t)), Some((hi, hi_t))) = (min_at(&c), max_at(&c)) else {
        return check("power", Status::Na, "noData");
    };
    // The lowest voltage this vehicle arms with (0: no limit of its own).
    let limit = if df {
        log.param("BRD_VBUS_MIN").filter(|v| *v > 0.0)
    } else {
        None
    };
    let (status, reason) = if limit.is_some_and(|l| lo < l) {
        (Status::Fail, "belowMin")
    } else if lo < 4.5 || hi > 5.8 {
        (Status::Fail, "out")
    } else if lo < 4.8 || hi > 5.4 {
        (Status::Warn, "edge")
    } else if hi - lo > 0.3 {
        (Status::Warn, "unsteady")
    } else {
        (Status::Pass, "ok")
    };
    // Point at the voltage that broke the limit: the high one when only that did.
    let too_high = hi > 5.8 && lo >= 4.5 || hi > 5.4 && lo >= 4.8;
    let at = if too_high && reason != "belowMin" {
        hi_t
    } else {
        lo_t
    };
    let mut out = check("power", status, reason)
        .v("min", r2(lo))
        .v("max", r2(hi))
        .at((status != Status::Pass).then_some(at))
        .show(&key, field);
    if let Some(l) = limit.filter(|_| reason == "belowMin") {
        out = out.v("limit", r2(l));
    }
    out
}

/// The least BRD_VSERVO_MIN can sensibly be (its documented range starts
/// here): a servo rail that falls under it has lost its supply.
const SERVO_RAIL_LOST: f64 = 3.3;

/// ArduPilot's servo rail (POWR.VServo) while armed, against the voltage the
/// vehicle needs to arm (BRD_VSERVO_MIN). What a rail should carry depends on
/// the servos (5 to 8.4 V), so without that parameter only a rail that lost
/// its supply is a failure. `None` when nothing powers the rail or the board
/// doesn't measure it: most multicopters, and not worth a line in the report.
fn servo_rail(log: &ReviewLog) -> Option<Check> {
    let key = log.key("POWR", 0)?;
    let c = {
        let rail = log.column(&key, "VServo")?;
        measured(flying(log, &rail), f64::NEG_INFINITY)
    };
    let ((lo, lo_t), (hi, _)) = (min_at(&c)?, max_at(&c)?);
    let limit = log.param("BRD_VSERVO_MIN").filter(|v| *v > 0.0);
    // Powered at some point: a few readings in a row, however early the rail
    // lost it. An unconnected rail reads near 0, with a stray spike from its pin.
    let powered =
        c.v.windows(5)
            .any(|w| w.iter().all(|v| *v >= SERVO_RAIL_LOST));
    if !powered && (limit.is_none() || hi <= 0.0) {
        return None;
    }
    let (status, reason) = match limit {
        Some(l) if lo < l => (Status::Fail, "belowMin"),
        Some(_) => (Status::Pass, "ok"),
        None if lo < SERVO_RAIL_LOST => (Status::Fail, "lost"),
        None => (Status::Na, "noLimit"),
    };
    let mut out = check("servoRail", status, reason)
        .v("min", r2(lo))
        .v("max", r2(hi))
        .at((status == Status::Fail).then_some(lo_t))
        .show(&key, "VServo");
    if let Some(l) = limit {
        out = out.v("limit", r2(l));
    }
    Some(out)
}

/// The finite readings above `floor`.
fn measured(c: Column, floor: f64) -> Column {
    let mut out = Column::default();
    for (&t, &v) in c.t.iter().zip(&c.v) {
        if v.is_finite() && v > floor {
            out.t.push(t);
            out.v.push(v);
        }
    }
    out
}

fn battery(log: &ReviewLog, df: bool) -> Check {
    let (key, field, scale) = if df {
        match log.key("BAT", 0).or_else(|| log.key("CURR", 0)) {
            Some(k) => (k, "Volt", 1.0),
            None => return check("battery", Status::Na, "noData"),
        }
    } else if log.info().format == Format::Tlog {
        // Millivolts; 65535 means unknown.
        ("SYS_STATUS".to_string(), "voltage_battery", 0.001)
    } else {
        match log.key("battery_status", 0) {
            Some(k) => (k, "voltage_v", 1.0),
            None => return check("battery", Status::Na, "noData"),
        }
    };
    let Some(c) = log.column(&key, field) else {
        return check("battery", Status::Na, "noData");
    };
    // Readings under 1 V are no battery at all, not a flat one.
    let mut f = Column::default();
    let all = flying(log, &c);
    for (&t, &v) in all.t.iter().zip(&all.v) {
        if v * scale > 1.0 && (scale == 1.0 || v < 65535.0) {
            f.t.push(t);
            f.v.push(v * scale);
        }
    }
    let vals = &f.v;
    let (Some(max), Some(min)) = (percentile(vals, 99.0), percentile(vals, 0.5)) else {
        return check("battery", Status::Na, "noData");
    };
    // Cells from the highest voltage: a pack starts at 3.8-4.2 V per cell
    // (4.25 leaves room for a full 3S at 12.6 V reading as 3 cells).
    let cells = match log
        .param("BATT_CELL_COUNT")
        .or_else(|| log.param("BAT1_N_CELLS"))
        .or_else(|| log.param("BAT_N_CELLS"))
    {
        Some(n) if n >= 1.0 => n.round(),
        _ => (max / 4.25).ceil().max(1.0),
    };
    let per = min / cells;
    let t = min_at(&f).map(|m| m.1);
    let (status, reason) = if per < 3.3 {
        (Status::Fail, "low")
    } else if per < 3.5 {
        (Status::Warn, "low")
    } else {
        (Status::Pass, "ok")
    };
    check("battery", status, reason)
        .v("min", r2(min))
        .v("cells", cells as u64)
        .v("perCell", r2(per))
        .at((status != Status::Pass).then_some(t).flatten())
        .show(&key, field)
}

// ------------------------------------------------------------------ GPS

/// What a GPS's fix did while the vehicle was armed.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Fix {
    /// Fix type 0 all along: no GPS (MAVLink, ArduPilot).
    NoGps(f64),
    /// No 3D fix since arming, indoors for one. Nothing was lost: Stabilize,
    /// Acro and the like fly without one.
    Never(f64),
    /// Had a 3D fix in this flight and lost it at this time.
    Lost(f64),
    Held,
}

/// `c` is the fix type over time: 0 no GPS, 1 no fix, 3 and up a 3D fix.
fn fix_while_armed(log: &ReviewLog, c: &Column) -> Fix {
    let (mut never, mut gps) = (None, false);
    for a in &log.info().armed {
        let mut had = false;
        for i in (0..c.t.len()).filter(|&i| c.t[i] >= a[0] && c.t[i] <= a[1]) {
            gps |= c.v[i] >= 1.0;
            if c.v[i] >= 3.0 {
                had = true;
            } else if had {
                return Fix::Lost(c.t[i]);
            } else {
                never.get_or_insert(c.t[i]);
            }
        }
    }
    match never {
        Some(t) if !gps => Fix::NoGps(t),
        Some(t) => Fix::Never(t),
        None => Fix::Held,
    }
}

/// The GPS to judge: the first, or a later one when that never had a fix and
/// the later one did.
fn best_gps(log: &ReviewLog, keys: &[String], field: &str) -> Option<(String, Fix)> {
    let gps: Vec<_> = keys
        .iter()
        .map(|k| {
            let fix = log
                .column(k, field)
                .map_or(Fix::Held, |c| fix_while_armed(log, &c));
            (k.clone(), fix)
        })
        .collect();
    let flew = |f: &Fix| matches!(f, Fix::Held | Fix::Lost(_));
    gps.iter()
        .find(|(_, f)| flew(f))
        .or_else(|| gps.iter().find(|(_, f)| matches!(f, Fix::Never(_))))
        .or(gps.first())
        .cloned()
}

#[allow(clippy::too_many_arguments)]
fn gps_verdict(
    key: &str,
    (fix, fix_field): (Fix, &str),
    hdop: Option<f64>,
    sats: Option<f64>,
    glitches: usize,
    glitch_t: Option<f64>,
    hdop_limit: f64,
    hdop_field: &str,
) -> Check {
    match fix {
        Fix::NoGps(_) => return check("gps", Status::Na, "noData"),
        // A fix that came late can still have jumped.
        Fix::Never(t) if glitches == 0 => {
            return check("gps", Status::Warn, "noFix")
                .at(Some(t))
                .show(key, fix_field)
        }
        Fix::Lost(t) => {
            return check("gps", Status::Fail, "lost")
                .at(Some(t))
                .show(key, fix_field)
        }
        Fix::Never(_) | Fix::Held => {}
    }
    let mut c = check("gps", Status::Pass, "ok");
    if let Some(h) = hdop {
        c = c.v("hdop", r1(h));
    }
    if let Some(s) = sats {
        c = c.v("sats", s as u64);
    }
    if glitches > 0 {
        c.status = Status::Warn;
        c.reason = "glitch";
        return c
            .v("count", glitches as u64)
            .at(glitch_t)
            .show(key, hdop_field);
    }
    if hdop.is_some_and(|h| h > hdop_limit) || sats.is_some_and(|s| s < 6.0) {
        c.status = Status::Warn;
        c.reason = "weak";
    }
    c.show(key, hdop_field)
}

/// Position jumps faster than the vehicle could fly, while it was armed. Before
/// that the first GPS fix is one: a plane reports a position near 0°, 0° until
/// then. So a log that never armed has none.
fn jumps(log: &ReviewLog) -> (usize, Option<f64>) {
    let tr = log.track();
    let mut n = 0;
    let mut first = None;
    for i in 1..tr.len() {
        let dt = tr.t[i] - tr.t[i - 1];
        if dt <= 0.0 || dt > 5.0 || !log.armed_at(tr.t[i]) {
            continue;
        }
        let d = super::haversine(tr.lat[i - 1], tr.lon[i - 1], tr.lat[i], tr.lon[i]);
        if d / dt > 150.0 && d > 20.0 {
            n += 1;
            first.get_or_insert(tr.t[i]);
        }
    }
    (n, first)
}

fn gps_ap(log: &ReviewLog) -> Check {
    let keys: Vec<String> = (0..2).filter_map(|i| log.key("GPS", i)).collect();
    let Some((key, fix)) = best_gps(log, &keys, "Status") else {
        return check("gps", Status::Na, "noData");
    };
    let hdop = log
        .column(&key, "HDop")
        .map(|c| flying(log, &c))
        .and_then(|c| percentile(&c.v, 95.0));
    let sats = log
        .column(&key, "NSats")
        .map(|c| flying(log, &c))
        .and_then(|c| percentile(&c.v, 2.0));
    let mut glitch_t = None;
    let mut glitches = log
        .info()
        .events
        .iter()
        .filter(|e| match e {
            Event::Error {
                subsys: 11,
                code: 2,
                t,
            } if in_flight(log, *t) => {
                glitch_t.get_or_insert(*t);
                true
            }
            _ => false,
        })
        .count();
    if glitches == 0 {
        let (n, t) = jumps(log);
        glitches = n;
        glitch_t = t;
    }
    gps_verdict(
        &key,
        (fix, "Status"),
        hdop,
        sats,
        glitches,
        glitch_t,
        2.0,
        "HDop",
    )
}

/// A telemetry log: GPS_RAW_INT (fix_type, eph = HDOP × 100, satellites).
fn gps_tlog(log: &ReviewLog) -> Check {
    let keys: Vec<String> = ["GPS_RAW_INT", "GPS2_RAW"]
        .iter()
        .filter(|k| log.has(k))
        .map(|k| k.to_string())
        .collect();
    let Some((key, fix)) = best_gps(log, &keys, "fix_type") else {
        return check("gps", Status::Na, "noData");
    };
    let hdop = log
        .column(&key, "eph")
        .map(|c| flying(log, &c))
        .map(|c| Column {
            t: c.t,
            // 65535 means unknown.
            v: c.v
                .iter()
                .map(|v| if *v >= 65535.0 { f64::NAN } else { v / 100.0 })
                .collect(),
        })
        .and_then(|c| percentile(&c.v, 95.0));
    let sats = log
        .column(&key, "satellites_visible")
        .map(|c| flying(log, &c))
        .and_then(|c| percentile(&c.v, 2.0));
    let (n, t) = jumps(log);
    gps_verdict(&key, (fix, "fix_type"), hdop, sats, n, t, 2.0, "eph")
}

fn gps_px4(log: &ReviewLog) -> Check {
    let Some(key) = ["vehicle_gps_position", "sensor_gps"]
        .iter()
        .find_map(|n| log.key(n, 0))
    else {
        return check("gps", Status::Na, "noData");
    };
    let fix = log
        .column(&key, "fix_type")
        .map_or(Fix::Held, |c| fix_while_armed(log, &c));
    // PX4 logs this only with a GPS, and 0 is a valid "no fix" (SensorGps.msg).
    let fix = match fix {
        Fix::NoGps(t) => Fix::Never(t),
        f => f,
    };
    let eph = log
        .column(&key, "eph")
        .map(|c| flying(log, &c))
        .and_then(|c| percentile(&c.v, 95.0));
    let sats = log
        .column(&key, "satellites_used")
        .map(|c| flying(log, &c))
        .and_then(|c| percentile(&c.v, 2.0));
    let (n, t) = jumps(log);
    // eph is metres, not HDOP; 3 m is PX4's default COM_POS_FS_EPH-ish margin.
    let mut c = gps_verdict(&key, (fix, "fix_type"), eph, sats, n, t, 3.0, "eph");
    if let Some(h) = c.values.remove("hdop") {
        c.values.insert("eph".into(), h);
        if c.reason == "ok" {
            c.reason = "okPx4";
        } else if c.reason == "weak" {
            c.reason = "weakPx4";
        }
    }
    c
}

// ------------------------------------------------------------------ EKF

/// The EKF's test ratios in flight, of the core it flew on at the time.
struct Ratios {
    fields: Vec<(&'static str, Column)>,
    /// The message of the core flown, from each time on.
    from: Vec<(f64, String)>,
}

impl Ratios {
    /// A log with one estimator's numbers.
    fn of(log: &ReviewLog, key: &str, names: &[&'static str]) -> Self {
        Self::flown(log, vec![key.into()], names, |_| None)
    }

    /// Every core runs all the time and logs its own ratios; the vehicle
    /// flies on one of them. One with a bad IMU, that the EKF switched away
    /// from or never used, must not fail a flight, nor a good one that isn't
    /// flown pass it. `core(t)`: the number of the one flown on at `t`, the
    /// first when the log doesn't say.
    fn flown(
        log: &ReviewLog,
        keys: Vec<String>,
        names: &[&'static str],
        core: impl Fn(f64) -> Option<f64>,
    ) -> Self {
        let mut out = Self {
            fields: Vec::new(),
            from: Vec::new(),
        };
        let all_time = log.info().armed.is_empty();
        for name in names {
            let mut at: Vec<(f64, f64, usize)> = Vec::new();
            for (n, key) in keys.iter().enumerate() {
                let Some(c) = log.column(key, name) else {
                    continue;
                };
                at.extend((0..c.t.len()).filter_map(|i| {
                    let t = c.t[i];
                    let on = core(t).unwrap_or(0.0) == n as f64;
                    (on && (all_time || log.armed_at(t))).then_some((t, c.v[i], n))
                }));
            }
            at.sort_by(|a, b| a.0.total_cmp(&b.0));
            if out.from.is_empty() {
                for (t, _, n) in &at {
                    if out.from.last().is_none_or(|f| f.1 != keys[*n]) {
                        out.from.push((*t, keys[*n].clone()));
                    }
                }
            }
            if !at.is_empty() {
                let (t, v) = at.into_iter().map(|a| (a.0, a.1)).unzip();
                out.fields.push((name, Column { t, v }));
            }
        }
        out
    }

    /// The message of the core flown at `t` (the first one, without a time).
    fn key(&self, t: Option<f64>) -> &str {
        let i = t.map_or(0, |t| self.from.partition_point(|f| f.0 <= t));
        self.from
            .get(i.saturating_sub(1))
            .map_or("", |f| f.1.as_str())
    }
}

fn ekf_verdict(ratios: &Ratios, failures: usize, fail_t: Option<f64>) -> Check {
    let mut worst = (0.0, "", None);
    for (name, c) in &ratios.fields {
        if let Some(p) = percentile(&c.v, 99.5) {
            if p > worst.0 {
                worst = (p, *name, max_at(c).map(|m| m.1));
            }
        }
    }
    if failures > 0 {
        return check("ekf", Status::Fail, "failsafe")
            .v("count", failures as u64)
            .at(fail_t)
            .show(ratios.key(fail_t), worst.1);
    }
    if ratios.fields.is_empty() {
        return check("ekf", Status::Na, "noData");
    }
    let (status, reason) = if worst.0 > 1.0 {
        (Status::Fail, "rejected")
    } else if worst.0 > 0.5 {
        (Status::Warn, "high")
    } else {
        (Status::Pass, "ok")
    };
    let field = if worst.1.is_empty() {
        ratios.fields[0].0
    } else {
        worst.1
    };
    check("ekf", status, reason)
        .v("ratio", r2(worst.0))
        .v("which", field)
        .at((status != Status::Pass).then_some(worst.2).flatten())
        .show(ratios.key(worst.2), field)
}

fn ekf_ap(log: &ReviewLog) -> Check {
    // By core number (C).
    let keys: Vec<String> = ["XKF4", "NKF4"]
        .iter()
        .map(|m| (0..8).map_while(|i| log.key(m, i)).collect())
        .find(|k: &Vec<_>| !k.is_empty())
        .unwrap_or_default();
    let mut fail_t = None;
    let failures = log
        .info()
        .events
        .iter()
        .filter(|e| match e {
            // EKF check (16) or the EKF/inertial-nav failsafe (17), not cleared.
            Event::Error {
                subsys: 16 | 17,
                code,
                t,
            } if *code != 0 && in_flight(log, *t) => {
                fail_t.get_or_insert(*t);
                true
            }
            _ => false,
        })
        .count();
    if keys.is_empty() {
        return if failures > 0 {
            check("ekf", Status::Fail, "failsafe")
                .v("count", failures as u64)
                .at(fail_t)
        } else {
            check("ekf", Status::Na, "noData")
        };
    }
    // PI: the core flown on. All the cores log it.
    let pi = log.column(&keys[0], "PI");
    let ratios = Ratios::flown(log, keys, &["SV", "SP", "SH", "SM", "SVT"], |t| {
        pi.as_ref()?.at(t)
    });
    ekf_verdict(&ratios, failures, fail_t)
}

/// A telemetry log: ArduPilot's EKF_STATUS_REPORT (the same numbers as XKF4
/// in the log on the vehicle), or PX4's ESTIMATOR_STATUS.
fn ekf_tlog(log: &ReviewLog) -> Check {
    let known: [(&str, &[&'static str]); 2] = [
        (
            "EKF_STATUS_REPORT",
            &[
                "velocity_variance",
                "pos_horiz_variance",
                "pos_vert_variance",
                "compass_variance",
                "airspeed_variance",
            ],
        ),
        (
            "ESTIMATOR_STATUS",
            &[
                "vel_ratio",
                "pos_horiz_ratio",
                "pos_vert_ratio",
                "mag_ratio",
            ],
        ),
    ];
    for (key, fields) in known {
        let ratios = Ratios::of(log, key, fields);
        if !ratios.fields.is_empty() {
            return ekf_verdict(&ratios, 0, None);
        }
    }
    check("ekf", Status::Na, "noData")
}

fn ekf_px4(log: &ReviewLog) -> Check {
    let keys: Vec<String> = (0..9)
        .map_while(|i| log.key("estimator_status", i))
        .collect();
    if keys.is_empty() {
        return check("ekf", Status::Na, "noData");
    }
    // With an estimator per IMU and compass, which of them is flown on.
    let primary = log.col("estimator_selector_status", "primary_instance");
    let names = [
        "vel_test_ratio",
        "pos_test_ratio",
        "hgt_test_ratio",
        "mag_test_ratio",
    ];
    let ratios = Ratios::flown(log, keys, &names, |t| primary.as_ref()?.at(t));
    ekf_verdict(&ratios, 0, None)
}

// ------------------------------------------------------------------ motors

/// A multicopter or QuadPlane. A helicopter's "motor" outputs are its
/// swashplate and tail servos: they are never even, and at an end stop they
/// aren't out of power.
fn has_lift_motors(log: &ReviewLog) -> bool {
    let multi = matches!(log.info().vehicle, VehicleClass::Copter)
        || log.param("Q_ENABLE").unwrap_or(0.0) > 0.0;
    multi && log.param("H_RSC_MODE").is_none()
}

/// What each ArduPilot output does, as (output, function), by the
/// SERVOn_FUNCTION parameters.
fn output_functions(log: &ReviewLog) -> Vec<(usize, usize)> {
    let function = |(name, v): (String, f64)| {
        let n = name.strip_prefix("SERVO")?.strip_suffix("_FUNCTION")?;
        Some((n.parse().ok()?, v as usize))
    };
    // A parameter set again in the log comes again: the last one counts.
    let last: BTreeMap<_, _> = log.params().into_iter().filter_map(function).collect();
    last.into_iter().filter(|(n, _)| *n <= 16).collect()
}

/// The motor an output function is: 33..40 are motors 1..8 and 82..85 are
/// 9..12.
fn motor_of(function: usize) -> Option<usize> {
    match function {
        33..=40 => Some(function - 32),
        82..=85 => Some(function - 73),
        _ => None,
    }
}

/// The outputs that drive a motor, counted from 1: the lift motors in their
/// order, then the throttle of a plane or rover (70, or 73 and 74 for left and
/// right). Empty when the log doesn't say.
pub(super) fn motor_outputs(log: &ReviewLog) -> Vec<usize> {
    if log.info().format == Format::ULog {
        let n = log.param("CA_ROTOR_COUNT").unwrap_or(0.0) as usize;
        return (1..=n.min(12)).collect();
    }
    // A traditional helicopter has its swashplate on motors 1 to 3.
    if log.param("H_RSC_MODE").is_some() {
        return Vec::new();
    }
    let mut outs: Vec<(usize, usize)> = output_functions(log)
        .into_iter()
        .filter_map(|(n, f)| match f {
            70 | 73 | 74 => Some((f, n)),
            _ => Some((motor_of(f)?, n)),
        })
        .collect();
    outs.sort();
    outs.into_iter().map(|(_, n)| n).collect()
}

fn motors(log: &ReviewLog, df: bool) -> Check {
    if !has_lift_motors(log) {
        return check("motors", Status::Na, "notMulti");
    }
    // (motor number, field, values)
    let mut outs: Vec<(usize, String, Column)> = Vec::new();
    // ArduPilot sends the same outputs over the link, in microseconds too.
    // Without its SERVOn_FUNCTION parameters they may be anything, and none
    // is picked below.
    let tl = log.info().format == Format::Tlog;
    let pwm = df || tl;
    // A QuadPlane's lift motors have their own set of parameters.
    let quadplane = log.param("Q_ENABLE").unwrap_or(0.0) > 0.0;
    let mot = |name: &str| {
        let prefix = if quadplane { "Q_M" } else { "MOT" };
        log.param(&format!("{prefix}_{name}")).filter(|v| *v > 0.0)
    };
    let pwm_min = mot("PWM_MIN").unwrap_or(1000.0);
    let (key, top) = if pwm {
        let name = if tl { "SERVO_OUTPUT_RAW" } else { "RCOU" };
        let Some(key) = log.key(name, 0) else {
            return check("motors", Status::Na, "noData");
        };
        // On any output; without params, C1..C4.
        let mut chans: Vec<(usize, usize)> = output_functions(log)
            .into_iter()
            .filter_map(|(n, f)| Some((motor_of(f)?, n)))
            .collect();
        if chans.is_empty() && df {
            chans = (1..=4).map(|n| (n, n)).collect();
        }
        for (motor, n) in chans {
            let field = if tl {
                format!("servo{n}_raw")
            } else {
                format!("C{n}")
            };
            if let Some(c) = log.column(&key, &field) {
                // Outputs 17 and up come in the same message, as port 1.
                let port = tl.then(|| log.column(&key, "port")).flatten();
                let main = |i: usize| port.as_ref().is_none_or(|p| p.v.get(i) == Some(&0.0));
                let at: Vec<usize> = (0..c.v.len()).filter(|&i| main(i)).collect();
                let c = Column {
                    t: at.iter().map(|&i| c.t[i]).collect(),
                    v: at.iter().map(|&i| c.v[i]).collect(),
                };
                let c = flying(log, &c);
                // 0: an output the link doesn't report.
                if df || c.v.iter().any(|v| *v > 0.0) {
                    outs.push((motor, field, c));
                }
            }
        }
        // ArduPilot never sends a motor more than MOT_SPIN_MAX of the range
        // (0.95 unless changed), so that is full output, not MOT_PWM_MAX.
        let max = mot("PWM_MAX").unwrap_or(2000.0);
        let spin = mot("SPIN_MAX").unwrap_or(0.95).min(1.0);
        (key, pwm_min + (max - pwm_min) * (spin - 0.03))
    } else if let Some(key) = log.key("actuator_motors", 0) {
        for n in 0..8 {
            if let Some(c) = log.column(&key, &format!("control[{n}]")) {
                if c.v.iter().any(|v| v.is_finite()) {
                    outs.push((n + 1, format!("control[{n}]"), flying(log, &c)));
                }
            }
        }
        (key, 0.97)
    } else if let Some(key) = log.key("actuator_outputs", 0) {
        for n in 0..4 {
            if let Some(c) = log.column(&key, &format!("output[{n}]")) {
                outs.push((n + 1, format!("output[{n}]"), flying(log, &c)));
            }
        }
        (key, 1950.0)
    } else {
        return check("motors", Status::Na, "noData");
    };
    outs.retain(|o| !o.2.v.is_empty());
    if outs.is_empty() {
        return check("motors", Status::Na, "noData");
    }
    let n = outs.iter().map(|o| o.2.v.len()).min().unwrap_or(0);
    let mut sat = 0usize;
    let mut first = None;
    for i in 0..n {
        if outs.iter().any(|o| o.2.v[i] >= top) {
            sat += 1;
            first.get_or_insert(outs[0].2.t[i]);
        }
    }
    let pct = if n > 0 {
        sat as f64 * 100.0 / n as f64
    } else {
        0.0
    };
    // Imbalance: the busiest motor against the average.
    let means: Vec<f64> = outs
        .iter()
        .map(|o| o.2.v.iter().sum::<f64>() / o.2.v.len() as f64)
        .collect();
    let avg = means.iter().sum::<f64>() / means.len() as f64;
    let (hi_i, hi) = means
        .iter()
        .enumerate()
        .fold((0, f64::MIN), |a, (i, &m)| if m > a.1 { (i, m) } else { a });
    let spread = if pwm {
        (hi - avg) / (avg - pwm_min).max(1.0) * 100.0
    } else {
        (hi - avg) / avg.max(1e-3) * 100.0
    };
    let (motor, field) = (outs[hi_i].0, outs[hi_i].1.clone());
    let (status, reason) = if pct > 20.0 {
        (Status::Fail, "saturated")
    } else if pct > 5.0 {
        (Status::Warn, "saturated")
    } else if outs.len() >= 3 && spread > 15.0 {
        (Status::Warn, "imbalance")
    } else {
        (Status::Pass, "ok")
    };
    check("motors", status, reason)
        .v("pct", r1(pct))
        .v("motor", motor as u64)
        .v("spread", spread.round())
        .at(if reason == "saturated" { first } else { None })
        .show(&key, &field)
}

// ------------------------------------------------------------------ control output

/// Most of the motors' authority a calm flight should need on an axis.
const CALM_OUTPUT: f64 = 0.1;
/// Asked to turn faster than this (degrees per second), the outputs work
/// because the pilot wants them to.
const CALM_RATE: f64 = 20.0;
/// Under this vertical thrust the vehicle stands on the ground.
const OFF_GROUND: f64 = 0.1;
/// Fewer calm samples than this say nothing.
const CALM_SAMPLES: usize = 100;

/// How hard the rate controllers worked while nothing much was asked of them.
fn control(log: &ReviewLog) -> Option<Check> {
    if !has_lift_motors(log) {
        return None;
    }
    let key = log.key("RATE", 0)?;
    let col = |f: &str| log.column(&key, f);
    let thrust = col("AOut")?;
    let wanted = [col("RDes")?, col("PDes")?, col("YDes")?];
    // Off the ground by the vehicle's own account, where it logs that.
    let air = notch::in_air(log);
    let up = |t: f64| match &air {
        Some(a) => a.iter().any(|a| t >= a[0] && t <= a[1]),
        None => log.info().armed.is_empty() || log.armed_at(t),
    };
    let calm: Vec<usize> = (0..thrust.t.len())
        .filter(|&i| {
            up(thrust.t[i])
                && thrust.v[i] >= OFF_GROUND
                && wanted
                    .iter()
                    .all(|w| w.v.get(i).is_some_and(|v| v.abs() <= CALM_RATE))
        })
        .collect();
    if calm.len() < CALM_SAMPLES {
        return None;
    }
    // Each axis: its steady part and what moves around that, worst first.
    let mut worst: Option<(f64, bool, &str, &str)> = None;
    for (axis, field) in [("roll", "ROut"), ("pitch", "POut"), ("yaw", "YOut")] {
        let Some(c) = col(field) else { continue };
        let v: Vec<f64> = calm
            .iter()
            .filter_map(|&i| c.v.get(i).copied())
            .filter(|v| v.is_finite())
            .collect();
        if v.is_empty() {
            continue;
        }
        let n = v.len() as f64;
        let mean = v.iter().sum::<f64>() / n;
        let rms = (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n).sqrt();
        for (size, steady) in [(rms, false), (mean.abs(), true)] {
            if worst.is_none_or(|w| size > w.0) {
                worst = Some((size, steady, axis, field));
            }
        }
    }
    let (size, steady, axis, field) = worst?;
    let (status, reason) = if size < CALM_OUTPUT {
        (Status::Pass, "ok")
    } else if !steady {
        (Status::Warn, "noisy")
    } else if axis == "yaw" {
        (Status::Warn, "twisted")
    } else {
        (Status::Warn, "lopsided")
    };
    Some(
        check("control", status, reason)
            .v("pct", (size * 100.0).round())
            .v("axis", axis)
            .show(&key, field),
    )
}

// ------------------------------------------------------------------ ESCs

/// An ESC that reports 0 RPM this long in flight, while another motor turns.
const STOPPED_S: f64 = 1.0;
/// ESC reports further apart than this are a gap, not a stop.
const ESC_GAP_S: f64 = 1.0;

/// Less than this much of the output range asks a motor to stand still
/// (ArduPilot idles armed motors at MOT_SPIN_ARM, 10 % unless changed).
const ASKED_TO_TURN: f64 = 0.05;

/// When each lift motor's output asked it to turn, by the ESC's number: its
/// servo output, counted from 0. Empty when the log doesn't say which
/// outputs are motors.
fn asked_to_turn(log: &ReviewLog) -> Vec<(u32, Column)> {
    let Some(key) = log.key("RCOU", 0) else {
        return Vec::new();
    };
    let prefix = if log.param("Q_ENABLE").unwrap_or(0.0) > 0.0 {
        "Q_M"
    } else {
        "MOT"
    };
    let range = |name: &str, usual: f64| {
        log.param(&format!("{prefix}_{name}"))
            .filter(|v| *v > 0.0)
            .unwrap_or(usual)
    };
    let (min, max) = (range("PWM_MIN", 1000.0), range("PWM_MAX", 2000.0));
    (1..=16u32)
        .filter(|n| {
            log.param(&format!("SERVO{n}_FUNCTION"))
                .is_some_and(|f| matches!(f as u32, 33..=40 | 82..=85))
        })
        .filter_map(|n| {
            let mut c = (*log.column(&key, &format!("C{n}"))?).clone();
            for v in &mut c.v {
                *v = f64::from(*v > min + ASKED_TO_TURN * (max - min));
            }
            Some((n - 1, c))
        })
        .collect()
}

/// A motor that stopped in flight, by its ESC's own telemetry: it stood still
/// while its output asked it to turn and another motor did.
fn esc(log: &ReviewLog) -> Option<Check> {
    if !has_lift_motors(log) {
        return None;
    }
    let asked = asked_to_turn(log);
    // Only ESCs of lift motors that turned at some time: the rest send no RPM.
    let rpm: Vec<(u32, String, Column, &Column)> = asked
        .iter()
        .filter_map(|(n, asked)| {
            let key = log.key("ESC", *n)?;
            let c = flying(log, &*log.column(&key, "RPM")?);
            c.v.iter().any(|v| *v > 0.0).then_some((*n, key, c, asked))
        })
        .collect();
    if rpm.len() < 2 {
        return None;
    }
    // Every sample between two times is above 0, and there is one.
    let all = |c: &Column, t0: f64, t1: f64| {
        let near = c.t.partition_point(|t| *t < t0)..c.t.partition_point(|t| *t <= t1);
        !near.is_empty() && c.v[near].iter().all(|v| *v > 0.0)
    };
    let mut first: Option<(f64, usize)> = None;
    for (k, (_, _, c, asked)) in rpm.iter().enumerate() {
        // Before it first turned it was still starting.
        let started = c.v.iter().position(|v| *v > 0.0).unwrap_or(0);
        let mut from: Option<usize> = None;
        for i in started..c.t.len() {
            let gap = i > 0 && c.t[i] - c.t[i - 1] > ESC_GAP_S;
            if c.v[i] != 0.0 || gap || asked.at(c.t[i]) != Some(1.0) {
                from = None;
            }
            if c.v[i] == 0.0 && asked.at(c.t[i]) == Some(1.0) {
                let f = *from.get_or_insert(i);
                let (t0, t1) = (c.t[f], c.t[i]);
                let other = || (0..rpm.len()).any(|j| j != k && all(&rpm[j].2, t0, t1));
                if t1 - t0 >= STOPPED_S && all(asked, t0, t1) && other() {
                    if first.is_none_or(|(t, _)| t0 < t) {
                        first = Some((t0, k));
                    }
                    break;
                }
            }
        }
    }
    let Some((t, k)) = first else {
        let (_, key, ..) = &rpm[0];
        return Some(
            check("esc", Status::Pass, "ok")
                .v("count", rpm.len() as u64)
                .show(key, "RPM"),
        );
    };
    let (n, key, ..) = &rpm[k];
    Some(
        check("esc", Status::Fail, "stopped")
            .v("esc", *n as u64 + 1)
            .at(Some(t))
            .show(key, "RPM"),
    )
}

// ------------------------------------------------------------------ arming checks

/// Pre-arm checks that were off when the vehicle armed (the worst of its
/// armings). ArduPilot 4.7 lists the ones to skip (ARMING_SKIPCHK, 0 skips
/// none, -1 all), before that the ones to do (ARMING_CHECK, 1 is all).
fn arming(log: &ReviewLog) -> Option<Check> {
    let (name, values) = ["ARMING_SKIPCHK", "ARMING_CHECK"]
        .into_iter()
        .map(|n| (n, log.param_history(n)))
        .find(|(_, v)| !v.is_empty())?;
    // 0: every check done, 1: some off, 2: all off.
    let off = |v: f64| match (name, v as i64) {
        ("ARMING_SKIPCHK", 0) => 0,
        ("ARMING_SKIPCHK", -1) => 2,
        ("ARMING_CHECK", 0) => 2,
        ("ARMING_CHECK", v) if v & 1 != 0 => 0,
        _ => 1,
    };
    // A log can start as the vehicle arms, its parameters a moment later:
    // then the first value is the one it armed with.
    let at = |t: f64| {
        let i = values.partition_point(|(at, _)| *at <= t);
        values[i.saturating_sub(1)].1
    };
    let armed = &log.info().armed;
    let value = if armed.is_empty() {
        values[0].1
    } else {
        armed
            .iter()
            .map(|a| at(a[0]))
            .fold(None, |w: Option<f64>, v| match w {
                Some(w) if off(w) >= off(v) => Some(w),
                _ => Some(v),
            })?
    };
    let (status, reason) = match off(value) {
        0 => (Status::Pass, "ok"),
        1 => (Status::Warn, "some"),
        _ => (Status::Warn, "off"),
    };
    Some(
        check("arming", status, reason)
            .v("name", name)
            .v("value", value as i64),
    )
}

// ------------------------------------------------------------------ errors and logging

fn errors(log: &ReviewLog, df: bool) -> Check {
    let ev = &log.info().events;
    if df {
        // Failsafes and crash detection fail; other errors warn.
        let serious = |s: u32| matches!(s, 5 | 6 | 7 | 8 | 12 | 17 | 25 | 26 | 29);
        let mut worst = Status::Pass;
        let mut count = 0u64;
        let mut first = None;
        let mut first_subsys = 0;
        for e in ev {
            if let Event::Error { t, subsys, code } = e {
                if err_cleared(*subsys, *code) || !in_flight(log, *t) {
                    continue;
                }
                count += 1;
                let s = if serious(*subsys) {
                    Status::Fail
                } else {
                    Status::Warn
                };
                if s > worst || first.is_none() {
                    first = Some(*t);
                    first_subsys = *subsys;
                }
                worst = worst.max(s);
            }
        }
        return match worst {
            Status::Pass => check("errors", Status::Pass, "ok"),
            s => check("errors", s, "found")
                .v("count", count)
                .v("subsys", first_subsys)
                .at(first),
        };
    }
    let mut errs = 0u64;
    let mut crit = 0u64;
    let mut first = None;
    let mut first_text = String::new();
    // Like the other checks, only the armed time when the log has some. A
    // refused arming ("PreArm: Need 3D Fix", "Preflight Fail: ...", sent as
    // critical) is the vehicle's checks doing their job on the ground, not a
    // fault in flight.
    let no_armed = log.info().armed.is_empty();
    for e in ev {
        if let Event::Text { t, level, text } = e {
            if *level <= 3 && (no_armed || log.armed_at(*t)) && !is_arming_check(text) {
                if *level <= 2 {
                    crit += 1;
                } else {
                    errs += 1;
                }
                if first.is_none() {
                    first = Some(*t);
                    first_text = text.clone();
                }
            }
        }
    }
    let status = if crit > 0 {
        Status::Fail
    } else if errs > 0 {
        Status::Warn
    } else {
        Status::Pass
    };
    if status == Status::Pass {
        return check("errors", Status::Pass, "ok");
    }
    check("errors", status, "foundPx4")
        .v("count", errs + crit)
        .v("text", first_text)
        .at(first)
}

/// A message about the vehicle refusing to arm (ArduPilot "PreArm:"/"Arm:",
/// PX4 "Preflight Fail:"/"Arming denied").
fn is_arming_check(text: &str) -> bool {
    let t = text.trim_start().to_ascii_lowercase();
    ["prearm", "arm:", "preflight fail", "arming denied"]
        .iter()
        .any(|p| t.starts_with(p))
}

fn logging(log: &ReviewLog, df: bool) -> Check {
    if df {
        let Some(key) = log.key("DSF", 0) else {
            return check("logging", Status::Pass, "ok");
        };
        let Some(c) = log.column(&key, "Dp") else {
            return check("logging", Status::Pass, "ok");
        };
        // DSF comes once a second and Dp counts from the start of the log.
        let dropped = max_at(&c).map_or(0.0, |m| m.0);
        return if dropped > 0.0 {
            check("logging", Status::Warn, "dropped")
                .v("count", dropped as u64)
                .at((0..c.v.len()).find(|&i| c.v[i] > 0.0).map(|i| c.t[i]))
                .show(&key, "Dp")
        } else {
            check("logging", Status::Pass, "ok")
        };
    }
    let super::Inner::Ul(u) = &log.inner else {
        return check("logging", Status::Na, "noData");
    };
    let (n, ms) = u.dropouts();
    if n == 0 {
        check("logging", Status::Pass, "ok")
    } else {
        check("logging", Status::Warn, "dropouts")
            .v("count", n as u64)
            .v("ms", ms)
    }
}
