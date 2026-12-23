//! Any numeric field of any message the vehicle sends, by name, for gadgets.
//!
//! The reader keeps the latest copy of each message type (one clone and a map
//! insert per message). Field values are only extracted on request: the
//! catalog when the picker is open, and the handful of keys the gadgets show.
//!
//! A key is `MESSAGE.field`, or `MESSAGE.field[i]` for an array element,
//! e.g. `SERVO_OUTPUT_RAW.servo3_raw`, `EKF_STATUS_REPORT.velocity_variance`.
//! The message part may itself hold a dot (a named value's name), so split a
//! key at its last dot.
//!
//! Named values (NAMED_VALUE_FLOAT / NAMED_VALUE_INT, what Lua scripts and
//! companion computers send with `gcs:send_named_float`) are kept per name,
//! as `NAMED_VALUE_FLOAT#name` with the one field `value`, like Mission
//! Planner's `MAV_name` items.

use std::borrow::Cow;
use std::collections::HashMap;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::MavMessage;
use mavlink::Message;
use serde::Serialize;
use serde_json::Value;

use crate::gcs::Gcs;

/// Values older than this (on a live link) read as missing.
const STALE: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct Latest {
    id: u32,
    at: Instant,
    /// Smoothed interval between messages, seconds.
    dt: f32,
    msg: MavMessage,
}

/// The latest message of each type from the vehicle.
#[derive(Default, Clone)]
pub struct LatestMessages {
    by_name: HashMap<Cow<'static, str>, Latest>,
    /// How many distinct named values are kept (capped at [`NAMED_MAX`]).
    named: usize,
    /// High-rate capture for the tuning graph, while it is open.
    pub(crate) scope: Option<Scope>,
}

impl LatestMessages {
    pub(crate) fn insert(&mut self, msg: &MavMessage) {
        let now = Instant::now();
        let name = key_name(msg);
        if let Some(s) = &mut self.scope {
            s.capture(&name, msg, now);
        }
        match self.by_name.get_mut(name.as_ref()) {
            Some(e) => {
                let dt = now.duration_since(e.at).as_secs_f32();
                e.dt = if e.dt == 0.0 {
                    dt
                } else {
                    e.dt * 0.8 + dt * 0.2
                };
                e.at = now;
                e.msg = msg.clone();
            }
            None => {
                if is_named(&name) {
                    // A script that makes up a new name each time must not
                    // grow this map without end.
                    if self.named >= NAMED_MAX {
                        return;
                    }
                    self.named += 1;
                }
                self.by_name.insert(
                    name,
                    Latest {
                        id: msg.message_id(),
                        at: now,
                        dt: 0.0,
                        msg: msg.clone(),
                    },
                );
            }
        }
    }
}

/// Names of the second to ninth battery: `BATTERY_STATUS#2` and so on.
const BATTERY_NAMES: [&str; 9] = [
    "BATTERY_STATUS",
    "BATTERY_STATUS#2",
    "BATTERY_STATUS#3",
    "BATTERY_STATUS#4",
    "BATTERY_STATUS#5",
    "BATTERY_STATUS#6",
    "BATTERY_STATUS#7",
    "BATTERY_STATUS#8",
    "BATTERY_STATUS#9",
];

/// PID_TUNING per controller axis (`axis` 1 roll, 2 pitch, 3 yaw, 4 vertical
/// acceleration, 5 steering, 6 landing...): each axis keeps its own copy.
const PID_NAMES: [&str; 14] = [
    "PID_TUNING",
    "PID_TUNING#1",
    "PID_TUNING#2",
    "PID_TUNING#3",
    "PID_TUNING#4",
    "PID_TUNING#5",
    "PID_TUNING#6",
    "PID_TUNING#7",
    "PID_TUNING#8",
    "PID_TUNING#9",
    "PID_TUNING#10",
    "PID_TUNING#11",
    "PID_TUNING#12",
    "PID_TUNING#13",
];

/// Distinct named values kept per vehicle.
pub const NAMED_MAX: usize = 64;
const NVF: &str = "NAMED_VALUE_FLOAT#";
const NVI: &str = "NAMED_VALUE_INT#";

fn is_named(key: &str) -> bool {
    key.starts_with(NVF) || key.starts_with(NVI)
}

/// A named value's name as sent: up to 10 characters, NUL padded. Control
/// characters become `_`; an empty name gives `None`.
pub fn named_value_name(raw: &[u8]) -> Option<String> {
    let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
    let s: String = String::from_utf8_lossy(&raw[..end])
        .chars()
        .map(|c| if c.is_control() { '_' } else { c })
        .collect();
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

/// The name a message is kept under. Every battery keeps its own BATTERY_STATUS
/// (the first one under the plain name), so cells and temperatures of battery 2
/// don't overwrite battery 1's. PID_TUNING is kept per axis the same way, and
/// each named value under its name. SERVO_OUTPUT_RAW comes once per port: the
/// second one (outputs 17-32 on ArduPilot, AUX on PX4) has its own name.
fn key_name(msg: &MavMessage) -> Cow<'static, str> {
    Cow::Borrowed(match msg {
        MavMessage::BATTERY_STATUS(b) => BATTERY_NAMES
            .get(b.id as usize)
            .copied()
            .unwrap_or("BATTERY_STATUS"),
        MavMessage::PID_TUNING(p) => PID_NAMES
            .get(p.axis as usize)
            .copied()
            .unwrap_or("PID_TUNING"),
        MavMessage::NAMED_VALUE_FLOAT(n) => match named_value_name(n.name.as_ref()) {
            Some(name) => return Cow::Owned(format!("{NVF}{name}")),
            None => msg.message_name(),
        },
        MavMessage::NAMED_VALUE_INT(n) => match named_value_name(n.name.as_ref()) {
            Some(name) => return Cow::Owned(format!("{NVI}{name}")),
            None => msg.message_name(),
        },
        MavMessage::SERVO_OUTPUT_RAW(s) if s.port == 1 => "SERVO_OUTPUT_RAW#2",
        _ => msg.message_name(),
    })
}

/// One named value, for the fleet list (vehicle labels).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct NamedValue {
    pub name: String,
    pub value: f64,
    /// Sent as NAMED_VALUE_INT.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub int: bool,
}

impl LatestMessages {
    /// Every named value heard within `max_age` (all of them without one),
    /// sorted by name.
    pub(crate) fn named_values(&self, max_age: Option<Duration>) -> Vec<NamedValue> {
        if self.named == 0 {
            return Vec::new();
        }
        let mut out: Vec<NamedValue> = self
            .by_name
            .iter()
            .filter(|(_, e)| max_age.is_none_or(|a| e.at.elapsed() <= a))
            .filter_map(|(k, e)| {
                let (name, value, int) = match &e.msg {
                    MavMessage::NAMED_VALUE_FLOAT(n) => {
                        (k.strip_prefix(NVF)?, n.value as f64, false)
                    }
                    MavMessage::NAMED_VALUE_INT(n) => (k.strip_prefix(NVI)?, n.value as f64, true),
                    _ => return None,
                };
                value.is_finite().then(|| NamedValue {
                    name: name.to_string(),
                    value,
                    int,
                })
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name).then(a.int.cmp(&b.int)));
        out
    }
}

/// Samples kept per series between two drains (about 40 s at 100 Hz).
const SCOPE_CAP: usize = 4000;

/// Every value of a few fields as the messages arrive, for the tuning graph.
/// The UI drains it a few dozen times a second; nothing is captured unless a
/// graph is open.
#[derive(Clone, Default)]
pub struct Scope {
    t0: Option<Instant>,
    /// Message key name to (field, series index).
    watch: HashMap<String, Vec<(String, usize)>>,
    /// Per series: time (s since `t0`) and value, interleaved.
    bufs: Vec<Vec<f64>>,
}

/// New samples since the last drain, one flat `[t, v, t, v, ...]` list per
/// series in the order the keys were given; `now` is the capture clock.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ScopeData {
    pub now: f64,
    pub series: Vec<Vec<f64>>,
}

impl Scope {
    /// Watch `keys` (`MESSAGE.field`); keys without a dot are ignored.
    pub fn new(keys: &[String]) -> Self {
        let mut watch: HashMap<String, Vec<(String, usize)>> = HashMap::new();
        for (i, k) in keys.iter().enumerate() {
            if let Some((m, f)) = k.rsplit_once('.') {
                watch
                    .entry(m.to_string())
                    .or_default()
                    .push((f.to_string(), i));
            }
        }
        Self {
            t0: Some(Instant::now()),
            watch,
            bufs: vec![Vec::new(); keys.len()],
        }
    }

    fn secs(&self, at: Instant) -> f64 {
        self.t0
            .map(|t| at.saturating_duration_since(t).as_secs_f64())
            .unwrap_or(0.0)
    }

    fn capture(&mut self, name: &str, msg: &MavMessage, at: Instant) {
        let Some(fields) = self.watch.get(name) else {
            return;
        };
        let Ok(v) = serde_json::to_value(msg) else {
            return;
        };
        let t = self.secs(at);
        for (f, i) in fields {
            let Some(x) = pick(&v, f).filter(|x| x.is_finite()) else {
                continue;
            };
            let b = &mut self.bufs[*i];
            if b.len() >= SCOPE_CAP * 2 {
                b.drain(..SCOPE_CAP);
            }
            b.push(t);
            b.push(x);
        }
    }

    /// Take everything captured since the last drain.
    pub fn drain(&mut self) -> ScopeData {
        ScopeData {
            now: self.secs(Instant::now()),
            series: self.bufs.iter_mut().map(std::mem::take).collect(),
        }
    }
}

/// One message type and its numeric fields, for the picker.
#[derive(Debug, Clone, Serialize)]
pub struct MsgFields {
    pub name: String,
    pub id: u32,
    pub hz: f32,
    pub age_ms: u64,
    /// `(field, value)` in message order; arrays as `name[i]`.
    pub fields: Vec<(String, f64)>,
}

/// Numeric leaves of a serialised message. Booleans count as 0/1; enums,
/// text and nested objects are skipped. Char arrays (names) are skipped too.
pub fn numeric_fields(v: &Value) -> Vec<(String, f64)> {
    let mut out = Vec::new();
    let Value::Object(map) = v else { return out };
    for (k, v) in map {
        if k == "type" {
            continue;
        }
        match v {
            Value::Number(n) => out.extend(n.as_f64().map(|x| (k.clone(), x))),
            Value::Bool(b) => out.push((k.clone(), *b as u8 as f64)),
            Value::Array(a) if a.len() <= 64 && !looks_like_text(a) => {
                for (i, x) in a.iter().enumerate() {
                    if let Some(x) = x.as_f64() {
                        out.push((format!("{k}[{i}]"), x));
                    }
                }
            }
            _ => {}
        }
    }
    out
}

fn looks_like_text(a: &[Value]) -> bool {
    a.len() >= 8
        && a.iter()
            .any(|x| x.as_u64().is_some_and(|c| (65..=122).contains(&c)))
        && a.iter()
            .all(|x| x.as_u64().is_some_and(|c| c == 0 || (32..127).contains(&c)))
}

/// One field of a serialised message by name (`field` or `field[i]`).
pub fn pick(v: &Value, field: &str) -> Option<f64> {
    let (name, idx) = match field.strip_suffix(']').and_then(|f| f.split_once('[')) {
        Some((n, i)) => (n, Some(i.parse::<usize>().ok()?)),
        None => (field, None),
    };
    let x = v.get(name)?;
    let x = match idx {
        Some(i) => x.get(i)?,
        None => x,
    };
    match x {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(*b as u8 as f64),
        _ => None,
    }
}

impl Gcs {
    /// Capture every value of `keys` (`MESSAGE.field`) for the tuning graph,
    /// replacing what was watched before. An empty list stops capturing.
    pub fn scope_watch(&self, keys: &[String]) {
        let scope = (!keys.is_empty()).then(|| Scope::new(keys));
        self.inner.state.lock().unwrap().latest.scope = scope;
    }

    /// Samples captured since the last call (empty while nothing is watched).
    pub fn scope_drain(&self) -> ScopeData {
        let mut st = self.inner.state.lock().unwrap();
        match &mut st.latest.scope {
            Some(s) => s.drain(),
            None => ScopeData {
                now: 0.0,
                series: Vec::new(),
            },
        }
    }

    pub(crate) fn latest_max_age(&self) -> Option<Duration> {
        (!self.is_replaying()).then_some(STALE)
    }

    /// Every message type seen from the vehicle with its numeric fields, sorted by name.
    pub fn field_catalog(&self) -> Vec<MsgFields> {
        // Copy out under the lock, serialise outside it.
        let msgs: Vec<(String, u32, f32, Duration, MavMessage)> = self.with_latest(|l| {
            l.by_name
                .iter()
                .map(|(n, e)| (n.to_string(), e.id, e.dt, e.at.elapsed(), e.msg.clone()))
                .collect()
        });
        let mut out: Vec<MsgFields> = msgs
            .into_iter()
            .map(|(name, id, dt, age, msg)| MsgFields {
                fields: serde_json::to_value(&msg)
                    .map(|v| {
                        let mut f = numeric_fields(&v);
                        // A named value is just its value.
                        if is_named(&name) {
                            f.retain(|(k, _)| k == "value");
                        }
                        f
                    })
                    .unwrap_or_default(),
                name,
                id,
                hz: if dt > 0.0 && age < STALE {
                    1.0 / dt
                } else {
                    0.0
                },
                age_ms: age.as_millis() as u64,
            })
            .filter(|m| !m.fields.is_empty())
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    /// Current values of `keys` (`MESSAGE.field`); `None` when the message has
    /// not arrived (or went stale) or has no such numeric field.
    pub fn field_values(&self, keys: &[String]) -> Vec<Option<f64>> {
        let max_age = self.latest_max_age();
        let split: Vec<Option<(&str, &str)>> = keys.iter().map(|k| k.rsplit_once('.')).collect();
        let msgs: HashMap<&str, MavMessage> = self.with_latest(|l| {
            split
                .iter()
                .flatten()
                .filter_map(|(m, _)| {
                    let e = l.by_name.get(*m)?;
                    if max_age.is_some_and(|a| e.at.elapsed() > a) {
                        return None;
                    }
                    Some((*m, e.msg.clone()))
                })
                .collect()
        });
        let json: HashMap<&str, Value> = msgs
            .iter()
            .filter_map(|(m, msg)| Some((*m, serde_json::to_value(msg).ok()?)))
            .collect();
        split
            .iter()
            .map(|s| {
                let (m, f) = (*s)?;
                pick(json.get(m)?, f).filter(|x| x.is_finite())
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::*;

    fn servo() -> MavMessage {
        MavMessage::SERVO_OUTPUT_RAW(SERVO_OUTPUT_RAW_DATA {
            servo1_raw: 1100,
            servo3_raw: 1500,
            ..Default::default()
        })
    }

    #[test]
    fn numeric_leaves_and_pick() {
        let v = serde_json::to_value(servo()).unwrap();
        let f = numeric_fields(&v);
        assert!(f.contains(&("servo3_raw".into(), 1500.0)));
        assert!(!f.iter().any(|(k, _)| k == "type"));
        assert_eq!(pick(&v, "servo1_raw"), Some(1100.0));
        assert_eq!(pick(&v, "nope"), None);

        let s = MavMessage::STATUSTEXT(STATUSTEXT_DATA {
            text: [b'A'; 50].into(),
            ..Default::default()
        });
        let v = serde_json::to_value(s).unwrap();
        assert!(!numeric_fields(&v)
            .iter()
            .any(|(k, _)| k.starts_with("text")));
    }

    #[test]
    fn array_elements() {
        let m = MavMessage::ESC_TELEMETRY_1_TO_4(ESC_TELEMETRY_1_TO_4_DATA {
            rpm: [100, 200, 300, 400],
            ..Default::default()
        });
        let v = serde_json::to_value(m).unwrap();
        assert!(numeric_fields(&v).contains(&("rpm[2]".into(), 300.0)));
        assert_eq!(pick(&v, "rpm[3]"), Some(400.0));
        assert_eq!(pick(&v, "rpm[9]"), None);
        assert_eq!(pick(&v, "rpm[x]"), None);
    }

    #[test]
    fn each_battery_keeps_its_own_status() {
        let bat = |id: u8, mv: u16| {
            MavMessage::BATTERY_STATUS(BATTERY_STATUS_DATA {
                id,
                voltages: [mv; 10],
                ..Default::default()
            })
        };
        let mut l = LatestMessages::default();
        l.insert(&bat(0, 4100));
        l.insert(&bat(1, 3900));
        l.insert(&bat(42, 3000));
        assert_eq!(l.by_name.len(), 2);
        let v = |n: &str| serde_json::to_value(&l.by_name[n].msg).unwrap();
        assert_eq!(pick(&v("BATTERY_STATUS"), "voltages[0]"), Some(3000.0));
        assert_eq!(pick(&v("BATTERY_STATUS#2"), "voltages[0]"), Some(3900.0));
    }

    #[test]
    fn the_second_servo_port_has_its_own_name() {
        let port1 = MavMessage::SERVO_OUTPUT_RAW(SERVO_OUTPUT_RAW_DATA {
            port: 1,
            servo1_raw: 1900,
            ..Default::default()
        });
        let mut l = LatestMessages::default();
        l.insert(&servo());
        l.insert(&port1);
        let v = |n: &str| serde_json::to_value(&l.by_name[n].msg).unwrap();
        assert_eq!(pick(&v("SERVO_OUTPUT_RAW"), "servo1_raw"), Some(1100.0));
        assert_eq!(pick(&v("SERVO_OUTPUT_RAW#2"), "servo1_raw"), Some(1900.0));
    }

    fn pid(axis: PidTuningAxis, desired: f32) -> MavMessage {
        MavMessage::PID_TUNING(PID_TUNING_DATA {
            axis,
            desired,
            achieved: desired * 0.9,
            ..Default::default()
        })
    }

    #[test]
    fn pid_tuning_kept_per_axis() {
        let mut l = LatestMessages::default();
        l.insert(&pid(PidTuningAxis::PID_TUNING_ROLL, 10.0));
        l.insert(&pid(PidTuningAxis::PID_TUNING_PITCH, -5.0));
        let v = |n: &str| serde_json::to_value(&l.by_name[n].msg).unwrap();
        assert_eq!(pick(&v("PID_TUNING#1"), "desired"), Some(10.0));
        assert_eq!(pick(&v("PID_TUNING#2"), "desired"), Some(-5.0));
    }

    #[test]
    fn scope_captures_every_sample_until_drained() {
        let mut l = LatestMessages::default();
        l.insert(&pid(PidTuningAxis::PID_TUNING_ROLL, 1.0));
        l.scope = Some(Scope::new(&[
            "PID_TUNING#1.desired".into(),
            "PID_TUNING#1.achieved".into(),
            "PID_TUNING#2.desired".into(),
            "nodot".into(),
        ]));
        for i in 0..5 {
            l.insert(&pid(PidTuningAxis::PID_TUNING_ROLL, i as f32));
        }
        l.insert(&servo());
        let d = l.scope.as_mut().unwrap().drain();
        assert_eq!(d.series.len(), 4);
        let vals: Vec<f64> = d.series[0].chunks(2).map(|c| c[1]).collect();
        assert_eq!(vals, vec![0.0, 1.0, 2.0, 3.0, 4.0]);
        assert_eq!(d.series[1].len(), 10);
        assert!(d.series[2].is_empty() && d.series[3].is_empty());
        let times: Vec<f64> = d.series[0].chunks(2).map(|c| c[0]).collect();
        assert!(times.windows(2).all(|w| w[1] >= w[0]));
        assert!(d.now >= times[4]);
        // A second drain only has what came after the first.
        l.insert(&pid(PidTuningAxis::PID_TUNING_ROLL, 9.0));
        let d = l.scope.as_mut().unwrap().drain();
        assert_eq!(d.series[0].len(), 2);
        assert_eq!(d.series[0][1], 9.0);
    }

    #[test]
    fn scope_buffer_is_bounded() {
        let mut s = Scope::new(&["SERVO_OUTPUT_RAW.servo1_raw".into()]);
        for _ in 0..(SCOPE_CAP * 3) {
            s.capture("SERVO_OUTPUT_RAW", &servo(), Instant::now());
        }
        assert!(s.drain().series[0].len() <= SCOPE_CAP * 2);
    }

    fn nvf(name: &str, value: f32) -> MavMessage {
        let mut n = [0u8; 10];
        n[..name.len()].copy_from_slice(name.as_bytes());
        MavMessage::NAMED_VALUE_FLOAT(NAMED_VALUE_FLOAT_DATA {
            time_boot_ms: 1,
            value,
            name: n.into(),
        })
    }

    #[test]
    fn named_values_kept_per_name() {
        let mut l = LatestMessages::default();
        l.insert(&nvf("batt_temp", 31.5));
        l.insert(&nvf("rpm.main", 1200.0));
        l.insert(&nvf("batt_temp", 32.0));
        l.insert(&MavMessage::NAMED_VALUE_INT(NAMED_VALUE_INT_DATA {
            time_boot_ms: 1,
            value: -7,
            name: (*b"count\0\0\0\0\0").into(),
        }));
        // No name: kept under the plain message name, not as a named value.
        l.insert(&nvf("", 1.0));
        let v = |n: &str| serde_json::to_value(&l.by_name[n].msg).unwrap();
        assert_eq!(pick(&v("NAMED_VALUE_FLOAT#batt_temp"), "value"), Some(32.0));
        assert_eq!(
            pick(&v("NAMED_VALUE_FLOAT#rpm.main"), "value"),
            Some(1200.0)
        );
        assert_eq!(pick(&v("NAMED_VALUE_INT#count"), "value"), Some(-7.0));
        assert!(l.by_name.contains_key("NAMED_VALUE_FLOAT"));
        let named = l.named_values(None);
        let names: Vec<&str> = named.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["batt_temp", "count", "rpm.main"]);
        assert!(named[1].int && !named[0].int);
    }

    #[test]
    fn named_values_are_capped() {
        let mut l = LatestMessages::default();
        for i in 0..(NAMED_MAX + 20) {
            l.insert(&nvf(&format!("v{i}"), i as f32));
        }
        assert_eq!(l.named_values(None).len(), NAMED_MAX);
        // Known names still update.
        l.insert(&nvf("v0", 99.0));
        assert!(l
            .named_values(None)
            .iter()
            .any(|n| n.name == "v0" && n.value == 99.0));
    }

    #[test]
    fn named_value_names() {
        assert_eq!(named_value_name(b"abc\0\0"), Some("abc".into()));
        assert_eq!(named_value_name(b"0123456789"), Some("0123456789".into()));
        assert_eq!(named_value_name(b"a\x01b"), Some("a_b".into()));
        assert_eq!(named_value_name(b"\0\0"), None);
        assert_eq!(named_value_name(b"  "), None);
    }

    #[test]
    fn scope_watches_a_name_with_a_dot() {
        let mut l = LatestMessages {
            scope: Some(Scope::new(&["NAMED_VALUE_FLOAT#rpm.main.value".into()])),
            ..Default::default()
        };
        l.insert(&nvf("rpm.main", 5.0));
        let d = l.scope.as_mut().unwrap().drain();
        assert_eq!(d.series[0].len(), 2);
        assert_eq!(d.series[0][1], 5.0);
    }

    #[test]
    fn latest_keeps_one_per_type() {
        let mut l = LatestMessages::default();
        l.insert(&servo());
        l.insert(&servo());
        assert_eq!(l.by_name.len(), 1);
        assert_eq!(l.by_name["SERVO_OUTPUT_RAW"].id, 36);
    }
}
