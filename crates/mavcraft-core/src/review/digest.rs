//! A flight log read for a diagnosis: what the AI assistant (and anyone who
//! wants the gist of a log as data) is given instead of graphs.
//!
//! - [`digest`]: the whole flight in one compact JSON value: what flew, how
//!   long, the flight modes, every error and warning with its meaning, the
//!   automatic report, the vital signs (attitude, height, vibration, battery,
//!   GPS, EKF, motors, RC...) as numbers, how attitude followed its target,
//!   and how the log ended (landed and disarmed, crash, or cut off in the
//!   air).
//! - [`find_fields`], [`field_stats`], [`window`], [`find_params`]: look
//!   closer at any message field, any moment, any parameter.
//!
//! Positions are left out on purpose: the digest says how far and how high,
//! never where.

use serde_json::{json, Map, Value};

use super::{analysis, percentile, Column, Event, Format, ReviewLog};
use crate::autopilot::VehicleClass;
use crate::logging::anon::coord_param;

/// One vital sign: where it is in each log format, and how to scale it.
struct Vital {
    id: &'static str,
    unit: &'static str,
    /// Candidates `(message, field, scale)`, first one present wins.
    df: &'static [(&'static str, &'static str, f64)],
    ul: &'static [(&'static str, &'static str, f64)],
    tl: &'static [(&'static str, &'static str, f64)],
}

const DEG: f64 = 57.295_779_513_082_32;

const VITALS: &[Vital] = &[
    Vital {
        id: "alt",
        unit: "m",
        df: &[("CTUN", "Alt", 1.0), ("BARO", "Alt", 1.0)],
        ul: &[("vehicle_local_position", "z", -1.0)],
        tl: &[
            ("GLOBAL_POSITION_INT", "relative_alt", 0.001),
            ("VFR_HUD", "alt", 1.0),
        ],
    },
    Vital {
        id: "climb",
        unit: "m/s",
        df: &[],
        ul: &[("vehicle_local_position", "vz", -1.0)],
        tl: &[("VFR_HUD", "climb", 1.0)],
    },
    Vital {
        id: "groundspeed",
        unit: "m/s",
        df: &[("GPS", "Spd", 1.0)],
        ul: &[
            ("vehicle_gps_position", "vel_m_s", 1.0),
            ("sensor_gps", "vel_m_s", 1.0),
        ],
        tl: &[("VFR_HUD", "groundspeed", 1.0)],
    },
    Vital {
        id: "airspeed",
        unit: "m/s",
        df: &[("ARSP", "Airspeed", 1.0)],
        ul: &[("airspeed_validated", "true_airspeed_m_s", 1.0)],
        tl: &[],
    },
    Vital {
        id: "roll",
        unit: "deg",
        df: &[("ATT", "Roll", 1.0)],
        ul: &[],
        tl: &[("ATTITUDE", "roll", DEG)],
    },
    Vital {
        id: "pitch",
        unit: "deg",
        df: &[("ATT", "Pitch", 1.0)],
        ul: &[],
        tl: &[("ATTITUDE", "pitch", DEG)],
    },
    Vital {
        id: "throttle_out",
        unit: "0-1",
        df: &[("CTUN", "ThO", 1.0)],
        ul: &[("vehicle_thrust_setpoint", "xyz[2]", -1.0)],
        tl: &[("VFR_HUD", "throttle", 0.01)],
    },
    Vital {
        id: "hover_throttle",
        unit: "0-1",
        df: &[("CTUN", "ThH", 1.0)],
        ul: &[],
        tl: &[],
    },
    Vital {
        id: "vibe_x",
        unit: "m/s/s",
        df: &[("VIBE", "VibeX", 1.0)],
        ul: &[("vehicle_imu_status", "accel_vibration_metric", 1.0)],
        tl: &[("VIBRATION", "vibration_x", 1.0)],
    },
    Vital {
        id: "vibe_y",
        unit: "m/s/s",
        df: &[("VIBE", "VibeY", 1.0)],
        ul: &[],
        tl: &[("VIBRATION", "vibration_y", 1.0)],
    },
    Vital {
        id: "vibe_z",
        unit: "m/s/s",
        df: &[("VIBE", "VibeZ", 1.0)],
        ul: &[],
        tl: &[("VIBRATION", "vibration_z", 1.0)],
    },
    Vital {
        id: "battery_v",
        unit: "V",
        df: &[("BAT", "Volt", 1.0), ("CURR", "Volt", 1.0)],
        ul: &[("battery_status", "voltage_v", 1.0)],
        tl: &[("SYS_STATUS", "voltage_battery", 0.001)],
    },
    Vital {
        id: "battery_a",
        unit: "A",
        df: &[("BAT", "Curr", 1.0), ("CURR", "Curr", 1.0)],
        ul: &[("battery_status", "current_a", 1.0)],
        tl: &[("SYS_STATUS", "current_battery", 0.01)],
    },
    Vital {
        id: "battery_used",
        unit: "mAh",
        df: &[("BAT", "CurrTot", 1.0)],
        ul: &[("battery_status", "discharged_mah", 1.0)],
        tl: &[],
    },
    Vital {
        id: "battery_pct",
        unit: "%",
        df: &[("BAT", "RemPct", 1.0)],
        ul: &[("battery_status", "remaining", 100.0)],
        tl: &[("SYS_STATUS", "battery_remaining", 1.0)],
    },
    Vital {
        id: "gps_sats",
        unit: "",
        df: &[("GPS", "NSats", 1.0)],
        ul: &[
            ("vehicle_gps_position", "satellites_used", 1.0),
            ("sensor_gps", "satellites_used", 1.0),
        ],
        tl: &[("GPS_RAW_INT", "satellites_visible", 1.0)],
    },
    Vital {
        id: "gps_hdop",
        unit: "",
        df: &[("GPS", "HDop", 1.0)],
        ul: &[
            ("vehicle_gps_position", "hdop", 1.0),
            ("sensor_gps", "hdop", 1.0),
        ],
        tl: &[("GPS_RAW_INT", "eph", 0.01)],
    },
    Vital {
        id: "ekf_vel",
        unit: "test ratio",
        df: &[("XKF4", "SV", 1.0), ("NKF4", "SV", 1.0)],
        ul: &[("estimator_status", "vel_test_ratio", 1.0)],
        tl: &[("EKF_STATUS_REPORT", "velocity_variance", 1.0)],
    },
    Vital {
        id: "ekf_pos",
        unit: "test ratio",
        df: &[("XKF4", "SP", 1.0), ("NKF4", "SP", 1.0)],
        ul: &[("estimator_status", "pos_test_ratio", 1.0)],
        tl: &[("EKF_STATUS_REPORT", "pos_horiz_variance", 1.0)],
    },
    Vital {
        id: "ekf_hgt",
        unit: "test ratio",
        df: &[("XKF4", "SH", 1.0), ("NKF4", "SH", 1.0)],
        ul: &[("estimator_status", "hgt_test_ratio", 1.0)],
        tl: &[("EKF_STATUS_REPORT", "pos_vert_variance", 1.0)],
    },
    Vital {
        id: "ekf_mag",
        unit: "test ratio",
        df: &[("XKF4", "SM", 1.0), ("NKF4", "SM", 1.0)],
        ul: &[("estimator_status", "mag_test_ratio", 1.0)],
        tl: &[("EKF_STATUS_REPORT", "compass_variance", 1.0)],
    },
    Vital {
        id: "board_vcc",
        unit: "V",
        df: &[("POWR", "Vcc", 1.0)],
        ul: &[("system_power", "voltage5v_v", 1.0)],
        tl: &[("POWER_STATUS", "Vcc", 0.001)],
    },
    Vital {
        id: "cpu_load",
        unit: "%",
        df: &[("PM", "Load", 0.1)],
        ul: &[("cpuload", "load", 100.0)],
        tl: &[("SYS_STATUS", "load", 0.1)],
    },
    Vital {
        id: "rc_rssi",
        unit: "",
        df: &[("RSSI", "RXRSSI", 1.0)],
        ul: &[("input_rc", "rssi", 1.0)],
        tl: &[("RC_CHANNELS", "rssi", 1.0), ("RADIO_STATUS", "rssi", 1.0)],
    },
    Vital {
        id: "rc_throttle",
        unit: "us",
        df: &[("RCIN", "C3", 1.0)],
        ul: &[],
        tl: &[("RC_CHANNELS", "chan3_raw", 1.0)],
    },
];

/// A field's column, scaled.
fn scaled(log: &ReviewLog, name: &str, field: &str, scale: f64) -> Option<Column> {
    let c = log.col(name, field)?;
    if c.v.is_empty() {
        return None;
    }
    Some(Column {
        t: c.t.clone(),
        v: c.v.iter().map(|x| x * scale).collect(),
    })
}

/// The column of a vital, with where it came from.
fn vital(log: &ReviewLog, v: &Vital) -> Option<(Column, String)> {
    if (v.id == "roll" || v.id == "pitch") && log.info().format == Format::ULog {
        return scaled(log, "vehicle_attitude", v.id, 1.0)
            .map(|c| (c, "vehicle_attitude.q".into()));
    }
    let list = match log.info().format {
        Format::DataFlash => v.df,
        Format::ULog => v.ul,
        Format::Tlog => v.tl,
    };
    list.iter()
        .find_map(|(m, f, s)| scaled(log, m, f, *s).map(|c| (c, format!("{m}.{f}"))))
}

fn round(x: f64, places: i32) -> Value {
    if !x.is_finite() {
        return Value::Null;
    }
    let m = 10f64.powi(places);
    json!((x * m).round() / m)
}

/// Fewer decimals for big numbers, more for small ones.
fn num(x: f64) -> Value {
    let a = x.abs();
    round(
        x,
        if a >= 100.0 {
            0
        } else if a >= 10.0 {
            1
        } else if a >= 1.0 {
            2
        } else {
            3
        },
    )
}

/// Samples in the armed stretches (all of them when the log has no arming).
fn armed_only(log: &ReviewLog, c: &Column) -> Column {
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

/// min, max (with times), mean, 95th percentile, last value.
fn stats(c: &Column) -> Option<Map<String, Value>> {
    let mut n = 0usize;
    let mut sum = 0.0;
    let mut lo = (f64::INFINITY, 0.0);
    let mut hi = (f64::NEG_INFINITY, 0.0);
    for (t, v) in c.t.iter().zip(&c.v) {
        if !v.is_finite() {
            continue;
        }
        n += 1;
        sum += v;
        if *v < lo.0 {
            lo = (*v, *t);
        }
        if *v > hi.0 {
            hi = (*v, *t);
        }
    }
    if n == 0 {
        return None;
    }
    let mut m = Map::new();
    m.insert("min".into(), num(lo.0));
    m.insert("tMin".into(), round(lo.1, 1));
    m.insert("max".into(), num(hi.0));
    m.insert("tMax".into(), round(hi.1, 1));
    m.insert("mean".into(), num(sum / n as f64));
    if let Some(p) = percentile(&c.v, 95.0) {
        m.insert("p95".into(), num(p));
    }
    if let Some(p) = percentile(&c.v, 5.0) {
        m.insert("p5".into(), num(p));
    }
    if let Some(l) = c.v.iter().rev().find(|v| v.is_finite()) {
        m.insert("last".into(), num(*l));
    }
    Some(m)
}

/// ArduPilot's ERR subsystems.
pub fn err_subsystem(id: u32) -> &'static str {
    match id {
        1 => "MAIN",
        2 => "RADIO",
        3 => "COMPASS",
        4 => "OPTFLOW",
        5 => "FAILSAFE_RADIO",
        6 => "FAILSAFE_BATT",
        7 => "FAILSAFE_GPS",
        8 => "FAILSAFE_GCS",
        9 => "FAILSAFE_FENCE",
        10 => "FLIGHT_MODE",
        11 => "GPS",
        12 => "CRASH_CHECK",
        13 => "FLIP",
        14 => "AUTOTUNE",
        15 => "PARACHUTES",
        16 => "EKFCHECK",
        17 => "FAILSAFE_EKFINAV",
        18 => "BARO",
        19 => "CPU",
        20 => "FAILSAFE_ADSB",
        21 => "TERRAIN",
        22 => "NAVIGATION",
        23 => "FAILSAFE_TERRAIN",
        24 => "EKF_PRIMARY",
        25 => "THRUST_LOSS_CHECK",
        26 => "FAILSAFE_SENSORS",
        27 => "FAILSAFE_LEAK",
        28 => "PILOT_INPUT",
        29 => "FAILSAFE_VIBE",
        30 => "INTERNAL_ERROR",
        31 => "FAILSAFE_DEADRECKON",
        _ => "UNKNOWN",
    }
}

/// Whether an ArduPilot ERR says that a fault is over: code 0, except where
/// the code is a number of its own (FLIGHT_MODE: the refused mode,
/// EKF_PRIMARY: the EKF lane switched to, both from 0).
pub fn err_cleared(subsys: u32, code: u32) -> bool {
    code == 0 && !matches!(subsys, 10 | 24)
}

/// What an ArduPilot ERR means, in plain words.
pub fn err_meaning(subsys: u32, code: u32) -> String {
    let name = err_subsystem(subsys);
    if err_cleared(subsys, code) {
        return format!("{name}: cleared / resolved");
    }
    let what = match (subsys, code) {
        (2, 2) => "RC receiver: late frames (radio link problem)",
        (3, 1) => "compass failed to initialise",
        (3, 4) => "compass unhealthy",
        (5, _) => "RC (radio) failsafe triggered: no RC signal, or throttle below FS_THR_VALUE",
        (6, _) => "battery failsafe triggered: voltage or remaining capacity below the BATT_LOW/BATT_CRT levels",
        (7, _) => "GPS failsafe triggered",
        (8, _) => "GCS failsafe triggered: no heartbeat from the ground station",
        (9, _) => "fence breached",
        (10, m) => return format!("FLIGHT_MODE: the vehicle refused to enter mode number {m} (its checks failed, e.g. no position estimate)"),
        (11, 2) => "GPS glitch: position jumped, EKF rejected GPS",
        (12, 1) => "CRASH detected by the flight controller (large angle error while not climbing), motors disarmed",
        (12, 2) => "LOSS OF CONTROL detected (attitude far from target)",
        (13, 2) => "flip abandoned",
        (15, 2) => "parachute: too low to deploy",
        (15, 3) => "parachute: landed, not deployed",
        (16, 2) => "EKF check: bad variance (position/velocity estimate unreliable; often GPS, compass or vibration)",
        (17, _) => "EKF / inertial navigation failsafe triggered",
        (18, 4) => "barometer unhealthy",
        (20, _) => "ADS-B avoidance failsafe",
        (21, 2) => "terrain data missing",
        (22, 2) => "navigation: failed to set destination",
        (22, 3) => "navigation: RTL restarted",
        (22, 4) => "navigation: circle could not start",
        (22, 5) => "navigation: destination outside the fence",
        (24, n) => return format!("EKF_PRIMARY: EKF switched to lane {n} (the IMU/EKF it trusted disagreed)"),
        (25, _) => "THRUST LOSS: a motor was at full output and the vehicle still could not hold attitude/height (motor, ESC or prop failure, or overweight / weak battery)",
        (26, _) => "sensor failsafe",
        (27, _) => "leak detected",
        (29, _) => "vibration failsafe: high vibration made the vertical estimate unreliable; switched to a vibration-resistant controller",
        (30, _) => "internal error (firmware)",
        (31, _) => "dead reckoning failsafe: lost position, flying on estimate",
        (_, 1) => "failed / occurred",
        _ => "",
    };
    if what.is_empty() {
        format!("{name}: code {code}")
    } else {
        format!("{name}: {what}")
    }
}

/// What an ArduPilot EV id means.
pub fn ev_meaning(id: u32) -> &'static str {
    match id {
        10 => "armed",
        11 => "disarmed",
        15 => "auto armed",
        17 => "landing maybe complete",
        18 => "landed (land complete)",
        19 => "lost GPS",
        21 => "flip start",
        22 => "flip end",
        25 => "home set",
        26 | 27 | 29 => "simple mode changed",
        28 => "not landed (took off)",
        30 => "autotune started",
        31 => "autotune off",
        32 => "autotune restarted",
        33 => "autotune success",
        34 => "autotune failed",
        35 => "autotune reached limit",
        36 => "autotune: pilot testing",
        37 => "autotune gains saved",
        38 => "trim saved",
        41 => "fence enabled",
        42 => "fence disabled",
        46 => "gripper grab",
        47 => "gripper release",
        49 => "parachute disabled",
        50 => "parachute enabled",
        51 => "PARACHUTE RELEASED",
        52 => "landing gear deployed",
        53 => "landing gear retracted",
        54 => "MOTORS EMERGENCY STOPPED",
        55 => "motor emergency stop cleared",
        56 => "motor interlock disabled",
        57 => "motor interlock enabled",
        58 => "rotor run-up complete",
        59 => "ROTOR SPEED BELOW CRITICAL",
        60 => "EKF altitude reset",
        61 => "landing cancelled by pilot",
        62 => "EKF yaw reset",
        63 => "ADS-B avoidance enabled",
        64 => "ADS-B avoidance disabled",
        67 => "GPS primary changed",
        73 => "land repositioning active",
        74 => "standby enabled",
        75 => "standby disabled",
        85 => "EKF sources set to primary",
        86 => "EKF sources set to secondary",
        87 => "EKF sources set to tertiary",
        90 => "airspeed primary changed",
        163 => "surfaced",
        164 => "not surfaced",
        165 => "bottomed",
        166 => "off the bottom",
        _ => "",
    }
}

fn level_name(l: u8) -> &'static str {
    match l {
        0 => "EMERGENCY",
        1 => "ALERT",
        2 => "CRITICAL",
        3 => "ERROR",
        4 => "WARNING",
        5 => "NOTICE",
        6 => "INFO",
        _ => "DEBUG",
    }
}

/// One event as the assistant sees it.
fn event_json(e: &Event) -> Value {
    match e {
        Event::Armed { t } => json!({"t": round(*t, 1), "what": "ARMED"}),
        Event::Disarmed { t } => json!({"t": round(*t, 1), "what": "DISARMED"}),
        Event::Error { t, subsys, code } => {
            json!({"t": round(*t, 1), "what": format!("ERR {}", err_meaning(*subsys, *code)), "level": if err_cleared(*subsys, *code) { "NOTICE" } else { "ERROR" }})
        }
        Event::Event { t, id } => {
            let m = ev_meaning(*id);
            json!({"t": round(*t, 1), "what": if m.is_empty() { format!("EV {id}") } else { format!("EV {m}") }})
        }
        Event::Text { t, level, text } => {
            json!({"t": round(*t, 1), "what": no_place(text), "level": level_name(*level)})
        }
    }
}

/// Which events go to the assistant: every error, warning and state change,
/// and at most `keep_info` plain informational texts (they flood some logs).
/// A text repeated over and over (PreArm every 30 s) is listed twice, then
/// counted.
fn events_json(events: &[Event], keep_info: usize) -> (Vec<Value>, usize) {
    let mut out = Vec::new();
    let mut info = 0;
    let mut dropped = 0;
    let mut seen: std::collections::HashMap<String, (usize, f64, f64)> =
        std::collections::HashMap::new();
    for e in events {
        let is_info = matches!(e, Event::Text { level, .. } if *level >= 5);
        let j = event_json(e);
        let what = j["what"].as_str().unwrap_or("").to_string();
        let n = seen.entry(what).or_insert((0, e.t(), e.t()));
        n.0 += 1;
        n.2 = e.t();
        if n.0 > 2 {
            continue;
        }
        if is_info {
            info += 1;
            if info > keep_info {
                dropped += 1;
                continue;
            }
        }
        if out.len() >= 150 {
            dropped += 1;
            continue;
        }
        out.push(j);
    }
    let mut repeats: Vec<_> = seen.into_iter().filter(|(_, n)| n.0 > 2).collect();
    repeats.sort_by(|a, b| a.1 .1.total_cmp(&b.1 .1));
    for (what, (n, t0, t1)) in repeats.into_iter().take(30) {
        out.push(
            json!({"what": what, "repeated": n, "firstT": round(t0, 1), "lastT": round(t1, 1)}),
        );
    }
    (out, dropped)
}

fn mode_at(log: &ReviewLog, t: f64) -> Option<String> {
    log.info()
        .modes
        .iter()
        .rev()
        .find(|m| m.t0 <= t)
        .map(|m| m.name.clone())
}

/// How attitude followed its target (ArduPilot ATT DesRoll/DesPitch).
fn tracking(log: &ReviewLog) -> Option<Value> {
    if log.info().format != Format::DataFlash {
        return None;
    }
    let mut out = Map::new();
    for (axis, des, act) in [("roll", "DesRoll", "Roll"), ("pitch", "DesPitch", "Pitch")] {
        let (Some(d), Some(a)) = (log.col("ATT", des), log.col("ATT", act)) else {
            continue;
        };
        let n = d.v.len().min(a.v.len());
        let mut sq = 0.0;
        let mut k = 0usize;
        let mut worst = (0.0f64, 0.0f64);
        for i in 0..n {
            if !log.info().armed.is_empty() && !log.armed_at(a.t[i]) {
                continue;
            }
            let e = (d.v[i] - a.v[i]).abs();
            if !e.is_finite() {
                continue;
            }
            sq += e * e;
            k += 1;
            if e > worst.0 {
                worst = (e, a.t[i]);
            }
        }
        if k > 0 {
            out.insert(
                axis.into(),
                json!({"rmsErrorDeg": round((sq / k as f64).sqrt(), 2), "maxErrorDeg": round(worst.0, 1), "tMax": round(worst.1, 1)}),
            );
        }
    }
    (!out.is_empty()).then(|| {
        out.insert(
            "note".into(),
            json!("Desired vs actual attitude while armed. RMS under ~2 deg is a good tune; over ~5 deg, or a max over ~20 deg outside flips, means poor tracking (tune, vibration, a weak motor or CG)."),
        );
        Value::Object(out)
    })
}

/// Motor/servo outputs while armed: which ones hit the top, and how evenly
/// the motors worked (a motor working harder than the rest points to a bad
/// motor, prop, a bent arm or the centre of gravity).
fn outputs(log: &ReviewLog) -> Option<Value> {
    let (key, fields): (String, Vec<String>) = match log.info().format {
        Format::DataFlash => (
            log.key("RCOU", 0)?,
            (1..=12).map(|i| format!("C{i}")).collect(),
        ),
        Format::ULog => (
            log.key("actuator_outputs", 0)?,
            (0..12).map(|i| format!("output[{i}]")).collect(),
        ),
        Format::Tlog => (
            log.key("SERVO_OUTPUT_RAW", 0)?,
            (1..=12).map(|i| format!("servo{i}_raw")).collect(),
        ),
    };
    let mut rows = Vec::new();
    for (i, f) in fields.iter().enumerate() {
        let Some(c) = log.column(&key, f) else {
            continue;
        };
        let c = armed_only(log, &c);
        let Some(s) = stats(&c) else { continue };
        let lo = s.get("min").and_then(Value::as_f64).unwrap_or(0.0);
        let hi = s.get("max").and_then(Value::as_f64).unwrap_or(0.0);
        // Unused outputs sit still; one held at full (> 1800 us) is evidence, not unused.
        if (hi - lo).abs() < 1.0 && hi <= 1800.0 && log.info().format != Format::ULog {
            continue;
        }
        if hi <= 0.0 {
            continue;
        }
        let top =
            c.v.iter()
                .filter(|v| **v >= hi - (hi - lo).abs() * 0.02 && hi > 1800.0)
                .count();
        let mut row = json!({"output": i + 1, "mean": s["mean"], "max": s["max"], "min": s["min"]});
        if hi > 1800.0 && !c.v.is_empty() {
            row["pctAtMax"] = round(100.0 * top as f64 / c.v.len() as f64, 1);
        }
        rows.push(row);
    }
    if rows.is_empty() {
        return None;
    }
    Some(json!({
        "from": key,
        "outputs": rows,
        "note": "Armed only. On a multicopter the motor outputs should have similar means; one output consistently higher than the others works harder (motor/prop/ESC/arm/CG problem). Time at the maximum means the vehicle ran out of thrust or control."
    }))
}

/// How the log ended: landed and disarmed, crash, or cut off in the air.
fn ending(log: &ReviewLog, vitals: &[(String, Column)]) -> Value {
    let info = log.info();
    let end = info.duration_s;
    let get = |id: &str| vitals.iter().find(|(k, _)| k == id).map(|(_, c)| c);
    let crash_err = info
        .events
        .iter()
        .find(|e| matches!(e, Event::Error { subsys: 12 | 25, code, .. } if *code > 0));
    let last_span = info.armed.last().copied();
    // The last arm/disarm event says how it ended; with none, an armed span
    // reaching the end of the log means it was still armed.
    let last_arm_event = info.events.iter().rev().find_map(|e| match e {
        Event::Armed { .. } => Some(true),
        Event::Disarmed { .. } => Some(false),
        _ => None,
    });
    let ended_armed = match last_arm_event {
        Some(armed) => armed && last_span.is_some_and(|s| s[1] >= end - 0.5),
        None => last_span.is_some_and(|s| s[1] >= end - 0.5),
    };
    let t_end = last_span.map(|s| s[1]).unwrap_or(end);
    let mut v = Map::new();
    v.insert("logEndsAt".into(), round(end, 1));
    v.insert(
        "lastDisarmAt".into(),
        last_span
            .filter(|_| !ended_armed)
            .map(|s| round(s[1], 1))
            .unwrap_or(Value::Null),
    );
    v.insert("armedAtEndOfLog".into(), json!(ended_armed));
    if let Some(m) = mode_at(log, t_end) {
        v.insert("modeAtEnd".into(), json!(m));
    }
    // The last 5 s of flight.
    let w0 = (t_end - 5.0).max(0.0);
    let mut flags: Vec<String> = Vec::new();
    let mut max_tilt = 0.0f64;
    for id in ["roll", "pitch"] {
        if let Some(c) = get(id) {
            let (_, vs) = c.slice(w0, t_end + 0.5);
            for x in vs {
                if x.is_finite() {
                    max_tilt = max_tilt.max(x.abs());
                }
            }
        }
    }
    if max_tilt > 0.0 {
        v.insert("maxTiltLast5sDeg".into(), round(max_tilt, 0));
    }
    let mut alt_above_start = None;
    let mut sink = None;
    if let Some(a) = get("alt") {
        let (ts, vs) = a.slice(w0, t_end + 0.5);
        if let (Some(&first), Some(&last)) = (vs.first(), vs.last()) {
            let start = a.v.first().copied().unwrap_or(0.0);
            alt_above_start = Some(last - start);
            v.insert("altAtEnd".into(), round(last - start, 1));
            v.insert("altChangeLast5s".into(), round(last - first, 1));
            // Fastest fall over any 1 s in the window.
            let mut worst = 0.0f64;
            let mut j = 0;
            for i in 0..ts.len() {
                while j < i && ts[i] - ts[j] > 1.0 {
                    j += 1;
                }
                if ts[i] - ts[j] >= 0.5 {
                    worst = worst.min((vs[i] - vs[j]) / (ts[i] - ts[j]));
                }
            }
            sink = Some(-worst);
            v.insert("maxSinkRateLast5s".into(), round(-worst, 1));
        }
    }
    if let Some(e) = crash_err {
        flags.push(format!(
            "the flight controller logged {}",
            event_json(e)["what"].as_str().unwrap_or("")
        ));
    }
    if ended_armed && alt_above_start.is_some_and(|a| a > 3.0) {
        flags.push("the log stops while armed and in the air: power was lost (brownout, battery or power module failure) or the vehicle hit something hard".into());
    } else if ended_armed {
        flags.push(
            "the log stops while still armed (power removed or board reset before disarming)"
                .into(),
        );
    }
    if max_tilt > 60.0 && info.vehicle == VehicleClass::Copter {
        flags.push(format!(
            "attitude reached {max_tilt:.0} deg in the last seconds (flipped or tumbling)"
        ));
    }
    if sink.is_some_and(|s| s > 6.0) {
        flags.push(format!(
            "fell at {:.1} m/s in the last seconds",
            sink.unwrap_or(0.0)
        ));
    }
    // The moment things went wrong, when that wasn't at the very end (a
    // vehicle that crashed and sat there armed): first loss of attitude or
    // fast fall in the air, or the autopilot's own crash report.
    if let Some((t, why)) = incident(log, vitals, crash_err.map(|e| e.t()), ended_armed) {
        flags.push(format!("incident at {t:.1} s: {why}"));
        let ev: Vec<Value> = info
            .events
            .iter()
            .filter(|e| e.t() >= t - 15.0 && e.t() <= t + 5.0)
            .map(event_json)
            .collect();
        v.insert(
            "incident".into(),
            json!({"t": round(t, 1), "what": why, "mode": mode_at(log, t), "events": ev, "next": "call log_moment at this t (before 10, after 5) to see attitude, motors, battery and height around it"}),
        );
    }
    let landed = info
        .events
        .iter()
        .any(|e| matches!(e, Event::Event { id: 18, .. }));
    let verdict = if crash_err.is_some()
        || v.contains_key("incident")
        || (!flags.is_empty()
            && (max_tilt > 60.0
                || sink.is_some_and(|s| s > 6.0)
                || ended_armed && alt_above_start.is_some_and(|a| a > 3.0)))
    {
        "abnormal: likely crash, loss of control or power loss (see flags)"
    } else if ended_armed {
        "log cut off while armed"
    } else if landed || alt_above_start.is_some_and(|a| a.abs() < 2.0) {
        "normal: landed and disarmed"
    } else if last_span.is_none() {
        "never armed (bench / ground session)"
    } else {
        "disarmed"
    };
    v.insert("verdict".into(), json!(verdict));
    if !flags.is_empty() {
        v.insert("flags".into(), json!(flags));
    }
    // The texts and errors of the last 15 s before the end of flight.
    let last: Vec<Value> = info
        .events
        .iter()
        .filter(|e| e.t() >= t_end - 15.0 && e.t() <= t_end + 2.0)
        .map(event_json)
        .collect();
    if !last.is_empty() {
        v.insert("eventsLast15s".into(), json!(last));
    }
    Value::Object(v)
}

/// When the flight went wrong: tilt past 60 degrees (copters), a fall
/// faster than 6 m/s while in the air, or the autopilot's crash report.
/// A plane may descend that fast on purpose, so for anything but a copter a
/// fast fall only counts when the log also ends armed (it never landed and
/// disarmed).
fn incident(
    log: &ReviewLog,
    vitals: &[(String, Column)],
    crash_t: Option<f64>,
    ended_armed: bool,
) -> Option<(f64, String)> {
    let get = |id: &str| vitals.iter().find(|(k, _)| k == id).map(|(_, c)| c);
    let alt = get("alt");
    let start = alt.and_then(|a| a.v.first().copied()).unwrap_or(0.0);
    let in_air = |t: f64| {
        alt.and_then(|a| a.interp(t).or_else(|| a.at(t)))
            .is_some_and(|h| h - start > 1.5)
    };
    let mut best: Option<(f64, String)> = crash_t.map(|t| {
        (
            t,
            "the flight controller reported a crash / thrust loss".to_string(),
        )
    });
    let mut take = |t: f64, why: String| {
        if best.as_ref().is_none_or(|b| t < b.0) {
            best = Some((t, why));
        }
    };
    if log.info().vehicle == VehicleClass::Copter {
        for id in ["roll", "pitch"] {
            if let Some(c) = get(id) {
                if let Some(i) = (0..c.t.len())
                    .find(|&i| c.v[i].abs() > 60.0 && log.armed_at(c.t[i]) && in_air(c.t[i]))
                {
                    take(
                        c.t[i],
                        format!("{id} passed 60 deg ({:.0} deg) in the air", c.v[i]),
                    );
                }
            }
        }
    }
    let fall_counts = log.info().vehicle == VehicleClass::Copter || ended_armed;
    if let Some(a) = alt.filter(|_| fall_counts) {
        let mut j = 0;
        for i in 0..a.t.len() {
            while j < i && a.t[i] - a.t[j] > 1.0 {
                j += 1;
            }
            let dt = a.t[i] - a.t[j];
            if dt >= 0.5 && log.armed_at(a.t[i]) && a.v[j] - start > 3.0 {
                let rate = (a.v[j] - a.v[i]) / dt;
                if rate > 6.0 {
                    take(
                        a.t[j],
                        format!("fell at {rate:.1} m/s from {:.0} m", a.v[j] - start),
                    );
                    break;
                }
            }
        }
    }
    best
}

/// The whole log, summed up for a diagnosis.
pub fn digest(log: &ReviewLog) -> Value {
    let info = log.info();
    let report = analysis::analyze(log);
    let mut vitals_json = Map::new();
    let mut cols: Vec<(String, Column)> = Vec::new();
    for v in VITALS {
        let Some((c, from)) = vital(log, v) else {
            continue;
        };
        let flying = armed_only(log, &c);
        if let Some(mut s) = stats(if flying.v.is_empty() { &c } else { &flying }) {
            s.insert("unit".into(), json!(v.unit));
            s.insert("from".into(), json!(from));
            vitals_json.insert(v.id.into(), Value::Object(s));
        }
        cols.push((v.id.to_string(), c));
    }
    let (events, dropped) = events_json(&info.events, 40);
    let modes: Vec<Value> = info
        .modes
        .iter()
        .take(80)
        .map(|m| json!({"mode": m.name, "t0": round(m.t0, 1), "t1": round(m.t1, 1)}))
        .collect();
    let mut out = json!({
        "file": info.name,
        "format": info.format,
        "firmware": info.firmware,
        "vehicle": info.vehicle,
        "durationS": round(info.duration_s, 1),
        "flightTimeS": round(info.stats.flight_time_s, 1),
        "distanceM": round(info.stats.distance_m, 0),
        "maxAltM": round(info.stats.max_alt_m, 1),
        "maxSpeedMs": round(info.stats.max_speed_ms, 1),
        "startUtcUs": info.start_utc_us,
        "armed": info.armed.iter().map(|a| [round(a[0], 1), round(a[1], 1)]).collect::<Vec<_>>(),
        "modes": modes,
        "events": events,
        "report": report,
        "vitals": Value::Object(vitals_json),
        "ending": ending(log, &cols),
        "params": info.params,
        "times": "all times are seconds from the start of the log",
    });
    if dropped > 0 {
        out["eventsLeftOut"] = json!(format!(
            "{dropped} more INFO/NOTICE texts; ask log_window or log_events for a stretch"
        ));
    }
    if let Some(t) = tracking(log) {
        out["attitudeTracking"] = t;
    }
    if let Some(o) = outputs(log) {
        out["outputs"] = o;
    }
    out
}

/// Every event (errors and texts) between two times, at most 200.
pub fn events(log: &ReviewLog, t0: f64, t1: f64, query: &str) -> Value {
    let q = query.trim().to_lowercase();
    let list: Vec<Value> = log
        .info()
        .events
        .iter()
        .filter(|e| e.t() >= t0 && e.t() <= t1)
        .map(event_json)
        .filter(|e| q.is_empty() || e["what"].as_str().unwrap_or("").to_lowercase().contains(&q))
        .take(200)
        .collect();
    json!({ "from": round(t0, 1), "to": round(t1, 1), "events": list })
}

/// Messages and fields whose name contains `query` (any case).
pub fn find_fields(log: &ReviewLog, query: &str) -> Value {
    let q = query.trim().to_lowercase();
    let mut out = Vec::new();
    for m in &log.info().messages {
        let name_hit = m.key.to_lowercase().contains(&q);
        let fields: Vec<String> = m
            .fields
            .iter()
            .filter(|f| q.is_empty() || name_hit || f.name.to_lowercase().contains(&q))
            .map(|f| match &f.unit {
                Some(u) => format!("{} ({u})", f.name),
                None => f.name.clone(),
            })
            .collect();
        if fields.is_empty() {
            continue;
        }
        out.push(json!({"message": m.key, "fields": fields, "rateHz": round(m.rate_hz, 1), "count": m.count}));
        if out.len() >= 60 {
            break;
        }
    }
    json!({ "matches": out })
}

/// The key of a message given by key (`GPS[0]`) or name (`GPS`).
fn resolve_key(log: &ReviewLog, message: &str) -> Option<String> {
    let m = message.trim();
    if log.has(m) {
        return Some(m.to_string());
    }
    log.key(m, 0).or_else(|| {
        let u = m.to_lowercase();
        log.info()
            .messages
            .iter()
            .find(|x| x.key.to_lowercase() == u || x.name.to_lowercase() == u)
            .map(|x| x.key.clone())
    })
}

/// Whether a log field holds a geographic position (latitude/longitude),
/// in any of the formats. Those never go to the assistant.
pub fn is_position(message: &str, field: &str) -> bool {
    // uORB messages nest: `current.lat` of position_setpoint_triplet.
    let field = field.rsplit('.').next().unwrap_or(field);
    let f = field.to_ascii_lowercase();
    if f.starts_with("lat") && !f.starts_with("lateral")
        || f.starts_with("lon") && !f.starts_with("longitudinal")
        || f.starts_with("lng")
        // `ref_lat` of vehicle_local_position.
        || f.split('_')
            .any(|w| matches!(w, "lat" | "lon" | "lng" | "latitude" | "longitude"))
        // DataFlash prefixes them: HLat, TLng, OALat. PM's NLon counts loops.
        || field.ends_with("Lat")
        || field.ends_with("Lng")
        || field == "HLon"
    {
        return true;
    }
    // Under names that don't say so.
    let m = message
        .split('[')
        .next()
        .unwrap_or(message)
        .to_ascii_uppercase();
    match m.as_str() {
        // A command's place, and a guided target given as a location.
        "MAVC" => f == "x" || f == "y",
        "GUIP" => f == "px" || f == "py",
        "OABR" => matches!(f.as_str(), "dlt" | "dlg" | "olt" | "olg"),
        "COMMAND_LONG" | "VEHICLE_COMMAND" => f == "param5" || f == "param6",
        "ORBIT_EXECUTION_STATUS" | "ORBIT_STATUS" => f == "x" || f == "y",
        // Mission items carry latitude/longitude in x/y.
        _ => {
            (m.starts_with("MISSION_ITEM")
                || m.starts_with("SET_POSITION_TARGET_GLOBAL")
                || m.starts_with("POSITION_TARGET_GLOBAL")
                || m.starts_with("COMMAND_INT"))
                && (f == "x" || f == "y")
        }
    }
}

/// A text without the coordinates in it: each becomes "(not shared)".
/// ArduPilot's scripts write them as "POI 47.1234567, 11.1234567, ..." or as
/// they get them, times 1e7: "New target 471234567 111234567 ...".
fn no_place(text: &str) -> String {
    let of_number = |c: char| c.is_ascii_digit() || c == '.' || c == '-';
    let exact = |n: &str| n.split_once('.').is_some_and(|(_, d)| d.len() >= 5);
    let e7 = |n: &str| {
        let n = n.trim_start_matches('-');
        (8..=10).contains(&n.len()) && !n.contains(['.', '-'])
    };
    // One long whole number is a serial number or a time.
    let pair = text.split(|c| !of_number(c)).filter(|n| e7(n)).count() >= 2;
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = rest.find(of_number) {
        let (before, from) = rest.split_at(i);
        let end = from.find(|c| !of_number(c)).unwrap_or(from.len());
        let (number, after) = from.split_at(end);
        out.push_str(before);
        out.push_str(if exact(number) || pair && e7(number) {
            "(not shared)"
        } else {
            number
        });
        rest = after;
    }
    out + rest
}

/// A field between two times: statistics and a coarse shape (`points`
/// buckets of min/max), for looking at what a value did.
pub fn field_stats(
    log: &ReviewLog,
    message: &str,
    field: &str,
    t0: Option<f64>,
    t1: Option<f64>,
    armed: bool,
    points: usize,
) -> Value {
    let Some(key) = resolve_key(log, message) else {
        return json!({"error": format!("no message {message} in this log; use log_fields to find one")});
    };
    let fname = log
        .fields(&key)
        .into_iter()
        .find(|f| f == field || f.eq_ignore_ascii_case(field));
    let Some(fname) = fname else {
        return json!({"error": format!("{key} has no field {field}"), "fields": log.fields(&key)});
    };
    if is_position(&key, &fname) {
        return json!({"error": format!("{key}.{fname} is a position; positions are never shared with the assistant")});
    }
    // Every parameter in one column, those that hold a place among them.
    if ["PARM", "PARAM_"].iter().any(|m| key.starts_with(m)) {
        return json!({"error": format!("{key} holds the parameters; use log_params for them")});
    }
    let Some(col) = log.column(&key, &fname) else {
        return json!({"error": "could not read that field"});
    };
    let a = t0.unwrap_or(f64::NEG_INFINITY);
    let b = t1.unwrap_or(f64::INFINITY);
    if a.is_nan() || b.is_nan() || a > b {
        return json!({"error": "`from` must be before `to`"});
    }
    let (ts, vs) = col.slice(a, b);
    let mut c = Column {
        t: ts.to_vec(),
        v: vs.to_vec(),
    };
    if armed {
        c = armed_only(log, &c);
    }
    let unit = log
        .info()
        .messages
        .iter()
        .find(|m| m.key == key)
        .and_then(|m| m.fields.iter().find(|f| f.name == fname))
        .and_then(|f| f.unit.clone());
    let Some(s) = stats(&c) else {
        return json!({"message": key, "field": fname, "samples": 0});
    };
    let n = points.clamp(4, 120);
    let mut shape = Vec::new();
    if let (Some(&first), Some(&last)) = (c.t.first(), c.t.last()) {
        let span = (last - first).max(1e-6);
        let mut i = 0;
        for k in 0..n {
            let e = first + span * (k + 1) as f64 / n as f64;
            let mut lo = f64::INFINITY;
            let mut hi = f64::NEG_INFINITY;
            let s0 = first + span * k as f64 / n as f64;
            while i < c.t.len() && (c.t[i] <= e || k == n - 1) {
                if c.v[i].is_finite() {
                    lo = lo.min(c.v[i]);
                    hi = hi.max(c.v[i]);
                }
                i += 1;
            }
            if lo.is_finite() {
                shape.push(if (hi - lo).abs() < 1e-9 {
                    json!([round(s0, 1), num(lo)])
                } else {
                    json!([round(s0, 1), num(lo), num(hi)])
                });
            }
        }
    }
    json!({
        "message": key,
        "field": fname,
        "unit": unit,
        "samples": c.v.len(),
        "stats": s,
        "shape": shape,
        "shapeNote": "[t, value] or [t, min, max] per time bucket",
    })
}

/// A moment of the flight: events around `t`, the mode, and the vital signs
/// sampled across the window.
pub fn window(log: &ReviewLog, t: f64, before: f64, after: f64) -> Value {
    let t0 = (t - before.max(0.5)).max(0.0);
    let t1 = t + after.max(0.5);
    let steps = 12usize;
    let mut vit = Map::new();
    for v in VITALS {
        let Some((c, _)) = vital(log, v) else {
            continue;
        };
        let row: Vec<Value> = (0..=steps)
            .map(|k| {
                let tk = t0 + (t1 - t0) * k as f64 / steps as f64;
                c.interp(tk)
                    .or_else(|| c.at(tk))
                    .map(num)
                    .unwrap_or(Value::Null)
            })
            .collect();
        if row.iter().all(Value::is_null) {
            continue;
        }
        vit.insert(format!("{} ({})", v.id, v.unit), json!(row));
    }
    if let Some(key) = log
        .key("RCOU", 0)
        .or_else(|| log.key("actuator_outputs", 0))
        .or_else(|| log.key("SERVO_OUTPUT_RAW", 0))
    {
        for f in log.fields(&key) {
            if !(f.starts_with('C') || f.starts_with("output[") || f.ends_with("_raw")) {
                continue;
            }
            let Some(c) = log.column(&key, &f) else {
                continue;
            };
            let (_, vs) = c.slice(t0, t1);
            let moving = vs.iter().fold((f64::INFINITY, f64::NEG_INFINITY), |m, x| {
                (m.0.min(*x), m.1.max(*x))
            });
            // Skip outputs that sit still, but keep one held at full (> 1800 us).
            if !(moving.1 > 0.0 && (moving.1 - moving.0 > 1.0 || moving.1 > 1800.0)) {
                continue;
            }
            let row: Vec<Value> = (0..=steps)
                .map(|k| {
                    c.at(t0 + (t1 - t0) * k as f64 / steps as f64)
                        .map(num)
                        .unwrap_or(Value::Null)
                })
                .collect();
            vit.insert(format!("output {key}.{f}"), json!(row));
        }
    }
    let times: Vec<Value> = (0..=steps)
        .map(|k| round(t0 + (t1 - t0) * k as f64 / steps as f64, 1))
        .collect();
    let ev: Vec<Value> = log
        .info()
        .events
        .iter()
        .filter(|e| e.t() >= t0 && e.t() <= t1)
        .take(80)
        .map(event_json)
        .collect();
    json!({
        "from": round(t0, 1),
        "to": round(t1, 1),
        "mode": mode_at(log, t),
        "armed": log.armed_at(t),
        "times": times,
        "vitals": vit,
        "events": ev,
    })
}

/// A stored value as written: float32 precision (7 significant digits), no rounding beyond that.
fn exact(v: f64) -> Value {
    if !v.is_finite() {
        return Value::Null;
    }
    if v == v.trunc() && v.abs() < 1e15 {
        return json!(v as i64);
    }
    format!("{v:.6e}")
        .parse::<f64>()
        .map(|x| json!(x))
        .unwrap_or(Value::Null)
}

/// Parameters in the log whose name contains `query`.
pub fn find_params(log: &ReviewLog, query: &str) -> Value {
    let q = query.trim().to_uppercase();
    let mut seen = std::collections::BTreeMap::new();
    for (n, v) in log.params() {
        if q.is_empty() || n.to_uppercase().contains(&q) {
            seen.insert(n, v);
        }
    }
    let total = seen.len();
    let list: Map<String, Value> = seen
        .into_iter()
        .take(150)
        .map(|(n, v)| {
            let v = if coord_param(&n) {
                json!("a position, never shared with the assistant")
            } else {
                exact(v)
            };
            (n, v)
        })
        .collect();
    json!({"total": total, "params": list, "note": "values as stored when the log was written"})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::review::dataflash::writer::{Writer, V};

    #[test]
    fn err_words() {
        assert!(err_meaning(12, 1).contains("CRASH"));
        assert!(err_meaning(6, 1).contains("battery failsafe"));
        assert!(err_meaning(10, 5).contains("mode number 5"));
        assert_eq!(err_meaning(16, 0), "EKFCHECK: cleared / resolved");
        assert!(err_meaning(24, 0).contains("lane 0"));
        assert!(err_cleared(16, 0) && !err_cleared(24, 0) && !err_cleared(16, 2));
        assert_eq!(ev_meaning(18), "landed (land complete)");
    }

    /// ArduPilot opens its log at arming (LOG_DISARMED 0) and keeps the texts
    /// from before with their own times, but often not the ARM message: the
    /// "Arming motors" text is when it armed, not the log's start.
    #[test]
    fn arming_from_its_text() {
        let log = |disarm: bool| {
            let mut w = Writer::new();
            w.fmt(130, "MSG", "QZ", "TimeUS,Message");
            w.fmt(131, "EV", "QB", "TimeUS,Id");
            w.fmt(132, "CTUN", "Qf", "TimeUS,Alt");
            w.msg(
                "MSG",
                &[V::U(1_000), V::S("PreArm: Need Position Estimate")],
            );
            w.msg("MSG", &[V::U(5_000_000), V::S("Arming motors")]);
            for i in 0..30u64 {
                w.msg("CTUN", &[V::U(1_000 + i * 1_000_000), V::F(0.0)]);
            }
            if disarm {
                w.msg("EV", &[V::U(20_000_000), V::U(11)]);
            }
            ReviewLog::from_bytes("a.bin".into(), w.buf).unwrap()
        };
        let a = log(true);
        assert_eq!(a.info().armed.len(), 1);
        assert!(
            (a.info().armed[0][0] - 5.0).abs() < 0.01 && (a.info().armed[0][1] - 20.0).abs() < 0.01,
            "{:?}",
            a.info().armed
        );
        // Never disarmed (crashed and sat there): armed from the text to the end.
        let b = log(false);
        assert_eq!(b.info().armed.len(), 1);
        assert!(
            (b.info().armed[0][0] - 5.0).abs() < 0.01,
            "{:?}",
            b.info().armed
        );
        assert!(digest(&b)["ending"]["armedAtEndOfLog"].as_bool().unwrap());
    }

    /// A copter that climbs, then flips and falls: the digest calls it.
    #[test]
    fn crash_is_called() {
        let mut w = Writer::new();
        w.fmt(130, "MSG", "QZ", "TimeUS,Message");
        w.fmt(131, "ATT", "Qffff", "TimeUS,DesRoll,Roll,DesPitch,Pitch");
        w.fmt(132, "CTUN", "Qfff", "TimeUS,ThO,ThH,Alt");
        w.fmt(133, "ERR", "QBB", "TimeUS,Subsys,ECode");
        w.fmt(134, "EV", "QB", "TimeUS,Id");
        w.msg("MSG", &[V::U(1_000), V::S("ArduCopter V4.6.0 (abcdef01)")]);
        w.msg("EV", &[V::U(1_000_000), V::U(10)]);
        for i in 0..200u64 {
            let t = 1_000_000 + i * 100_000;
            let falling = i > 150;
            let alt = if falling {
                30.0 - (i - 150) as f64 * 1.2
            } else {
                (i as f64 * 0.2).min(30.0)
            };
            let roll = if falling { (i - 150) as f64 * 4.0 } else { 1.0 };
            w.msg(
                "ATT",
                &[V::U(t), V::F(0.0), V::F(roll), V::F(0.0), V::F(0.5)],
            );
            w.msg("CTUN", &[V::U(t), V::F(0.5), V::F(0.4), V::F(alt)]);
        }
        w.msg("ERR", &[V::U(21_000_000), V::U(12), V::U(1)]);
        w.msg("EV", &[V::U(21_050_000), V::U(11)]);
        let log = ReviewLog::from_bytes("crash.bin".into(), w.buf).unwrap();
        let d = digest(&log);
        let end = &d["ending"];
        assert!(
            end["verdict"].as_str().unwrap().starts_with("abnormal"),
            "{end}"
        );
        assert!(end["flags"][0].as_str().unwrap().contains("CRASH"), "{end}");
        assert!(end["maxTiltLast5sDeg"].as_f64().unwrap() > 60.0);
        assert!(d["vitals"]["roll"]["max"].as_f64().unwrap() > 60.0);
        assert!(
            d["attitudeTracking"]["roll"]["maxErrorDeg"]
                .as_f64()
                .unwrap()
                > 60.0
        );
        // No position anywhere.
        let s = d.to_string();
        assert!(!s.contains("\"lat\"") && !s.contains("Lng"));
        // A closer look.
        let w = window(&log, 20.0, 5.0, 1.0);
        assert!(w["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["what"].as_str().unwrap().contains("CRASH")));
        let f = field_stats(&log, "CTUN", "alt", Some(0.0), None, true, 20);
        assert_eq!(f["field"], "Alt");
        assert!(f["stats"]["max"].as_f64().unwrap() >= 29.9);
        assert!(find_fields(&log, "desroll")["matches"][0]["message"] == "ATT");
        // Reversed bounds are a tool error, not a panic.
        let r = field_stats(&log, "CTUN", "Alt", Some(15.0), Some(5.0), false, 20);
        assert!(r["error"].is_string(), "{r}");
    }

    #[test]
    fn positions_stay_home() {
        for (m, f) in [
            ("GPS", "Lat"),
            ("GPS", "Lng"),
            ("GLOBAL_POSITION_INT", "lat"),
            ("GLOBAL_POSITION_INT", "lon"),
            ("vehicle_global_position", "latitude_deg"),
            ("MISSION_ITEM_INT", "x"),
            ("CMD", "Lng"),
            ("RFRN", "HLat"),
            ("RFRN", "HLon"),
            ("OABR", "DLt"),
            ("MAVC", "X"),
            ("GUIP", "pY"),
            ("COMMAND_LONG", "param5"),
            ("ORBIT_EXECUTION_STATUS", "x"),
            ("vehicle_command[0]", "param6"),
            ("orbit_status", "y"),
            ("vehicle_local_position", "ref_lat"),
            ("position_setpoint_triplet", "current.lon"),
        ] {
            assert!(is_position(m, f), "{m}.{f}");
        }
        for (m, f) in [
            ("GPS", "Alt"),
            ("CTUN", "Alt"),
            ("LOCAL_POSITION_NED", "x"),
            ("vehicle_local_position", "x"),
            ("ATT", "Roll"),
            ("PM", "NLon"),
            ("MAVC", "P1"),
            ("COMMAND_LONG", "param1"),
            ("position_setpoint_triplet", "current.vx"),
        ] {
            assert!(!is_position(m, f), "{m}.{f}");
        }
        let mut w = Writer::new();
        w.fmt(135, "GPS", "QLLf", "TimeUS,Lat,Lng,Alt");
        for i in 0..10u64 {
            w.msg(
                "GPS",
                &[
                    V::U(1_000_000 + i * 100_000),
                    V::I(-353_632_621),
                    V::I(1_491_652_374),
                    V::F(584.0),
                ],
            );
        }
        let log = ReviewLog::from_bytes("gps.bin".into(), w.buf).unwrap();
        let r = field_stats(&log, "GPS", "Lat", None, None, false, 10);
        assert!(r["error"].as_str().unwrap().contains("position"), "{r}");
        assert!(!r.to_string().contains("3536"));
        assert!(field_stats(&log, "GPS", "Alt", None, None, false, 10)["stats"].is_object());
    }

    /// The place spelled out in a text (ArduPilot's mount-poi script) or set
    /// in a parameter.
    #[test]
    fn positions_in_texts_and_parameters_stay_home() {
        let mut w = Writer::new();
        w.fmt(136, "MSG", "QZ", "TimeUS,Message");
        w.fmt(137, "PARM", "QNff", "TimeUS,Name,Value,Default");
        let poi = "POI -35.3632621, 149.1652374, 584.00 (asml)";
        let place = ["AHRS_ORIG_LAT", "SIH_LOC_LAT0"].map(|n| (n, -35.363_26));
        for (name, v) in place.into_iter().chain([("AHRS_EKF_TYPE", 3.0)]) {
            w.msg("PARM", &[V::U(1), V::S(name), V::F(v), V::F(0.0)]);
        }
        w.msg("MSG", &[V::U(1_000_000), V::S(poi)]);
        w.msg("MSG", &[V::U(2_000_000), V::S("Mission: 3 WP")]);
        let log = ReviewLog::from_bytes("poi.bin".into(), w.buf).unwrap();
        let all = events(&log, 0.0, 10.0, "");
        assert_eq!(
            all["events"][0]["what"],
            "POI (not shared), (not shared), 584.00 (asml)"
        );
        assert_eq!(all["events"][1]["what"], "Mission: 3 WP");
        let p = find_params(&log, "")["params"].clone();
        assert_eq!(p["AHRS_EKF_TYPE"], 3);
        let column = field_stats(&log, "PARM", "Value", None, None, false, 10);
        for out in [all, digest(&log), json!(p), column] {
            assert!(!out.to_string().contains("35.36"), "{out}");
        }
        for (text, want) in [
            ("Lat 35.3632621", "Lat (not shared)"),
            (
                "New target -353632621 1491652374 58400 frame 0",
                "New target (not shared) (not shared) 58400 frame 0",
            ),
            ("GPS 1: u-blox 1048576123", "GPS 1: u-blox 1048576123"),
            ("Alt 584.25 m, 2-3 left", "Alt 584.25 m, 2-3 left"),
        ] {
            assert_eq!(no_place(text), want);
        }
    }

    #[test]
    fn disarm_at_the_very_end_is_a_disarm() {
        let mut w = Writer::new();
        w.fmt(132, "CTUN", "Qfff", "TimeUS,ThO,ThH,Alt");
        w.fmt(134, "EV", "QB", "TimeUS,Id");
        w.msg("EV", &[V::U(1_000_000), V::U(10)]);
        for i in 0..=90u64 {
            w.msg(
                "CTUN",
                &[
                    V::U(1_000_000 + i * 100_000),
                    V::F(0.3),
                    V::F(0.4),
                    V::F(0.0),
                ],
            );
        }
        w.msg("EV", &[V::U(10_000_000), V::U(11)]);
        let log = ReviewLog::from_bytes("short.bin".into(), w.buf).unwrap();
        let end = &digest(&log)["ending"];
        assert_eq!(end["armedAtEndOfLog"], json!(false), "{end}");
        assert!(end["lastDisarmAt"].is_number(), "{end}");
    }

    #[test]
    fn params_keep_their_precision() {
        assert_eq!(exact(0.0036_f32 as f64), json!(0.0036));
        assert_eq!(exact(0.00012345678), json!(0.0001234568));
        assert_eq!(exact(57600.0), json!(57600));
    }
}

/// `MAVCRAFT_DIGEST_LOG=/path/to/log cargo test -p mavcraft-core --lib review::digest::print -- --nocapture`
/// prints what the assistant gets for a real log.
#[cfg(test)]
mod print {
    #[test]
    fn print() {
        let Ok(p) = std::env::var("MAVCRAFT_DIGEST_LOG") else {
            return;
        };
        let log = super::ReviewLog::open(std::path::Path::new(&p)).unwrap();
        println!(
            "{}",
            serde_json::to_string_pretty(&super::digest(&log)).unwrap()
        );
        if let Ok(t) = std::env::var("MAVCRAFT_DIGEST_AT") {
            println!(
                "{}",
                serde_json::to_string_pretty(&super::window(&log, t.parse().unwrap(), 10.0, 5.0))
                    .unwrap()
            );
        }
    }
}
