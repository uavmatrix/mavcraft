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

const PX4_MODES: &[FlightMode] = &[
    m(px4(1, 0), "MANUAL"),
    m(px4(7, 0), "STABILIZED"),
    m(px4(5, 0), "ACRO"),
    m(px4(2, 0), "ALTCTL"),
    m(px4(3, 0), "POSCTL"),
    m(px4(6, 0), "OFFBOARD"),
    m(px4(4, 2), "TAKEOFF"),
    m(px4(4, 3), "HOLD"),
    m(px4(4, 4), "MISSION"),
    m(px4(4, 5), "RTL"),
    m(px4(4, 6), "LAND"),
    m(px4(4, 8), "FOLLOW_TARGET"),
    m(px4(4, 9), "PRECLAND"),
    m(px4(4, 1), "READY"),
];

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
        // PX4 reports sub mode 0 for non-auto main modes; keep only the parts we tabulate.
        let main = (custom_mode >> 16) & 0xff;
        let sub = if main == 4 {
            (custom_mode >> 24) & 0xff
        } else {
            0
        };
        px4(main, sub)
    } else {
        custom_mode
    };
    modes(fw, class)
        .iter()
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
        // POSCTL with a stray sub mode still decodes.
        assert_eq!(
            mode_name(Firmware::Px4, VehicleClass::Copter, (3 << 16) | (1 << 24)),
            "POSCTL"
        );
    }
}
