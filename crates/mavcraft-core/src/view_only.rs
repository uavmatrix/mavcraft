//! View only: this ground station watches and never changes the vehicle.
//!
//! When on, every message the GCS would send is checked against a short
//! allow list (default deny): only what it takes to receive telemetry,
//! parameters, the mission and status. Commands, mode changes, arming,
//! parameter writes, mission uploads, sticks, RC override, gimbal and camera
//! control, file writes and everything else are dropped before they reach
//! the link, so no button, script or shortcut in the app can change anything.
//!
//! This is the app's own guard. Over the UAVcast direct link the drone
//! enforces view-only access too, which also holds against a modified app.

use mavlink::dialects::ardupilotmega::{MavCmd, MavMessage};

/// System id a view-only GCS puts on its HEARTBEAT. The vehicle's GCS
/// failsafe follows heartbeats from SYSID_MYGCS (255 by default), so a
/// watching phone must not keep that failsafe from firing when the pilot's
/// own link goes quiet.
pub const VIEW_ONLY_SYSID: u8 = 253;

/// Marker in the write error a refused message returns from `Gcs::tx`, so
/// callers that turn write errors into [`crate::Error`] report view only, not
/// a link fault (see [`io_err`]).
pub(crate) const REFUSED: &str = "view only: refused to send";

/// The write error `Gcs::tx` returns for a message view only refuses.
pub(crate) fn refused() -> mavlink::error::MessageWriteError {
    mavlink::error::MessageWriteError::Io(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        REFUSED,
    ))
}

/// Marker for a message not sent because the drone's owner gave this computer
/// view-only access over the UAVcast direct link: the drone would drop it, so
/// the caller hears why at once instead of waiting for an answer that never
/// comes.
pub(crate) const REFUSED_BY_DRONE: &str = "view only on the drone: refused to send";

/// The write error `Gcs::tx` returns for a message to a view-only drone.
pub(crate) fn refused_by_drone() -> mavlink::error::MessageWriteError {
    mavlink::error::MessageWriteError::Io(std::io::Error::new(
        std::io::ErrorKind::PermissionDenied,
        REFUSED_BY_DRONE,
    ))
}

/// A write error as a core error: [`crate::Error::ViewOnly`] when view only
/// refused it, [`crate::Error::DroneViewOnly`] when the drone's owner did,
/// otherwise an I/O error. Callers that retry (fleet commands, parameter
/// writes) stop on it instead of sending once view only is off.
pub(crate) fn io_err(e: impl std::fmt::Display) -> crate::Error {
    let s = e.to_string();
    if s.contains(REFUSED_BY_DRONE) {
        crate::Error::DroneViewOnly
    } else if s.contains(REFUSED) {
        crate::Error::ViewOnly
    } else if crate::gcs::vehicle_lock::is_wrong_vehicle(&s) {
        // A bound handle's message for another vehicle, stopped at the wire.
        crate::Error::WrongVehicle(0)
    } else {
        crate::Error::Io(s)
    }
}

/// Whether a view-only GCS may send `msg`.
pub fn allows(msg: &MavMessage) -> bool {
    use MavMessage as M;
    match msg {
        // Keeps UDP links that answer the last sender alive.
        M::HEARTBEAT(_) => true,
        // Asking for data streams and single messages changes only what is sent to us.
        M::REQUEST_DATA_STREAM(_) => true,
        M::COMMAND_LONG(c) => read_only_cmd(c.command),
        M::COMMAND_INT(c) => read_only_cmd(c.command),
        // Reading parameters and the mission.
        M::PARAM_REQUEST_LIST(_)
        | M::PARAM_REQUEST_READ(_)
        | M::PARAM_EXT_REQUEST_LIST(_)
        | M::PARAM_EXT_REQUEST_READ(_) => true,
        M::MISSION_REQUEST_LIST(_)
        | M::MISSION_REQUEST_INT(_)
        | M::MISSION_REQUEST(_)
        | M::MISSION_ACK(_) => true,
        // Clock sync and keep-alives.
        M::TIMESYNC(_) | M::SYSTEM_TIME(_) => true,
        // PX4 events: asking again for missed status/health events.
        M::REQUEST_EVENT(_) => true,
        _ => false,
    }
}

/// Commands that only ask the vehicle to send something.
fn read_only_cmd(cmd: MavCmd) -> bool {
    matches!(
        cmd,
        MavCmd::MAV_CMD_REQUEST_MESSAGE
            | MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL
            | MavCmd::MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES
            | MavCmd::MAV_CMD_REQUEST_PROTOCOL_VERSION
            | MavCmd::MAV_CMD_REQUEST_CAMERA_INFORMATION
            | MavCmd::MAV_CMD_REQUEST_CAMERA_SETTINGS
            | MavCmd::MAV_CMD_REQUEST_STORAGE_INFORMATION
            | MavCmd::MAV_CMD_REQUEST_CAMERA_CAPTURE_STATUS
            | MavCmd::MAV_CMD_REQUEST_VIDEO_STREAM_INFORMATION
            | MavCmd::MAV_CMD_REQUEST_VIDEO_STREAM_STATUS
            | MavCmd::MAV_CMD_REQUEST_FLIGHT_INFORMATION
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::*;

    fn long(command: MavCmd) -> MavMessage {
        MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            command,
            ..Default::default()
        })
    }

    #[test]
    fn reading_is_allowed() {
        assert!(allows(&MavMessage::HEARTBEAT(HEARTBEAT_DATA::default())));
        assert!(allows(&MavMessage::PARAM_REQUEST_LIST(
            PARAM_REQUEST_LIST_DATA::default()
        )));
        assert!(allows(&MavMessage::MISSION_REQUEST_LIST(
            MISSION_REQUEST_LIST_DATA::default()
        )));
        assert!(allows(&long(MavCmd::MAV_CMD_REQUEST_MESSAGE)));
        assert!(allows(&long(MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL)));
        // PX4 events: asking again for missed ones.
        assert!(allows(&MavMessage::REQUEST_EVENT(
            REQUEST_EVENT_DATA::default()
        )));
    }

    #[test]
    fn a_refused_send_is_a_view_only_error() {
        assert!(matches!(io_err(refused()), crate::Error::ViewOnly));
        assert!(matches!(
            io_err(refused_by_drone()),
            crate::Error::DroneViewOnly
        ));
        let other = mavlink::error::MessageWriteError::Io(std::io::Error::other("broken pipe"));
        assert!(matches!(io_err(other), crate::Error::Io(_)));
    }

    #[test]
    fn changing_anything_is_dropped() {
        for cmd in [
            MavCmd::MAV_CMD_COMPONENT_ARM_DISARM,
            MavCmd::MAV_CMD_DO_SET_MODE,
            MavCmd::MAV_CMD_NAV_TAKEOFF,
            MavCmd::MAV_CMD_NAV_LAND,
            MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH,
            MavCmd::MAV_CMD_MISSION_START,
            MavCmd::MAV_CMD_DO_REPOSITION,
            MavCmd::MAV_CMD_DO_CHANGE_SPEED,
            MavCmd::MAV_CMD_DO_SET_SERVO,
            MavCmd::MAV_CMD_DO_MOTOR_TEST,
            MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
            MavCmd::MAV_CMD_DO_MOUNT_CONTROL,
            MavCmd::MAV_CMD_IMAGE_START_CAPTURE,
        ] {
            assert!(!allows(&long(cmd)), "{cmd:?} must be dropped");
        }
        assert!(!allows(&MavMessage::SET_MODE(SET_MODE_DATA::default())));
        assert!(!allows(&MavMessage::PARAM_SET(PARAM_SET_DATA::default())));
        assert!(!allows(&MavMessage::MISSION_COUNT(
            MISSION_COUNT_DATA::default()
        )));
        assert!(!allows(&MavMessage::MISSION_ITEM_INT(
            MISSION_ITEM_INT_DATA::default()
        )));
        assert!(!allows(&MavMessage::MISSION_CLEAR_ALL(
            MISSION_CLEAR_ALL_DATA::default()
        )));
        assert!(!allows(&MavMessage::MISSION_SET_CURRENT(
            MISSION_SET_CURRENT_DATA::default()
        )));
        assert!(!allows(&MavMessage::MANUAL_CONTROL(
            MANUAL_CONTROL_DATA::default()
        )));
        assert!(!allows(&MavMessage::RC_CHANNELS_OVERRIDE(
            RC_CHANNELS_OVERRIDE_DATA::default()
        )));
        assert!(!allows(&MavMessage::SET_POSITION_TARGET_GLOBAL_INT(
            SET_POSITION_TARGET_GLOBAL_INT_DATA::default()
        )));
        assert!(!allows(&MavMessage::FILE_TRANSFER_PROTOCOL(
            FILE_TRANSFER_PROTOCOL_DATA::default()
        )));
        assert!(!allows(&MavMessage::SERIAL_CONTROL(
            SERIAL_CONTROL_DATA::default()
        )));
        assert!(!allows(&MavMessage::GPS_RTCM_DATA(
            GPS_RTCM_DATA_DATA::default()
        )));
        assert!(!allows(&MavMessage::FENCE_POINT(
            FENCE_POINT_DATA::default()
        )));
    }
}
