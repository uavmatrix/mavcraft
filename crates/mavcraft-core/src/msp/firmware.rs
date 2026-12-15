//! Firmware on iNav and Betaflight boards: what the board runs, and
//! restarting it into the chip's ROM bootloader (DFU) to write new firmware.

use serde::Serialize;

/// MSP_REBOOT (68). iNav 9: one byte, non-zero restarts into the ROM
/// bootloader (fc_msp.c mspFcRebootCommand). Betaflight: one byte, the
/// reboot type (msp.c: 0 firmware, 1 ROM bootloader, 2/3 mass storage,
/// 4 flash bootloader); it answers with the type it took.
pub const REBOOT: u16 = 68;
/// Betaflight MSP_REBOOT_BOOTLOADER_ROM, and iNav's "DFU" flag.
pub const REBOOT_DFU: u8 = 1;

/// What the board runs, for the firmware page.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct MspBoard {
    /// "inav" or "betaflight".
    pub firmware: &'static str,
    pub version: String,
    /// The build target (iNav names its release files after it).
    pub target: String,
    /// The 4-character board id.
    pub board_id: String,
}

/// Whether Betaflight's MSP_REBOOT answer says it took the DFU restart: it
/// echoes the type it took (4.3 and later).
pub fn bf_took_dfu(answer: &[u8]) -> bool {
    answer.first() == Some(&REBOOT_DFU)
}

/// INAV takes the DFU flag from 9.0.0 (fc_msp.c mspFcRebootCommand); 8.x
/// ignores the payload, does a normal restart and answers the same.
pub fn inav_reboots_to_dfu(version: &str) -> bool {
    version
        .split('.')
        .next()
        .and_then(|m| m.trim().parse::<u32>().ok())
        .is_some_and(|m| m >= 9)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reboot_answers() {
        assert!(bf_took_dfu(&[1]));
        assert!(!bf_took_dfu(&[0]));
        assert!(!bf_took_dfu(&[]));
        assert!(inav_reboots_to_dfu("9.0.0"));
        assert!(inav_reboots_to_dfu("10.1.2"));
        assert!(!inav_reboots_to_dfu("8.0.1"));
        assert!(!inav_reboots_to_dfu(""));
    }
}
