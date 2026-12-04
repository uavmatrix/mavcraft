//! Parameter cache and value encoding.
//!
//! ArduPilot sends every parameter as a float holding the numeric value
//! ("cast" encoding). PX4 puts integer parameters' raw bytes into the float
//! ("bytewise" encoding). Both are handled here.

use std::collections::{BTreeMap, BTreeSet};

use mavlink::dialects::ardupilotmega::PARAM_VALUE_DATA;
use mavlink::types::CharArray;
use serde::Serialize;

use crate::autopilot::Firmware;

// MAV_PARAM_TYPE
pub const UINT8: u8 = 1;
pub const INT8: u8 = 2;
pub const UINT16: u8 = 3;
pub const INT16: u8 = 4;
pub const UINT32: u8 = 5;
pub const INT32: u8 = 6;
pub const REAL32: u8 = 9;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Param {
    pub name: String,
    pub value: f64,
    /// MAV_PARAM_TYPE
    pub ptype: u8,
    pub index: u16,
}

impl Param {
    pub fn is_integer(&self) -> bool {
        self.ptype != REAL32 && self.ptype != 10
    }
}

pub fn id_str(id: &CharArray<16>) -> String {
    id.to_str().unwrap_or("").trim_end_matches('\0').to_string()
}

pub fn decode(fw: Firmware, ptype: u8, raw: f32) -> f64 {
    if fw != Firmware::Px4 {
        return raw as f64;
    }
    let b = raw.to_le_bytes();
    match ptype {
        UINT8 => b[0] as f64,
        INT8 => b[0] as i8 as f64,
        UINT16 => u16::from_le_bytes([b[0], b[1]]) as f64,
        INT16 => i16::from_le_bytes([b[0], b[1]]) as f64,
        UINT32 => u32::from_le_bytes(b) as f64,
        INT32 => i32::from_le_bytes(b) as f64,
        _ => raw as f64,
    }
}

pub fn encode(fw: Firmware, ptype: u8, value: f64) -> f32 {
    if fw != Firmware::Px4 {
        return value as f32;
    }
    let bytes: [u8; 4] = match ptype {
        UINT8 => [value as u8, 0, 0, 0],
        INT8 => [value as i8 as u8, 0, 0, 0],
        UINT16 => {
            let v = (value as u16).to_le_bytes();
            [v[0], v[1], 0, 0]
        }
        INT16 => {
            let v = (value as i16).to_le_bytes();
            [v[0], v[1], 0, 0]
        }
        UINT32 => (value as u32).to_le_bytes(),
        INT32 => (value as i32).to_le_bytes(),
        _ => return value as f32,
    };
    f32::from_le_bytes(bytes)
}

/// The tree group a parameter belongs to: the text before the first `_`
/// (`BATT_CAPACITY` → `BATT`), or the whole name when there is none.
pub fn group_of(name: &str) -> &str {
    match name.find('_') {
        Some(i) if i > 0 => &name[..i],
        _ => name,
    }
}

#[derive(Default)]
pub struct ParamStore {
    pub firmware: Firmware,
    pub total: usize,
    pub downloading: bool,
    by_name: BTreeMap<String, Param>,
    seen_index: BTreeSet<u16>,
}

impl Default for Firmware {
    fn default() -> Self {
        Firmware::Generic
    }
}

impl ParamStore {
    pub fn clear(&mut self) {
        self.total = 0;
        self.by_name.clear();
        self.seen_index.clear();
    }

    pub fn len(&self) -> usize {
        self.by_name.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_name.is_empty()
    }

    /// Store a PARAM_VALUE. Returns (name, value) when it was stored.
    pub fn apply(&mut self, p: &PARAM_VALUE_DATA) -> Option<(String, f64)> {
        let name = id_str(&p.param_id);
        if name.is_empty() {
            return None;
        }
        let ptype = p.param_type as u8;
        let value = decode(self.firmware, ptype, p.param_value);
        if p.param_count != u16::MAX && p.param_count > 0 {
            self.total = p.param_count as usize;
        }
        if p.param_index != u16::MAX {
            self.seen_index.insert(p.param_index);
        }
        let index = p.param_index;
        self.by_name.insert(
            name.clone(),
            Param {
                name: name.clone(),
                value,
                ptype,
                index,
            },
        );
        Some((name, value))
    }

    pub fn get(&self, name: &str) -> Option<&Param> {
        self.by_name.get(name)
    }

    pub fn list(&self) -> Vec<Param> {
        self.by_name.values().cloned().collect()
    }

    /// Up to `max` indices we have not received yet.
    pub fn missing(&self, max: usize) -> Vec<u16> {
        (0..self.total as u16)
            .filter(|i| !self.seen_index.contains(i))
            .take(max)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn px4_bytewise() {
        for v in [0.0, 1.0, -5.0, 1234567.0] {
            let raw = encode(Firmware::Px4, INT32, v);
            assert_eq!(decode(Firmware::Px4, INT32, raw), v);
        }
        assert_eq!(decode(Firmware::ArduPilot, INT32, 3.0), 3.0);
        assert_eq!(encode(Firmware::ArduPilot, INT8, 3.0), 3.0);
    }

    #[test]
    fn groups() {
        assert_eq!(group_of("BATT_CAPACITY"), "BATT");
        assert_eq!(group_of("SYSID_THISMAV"), "SYSID");
        assert_eq!(group_of("FORMAT_VERSION"), "FORMAT");
        assert_eq!(group_of("_X"), "_X");
        assert_eq!(group_of("ARMING"), "ARMING");
    }
}
