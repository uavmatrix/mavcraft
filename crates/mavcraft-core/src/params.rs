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
use crate::param_names::{self, Alias};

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

/// The values a whole-number parameter type holds; None for the others.
pub fn int_range(ptype: u8) -> Option<(f64, f64)> {
    Some(match ptype {
        UINT8 => (0.0, u8::MAX.into()),
        INT8 => (i8::MIN.into(), i8::MAX.into()),
        UINT16 => (0.0, u16::MAX.into()),
        INT16 => (i16::MIN.into(), i16::MAX.into()),
        UINT32 => (0.0, u32::MAX.into()),
        INT32 => (i32::MIN.into(), i32::MAX.into()),
        _ => return None,
    })
}

/// Whether the value a vehicle answers with is the one written to it. PX4
/// sends whole numbers byte for byte; every other value travels as an f32,
/// which can't hold a large whole number exactly. A float may differ in its
/// last digits: a vehicle that keeps it in another unit rounds it twice.
pub fn same_on_wire(fw: Firmware, ptype: u8, wrote: f64, read: f64) -> bool {
    if int_range(ptype).is_none() {
        (wrote - read).abs() <= 1e-6 * wrote.abs().max(read.abs())
    } else if fw == Firmware::Px4 {
        wrote.round() == read.round()
    } else {
        wrote as f32 == read as f32
    }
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
    /// The parameters held when a new download started, until it is complete:
    /// pages still show them, so they can still be read and written.
    previous: BTreeMap<String, Param>,
    /// Firmware defaults, when known (ArduPilot's `@PARAM/param.pck?withdefaults=1`
    /// over MAVFTP, or the simulator). Kept across a re-download.
    pub defaults: BTreeMap<String, f64>,
}

/// A value as a parameter file has it. Values travel as 32-bit floats, and the
/// same number read as a 64-bit one prints its rounding (0.2 becomes
/// 0.20000000298023224): write the shortest text that gives the vehicle the
/// same value back, which is what was typed and what the pages show.
pub fn file_value(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e12 {
        return format!("{}", v as i64);
    }
    let short = v as f32;
    if f64::from(short) == v {
        format!("{short}")
    } else {
        // Not a 32-bit float (a whole number beyond its precision): as it is.
        format!("{v}")
    }
}

/// The name PX4 sends its parameter list's checksum under (MAVLink parameter
/// protocol, "_HASH_CHECK"): not a parameter.
pub const HASH_CHECK: &str = "_HASH_CHECK";

impl ParamStore {
    pub fn clear(&mut self) {
        self.total = 0;
        self.by_name.clear();
        self.seen_index.clear();
        self.previous.clear();
    }

    /// Start a new download of the same vehicle's parameters.
    pub fn begin_download(&mut self) {
        let mut held = std::mem::take(&mut self.previous);
        held.append(&mut self.by_name);
        self.clear();
        self.previous = held;
        self.downloading = true;
    }

    /// The download ended. Once it is complete, a parameter that did not
    /// arrive is one the vehicle no longer has. Returns what turned out to
    /// have changed when it is not complete: nobody reads the list then.
    pub fn end_download(&mut self, complete: bool) -> Vec<(String, f64)> {
        self.downloading = false;
        if complete {
            self.previous.clear();
            return Vec::new();
        }
        let old = |name: &str| self.previous.get(name).map(|p| p.value.to_bits());
        self.by_name
            .values()
            .filter(|p| old(&p.name).is_some_and(|v| v != p.value.to_bits()))
            .map(|p| (p.name.clone(), p.value))
            .collect()
    }

    pub fn len(&self) -> usize {
        self.by_name.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_name.is_empty()
    }

    /// Store a PARAM_VALUE. Returns (name, value) when that is news: another
    /// ground station on the same link that reads the list has the vehicle
    /// send every parameter again, and none of them changed.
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
        // PX4 ends its list with a checksum of it, for ground stations that
        // keep the list between connections. It is no setting: listed, it was
        // saved to parameter files and offered for editing.
        if name == HASH_CHECK {
            return None;
        }
        if p.param_index != u16::MAX {
            self.seen_index.insert(p.param_index);
        }
        let index = p.param_index;
        let before = self.by_name.insert(
            name.clone(),
            Param {
                name: name.clone(),
                value,
                ptype,
                index,
            },
        );
        let news = before.is_none_or(|b| b.value.to_bits() != value.to_bits());
        news.then_some((name, value))
    }

    /// The parameter stored under exactly this name.
    pub fn get(&self, name: &str) -> Option<&Param> {
        self.by_name.get(name)
    }

    /// The parameter to read or write for `name`: itself, or on ArduPilot its
    /// partner from another release (`RTL_ALT` ↔ `RTL_ALT_M`) with the
    /// conversion between the two. See [`crate::param_names`].
    pub fn resolve(&self, name: &str) -> Option<(&Param, Option<Alias>)> {
        self.resolve_in(&self.by_name, name)
            .or_else(|| self.resolve_in(&self.previous, name))
    }

    fn resolve_in<'a>(
        &self,
        list: &'a BTreeMap<String, Param>,
        name: &str,
    ) -> Option<(&'a Param, Option<Alias>)> {
        if let Some(p) = list.get(name) {
            return Some((p, None));
        }
        if self.firmware == Firmware::Px4 {
            return None;
        }
        let a = param_names::alias(name)?;
        list.get(a.name).map(|p| (p, Some(a)))
    }

    /// The value of `name` in that name's units, read from its partner when
    /// the vehicle uses the other release's name.
    pub fn value(&self, name: &str) -> Option<f64> {
        let (p, a) = self.resolve(name)?;
        Some(match a {
            Some(a) => a.from_partner.apply(p.value),
            None => p.value,
        })
    }

    pub fn list(&self) -> Vec<Param> {
        self.by_name.values().cloned().collect()
    }

    /// Every parameter the pages show, by name. While the list is read again
    /// (and after a read that was cut short) the ones that have not arrived
    /// yet come with the value they had before, so the list is never half.
    pub fn held(&self) -> Vec<Param> {
        let mut all = self.previous.clone();
        all.extend(self.by_name.iter().map(|(n, p)| (n.clone(), p.clone())));
        all.into_values().collect()
    }

    /// Up to `max` indices we have not received yet.
    pub fn missing(&self, max: usize) -> Vec<u16> {
        (0..self.total as u16)
            .filter(|i| !self.seen_index.contains(i))
            .take(max)
            .collect()
    }
}

/// One entry of ArduPilot's packed parameter file.
#[derive(Debug, Clone, PartialEq)]
pub struct PackedParam {
    pub name: String,
    pub value: f64,
    pub default: Option<f64>,
}

/// Parse ArduPilot's `param.pck` (MAVFTP `@PARAM/param.pck`, optionally
/// `?withdefaults=1`). Layout, little-endian: magic u16 (0x671b, or 0x671c with
/// defaults), num_params u16, total_params u16, then per parameter: a type byte
/// (low nibble type 1 i8, 2 i16, 3 i32, 4 f32; high nibble flags, bit 0 = has
/// default), a length byte (low nibble bytes shared with the previous name,
/// high nibble new bytes - 1), the new name bytes, the value and, if flagged,
/// the default. In a file with defaults, an entry without the flag is at its
/// default. Zero bytes may pad between entries.
pub fn parse_pck(data: &[u8]) -> Option<Vec<PackedParam>> {
    let rd16 =
        |i: usize| -> Option<u16> { Some(u16::from_le_bytes([*data.get(i)?, *data.get(i + 1)?])) };
    let magic = rd16(0)?;
    if magic != 0x671b && magic != 0x671c {
        return None;
    }
    let n = rd16(2)? as usize;
    let mut out = Vec::with_capacity(n);
    let mut i = 6;
    let mut last = String::new();
    let value = |t: u8, i: usize| -> Option<(f64, usize)> {
        let b = |k: usize| data.get(i + k).copied();
        Some(match t {
            1 => (b(0)? as i8 as f64, 1),
            2 => (i16::from_le_bytes([b(0)?, b(1)?]) as f64, 2),
            3 => (i32::from_le_bytes([b(0)?, b(1)?, b(2)?, b(3)?]) as f64, 4),
            4 => (f32::from_le_bytes([b(0)?, b(1)?, b(2)?, b(3)?]) as f64, 4),
            _ => return None,
        })
    };
    while out.len() < n {
        // Padding.
        while data.get(i) == Some(&0) {
            i += 1;
        }
        let tf = *data.get(i)?;
        let lens = *data.get(i + 1)?;
        i += 2;
        let (ptype, flags) = (tf & 0x0f, tf >> 4);
        let common = (lens & 0x0f) as usize;
        let len = (lens >> 4) as usize + 1;
        let mut name = last.get(..common)?.to_string();
        name.push_str(std::str::from_utf8(data.get(i..i + len)?).ok()?);
        i += len;
        let (v, sz) = value(ptype, i)?;
        i += sz;
        let default = if flags & 1 != 0 {
            let (d, sz) = value(ptype, i)?;
            i += sz;
            Some(d)
        } else {
            (magic == 0x671c).then_some(v)
        };
        // Floats are sent as f32; round to what the UI shows.
        let tidy = |x: f64| {
            if ptype == 4 {
                (x * 1e6).round() / 1e6
            } else {
                x
            }
        };
        out.push(PackedParam {
            name: name.clone(),
            value: tidy(v),
            default: default.map(tidy),
        });
        last = name;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_value_it_has_is_no_news() {
        let val = |name: &str, v: f32| PARAM_VALUE_DATA {
            param_id: name.into(),
            param_value: v,
            param_type:
                crate::mavlink::dialects::ardupilotmega::MavParamType::MAV_PARAM_TYPE_REAL32,
            param_count: 2,
            param_index: 0,
        };
        let mut s = ParamStore::default();
        let news = |v: f64| Some(("ANGLE_MAX".to_string(), v));
        assert_eq!(s.apply(&val("ANGLE_MAX", 30.0)), news(30.0));
        // Another ground station reads the list.
        assert_eq!(s.apply(&val("ANGLE_MAX", 30.0)), None);
        assert_eq!(s.apply(&val("ANGLE_MAX", 45.0)), news(45.0));
        // It changed during a download that failed: reported once at the end.
        s.begin_download();
        s.apply(&val("ANGLE_MAX", 50.0));
        s.apply(&val("RTL_ALT", 15.0));
        assert_eq!(s.end_download(false), [("ANGLE_MAX".to_string(), 50.0)]);
        s.begin_download();
        s.apply(&val("ANGLE_MAX", 60.0));
        assert_eq!(s.end_download(true), []);
        // One that is not a number doesn't change either.
        assert!(s.apply(&val("ANGLE_MAX", f32::NAN)).is_some());
        assert!(s.apply(&val("ANGLE_MAX", f32::NAN)).is_none());
        assert_eq!(s.len(), 1);
    }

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
    fn a_new_download_keeps_the_old_values_until_it_is_complete() {
        let val = |name: &str, value: f32| PARAM_VALUE_DATA {
            param_value: value,
            param_count: 1,
            param_index: 0,
            param_id: name.into(),
            param_type:
                crate::mavlink::dialects::ardupilotmega::MavParamType::MAV_PARAM_TYPE_REAL32,
        };
        let mut s = ParamStore::default();
        s.apply(&val("RTL_ALT_M", 15.0));
        s.apply(&val("GONE", 1.0));
        s.begin_download();
        assert!(s.is_empty());
        assert_eq!(s.value("RTL_ALT"), Some(1500.0));
        s.apply(&val("RTL_ALT_M", 20.0));
        assert_eq!(s.value("RTL_ALT"), Some(2000.0));
        // Cut short: what is still missing keeps its old value.
        s.end_download(false);
        s.begin_download();
        assert_eq!(s.value("GONE"), Some(1.0));
        s.apply(&val("RTL_ALT_M", 20.0));
        s.end_download(true);
        assert_eq!(s.value("GONE"), None);
        assert_eq!(s.value("RTL_ALT_M"), Some(20.0));
    }

    #[test]
    fn the_held_list_is_whole_while_it_is_read_again() {
        let val = |name: &str, value: f32, index: u16| PARAM_VALUE_DATA {
            param_value: value,
            param_count: 3,
            param_index: index,
            param_id: name.into(),
            param_type:
                crate::mavlink::dialects::ardupilotmega::MavParamType::MAV_PARAM_TYPE_REAL32,
        };
        let names = |list: Vec<Param>| -> Vec<(String, f64)> {
            list.into_iter().map(|p| (p.name, p.value)).collect()
        };
        let mut s = ParamStore::default();
        s.apply(&val("ANGLE_MAX", 3000.0, 0));
        s.apply(&val("BATT_CAPACITY", 3300.0, 1));
        s.apply(&val("GONE", 1.0, 2));
        let whole = names(s.held());
        assert_eq!(whole.len(), 3);
        // Read again: nothing has arrived yet, and a file saved now holds all of it.
        s.begin_download();
        assert!(s.list().is_empty());
        assert_eq!(names(s.held()), whole);
        // What has arrived comes with its new value, the rest as before.
        s.apply(&val("BATT_CAPACITY", 5000.0, 1));
        assert_eq!(s.list().len(), 1);
        assert_eq!(
            names(s.held()),
            vec![
                ("ANGLE_MAX".to_string(), 3000.0),
                ("BATT_CAPACITY".to_string(), 5000.0),
                ("GONE".to_string(), 1.0),
            ]
        );
        // Cut short: still whole.
        s.end_download(false);
        assert_eq!(s.held().len(), 3);
        // Complete: what the vehicle no longer has is gone.
        s.begin_download();
        s.apply(&val("ANGLE_MAX", 3000.0, 0));
        s.apply(&val("BATT_CAPACITY", 5000.0, 1));
        s.end_download(true);
        assert_eq!(names(s.held()), names(s.list()));
        assert_eq!(s.held().len(), 2);
    }

    #[test]
    fn a_file_has_the_value_as_typed_not_its_float_rounding() {
        // As they arrive: an f32 widened to f64.
        let sent = |v: f32| f64::from(v);
        assert_eq!(file_value(sent(0.2)), "0.2");
        assert_eq!(file_value(sent(0.135)), "0.135");
        assert_eq!(file_value(sent(-0.0036)), "-0.0036");
        assert_eq!(file_value(sent(1.1920929e-7)), "0.00000011920929");
        assert_eq!(file_value(sent(14.4)), "14.4");
        assert_eq!(file_value(sent(1234567.9)), "1234567.9");
        // Whole numbers have no decimals, however large the bitmask.
        assert_eq!(file_value(3.0), "3");
        assert_eq!(file_value(-1.0), "-1");
        assert_eq!(file_value(3553646610.0), "3553646610");
        // The text gives the vehicle the same 32-bit value back.
        for v in [
            0.2f32,
            0.1,
            0.3,
            1.0 / 3.0,
            9.80665,
            0.017453292,
            123.456,
            1e-9,
        ] {
            let text = file_value(sent(v));
            assert_eq!(text.parse::<f32>().unwrap(), v, "{text}");
            assert!(!text.contains('e'), "{text}");
        }
        // A number no 32-bit float holds is written as it is.
        assert_eq!(file_value(0.1), "0.1");
        assert_eq!(file_value(1.0000000001), "1.0000000001");
    }

    #[test]
    fn px4s_list_checksum_is_not_a_parameter() {
        let val = |name: &str, index: u16| PARAM_VALUE_DATA {
            param_value: 1.0,
            param_count: 2,
            param_index: index,
            param_id: name.into(),
            param_type:
                crate::mavlink::dialects::ardupilotmega::MavParamType::MAV_PARAM_TYPE_REAL32,
        };
        let mut s = ParamStore::default();
        assert!(s.apply(&val("MPC_XY_VEL_MAX", 0)).is_some());
        assert!(s.apply(&val("MPC_Z_VEL_MAX_UP", 1)).is_some());
        assert_eq!(s.apply(&val("_HASH_CHECK", u16::MAX)), None);
        let names: Vec<String> = s.list().into_iter().map(|p| p.name).collect();
        assert_eq!(names, ["MPC_XY_VEL_MAX", "MPC_Z_VEL_MAX_UP"]);
        assert_eq!(s.held().len(), 2);
        assert!(s.missing(10).is_empty());
    }

    #[test]
    fn answer_is_the_written_value() {
        assert!(same_on_wire(Firmware::Px4, REAL32, 0.1, 0.1f32 as f64));
        assert!(!same_on_wire(Firmware::Px4, REAL32, 10.0, 8.0));
        assert!(same_on_wire(Firmware::ArduPilot, REAL32, 0.0, 0.0));
        assert!(!same_on_wire(Firmware::ArduPilot, REAL32, 0.0, 0.0001));
        // 15.1 m kept in centimetres.
        let cm = 15.1f32 * 100.0;
        let back = (cm / 100.0) as f64;
        assert!(same_on_wire(Firmware::ArduPilot, REAL32, 15.1, back));
        assert!(!same_on_wire(Firmware::ArduPilot, REAL32, 15.1, 15.1001));
        assert!(same_on_wire(Firmware::Px4, UINT32, 2.0, 2.0));
        assert!(!same_on_wire(Firmware::Px4, UINT8, 22.0, 1.0));
        // PX4 answers exactly, so one off is another value.
        assert!(!same_on_wire(
            Firmware::Px4,
            INT32,
            20_000_001.0,
            20_000_000.0
        ));
        // ArduPilot sends whole numbers as f32: 20,000,001 can't come back.
        let back = 20_000_001.0f64 as f32 as f64;
        assert_ne!(back, 20_000_001.0);
        assert!(same_on_wire(Firmware::ArduPilot, INT32, 20_000_001.0, back));
        assert!(!same_on_wire(Firmware::ArduPilot, INT32, 5.0, 65540.0));
    }

    #[test]
    fn groups() {
        assert_eq!(group_of("BATT_CAPACITY"), "BATT");
        assert_eq!(group_of("SYSID_THISMAV"), "SYSID");
        assert_eq!(group_of("FORMAT_VERSION"), "FORMAT");
        assert_eq!(group_of("_X"), "_X");
        assert_eq!(group_of("ARMING"), "ARMING");
    }

    #[test]
    fn packed_params_with_defaults() {
        // Hand-built: RTL_ALT i16 1500 (default 1500), RTL_SPEED f32 0.5 (default 0),
        // then a pad byte and ARMING_CHECK i8 1, sent without one: it is at its default.
        let mut d = vec![0x1c, 0x67, 3, 0, 3, 0];
        d.extend([0x12, 0x60]);
        d.extend(b"RTL_ALT");
        d.extend(1500i16.to_le_bytes());
        d.extend(1500i16.to_le_bytes());
        d.extend([0x14, 0x44]);
        d.extend(b"SPEED");
        d.extend(0.5f32.to_le_bytes());
        d.extend(0f32.to_le_bytes());
        d.push(0);
        d.extend([0x01, 0xb0]);
        d.extend(b"ARMING_CHECK");
        d.push(1);
        let p = parse_pck(&d).unwrap();
        assert_eq!(
            p,
            vec![
                PackedParam {
                    name: "RTL_ALT".into(),
                    value: 1500.0,
                    default: Some(1500.0)
                },
                PackedParam {
                    name: "RTL_SPEED".into(),
                    value: 0.5,
                    default: Some(0.0)
                },
                PackedParam {
                    name: "ARMING_CHECK".into(),
                    value: 1.0,
                    default: Some(1.0)
                },
            ]
        );
        // The same entry in a file without defaults says nothing about one.
        let mut d = vec![0x1b, 0x67, 1, 0, 1, 0, 0x01, 0xb0];
        d.extend(b"ARMING_CHECK");
        d.push(1);
        assert_eq!(parse_pck(&d).unwrap()[0].default, None);
        assert!(parse_pck(&[0, 0, 0, 0, 0, 0]).is_none());
    }
}
