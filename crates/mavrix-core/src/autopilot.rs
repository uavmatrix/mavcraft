//! Differences between autopilot firmwares: flight mode tables and how to set a mode.

use mavlink::dialects::ardupilotmega::{MavAutopilot, MavType};
use serde::Serialize;

/// Which firmware family the vehicle runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Firmware {
    ArduPilot,
    Px4,
    #[default]
    Generic,
}

impl Firmware {
    pub fn from_autopilot(a: MavAutopilot) -> Self {
        match a {
            MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA => Firmware::ArduPilot,
            MavAutopilot::MAV_AUTOPILOT_PX4 => Firmware::Px4,
            _ => Firmware::Generic,
        }
    }
}

/// Broad vehicle class, used to pick the right ArduPilot mode table and icons.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum VehicleClass {
    Copter,
    Plane,
    Rover,
    Boat,
    Sub,
    Other,
}

impl VehicleClass {
    pub fn from_mav_type(t: MavType) -> Self {
        use MavType::*;
        match t {
            MAV_TYPE_QUADROTOR | MAV_TYPE_HEXAROTOR | MAV_TYPE_OCTOROTOR | MAV_TYPE_TRICOPTER
            | MAV_TYPE_COAXIAL | MAV_TYPE_HELICOPTER | MAV_TYPE_DODECAROTOR
            | MAV_TYPE_DECAROTOR => VehicleClass::Copter,
            MAV_TYPE_FIXED_WING
            | MAV_TYPE_VTOL_TAILSITTER_DUOROTOR
            | MAV_TYPE_VTOL_TAILSITTER_QUADROTOR
            | MAV_TYPE_VTOL_TILTROTOR
            | MAV_TYPE_VTOL_FIXEDROTOR
            | MAV_TYPE_VTOL_TAILSITTER
            | MAV_TYPE_VTOL_TILTWING => VehicleClass::Plane,
            MAV_TYPE_GROUND_ROVER => VehicleClass::Rover,
            MAV_TYPE_SURFACE_BOAT => VehicleClass::Boat,
            MAV_TYPE_SUBMARINE => VehicleClass::Sub,
            _ => VehicleClass::Other,
        }
    }
}

/// One selectable flight mode.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FlightMode {
    /// Firmware-specific encoded custom mode.
    pub custom_mode: u32,
    /// Stable machine name, e.g. `LOITER`. The UI translates it via `mode.<name>`.
    pub name: &'static str,
}

const fn m(custom_mode: u32, name: &'static str) -> FlightMode {
    FlightMode { custom_mode, name }
}

const COPTER: &[FlightMode] = &[
    m(0, "STABILIZE"),
    m(1, "ACRO"),
    m(2, "ALT_HOLD"),
    m(3, "AUTO"),
    m(4, "GUIDED"),
    m(5, "LOITER"),
    m(6, "RTL"),
    m(7, "CIRCLE"),
    m(9, "LAND"),
    m(11, "DRIFT"),
    m(13, "SPORT"),
    m(14, "FLIP"),
    m(15, "AUTOTUNE"),
    m(16, "POSHOLD"),
    m(17, "BRAKE"),
    m(18, "THROW"),
    m(19, "AVOID_ADSB"),
    m(20, "GUIDED_NOGPS"),
    m(21, "SMART_RTL"),
    m(22, "FLOWHOLD"),
    m(23, "FOLLOW"),
    m(24, "ZIGZAG"),
    m(25, "SYSTEMID"),
    m(26, "AUTOROTATE"),
    m(27, "AUTO_RTL"),
];

const PLANE: &[FlightMode] = &[
    m(0, "MANUAL"),
    m(1, "CIRCLE"),
    m(2, "STABILIZE"),
    m(3, "TRAINING"),
    m(4, "ACRO"),
    m(5, "FBWA"),
    m(6, "FBWB"),
    m(7, "CRUISE"),
    m(8, "AUTOTUNE"),
    m(10, "AUTO"),
    m(11, "RTL"),
    m(12, "LOITER"),
    m(13, "TAKEOFF"),
    m(14, "AVOID_ADSB"),
    m(15, "GUIDED"),
    m(17, "QSTABILIZE"),
    m(18, "QHOVER"),
    m(19, "QLOITER"),
    m(20, "QLAND"),
    m(21, "QRTL"),
    m(22, "QAUTOTUNE"),
    m(23, "QACRO"),
    m(24, "THERMAL"),
    m(25, "LOITER_ALT_QLAND"),
];

const ROVER: &[FlightMode] = &[
    m(0, "MANUAL"),
    m(1, "ACRO"),
    m(3, "STEERING"),
    m(4, "HOLD"),
    m(5, "LOITER"),
    m(6, "FOLLOW"),
    m(7, "SIMPLE"),
    m(8, "DOCK"),
    m(9, "CIRCLE"),
    m(10, "AUTO"),
    m(11, "RTL"),
    m(12, "SMART_RTL"),
    m(15, "GUIDED"),
];

const SUB: &[FlightMode] = &[
    m(0, "STABILIZE"),
    m(1, "ACRO"),
    m(2, "ALT_HOLD"),
    m(3, "AUTO"),
    m(4, "GUIDED"),
    m(7, "CIRCLE"),
    m(9, "SURFACE"),
    m(16, "POSHOLD"),
    m(19, "MANUAL"),
];

// PX4 packs main mode in bits 16..24 and sub mode in bits 24..32.
const fn px4(main: u32, sub: u32) -> u32 {
    (main << 16) | (sub << 24)
}

// Main modes (PX4_CUSTOM_MAIN_MODE).
pub const PX4_MANUAL: u32 = 1;
pub const PX4_ALTCTL: u32 = 2;
pub const PX4_POSCTL: u32 = 3;
pub const PX4_AUTO: u32 = 4;
pub const PX4_ACRO: u32 = 5;
pub const PX4_OFFBOARD: u32 = 6;
pub const PX4_STABILIZED: u32 = 7;
pub const PX4_TERMINATION: u32 = 10;
pub const PX4_ALTITUDE_CRUISE: u32 = 11;
// Auto sub modes (PX4_CUSTOM_SUB_MODE_AUTO).
pub const PX4_AUTO_READY: u32 = 1;
pub const PX4_AUTO_TAKEOFF: u32 = 2;
pub const PX4_AUTO_LOITER: u32 = 3;
pub const PX4_AUTO_MISSION: u32 = 4;
pub const PX4_AUTO_RTL: u32 = 5;
pub const PX4_AUTO_LAND: u32 = 6;
pub const PX4_AUTO_FOLLOW_TARGET: u32 = 8;
pub const PX4_AUTO_PRECLAND: u32 = 9;
pub const PX4_AUTO_VTOL_TAKEOFF: u32 = 10;
// Position sub modes.
pub const PX4_POSCTL_ORBIT: u32 = 1;
pub const PX4_POSCTL_SLOW: u32 = 2;

/// Encode a PX4 main + sub mode as HEARTBEAT.custom_mode.
pub const fn px4_mode(main: u32, sub: u32) -> u32 {
    px4(main, sub)
}

/// Split a PX4 custom_mode into (main, sub).
pub const fn px4_split(custom_mode: u32) -> (u32, u32) {
    ((custom_mode >> 16) & 0xff, (custom_mode >> 24) & 0xff)
}

/// The modes a pilot picks from, in the order PX4's own docs list them.
/// Names that ArduPilot shares (MANUAL, ACRO, RTL, LAND...) reuse the same
/// translation key; the rest are PX4's own.
const PX4_MODES: &[FlightMode] = &[
    m(px4(PX4_MANUAL, 0), "MANUAL"),
    m(px4(PX4_STABILIZED, 0), "STABILIZED"),
    m(px4(PX4_ACRO, 0), "ACRO"),
    m(px4(PX4_ALTCTL, 0), "ALTCTL"),
    m(px4(PX4_ALTITUDE_CRUISE, 0), "ALTITUDE_CRUISE"),
    m(px4(PX4_POSCTL, 0), "POSCTL"),
    m(px4(PX4_POSCTL, PX4_POSCTL_SLOW), "POSCTL_SLOW"),
    m(px4(PX4_POSCTL, PX4_POSCTL_ORBIT), "ORBIT"),
    m(px4(PX4_AUTO, PX4_AUTO_LOITER), "HOLD"),
    m(px4(PX4_AUTO, PX4_AUTO_MISSION), "MISSION"),
    m(px4(PX4_AUTO, PX4_AUTO_TAKEOFF), "TAKEOFF"),
    m(px4(PX4_AUTO, PX4_AUTO_VTOL_TAKEOFF), "VTOL_TAKEOFF"),
    m(px4(PX4_AUTO, PX4_AUTO_LAND), "LAND"),
    m(px4(PX4_AUTO, PX4_AUTO_RTL), "RTL"),
    m(px4(PX4_AUTO, PX4_AUTO_PRECLAND), "PRECLAND"),
    m(px4(PX4_AUTO, PX4_AUTO_FOLLOW_TARGET), "FOLLOW_TARGET"),
    m(px4(PX4_OFFBOARD, 0), "OFFBOARD"),
];

/// Modes PX4 can report but a pilot must never pick from a menu.
const PX4_REPORT_ONLY: &[FlightMode] = &[
    m(px4(PX4_AUTO, PX4_AUTO_READY), "READY"),
    m(px4(PX4_TERMINATION, 0), "TERMINATION"),
];

/// The PX4 mode number used by `COM_FLTMODEn` (flight mode switch slots).
/// `None` for modes that can't be put on a switch.
pub fn px4_fltmode_index(name: &str) -> Option<i32> {
    Some(match name {
        "MANUAL" => 0,
        "ALTCTL" => 1,
        "POSCTL" => 2,
        "MISSION" => 3,
        "HOLD" => 4,
        "RTL" => 5,
        "ACRO" => 6,
        "OFFBOARD" => 7,
        "STABILIZED" => 8,
        "POSCTL_SLOW" => 9,
        "TAKEOFF" => 10,
        "LAND" => 11,
        "FOLLOW_TARGET" => 12,
        "PRECLAND" => 13,
        "ALTITUDE_CRUISE" => 16,
        _ => return None,
    })
}

/// All modes the user can select for this vehicle.
pub fn modes(fw: Firmware, class: VehicleClass) -> &'static [FlightMode] {
    match fw {
        Firmware::Px4 => PX4_MODES,
        Firmware::ArduPilot => match class {
            VehicleClass::Plane => PLANE,
            VehicleClass::Rover | VehicleClass::Boat => ROVER,
            VehicleClass::Sub => SUB,
            _ => COPTER,
        },
        Firmware::Generic => &[],
    }
}

/// Name of the current mode, or `UNKNOWN`.
pub fn mode_name(fw: Firmware, class: VehicleClass, custom_mode: u32) -> &'static str {
    let custom_mode = if fw == Firmware::Px4 {
        // PX4 leaves stray sub mode bits on main modes without sub modes;
        // keep only the parts we tabulate.
        let (main, sub) = px4_split(custom_mode);
        let sub = match main {
            PX4_AUTO | PX4_POSCTL => sub,
            _ => 0,
        };
        px4(main, sub)
    } else {
        custom_mode
    };
    let report_only: &[FlightMode] = if fw == Firmware::Px4 {
        PX4_REPORT_ONLY
    } else {
        &[]
    };
    modes(fw, class)
        .iter()
        .chain(report_only)
        .find(|f| f.custom_mode == custom_mode)
        .map(|f| f.name)
        .unwrap_or("UNKNOWN")
}

/// Look up a mode by its machine name (case-insensitive).
pub fn mode_by_name(fw: Firmware, class: VehicleClass, name: &str) -> Option<&'static FlightMode> {
    modes(fw, class)
        .iter()
        .find(|f| f.name.eq_ignore_ascii_case(name))
}

/// Parameters for MAV_CMD_DO_SET_MODE: (param1 base mode, param2, param3).
pub fn set_mode_params(fw: Firmware, custom_mode: u32) -> (f32, f32, f32) {
    const CUSTOM_MODE_ENABLED: f32 = 1.0;
    match fw {
        Firmware::Px4 => (
            CUSTOM_MODE_ENABLED,
            ((custom_mode >> 16) & 0xff) as f32,
            ((custom_mode >> 24) & 0xff) as f32,
        ),
        _ => (CUSTOM_MODE_ENABLED, custom_mode as f32, 0.0),
    }
}

/// Name of the mode used for "return home".
pub fn rtl_mode(fw: Firmware, class: VehicleClass) -> &'static str {
    match (fw, class) {
        (Firmware::Px4, _) => "RTL",
        (_, VehicleClass::Sub) => "SURFACE",
        _ => "RTL",
    }
}

/// Name of the mode used for "land".
pub fn land_mode(fw: Firmware, class: VehicleClass) -> &'static str {
    match (fw, class) {
        (Firmware::Px4, _) => "LAND",
        (_, VehicleClass::Plane) => "QLAND",
        (_, VehicleClass::Rover | VehicleClass::Boat) => "HOLD",
        (_, VehicleClass::Sub) => "SURFACE",
        _ => "LAND",
    }
}

/// Name of the mode that executes the uploaded mission.
pub fn auto_mode(fw: Firmware) -> &'static str {
    match fw {
        Firmware::Px4 => "MISSION",
        _ => "AUTO",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copter_names() {
        assert_eq!(
            mode_name(Firmware::ArduPilot, VehicleClass::Copter, 5),
            "LOITER"
        );
        assert_eq!(
            mode_name(Firmware::ArduPilot, VehicleClass::Plane, 5),
            "FBWA"
        );
        assert_eq!(
            mode_name(Firmware::ArduPilot, VehicleClass::Copter, 99),
            "UNKNOWN"
        );
    }

    #[test]
    fn px4_roundtrip() {
        let mission = mode_by_name(Firmware::Px4, VehicleClass::Copter, "mission").unwrap();
        assert_eq!(
            mode_name(Firmware::Px4, VehicleClass::Copter, mission.custom_mode),
            "MISSION"
        );
        assert_eq!(
            set_mode_params(Firmware::Px4, mission.custom_mode),
            (1.0, 4.0, 4.0)
        );
        // Position sub modes are their own modes; stray bits elsewhere are ignored.
        assert_eq!(
            mode_name(Firmware::Px4, VehicleClass::Copter, (3 << 16) | (1 << 24)),
            "ORBIT"
        );
        assert_eq!(
            mode_name(Firmware::Px4, VehicleClass::Copter, (2 << 16) | (5 << 24)),
            "ALTCTL"
        );
        assert_eq!(
            mode_name(Firmware::Px4, VehicleClass::Copter, 4 << 16),
            "UNKNOWN"
        );
        // Every PX4 mode round-trips through its custom_mode and DO_SET_MODE params.
        for f in modes(Firmware::Px4, VehicleClass::Plane) {
            assert_eq!(
                mode_name(Firmware::Px4, VehicleClass::Plane, f.custom_mode),
                f.name
            );
            let (_, main, sub) = set_mode_params(Firmware::Px4, f.custom_mode);
            assert_eq!(px4_mode(main as u32, sub as u32), f.custom_mode);
        }
        assert_eq!(px4_fltmode_index("POSCTL"), Some(2));
        assert_eq!(px4_fltmode_index("ORBIT"), None);
        // Termination is shown when reported, but never offered.
        assert_eq!(
            mode_name(Firmware::Px4, VehicleClass::Copter, 10 << 16),
            "TERMINATION"
        );
        assert!(mode_by_name(Firmware::Px4, VehicleClass::Copter, "TERMINATION").is_none());
    }
}
