//! Parameters over the length of a log: what each one started as and every
//! change the log saw, with its time.
//!
//! - DataFlash: ArduPilot writes every parameter when a log starts and a
//!   `PARM` again whenever one is set.
//! - Telemetry log: every `PARAM_VALUE` the vehicle sent. A change that
//!   follows a `PARAM_SET` to the vehicle is marked as asked for; the others
//!   the autopilot made itself (a tune, a learned value, a script).
//! - ULog: the values in the header, then PX4's parameter messages in the
//!   data, which take the time of the data around them.
//!
//! The same value logged again is no change. Counters the autopilot keeps
//! itself (run time, flight time, boot count) change in every log; they are
//! marked so the graph can leave them out.

use std::collections::HashMap;

use serde::Serialize;

use super::{Column, Inner, ReviewLog};

/// A `PARAM_SET` this long before a new value is what asked for it.
const ASKED_WITHIN_S: f64 = 5.0;

/// One change of one parameter.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ParamChange {
    /// Seconds from the log start.
    pub t: f64,
    pub name: String,
    pub from: f64,
    pub to: f64,
    /// A ground station asked for it (telemetry logs only).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub asked: bool,
    /// A counter the autopilot keeps itself, not a setting.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub counter: bool,
}

/// Whether `name` is a value the autopilot keeps by itself while it runs and
/// nobody set: ArduPilot's statistics and the ground pressure it measures
/// when it starts, PX4's flight time and flight id.
pub fn is_counter(name: &str) -> bool {
    name.starts_with("STAT_")
        || name.starts_with("LND_FLIGHT_T_")
        || name == "COM_FLIGHT_UUID"
        || name.starts_with("GND_ABS_PRESS")
        || (name.starts_with("BARO") && name.ends_with("_GND_PRESS"))
}

/// The same number, where a value that isn't one equals another that isn't.
fn same(a: f64, b: f64) -> bool {
    a == b || (a.is_nan() && b.is_nan())
}

/// Whether a value of `name` seen at `t` answers one of the `sets`.
fn was_asked(sets: &[(f64, String)], name: &str, t: f64) -> bool {
    sets.iter()
        .any(|(ts, n)| n == name && *ts <= t && t - *ts <= ASKED_WITHIN_S)
}

/// The changes in a parameter log `(time, name, value)` in log order: each
/// value that differs from the one that parameter had before. A parameter
/// whose first value in the log answers a `PARAM_SET` was changed too, from a
/// value the log never had (`from` is NaN): a telemetry log that starts
/// without the full parameter list still shows what was set.
fn changes_of(log: &[(f64, String, f64)], sets: &[(f64, String)]) -> Vec<ParamChange> {
    let mut last: HashMap<&str, f64> = HashMap::new();
    let mut out = Vec::new();
    for (t, name, v) in log {
        let asked = || was_asked(sets, name, *t);
        let from = match last.insert(name.as_str(), *v) {
            Some(from) if !same(from, *v) => from,
            None if asked() => f64::NAN,
            _ => continue,
        };
        out.push(ParamChange {
            t: *t,
            name: name.clone(),
            from,
            to: *v,
            asked: asked(),
            counter: is_counter(name),
        });
    }
    out.sort_by(|a, b| a.t.total_cmp(&b.t));
    out
}

impl ReviewLog {
    /// Every value logged for every parameter, in log order.
    fn param_log(&self) -> Vec<(f64, String, f64)> {
        match &self.inner {
            Inner::Df(d) => d.param_log(&self.data),
            Inner::Ul(u) => u.param_log(),
            Inner::Tl(t) => t.param_log(),
        }
    }

    /// Every `PARAM_SET` a telemetry log has.
    fn param_sets(&self) -> Vec<(f64, String)> {
        match &self.inner {
            Inner::Tl(t) => t.param_sets(),
            _ => Vec::new(),
        }
    }

    /// Every parameter change the log saw, oldest first.
    pub fn param_changes(&self) -> Vec<ParamChange> {
        changes_of(&self.param_log(), &self.param_sets())
    }

    /// A parameter as a column: its value from the first time the log has it,
    /// then a sample at each change. None when the log never has it.
    pub fn param_column(&self, name: &str) -> Option<Column> {
        column_of(name, &self.param_log(), &self.param_sets())
    }
}

/// The values of `name` in a parameter log as a column.
fn column_of(name: &str, log: &[(f64, String, f64)], sets: &[(f64, String)]) -> Option<Column> {
    let mut col = Column::default();
    for (t, n, v) in log {
        if n != name || col.v.last().is_some_and(|l| same(*l, *v)) {
            continue;
        }
        let t = match col.t.last() {
            Some(last) => t.max(*last),
            // Somebody just set it: what it was before isn't in the log.
            None if was_asked(sets, name, *t) => *t,
            // Columns are in time order; a parameter written late in the
            // start-up dump still held its value from the start.
            None => 0.0,
        };
        col.t.push(t);
        col.v.push(*v);
    }
    (!col.t.is_empty()).then_some(col)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(rows: &[(f64, &str, f64)]) -> Vec<(f64, String, f64)> {
        rows.iter()
            .map(|(t, n, v)| (*t, n.to_string(), *v))
            .collect()
    }

    #[test]
    fn only_new_values_are_changes() {
        let l = log(&[
            (0.1, "ATC_RAT_RLL_P", 0.135),
            (0.1, "STAT_RUNTIME", 100.0),
            (0.2, "FENCE_ALT_MAX", f64::NAN),
            // The start-up dump again (a log that restarted): no change.
            (5.0, "ATC_RAT_RLL_P", 0.135),
            (5.0, "FENCE_ALT_MAX", f64::NAN),
            (40.0, "ATC_RAT_RLL_P", 0.15),
            (41.0, "STAT_RUNTIME", 130.0),
            (60.0, "ATC_RAT_RLL_P", 0.135),
        ]);
        let c = changes_of(&l, &[(39.5, "ATC_RAT_RLL_P".into())]);
        assert_eq!(c.len(), 3);
        assert_eq!(
            (c[0].t, c[0].name.as_str(), c[0].from, c[0].to),
            (40.0, "ATC_RAT_RLL_P", 0.135, 0.15)
        );
        assert!(c[0].asked && !c[0].counter);
        assert!(c[1].counter && !c[1].asked);
        // Back to the old value is a change too, and nobody asked for it.
        assert_eq!((c[2].from, c[2].to, c[2].asked), (0.15, 0.135, false));
    }

    #[test]
    fn a_set_parameter_the_log_never_had_before() {
        // A telemetry log that began after the parameters were read: the
        // first value it has for WPNAV_SPEED answers a PARAM_SET.
        let l = log(&[(12.0, "WPNAV_SPEED", 600.0), (13.0, "RTL_ALT", 1500.0)]);
        let c = changes_of(&l, &[(11.8, "WPNAV_SPEED".into())]);
        assert_eq!(c.len(), 1);
        assert!(c[0].from.is_nan() && c[0].to == 600.0 && c[0].asked);
        // Graphed from when it was set, not back to the start of the log. One
        // that was only read held its value all along.
        let sets = [(11.8, "WPNAV_SPEED".into())];
        assert_eq!(column_of("WPNAV_SPEED", &l, &sets).unwrap().t, [12.0]);
        assert_eq!(column_of("RTL_ALT", &l, &sets).unwrap().t, [0.0]);
        assert!(column_of("NOPE", &l, &sets).is_none());
        // As JSON the unknown value is null.
        let v = serde_json::to_value(&c[0]).unwrap();
        assert!(v["from"].is_null() && v["asked"] == true && v.get("counter").is_none());
    }

    #[test]
    fn counters() {
        assert!(is_counter("STAT_FLTTIME") && is_counter("LND_FLIGHT_T_LO"));
        assert!(is_counter("BARO1_GND_PRESS") && is_counter("GND_ABS_PRESS2"));
        assert!(!is_counter("ATC_RAT_RLL_P") && !is_counter("STATUS"));
        assert!(!is_counter("BARO1_GND_TEMP") && !is_counter("BARO_ALT_OFFSET"));
    }
}
