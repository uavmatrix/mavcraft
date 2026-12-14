//! Mixer setup on iNav and Betaflight boards (Setup › Frame over MSP):
//! iNav's motor mixing rules and Betaflight's mixer type, with the layout
//! and spin direction each motor gets.

use serde::{Deserialize, Serialize};

use super::settings::MspSetting;

/// MSP commands for the mixer.
pub mod cmd {
    /// iNav: motor direction inverted u8, (unused) u8, motorstop on low u8,
    /// platform type u8, has flaps u8, applied preset u16, then
    /// MAX_SUPPORTED_MOTORS u8 and MAX_SUPPORTED_SERVOS u8.
    pub const INAV_MIXER: u16 = 0x2010;
    /// iNav: MAX_SUPPORTED_MOTORS rules of throttle, roll, pitch, yaw, each
    /// u16 as (weight + 2) * 1000; then the next mixer profile's rules.
    pub const MOTOR_MIXER: u16 = 0x1005;
    /// iNav: one rule, index u8 then four u16 as above. A throttle weight
    /// of 0 turns the rule off (`computeMotorCount`).
    pub const SET_MOTOR_MIXER: u16 = 0x1006;
    /// Betaflight: mixerMode u8, yaw_motors_reversed u8.
    pub const BF_MIXER_CONFIG: u16 = 42;
    /// Betaflight: mixerMode u8 (MIXER_TRI..MIXER_OCTOX8P, else refused),
    /// then optionally yaw_motors_reversed u8.
    pub const BF_SET_MIXER_CONFIG: u16 = 43;
}

/// One motor's weights: throttle, roll, pitch, yaw (-2..2 on the wire).
/// Roll is positive for a motor on the left and pitch for one at the
/// rear; yaw is positive for a motor that speeds up for a clockwise yaw,
/// which is a motor spinning counter-clockwise (iNav docs/Mixer.md;
/// Betaflight's Y4 table says the same in its comments).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct MotorRule {
    pub throttle: f32,
    pub roll: f32,
    pub pitch: f32,
    pub yaw: f32,
}

fn weight(raw: u16) -> f32 {
    ((raw as f32 / 1000.0 - 2.0) * 1000.0).round() / 1000.0
}

fn raw(w: f32) -> Option<u16> {
    (w.is_finite() && (-2.0..=2.0).contains(&w)).then(|| ((w + 2.0) * 1000.0).round() as u16)
}

/// iNav MSP2_INAV_STATUS ends with the mixer profile in use (u8, after the
/// box mode flags). Motor rules and the mixer settings belong to it.
pub fn inav_mixer_profile(status: &[u8]) -> Option<u8> {
    (status.len() > 13).then(|| status[status.len() - 1])
}

/// iNav MSP2_INAV_MIXER: the most motors a rule table holds.
pub fn inav_max_motors(p: &[u8]) -> Option<u8> {
    p.get(7).copied()
}

/// The primary mixer's rules in use: the first `max`, cut after the last
/// with a throttle weight.
pub fn inav_rules(p: &[u8], max: u8) -> Vec<MotorRule> {
    let mut v: Vec<MotorRule> = p
        .chunks_exact(8)
        .take(max as usize)
        .map(|c| {
            let u = |i: usize| u16::from_le_bytes([c[i], c[i + 1]]);
            MotorRule {
                throttle: weight(u(0)),
                roll: weight(u(2)),
                pitch: weight(u(4)),
                yaw: weight(u(6)),
            }
        })
        .collect();
    while v.last().is_some_and(|r| r.throttle == 0.0) {
        v.pop();
    }
    v
}

/// MSP2_COMMON_SET_MOTOR_MIXER for slot `i` (`None`: the rule turned off).
pub fn inav_set_rule(i: u8, r: Option<&MotorRule>) -> Option<Vec<u8>> {
    let off = MotorRule {
        throttle: 0.0,
        roll: 0.0,
        pitch: 0.0,
        yaw: 0.0,
    };
    let r = r.unwrap_or(&off);
    let mut p = vec![i];
    for w in [r.throttle, r.roll, r.pitch, r.yaw] {
        p.extend_from_slice(&raw(w)?.to_le_bytes());
    }
    Some(p)
}

/// A rule the board can hold: every weight within -2..2.
pub fn rule_ok(r: &MotorRule) -> bool {
    [r.throttle, r.roll, r.pitch, r.yaw]
        .iter()
        .all(|&w| raw(w).is_some())
}

/// A rule the board counts as a motor: a throttle weight that isn't 0
/// once stored.
pub fn has_throttle(r: &MotorRule) -> bool {
    raw(r.throttle).is_some_and(|t| t != 2000)
}

/// Two rule tables the same as the board stores them (to 0.001). iNav
/// reads weights back truncated from a float (`(w + 2) * 1000` cast to an
/// integer), so a stored 333 can come back as 332: one step either way
/// counts as the same.
pub fn same_rules(a: &[MotorRule], b: &[MotorRule]) -> bool {
    let key = |r: &MotorRule| [r.throttle, r.roll, r.pitch, r.yaw].map(raw);
    a.len() == b.len()
        && a.iter().zip(b).all(|(x, y)| {
            key(x).iter().zip(key(y)).all(|(p, q)| match (p, q) {
                (Some(p), Some(q)) => p.abs_diff(q) <= 1,
                _ => false,
            })
        })
}

/// Betaflight mixer types (flight/mixer.h `mixerMode_e`) and their motor
/// tables (flight/mixer_init.c), in motor order. Types without a table
/// (custom, servo-only) have none. Numbers are copied as Betaflight writes
/// them, so clippy's constant lint is off here.
#[allow(clippy::approx_constant)]
pub const BF_MIXERS: &[(u8, &str, &[[f32; 4]])] = &[
    (
        1,
        "TRI",
        &[
            [1.0, 0.0, 1.333333, 0.0],
            [1.0, -1.0, -0.666667, 0.0],
            [1.0, 1.0, -0.666667, 0.0],
        ],
    ),
    (
        2,
        "QUADP",
        &[
            [1.0, 0.0, 1.0, -1.0],
            [1.0, -1.0, 0.0, 1.0],
            [1.0, 1.0, 0.0, 1.0],
            [1.0, 0.0, -1.0, -1.0],
        ],
    ),
    (
        3,
        "QUADX",
        &[
            [1.0, -1.0, 1.0, -1.0],
            [1.0, -1.0, -1.0, 1.0],
            [1.0, 1.0, 1.0, 1.0],
            [1.0, 1.0, -1.0, -1.0],
        ],
    ),
    (
        4,
        "BICOPTER",
        &[[1.0, 1.0, 0.0, 0.0], [1.0, -1.0, 0.0, 0.0]],
    ),
    (5, "GIMBAL", &[]),
    (
        6,
        "Y6",
        &[
            [1.0, 0.0, 1.333333, 1.0],
            [1.0, -1.0, -0.666667, -1.0],
            [1.0, 1.0, -0.666667, -1.0],
            [1.0, 0.0, 1.333333, -1.0],
            [1.0, -1.0, -0.666667, 1.0],
            [1.0, 1.0, -0.666667, 1.0],
        ],
    ),
    (
        7,
        "HEX6",
        &[
            [1.0, -0.866025, 0.5, 1.0],
            [1.0, -0.866025, -0.5, -1.0],
            [1.0, 0.866025, 0.5, 1.0],
            [1.0, 0.866025, -0.5, -1.0],
            [1.0, 0.0, -1.0, 1.0],
            [1.0, 0.0, 1.0, -1.0],
        ],
    ),
    (8, "FLYING_WING", &[[1.0, 0.0, 0.0, 0.0]]),
    (
        9,
        "Y4",
        &[
            [1.0, 0.0, 1.0, -1.0],
            [1.0, -1.0, -1.0, 0.0],
            [1.0, 0.0, 1.0, 1.0],
            [1.0, 1.0, -1.0, 0.0],
        ],
    ),
    (
        10,
        "HEX6X",
        &[
            [1.0, -0.5, 0.866025, 1.0],
            [1.0, -0.5, -0.866025, 1.0],
            [1.0, 0.5, 0.866025, -1.0],
            [1.0, 0.5, -0.866025, -1.0],
            [1.0, -1.0, 0.0, -1.0],
            [1.0, 1.0, 0.0, 1.0],
        ],
    ),
    (
        11,
        "OCTOX8",
        &[
            [1.0, -1.0, 1.0, -1.0],
            [1.0, -1.0, -1.0, 1.0],
            [1.0, 1.0, 1.0, 1.0],
            [1.0, 1.0, -1.0, -1.0],
            [1.0, -1.0, 1.0, 1.0],
            [1.0, -1.0, -1.0, -1.0],
            [1.0, 1.0, 1.0, -1.0],
            [1.0, 1.0, -1.0, 1.0],
        ],
    ),
    (
        12,
        "OCTOFLATP",
        &[
            [1.0, 0.707107, -0.707107, 1.0],
            [1.0, -0.707107, -0.707107, 1.0],
            [1.0, -0.707107, 0.707107, 1.0],
            [1.0, 0.707107, 0.707107, 1.0],
            [1.0, 0.0, -1.0, -1.0],
            [1.0, -1.0, 0.0, -1.0],
            [1.0, 0.0, 1.0, -1.0],
            [1.0, 1.0, 0.0, -1.0],
        ],
    ),
    (
        13,
        "OCTOFLATX",
        &[
            [1.0, 1.0, -0.414178, 1.0],
            [1.0, -0.414178, -1.0, 1.0],
            [1.0, -1.0, 0.414178, 1.0],
            [1.0, 0.414178, 1.0, 1.0],
            [1.0, 0.414178, -1.0, -1.0],
            [1.0, -1.0, -0.414178, -1.0],
            [1.0, -0.414178, 1.0, -1.0],
            [1.0, 1.0, 0.414178, -1.0],
        ],
    ),
    (14, "AIRPLANE", &[[1.0, 0.0, 0.0, 0.0]]),
    (15, "HELI_120_CCPM", &[[1.0, 0.0, 0.0, 0.0]]),
    (16, "HELI_90_DEG", &[]),
    (
        17,
        "VTAIL4",
        &[
            [1.0, -0.58, 0.58, 1.0],
            [1.0, -0.46, -0.39, -0.5],
            [1.0, 0.58, 0.58, -1.0],
            [1.0, 0.46, -0.39, 0.5],
        ],
    ),
    (
        18,
        "HEX6H",
        &[
            [1.0, -1.0, 1.0, -1.0],
            [1.0, -1.0, -1.0, 1.0],
            [1.0, 1.0, 1.0, 1.0],
            [1.0, 1.0, -1.0, -1.0],
            [1.0, 0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
        ],
    ),
    (19, "PPM_TO_SERVO", &[]),
    (
        20,
        "DUALCOPTER",
        &[[1.0, 0.0, 0.0, -1.0], [1.0, 0.0, 0.0, 1.0]],
    ),
    (21, "SINGLECOPTER", &[]),
    (
        22,
        "ATAIL4",
        &[
            [1.0, -0.58, 0.58, -1.0],
            [1.0, -0.46, -0.39, 0.5],
            [1.0, 0.58, 0.58, 1.0],
            [1.0, 0.46, -0.39, -0.5],
        ],
    ),
    (23, "CUSTOM", &[]),
    (24, "CUSTOM_AIRPLANE", &[]),
    (25, "CUSTOM_TRI", &[]),
    (
        26,
        "QUADX_1234",
        &[
            [1.0, 1.0, -1.0, -1.0],
            [1.0, -1.0, -1.0, 1.0],
            [1.0, -1.0, 1.0, -1.0],
            [1.0, 1.0, 1.0, 1.0],
        ],
    ),
    (
        27,
        "OCTOX8P",
        &[
            [1.0, 0.0, 1.0, -1.0],
            [1.0, -1.0, 0.0, 1.0],
            [1.0, 1.0, 0.0, 1.0],
            [1.0, 0.0, -1.0, -1.0],
            [1.0, 0.0, 1.0, 1.0],
            [1.0, -1.0, 0.0, -1.0],
            [1.0, 1.0, 0.0, -1.0],
            [1.0, 0.0, -1.0, 1.0],
        ],
    ),
];

/// A Betaflight mixer type's motor table, as rules.
pub fn bf_rules(mode: u8) -> Vec<MotorRule> {
    BF_MIXERS
        .iter()
        .find(|(m, _, _)| *m == mode)
        .map(|(_, _, t)| {
            t.iter()
                .map(|w| MotorRule {
                    throttle: w[0],
                    roll: w[1],
                    pitch: w[2],
                    yaw: w[3],
                })
                .collect()
        })
        .unwrap_or_default()
}

/// A Betaflight mixer type MavCraft knows by number.
pub fn bf_mode_known(mode: u8) -> bool {
    BF_MIXERS.iter().any(|(m, _, _)| *m == mode)
}

/// A standard motor layout from Betaflight's tables, by type number.
#[derive(Debug, Clone, Serialize)]
pub struct MixerLayout {
    pub id: u8,
    pub name: String,
    pub rules: Vec<MotorRule>,
}

/// Every Betaflight mixer type, with its table (empty for custom and
/// servo-only types).
pub fn bf_layouts() -> Vec<MixerLayout> {
    BF_MIXERS
        .iter()
        .map(|(id, name, _)| MixerLayout {
            id: *id,
            name: name.to_string(),
            rules: bf_rules(*id),
        })
        .collect()
}

/// Layouts to start an iNav rule table from: the multirotor tables (three
/// motors or more) and the single-motor airplane. Both firmwares mix with
/// the same signs (roll > 0 left, pitch > 0 rear, yaw negated in the
/// mixer), so the tables mean the same on iNav.
pub fn inav_layouts() -> Vec<MixerLayout> {
    bf_layouts()
        .into_iter()
        .filter(|l| l.rules.len() >= 3 || l.id == 14)
        .collect()
}

/// The Frame page: the settings asked for and the mixer.
#[derive(Debug, Clone, Serialize)]
pub struct MixerSetup {
    pub settings: Vec<MspSetting>,
    /// The motors' rules: iNav's own table, or Betaflight's for its type
    /// (empty for custom types).
    pub rules: Vec<MotorRule>,
    /// iNav: how many rules the board holds.
    pub max_motors: Option<u8>,
    /// iNav: the mixer profile (0-based) these rules and settings are from.
    pub mixer_profile: Option<u8>,
    /// Betaflight: the mixer type.
    pub bf_mode: Option<u8>,
    /// Betaflight: every mixer type; iNav: layouts to start a table from.
    pub layouts: Vec<MixerLayout>,
}

/// Changes from the Frame page.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct MixerChange {
    pub settings: Vec<(String, String)>,
    /// iNav: the whole rule table (motor 1 first).
    pub rules: Option<Vec<MotorRule>>,
    /// Betaflight: the mixer type.
    pub bf_mode: Option<u8>,
    /// iNav: the mixer profile the page read; refused if the board is on
    /// another one.
    pub mixer_profile: Option<u8>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_round_trip() {
        let r = MotorRule {
            throttle: 1.0,
            roll: -0.5,
            pitch: 0.866,
            yaw: -1.0,
        };
        let p = inav_set_rule(2, Some(&r)).unwrap();
        assert_eq!(p[0], 2);
        assert_eq!(u16::from_le_bytes([p[1], p[2]]), 3000);
        assert_eq!(u16::from_le_bytes([p[3], p[4]]), 1500);
        let mut table = p[1..].to_vec();
        table.extend_from_slice(&inav_set_rule(1, None).unwrap()[1..]);
        assert_eq!(inav_rules(&table, 12), [r]);
        assert!(inav_set_rule(0, Some(&MotorRule { yaw: 2.5, ..r })).is_none());
        assert!(same_rules(&[r], &[MotorRule { roll: -0.5001, ..r }]));
        assert!(!same_rules(&[r], &[MotorRule { yaw: 1.0, ..r }]));
        // iNav sends -1.667 as 333 and reads it back as 332 (f32, truncated).
        let w = MotorRule { roll: -1.667, ..r };
        let back = ((-1.667f32 + 2.0) * 1000.0) as u16;
        assert_eq!(back, 332);
        assert!(same_rules(
            &[w],
            &[MotorRule {
                roll: weight(back),
                ..r
            }]
        ));
        assert!(!same_rules(&[w], &[MotorRule { roll: -1.669, ..r }]));
        let mut status = vec![0u8; 13 + 8];
        status.push(1);
        assert_eq!(inav_mixer_profile(&status), Some(1));
        assert_eq!(inav_mixer_profile(&[0; 13]), None);
        assert!(!has_throttle(&MotorRule {
            throttle: 0.0002,
            ..r
        }));
        assert!(!rule_ok(&MotorRule {
            roll: f32::NAN,
            ..r
        }));
    }

    #[test]
    fn bf_tables() {
        // mixers[] in mixer_init.c: motors per type.
        let count = |m| bf_rules(m).len();
        assert_eq!(
            (count(1), count(3), count(10), count(11), count(27)),
            (3, 4, 6, 8, 8)
        );
        assert_eq!(count(23), 0);
        assert!(bf_mode_known(27) && !bf_mode_known(0) && !bf_mode_known(28));
        assert_eq!(bf_layouts().len(), 27);
        let inav: Vec<u8> = inav_layouts().iter().map(|l| l.id).collect();
        assert!(
            inav.contains(&3) && inav.contains(&14) && !inav.contains(&4) && !inav.contains(&23)
        );
        // Quad X motor 1 is rear right.
        let m1 = bf_rules(3)[0];
        assert!(m1.roll < 0.0 && m1.pitch > 0.0);
    }
}
