//! Flight modes and arming blockers of iNav and Betaflight boards.
//!
//! An MSP board reports which "boxes" (switchable modes) are on, by position
//! in its MSP_BOXIDS list; each position holds a permanent id that stays the
//! same across firmware versions (`boxes[]` in iNav `fc/fc_msp_box.c` and
//! Betaflight `msp/msp_box.c`). Several boxes can be on at once; the mode
//! MavCraft shows is the one the firmware's own OSD shows, in the same order
//! of precedence (iNav `io/osd.c` OSD_FLYMODE, Betaflight
//! `osd/osd_elements.c` osdElementFlymode).
//!
//! MavCraft carries the result as a HEARTBEAT custom mode: one of the codes
//! below, plus [`ALTHOLD_FLAG`] when an iNav multirotor holds altitude in a
//! manual mode. These codes are MavCraft's own, used only between the MSP
//! link and the rest of MavCraft; nothing sends them to a vehicle.

use super::decode::{Platform, Status, Variant};
use crate::autopilot::FlightMode;

/// Permanent box ids, iNav 9.1.0 `fc/fc_msp_box.c`.
pub mod inav_box {
    pub const ARM: u8 = 0;
    pub const ANGLE: u8 = 1;
    pub const HORIZON: u8 = 2;
    pub const NAV_ALTHOLD: u8 = 3;
    pub const NAV_RTH: u8 = 10;
    pub const NAV_POSHOLD: u8 = 11;
    pub const MANUAL: u8 = 12;
    pub const FAILSAFE: u8 = 27;
    pub const NAV_WP: u8 = 28;
    pub const NAV_COURSE_HOLD: u8 = 45;
    pub const NAV_CRUISE: u8 = 53;
    pub const ANGLE_HOLD: u8 = 64;
}

/// Permanent box ids, Betaflight 2026.12.2 `msp/msp_box.c`.
pub mod bf_box {
    pub const ARM: u8 = 0;
    pub const ANGLE: u8 = 1;
    pub const HORIZON: u8 = 2;
    pub const ALTHOLD: u8 = 3;
    pub const HEADFREE: u8 = 6;
    pub const POS_HOLD: u8 = 11;
    pub const PASSTHRU: u8 = 12;
    pub const FAILSAFE: u8 = 27;
    pub const AIR_MODE: u8 = 28;
    pub const GPS_RESCUE: u8 = 46;
    pub const ACRO_TRAINER: u8 = 47;
    pub const CHIRP: u8 = 55;
}

/// iNav 9.1.0 `armingFlag_e` (`fc/runtime_config.h`): ARMED.
pub const INAV_ARMED: u32 = 1 << 2;

/// MavCraft's mode codes for MSP boards (HEARTBEAT custom_mode).
pub mod code {
    pub const ACRO: u32 = 0;
    pub const ANGLE: u32 = 1;
    pub const HORIZON: u32 = 2;
    pub const MANUAL: u32 = 3;
    pub const FAILSAFE: u32 = 4;
    pub const RTH: u32 = 5;
    pub const POSHOLD: u32 = 6;
    pub const LOITER: u32 = 7;
    pub const CRUISE: u32 = 8;
    pub const COURSE_HOLD: u32 = 9;
    pub const WAYPOINT: u32 = 10;
    pub const ALTHOLD: u32 = 11;
    pub const ANGLE_HOLD: u32 = 12;
    pub const GPS_RESCUE: u32 = 13;
    pub const HEADFREE: u32 = 14;
    pub const PASSTHRU: u32 = 15;
    pub const CHIRP: u32 = 16;
    pub const ACRO_TRAINER: u32 = 17;
    pub const AIR: u32 = 18;
}

/// Set with a manual mode code: iNav altitude hold is on too.
pub const ALTHOLD_FLAG: u32 = 0x100;

const fn m(custom_mode: u32, name: &'static str) -> FlightMode {
    FlightMode { custom_mode, name }
}

/// Every mode an MSP board can report, by MavCraft code. None can be picked
/// from MavCraft: iNav and Betaflight change modes only from the
/// transmitter's switches. The UI translates `mode.<name>`.
pub const REPORT_ONLY: &[FlightMode] = &[
    m(code::ACRO, "ACRO"),
    m(code::ANGLE, "ANGLE"),
    m(code::HORIZON, "HORIZON"),
    m(code::MANUAL, "MANUAL"),
    m(code::FAILSAFE, "FAILSAFE"),
    m(code::RTH, "RTH"),
    m(code::POSHOLD, "POSHOLD"),
    m(code::LOITER, "LOITER"),
    m(code::CRUISE, "CRUISE"),
    m(code::COURSE_HOLD, "COURSE_HOLD"),
    m(code::WAYPOINT, "WAYPOINT"),
    m(code::ALTHOLD, "ALT_HOLD"),
    m(code::ANGLE_HOLD, "ANGLE_HOLD"),
    m(code::GPS_RESCUE, "GPS_RESCUE"),
    m(code::HEADFREE, "HEADFREE"),
    m(code::PASSTHRU, "PASSTHRU"),
    m(code::CHIRP, "CHIRP"),
    m(code::ACRO_TRAINER, "ACRO_TRAINER"),
    m(code::AIR, "AIR"),
    m(code::ACRO | ALTHOLD_FLAG, "ACRO_ALTHOLD"),
    m(code::ANGLE | ALTHOLD_FLAG, "ANGLE_ALTHOLD"),
    m(code::HORIZON | ALTHOLD_FLAG, "HORIZON_ALTHOLD"),
    m(code::ANGLE_HOLD | ALTHOLD_FLAG, "ANGLE_HOLD_ALTHOLD"),
];

/// Machine name of a mode code (`UNKNOWN` for codes not in the table).
pub fn mode_name(custom_mode: u32) -> &'static str {
    REPORT_ONLY
        .iter()
        .find(|f| f.custom_mode == custom_mode)
        .map_or("UNKNOWN", |f| f.name)
}

/// Which permanent ids are on, given the board's MSP_BOXIDS list.
pub struct ActiveBoxes<'a> {
    ids: &'a [u8],
    status: &'a Status,
}

impl<'a> ActiveBoxes<'a> {
    pub fn new(ids: &'a [u8], status: &'a Status) -> Self {
        ActiveBoxes { ids, status }
    }
    pub fn on(&self, permanent_id: u8) -> bool {
        self.ids
            .iter()
            .enumerate()
            .any(|(i, &id)| id == permanent_id && self.status.box_on(i))
    }
}

/// Whether the board is armed.
pub fn armed(variant: Variant, boxes: &ActiveBoxes) -> bool {
    match variant {
        // armingFlags carries ARMED; the ARM box mirrors it.
        Variant::Inav => boxes.status.arming_flags & INAV_ARMED != 0,
        // Betaflight: the ARM box is ARMING_FLAG(ARMED) (getBoxIdState).
        Variant::Betaflight => boxes.on(bf_box::ARM),
    }
}

/// The mode code the firmware's OSD would show.
pub fn flight_mode(variant: Variant, platform: Platform, b: &ActiveBoxes) -> u32 {
    match variant {
        Variant::Inav => {
            use inav_box as x;
            let plane = platform == Platform::Airplane;
            // io/osd.c OSD_FLYMODE order. NAV_FW_AUTOLAND, GEO (NAV_SEND_TO)
            // and TURTLE have no box in MSP2_INAV_STATUS and can't be shown.
            if b.on(x::FAILSAFE) {
                code::FAILSAFE
            } else if b.on(x::MANUAL) {
                code::MANUAL
            } else if b.on(x::NAV_RTH) {
                code::RTH
            } else if b.on(x::NAV_POSHOLD) {
                if plane {
                    code::LOITER
                } else {
                    code::POSHOLD
                }
            } else if b.on(x::NAV_CRUISE) || (b.on(x::NAV_COURSE_HOLD) && b.on(x::NAV_ALTHOLD)) {
                code::CRUISE
            } else if b.on(x::NAV_COURSE_HOLD) {
                code::COURSE_HOLD
            } else if b.on(x::NAV_WP) {
                code::WAYPOINT
            } else {
                // The OSD shows ALTHOLD on its own where navigation needs
                // ANGLE with it (fixed wing); on a multirotor it is combined
                // with the manual mode below.
                let alt = b.on(x::NAV_ALTHOLD);
                if alt && plane {
                    return code::ALTHOLD;
                }
                let base = if b.on(x::ANGLE) {
                    code::ANGLE
                } else if b.on(x::HORIZON) {
                    code::HORIZON
                } else if b.on(x::ANGLE_HOLD) {
                    code::ANGLE_HOLD
                } else {
                    code::ACRO
                };
                if alt {
                    base | ALTHOLD_FLAG
                } else {
                    base
                }
            }
        }
        Variant::Betaflight => {
            use bf_box as x;
            // osdElementFlymode order. Air mode turned on as a feature (not
            // a switch) isn't visible over MSP status; it shows as ACRO.
            if b.on(x::FAILSAFE) {
                code::FAILSAFE
            } else if b.on(x::GPS_RESCUE) {
                code::GPS_RESCUE
            } else if b.on(x::HEADFREE) {
                code::HEADFREE
            } else if b.on(x::PASSTHRU) {
                code::PASSTHRU
            } else if b.on(x::POS_HOLD) {
                code::POSHOLD
            } else if b.on(x::ALTHOLD) {
                code::ALTHOLD
            } else if b.on(x::CHIRP) {
                code::CHIRP
            } else if b.on(x::ANGLE) {
                code::ANGLE
            } else if b.on(x::HORIZON) {
                code::HORIZON
            } else if b.on(x::ACRO_TRAINER) {
                code::ACRO_TRAINER
            } else if b.on(x::AIR_MODE) {
                code::AIR
            } else {
                code::ACRO
            }
        }
    }
}

/// The firmware's own short names of what blocks arming, as its CLI
/// `status` prints them. iNav 9.1.0 `armingDisableFlagNames`
/// (`fc/runtime_config.c`) start at bit 6; Betaflight 2026.12.2's
/// (`fc/runtime_config.c`) at bit 0.
pub fn arming_blockers(variant: Variant, flags: u32) -> Vec<&'static str> {
    const INAV: [&str; 25] = [
        "GEOZONE",
        "FS",
        "ANGLE",
        "CAL",
        "OVRLD",
        "NAV",
        "COMPASS",
        "ACC",
        "ARMSW",
        "HWFAIL",
        "BOXFS",
        "PLACEHOLDER",
        "RX",
        "THR",
        "CLI",
        "CMS",
        "OSD",
        "ROLL/PITCH",
        "AUTOTRIM",
        "OOM",
        "SETTINGFAIL",
        "PWMOUT",
        "NOPREARM",
        "DSHOTBEEPER",
        "LANDED",
    ];
    const BF: [&str; 30] = [
        "NOGYRO",
        "FAILSAFE",
        "RXLOSS",
        "NOT_DISARMED",
        "BOXFAILSAFE",
        "RUNAWAY",
        "CRASH",
        "THROTTLE",
        "ANGLE",
        "BOOTGRACE",
        "NOPREARM",
        "LOAD",
        "CALIB",
        "CLI",
        "CMS",
        "BST",
        "MSP",
        "PARALYZE",
        "GPS",
        "RESCUE_SW",
        "DSHOT_TELEM",
        "REBOOT_REQD",
        "DSHOT_BBANG",
        "NO_ACC_CAL",
        "MOTOR_PROTO",
        "FLIP_SWITCH",
        "ALT_HOLD_SW",
        "POS_HOLD_SW",
        "AUTOPILOT_SW",
        "ARM_SWITCH",
    ];
    let (names, first): (&[&str], u32) = match variant {
        Variant::Inav => (&INAV, 6),
        Variant::Betaflight => (&BF, 0),
    };
    (0u32..32)
        .filter(|bit| flags & (1 << bit) != 0)
        .filter_map(|bit| bit.checked_sub(first).and_then(|i| names.get(i as usize)))
        .copied()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status_with(on: &[usize]) -> Status {
        let mut s = Status {
            boxes: vec![0; 8],
            ..Default::default()
        };
        for &i in on {
            s.boxes[i / 8] |= 1 << (i % 8);
        }
        s
    }

    #[test]
    fn inav_precedence_follows_osd() {
        // BOXIDS order from iNav 9.1.0 SITL (first entries).
        let ids = [
            0u8, 51, 61, 1, 2, 35, 5, 8, 6, 7, 32, 11, 10, 28, 53, 45, 30, 31, 55, 59, 46, 3,
        ];
        let pos = |id: u8| ids.iter().position(|&x| x == id).unwrap();
        let mode = |on: &[u8], p| {
            let idx: Vec<usize> = on.iter().map(|&i| pos(i)).collect();
            let st = status_with(&idx);
            flight_mode(Variant::Inav, p, &ActiveBoxes::new(&ids, &st))
        };
        use inav_box as x;
        let mc = Platform::Multirotor;
        assert_eq!(mode(&[], mc), code::ACRO);
        assert_eq!(mode(&[x::ANGLE], mc), code::ANGLE);
        assert_eq!(
            mode(&[x::ANGLE, x::NAV_ALTHOLD], mc),
            code::ANGLE | ALTHOLD_FLAG
        );
        assert_eq!(mode_name(code::ANGLE | ALTHOLD_FLAG), "ANGLE_ALTHOLD");
        // Every code flight_mode can return has a name.
        for c in [code::ACRO, code::HORIZON, code::ANGLE_HOLD] {
            assert_ne!(mode_name(c | ALTHOLD_FLAG), "UNKNOWN");
        }
        assert_eq!(
            mode(&[x::ANGLE, x::NAV_ALTHOLD], Platform::Airplane),
            code::ALTHOLD
        );
        assert_eq!(
            mode(&[x::ANGLE, x::NAV_POSHOLD, x::NAV_ALTHOLD], mc),
            code::POSHOLD
        );
        assert_eq!(mode(&[x::NAV_POSHOLD], Platform::Airplane), code::LOITER);
        assert_eq!(mode(&[x::NAV_RTH, x::NAV_POSHOLD], mc), code::RTH);
        assert_eq!(
            mode(&[x::NAV_COURSE_HOLD, x::NAV_ALTHOLD], Platform::Airplane),
            code::CRUISE
        );
        assert_eq!(mode(&[x::NAV_WP, x::ANGLE], mc), code::WAYPOINT);
    }

    #[test]
    fn bf_precedence_and_armed() {
        // BOXIDS from Betaflight 2026.12.2 SITL.
        let ids = [
            0u8, 1, 2, 5, 3, 6, 27, 11, 46, 56, 7, 13, 19, 26, 30, 32, 33, 34, 36, 37, 45, 49, 51,
            52, 53, 57,
        ];
        let pos = |id: u8| ids.iter().position(|&x| x == id).unwrap();
        let st = status_with(&[pos(0), pos(1), pos(3)]);
        let b = ActiveBoxes::new(&ids, &st);
        assert!(armed(Variant::Betaflight, &b));
        assert_eq!(
            flight_mode(Variant::Betaflight, Platform::Multirotor, &b),
            code::ALTHOLD
        );
        let st = status_with(&[pos(2)]);
        let b = ActiveBoxes::new(&ids, &st);
        assert!(!armed(Variant::Betaflight, &b));
        assert_eq!(
            flight_mode(Variant::Betaflight, Platform::Multirotor, &b),
            code::HORIZON
        );
    }

    #[test]
    fn blocker_names() {
        // Recorded from the SITLs right after start.
        assert_eq!(
            arming_blockers(Variant::Inav, (1 << 9) | (1 << 13) | (1 << 18)),
            vec!["CAL", "ACC", "RX"]
        );
        assert_eq!(
            arming_blockers(Variant::Betaflight, (1 << 2) | (1 << 8) | (1 << 9)),
            vec!["RXLOSS", "ANGLE", "BOOTGRACE"]
        );
        // ARMED and the other state bits below 6 are not blockers on iNav.
        assert!(arming_blockers(Variant::Inav, INAV_ARMED).is_empty());
    }
}
