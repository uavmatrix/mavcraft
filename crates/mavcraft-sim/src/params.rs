//! A realistic-looking ArduCopter parameter set for the simulator.

use mavlink::dialects::ardupilotmega::MavParamType;

pub fn defaults() -> Vec<(String, f32, MavParamType)> {
    use MavParamType::*;
    let i8t = MAV_PARAM_TYPE_INT8;
    let i16t = MAV_PARAM_TYPE_INT16;
    let i32t = MAV_PARAM_TYPE_INT32;
    let f = MAV_PARAM_TYPE_REAL32;
    let fixed: &[(&str, f32, MavParamType)] = &[
        ("FORMAT_VERSION", 120.0, i16t),
        ("SYSID_THISMAV", 1.0, i16t),
        ("BARO1_DEVID", 65540.0, i32t),
        ("SYSID_MYGCS", 255.0, i16t),
        ("FRAME_CLASS", 1.0, i8t),
        ("FRAME_TYPE", 1.0, i8t),
        // Set up like a vehicle that has flown: frame, accel, compass and
        // radio calibrated, so Setup shows every step done.
        ("ARMING_CHECK", 1.0, i32t),
        ("ARMING_RUDDER", 2.0, i8t),
        ("ARMING_ACCTHRESH", 0.75, f),
        ("FLTMODE_CH", 5.0, i8t),
        ("FLTMODE1", 0.0, i8t),
        ("FLTMODE2", 2.0, i8t),
        ("FLTMODE3", 5.0, i8t),
        ("FLTMODE4", 16.0, i8t),
        ("FLTMODE5", 6.0, i8t),
        ("FLTMODE6", 9.0, i8t),
        ("FS_THR_ENABLE", 1.0, i8t),
        ("FS_THR_VALUE", 975.0, i16t),
        ("FS_GCS_ENABLE", 0.0, i8t),
        ("FS_GCS_TIMEOUT", 5.0, f),
        ("FS_EKF_ACTION", 1.0, i8t),
        ("FS_EKF_THRESH", 0.8, f),
        ("FS_CRASH_CHECK", 1.0, i8t),
        ("FS_OPTIONS", 16.0, i32t),
        ("FS_VIBE_ENABLE", 1.0, i8t),
        ("FS_DR_ENABLE", 2.0, i8t),
        ("BATT_MONITOR", 4.0, i8t),
        ("BATT_CAPACITY", 5200.0, i32t),
        ("BATT_LOW_VOLT", 14.0, f),
        ("BATT_CRT_VOLT", 13.5, f),
        ("BATT_LOW_MAH", 0.0, f),
        ("BATT_CRT_MAH", 0.0, f),
        ("BATT_FS_LOW_ACT", 2.0, i8t),
        ("BATT_FS_CRT_ACT", 1.0, i8t),
        ("BATT_FS_VOLTSRC", 0.0, i8t),
        ("BATT_LOW_TIMER", 10.0, i8t),
        ("BATT_ARM_VOLT", 0.0, f),
        ("RTL_ALT", 1500.0, i16t),
        ("RTL_ALT_FINAL", 0.0, i16t),
        ("RTL_SPEED", 0.0, i16t),
        ("RTL_LOIT_TIME", 5000.0, i32t),
        ("RTL_CLIMB_MIN", 0.0, i16t),
        ("RTL_CONE_SLOPE", 3.0, f),
        ("LAND_SPEED", 50.0, i16t),
        ("LAND_SPEED_HIGH", 0.0, i16t),
        ("LAND_ALT_LOW", 1000.0, i16t),
        ("PILOT_SPEED_UP", 250.0, i16t),
        ("PILOT_SPEED_DN", 0.0, i16t),
        ("PILOT_ACCEL_Z", 250.0, i16t),
        ("PILOT_TKOFF_ALT", 0.0, f),
        ("CIRCLE_RADIUS", 1000.0, f),
        ("CIRCLE_RATE", 20.0, f),
        ("CIRCLE_OPTIONS", 1.0, i16t),
        ("WPNAV_SPEED", 1000.0, f),
        ("WPNAV_SPEED_UP", 250.0, f),
        ("WPNAV_SPEED_DN", 150.0, f),
        ("WPNAV_RADIUS", 200.0, f),
        ("WPNAV_ACCEL", 250.0, f),
        ("WPNAV_ACCEL_Z", 100.0, f),
        ("LOIT_SPEED", 1250.0, f),
        ("LOIT_ACC_MAX", 500.0, f),
        ("LOIT_BRK_DELAY", 1.0, f),
        // Lua scripting on, as on most H7 boards that run applets.
        ("SCR_ENABLE", 1.0, i8t),
        ("SCR_VM_I_COUNT", 10000.0, i32t),
        ("SCR_HEAP_SIZE", 204800.0, i32t),
        ("SCR_DEBUG_OPTS", 0.0, i8t),
        ("SCR_DIR_DISABLE", 0.0, i16t),
        ("SCR_USER1", 0.0, f),
        ("SCR_USER2", 0.0, f),
        ("SCR_USER3", 0.0, f),
        ("SCR_USER4", 0.0, f),
        ("SCR_USER5", 0.0, f),
        ("SCR_USER6", 0.0, f),
        ("FENCE_ENABLE", 0.0, i8t),
        ("FENCE_TYPE", 7.0, i8t),
        ("FENCE_ACTION", 1.0, i8t),
        ("FENCE_ALT_MAX", 100.0, f),
        ("FENCE_ALT_MIN", -10.0, f),
        ("FENCE_RADIUS", 300.0, f),
        ("FENCE_MARGIN", 2.0, f),
        ("GPS_TYPE", 1.0, i8t),
        ("GPS_TYPE2", 0.0, i8t),
        ("GPS_AUTO_SWITCH", 1.0, i8t),
        ("GPS_GNSS_MODE", 0.0, i8t),
        ("GPS_RATE_MS", 200.0, i16t),
        ("AHRS_EKF_TYPE", 3.0, i8t),
        ("AHRS_ORIENTATION", 0.0, i8t),
        ("AHRS_GPS_USE", 1.0, i8t),
        ("EK3_ENABLE", 1.0, i8t),
        ("EK3_IMU_MASK", 3.0, i8t),
        ("EK3_GPS_CHECK", 31.0, i8t),
        ("EK3_SRC1_POSXY", 3.0, i8t),
        ("EK3_SRC1_VELXY", 3.0, i8t),
        ("EK3_SRC1_POSZ", 1.0, i8t),
        ("EK3_SRC1_YAW", 1.0, i8t),
        ("ATC_RAT_RLL_P", 0.135, f),
        ("ATC_RAT_RLL_I", 0.135, f),
        ("ATC_RAT_RLL_D", 0.0036, f),
        ("ATC_RAT_PIT_P", 0.135, f),
        ("ATC_RAT_PIT_I", 0.135, f),
        ("ATC_RAT_PIT_D", 0.0036, f),
        ("ATC_RAT_YAW_P", 0.18, f),
        ("ATC_RAT_YAW_I", 0.018, f),
        ("ATC_ANG_RLL_P", 4.5, f),
        ("ATC_ANG_PIT_P", 4.5, f),
        ("ATC_ANG_YAW_P", 4.5, f),
        ("ATC_ACCEL_R_MAX", 110000.0, f),
        ("ATC_ACCEL_P_MAX", 110000.0, f),
        ("ATC_ACCEL_Y_MAX", 27000.0, f),
        ("ATC_RAT_RLL_FF", 0.0, f),
        ("ATC_RAT_RLL_IMAX", 0.5, f),
        ("ATC_RAT_RLL_FLTT", 20.0, f),
        ("ATC_RAT_RLL_FLTE", 0.0, f),
        ("ATC_RAT_RLL_FLTD", 20.0, f),
        ("ATC_RAT_RLL_SMAX", 0.0, f),
        ("ATC_RAT_PIT_FF", 0.0, f),
        ("ATC_RAT_PIT_IMAX", 0.5, f),
        ("ATC_RAT_PIT_FLTT", 20.0, f),
        ("ATC_RAT_PIT_FLTE", 0.0, f),
        ("ATC_RAT_PIT_FLTD", 20.0, f),
        ("ATC_RAT_PIT_SMAX", 0.0, f),
        ("ATC_RAT_YAW_D", 0.0, f),
        ("ATC_RAT_YAW_FF", 0.0, f),
        ("ATC_RAT_YAW_IMAX", 0.5, f),
        ("ATC_RAT_YAW_FLTT", 20.0, f),
        ("ATC_RAT_YAW_FLTE", 2.5, f),
        ("ATC_RAT_YAW_FLTD", 0.0, f),
        ("ATC_RAT_YAW_SMAX", 0.0, f),
        ("ATC_INPUT_TC", 0.15, f),
        ("ATC_RATE_FF_ENAB", 1.0, i8t),
        ("ATC_THR_MIX_MAN", 0.1, f),
        ("PSC_VELXY_I", 1.0, f),
        ("PSC_VELXY_D", 0.5, f),
        ("PSC_ACCZ_D", 0.0, f),
        ("PSC_ACCZ_IMAX", 800.0, f),
        ("PSC_ACCZ_FLTE", 20.0, f),
        ("MOT_HOVER_LEARN", 2.0, i8t),
        ("AUTOTUNE_AXES", 7.0, i8t),
        ("AUTOTUNE_AGGR", 0.1, f),
        ("GCS_PID_MASK", 0.0, i16t),
        ("INS_HNTCH_MODE", 1.0, i8t),
        ("INS_HNTCH_FREQ", 80.0, f),
        ("INS_HNTCH_BW", 40.0, f),
        ("INS_HNTCH_ATT", 40.0, f),
        ("INS_HNTCH_REF", 0.0, f),
        ("INS_HNTCH_HMNCS", 3.0, i8t),
        ("PSC_POSXY_P", 1.0, f),
        ("PSC_VELXY_P", 2.0, f),
        ("PSC_POSZ_P", 1.0, f),
        ("PSC_VELZ_P", 5.0, f),
        ("PSC_ACCZ_P", 0.5, f),
        ("PSC_ACCZ_I", 1.0, f),
        ("MOT_PWM_TYPE", 0.0, i8t),
        ("MOT_PWM_MIN", 1000.0, i16t),
        ("MOT_PWM_MAX", 2000.0, i16t),
        ("MOT_SPIN_ARM", 0.1, f),
        ("MOT_SPIN_MIN", 0.15, f),
        ("MOT_SPIN_MAX", 0.95, f),
        ("MOT_THST_EXPO", 0.65, f),
        ("MOT_THST_HOVER", 0.35, f),
        ("MOT_BAT_VOLT_MAX", 0.0, f),
        ("MOT_BAT_VOLT_MIN", 0.0, f),
        ("COMPASS_ENABLE", 1.0, i8t),
        ("COMPASS_USE", 1.0, i8t),
        ("COMPASS_AUTODEC", 1.0, i8t),
        ("COMPASS_OFS_X", 5.0, f),
        ("COMPASS_OFS_Y", 13.0, f),
        ("COMPASS_OFS_Z", -18.0, f),
        ("COMPASS_ORIENT", 0.0, i8t),
        ("COMPASS_USE2", 1.0, i8t),
        ("COMPASS_OFS2_X", -12.0, f),
        ("COMPASS_OFS2_Y", 4.0, f),
        ("COMPASS_OFS2_Z", 30.0, f),
        ("COMPASS_EXTERN2", 1.0, i8t),
        ("ESC_CALIBRATION", 0.0, i8t),
        ("INS_GYRO_FILTER", 20.0, i16t),
        ("INS_ACCEL_FILTER", 20.0, i16t),
        ("INS_FAST_SAMPLE", 1.0, i8t),
        ("INS_HNTCH_ENABLE", 0.0, i8t),
        ("INS_ACCOFFS_X", 0.001, f),
        ("INS_ACCOFFS_Y", 0.001, f),
        ("INS_ACCOFFS_Z", 0.001, f),
        ("LOG_BITMASK", 176126.0, i32t),
        ("LOG_BACKEND_TYPE", 1.0, i8t),
        ("LOG_DISARMED", 0.0, i8t),
        ("SERIAL0_BAUD", 115.0, i32t),
        ("SERIAL0_PROTOCOL", 2.0, i8t),
        ("SERIAL1_BAUD", 57.0, i32t),
        ("SERIAL1_PROTOCOL", 2.0, i8t),
        ("SERIAL2_BAUD", 57.0, i32t),
        ("SERIAL2_PROTOCOL", 2.0, i8t),
        ("SERIAL3_BAUD", 38.0, i32t),
        ("SERIAL3_PROTOCOL", 5.0, i8t),
        ("SR0_RAW_SENS", 2.0, i16t),
        ("SR0_EXT_STAT", 2.0, i16t),
        ("SR0_POSITION", 3.0, i16t),
        ("SR0_EXTRA1", 10.0, i16t),
        ("SR0_EXTRA2", 10.0, i16t),
        ("SR0_EXTRA3", 3.0, i16t),
        ("SCHED_LOOP_RATE", 400.0, i16t),
        ("BRD_SAFETYENABLE", 0.0, i8t),
        ("BRD_SAFETY_MASK", 0.0, i32t),
        ("TERRAIN_ENABLE", 1.0, i8t),
        ("TERRAIN_SPACING", 100.0, i16t),
        ("RNGFND1_TYPE", 0.0, i8t),
        // A MAVLink proximity sensor: the demo's simulated lidar (proximity.rs).
        ("PRX1_TYPE", 2.0, i8t),
        ("AVOID_ENABLE", 7.0, i8t),
        ("AVOID_MARGIN", 2.0, f),
        ("AVOID_BEHAVE", 0.0, i8t),
        ("CAM1_TYPE", 0.0, i8t),
        ("MNT1_TYPE", 0.0, i8t),
        ("RELAY1_FUNCTION", 1.0, i8t),
        ("RELAY2_FUNCTION", 1.0, i8t),
        ("RELAY3_FUNCTION", 0.0, i8t),
        ("RELAY4_FUNCTION", 0.0, i8t),
        ("RELAY5_FUNCTION", 0.0, i8t),
        ("RELAY6_FUNCTION", 0.0, i8t),
        ("RCMAP_ROLL", 1.0, i8t),
        ("RCMAP_PITCH", 2.0, i8t),
        ("RCMAP_THROTTLE", 3.0, i8t),
        ("RCMAP_YAW", 4.0, i8t),
        ("RC_OPTIONS", 32.0, i32t),
        ("RC_PROTOCOLS", 1.0, i32t),
        ("THR_DZ", 100.0, i16t),
        ("DISARM_DELAY", 10.0, i8t),
        ("ANGLE_MAX", 3000.0, i16t),
        ("ACRO_RP_RATE", 360.0, f),
        ("ACRO_Y_RATE", 202.5, f),
        ("SIM_SPEEDUP", 1.0, f),
        // A uAvionix UCP transponder (ADS-B out), set up the way ArduPilot
        // defaults it apart from the type.
        ("ADSB_TYPE", 3.0, i8t),
        ("ADSB_LIST_MAX", 25.0, i16t),
        ("ADSB_LIST_RADIUS", 10000.0, i32t),
        ("ADSB_ICAO_ID", 0.0, i32t),
        ("ADSB_EMIT_TYPE", 14.0, i8t),
        ("ADSB_LEN_WIDTH", 1.0, i8t),
        ("ADSB_OFFSET_LAT", 4.0, i8t),
        ("ADSB_OFFSET_LON", 1.0, i8t),
        ("ADSB_RF_SELECT", 1.0, i8t),
        ("ADSB_SQUAWK", 1200.0, i16t),
        ("ADSB_RF_CAPABLE", 0.0, i8t),
        ("ADSB_LIST_ALT", 0.0, i16t),
        ("ADSB_ICAO_SPECL", 0.0, i32t),
        ("ADSB_LOG", 1.0, i8t),
        ("ADSB_OPTIONS", 0.0, i32t),
    ];
    let mut out: Vec<(String, f32, MavParamType)> = fixed
        .iter()
        .map(|(n, v, t)| (n.to_string(), *v, *t))
        .collect();
    // A calibrated radio: each channel's own end points, as a transmitter
    // reports them (1100-1900 is what an uncalibrated board has).
    for ch in 1..=16 {
        let (min, max) = if ch <= 8 {
            (982.0 + (ch * 3 % 7) as f32, 2006.0 - (ch * 5 % 9) as f32)
        } else {
            (1100.0, 1900.0)
        };
        out.push((format!("RC{ch}_MIN"), min, i16t));
        out.push((
            format!("RC{ch}_TRIM"),
            if ch == 3 { min } else { 1500.0 },
            i16t,
        ));
        out.push((format!("RC{ch}_MAX"), max, i16t));
        out.push((format!("RC{ch}_REVERSED"), 0.0, i8t));
        out.push((format!("RC{ch}_DZ"), if ch <= 4 { 20.0 } else { 0.0 }, i16t));
        out.push((format!("RC{ch}_OPTION"), 0.0, i16t));
    }
    for ch in 1..=16 {
        out.push((format!("SERVO{ch}_MIN"), 1100.0, i16t));
        out.push((format!("SERVO{ch}_TRIM"), 1500.0, i16t));
        out.push((format!("SERVO{ch}_MAX"), 1900.0, i16t));
        out.push((format!("SERVO{ch}_REVERSED"), 0.0, i8t));
        out.push((
            format!("SERVO{ch}_FUNCTION"),
            match ch {
                1..=4 => 32.0 + ch as f32,
                6 => 7.0,  // gimbal pitch: in use, ArduPilot refuses DO_SET_SERVO
                9 => 28.0, // gripper
                _ => 0.0,
            },
            i16t,
        ));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(name: &str) -> f32 {
        defaults().into_iter().find(|p| p.0 == name).unwrap().1
    }

    /// The demo copters must not show Setup warnings: a quad X with its
    /// accelerometer, compass and radio calibrated and arming checks on.
    #[test]
    fn looks_set_up() {
        assert_eq!(get("FRAME_CLASS"), 1.0);
        assert_eq!(get("FRAME_TYPE"), 1.0);
        assert!(["INS_ACCOFFS_X", "INS_ACCOFFS_Y", "INS_ACCOFFS_Z"]
            .iter()
            .any(|n| get(n) != 0.0));
        assert!(["COMPASS_OFS_X", "COMPASS_OFS_Y", "COMPASS_OFS_Z"]
            .iter()
            .any(|n| get(n) != 0.0));
        assert!(!(get("RC1_MIN") == 1100.0 && get("RC1_MAX") == 1900.0));
        assert_ne!(get("ARMING_CHECK"), 0.0);
        for ch in 1..=8 {
            let (min, max) = (get(&format!("RC{ch}_MIN")), get(&format!("RC{ch}_MAX")));
            assert!(min < 1000.0 && max > 1990.0, "RC{ch}: {min}-{max}");
        }
    }
}
