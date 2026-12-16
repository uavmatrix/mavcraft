//! ArduPilot 4.7 parameter names on the wire. With `SimOptions::ardupilot_47`
//! the simulator keeps its 4.6 parameters inside but shows and accepts them
//! under their 4.7 names and units (RTL_ALT 1500 cm is RTL_ALT_M 15 m), like a
//! vehicle upgraded to 4.7. The table is mavcraft-core's.

use std::collections::HashMap;
use std::sync::LazyLock;

use mavlink::dialects::ardupilotmega::MavParamType;

struct Table {
    /// 4.6 name → (4.7 name, factor from 4.6 to 4.7 units).
    to_new: HashMap<String, (String, f32)>,
    /// 4.7 name → 4.6 name.
    to_old: HashMap<String, String>,
}

const ARMING: &str = "ARMING_CHECK";
const CHECK_MASK: i64 = ((1 << 21) - 1) & !1;

static TABLE: LazyLock<Table> = LazyLock::new(|| {
    let j: serde_json::Value = serde_json::from_str(include_str!(
        "../../mavcraft-core/src/ardupilot_renames.json"
    ))
    .expect("ardupilot_renames.json");
    let mut t = Table {
        to_new: HashMap::new(),
        to_old: HashMap::new(),
    };
    let mut add = |o: &str, n: &str, k: f64| {
        t.to_new.insert(o.into(), (n.into(), k as f32));
        t.to_old.insert(n.into(), o.into());
    };
    for r in j["renames"].as_array().unwrap() {
        add(
            r[0].as_str().unwrap(),
            r[1].as_str().unwrap(),
            r[2].as_f64().unwrap(),
        );
    }
    for r in j["inverted"].as_array().unwrap() {
        add(r[0].as_str().unwrap(), r[1].as_str().unwrap(), 1.0);
    }
    t
});

/// A stored (4.6) parameter as a 4.7 vehicle reports it.
pub fn out(name: &str, val: f32, t: MavParamType) -> (String, f32, MavParamType) {
    let Some((new, k)) = TABLE.to_new.get(name) else {
        return (name.into(), val, t);
    };
    if name == ARMING {
        let c = val.round() as i64;
        let s = if c == 0 {
            -1
        } else if c & 1 != 0 {
            0
        } else {
            !c & CHECK_MASK
        };
        return (new.clone(), s as f32, MavParamType::MAV_PARAM_TYPE_INT32);
    }
    if *k == 1.0 {
        (new.clone(), val, t)
    } else {
        (new.clone(), val * k, MavParamType::MAV_PARAM_TYPE_REAL32)
    }
}

/// The stored (4.6) name for a name a ground station sent. `None` for a 4.6
/// name that 4.7 no longer has.
pub fn stored_name(name: &str) -> Option<&str> {
    if TABLE.to_new.contains_key(name) {
        return None;
    }
    Some(TABLE.to_old.get(name).map_or(name, |s| s.as_str()))
}

/// A value written under a 4.7 name, in the stored (4.6) unit.
pub fn stored_value(stored: &str, val: f32) -> f32 {
    let Some((_, k)) = TABLE.to_new.get(stored) else {
        return val;
    };
    if stored == ARMING {
        let s = val.round() as i64;
        let c = if s == 0 {
            1
        } else if s < 0 || s & CHECK_MASK == CHECK_MASK {
            0
        } else {
            !s & CHECK_MASK
        };
        return c as f32;
    }
    val / k
}
