//! OSD layout on iNav boards (Setup › OSD over MSP): where each item sits
//! in each of the board's layouts and whether it shows.

use serde::{Deserialize, Serialize};

use super::settings::MspSetting;

/// MSP commands for the OSD.
pub mod cmd {
    /// iNav: no payload: layout count u8, item count u8. With a layout u8:
    /// every item's position u16 in it.
    pub const INAV_OSD_LAYOUTS: u16 = 0x2012;
    /// iNav: layout u8, item u8, position u16. The firmware checks neither
    /// index (fc_msp.c writes `item_pos[layout][item]` as sent), so the
    /// core does.
    pub const INAV_OSD_SET_LAYOUT_ITEM: u16 = 0x2013;
}

/// Position bits (io/osd.h): `00vb yyyy yyxx xxxx`.
pub const VISIBLE: u16 = 0x2000;
pub const BLINK: u16 = 0x1000;
pub const XY_MAX: u16 = 0x3f;

/// Item names in `osd_items_e` order (iNav 9.1 io/osd.h, without `OSD_`).
pub const INAV_ITEMS: &[&str] = &[
    "RSSI_VALUE",
    "MAIN_BATT_VOLTAGE",
    "CROSSHAIRS",
    "ARTIFICIAL_HORIZON",
    "HORIZON_SIDEBARS",
    "ONTIME",
    "FLYTIME",
    "FLYMODE",
    "CRAFT_NAME",
    "THROTTLE_POS",
    "VTX_CHANNEL",
    "CURRENT_DRAW",
    "MAH_DRAWN",
    "GPS_SPEED",
    "GPS_SATS",
    "ALTITUDE",
    "ROLL_PIDS",
    "PITCH_PIDS",
    "YAW_PIDS",
    "POWER",
    "GPS_LON",
    "GPS_LAT",
    "HOME_DIR",
    "HOME_DIST",
    "HEADING",
    "VARIO",
    "VERTICAL_SPEED_INDICATOR",
    "AIR_SPEED",
    "ONTIME_FLYTIME",
    "RTC_TIME",
    "MESSAGES",
    "GPS_HDOP",
    "MAIN_BATT_CELL_VOLTAGE",
    "SCALED_THROTTLE_POS",
    "HEADING_GRAPH",
    "EFFICIENCY_MAH_PER_KM",
    "WH_DRAWN",
    "BATTERY_REMAINING_CAPACITY",
    "BATTERY_REMAINING_PERCENT",
    "EFFICIENCY_WH_PER_KM",
    "TRIP_DIST",
    "ATTITUDE_PITCH",
    "ATTITUDE_ROLL",
    "MAP_NORTH",
    "MAP_TAKEOFF",
    "RADAR",
    "WIND_SPEED_HORIZONTAL",
    "WIND_SPEED_VERTICAL",
    "REMAINING_FLIGHT_TIME_BEFORE_RTH",
    "REMAINING_DISTANCE_BEFORE_RTH",
    "HOME_HEADING_ERROR",
    "COURSE_HOLD_ERROR",
    "COURSE_HOLD_ADJUSTMENT",
    "SAG_COMPENSATED_MAIN_BATT_VOLTAGE",
    "MAIN_BATT_SAG_COMPENSATED_CELL_VOLTAGE",
    "POWER_SUPPLY_IMPEDANCE",
    "LEVEL_PIDS",
    "POS_XY_PIDS",
    "POS_Z_PIDS",
    "VEL_XY_PIDS",
    "VEL_Z_PIDS",
    "HEADING_P",
    "BOARD_ALIGN_ROLL",
    "BOARD_ALIGN_PITCH",
    "RC_EXPO",
    "RC_YAW_EXPO",
    "THROTTLE_EXPO",
    "PITCH_RATE",
    "ROLL_RATE",
    "YAW_RATE",
    "MANUAL_RC_EXPO",
    "MANUAL_RC_YAW_EXPO",
    "MANUAL_PITCH_RATE",
    "MANUAL_ROLL_RATE",
    "MANUAL_YAW_RATE",
    "NAV_FW_CRUISE_THR",
    "NAV_FW_PITCH2THR",
    "FW_MIN_THROTTLE_DOWN_PITCH_ANGLE",
    "DEBUG",
    "FW_ALT_PID_OUTPUTS",
    "FW_POS_PID_OUTPUTS",
    "MC_VEL_X_PID_OUTPUTS",
    "MC_VEL_Y_PID_OUTPUTS",
    "MC_VEL_Z_PID_OUTPUTS",
    "MC_POS_XYZ_P_OUTPUTS",
    "3D_SPEED",
    "IMU_TEMPERATURE",
    "BARO_TEMPERATURE",
    "TEMP_SENSOR_0_TEMPERATURE",
    "TEMP_SENSOR_1_TEMPERATURE",
    "TEMP_SENSOR_2_TEMPERATURE",
    "TEMP_SENSOR_3_TEMPERATURE",
    "TEMP_SENSOR_4_TEMPERATURE",
    "TEMP_SENSOR_5_TEMPERATURE",
    "TEMP_SENSOR_6_TEMPERATURE",
    "TEMP_SENSOR_7_TEMPERATURE",
    "ALTITUDE_MSL",
    "PLUS_CODE",
    "MAP_SCALE",
    "MAP_REFERENCE",
    "GFORCE",
    "GFORCE_X",
    "GFORCE_Y",
    "GFORCE_Z",
    "RC_SOURCE",
    "VTX_POWER",
    "ESC_RPM",
    "ESC_TEMPERATURE",
    "AZIMUTH",
    "RSSI_DBM",
    "LQ_UPLINK",
    "SNR_DB",
    "TX_POWER_UPLINK",
    "GVAR_0",
    "GVAR_1",
    "GVAR_2",
    "GVAR_3",
    "TPA",
    "NAV_FW_CONTROL_SMOOTHNESS",
    "VERSION",
    "RANGEFINDER",
    "PLIMIT_REMAINING_BURST_TIME",
    "PLIMIT_ACTIVE_CURRENT_LIMIT",
    "PLIMIT_ACTIVE_POWER_LIMIT",
    "GLIDESLOPE",
    "GPS_MAX_SPEED",
    "3D_MAX_SPEED",
    "AIR_MAX_SPEED",
    "ACTIVE_PROFILE",
    "MISSION",
    "SWITCH_INDICATOR_0",
    "SWITCH_INDICATOR_1",
    "SWITCH_INDICATOR_2",
    "SWITCH_INDICATOR_3",
    "TPA_TIME_CONSTANT",
    "FW_LEVEL_TRIM",
    "GLIDE_TIME_REMAINING",
    "GLIDE_RANGE",
    "CLIMB_EFFICIENCY",
    "NAV_WP_MULTI_MISSION_INDEX",
    "GROUND_COURSE",
    "CROSS_TRACK_ERROR",
    "PILOT_NAME",
    "PAN_SERVO_CENTRED",
    "MULTI_FUNCTION",
    "ODOMETER",
    "PILOT_LOGO",
    "CUSTOM_ELEMENT_1",
    "CUSTOM_ELEMENT_2",
    "CUSTOM_ELEMENT_3",
    "ADSB_WARNING",
    "ADSB_INFO",
    "BLACKBOX",
    "FORMATION_FLIGHT",
    "CUSTOM_ELEMENT_4",
    "CUSTOM_ELEMENT_5",
    "CUSTOM_ELEMENT_6",
    "CUSTOM_ELEMENT_7",
    "CUSTOM_ELEMENT_8",
    "LQ_DOWNLINK",
    "RX_POWER_DOWNLINK",
    "RX_BAND",
    "RX_MODE",
    "COURSE_TO_FENCE",
    "H_DIST_TO_FENCE",
    "V_DIST_TO_FENCE",
    "NAV_FW_ALT_CONTROL_RESPONSE",
    "NAV_MIN_GROUND_SPEED",
    "THROTTLE_GAUGE",
];

pub fn x(pos: u16) -> u16 {
    pos & XY_MAX
}

pub fn y(pos: u16) -> u16 {
    (pos >> 6) & XY_MAX
}

/// A position with `x`, `y` and visibility set, other bits (blink) kept.
pub fn place(old: u16, x: u16, y: u16, visible: bool) -> Option<u16> {
    if x > XY_MAX || y > XY_MAX {
        return None;
    }
    let keep = old & BLINK;
    Some(keep | x | (y << 6) | if visible { VISIBLE } else { 0 })
}

/// A position the board can hold: only the x, y, blink and visible bits.
pub fn pos_ok(pos: u16) -> bool {
    pos & !(VISIBLE | BLINK | 0x0fff) == 0
}

/// MSP2_INAV_OSD_LAYOUTS without a payload: (layouts, items).
pub fn parse_counts(p: &[u8]) -> Option<(u8, u8)> {
    Some((*p.first()?, *p.get(1)?))
}

/// MSP2_INAV_OSD_LAYOUTS for one layout: every item's position.
pub fn parse_positions(p: &[u8]) -> Vec<u16> {
    p.chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect()
}

/// MSP2_INAV_OSD_SET_LAYOUT_ITEM.
pub fn set_item(layout: u8, item: u8, pos: u16) -> Vec<u8> {
    let mut p = vec![layout, item];
    p.extend_from_slice(&pos.to_le_bytes());
    p
}

/// The OSD page: one layout's positions and the settings asked for.
#[derive(Debug, Clone, Serialize)]
pub struct OsdSetup {
    pub layouts: u8,
    pub layout: u8,
    /// Item names by index: iNav 9.1's list, `ITEM_<n>` past its end (a
    /// newer firmware with more items).
    pub names: Vec<String>,
    pub positions: Vec<u16>,
    pub settings: Vec<MspSetting>,
}

/// Changes from the OSD page.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct OsdChange {
    pub layout: u8,
    /// Item index and its new position.
    pub items: Vec<(u8, u16)>,
    pub settings: Vec<(String, String)>,
}

/// Names for `count` items.
pub fn names(count: u8) -> Vec<String> {
    (0..count as usize)
        .map(|i| {
            INAV_ITEMS
                .get(i)
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("ITEM_{i}"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions() {
        // OSD_POS(3, 5) | visible | blink
        let p = 3 | (5 << 6) | VISIBLE | BLINK;
        assert_eq!((x(p), y(p)), (3, 5));
        let q = place(p, 10, 2, false).unwrap();
        assert_eq!((x(q), y(q), q & VISIBLE, q & BLINK), (10, 2, 0, BLINK));
        assert!(place(p, 64, 0, true).is_none());
        assert!(pos_ok(p) && pos_ok(0x2fff) && !pos_ok(0x4000));
        assert_eq!(
            set_item(1, 15, p),
            [1, 15, (p & 0xff) as u8, (p >> 8) as u8]
        );
        assert_eq!(parse_positions(&[0x45, 0x21, 1, 0]), [0x2145, 1]);
        assert_eq!(parse_counts(&[4, 169]), Some((4, 169)));
    }

    #[test]
    fn item_names() {
        assert_eq!(INAV_ITEMS.len(), 169);
        assert_eq!(INAV_ITEMS[0], "RSSI_VALUE");
        assert_eq!(INAV_ITEMS[15], "ALTITUDE");
        assert_eq!(INAV_ITEMS[168], "THROTTLE_GAUGE");
        let n = names(171);
        assert_eq!(
            (n[1].as_str(), n[170].as_str()),
            ("MAIN_BATT_VOLTAGE", "ITEM_170")
        );
    }
}
