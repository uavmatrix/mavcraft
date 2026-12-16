//! Servo setup on iNav boards (Setup › Servos over MSP): each servo's
//! range, centre and rate, and the servo mixer rules that drive them.
//! Limits are iNav's CLI checks (`cliServo`, `cliServoMix`); the MSP
//! handlers store whatever they are sent, so the core checks first.

use serde::{Deserialize, Serialize};

/// MSP commands for servos.
pub mod cmd {
    /// Servo outputs now: one i16 per servo (MAX_SUPPORTED_SERVOS).
    pub const SERVO: u16 = 103;
    /// iNav: per servo min u16, max u16, middle u16, rate i8.
    pub const INAV_SERVO_CONFIG: u16 = 0x2200;
    /// iNav: index u8 then the seven bytes above.
    pub const INAV_SET_SERVO_CONFIG: u16 = 0x2201;
    /// iNav: MAX_SERVO_RULES rules of target u8, input u8, rate i16, speed
    /// u8, logic condition i8; then the next mixer profile's rules.
    pub const INAV_SERVO_MIXER: u16 = 0x2020;
    /// iNav: index u8 then one rule as above. Applied at once
    /// (`loadCustomServoMixer`).
    pub const INAV_SET_SERVO_MIXER: u16 = 0x2021;
}

/// `SERVO_OUTPUT_MIN` / `SERVO_OUTPUT_MAX` (flight/servos.h).
pub const OUTPUT_MIN: u16 = 500;
pub const OUTPUT_MAX: u16 = 2500;
/// Servo rate in percent, negative to reverse (`cliServo`).
pub const RATE_MAX: i8 = 125;
/// Mixer rule weight in percent (`cliServoMix`).
pub const RULE_RATE_MAX: i16 = 1000;
/// `MAX_LOGIC_CONDITIONS` (programming/logic_condition.h).
pub const LOGIC_CONDITIONS: i8 = 64;
/// `INPUT_SOURCE_COUNT` (flight/servos.h, iNav 9.1).
pub const INPUT_SOURCES: u8 = 61;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServoConfig {
    pub min: u16,
    pub max: u16,
    pub middle: u16,
    /// Percent, -125..125; negative reverses the servo.
    pub rate: i8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServoRule {
    /// Servo index, 0-based.
    pub target: u8,
    /// `inputSource_e`.
    pub input: u8,
    /// Percent, -1000..1000, never 0 (0 ends the table).
    pub rate: i16,
    /// 0 = unlimited; else 10 µs/s per step.
    pub speed: u8,
    /// Logic condition that enables the rule, -1 for always.
    pub condition: i8,
}

/// MSP2_INAV_SERVO_CONFIG: one entry per servo the board supports.
pub fn parse_configs(p: &[u8]) -> Vec<ServoConfig> {
    p.chunks_exact(7)
        .map(|c| {
            let u = |i: usize| u16::from_le_bytes([c[i], c[i + 1]]);
            ServoConfig {
                min: u(0),
                max: u(2),
                middle: u(4),
                rate: c[6] as i8,
            }
        })
        .collect()
}

/// MSP2_INAV_SET_SERVO_CONFIG for servo `i`.
pub fn set_config(i: u8, c: &ServoConfig) -> Vec<u8> {
    let mut p = vec![i];
    p.extend_from_slice(&c.min.to_le_bytes());
    p.extend_from_slice(&c.max.to_le_bytes());
    p.extend_from_slice(&c.middle.to_le_bytes());
    p.push(c.rate as u8);
    p
}

/// A servo setting iNav's CLI would take.
pub fn config_ok(c: &ServoConfig) -> bool {
    let range = OUTPUT_MIN..=OUTPUT_MAX;
    range.contains(&c.min)
        && range.contains(&c.max)
        && c.min <= c.middle
        && c.middle <= c.max
        && (-RATE_MAX..=RATE_MAX).contains(&c.rate)
}

/// The current mixer profile's rules in use: the first `max`, cut at the
/// first rule with rate 0 (where iNav stops reading them).
pub fn parse_rules(p: &[u8], max: usize) -> Vec<ServoRule> {
    p.chunks_exact(6)
        .take(max)
        .map(|c| ServoRule {
            target: c[0],
            input: c[1],
            rate: i16::from_le_bytes([c[2], c[3]]),
            speed: c[4],
            condition: c[5] as i8,
        })
        .take_while(|r| r.rate != 0)
        .collect()
}

/// MSP2_INAV_SET_SERVO_MIXER for slot `i` (`None`: the slot cleared).
pub fn set_rule(i: u8, r: Option<&ServoRule>) -> Vec<u8> {
    let r = r.copied().unwrap_or(ServoRule {
        target: 0,
        input: 0,
        rate: 0,
        speed: 0,
        condition: -1,
    });
    let mut p = vec![i, r.target, r.input];
    p.extend_from_slice(&r.rate.to_le_bytes());
    p.push(r.speed);
    p.push(r.condition as u8);
    p
}

/// A rule iNav's CLI would take, for a board with `servos` servos. Rate 0
/// is refused: it would end the table there.
pub fn rule_ok(r: &ServoRule, servos: usize) -> bool {
    (r.target as usize) < servos
        && r.input < INPUT_SOURCES
        && r.rate != 0
        && (-RULE_RATE_MAX..=RULE_RATE_MAX).contains(&r.rate)
        && (-1..LOGIC_CONDITIONS).contains(&r.condition)
}

/// MSP_SERVO: the outputs, one per servo.
pub fn parse_outputs(p: &[u8]) -> Vec<i16> {
    p.chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]))
        .collect()
}

/// The Servos page.
#[derive(Debug, Clone, Serialize)]
pub struct Servos {
    pub configs: Vec<ServoConfig>,
    pub rules: Vec<ServoRule>,
    /// How many rules the board holds (twice the servos).
    pub max_rules: usize,
    /// The mixer profile (0-based) the rules are from.
    pub mixer_profile: u8,
}

/// Changes from the Servos page.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ServoChange {
    /// Servo index and its new setting.
    pub configs: Vec<(u8, ServoConfig)>,
    /// The whole rule table, in order.
    pub rules: Option<Vec<ServoRule>>,
    /// The mixer profile the page read; refused if the board switched.
    pub mixer_profile: Option<u8>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configs_and_rules_round_trip() {
        let c = ServoConfig {
            min: 1000,
            max: 2000,
            middle: 1500,
            rate: -100,
        };
        let p = set_config(3, &c);
        assert_eq!(p.len(), 8);
        assert_eq!(parse_configs(&p[1..]), [c]);
        assert!(config_ok(&c));
        assert!(!config_ok(&ServoConfig { middle: 2100, ..c }));
        assert!(!config_ok(&ServoConfig { min: 400, ..c }));
        assert!(!config_ok(&ServoConfig { rate: -126, ..c }));

        let r = ServoRule {
            target: 2,
            input: 8,
            rate: -250,
            speed: 10,
            condition: -1,
        };
        let p = set_rule(0, Some(&r));
        assert_eq!(p.len(), 7);
        let mut table = p[1..].to_vec();
        table.extend_from_slice(&set_rule(1, None)[1..]);
        table.extend_from_slice(&set_rule(2, Some(&r))[1..]);
        // Cut at the cleared slot, as iNav does.
        assert_eq!(parse_rules(&table, 36), [r]);
        assert!(rule_ok(&r, 18));
        assert!(!rule_ok(&ServoRule { rate: 0, ..r }, 18));
        assert!(!rule_ok(&ServoRule { target: 18, ..r }, 18));
        assert!(!rule_ok(&ServoRule { input: 61, ..r }, 18));
        assert!(!rule_ok(&ServoRule { rate: 1001, ..r }, 18));
        assert!(!rule_ok(&ServoRule { condition: 64, ..r }, 18));
        assert_eq!(parse_outputs(&[0xdc, 0x05, 0xe8, 0x03]), [1500, 1000]);
    }
}
