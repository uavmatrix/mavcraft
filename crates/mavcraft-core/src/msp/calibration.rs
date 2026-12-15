//! Accelerometer and compass calibration on iNav and Betaflight boards
//! (Setup › Accelerometer and Setup › Compass over MSP).
//!
//! iNav calibrates the accelerometer from six still positions, one per
//! MSP_ACC_CALIBRATION (sensors/acceleration.c): the board works out which
//! side is down itself, starting again whenever the reading is taken top up.
//! Betaflight takes one reading, level (sensors/acceleration_init.c). Both
//! start the compass calibration with MSP_MAG_CALIBRATION and run it for a
//! fixed time while the aircraft is turned around.

use serde::{Deserialize, Serialize};

/// MSP commands for calibration.
pub mod cmd {
    /// iNav: accelerometer position flags u8, accZero x,y,z, accGain x,y,z,
    /// magZero x,y,z, optical flow scale, magGain x,y,z (all 16 bit).
    pub const CALIBRATION_DATA: u16 = 14;
    /// Take an accelerometer reading (refused or ignored while armed).
    pub const ACC_CALIBRATION: u16 = 205;
    /// Start the compass calibration.
    pub const MAG_CALIBRATION: u16 = 206;
}

/// Bits of the MSP sensor field (iNav packSensorStatus, Betaflight
/// MSP_STATUS): accelerometer 0, compass 2.
pub const SENSOR_ACC: u16 = 1 << 0;
pub const SENSOR_MAG: u16 = 1 << 2;

/// iNav `armingFlags` (fc/runtime_config.h).
pub mod inav_flag {
    pub const SENSORS_CALIBRATING: u32 = 1 << 9;
    pub const COMPASS_NOT_CALIBRATED: u32 = 1 << 12;
    pub const ACCELEROMETER_NOT_CALIBRATED: u32 = 1 << 13;
}

/// Betaflight `armingDisableFlags` (fc/runtime_config.h).
pub mod bf_flag {
    /// Gyro, accelerometer, barometer or compass calibration running
    /// (fc/core.c isCalibrating).
    pub const CALIBRATING: u32 = 1 << 12;
    pub const ACC_CALIBRATION: u32 = 1 << 23;
}

/// Betaflight's compass calibration: it waits up to 15 s for the aircraft
/// to start turning, then collects for 30 s (sensors/compass.c
/// CALIBRATION_WAIT_US, CALIBRATION_TIME_US).
pub const BF_MAG_WAIT_S: u16 = 15;
pub const BF_MAG_TIME_S: u16 = 30;

/// iNav's six positions, by the index the firmware gives them
/// (getPrimaryAxisIndex, after the board alignment): 0 top up, 1 top down,
/// 2 nose up, 3 nose down, 4 right side down, 5 left side down. (Its X axis
/// is the nose and Y the right wing: imu.c gives pitch from -X and roll
/// from Y over Z.)
pub const INAV_POSITIONS: [&str; 6] = ["level", "back", "noseUp", "noseDown", "right", "left"];

/// Bit of each position in the MSP flags (accGetCalibrationAxisFlags maps
/// them to the configurator's order).
const INAV_POSITION_BIT: [u8; 6] = [0, 1, 3, 5, 2, 4];

/// Which positions the MSP flags say are done, by position index.
pub fn inav_positions(flags: u8) -> [bool; 6] {
    let mut done = [false; 6];
    for (i, bit) in INAV_POSITION_BIT.iter().enumerate() {
        done[i] = flags & (1 << bit) != 0;
    }
    done
}

/// iNav MSP_CALIBRATION_DATA, parsed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InavCalData {
    pub flags: u8,
    pub acc_zero: [i16; 3],
    pub acc_gain: [i16; 3],
    pub mag_zero: [i16; 3],
    pub mag_gain: Option<[i16; 3]>,
}

pub fn parse_inav(p: &[u8]) -> Option<InavCalData> {
    let v = |i: usize| -> Option<i16> { Some(i16::from_le_bytes([*p.get(i)?, *p.get(i + 1)?])) };
    let three = |at: usize| -> Option<[i16; 3]> { Some([v(at)?, v(at + 2)?, v(at + 4)?]) };
    Some(InavCalData {
        flags: *p.first()?,
        acc_zero: three(1)?,
        acc_gain: three(7)?,
        mag_zero: three(13)?,
        // After the optical flow scale (19); boards without a compass
        // send zeros.
        mag_gain: three(21),
    })
}

/// Betaflight array settings `acc_calibration` (x, y, z, calibrated) and
/// `mag_calibration` (x, y, z): the first three numbers.
pub fn parse_triplet(value: &str) -> Option<[i16; 3]> {
    let n: Vec<i16> = value
        .split(',')
        .map(|s| s.trim().parse().ok())
        .collect::<Option<Vec<_>>>()?;
    (n.len() >= 3).then(|| [n[0], n[1], n[2]])
}

/// What the Accelerometer and Compass pages show.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Calibration {
    /// The board has an accelerometer / a compass.
    pub acc: bool,
    pub mag: bool,
    /// iNav: which of the six positions are done, by position index
    /// (see [`INAV_POSITIONS`]). All done once the board holds a full
    /// calibration. `None` on Betaflight (one level reading).
    pub positions: Option<[bool; 6]>,
    pub acc_zero: Option<[i16; 3]>,
    /// iNav only.
    pub acc_gain: Option<[i16; 3]>,
    pub mag_zero: Option<[i16; 3]>,
    /// iNav only.
    pub mag_gain: Option<[i16; 3]>,
    /// The board says it won't arm without this calibration.
    pub acc_needed: bool,
    pub mag_needed: bool,
    /// A calibration is running (Betaflight: any of its sensors).
    pub busy: bool,
    /// How long the compass calibration collects, seconds (iNav
    /// `mag_calibration_time`; Betaflight 30 after it sees the aircraft
    /// turn).
    pub mag_seconds: u16,
}

/// The sensor to calibrate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Sensor {
    Acc,
    Mag,
}

/// What an iNav accelerometer reading did, from the position flags before
/// and after it: `Some(index)` of the position it took (or `Some(0)` with
/// all done when it finished the set), `None` while nothing changed.
pub fn inav_reading(before: u8, after: u8) -> Option<usize> {
    if after == before {
        return None;
    }
    if after & 0x3f == 0x3f {
        return Some(0);
    }
    let a = inav_positions(after);
    let b = inav_positions(before);
    // A reading top up starts again, so `before` may have more done.
    if a[0] && (!b[0] || a.iter().filter(|d| **d).count() == 1) {
        return Some(0);
    }
    (1..6).find(|&i| a[i] && !b[i])
}

/// Follows the position flags after one iNav accelerometer reading
/// starts. A reading level clears every position at once (in the MSP
/// handler, before the 0.5 s of readings), so a reading level that ends
/// where it started (only level done) still shows as `0x01 → 0x00 → 0x01`.
pub struct InavReading {
    before: u8,
    base: u8,
    last: u8,
}

impl InavReading {
    pub fn new(before: u8) -> InavReading {
        InavReading {
            before,
            base: before,
            last: before,
        }
    }

    /// One poll of the flags: the position taken once there is one.
    pub fn push(&mut self, flags: u8) -> Option<usize> {
        self.last = flags;
        if flags == 0 && self.base != 0 {
            // Started again from level: compare with the cleared set.
            self.base = 0;
            return None;
        }
        inav_reading(self.base, flags)
    }

    /// Why no reading came, for the refusal.
    pub fn why_not(&self) -> &'static str {
        // The sixth reading solves; a failed solve drops all six.
        if self.last == 0 && (self.before & 0x3f).count_ones() == 5 {
            "the board couldn't work out a calibration from these readings and dropped them: start again with it level"
        } else if self.base != self.before {
            "the board started again from level but took no reading: hold it still"
        } else {
            "the board took no reading: hold it still, square on one side (after a full calibration INAV starts again only from level)"
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_follow_the_firmware_bit_map() {
        // bitMap { 0, 1, 3, 5, 2, 4 }: nose up (2) is bit 3, right side
        // down (4) bit 2.
        assert_eq!(
            inav_positions(0b0000_1000),
            [false, false, true, false, false, false]
        );
        assert_eq!(
            inav_positions(0b0000_0100),
            [false, false, false, false, true, false]
        );
        assert_eq!(inav_positions(0x3f), [true; 6]);
    }

    #[test]
    fn parses_calibration_data() {
        let mut p = vec![0x01];
        for v in [
            1i16, -2, 3, 4096, 4100, 4090, -50, 60, -70, 256, 1024, 1000, 980,
        ] {
            p.extend_from_slice(&v.to_le_bytes());
        }
        let d = parse_inav(&p).unwrap();
        assert_eq!(d.flags, 1);
        assert_eq!(d.acc_zero, [1, -2, 3]);
        assert_eq!(d.acc_gain, [4096, 4100, 4090]);
        assert_eq!(d.mag_zero, [-50, 60, -70]);
        assert_eq!(d.mag_gain, Some([1024, 1000, 980]));
        assert_eq!(parse_inav(&p[..21]).unwrap().mag_gain, None);
        assert!(parse_inav(&p[..10]).is_none());
    }

    #[test]
    fn betaflight_arrays() {
        assert_eq!(parse_triplet("12,-3,0,1"), Some([12, -3, 0]));
        assert_eq!(parse_triplet("1, 2, 3"), Some([1, 2, 3]));
        assert_eq!(parse_triplet("1,2"), None);
        assert_eq!(parse_triplet("a,b,c"), None);
    }

    #[test]
    fn reading_outcomes() {
        // Level after a full calibration: starts again with level done.
        assert_eq!(inav_reading(0x3f, 0x01), Some(0));
        // Nose up added.
        assert_eq!(inav_reading(0x01, 0x09), Some(2));
        // The sixth: full set.
        assert_eq!(inav_reading(0x3d, 0x3f), Some(0));
        // Level again part way: back to level only.
        assert_eq!(inav_reading(0x09, 0x01), Some(0));
        assert_eq!(inav_reading(0x09, 0x09), None);
        // Dropped (failed set): no position.
        assert_eq!(inav_reading(0x3d, 0x00), None);
    }

    #[test]
    fn level_again_with_only_level_done() {
        // 0x01 -> 0x00 (cleared at the start) -> 0x01 (taken).
        let mut w = InavReading::new(0x01);
        assert_eq!(w.push(0x01), None);
        assert_eq!(w.push(0x00), None);
        assert_eq!(w.push(0x00), None);
        assert_eq!(w.push(0x01), Some(0));
        // Restarted, nothing taken.
        let mut w = InavReading::new(0x3f);
        assert_eq!(w.push(0x00), None);
        assert!(w.why_not().contains("started again"));
        // A failed sixth.
        let mut w = InavReading::new(0x3d);
        assert_eq!(w.push(0x00), None);
        assert!(w.why_not().contains("dropped"));
        // Nothing at all.
        let mut w = InavReading::new(0x3f);
        assert_eq!(w.push(0x3f), None);
        assert!(w.why_not().contains("took no reading"));
    }
}
