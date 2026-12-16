//! What iNav and Betaflight configurators set up over MSP, as plain data:
//! the encoding and decoding, from each firmware's `msp.c` / `fc_msp.c`
//! (iNav 9.1.0, Betaflight 2026.12.2). [`crate::Gcs`] sends them through
//! the board's bridge.

use serde::{Deserialize, Serialize};

use super::decode::Variant;

/// MSP commands used here.
pub mod cmd {
    pub const MODE_RANGES: u16 = 34;
    pub const SET_MODE_RANGE: u16 = 35;
    pub const BOXNAMES: u16 = 116;
    pub const BOXIDS: u16 = 119;
    /// Betaflight only.
    pub const MODE_RANGES_EXTRA: u16 = 238;
    pub const EEPROM_WRITE: u16 = 250;
}

/// Mode activation ranges a board holds (rc_modes.h
/// MAX_MODE_ACTIVATION_CONDITION_COUNT).
pub fn mode_slots(v: Variant) -> usize {
    match v {
        Variant::Inav => 40,
        Variant::Betaflight => 20,
    }
}

/// A switch range: channel step 0 is 900 µs, each step 25 µs, up to 48
/// (2100 µs) (`CHANNEL_RANGE_STEP_WIDTH`, rc_modes.h).
pub const STEP_US: u16 = 25;
pub const STEP_MIN_US: u16 = 900;
pub const MAX_STEP: u8 = 48;

pub fn step_to_us(step: u8) -> u16 {
    STEP_MIN_US + step.min(MAX_STEP) as u16 * STEP_US
}

/// The nearest step for a pulse width.
pub fn us_to_step(us: u16) -> u8 {
    let us = us.clamp(STEP_MIN_US, step_to_us(MAX_STEP));
    (((us - STEP_MIN_US) as f32 / STEP_US as f32).round() as u8).min(MAX_STEP)
}

/// One flight mode (a "box"): its permanent id and the firmware's name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModeBox {
    pub id: u8,
    pub name: String,
}

/// One mode activation range (`modeActivationCondition_t`): the mode is on
/// while AUX channel `aux` (0 = channel 5) is from `start_us` to `end_us`.
/// A slot whose start isn't below its end is unused (IS_RANGE_USABLE).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ModeRange {
    pub mode: u8,
    pub aux: u8,
    pub start_us: u16,
    pub end_us: u16,
    /// Betaflight: the mode (permanent id) this slot is linked to, which
    /// makes it count even without a usable range (rc_modes.c
    /// isModeActivationConditionPresent). MavCraft leaves linked slots
    /// alone: they are set up in Betaflight Configurator.
    #[serde(default)]
    pub linked: Option<u8>,
}

impl ModeRange {
    pub fn used(&self) -> bool {
        us_to_step(self.start_us) < us_to_step(self.end_us)
    }

    /// Used, or linked to another mode: not free for a new range.
    pub fn taken(&self) -> bool {
        self.used() || self.linked.is_some()
    }

    /// The same slot contents as `o`, as far as MSP_SET_MODE_RANGE sets them.
    pub fn same_range(&self, o: &ModeRange) -> bool {
        (self.mode, self.aux, self.start_us, self.end_us) == (o.mode, o.aux, o.start_us, o.end_us)
    }

    /// An unused slot, as configurators clear one.
    pub const UNUSED: ModeRange = ModeRange {
        mode: 0,
        aux: 0,
        start_us: STEP_MIN_US,
        end_us: STEP_MIN_US,
        linked: None,
    };
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModeSetup {
    /// The modes this board offers (only those its build and settings use).
    pub modes: Vec<ModeBox>,
    /// Every slot, used or not.
    pub ranges: Vec<ModeRange>,
}

/// MSP_BOXNAMES: names, each followed by ';'.
pub fn box_names(p: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(p)
        .split(';')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

/// MSP_MODE_RANGES: 4 bytes per slot (permanent box id, aux channel,
/// start step, end step).
pub fn mode_ranges(p: &[u8]) -> Vec<ModeRange> {
    p.chunks_exact(4)
        .map(|c| ModeRange {
            mode: c[0],
            aux: c[1],
            start_us: step_to_us(c[2]),
            end_us: step_to_us(c[3]),
            linked: None,
        })
        .collect()
}

/// Betaflight MSP_MODE_RANGES_EXTRA (msp.c): a count, then per slot the
/// mode's permanent id, AND/OR logic and the permanent id of the mode it is
/// linked to. Not linked is box 0 (ARM, permanent id 0), which can never be
/// a link target. Marks the linked slots in `ranges`.
pub fn apply_ranges_extra(ranges: &mut [ModeRange], p: &[u8]) {
    let Some((&n, rest)) = p.split_first() else {
        return;
    };
    for (r, c) in ranges.iter_mut().zip(rest.chunks_exact(3).take(n as usize)) {
        r.linked = (c[2] != 0).then_some(c[2]);
    }
}

/// MSP_SET_MODE_RANGE: slot, permanent box id, aux channel, start and end
/// step (5 bytes: both firmwares; Betaflight keeps a range's AND/OR logic
/// and link when they are left out).
pub fn set_mode_range(slot: u8, r: &ModeRange) -> Vec<u8> {
    vec![
        slot,
        r.mode,
        r.aux,
        us_to_step(r.start_us),
        us_to_step(r.end_us),
    ]
}

/// The modes as a list of boxes: names and permanent ids come in the same
/// order (MSP_BOXNAMES, MSP_BOXIDS).
pub fn modes(names: &[String], ids: &[u8]) -> Vec<ModeBox> {
    names
        .iter()
        .zip(ids)
        .map(|(n, id)| ModeBox {
            id: *id,
            name: n.clone(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps() {
        assert_eq!(step_to_us(0), 900);
        assert_eq!(step_to_us(32), 1700);
        assert_eq!(step_to_us(48), 2100);
        assert_eq!(us_to_step(1700), 32);
        assert_eq!(us_to_step(1712), 32);
        assert_eq!(us_to_step(1713), 33);
        assert_eq!(us_to_step(3000), 48);
    }

    #[test]
    fn ranges_round_trip() {
        let p = [0, 0, 32, 48, 1, 1, 0, 0];
        let r = mode_ranges(&p);
        assert_eq!(
            r[0],
            ModeRange {
                mode: 0,
                aux: 0,
                start_us: 1700,
                end_us: 2100,
                linked: None,
            }
        );
        assert!(r[0].used());
        assert!(!r[1].used());
        assert_eq!(set_mode_range(3, &r[0]), [3, 0, 0, 32, 48]);
        assert!(!ModeRange::UNUSED.used());
    }

    #[test]
    fn linked_slots() {
        let mut r = mode_ranges(&[1, 0, 32, 48, 2, 1, 0, 0, 0, 0, 0, 0]);
        apply_ranges_extra(&mut r, &[3, 1, 0, 0, 2, 1, 1, 0, 0, 0]);
        assert_eq!(r[0].linked, None);
        assert_eq!(r[1].linked, Some(1));
        assert!(!r[1].used() && r[1].taken());
        assert!(!r[2].taken());
    }

    #[test]
    fn names() {
        let n = box_names(b"ARM;ANGLE;NAV ALTHOLD;");
        assert_eq!(n, ["ARM", "ANGLE", "NAV ALTHOLD"]);
        let m = modes(&n, &[0, 1, 3]);
        assert_eq!(
            m[2],
            ModeBox {
                id: 3,
                name: "NAV ALTHOLD".into()
            }
        );
    }
}
