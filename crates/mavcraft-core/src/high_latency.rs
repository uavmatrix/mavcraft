//! High latency links (satellite modems such as Iridium SBD, or a slow LTE
//! fallback). Over such a link the vehicle sends one compact HIGH_LATENCY2
//! message every few seconds instead of its normal telemetry, and only while
//! high latency mode is on (MAV_CMD_CONTROL_HIGH_LATENCY). ArduPilot marks a
//! serial port for it with protocol 43; PX4 runs a MAVLink instance in
//! iridium mode.
//!
//! This module holds the pure parts: decoding HIGH_LATENCY2 into the vehicle
//! state, and which messages may go out over such a link (it may be paid by
//! the byte). The link handling is in `gcs/high_latency.rs`.

use std::time::Duration;

use mavlink::dialects::ardupilotmega::{
    HlFailureFlag, MavAutopilot, MavCmd, MavMessage, MavModeFlag, MavState, MavSysStatusSensor,
    HEARTBEAT_DATA, HIGH_LATENCY2_DATA, WIND_DATA,
};

use crate::state::{haversine_m, Telemetry};

/// Data over a high latency link counts as current up to this age (the
/// vehicle sends every 5 s by default) ...
pub const STALE_AFTER: Duration = Duration::from_secs(15);
/// ... and the link as lost after this long without a message.
pub const LOST_AFTER: Duration = Duration::from_secs(60);
/// Waiting for a command's answer over a high latency link.
pub const ACK_TIMEOUT: Duration = Duration::from_secs(20);
/// Waiting for a mode change to show in the next HIGH_LATENCY2.
pub const CONFIRM_TIMEOUT: Duration = Duration::from_secs(15);

/// A HEARTBEAT built from a HIGH_LATENCY2, so a vehicle heard only over a
/// high latency link joins the fleet and shows its mode like any other.
/// `armed` is the last known arming state: PX4 does not send it in
/// HIGH_LATENCY2 (ArduPilot puts its base mode in `custom0`).
pub fn heartbeat_from(h: &HIGH_LATENCY2_DATA, armed: bool) -> HEARTBEAT_DATA {
    let (custom_mode, base_mode) = match h.autopilot {
        MavAutopilot::MAV_AUTOPILOT_PX4 => {
            // PX4 sends the upper half of its custom mode (main and sub mode).
            let mut base = MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED;
            if armed {
                base |= MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED;
            }
            (u32::from(h.custom_mode) << 16, base)
        }
        _ => (
            u32::from(h.custom_mode),
            MavModeFlag::from_bits_truncate(h.custom0 as u8),
        ),
    };
    HEARTBEAT_DATA {
        custom_mode,
        mavtype: h.mavtype,
        autopilot: h.autopilot,
        base_mode,
        system_status: if base_mode.contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED) {
            MavState::MAV_STATE_ACTIVE
        } else {
            MavState::MAV_STATE_STANDBY
        },
        mavlink_version: 3,
    }
}

/// Failure flags and the SYS_STATUS sensor bits they stand for.
const SENSORS: [(HlFailureFlag, MavSysStatusSensor); 11] = [
    (
        HlFailureFlag::HL_FAILURE_FLAG_GPS,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_GPS,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_DIFFERENTIAL_PRESSURE,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_DIFFERENTIAL_PRESSURE,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_ABSOLUTE_PRESSURE,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_ABSOLUTE_PRESSURE,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_3D_ACCEL,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_3D_ACCEL,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_3D_GYRO,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_3D_GYRO,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_3D_MAG,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_3D_MAG,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_TERRAIN,
        MavSysStatusSensor::MAV_SYS_STATUS_TERRAIN,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_BATTERY,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_BATTERY,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_RC_RECEIVER,
        MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_RC_RECEIVER,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_GEOFENCE,
        MavSysStatusSensor::MAV_SYS_STATUS_GEOFENCE,
    ),
    (
        HlFailureFlag::HL_FAILURE_FLAG_ESTIMATOR,
        MavSysStatusSensor::MAV_SYS_STATUS_AHRS,
    ),
];

/// Apply a HIGH_LATENCY2 to the telemetry. Fields it doesn't carry (attitude,
/// GPS details, voltage) keep their last value; the UI shows them as old
/// while the vehicle is on the high latency link.
pub fn apply(t: &mut Telemetry, h: &HIGH_LATENCY2_DATA) {
    t.has_position = h.latitude != 0 || h.longitude != 0;
    if t.has_position {
        t.lat = f64::from(h.latitude) / 1e7;
        t.lon = f64::from(h.longitude) / 1e7;
        // A new position sample. HIGH_LATENCY2 has no velocity vector, and
        // samples are seconds apart: views that run the position on between
        // samples must not use the last GLOBAL_POSITION_INT's velocity.
        t.pos_seq = t.pos_seq.wrapping_add(1);
        t.vel_n = 0.0;
        t.vel_e = 0.0;
        t.vel_d = 0.0;
    }
    t.alt_msl = f32::from(h.altitude);
    if t.has_home {
        t.alt_rel = t.alt_msl - t.home_alt;
        if t.has_position {
            t.dist_to_home = haversine_m(t.lat, t.lon, t.home_lat, t.home_lon) as f32;
        }
    }
    t.heading = f32::from(h.heading) * 2.0;
    t.yaw = (if t.heading > 180.0 {
        t.heading - 360.0
    } else {
        t.heading
    })
    .to_radians();
    t.groundspeed = f32::from(h.groundspeed) / 5.0;
    t.airspeed = f32::from(h.airspeed) / 5.0;
    t.throttle = u16::from(h.throttle);
    // The largest climb rate since the last message, when sent (dm/s).
    t.climb = f32::from(h.climb_rate) / 10.0;
    t.battery_remaining = h.battery;
    // No MISSION_ITEM_REACHED on this link: the next item says so.
    if t.wp_current > 0 && h.wp_num > t.wp_current {
        t.reached(t.wp_current);
    }
    t.wp_current = h.wp_num;
    t.wp_dist = f32::from(h.target_distance) * 10.0;
    t.nav_bearing = f32::from(h.target_heading) * 2.0;
    t.target_bearing = t.nav_bearing;
    t.alt_error = f32::from(h.target_altitude) - t.alt_msl;
    // Failures turn the matching sensor unhealthy; the other bits stay.
    let mut mask = 0u32;
    let mut failed = 0u32;
    for (flag, sensor) in SENSORS {
        mask |= sensor.bits();
        if h.failure_flags.contains(flag) {
            failed |= sensor.bits();
        }
    }
    t.sensors_present |= mask;
    t.sensors_enabled |= mask;
    t.sensors_health = (t.sensors_health & !mask) | (mask & !failed);
    t.hl_failures = h.failure_flags.bits();
    let w = wind_from(h);
    t.has_wind = true;
    t.wind_dir = w.direction;
    t.wind_speed = w.speed;
}

/// The wind in a HIGH_LATENCY2 as a WIND message, for whatever reads wind
/// from the latest WIND.
pub fn wind_from(h: &HIGH_LATENCY2_DATA) -> WIND_DATA {
    WIND_DATA {
        direction: f32::from(h.wind_heading) * 2.0,
        speed: f32::from(h.windspeed) / 5.0,
        speed_z: 0.0,
    }
}

/// Whether a message may go out over a high latency link. Commands, mode
/// changes and guided targets go; everything that streams or downloads
/// (heartbeats, stream rates, parameters, missions, logs, files) stays off
/// it: it would be slow, and satellite time is paid by the byte.
pub fn may_send(msg: &MavMessage) -> bool {
    match msg {
        MavMessage::COMMAND_LONG(c) => command_allowed(c.command),
        MavMessage::COMMAND_INT(c) => command_allowed(c.command),
        MavMessage::SET_MODE(_)
        | MavMessage::MISSION_SET_CURRENT(_)
        | MavMessage::SET_POSITION_TARGET_GLOBAL_INT(_) => true,
        _ => false,
    }
}

fn command_allowed(cmd: MavCmd) -> bool {
    !matches!(
        cmd,
        MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL
            | MavCmd::MAV_CMD_REQUEST_MESSAGE
            | MavCmd::MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES
            | MavCmd::MAV_CMD_REQUEST_CAMERA_INFORMATION
            | MavCmd::MAV_CMD_REQUEST_CAMERA_SETTINGS
            | MavCmd::MAV_CMD_REQUEST_STORAGE_INFORMATION
            | MavCmd::MAV_CMD_REQUEST_CAMERA_CAPTURE_STATUS
            | MavCmd::MAV_CMD_REQUEST_FLIGHT_INFORMATION
            | MavCmd::MAV_CMD_REQUEST_VIDEO_STREAM_INFORMATION
            | MavCmd::MAV_CMD_REQUEST_VIDEO_STREAM_STATUS
            | MavCmd::MAV_CMD_REQUEST_PROTOCOL_VERSION
    )
}

/// The command that turns high latency mode on or off on a vehicle (system
/// 0 reaches whatever vehicle is on the link).
pub fn control_command(sysid: u8, on: bool) -> MavMessage {
    MavMessage::COMMAND_LONG(mavlink::dialects::ardupilotmega::COMMAND_LONG_DATA {
        param1: if on { 1.0 } else { 0.0 },
        param2: 0.0,
        param3: 0.0,
        param4: 0.0,
        param5: 0.0,
        param6: 0.0,
        param7: 0.0,
        command: MavCmd::MAV_CMD_CONTROL_HIGH_LATENCY,
        target_system: sysid,
        target_component: 1,
        confirmation: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::MavType;

    fn sample() -> HIGH_LATENCY2_DATA {
        HIGH_LATENCY2_DATA {
            timestamp: 1000,
            latitude: 599_118_000,
            longitude: 107_509_000,
            custom_mode: 6, // RTL on a copter
            altitude: 150,
            target_altitude: 160,
            target_distance: 12,
            wp_num: 3,
            failure_flags: HlFailureFlag::HL_FAILURE_FLAG_GPS,
            mavtype: MavType::MAV_TYPE_QUADROTOR,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            heading: 45,
            target_heading: 100,
            throttle: 40,
            airspeed: 0,
            airspeed_sp: 0,
            groundspeed: 25,
            windspeed: 20,
            wind_heading: 135,
            eph: 0,
            epv: 0,
            temperature_air: i8::MIN,
            climb_rate: 0,
            battery: 76,
            custom0: (MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED
                | MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED)
                .bits() as i8,
            custom1: 0,
            custom2: 0,
        }
    }

    #[test]
    fn ardupilot_heartbeat_takes_base_mode_from_custom0() {
        let hb = heartbeat_from(&sample(), false);
        assert_eq!(hb.custom_mode, 6);
        assert!(hb
            .base_mode
            .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED));
        assert_eq!(hb.mavtype, MavType::MAV_TYPE_QUADROTOR);
        assert_eq!(hb.system_status, MavState::MAV_STATE_ACTIVE);
    }

    #[test]
    fn px4_heartbeat_shifts_the_mode_and_keeps_arming() {
        let mut h = sample();
        h.autopilot = MavAutopilot::MAV_AUTOPILOT_PX4;
        // Main mode AUTO (4), sub mode RTL (5).
        h.custom_mode = 4 | (5 << 8);
        let hb = heartbeat_from(&h, true);
        assert_eq!(hb.custom_mode, (4 << 16) | (5 << 24));
        assert!(hb
            .base_mode
            .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED));
        assert!(!heartbeat_from(&h, false)
            .base_mode
            .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED));
    }

    #[test]
    fn applies_position_speeds_and_failures() {
        let mut t = Telemetry {
            has_home: true,
            home_lat: 59.9118,
            home_lon: 10.7509,
            home_alt: 100.0,
            sensors_health: u32::MAX,
            vel_n: 12.0,
            ..Default::default()
        };
        apply(&mut t, &sample());
        assert!(t.has_position);
        assert_eq!(t.pos_seq, 1, "a new position sample");
        assert_eq!(t.vel_n, 0.0, "no stale velocity from the main link");
        assert!((t.lat - 59.9118).abs() < 1e-7 && (t.lon - 10.7509).abs() < 1e-7);
        assert_eq!(t.alt_msl, 150.0);
        assert_eq!(t.alt_rel, 50.0);
        assert_eq!(t.heading, 90.0);
        assert_eq!(t.groundspeed, 5.0);
        assert_eq!(t.battery_remaining, 76);
        assert_eq!(t.wp_current, 3);
        assert_eq!(t.wp_dist, 120.0);
        assert_eq!(t.nav_bearing, 200.0);
        assert_eq!(t.alt_error, 10.0);
        let gps = MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_GPS.bits();
        let gyro = MavSysStatusSensor::MAV_SYS_STATUS_SENSOR_3D_GYRO.bits();
        assert_eq!(t.sensors_health & gps, 0, "GPS failed");
        assert_eq!(t.sensors_health & gyro, gyro, "gyro fine");
        assert_eq!(t.hl_failures, HlFailureFlag::HL_FAILURE_FLAG_GPS.bits());
        assert!(t.has_wind);
        assert_eq!((t.wind_dir, t.wind_speed), (270.0, 4.0));
        let w = wind_from(&sample());
        assert_eq!((w.direction, w.speed), (270.0, 4.0));
    }

    #[test]
    fn only_commands_go_over_the_link() {
        assert!(may_send(&control_command(1, true)));
        let interval =
            MavMessage::COMMAND_LONG(mavlink::dialects::ardupilotmega::COMMAND_LONG_DATA {
                command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                ..Default::default()
            });
        assert!(!may_send(&interval));
        assert!(!may_send(&MavMessage::HEARTBEAT(Default::default())));
        assert!(!may_send(&MavMessage::PARAM_REQUEST_LIST(
            Default::default()
        )));
        assert!(!may_send(&MavMessage::REQUEST_DATA_STREAM(
            Default::default()
        )));
    }
}
