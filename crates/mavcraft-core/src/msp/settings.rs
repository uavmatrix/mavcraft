//! Settings by name on iNav and Betaflight boards, the way their CLIs name
//! them (`serialrx_provider`, `min_check`...).
//!
//! - iNav: MSP2_COMMON_SETTING_INFO answers a setting's type, range, lookup
//!   names and raw value in one reply; MSP2_COMMON_SET_SETTING writes the
//!   raw value, which iNav range-checks (fc_msp.c mspSettingInfoCommand,
//!   mspSetSettingCommand, fc/settings.h). Unknown names get an error frame.
//! - Betaflight 2026.12: MSP2_CLI_SETTING reads and writes "name = value"
//!   text, MSP2_CLI_SETTING_INFO describes it (see [`super::ports`]).
//!
//! Both come out as [`MspSetting`]: the value as the CLI would print it.

use serde::{Deserialize, Serialize};

/// MSP commands used here (iNav; Betaflight's are in [`super::ports::cmd`]).
pub mod cmd {
    pub const INAV_SET_SETTING: u16 = 0x1004;
    pub const INAV_SETTING_INFO: u16 = 0x1007;
}

/// A setting read from the board. `value` is `None` when this build doesn't
/// have the setting.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MspSetting {
    pub name: String,
    pub value: Option<String>,
    /// The names a lookup setting takes, else empty.
    pub values: Vec<String>,
    /// The range of a number setting.
    pub min: Option<f64>,
    pub max: Option<f64>,
}

impl MspSetting {
    pub fn missing(name: &str) -> MspSetting {
        MspSetting {
            name: name.to_string(),
            value: None,
            values: Vec::new(),
            min: None,
            max: None,
        }
    }
}

/// iNav value types (fc/settings.h `setting_type_e`, the low 3 bits).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InavType {
    U8,
    I8,
    U16,
    I16,
    U32,
    Float,
    String,
}

impl InavType {
    fn from_byte(b: u8) -> Option<InavType> {
        Some(match b & 0x07 {
            0 => InavType::U8,
            1 => InavType::I8,
            2 => InavType::U16,
            3 => InavType::I16,
            4 => InavType::U32,
            5 => InavType::Float,
            6 => InavType::String,
            _ => return None,
        })
    }
}

/// An iNav MSP2_COMMON_SETTING_INFO reply.
#[derive(Debug, Clone, PartialEq)]
pub struct InavInfo {
    pub name: String,
    pub kind: InavType,
    /// MODE_LOOKUP (0x40 in the mode byte): `names[v - min]`.
    pub names: Vec<String>,
    pub min: i32,
    pub max: u32,
    pub raw: Vec<u8>,
}

fn cstr(b: &[u8]) -> Option<(String, &[u8])> {
    let n = b.iter().position(|c| *c == 0)?;
    Some((String::from_utf8_lossy(&b[..n]).into_owned(), &b[n + 1..]))
}

/// Parse MSP2_COMMON_SETTING_INFO: name\0, u16 pgn, type, section, mode,
/// i32 min, u32 max, u16 index, profile and profile count, the lookup names
/// (each \0-ended, min..=max) when mode is lookup, then the raw value.
pub fn inav_info(p: &[u8]) -> Option<InavInfo> {
    let (name, rest) = cstr(p)?;
    let h = rest.get(..17)?;
    let kind = InavType::from_byte(h[2])?;
    let lookup = h[4] & 0xC0 == 0x40;
    let min = i32::from_le_bytes(h[5..9].try_into().ok()?);
    let max = u32::from_le_bytes(h[9..13].try_into().ok()?);
    let mut rest = &rest[17..];
    let mut names = Vec::new();
    if lookup {
        for _ in min..=(max as i32) {
            let (n, r) = cstr(rest)?;
            names.push(n);
            rest = r;
        }
    }
    let size = match kind {
        InavType::U8 | InavType::I8 => 1,
        InavType::U16 | InavType::I16 => 2,
        InavType::U32 | InavType::Float => 4,
        InavType::String => rest.len(),
    };
    Some(InavInfo {
        name,
        kind,
        names,
        min,
        max,
        raw: rest.get(..size)?.to_vec(),
    })
}

impl InavInfo {
    fn number(&self) -> Option<f64> {
        let r = &self.raw;
        Some(match self.kind {
            InavType::U8 => r[0] as f64,
            InavType::I8 => r[0] as i8 as f64,
            InavType::U16 => u16::from_le_bytes([r[0], r[1]]) as f64,
            InavType::I16 => i16::from_le_bytes([r[0], r[1]]) as f64,
            InavType::U32 => u32::from_le_bytes([r[0], r[1], r[2], r[3]]) as f64,
            InavType::Float => f32::from_le_bytes([r[0], r[1], r[2], r[3]]) as f64,
            InavType::String => return None,
        })
    }

    /// The value as iNav's CLI prints it.
    pub fn text(&self) -> Option<String> {
        if self.kind == InavType::String {
            let end = self
                .raw
                .iter()
                .position(|c| *c == 0)
                .unwrap_or(self.raw.len());
            return Some(String::from_utf8_lossy(&self.raw[..end]).into_owned());
        }
        let v = self.number()?;
        if !self.names.is_empty() {
            return self
                .names
                .get((v as i64 - self.min as i64) as usize)
                .cloned();
        }
        Some(if self.kind == InavType::Float {
            format!("{}", v as f32)
        } else {
            format!("{v}")
        })
    }

    pub fn setting(&self) -> MspSetting {
        let number = self.names.is_empty() && self.kind != InavType::String;
        MspSetting {
            name: self.name.clone(),
            value: self.text(),
            values: self.names.clone(),
            min: number.then_some(self.min as f64),
            max: number.then_some(self.max as f64),
        }
    }

    /// The raw bytes MSP2_COMMON_SET_SETTING takes for `text`, checked as
    /// iNav checks them. Strings aren't written from here.
    pub fn encode(&self, text: &str) -> Result<Vec<u8>, String> {
        let bad = || format!("invalid value {text:?} for {}", self.name);
        if !self.names.is_empty() {
            let i = self.names.iter().position(|n| n == text).ok_or_else(bad)?;
            return self.encode_int(self.min as i64 + i as i64).ok_or_else(bad);
        }
        match self.kind {
            InavType::String => Err(format!("can't write text setting {}", self.name)),
            InavType::Float => {
                let v: f32 = text.trim().parse().map_err(|_| bad())?;
                if !v.is_finite() || v < self.min as f32 || v > self.max as f32 {
                    return Err(bad());
                }
                Ok(v.to_le_bytes().to_vec())
            }
            _ => {
                let v: i64 = text.trim().parse().map_err(|_| bad())?;
                self.encode_int(v).ok_or_else(bad)
            }
        }
    }

    fn encode_int(&self, v: i64) -> Option<Vec<u8>> {
        // iNav's own check (mspSetSettingCommand): unsigned types against
        // max only, signed ones against min and max.
        let (lo, hi) = match self.kind {
            InavType::U8 => (0, (self.max as i64).min(u8::MAX as i64)),
            InavType::U16 => (0, (self.max as i64).min(u16::MAX as i64)),
            InavType::U32 => (0, self.max as i64),
            InavType::I8 => (self.min as i64, (self.max as i8) as i64),
            InavType::I16 => (self.min as i64, (self.max as i16) as i64),
            _ => return None,
        };
        if v < lo || v > hi || v < self.min as i64 {
            return None;
        }
        Some(match self.kind {
            InavType::U8 | InavType::I8 => vec![v as u8],
            InavType::U16 | InavType::I16 => (v as u16).to_le_bytes().to_vec(),
            _ => (v as u32).to_le_bytes().to_vec(),
        })
    }
}

/// A request naming a setting (name\0).
pub fn inav_request(name: &str) -> Vec<u8> {
    let mut p = name.as_bytes().to_vec();
    p.push(0);
    p
}

/// A Betaflight setting from its MSP2_CLI_SETTING value and
/// MSP2_CLI_SETTING_INFO text.
pub fn bf_setting(name: &str, value: Option<String>, info: &str) -> MspSetting {
    let line = |k: &str| {
        info.lines()
            .find_map(|l| l.strip_prefix(k))
            .and_then(|v| v.trim().parse::<f64>().ok())
    };
    let values = super::ports::bf_info_values(info);
    let number = values.is_empty();
    MspSetting {
        name: name.to_string(),
        value,
        values,
        min: if number { line("min=") } else { None },
        max: if number { line("max=") } else { None },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(
        name: &str,
        kind: u8,
        mode: u8,
        min: i32,
        max: u32,
        names: &[&str],
        raw: &[u8],
    ) -> Vec<u8> {
        let mut p = inav_request(name);
        p.extend_from_slice(&[1, 0, kind, 0, mode]);
        p.extend_from_slice(&min.to_le_bytes());
        p.extend_from_slice(&max.to_le_bytes());
        p.extend_from_slice(&[5, 0, 0, 0]);
        for n in names {
            p.extend_from_slice(n.as_bytes());
            p.push(0);
        }
        p.extend_from_slice(raw);
        p
    }

    #[test]
    fn inav_lookup() {
        let p = info(
            "receiver_type",
            0,
            0x40,
            0,
            2,
            &["NONE", "SERIAL", "MSP"],
            &[2],
        );
        let i = inav_info(&p).unwrap();
        assert_eq!(i.text().as_deref(), Some("MSP"));
        let s = i.setting();
        assert_eq!(s.values, ["NONE", "SERIAL", "MSP"]);
        assert_eq!((s.min, s.max), (None, None));
        assert_eq!(i.encode("SERIAL").unwrap(), [1]);
        assert!(i.encode("PPM").is_err());
    }

    #[test]
    fn inav_numbers() {
        let p = info("min_check", 2, 0, 750, 2250, &[], &1100u16.to_le_bytes());
        let i = inav_info(&p).unwrap();
        assert_eq!(i.text().as_deref(), Some("1100"));
        assert_eq!(i.setting().min, Some(750.0));
        assert_eq!(i.encode("1050").unwrap(), 1050u16.to_le_bytes());
        assert!(i.encode("2300").is_err());
        assert!(i.encode("x").is_err());
        let p = info("rssi_channel", 0, 0, 0, 18, &[], &[0]);
        assert!(inav_info(&p).unwrap().encode("19").is_err());
        let p = info("fw_p", 3, 0, -500, 500, &[], &(-20i16).to_le_bytes());
        let i = inav_info(&p).unwrap();
        assert_eq!(i.text().as_deref(), Some("-20"));
        assert_eq!(i.encode("-501").ok(), None);
        let p = info("gyro_lpf", 5, 0, 0, 10, &[], &2.5f32.to_le_bytes());
        let i = inav_info(&p).unwrap();
        assert_eq!(i.text().as_deref(), Some("2.5"));
        assert_eq!(i.encode("3").unwrap(), 3.0f32.to_le_bytes());
    }

    #[test]
    fn bf_number_and_lookup() {
        let s = bf_setting(
            "min_check",
            Some("1050".into()),
            "pgn=44\ntype=uint16\nmin=750\nmax=2250\n",
        );
        assert_eq!((s.min, s.max), (Some(750.0), Some(2250.0)));
        let s = bf_setting(
            "serialrx_provider",
            Some("SBUS".into()),
            "type=lookup\nvalues=SPEK1024,SBUS\n",
        );
        assert_eq!(s.values, ["SPEK1024", "SBUS"]);
        assert_eq!(s.min, None);
    }
}

/// MSP commands for the receiver page.
pub mod rx_cmd {
    /// Both: which input channel feeds roll, pitch, yaw, throttle (iNav 4
    /// bytes, MAX_MAPPABLE_RX_INPUTS) and AUX 1-4 too (Betaflight 8,
    /// RX_MAPPABLE_CHANNEL_COUNT).
    pub const RX_MAP: u16 = 64;
    pub const SET_RX_MAP: u16 = 65;
    /// Betaflight: the enabled feature bits (u32).
    pub const FEATURE_CONFIG: u16 = 36;
    pub const SET_FEATURE_CONFIG: u16 = 37;
}

/// Betaflight receiver features (config/feature.h). One of them picks the
/// receiver type; Betaflight keeps one when several are set (config.c).
pub const BF_RX_FEATURES: [(&str, u32); 6] = [
    ("SERIAL", 1 << 3),
    ("PPM", 1 << 0),
    ("MSP", 1 << 14),
    ("SPI", 1 << 25),
    ("PARALLEL_PWM", 1 << 13),
    ("UDP", 1 << 1),
];

pub fn bf_rx_mask() -> u32 {
    BF_RX_FEATURES.iter().fold(0, |m, (_, b)| m | b)
}

/// The receiver type a Betaflight feature mask sets, if any.
pub fn bf_rx_type(features: u32) -> Option<String> {
    BF_RX_FEATURES
        .iter()
        .find(|(_, b)| features & b != 0)
        .map(|(n, _)| n.to_string())
}

/// `features` with only receiver type `name` among the receiver features.
pub fn bf_with_rx_type(features: u32, name: &str) -> Option<u32> {
    let (_, bit) = BF_RX_FEATURES.iter().find(|(n, _)| *n == name)?;
    Some((features & !bf_rx_mask()) | bit)
}

/// A channel map is valid when every function takes a different input
/// channel inside the map (both firmwares refuse or misbehave otherwise).
pub fn rx_map_ok(map: &[u8], len: usize) -> bool {
    map.len() == len
        && map.iter().all(|c| (*c as usize) < len)
        && (0..len).all(|i| map.iter().filter(|c| **c as usize == i).count() == 1)
}

/// Receiver setup as one page shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RxSetup {
    pub settings: Vec<MspSetting>,
    /// rcmap: entry i is the input channel (0-based) for function i
    /// (roll, pitch, yaw, throttle, then AUX on Betaflight).
    pub map: Vec<u8>,
    /// Betaflight: the receiver type from the feature bits. iNav has it as
    /// the `receiver_type` setting instead.
    pub rx_type: Option<String>,
}

/// Changes to write: settings, a channel map, a Betaflight receiver type.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct RxChange {
    #[serde(default)]
    pub settings: Vec<(String, String)>,
    #[serde(default)]
    pub map: Option<Vec<u8>>,
    #[serde(default)]
    pub rx_type: Option<String>,
}

#[cfg(test)]
mod rx_tests {
    use super::*;

    #[test]
    fn rx_types_and_map() {
        let f = (1 << 3) | (1 << 10);
        assert_eq!(bf_rx_type(f).as_deref(), Some("SERIAL"));
        assert_eq!(bf_with_rx_type(f, "PPM"), Some((1 << 0) | (1 << 10)));
        assert_eq!(bf_with_rx_type(f, "nope"), None);
        assert!(rx_map_ok(&[0, 1, 3, 2], 4));
        assert!(!rx_map_ok(&[0, 1, 1, 2], 4));
        assert!(!rx_map_ok(&[0, 1, 2, 4], 4));
        assert!(!rx_map_ok(&[0, 1, 2], 4));
    }
}
