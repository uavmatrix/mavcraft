//! Any numeric field of any message the vehicle sends, by name, for gadgets.
//!
//! The reader keeps the latest copy of each message type (one clone and a map
//! insert per message). Field values are only extracted on request: the
//! catalog when the picker is open, and the handful of keys the gadgets show.
//!
//! A key is `MESSAGE.field`, or `MESSAGE.field[i]` for an array element,
//! e.g. `SERVO_OUTPUT_RAW.servo3_raw`, `EKF_STATUS_REPORT.velocity_variance`.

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
    by_name: HashMap<&'static str, Latest>,
}

impl LatestMessages {
    pub(crate) fn insert(&mut self, msg: &MavMessage) {
        let now = Instant::now();
        let name = key_name(msg);
        match self.by_name.get_mut(name) {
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

/// The name a message is kept under. Every battery keeps its own BATTERY_STATUS
/// (the first one under the plain name), so cells and temperatures of battery 2
/// don't overwrite battery 1's.
fn key_name(msg: &MavMessage) -> &'static str {
    match msg {
        MavMessage::BATTERY_STATUS(b) => BATTERY_NAMES
            .get(b.id as usize)
            .copied()
            .unwrap_or("BATTERY_STATUS"),
        _ => msg.message_name(),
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
    fn latest_max_age(&self) -> Option<Duration> {
        (!self.is_replaying()).then_some(STALE)
    }

    /// Every message type seen from the vehicle with its numeric fields, sorted by name.
    pub fn field_catalog(&self) -> Vec<MsgFields> {
        // Copy out under the lock, serialise outside it.
        let msgs: Vec<(&'static str, u32, f32, Duration, MavMessage)> = self.with_latest(|l| {
            l.by_name
                .iter()
                .map(|(n, e)| (*n, e.id, e.dt, e.at.elapsed(), e.msg.clone()))
                .collect()
        });
        let mut out: Vec<MsgFields> = msgs
            .into_iter()
            .map(|(name, id, dt, age, msg)| MsgFields {
                name: name.to_string(),
                id,
                hz: if dt > 0.0 && age < STALE {
                    1.0 / dt
                } else {
                    0.0
                },
                age_ms: age.as_millis() as u64,
                fields: serde_json::to_value(&msg)
                    .map(|v| numeric_fields(&v))
                    .unwrap_or_default(),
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
        let split: Vec<Option<(&str, &str)>> = keys.iter().map(|k| k.split_once('.')).collect();
        let msgs: HashMap<&str, MavMessage> = self.with_latest(|l| {
            split
                .iter()
                .flatten()
                .filter_map(|(m, _)| {
                    let e = l.by_name.get(m)?;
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
    fn latest_keeps_one_per_type() {
        let mut l = LatestMessages::default();
        l.insert(&servo());
        l.insert(&servo());
        assert_eq!(l.by_name.len(), 1);
        assert_eq!(l.by_name["SERVO_OUTPUT_RAW"].id, 36);
    }
}
