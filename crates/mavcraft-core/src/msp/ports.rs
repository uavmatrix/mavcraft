//! Serial ports on iNav and Betaflight boards: which function (receiver,
//! GPS, telemetry, MSP...) runs on which UART.
//!
//! The two firmwares store this differently:
//! - iNav keeps a function bit mask and four baud rate indexes per port,
//!   read and written whole over MSP2_COMMON_SERIAL_CONFIG / SET (iNav 9.1.0
//!   `fc_msp.c`, `io/serial.h`). A configuration it finds invalid when it
//!   loads its settings is reset to the defaults (`config.c`
//!   validateAndFixConfig), so [`inav_check`] refuses those before writing.
//! - Betaflight 2026.12 names the port in one setting per feature
//!   (`gps_uart = UART3`, `serial_feature_map.c`), set by name over
//!   MSP2_CLI_SETTING. Its MSP port list carries no functions any more.

use serde::{Deserialize, Serialize};

/// MSP commands used here.
pub mod cmd {
    /// Both: a count (Betaflight only), then per port its identifier, a u32
    /// (iNav: function mask; Betaflight: 0) and baud rate indexes.
    pub const SERIAL_CONFIG: u16 = 0x1009;
    /// iNav only.
    pub const SET_SERIAL_CONFIG: u16 = 0x100A;
    /// Betaflight: "name" reads, "name = value" sets; both answer
    /// "name = value".
    pub const BF_CLI_SETTING: u16 = 0x3010;
    /// Betaflight: "name\0" + u16 offset; answers u16 total length, then
    /// that window of "key=value" lines (type, min, max, values, default).
    pub const BF_CLI_SETTING_INFO: u16 = 0x3011;
}

/// iNav serial port functions (`serialPortFunction_e`, io/serial.h).
pub mod inav_fn {
    pub const MSP: u32 = 1 << 0;
    pub const GPS: u32 = 1 << 1;
    pub const TELEMETRY_HOTT: u32 = 1 << 3;
    pub const TELEMETRY_LTM: u32 = 1 << 4;
    pub const TELEMETRY_SMARTPORT: u32 = 1 << 5;
    pub const RX_SERIAL: u32 = 1 << 6;
    pub const BLACKBOX: u32 = 1 << 7;
    pub const TELEMETRY_MAVLINK: u32 = 1 << 8;
    pub const TELEMETRY_IBUS: u32 = 1 << 9;
    pub const LOG: u32 = 1 << 15;
    /// Telemetry that may share a port with MSP (io/serial.c
    /// ALL_TELEMETRY_FUNCTIONS_MASK).
    pub const ALL_TELEMETRY: u32 =
        TELEMETRY_HOTT | TELEMETRY_SMARTPORT | TELEMETRY_LTM | TELEMETRY_MAVLINK | TELEMETRY_IBUS;
    /// May share a port with MSP (ALL_FUNCTIONS_SHARABLE_WITH_MSP).
    pub const SHARABLE_WITH_MSP: u32 = BLACKBOX | ALL_TELEMETRY | LOG;
    /// May share a port with the serial receiver (telemetry.h
    /// TELEMETRY_SHAREABLE_PORT_FUNCTIONS_MASK).
    pub const SHARABLE_WITH_RX: u32 = TELEMETRY_LTM | TELEMETRY_IBUS;
}

/// iNav's baud rate table (`baudRates[]`, io/serial.c); index 0 is auto.
pub const INAV_BAUDS: [u32; 17] = [
    0, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 250000, 460800, 921600,
    1000000, 1500000, 2000000, 2470000,
];

/// iNav: at most this many MSP ports (msp_serial.h MAX_MSP_PORT_COUNT).
pub const INAV_MAX_MSP_PORTS: usize = 3;

/// One iNav serial port. Bauds are indexes into [`INAV_BAUDS`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct InavPort {
    /// `serialPortIdentifier_e`: 0-7 UART1-8, 20 USB, 30-31 soft serial.
    pub id: u8,
    pub functions: u32,
    pub msp_baud: u8,
    pub gps_baud: u8,
    pub telemetry_baud: u8,
    pub peripheral_baud: u8,
}

const INAV_PORT_LEN: usize = 9;

/// MSP2_COMMON_SERIAL_CONFIG on iNav: 9 bytes per available port (id, u32
/// mask, msp, gps, telemetry, peripheral baud), no count.
pub fn inav_ports(p: &[u8]) -> Vec<InavPort> {
    p.chunks_exact(INAV_PORT_LEN)
        .map(|c| InavPort {
            id: c[0],
            functions: u32::from_le_bytes([c[1], c[2], c[3], c[4]]),
            msp_baud: c[5],
            gps_baud: c[6],
            telemetry_baud: c[7],
            peripheral_baud: c[8],
        })
        .collect()
}

/// MSP2_COMMON_SET_SERIAL_CONFIG: the same 9 bytes per port, in the same
/// order (fc_msp.c reads msp, gps, telemetry, peripheral).
pub fn set_inav_ports(ports: &[InavPort]) -> Vec<u8> {
    let mut v = Vec::with_capacity(ports.len() * INAV_PORT_LEN);
    for p in ports {
        v.push(p.id);
        v.extend_from_slice(&p.functions.to_le_bytes());
        v.extend_from_slice(&[p.msp_baud, p.gps_baud, p.telemetry_baud, p.peripheral_baud]);
    }
    v
}

/// iNav's own rules (io/serial.c isSerialConfigValid): 1 to 3 MSP ports;
/// at most two functions on a port, and only MSP with telemetry, blackbox
/// or log, or the serial receiver with LTM or IBUS telemetry. iNav throws
/// the whole serial setup away for its defaults when these fail, so
/// nothing that breaks them is written. `Err` names the port.
pub fn inav_check(ports: &[InavPort]) -> Result<(), String> {
    use inav_fn::*;
    let msp = ports.iter().filter(|p| p.functions & MSP != 0).count();
    if msp == 0 {
        return Err("can't leave no port with MSP: the board needs one".into());
    }
    if msp > INAV_MAX_MSP_PORTS {
        return Err(format!(
            "can't use MSP on {msp} ports: INAV allows {INAV_MAX_MSP_PORTS}"
        ));
    }
    for p in ports {
        let f = p.functions;
        match f.count_ones() {
            0 | 1 => {}
            2 if f & MSP != 0 && f & SHARABLE_WITH_MSP != 0 => {}
            2 if f & RX_SERIAL != 0 && f & SHARABLE_WITH_RX != 0 => {}
            _ => {
                return Err(format!(
                    "can't share {}: INAV allows MSP with telemetry, blackbox or log, \
                     or the receiver with LTM or IBUS telemetry",
                    inav_port_name(p.id)
                ))
            }
        }
    }
    Ok(())
}

/// The name iNav Configurator gives a port.
pub fn inav_port_name(id: u8) -> String {
    match id {
        0..=7 => format!("UART{}", id + 1),
        20 => "USB VCP".into(),
        30 | 31 => format!("SOFTSERIAL{}", id - 29),
        _ => format!("port {id}"),
    }
}

/// A Betaflight setting read over MSP2_CLI_SETTING: `None` when this build
/// doesn't have it (the board answers with an error).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BfSetting {
    pub name: String,
    pub value: Option<String>,
    /// The values a lookup setting takes (MSP2_CLI_SETTING_INFO), else empty.
    pub values: Vec<String>,
}

/// The value from a "name = value" answer, for setting `name`.
pub fn bf_value(name: &str, answer: &[u8]) -> Option<String> {
    let s = String::from_utf8_lossy(answer);
    let (n, v) = s.split_once('=')?;
    (n.trim() == name).then(|| v.trim().to_string())
}

/// One window of an MSP2_CLI_SETTING_INFO answer: (total length, text).
pub fn bf_info_window(answer: &[u8]) -> Option<(usize, &[u8])> {
    let n = u16::from_le_bytes([*answer.first()?, *answer.get(1)?]) as usize;
    Some((n, &answer[2..]))
}

/// The `values=` line of a setting's info, if it is a lookup.
pub fn bf_info_values(info: &str) -> Vec<String> {
    info.lines()
        .find_map(|l| l.strip_prefix("values="))
        .map(|v| {
            v.split(',')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// A request for MSP2_CLI_SETTING_INFO from `offset`.
pub fn bf_info_request(name: &str, offset: usize) -> Vec<u8> {
    let mut p = name.as_bytes().to_vec();
    p.push(0);
    p.extend_from_slice(&(offset as u16).to_le_bytes());
    p
}

/// A Betaflight setting name or value goes into a CLI line: refuse anything
/// that could make it a different command.
pub fn bf_token_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use inav_fn::*;

    fn port(id: u8, functions: u32) -> InavPort {
        InavPort {
            id,
            functions,
            msp_baud: 8,
            gps_baud: 7,
            telemetry_baud: 0,
            peripheral_baud: 8,
        }
    }

    #[test]
    fn inav_round_trip() {
        let ports = vec![port(0, MSP), port(1, GPS)];
        let b = set_inav_ports(&ports);
        assert_eq!(b.len(), 18);
        assert_eq!(&b[..9], &[0, 1, 0, 0, 0, 8, 7, 0, 8]);
        assert_eq!(inav_ports(&b), ports);
    }

    #[test]
    fn inav_rules() {
        assert!(inav_check(&[port(0, MSP), port(1, GPS)]).is_ok());
        assert!(inav_check(&[port(0, MSP | TELEMETRY_MAVLINK)]).is_ok());
        assert!(inav_check(&[port(0, MSP), port(1, RX_SERIAL | TELEMETRY_IBUS)]).is_ok());
        assert!(inav_check(&[port(0, GPS)])
            .unwrap_err()
            .contains("no port with MSP"));
        assert!(inav_check(&[port(0, MSP), port(2, GPS | RX_SERIAL)])
            .unwrap_err()
            .contains("UART3"));
        assert!(inav_check(&[port(0, MSP), port(1, RX_SERIAL | TELEMETRY_SMARTPORT)]).is_err());
        assert!(inav_check(&[port(0, MSP | BLACKBOX | TELEMETRY_LTM)]).is_err());
        let four: Vec<_> = (0..4).map(|i| port(i, MSP)).collect();
        assert!(inav_check(&four).is_err());
    }

    #[test]
    fn bf_answers() {
        assert_eq!(
            bf_value("gps_uart", b"gps_uart = UART3"),
            Some("UART3".into())
        );
        assert_eq!(bf_value("gps_uart", b"rx_uart = UART3"), None);
        let info = b"[\x00pgn=30\ntype=lookup\nvalues=NONE,UART1,UART2\ndefault=NONE";
        let (n, w) = bf_info_window(info).unwrap();
        assert_eq!(n, 91);
        assert_eq!(
            bf_info_values(&String::from_utf8_lossy(w)),
            ["NONE", "UART1", "UART2"]
        );
        assert!(bf_token_ok("gps_uart") && bf_token_ok("UART3"));
        assert!(!bf_token_ok("x\nsave") && !bf_token_ok("a b") && !bf_token_ok(""));
    }
}
