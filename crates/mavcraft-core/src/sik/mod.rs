//! SiK telemetry radios (3DR, Holybro, HopeRF HM-TRP, RFDesign RFD900 family).
//!
//! A SiK radio has a command mode, reached by sending `+++` after a second of
//! silence on its serial port. In command mode `AT...` commands act on the
//! radio on the port (the ground radio) and `RT...` commands are sent over the
//! air to the radio on the other end (the air radio).
//!
//! - [`at`]: the command-mode session over any [`Port`].
//! - [`write`]: writing settings to both radios without losing the link.
//! - [`flash`]: firmware update through the SiK bootloader.
//! - [`sim`]: a simulated pair of radios for tests and Demo mode.
//!
//! The settings ("registers") are listed by `ATI5` as `S3:NETID=25`. What each
//! one means is in [`spec`]; registers this module doesn't know are still
//! read and written as plain numbers.

pub mod at;
pub mod flash;
pub mod serial;
pub mod sim;
pub mod write;

use std::collections::BTreeMap;
use std::io;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// A byte stream to a radio: a serial port, or the simulator.
///
/// All waiting goes through the port, so the simulator can run in virtual
/// time and the tests don't sleep.
pub trait Port: Send {
    fn write_all(&mut self, data: &[u8]) -> io::Result<()>;
    /// Read what is available, waiting up to `timeout` for the first byte.
    /// Returns 0 on timeout.
    fn read(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize>;
    fn set_baud(&mut self, baud: u32) -> io::Result<()>;
    fn baud(&self) -> u32;
    /// Drop anything received and not read yet.
    fn clear_input(&mut self) -> io::Result<()>;
    fn sleep(&mut self, d: Duration);
    /// Milliseconds on a monotonic clock.
    fn now_ms(&self) -> u64;
}

impl Port for Box<dyn Port> {
    fn write_all(&mut self, data: &[u8]) -> io::Result<()> {
        (**self).write_all(data)
    }
    fn read(&mut self, buf: &mut [u8], timeout: Duration) -> io::Result<usize> {
        (**self).read(buf, timeout)
    }
    fn set_baud(&mut self, baud: u32) -> io::Result<()> {
        (**self).set_baud(baud)
    }
    fn baud(&self) -> u32 {
        (**self).baud()
    }
    fn clear_input(&mut self) -> io::Result<()> {
        (**self).clear_input()
    }
    fn sleep(&mut self, d: Duration) {
        (**self).sleep(d)
    }
    fn now_ms(&self) -> u64 {
        (**self).now_ms()
    }
}

/// Errors from a radio session. `code` names a translated message in the UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(tag = "code", content = "detail", rename_all = "camelCase")]
pub enum SikError {
    /// No `OK` to `+++` at any baud rate tried.
    #[error("no SiK radio answered on this port")]
    NoRadio,
    /// The air radio didn't answer an RT command.
    #[error("the air radio did not answer")]
    NoRemote,
    #[error("the radio rejected {0}")]
    Rejected(String),
    /// A value read back after writing isn't the one written.
    #[error("{0} did not keep the value written")]
    Verify(String),
    #[error("invalid setting: {0}")]
    Invalid(String),
    /// The change would leave the two radios unable to hear each other.
    #[error("the radios would no longer match on {0}")]
    Mismatch(String),
    /// After writing, the radios didn't link up again.
    #[error("the link did not come back: {0}")]
    LinkLost(String),
    #[error("firmware: {0}")]
    Firmware(String),
    #[error("cancelled")]
    Cancelled,
    #[error("i/o: {0}")]
    Io(String),
}

impl From<io::Error> for SikError {
    fn from(e: io::Error) -> Self {
        SikError::Io(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, SikError>;

/// Which radio a command goes to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    /// The radio on the serial port (`AT` commands).
    Local,
    /// The radio at the other end of the link (`RT` commands).
    Remote,
}

impl Side {
    pub fn prefix(self) -> &'static str {
        match self {
            Side::Local => "AT",
            Side::Remote => "RT",
        }
    }
}

/// One setting as `ATI5` lists it: `S3:NETID=25` is bank `S`, index 3.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Register {
    /// `S` for the standard registers, `R` for RFD's extra ones.
    pub bank: char,
    pub index: u8,
    pub name: String,
    pub value: i64,
}

impl Register {
    /// `S3`, as used in `ATS3=25`.
    pub fn id(&self) -> String {
        format!("{}{}", self.bank, self.index)
    }
}

/// Everything read from one radio.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RadioInfo {
    /// `ATI`: "SiK 2.0 on HM-TRP".
    pub banner: String,
    /// `ATI2`: board id (0x4e is HM-TRP, the 3DR and Holybro radios).
    pub board: Option<u8>,
    /// `ATI3`: the band code (0x91 is 915 MHz).
    pub band: Option<u8>,
    pub registers: Vec<Register>,
    /// The radio has an AES key (RFD firmware): `AT&E?` answered.
    pub has_key: bool,
}

impl RadioInfo {
    pub fn get(&self, name: &str) -> Option<i64> {
        self.registers
            .iter()
            .find(|r| r.name == name)
            .map(|r| r.value)
    }

    pub fn register(&self, name: &str) -> Option<&Register> {
        self.registers.iter().find(|r| r.name == name)
    }

    /// Board name from the board id, or the end of the banner.
    pub fn board_name(&self) -> String {
        if let Some(n) = self.board.and_then(board_name) {
            return n.to_string();
        }
        self.banner
            .split_once(" on ")
            .map(|(_, b)| b.trim().to_string())
            .unwrap_or_default()
    }

    /// The band in MHz, from `ATI3`.
    pub fn band_mhz(&self) -> Option<u16> {
        self.band.and_then(band_mhz)
    }

    /// What a register means on this radio. The RFD900x family runs at other
    /// air speeds than SiK radios and refuses theirs.
    pub fn spec(&self, name: &str) -> Option<Spec> {
        let mut s = spec(name)?;
        if name == "AIR_SPEED" && self.is_rfd900x() {
            s.kind = Kind::Choice {
                values: RFD900X_AIR_SPEEDS.to_vec(),
            };
        }
        Some(s)
    }

    /// RFD900x, RFD900ux and their second versions.
    fn is_rfd900x(&self) -> bool {
        let banner = self.banner.to_ascii_uppercase();
        matches!(self.board, Some(0x83 | 0x84 | 0x85 | 0x88))
            || banner.contains("RFD900X")
            || banner.contains("RFD900UX")
    }

    /// Highest TX power this board allows (dBm).
    pub fn max_tx_power(&self) -> i64 {
        match self.board {
            Some(0x42) | Some(0x43) | Some(0x82) => 30,
            Some(0x4e) | Some(0x4d) | Some(0x81) => 20,
            // RFD900x / ux report other ids; they go to 30 dBm.
            _ if self.banner.to_ascii_uppercase().contains("RFD") => 30,
            _ => 20,
        }
    }
}

/// Board ids the SiK bootloader and `ATI2` report.
pub fn board_name(id: u8) -> Option<&'static str> {
    Some(match id {
        0x4e => "HM-TRP",
        0x4d => "RF50",
        0x42 => "RFD900",
        0x43 => "RFD900A",
        0x81 => "RFD900U",
        0x82 => "RFD900P",
        _ => return None,
    })
}

/// `ATI3` / bootloader band codes.
pub fn band_mhz(code: u8) -> Option<u16> {
    Some(match code {
        0x43 => 433,
        0x47 => 470,
        0x86 => 868,
        0x91 => 915,
        _ => return None,
    })
}

/// Allowed frequency range (kHz) for a band.
pub fn band_limits_khz(mhz: u16) -> Option<(i64, i64)> {
    Some(match mhz {
        433 => (414_000, 460_000),
        470 => (450_000, 490_000),
        868 => (849_000, 889_000),
        915 => (895_000, 935_000),
        _ => return None,
    })
}

/// Parse `ATI5` output: lines like `S3:NETID=25` (RFD adds `R0:...`).
pub fn parse_registers(text: &str) -> Vec<Register> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        let mut chars = line.chars();
        let Some(bank) = chars.next() else { continue };
        if bank != 'S' && bank != 'R' {
            continue;
        }
        let rest = chars.as_str();
        let Some((idx, rest)) = rest.split_once(':') else {
            continue;
        };
        let Ok(index) = idx.trim().parse::<u8>() else {
            continue;
        };
        let Some((name, value)) = rest.split_once('=') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '/')
        {
            continue;
        }
        let Ok(value) = value.trim().parse::<i64>() else {
            continue;
        };
        out.push(Register {
            bank,
            index,
            name: name.to_string(),
            value,
        });
    }
    out
}

/// What kind of value a setting holds, for the editor.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Kind {
    Number {
        min: i64,
        max: i64,
    },
    Bool,
    /// Fixed choices (value, label key).
    Choice {
        values: Vec<i64>,
    },
}

/// What a setting is and whether both radios must agree on it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    /// Flattened: the page reads `spec.kind === "choice"` and `spec.values`.
    #[serde(flatten)]
    pub kind: Kind,
    /// Both radios must have the same value or they can't hear each other.
    pub must_match: bool,
    /// Read only (the EEPROM format version).
    pub read_only: bool,
    /// Unit shown next to the value.
    pub unit: &'static str,
}

const AIR_SPEEDS: &[i64] = &[2, 4, 8, 16, 19, 24, 32, 48, 64, 96, 128, 192, 250];
const RFD900X_AIR_SPEEDS: &[i64] = &[4, 64, 125, 250, 500];
const SERIAL_SPEEDS: &[i64] = &[1, 2, 4, 9, 19, 38, 57, 115, 230, 460];

/// The meaning of a register by name. `None` for registers this module
/// doesn't know (they are shown as plain numbers, per radio).
pub fn spec(name: &str) -> Option<Spec> {
    let s = |kind, must_match, unit| Spec {
        kind,
        must_match,
        read_only: false,
        unit,
    };
    let num = |min, max| Kind::Number { min, max };
    let choice = |v: &[i64]| Kind::Choice { values: v.to_vec() };
    let out = match name {
        "FORMAT" => Spec {
            read_only: true,
            ..s(num(0, 255), false, "")
        },
        "SERIAL_SPEED" => s(choice(SERIAL_SPEEDS), false, "kbaud"),
        "AIR_SPEED" => s(choice(AIR_SPEEDS), true, "kbps"),
        "NETID" => s(num(0, 65535), true, ""),
        "TXPOWER" => s(num(0, 30), false, "dBm"),
        "ECC" => s(Kind::Bool, true, ""),
        "MAVLINK" => s(choice(&[0, 1, 2]), false, ""),
        "OPPRESEND" => s(Kind::Bool, false, ""),
        "MIN_FREQ" => s(num(400_000, 960_000), true, "kHz"),
        "MAX_FREQ" => s(num(400_000, 960_000), true, "kHz"),
        "NUM_CHANNELS" => s(num(1, 50), true, ""),
        "DUTY_CYCLE" => s(num(10, 100), false, "%"),
        "LBT_RSSI" => s(num(0, 220), false, ""),
        "MANCHESTER" => s(Kind::Bool, true, ""),
        "RTSCTS" => s(Kind::Bool, false, ""),
        "MAX_WINDOW" => s(num(20, 400), true, "ms"),
        "ENCRYPTION_LEVEL" => s(choice(&[0, 1, 2, 3]), true, ""),
        "ANT_MODE" => s(choice(&[0, 1, 2, 3]), false, ""),
        _ => return None,
    };
    Some(out)
}

/// Both radios must agree on this setting (unknown registers: no).
pub fn must_match(name: &str) -> bool {
    spec(name).is_some_and(|s| s.must_match)
}

/// Check one value against its spec and the radio's board. `None` if fine.
pub fn check_value(info: &RadioInfo, name: &str, value: i64) -> Option<String> {
    if name == "TXPOWER" && !(0..=info.max_tx_power()).contains(&value) {
        return Some(format!(
            "TXPOWER {value} is outside 0..{}",
            info.max_tx_power()
        ));
    }
    if name == "MIN_FREQ" || name == "MAX_FREQ" {
        if let Some((lo, hi)) = info.band_mhz().and_then(band_limits_khz) {
            if !(lo..=hi).contains(&value) {
                return Some(format!("{name} {value} kHz is outside {lo}..{hi} kHz"));
            }
        }
    }
    let spec = spec(name)?;
    if spec.read_only {
        return Some(format!("{name} is read only"));
    }
    match &spec.kind {
        Kind::Number { min, max } if !(*min..=*max).contains(&value) => {
            Some(format!("{name} {value} is outside {min}..{max}"))
        }
        Kind::Bool if value != 0 && value != 1 => Some(format!("{name} must be 0 or 1")),
        // Firmware versions differ in their lists; only reject negatives.
        Kind::Choice { .. } if value < 0 => Some(format!("{name} {value} is not allowed")),
        _ => None,
    }
}

/// Settings after applying `changes` (by name) to `info`.
pub fn apply(info: &RadioInfo, changes: &BTreeMap<String, i64>) -> BTreeMap<String, i64> {
    let mut out: BTreeMap<String, i64> = info
        .registers
        .iter()
        .map(|r| (r.name.clone(), r.value))
        .collect();
    for (k, v) in changes {
        if out.contains_key(k) {
            out.insert(k.clone(), *v);
        }
    }
    out
}

/// Must-match settings that differ between two sets of values (names both have).
pub fn mismatches(a: &BTreeMap<String, i64>, b: &BTreeMap<String, i64>) -> Vec<String> {
    a.iter()
        .filter(|(k, v)| must_match(k) && b.get(*k).is_some_and(|w| w != *v))
        .map(|(k, _)| k.clone())
        .collect()
}

/// A live link report: `ATI7`, or RADIO_STATUS from the MAVLink stream.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct LinkReport {
    /// Raw SiK RSSI (0..255): see [`rssi_dbm`].
    pub rssi: u8,
    pub remrssi: u8,
    pub noise: u8,
    pub remnoise: u8,
    /// Received packets (ATI7 only).
    pub packets: u32,
    pub rxerrors: u32,
    /// Packets ECC repaired.
    pub fixed: u32,
    /// Free space in the radio's transmit buffer, percent (RADIO_STATUS only).
    pub txbuf: Option<u8>,
    /// Board temperature in °C (ATI7 only).
    pub temperature: Option<i32>,
}

/// SiK RSSI to dBm, from the SiK documentation: dBm = rssi / 1.9 - 127.
pub fn rssi_dbm(raw: u8) -> f32 {
    raw as f32 / 1.9 - 127.0
}

/// Parse `ATI7`: `L/R RSSI: 210/205  L/R noise: 48/50 pkts: 12  txe=0 rxe=0
/// stx=0 srx=0 ecc=0/0 temp=40 dco=0`.
pub fn parse_link_report(text: &str) -> Option<LinkReport> {
    let pair = |key: &str| -> Option<(u32, u32)> {
        let i = text.find(key)? + key.len();
        let rest = text[i..].trim_start();
        let end = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '/'))
            .unwrap_or(rest.len());
        let (a, b) = rest[..end].split_once('/')?;
        Some((a.parse().ok()?, b.parse().ok()?))
    };
    let single = |key: &str| -> Option<i64> {
        let i = text.find(key)? + key.len();
        let rest = text[i..].trim_start();
        let end = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '-'))
            .unwrap_or(rest.len());
        rest[..end].parse().ok()
    };
    let (rssi, remrssi) = pair("RSSI:")?;
    let (noise, remnoise) = pair("noise:").unwrap_or((0, 0));
    let (_, ecc_fixed) = pair("ecc=").unwrap_or((0, 0));
    Some(LinkReport {
        rssi: rssi.min(255) as u8,
        remrssi: remrssi.min(255) as u8,
        noise: noise.min(255) as u8,
        remnoise: remnoise.min(255) as u8,
        packets: single("pkts:").unwrap_or(0).max(0) as u32,
        rxerrors: single("rxe=").unwrap_or(0).max(0) as u32,
        fixed: ecc_fixed,
        txbuf: None,
        temperature: single("temp=").map(|t| t as i32),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ATI5: &str = "ATI5\r\nS0:FORMAT=25\r\nS1:SERIAL_SPEED=57\r\nS2:AIR_SPEED=64\r\nS3:NETID=25\r\nS4:TXPOWER=20\r\nS5:ECC=0\r\nS6:MAVLINK=1\r\nS7:OPPRESEND=0\r\nS8:MIN_FREQ=915000\r\nS9:MAX_FREQ=928000\r\nS10:NUM_CHANNELS=50\r\nS11:DUTY_CYCLE=100\r\nS12:LBT_RSSI=0\r\nS13:MANCHESTER=0\r\nS14:RTSCTS=0\r\nS15:MAX_WINDOW=131\r\n";

    #[test]
    fn parses_ati5() {
        let r = parse_registers(ATI5);
        assert_eq!(r.len(), 16);
        assert_eq!(r[3].name, "NETID");
        assert_eq!(r[3].value, 25);
        assert_eq!(r[3].id(), "S3");
        assert_eq!(r[15].name, "MAX_WINDOW");
    }

    #[test]
    fn parses_rfd_extras_and_skips_junk() {
        let r = parse_registers(
            "S16:ENCRYPTION_LEVEL=1\nS17:GPI1_1R/CIN=0\nR0:TARGET_RSSI=255\nSomething else\nS:BAD=1\nS20:X=abc\n",
        );
        assert_eq!(r.len(), 3);
        assert_eq!(r[1].name, "GPI1_1R/CIN");
        assert_eq!(r[2].bank, 'R');
        assert_eq!(r[2].id(), "R0");
    }

    #[test]
    fn link_report() {
        let r = parse_link_report(
            "L/R RSSI: 210/205  L/R noise: 48/50 pkts: 123  txe=0 rxe=3 stx=0 srx=0 ecc=1/7 temp=41 dco=0",
        )
        .unwrap();
        assert_eq!((r.rssi, r.remrssi, r.noise, r.remnoise), (210, 205, 48, 50));
        assert_eq!((r.packets, r.rxerrors, r.fixed), (123, 3, 7));
        assert_eq!(r.temperature, Some(41));
        assert!(parse_link_report("OK").is_none());
    }

    #[test]
    fn values_are_checked_against_the_board() {
        let info = RadioInfo {
            board: Some(0x4e),
            band: Some(0x91),
            registers: parse_registers(ATI5),
            ..Default::default()
        };
        assert_eq!(info.board_name(), "HM-TRP");
        assert_eq!(info.band_mhz(), Some(915));
        assert!(check_value(&info, "TXPOWER", 20).is_none());
        assert!(check_value(&info, "TXPOWER", 27).is_some());
        assert!(check_value(&info, "MIN_FREQ", 868_000).is_some());
        assert!(check_value(&info, "MIN_FREQ", 902_000).is_none());
        assert!(check_value(&info, "NUM_CHANNELS", 51).is_some());
        assert!(check_value(&info, "ECC", 2).is_some());
        assert!(check_value(&info, "FORMAT", 26).is_some());
        assert!(check_value(&info, "SOMETHING_NEW", 7).is_none());
    }

    #[test]
    fn rfd900x_has_its_own_air_speeds() {
        let radio = |board, banner: &str| RadioInfo {
            board,
            banner: banner.into(),
            ..Default::default()
        };
        let speeds = |r: RadioInfo| match r.spec("AIR_SPEED").unwrap().kind {
            Kind::Choice { values } => values,
            k => panic!("{k:?}"),
        };
        assert_eq!(speeds(radio(Some(0x83), "")), [4, 64, 125, 250, 500]);
        let newer = radio(None, "RFD SiK 3.16 on RFD900UX R1.3");
        assert!(speeds(newer).contains(&500));
        // The older RFD radios run SiK's.
        for r in [
            radio(Some(0x4e), "SiK 2.0 on HM-TRP"),
            radio(Some(0x82), "RFD SiK 1.13 on RFD900P"),
        ] {
            assert!(speeds(r).contains(&128));
        }
    }

    #[test]
    fn mismatches_only_count_link_settings() {
        let info = RadioInfo {
            registers: parse_registers(ATI5),
            ..Default::default()
        };
        let a = apply(&info, &BTreeMap::from([("NETID".into(), 42)]));
        let b = apply(&info, &BTreeMap::from([("TXPOWER".into(), 11)]));
        assert_eq!(mismatches(&a, &b), vec!["NETID".to_string()]);
        // Unknown names are ignored by apply.
        let c = apply(&info, &BTreeMap::from([("NOPE".into(), 1)]));
        assert!(!c.contains_key("NOPE"));
    }

    #[test]
    fn rssi_to_dbm() {
        assert!((rssi_dbm(190) - -27.0).abs() < 0.1);
        assert!((rssi_dbm(0) - -127.0).abs() < 0.01);
    }

    #[test]
    fn spec_json_is_flat_for_the_page() {
        // The page checks spec.kind === "choice" / "bool" and reads spec.values.
        let v = serde_json::to_value(spec("SERIAL_SPEED").unwrap()).unwrap();
        assert_eq!(v["kind"], "choice");
        assert_eq!(v["values"][0], 1);
        assert_eq!(v["unit"], "kbaud");
        let v = serde_json::to_value(spec("ECC").unwrap()).unwrap();
        assert_eq!(v["kind"], "bool");
        assert_eq!(v["mustMatch"], true);
        let v = serde_json::to_value(spec("TXPOWER").unwrap()).unwrap();
        assert_eq!(
            (v["kind"].as_str(), v["min"].as_i64(), v["max"].as_i64()),
            (Some("number"), Some(0), Some(30))
        );
    }
}
