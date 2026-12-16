//! ACFLY (ACFly Prophet) autopilots.
//!
//! ACFLY says PX4 in its HEARTBEAT and uses PX4's mode numbers and integer
//! parameter encoding, but its parameters are its own. It does no checks
//! when a parameter is written: PARAM_SET stores the four raw bytes, saves
//! them to flash and echoes back the value that was sent, whatever it was.
//! So the ground station checks instead, with the table here, and reads the
//! value back after a write (`Gcs::set_param`).
//!
//! Meanings, units and limits come from ACFLY's published source (Prophet
//! V10, June 2025: Modes/Modes.hpp, Modes/MSafe.cpp,
//! ControlSystem/ctrl_Position.cpp, MeasurementSystem/MeasurementSystem.hpp)
//! and were checked against the parameter list of a K9 118.67 board.

use crate::params::{REAL32, UINT32, UINT8};

/// Parameters only ACFLY has. One of them in a parameter list means ACFLY.
pub const SIGNATURE: [&str; 2] = ["Sf_SfRtMode", "Init_Firmware_V"];

/// ACFLY ignores writes to these: they are counters and the firmware version.
pub const READ_ONLY: [&str; 2] = ["Init_Boot_Count", "Init_Firmware_V"];

/// One ACFLY parameter MavCraft shows on its own pages.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Spec {
    pub name: &'static str,
    /// MAV_PARAM_TYPE the vehicle reports for it.
    pub ptype: u8,
    pub min: f64,
    pub max: f64,
    /// Values it may take, when it is a choice; empty for a number or bitmask.
    pub values: &'static [u32],
}

const fn num(name: &'static str, min: f64, max: f64) -> Spec {
    Spec {
        name,
        ptype: REAL32,
        min,
        max,
        values: &[],
    }
}

const fn bits(name: &'static str, max: u32) -> Spec {
    Spec {
        name,
        ptype: UINT32,
        min: 0.0,
        max: max as f64,
        values: &[],
    }
}

/// Flight modes a slot of the mode switch can hold (`AFunc` in Modes.hpp).
pub const SWITCH_MODES: [u32; 15] = [1, 2, 3, 5, 6, 7, 8, 11, 12, 13, 16, 22, 23, 24, 36];

const fn slot(name: &'static str) -> Spec {
    Spec {
        name,
        ptype: UINT8,
        min: 1.0,
        max: 36.0,
        values: &SWITCH_MODES,
    }
}

/// `Sf_SfRtMode` bit 0: return home when the RC signal is lost (else hover).
pub const SF_RT_MODE_RC_LOSS_RTL: u32 = 1 << 0;
/// `FENCE_ENABLE` bit 0: the simple fence (radius and altitude around home).
pub const FENCE_SIMPLE: u32 = 1 << 0;
/// `FENCE_ENABLE` bit 1: the polygon fences uploaded from the ground station.
pub const FENCE_POLYGONS: u32 = 1 << 1;

/// `MFunc_Configs` bits that decide arming (Modes.hpp `MCfg_*`).
pub const CONFIG_BITS: [(u32, &str); 11] = [
    (0, "resetWp0"),
    (1, "missionRcLossRtl"),
    (2, "noSticksInAuto"),
    (3, "resumeAuto"),
    (6, "posRcLossHold"),
    (8, "noArmHeading"),
    (9, "noArmNoPosition"),
    (10, "armBadVoltage"),
    (11, "armBadPosition"),
    (12, "noArmSdFull"),
    (24, "noMissionNoFix"),
];

/// The ACFLY parameters MavCraft edits, with the limits it enforces.
/// Distances in ACFLY's safety group are in cm and speeds in cm/s; fence
/// sizes are in m; voltages in V; battery capacity in Wh.
pub const SPECS: &[Spec] = &[
    // Safety: what happens when the RC signal is lost, and how it returns.
    Spec {
        name: "Sf_SfRtMode",
        ptype: UINT32,
        min: 0.0,
        max: 3.0,
        values: &[],
    },
    num("Sf_RtSpeed", 100.0, 2000.0),
    num("Sf_GbRtHRange", 0.0, 100_000.0),
    num("Sf_GbRtHeight", 0.0, 50_000.0),
    // Low battery: 5 V or less is off (MSafe.cpp).
    num("Sf_AlarmVolt", 0.0, 100.0),
    num("Sf_FcRTLVolt", 0.0, 100.0),
    num("Sf_FcLandVolt", 0.0, 100.0),
    // Fence (Avoidance group).
    bits("FENCE_ENABLE", FENCE_SIMPLE | FENCE_POLYGONS),
    num("FENCE_RADIUS", 0.0, 100_000.0),
    num("FENCE_ALT_MIN", -1000.0, 10_000.0),
    num("FENCE_ALT_MAX", 0.0, 10_000.0),
    // Battery (MeasurementSystem.hpp BatteryCfg).
    num("Bat_Capacity", 0.0, 100_000.0),
    num("Bat_STVoltage", 0.0, 100.0),
    // Voltage = ADC pin volts × Bat_VoltMKp, current = pin volts ×
    // Bat_CurrentMKp (drv_ADC.cpp). A 0 multiplier would read 0 V and could
    // set off a low-voltage failsafe, so it stays above 1; a 0 current
    // multiplier reads 0 A for good (and can't be calibrated back).
    num("Bat_VoltMKp", 1.0, 100.0),
    num("Bat_CurrentMKp", 0.1, 1000.0),
    // Charge curve: pack voltage offsets from Bat_STVoltage at 0..100 %
    // (ctrl_Main.cpp get_MainBatteryRMPercent).
    num("Bat_VoltP0", -50.0, 50.0),
    num("Bat_VoltP1", -50.0, 50.0),
    num("Bat_VoltP2", -50.0, 50.0),
    num("Bat_VoltP3", -50.0, 50.0),
    num("Bat_VoltP4", -50.0, 50.0),
    num("Bat_VoltP5", -50.0, 50.0),
    num("Bat_VoltP6", -50.0, 50.0),
    num("Bat_VoltP7", -50.0, 50.0),
    num("Bat_VoltP8", -50.0, 50.0),
    num("Bat_VoltP9", -50.0, 50.0),
    num("Bat_VoltP10", -50.0, 50.0),
    num("Bat2_Capacity", 0.0, 100_000.0),
    num("Bat2_STVoltage", 0.0, 100.0),
    num("Bat2_VoltMKp", 1.0, 100.0),
    num("Bat2_VoltP0", -50.0, 50.0),
    num("Bat2_VoltP1", -50.0, 50.0),
    num("Bat2_VoltP2", -50.0, 50.0),
    num("Bat2_VoltP3", -50.0, 50.0),
    num("Bat2_VoltP4", -50.0, 50.0),
    num("Bat2_VoltP5", -50.0, 50.0),
    num("Bat2_VoltP6", -50.0, 50.0),
    num("Bat2_VoltP7", -50.0, 50.0),
    num("Bat2_VoltP8", -50.0, 50.0),
    num("Bat2_VoltP9", -50.0, 50.0),
    num("Bat2_VoltP10", -50.0, 50.0),
    // Mode switch: six positions of channel 5, after arming.
    slot("MFunc_Bt1AF1"),
    slot("MFunc_Bt1AF2"),
    slot("MFunc_Bt1AF3"),
    slot("MFunc_Bt1AF4"),
    slot("MFunc_Bt1AF5"),
    slot("MFunc_Bt1AF6"),
    // Arming and mode options.
    Spec {
        name: "MFunc_Configs",
        ptype: UINT32,
        min: 0.0,
        max: u32::MAX as f64,
        values: &[],
    },
];

pub fn spec(name: &str) -> Option<&'static Spec> {
    SPECS.iter().find(|s| s.name == name)
}

/// Why a value must not be written to an ACFLY parameter, if it mustn't.
pub fn check_write(name: &str, value: f64) -> Result<(), String> {
    if READ_ONLY.contains(&name) {
        return Err(format!("{name} is read-only on ACFLY"));
    }
    let Some(s) = spec(name) else {
        return Ok(());
    };
    if !value.is_finite() || value < s.min || value > s.max {
        return Err(format!("{name} must be {} to {}", s.min, s.max));
    }
    if s.ptype != REAL32 && value.fract() != 0.0 {
        return Err(format!("{name} must be a whole number"));
    }
    if !s.values.is_empty() && !s.values.contains(&(value as u32)) {
        return Err(format!("{value} is not a valid {name}"));
    }
    Ok(())
}

/// Whether a value read back after a write is the one written. Floats
/// travel as f32.
pub fn same_value(ptype: u8, wrote: f64, read: f64) -> bool {
    if ptype == REAL32 {
        (wrote as f32) == (read as f32)
    } else {
        wrote.round() == read.round()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Names and MAV_PARAM_TYPEs from a K9 118.67 board.
    fn board() -> Vec<(&'static str, u8)> {
        include_str!("acfly_params.tsv")
            .lines()
            .filter_map(|l| {
                let (n, t) = l.split_once('\t')?;
                Some((n, t.trim().parse().ok()?))
            })
            .collect()
    }

    #[test]
    fn board_list_is_complete() {
        assert_eq!(board().len(), 686);
    }

    #[test]
    fn every_spec_is_on_the_board_with_its_type() {
        let b = board();
        for s in SPECS {
            let t = b.iter().find(|(n, _)| *n == s.name).map(|(_, t)| *t);
            assert_eq!(t, Some(s.ptype), "{}", s.name);
            assert!(s.min <= s.max, "{}", s.name);
        }
        for n in SIGNATURE.iter().chain(READ_ONLY.iter()) {
            assert!(b.iter().any(|(m, _)| m == n), "{n}");
        }
    }

    #[test]
    fn signature_is_not_px4_or_ardupilot() {
        // PX4 and ArduPilot names are upper case; ACFLY's mix cases.
        for n in SIGNATURE {
            assert_ne!(n.to_ascii_uppercase(), n);
        }
    }

    #[test]
    fn refuses_bad_writes() {
        assert!(check_write("Init_Firmware_V", 1.0).is_err());
        assert!(check_write("Init_Boot_Count", 0.0).is_err());
        assert!(check_write("Sf_RtSpeed", 50.0).is_err());
        assert!(check_write("Sf_RtSpeed", 800.0).is_ok());
        assert!(check_write("Sf_RtSpeed", f64::NAN).is_err());
        assert!(check_write("FENCE_ENABLE", 4.0).is_err());
        assert!(check_write("FENCE_ENABLE", 3.0).is_ok());
        assert!(check_write("FENCE_ENABLE", 1.5).is_err());
        assert!(check_write("MFunc_Bt1AF1", 4.0).is_err());
        assert!(check_write("MFunc_Bt1AF1", 22.0).is_ok());
        // Not in the table: the vehicle's own list decides (unknown names are
        // refused before this).
        assert!(check_write("AC_maxLean", 30.0).is_ok());
    }

    #[test]
    fn battery_multipliers_never_zero() {
        assert!(check_write("Bat_VoltMKp", 0.0).is_err());
        assert!(check_write("Bat_VoltMKp", 11.0).is_ok());
        assert!(check_write("Bat_CurrentMKp", 50.0).is_ok());
        assert!(check_write("Bat_CurrentMKp", 0.0).is_err());
        assert!(check_write("Bat_VoltP10", 0.6).is_ok());
        assert!(check_write("Bat2_VoltP0", -60.0).is_err());
    }

    #[test]
    fn readback_compare() {
        assert!(same_value(REAL32, 0.1, 0.1f32 as f64));
        assert!(!same_value(REAL32, 10.0, 8.0));
        assert!(same_value(UINT32, 2.0, 2.0));
        assert!(!same_value(UINT8, 22.0, 1.0));
    }
}
