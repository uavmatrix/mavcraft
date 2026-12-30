//! Differences between autopilot firmwares: flight mode tables and how to set a mode.

use mavlink::dialects::ardupilotmega::{MavAutopilot, MavCmd, MavType};
use serde::Serialize;

/// Which firmware family the vehicle runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Firmware {
    ArduPilot,
    Px4,
    #[default]
    Generic,
    /// An iNav board on an MSP link (see [`crate::msp`]). Its HEARTBEAT says
    /// GENERIC; the link's AUTOPILOT_VERSION says iNav.
    Inav,
    /// A Betaflight board on an MSP link.
    Betaflight,
}

impl Firmware {
    /// The firmware a HEARTBEAT names, keeping an iNav/Betaflight identity
    /// learnt from AUTOPILOT_VERSION: their heartbeats say only GENERIC.
    pub fn from_heartbeat(a: MavAutopilot, known: Firmware) -> Firmware {
        match Firmware::from_autopilot(a) {
            Firmware::Generic if known.is_msp() => known,
            fw => fw,
        }
    }

    pub fn from_autopilot(a: MavAutopilot) -> Self {
        match a {
            MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA => Firmware::ArduPilot,
            MavAutopilot::MAV_AUTOPILOT_PX4 => Firmware::Px4,
            _ => Firmware::Generic,
        }
    }

    /// The MSP firmware an MSP link's AUTOPILOT_VERSION names in
    /// `middleware_custom_version` (the board's MSP_FC_VARIANT, see
    /// `msp::bridge::identity_msg`).
    pub fn from_msp_variant(middleware_custom_version: &[u8; 8]) -> Option<Self> {
        match crate::msp::Variant::from_identifier(middleware_custom_version)? {
            crate::msp::Variant::Inav => Some(Firmware::Inav),
            crate::msp::Variant::Betaflight => Some(Firmware::Betaflight),
        }
    }

    /// iNav and Betaflight: flown from the transmitter, read over MSP.
    pub fn is_msp(self) -> bool {
        matches!(self, Firmware::Inav | Firmware::Betaflight)
    }
}

/// An autopilot that reports itself as one [`Firmware`] in its HEARTBEAT but
/// differs from it. ACFLY (ACFly Prophet) says PX4 and speaks PX4's mode
/// numbers and parameter encoding, but has its own parameters, its own
/// position sub modes and no Acro, Orbit, Takeoff or Follow mode to pick.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Flavor {
    #[default]
    Stock,
    Acfly,
}

impl Flavor {
    /// ACFLY greets every parameter request with "Welcome to ACFLY!" and
    /// "Firware Version:K9 118.67 - official".
    pub fn from_status_text(text: &str) -> Option<Flavor> {
        text.to_ascii_lowercase()
            .contains("acfly")
            .then_some(Flavor::Acfly)
    }

    /// A parameter only ACFLY has (its safety group and firmware version).
    pub fn from_param_name(name: &str) -> Option<Flavor> {
        crate::acfly::SIGNATURE
            .contains(&name)
            .then_some(Flavor::Acfly)
    }

    /// The flavor for a vehicle whose HEARTBEAT says `fw`: only a PX4
    /// heartbeat can be ACFLY.
    pub fn for_firmware(self, fw: Firmware) -> Flavor {
        if fw == Firmware::Px4 {
            self
        } else {
            Flavor::Stock
        }
    }
}

/// Whether a HEARTBEAT comes from a vehicle's autopilot, as opposed to a
/// ground station or a component on board (gimbal, camera, companion
/// computer, ADS-B receiver...). Only an autopilot's heartbeat may decide the
/// vehicle's type: a gimbal's must never turn a plane into "something else".
/// An antenna tracker is not a vehicle either: it is kept apart (`tracker.rs`)
/// so it never joins the fleet or becomes the active vehicle.
pub fn is_vehicle_heartbeat(autopilot: MavAutopilot, t: MavType) -> bool {
    use MavType::*;
    autopilot != MavAutopilot::MAV_AUTOPILOT_INVALID
        && !matches!(
            t,
            MAV_TYPE_GCS
                | MAV_TYPE_ONBOARD_CONTROLLER
                | MAV_TYPE_GIMBAL
                | MAV_TYPE_ADSB
                | MAV_TYPE_CAMERA
                | MAV_TYPE_CHARGING_STATION
                | MAV_TYPE_FLARM
                | MAV_TYPE_SERVO
                | MAV_TYPE_ODID
                | MAV_TYPE_BATTERY
                | MAV_TYPE_PARACHUTE
                | MAV_TYPE_LOG
                | MAV_TYPE_OSD
                | MAV_TYPE_IMU
                | MAV_TYPE_GPS
                | MAV_TYPE_WINCH
                | MAV_TYPE_ILLUMINATOR
                | MAV_TYPE_GRIPPER
                | MAV_TYPE_RADIO
                | MAV_TYPE_ANTENNA_TRACKER
        )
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
            MAV_TYPE_QUADROTOR
            | MAV_TYPE_HEXAROTOR
            | MAV_TYPE_OCTOROTOR
            | MAV_TYPE_TRICOPTER
            | MAV_TYPE_COAXIAL
            | MAV_TYPE_HELICOPTER
            | MAV_TYPE_DODECAROTOR
            | MAV_TYPE_DECAROTOR
            | MAV_TYPE_GENERIC_MULTIROTOR => VehicleClass::Copter,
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
    m(20, "MOTOR_DETECT"),
    m(21, "SURFTRAK"),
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
// ACFLY's own numbers in PX4's scheme (px4_custom_mode.h in its source).
// Its POSCTL sub mode 2 is position hold with obstacle avoidance, not
// PX4's slow position mode.
pub const ACFLY_RATTITUDE: u32 = 8;
pub const ACFLY_POSCTL_AVOID: u32 = 2;
pub const ACFLY_POSCTL_HEADLESS: u32 = 3;
pub const ACFLY_POSCTL_HEADLESS_AVOID: u32 = 4;
pub const ACFLY_POSCTL_CIRCLE: u32 = 5;
pub const ACFLY_AUTO_STRIKE: u32 = 10;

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
    m(px4(PX4_AUTO, PX4_AUTO_LOITER), "HOLD"),
    m(px4(PX4_AUTO, PX4_AUTO_MISSION), "MISSION"),
    m(px4(PX4_AUTO, PX4_AUTO_TAKEOFF), "TAKEOFF"),
    m(px4(PX4_AUTO, PX4_AUTO_LAND), "LAND"),
    m(px4(PX4_AUTO, PX4_AUTO_RTL), "RTL"),
    m(px4(PX4_AUTO, PX4_AUTO_PRECLAND), "PRECLAND"),
    m(px4(PX4_AUTO, PX4_AUTO_FOLLOW_TARGET), "FOLLOW_TARGET"),
    m(px4(PX4_OFFBOARD, 0), "OFFBOARD"),
];

/// The modes ACFLY changes to on MAV_CMD_DO_SET_MODE (its Modes.cpp and
/// M32_PosCtrl.cpp). Land works only in flight.
const ACFLY_MODES: &[FlightMode] = &[
    m(px4(PX4_MANUAL, 0), "MANUAL"),
    m(px4(PX4_STABILIZED, 0), "STABILIZED"),
    m(px4(ACFLY_RATTITUDE, 0), "RATTITUDE"),
    m(px4(PX4_ALTCTL, 0), "ALTCTL"),
    m(px4(PX4_POSCTL, 0), "POSCTL"),
    m(px4(PX4_POSCTL, ACFLY_POSCTL_AVOID), "POSCTL_AVOID"),
    m(px4(PX4_POSCTL, ACFLY_POSCTL_HEADLESS), "HEADLESS"),
    m(
        px4(PX4_POSCTL, ACFLY_POSCTL_HEADLESS_AVOID),
        "HEADLESS_AVOID",
    ),
    m(px4(PX4_POSCTL, ACFLY_POSCTL_CIRCLE), "CIRCLE"),
    m(px4(PX4_AUTO, PX4_AUTO_LOITER), "HOLD"),
    m(px4(PX4_AUTO, PX4_AUTO_MISSION), "MISSION"),
    m(px4(PX4_AUTO, PX4_AUTO_RTL), "RTL"),
    m(px4(PX4_AUTO, PX4_AUTO_LAND), "LAND"),
    m(px4(PX4_OFFBOARD, 0), "OFFBOARD"),
];

/// Modes ACFLY reports while it runs them but won't change to on request.
const ACFLY_REPORT_ONLY: &[FlightMode] = &[
    m(px4(PX4_AUTO, PX4_AUTO_TAKEOFF), "TAKEOFF"),
    m(px4(PX4_AUTO, PX4_AUTO_FOLLOW_TARGET), "FOLLOW_TARGET"),
    m(px4(PX4_AUTO, ACFLY_AUTO_STRIKE), "STRIKE"),
];

/// Modes PX4 can report but a pilot must never pick from a menu. Orbit and
/// VTOL Takeoff start only with their own commands (MAV_CMD_DO_ORBIT,
/// MAV_CMD_NAV_VTOL_TAKEOFF): asked for Orbit with DO_SET_MODE, PX4 accepts
/// and goes to Position instead (PX4 1.18 and main).
const PX4_REPORT_ONLY: &[FlightMode] = &[
    m(px4(PX4_POSCTL, PX4_POSCTL_ORBIT), "ORBIT"),
    m(px4(PX4_AUTO, PX4_AUTO_VTOL_TAKEOFF), "VTOL_TAKEOFF"),
    m(px4(PX4_AUTO, PX4_AUTO_READY), "READY"),
    m(px4(PX4_TERMINATION, 0), "TERMINATION"),
];

/// Modes ArduPilot reports that MavCraft shows but doesn't offer: starting
/// up, and the ones only some builds have (Turtle flips a crashed copter
/// back over, Autoland came in Plane 4.7, Glide is newer still).
const COPTER_REPORT_ONLY: &[FlightMode] = &[m(28, "TURTLE")];
const PLANE_REPORT_ONLY: &[FlightMode] =
    &[m(16, "INITIALISING"), m(26, "AUTOLAND"), m(27, "GLIDE")];
const ROVER_REPORT_ONLY: &[FlightMode] = &[m(16, "INITIALISING")];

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

/// Whether the GCS knows this kind of vehicle well enough to command it.
/// Anything else (no heartbeat yet, another firmware, a blimp, an antenna
/// tracker...) gets no mode table and no commands, rather than a guess.
pub fn supported(fw: Firmware, class: VehicleClass) -> bool {
    match fw {
        Firmware::ArduPilot => class != VehicleClass::Other,
        // PX4 has no submarine firmware: a PX4 "sub" is something we don't know.
        Firmware::Px4 => !matches!(class, VehicleClass::Other | VehicleClass::Sub),
        // iNav and Betaflight change modes and arm only from the
        // transmitter's switches: nothing to command.
        Firmware::Generic | Firmware::Inav | Firmware::Betaflight => false,
    }
}

/// All modes the user can select for this vehicle. Empty when the vehicle
/// isn't [`supported`]: a mode number means something different on every
/// vehicle type, so there is never a default table.
pub fn modes(fw: Firmware, class: VehicleClass) -> &'static [FlightMode] {
    modes_in(fw, class, Flavor::Stock)
}

/// [`modes`] for an autopilot of `flavor`.
pub fn modes_in(fw: Firmware, class: VehicleClass, flavor: Flavor) -> &'static [FlightMode] {
    if !supported(fw, class) {
        return &[];
    }
    match fw {
        Firmware::Px4 if flavor.for_firmware(fw) == Flavor::Acfly => ACFLY_MODES,
        Firmware::Px4 => PX4_MODES,
        Firmware::ArduPilot => match class {
            VehicleClass::Copter => COPTER,
            VehicleClass::Plane => PLANE,
            VehicleClass::Rover | VehicleClass::Boat => ROVER,
            VehicleClass::Sub => SUB,
            VehicleClass::Other => &[],
        },
        Firmware::Generic | Firmware::Inav | Firmware::Betaflight => &[],
    }
}

/// Name of the current mode, or `UNKNOWN`.
pub fn mode_name(fw: Firmware, class: VehicleClass, custom_mode: u32) -> &'static str {
    mode_name_in(fw, class, Flavor::Stock, custom_mode)
}

/// [`mode_name`] for an autopilot of `flavor`.
pub fn mode_name_in(
    fw: Firmware,
    class: VehicleClass,
    flavor: Flavor,
    custom_mode: u32,
) -> &'static str {
    let flavor = flavor.for_firmware(fw);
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
    let report_only: &[FlightMode] = match (fw, flavor) {
        (Firmware::Px4, Flavor::Acfly) => ACFLY_REPORT_ONLY,
        (Firmware::Px4, _) => PX4_REPORT_ONLY,
        (Firmware::Inav | Firmware::Betaflight, _) => crate::msp::modes::REPORT_ONLY,
        (Firmware::ArduPilot, _) => match class {
            VehicleClass::Copter => COPTER_REPORT_ONLY,
            VehicleClass::Plane => PLANE_REPORT_ONLY,
            VehicleClass::Rover | VehicleClass::Boat => ROVER_REPORT_ONLY,
            VehicleClass::Sub | VehicleClass::Other => &[],
        },
        _ => &[],
    };
    modes_in(fw, class, flavor)
        .iter()
        .chain(report_only)
        .find(|f| f.custom_mode == custom_mode)
        .map(|f| f.name)
        .unwrap_or("UNKNOWN")
}

/// Look up a mode by its machine name (case-insensitive).
pub fn mode_by_name(fw: Firmware, class: VehicleClass, name: &str) -> Option<&'static FlightMode> {
    mode_by_name_in(fw, class, Flavor::Stock, name)
}

/// [`mode_by_name`] for an autopilot of `flavor`.
pub fn mode_by_name_in(
    fw: Firmware,
    class: VehicleClass,
    flavor: Flavor,
    name: &str,
) -> Option<&'static FlightMode> {
    modes_in(fw, class, flavor)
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

/// Whether a plane can take off and land vertically (QuadPlane, tiltrotor,
/// tailsitter). ArduPilot reports a plain QuadPlane as MAV_TYPE_FIXED_WING,
/// so the heartbeat alone can't tell: `Q_ENABLE` decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Vtol {
    Yes,
    No,
    /// A fixed-wing ArduPilot plane whose parameters haven't loaded yet.
    Unknown,
}

impl Vtol {
    /// From the heartbeat type and, for ArduPilot, the `Q_ENABLE` parameter.
    pub fn detect(fw: Firmware, mav_type: u32, q_enable: Option<f64>) -> Self {
        use MavType::*;
        const VTOL: [MavType; 6] = [
            MAV_TYPE_VTOL_TAILSITTER_DUOROTOR,
            MAV_TYPE_VTOL_TAILSITTER_QUADROTOR,
            MAV_TYPE_VTOL_TILTROTOR,
            MAV_TYPE_VTOL_FIXEDROTOR,
            MAV_TYPE_VTOL_TAILSITTER,
            MAV_TYPE_VTOL_TILTWING,
        ];
        if VTOL.iter().any(|t| *t as u32 == mav_type) {
            return Vtol::Yes;
        }
        if mav_type == MAV_TYPE_FIXED_WING as u32 && fw == Firmware::ArduPilot {
            return match q_enable {
                Some(v) if v.round() as i64 != 0 => Vtol::Yes,
                Some(_) => Vtol::No,
                None => Vtol::Unknown,
            };
        }
        Vtol::No
    }
}

/// One vehicle as far as choosing commands goes: firmware, class and, for
/// planes, whether it hovers. Every command table is picked from this.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Kind {
    pub firmware: Firmware,
    pub class: VehicleClass,
    pub vtol: Vtol,
    /// An autopilot that only says it is `firmware` (ACFLY says PX4).
    pub flavor: Flavor,
    /// ArduCopter's traditional helicopter firmware (HEARTBEAT.type).
    pub heli: bool,
}

impl Kind {
    /// `class` comes from the same heartbeat as `mav_type` (HEARTBEAT.type).
    pub fn new(
        firmware: Firmware,
        class: VehicleClass,
        mav_type: u32,
        q_enable: Option<f64>,
    ) -> Self {
        Kind {
            firmware,
            class,
            vtol: Vtol::detect(firmware, mav_type, q_enable),
            flavor: Flavor::Stock,
            heli: firmware == Firmware::ArduPilot
                && mav_type == MavType::MAV_TYPE_HELICOPTER as u32,
        }
    }

    /// This kind on an autopilot of `flavor` (kept only where the heartbeat's
    /// firmware allows it).
    pub fn with_flavor(mut self, flavor: Flavor) -> Self {
        self.flavor = flavor.for_firmware(self.firmware);
        self
    }

    /// Nothing heard yet.
    pub const UNKNOWN: Kind = Kind {
        firmware: Firmware::Generic,
        class: VehicleClass::Other,
        vtol: Vtol::No,
        flavor: Flavor::Stock,
        heli: false,
    };

    pub fn supported(&self) -> bool {
        supported(self.firmware, self.class)
    }

    /// The modes this vehicle offers: its firmware's table, less the ones
    /// this kind of vehicle refuses or can't fly.
    pub fn modes(&self) -> Vec<FlightMode> {
        modes_in(self.firmware, self.class, self.flavor)
            .iter()
            .filter(|m| self.offers(m))
            .cloned()
            .collect()
    }

    fn offers(&self, m: &FlightMode) -> bool {
        match (self.firmware, self.class) {
            // A plane known not to be a QuadPlane refuses the Q modes.
            (Firmware::ArduPilot, VehicleClass::Plane) => {
                self.vtol != Vtol::No || !(m.name.starts_with('Q') || m.name == "LOITER_ALT_QLAND")
            }
            // The heli firmware refuses Throw and Flip and doesn't build
            // Sport; Autorotate exists nowhere else.
            (Firmware::ArduPilot, VehicleClass::Copter) => {
                if self.heli {
                    !matches!(m.name, "THROW" | "FLIP" | "SPORT")
                } else {
                    m.name != "AUTOROTATE"
                }
            }
            _ if self.flavor == Flavor::Acfly => true,
            // PX4 accepts these two on a plane, but only a hovering vehicle
            // can fly them: Follow target leaves it flying straight ahead,
            // and Precision land circles it down into the ground (PX4 1.18
            // SIH). A VTOL does the same in forward flight.
            (Firmware::Px4, VehicleClass::Plane) => !matches!(m.name, "FOLLOW_TARGET" | "PRECLAND"),
            // The drive modes PX4 documents for rovers, plus Hold (stop). It
            // warns that any other mode stops the rover or does something
            // undefined.
            (Firmware::Px4, VehicleClass::Rover | VehicleClass::Boat) => matches!(
                m.name,
                "MANUAL"
                    | "ACRO"
                    | "STABILIZED"
                    | "POSCTL"
                    | "HOLD"
                    | "MISSION"
                    | "RTL"
                    | "OFFBOARD"
            ),
            _ => true,
        }
    }

    /// Look up a mode by name in this vehicle's own table.
    pub fn mode(&self, name: &str) -> Option<&'static FlightMode> {
        mode_by_name_in(self.firmware, self.class, self.flavor, name).filter(|m| self.offers(m))
    }

    /// Everything the generic buttons (Return, Land, Hold, Mission, Takeoff)
    /// do on this vehicle. The UI shows this; the core sends exactly this.
    pub fn commands(&self) -> Commands {
        Commands {
            supported: self.supported(),
            rtl: rtl_mode(self.firmware, self.class),
            land: land_action(*self),
            hold: hold_mode(self.firmware, self.class),
            mission: auto_mode(self.firmware, self.class),
            takeoff: takeoff_method(*self),
            takeoff_mode: self
                .supported()
                .then(|| self.mode("TAKEOFF").map(|m| m.name))
                .flatten(),
            aux_functions: self.supported() && self.firmware == Firmware::ArduPilot,
            follow: follow_method(*self),
            orbit: orbit_method(*self),
            pause_in: pause_command_modes(*self),
            holds_in_hold: moves_in_hold_mode(*self),
            change_alt: changes_altitude(*self),
            speed: speed_type(*self),
            speed_modes: speed_modes(*self),
            go_around: go_around(*self),
            vtol_transition: vtol_transition(*self),
            loiter_radius: loiter_radius(*self),
        }
    }
}

/// Whether switching vehicle `k` to `mode` while it is disarmed on the ground
/// changes nothing you can see: its TAKEOFF mode and its mission mode
/// (AUTO, PX4 MISSION) start only once it is armed. `Some("takeoff")` or
/// `Some("mission")` names what "arm and …" should do instead.
pub fn waits_for_arming(k: Kind, mode: &str) -> Option<&'static str> {
    let c = k.commands();
    if !c.supported {
        return None;
    }
    if c.takeoff_mode.is_some_and(|m| m.eq_ignore_ascii_case(mode)) {
        return Some("takeoff");
    }
    if c.mission.is_some_and(|m| m.eq_ignore_ascii_case(mode)) {
        return Some("mission");
    }
    None
}

/// Whether MAV_CMD_DO_MOTOR_TEST numbers motors the multicopter way (the
/// Motors setup page): ArduCopter, and an ArduPilot QuadPlane's lift motors.
pub fn multirotor_motor_test(k: Kind) -> bool {
    k.firmware == Firmware::ArduPilot
        && (k.class == VehicleClass::Copter
            || (k.class == VehicleClass::Plane && k.vtol == Vtol::Yes))
}

/// Whether MAV_CMD_DO_MOTOR_TEST runs ArduRover's own motor test
/// (AP_MotorsUGV: throttle, steering, left and right throttle): ArduPilot
/// rovers and boats. See `calibration::ugv_motor_test_params`.
pub fn ugv_motor_test(k: Kind) -> bool {
    k.firmware == Firmware::ArduPilot
        && (k.class == VehicleClass::Rover || k.class == VehicleClass::Boat)
}

/// Whether compass-motor calibration (compassmot) exists on this vehicle:
/// ArduCopter only. ArduPlane, Rover and PX4 have no such command, and a
/// QuadPlane's lift motors can't be run this way.
pub fn compassmot_supported(k: Kind) -> bool {
    k.firmware == Firmware::ArduPilot && k.class == VehicleClass::Copter
}

/// Whether two readings are the same vehicle for command purposes. VTOL
/// going from unknown to known (parameters arriving) is not a change.
pub fn same_vehicle(now: Kind, then: Kind) -> bool {
    now.firmware == then.firmware
        && now.class == then.class
        && now.heli == then.heli
        && (now.vtol == then.vtol || now.vtol == Vtol::Unknown || then.vtol == Vtol::Unknown)
}

/// Commands that mean the same on every vehicle and can't move it, so they
/// may go out before the vehicle type is known: message requests, rates,
/// banner, reboot, and disarm (always allowed, it is the way to make things safe).
pub fn safe_without_kind(cmd: MavCmd, param1: f32) -> bool {
    match cmd {
        MavCmd::MAV_CMD_REQUEST_MESSAGE
        | MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL
        | MavCmd::MAV_CMD_DO_SEND_BANNER
        | MavCmd::MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES
        | MavCmd::MAV_CMD_REQUEST_PROTOCOL_VERSION
        // Only starts or stops CAN frame forwarding to the GCS.
        | MavCmd::MAV_CMD_CAN_FORWARD
        // Reboot: callers already require the vehicle to be disarmed.
        | MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN => true,
        MavCmd::MAV_CMD_COMPONENT_ARM_DISARM => param1 == 0.0,
        _ => false,
    }
}

/// A vehicle's kind with its mode table and command meanings, all from one
/// reading, so the UI never pairs one vehicle's modes with another's type.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Profile {
    pub kind: Kind,
    pub modes: Vec<FlightMode>,
    pub commands: Commands,
}

impl Kind {
    pub fn profile(&self) -> Profile {
        Profile {
            kind: *self,
            modes: self.modes(),
            commands: self.commands(),
        }
    }
}

/// How "Land" is done on a vehicle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "type", content = "mode", rename_all = "snake_case")]
pub enum Land {
    /// Switch to this mode.
    Mode(&'static str),
    /// MAV_CMD_DO_LAND_START: fly the mission's landing sequence (fixed-wing
    /// ArduPlane has no land mode; the vehicle refuses if there is none).
    LandStart,
}

/// How "Takeoff" is done on a vehicle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Takeoff {
    /// ArduCopter, or an ArduPilot QuadPlane: GUIDED, then NAV_TAKEOFF (altitude above home).
    GuidedNavTakeoff,
    /// PX4: NAV_TAKEOFF with the altitude above mean sea level.
    Px4NavTakeoff,
    /// Fixed-wing ArduPlane: TKOFF_ALT set to the altitude above home, then
    /// TAKEOFF mode (runway or hand launch per the takeoff parameters; it
    /// climbs out and loiters there). ArduPlane refuses NAV_TAKEOFF without Q.
    PlaneTakeoffMode,
}

/// The vehicle-specific meaning of every generic command button. `None`
/// means the command does not apply to this vehicle and is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Commands {
    /// False while the vehicle type is unknown or not one we support: every
    /// command except disarm is refused.
    pub supported: bool,
    pub rtl: Option<&'static str>,
    pub land: Option<Land>,
    pub hold: Option<&'static str>,
    pub mission: Option<&'static str>,
    pub takeoff: Option<Takeoff>,
    /// The vehicle's own TAKEOFF mode, when it has one (ArduPlane, QuadPlane,
    /// PX4). Like `mission`, it does nothing while the vehicle is disarmed:
    /// the UI offers "Arm and take off" instead of a mode change that
    /// silently waits on the ground. See [`waits_for_arming`].
    pub takeoff_mode: Option<&'static str>,
    /// RC aux functions (MAV_CMD_DO_AUX_FUNCTION) exist (ArduPilot only).
    pub aux_functions: bool,
    /// How follow-me steers this vehicle, or `None` when it can't follow.
    pub follow: Option<Follow>,
    /// How "Orbit here" circles a point, or `None` when it can't.
    pub orbit: Option<Orbit>,
    /// Modes in which Pause stops the vehicle in place with
    /// MAV_CMD_DO_PAUSE_CONTINUE (it stays in the mode). In any other mode
    /// Pause switches to `hold`.
    pub pause_in: &'static [&'static str],
    /// The vehicle also flies to points in its hold mode, so Hold and Pause
    /// stop it there too. See [`moves_in_hold_mode`].
    pub holds_in_hold: bool,
    /// Change altitude works (flying vehicles: Guided, or PX4 Hold, at the
    /// vehicle's position and the new height).
    pub change_alt: bool,
    /// Which speed "Change speed" (MAV_CMD_DO_CHANGE_SPEED) sets, or `None`
    /// when the vehicle doesn't take it.
    pub speed: Option<SpeedType>,
    /// The modes in which the vehicle acts on Change speed; empty means any
    /// mode (PX4 keeps it for its mission and hold).
    pub speed_modes: &'static [&'static str],
    /// Abort landing (MAV_CMD_DO_GO_AROUND) works on this vehicle while it
    /// flies a mission landing item. See [`go_around`].
    pub go_around: bool,
    /// The switch between hover and forward flight is a command (PX4 VTOL).
    pub vtol_transition: bool,
    /// The parameter that sets the radius of the circles a fixed-wing flies
    /// when it loiters (Loiter, Guided, RTL and mission loiters), or `None`.
    pub loiter_radius: Option<LoiterRadius>,
}

/// How the loiter radius of a fixed-wing is set in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LoiterRadius {
    /// `WP_LOITER_RAD` (ArduPlane) or `NAV_LOITER_RAD` (PX4), in metres.
    pub param: &'static str,
    /// Smallest and largest radius the parameter takes, metres.
    pub min: u16,
    pub max: u16,
    /// A negative value circles anticlockwise (ArduPlane). PX4 has no
    /// direction in the parameter: it always circles clockwise.
    pub direction: bool,
    /// Modes in which the vehicle hovers instead (QuadPlane Q modes): the
    /// radius has no effect there.
    pub hover_modes: &'static [&'static str],
}

/// How "Orbit here" makes a vehicle circle a point.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Orbit {
    pub method: OrbitMethod,
    /// The mode the vehicle is in while it orbits. Any other mode means the
    /// orbit ended (the pilot, a failsafe or another command took over).
    pub mode: &'static str,
    /// The orbit speed can be set. ArduPlane and PX4 fixed-wing fly their own airspeed.
    pub speed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OrbitMethod {
    /// MAV_CMD_DO_ORBIT (PX4): centre, signed radius, speed and altitude in
    /// one command. Multicopters switch to Orbit, fixed-wing to Hold.
    DoOrbit,
    /// ArduPlane: MAV_CMD_DO_REPOSITION in GUIDED with a loiter radius
    /// (param3) and direction (param4: 0 clockwise, otherwise counter-clockwise).
    Reposition,
}

/// MAV_VTOL_STATE while a VTOL hovers and while it flies as a plane.
pub const VTOL_HOVER: u8 = 3;
pub const VTOL_FORWARD: u8 = 4;

/// Whether the switch between hover and forward flight is a command of its
/// own (MAV_CMD_DO_VTOL_TRANSITION): a PX4 VTOL. An ArduPilot QuadPlane does
/// it with its flight modes and takes the command only in AUTO.
pub fn vtol_transition(k: Kind) -> bool {
    k.supported() && k.firmware == Firmware::Px4 && k.flavor == Flavor::Stock && k.vtol == Vtol::Yes
}

/// [`orbit_method`] for a vehicle in the air: a PX4 VTOL orbits like a
/// multicopter while it hovers (EXTENDED_SYS_STATE.vtol_state) and like a
/// plane in forward flight. PX4 refuses an orbit in between.
pub fn orbit_method_now(k: Kind, vtol_state: u8) -> Option<Orbit> {
    if !vtol_transition(k) {
        return orbit_method(k);
    }
    let (mode, speed) = match vtol_state {
        VTOL_HOVER => ("ORBIT", true),
        VTOL_FORWARD => (hold_mode(k.firmware, k.class)?, false),
        _ => return None,
    };
    Some(Orbit {
        method: OrbitMethod::DoOrbit,
        mode,
        speed,
    })
}

/// How "Orbit here" works on this vehicle, if at all. Rovers, boats, subs
/// and unknown vehicles can't; a PX4 VTOL depends on how it flies now, see
/// [`orbit_method_now`]. ArduCopter and its helicopters can't either: they
/// have no DO_ORBIT, and their Circle mode takes climb and descent from the
/// throttle stick, so a stick left low would fly them into the ground.
pub fn orbit_method(k: Kind) -> Option<Orbit> {
    if !k.supported() {
        return None;
    }
    let (method, mode, speed) = match (k.firmware, k.class) {
        (Firmware::ArduPilot, VehicleClass::Plane) => (OrbitMethod::Reposition, "GUIDED", false),
        (Firmware::Px4, VehicleClass::Copter) => (OrbitMethod::DoOrbit, "ORBIT", true),
        // PX4 fixed-wing takes DO_ORBIT as a loiter at its own cruise speed:
        // param2 (speed) is ignored.
        (Firmware::Px4, VehicleClass::Plane) if k.vtol != Vtol::Yes => {
            (OrbitMethod::DoOrbit, hold_mode(k.firmware, k.class)?, false)
        }
        _ => return None,
    };
    // The mode must be in this vehicle's own table: never a guess. PX4's
    // Orbit isn't in it, as only DO_ORBIT starts it, and ACFLY has no orbit.
    if mode == "ORBIT" {
        if k.flavor != Flavor::Stock {
            return None;
        }
    } else {
        k.mode(mode)?;
    }
    Some(Orbit {
        method,
        mode,
        speed,
    })
}

/// The speed MAV_CMD_DO_CHANGE_SPEED changes (its param1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeedType {
    /// Airspeed (param1 = 0): fixed-wing and VTOL planes, whose cruise speed
    /// is an airspeed.
    Air,
    /// Ground speed (param1 = 1): multicopters, helicopters, rovers and boats.
    Ground,
}

impl SpeedType {
    /// DO_CHANGE_SPEED param1 (SPEED_TYPE).
    pub fn param(self) -> f32 {
        match self {
            SpeedType::Air => 0.0,
            SpeedType::Ground => 1.0,
        }
    }
}

/// Which speed "Change speed" sets on this vehicle. ArduSub and unknown
/// vehicles don't act on DO_CHANGE_SPEED outside a mission, so they get none.
pub fn speed_type(k: Kind) -> Option<SpeedType> {
    if !k.supported() {
        return None;
    }
    match (k.firmware, k.class) {
        (_, VehicleClass::Plane) => Some(SpeedType::Air),
        (_, VehicleClass::Copter | VehicleClass::Rover | VehicleClass::Boat) => {
            Some(SpeedType::Ground)
        }
        _ => None,
    }
}

/// The modes in which ArduPilot acts on DO_CHANGE_SPEED (ArduPilot 4.6
/// sources): ArduPlane refuses it outside Guided and Auto, ArduCopter takes
/// it in Auto, Guided (and modes built on it) and RTL, Rover also in Circle,
/// Smart RTL and Follow. Empty: any mode, or no speed change at all.
pub fn speed_modes(k: Kind) -> &'static [&'static str] {
    if speed_type(k).is_none() || k.firmware != Firmware::ArduPilot {
        return &[];
    }
    match k.class {
        VehicleClass::Plane => &["AUTO", "GUIDED", "AVOID_ADSB"],
        VehicleClass::Copter => &["AUTO", "GUIDED", "RTL", "FOLLOW", "AVOID_ADSB"],
        VehicleClass::Rover | VehicleClass::Boat => {
            &["AUTO", "GUIDED", "RTL", "SMART_RTL", "CIRCLE", "FOLLOW"]
        }
        _ => &[],
    }
}

/// Speeds "Change speed" accepts, m/s. Above this it is a typo, not a speed
/// any supported vehicle flies or drives at.
pub const MAX_CHANGE_SPEED: f32 = 100.0;

/// How follow-me sends the ground station's position to a vehicle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Follow {
    pub method: FollowMethod,
    /// The vehicle circles the point instead of stopping on it (fixed-wing):
    /// follow-me then always flies over the ground station.
    pub circles: bool,
    /// The mode the vehicle is in while it follows. Any other mode means the
    /// pilot (or a failsafe) took over, and follow-me stops.
    pub mode: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FollowMethod {
    /// ArduCopter and Rover: switch to GUIDED, then stream
    /// SET_POSITION_TARGET_GLOBAL_INT.
    PositionTarget,
    /// MAV_CMD_DO_REPOSITION for each new point: ArduPlane (in GUIDED, it
    /// circles the point) and PX4 (which goes to Hold by itself).
    Reposition,
}

/// How this vehicle can follow the ground station, if at all. Submarines
/// (no GPS) and unknown vehicles can't.
pub fn follow_method(k: Kind) -> Option<Follow> {
    if !k.supported() {
        return None;
    }
    let circles = k.class == VehicleClass::Plane;
    let (method, mode) = match (k.firmware, k.class) {
        (Firmware::ArduPilot, VehicleClass::Sub) => return None,
        (Firmware::ArduPilot, VehicleClass::Plane) => (FollowMethod::Reposition, "GUIDED"),
        (Firmware::ArduPilot, _) => (FollowMethod::PositionTarget, "GUIDED"),
        (Firmware::Px4, VehicleClass::Copter | VehicleClass::Plane) => {
            (FollowMethod::Reposition, hold_mode(k.firmware, k.class)?)
        }
        _ => return None,
    };
    // The mode must be in this vehicle's own table: never a guess.
    k.mode(mode)?;
    Some(Follow {
        method,
        circles,
        mode,
    })
}

/// Name of the mode used for "return home".
pub fn rtl_mode(fw: Firmware, class: VehicleClass) -> Option<&'static str> {
    if !supported(fw, class) {
        return None;
    }
    Some(match (fw, class) {
        (Firmware::Px4, VehicleClass::Sub) => return None,
        (Firmware::Px4, _) => "RTL",
        (_, VehicleClass::Sub) => "SURFACE",
        _ => "RTL",
    })
}

/// What "land" does on this vehicle.
pub fn land_action(k: Kind) -> Option<Land> {
    if !k.supported() {
        return None;
    }
    Some(match (k.firmware, k.class) {
        (Firmware::Px4, VehicleClass::Copter | VehicleClass::Plane) => Land::Mode("LAND"),
        (Firmware::Px4, _) => return None,
        (_, VehicleClass::Plane) => match k.vtol {
            Vtol::Yes => Land::Mode("QLAND"),
            Vtol::No => Land::LandStart,
            // Don't guess between a vertical and a runway landing.
            Vtol::Unknown => return None,
        },
        (_, VehicleClass::Rover | VehicleClass::Boat) => Land::Mode("HOLD"),
        (_, VehicleClass::Sub) => Land::Mode("SURFACE"),
        _ => Land::Mode("LAND"),
    })
}

/// Whether Abort landing (MAV_CMD_DO_GO_AROUND) applies: ArduPlane, fixed-wing
/// or QuadPlane. In AUTO on a NAV_LAND it climbs out (to the command's
/// altitude, else the landing's abort altitude) and flies the landing again;
/// on a QuadPlane's NAV_VTOL_LAND descent it climbs back up and repeats it.
/// Copters have no go-around (ArduCopter ignores it; switch mode instead) and
/// PX4 isn't checked against a simulator, so neither gets the button.
pub fn go_around(k: Kind) -> bool {
    k.supported() && k.firmware == Firmware::ArduPilot && k.class == VehicleClass::Plane
}

/// ArduPlane's QuadPlane modes, where it hovers instead of circling.
pub const QUADPLANE_HOVER_MODES: [&str; 8] = [
    "QSTABILIZE",
    "QHOVER",
    "QLOITER",
    "QLAND",
    "QRTL",
    "QAUTOTUNE",
    "QACRO",
    "LOITER_ALT_QLAND",
];

/// The loiter radius parameter of a fixed-wing (or VTOL in fixed-wing
/// flight). ArduPlane's `WP_LOITER_RAD` is metres, an int16, negative for
/// anticlockwise; it is read each loop, so a change applies to the circle
/// being flown. PX4's `NAV_LOITER_RAD` is 25 to 1000 m, always clockwise
/// (direction is only set per orbit with DO_ORBIT).
pub fn loiter_radius(k: Kind) -> Option<LoiterRadius> {
    if !k.supported() || k.class != VehicleClass::Plane {
        return None;
    }
    match k.firmware {
        Firmware::ArduPilot => Some(LoiterRadius {
            param: "WP_LOITER_RAD",
            min: 10,
            max: 5000,
            direction: true,
            hover_modes: if k.vtol == Vtol::No {
                &[]
            } else {
                &QUADPLANE_HOVER_MODES
            },
        }),
        Firmware::Px4 => Some(LoiterRadius {
            param: "NAV_LOITER_RAD",
            min: 25,
            max: 1000,
            direction: false,
            hover_modes: &[],
        }),
        Firmware::Generic | Firmware::Inav | Firmware::Betaflight => None,
    }
}

/// MAV_CMDs during which ArduPlane accepts MAV_CMD_DO_GO_AROUND (in AUTO).
pub const GO_AROUND_ITEMS: [u16; 3] = [
    21, // NAV_LAND
    85, // NAV_VTOL_LAND
    94, // NAV_PAYLOAD_PLACE
];

/// Mode used to stop and hold position.
pub fn hold_mode(fw: Firmware, class: VehicleClass) -> Option<&'static str> {
    if !supported(fw, class) {
        return None;
    }
    Some(match (fw, class) {
        (Firmware::Px4, VehicleClass::Sub) => return None,
        (Firmware::Px4, _) => "HOLD",
        (_, VehicleClass::Plane) => "LOITER",
        (_, VehicleClass::Rover | VehicleClass::Boat) => "HOLD",
        (_, VehicleClass::Sub) => "POSHOLD",
        _ => "BRAKE",
    })
}

/// How Pause stops a vehicle (see [`pause_method`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pause {
    /// MAV_CMD_DO_PAUSE_CONTINUE param1 0: stops on the spot and stays in
    /// its mode; param1 1 resumes. If the autopilot refuses (ArduCopter
    /// only pauses while flying to a waypoint), the hold mode is used.
    Command,
    /// Switch to the hold mode. `resumable`: it was flying its mission, so
    /// Continue switches back to the mission mode.
    HoldMode { resumable: bool },
}

/// Modes in which the autopilot pauses in place on MAV_CMD_DO_PAUSE_CONTINUE.
/// ArduCopter does it in Auto and Guided (4.1 and later); ArduPlane and Rover
/// 4.6 answer UNSUPPORTED, and PX4 holds through its Hold mode.
pub fn pause_command_modes(k: Kind) -> &'static [&'static str] {
    match (k.firmware, k.class) {
        (Firmware::ArduPilot, VehicleClass::Copter) if k.supported() => &["AUTO", "GUIDED"],
        _ => &[],
    }
}

/// How Pause stops this vehicle in `mode`, or `None` when it has no way to
/// hold position.
pub fn pause_method(k: Kind, mode: &str) -> Option<Pause> {
    hold_mode(k.firmware, k.class)?;
    if pause_command_modes(k)
        .iter()
        .any(|m| m.eq_ignore_ascii_case(mode))
    {
        return Some(Pause::Command);
    }
    let in_mission = auto_mode(k.firmware, k.class).is_some_and(|m| m.eq_ignore_ascii_case(mode));
    Some(Pause::HoldMode {
        resumable: in_mission,
    })
}

/// Whether being in the hold mode doesn't mean the vehicle holds: PX4 flies to
/// a DO_REPOSITION point (Fly to here, Change altitude), and a VTOL in forward
/// flight its orbit, in Hold. Hold and Pause then send a DO_REPOSITION
/// without a position, which PX4 takes as "stop here". ACFLY only says it is
/// PX4, so it is left out.
pub fn moves_in_hold_mode(k: Kind) -> bool {
    k.supported() && k.firmware == Firmware::Px4 && k.flavor == Flavor::Stock
}

/// Whether Change altitude applies: vehicles that fly (Guided or PX4 Hold
/// at a new height). Not ground or water vehicles, and not unknown ones.
pub fn changes_altitude(k: Kind) -> bool {
    k.supported() && matches!(k.class, VehicleClass::Copter | VehicleClass::Plane)
}

/// Whether starting a mission on this vehicle also needs MAV_CMD_MISSION_START:
/// an armed ArduCopter (any frame, heli too) in AUTO on the ground waits for
/// the throttle stick without it. Copter's handler ignores it while the
/// mission runs. Other vehicles start on the mode change alone.
/// MISSION_CURRENT.mission_state: the vehicle holds no mission.
pub const MISSION_STATE_NO_MISSION: u8 = 1;
/// MISSION_CURRENT.mission_state: the vehicle has flown its mission to the end.
/// Its mission mode then starts the mission again from the first item.
pub const MISSION_STATE_COMPLETE: u8 = 5;
/// EKF_STATUS_REPORT flag: the EKF has an absolute horizontal position.
pub const EKF_POS_HORIZ_ABS: u32 = 16;

/// ArduPilot vehicles whose mission mode (AUTO) refuses to start without a
/// position estimate ("Mode change to Auto failed: requires position").
/// ArduPlane flies AUTO on dead reckoning, so it isn't one of them.
pub fn auto_needs_position(kind: Kind) -> bool {
    kind.firmware == Firmware::ArduPilot
        && matches!(
            kind.class,
            VehicleClass::Copter | VehicleClass::Rover | VehicleClass::Boat | VehicleClass::Sub
        )
}

/// What would make the vehicle refuse to start the mission once armed, known
/// before arming: no mission at all, or (ArduPilot) no position yet; PX4 says
/// the rest in its own arming checks. Arming first and then failing leaves the
/// vehicle armed on the ground for nothing.
/// `has_ekf`/`ekf_flags`/`has_position`/`mission_state` as in [`crate::state::Telemetry`].
pub fn mission_start_blocker(
    kind: Kind,
    mission_state: u8,
    has_ekf: bool,
    ekf_flags: u32,
    has_position: bool,
) -> Option<crate::Error> {
    if mission_state == MISSION_STATE_NO_MISSION {
        return Some(crate::Error::NoMission);
    }
    if auto_needs_position(kind) {
        // Without EKF reports, the position stream alone decides.
        let ok = if has_ekf {
            ekf_flags & EKF_POS_HORIZ_ABS != 0 && has_position
        } else {
            has_position
        };
        if !ok {
            return Some(crate::Error::WaitingForPosition);
        }
    }
    None
}

/// The mode to go to before arming for a mission, when ArduPilot refuses to
/// arm in `mode`: a vehicle that came back by itself still stands in RTL, or
/// in AUTO after a finished mission. None where it arms as it is.
pub fn mode_to_arm_in(kind: Kind, mode: &str) -> Option<&'static str> {
    if kind.firmware != Firmware::ArduPilot {
        return None;
    }
    let (refused, to): (&[&str], _) = match kind.class {
        VehicleClass::Copter => (
            &[
                "AUTO",
                "RTL",
                "SMART_RTL",
                "AUTO_RTL",
                "LAND",
                "CIRCLE",
                "BRAKE",
                "FOLLOW",
                "AVOID_ADSB",
            ],
            "GUIDED",
        ),
        // AUTO is fine here. FBWA leaves the throttle to the pilot until the
        // mission starts, but Q_OPTIONS can keep a QuadPlane from arming in it.
        VehicleClass::Plane => (
            &["RTL", "QRTL", "QLAND", "LOITER_ALT_QLAND"],
            if kind.vtol == Vtol::Yes {
                "GUIDED"
            } else {
                "FBWA"
            },
        ),
        VehicleClass::Rover | VehicleClass::Boat => (&["RTL", "SMART_RTL"], "HOLD"),
        _ => return None,
    };
    refused
        .iter()
        .any(|m| m.eq_ignore_ascii_case(mode))
        .then_some(to)
}

/// The mode to put a disarmed fixed-wing ArduPlane in before it is armed for
/// a takeoff, when it still stands in TAKEOFF: it was disarmed in that mode
/// (a crash, a forced disarm, a landing by hand). ArduPlane keeps the target
/// of that takeoff until the mode is entered again, and a change to the mode
/// it is already in enters nothing: armed like that it climbs to the old
/// height towards the old spot, whatever TKOFF_ALT says now. FBWA leaves the
/// throttle to the pilot for the moment between arming and TAKEOFF. None when
/// TAKEOFF will be entered anyway.
pub fn mode_before_plane_takeoff(armed: bool, mode: &str) -> Option<&'static str> {
    (!armed && mode.eq_ignore_ascii_case("TAKEOFF")).then_some("FBWA")
}

pub fn needs_mission_start(kind: Kind) -> bool {
    kind.firmware == Firmware::ArduPilot && kind.class == VehicleClass::Copter
}

/// Name of the mode that executes the uploaded mission.
pub fn auto_mode(fw: Firmware, class: VehicleClass) -> Option<&'static str> {
    if !supported(fw, class) {
        return None;
    }
    Some(match fw {
        Firmware::Px4 if class == VehicleClass::Sub => return None,
        Firmware::Px4 => "MISSION",
        _ => "AUTO",
    })
}

/// How this vehicle takes off, or `None` when it can't take off on command
/// (ground and water vehicles, or an ArduPlane not yet known to be a
/// QuadPlane or not).
pub fn takeoff_method(k: Kind) -> Option<Takeoff> {
    if !k.supported() {
        return None;
    }
    match (k.firmware, k.class) {
        (Firmware::Px4, VehicleClass::Copter | VehicleClass::Plane) => Some(Takeoff::Px4NavTakeoff),
        (Firmware::ArduPilot, VehicleClass::Copter) => Some(Takeoff::GuidedNavTakeoff),
        (Firmware::ArduPilot, VehicleClass::Plane) if k.vtol == Vtol::Yes => {
            Some(Takeoff::GuidedNavTakeoff)
        }
        (Firmware::ArduPilot, VehicleClass::Plane) if k.vtol == Vtol::No => {
            Some(Takeoff::PlaneTakeoffMode)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mission_start_refused_before_arming() {
        let k = |firmware, class| Kind {
            firmware,
            class,
            vtol: Vtol::No,
            flavor: Flavor::Stock,
            heli: false,
        };
        let copter = k(Firmware::ArduPilot, VehicleClass::Copter);
        let ready = EKF_POS_HORIZ_ABS | 0x0f;
        // A simulator a few seconds after start: GPS but no EKF position yet.
        assert!(matches!(
            mission_start_blocker(copter, 2, true, 0xa7, true),
            Some(crate::Error::WaitingForPosition)
        ));
        assert!(matches!(
            mission_start_blocker(copter, 2, true, ready, false),
            Some(crate::Error::WaitingForPosition)
        ));
        assert!(mission_start_blocker(copter, 2, true, ready, true).is_none());
        // No EKF reports: the position stream decides.
        assert!(mission_start_blocker(copter, 0, false, 0, true).is_none());
        // No mission on the vehicle, whatever else.
        assert!(matches!(
            mission_start_blocker(copter, MISSION_STATE_NO_MISSION, true, ready, true),
            Some(crate::Error::NoMission)
        ));
        // ArduPlane flies AUTO without an EKF position; PX4 says for itself.
        let plane = k(Firmware::ArduPilot, VehicleClass::Plane);
        assert!(mission_start_blocker(plane, 2, true, 0xa7, true).is_none());
        let px4 = k(Firmware::Px4, VehicleClass::Copter);
        assert!(mission_start_blocker(px4, 2, true, 0, false).is_none());
        // But PX4 arms with no mission on board and refuses the mode after.
        assert!(matches!(
            mission_start_blocker(px4, MISSION_STATE_NO_MISSION, true, ready, true),
            Some(crate::Error::NoMission)
        ));
    }

    #[test]
    fn arms_for_a_mission_in_a_mode_that_allows_it() {
        for (class, refused, to, fine) in [
            (
                VehicleClass::Copter,
                &["AUTO", "RTL", "SMART_RTL", "LAND"][..],
                "GUIDED",
                &["STABILIZE", "LOITER", "GUIDED"][..],
            ),
            (
                VehicleClass::Plane,
                &["RTL", "QRTL", "QLAND"],
                "FBWA",
                &["AUTO", "MANUAL"],
            ),
            (
                VehicleClass::Rover,
                &["RTL", "SMART_RTL"],
                "HOLD",
                &["AUTO", "MANUAL"],
            ),
        ] {
            let ap = kind(AP, class, Vtol::Unknown);
            assert!(ap.mode(to).is_some());
            for m in refused {
                assert!(ap.mode(m).is_some(), "{m}");
                assert_eq!(mode_to_arm_in(ap, m), Some(to), "{m}");
            }
            for m in fine {
                assert_eq!(mode_to_arm_in(ap, m), None, "{m}");
            }
        }
        let quadplane = kind(AP, VehicleClass::Plane, Vtol::Yes);
        assert_eq!(mode_to_arm_in(quadplane, "QRTL"), Some("GUIDED"));
        let px4 = kind(Firmware::Px4, VehicleClass::Copter, Vtol::No);
        assert_eq!(mode_to_arm_in(px4, "RTL"), None);
    }

    #[test]
    fn a_plane_left_in_takeoff_mode_enters_it_again() {
        // Disarmed in TAKEOFF after a flight: another mode first, one a plane has.
        assert_eq!(mode_before_plane_takeoff(false, "TAKEOFF"), Some("FBWA"));
        assert_eq!(mode_before_plane_takeoff(false, "takeoff"), Some("FBWA"));
        let plane = kind(AP, VehicleClass::Plane, Vtol::No);
        assert!(plane.mode("FBWA").is_some());
        // Any other mode: TAKEOFF is entered by the takeoff itself.
        for m in ["MANUAL", "FBWA", "RTL", "AUTO", "LOITER"] {
            assert_eq!(mode_before_plane_takeoff(false, m), None, "{m}");
        }
        // Armed: it is already taking off or flying, nothing is changed under it.
        assert_eq!(mode_before_plane_takeoff(true, "TAKEOFF"), None);
    }

    #[test]
    fn compassmot_is_arducopter_only() {
        let k = |firmware, class, vtol| Kind {
            firmware,
            class,
            vtol,
            flavor: Flavor::Stock,
            heli: false,
        };
        assert!(compassmot_supported(k(
            Firmware::ArduPilot,
            VehicleClass::Copter,
            Vtol::No
        )));
        assert!(!compassmot_supported(k(
            Firmware::ArduPilot,
            VehicleClass::Plane,
            Vtol::Yes
        )));
        assert!(!compassmot_supported(k(
            Firmware::ArduPilot,
            VehicleClass::Rover,
            Vtol::No
        )));
        assert!(!compassmot_supported(k(
            Firmware::Px4,
            VehicleClass::Copter,
            Vtol::No
        )));
        assert!(!compassmot_supported(k(
            Firmware::Generic,
            VehicleClass::Copter,
            Vtol::No
        )));
    }

    #[test]
    fn orbit_per_vehicle() {
        let k = |firmware, class, vtol| Kind {
            firmware,
            class,
            vtol,
            flavor: Flavor::Stock,
            heli: false,
        };
        let o = orbit_method(k(Firmware::ArduPilot, VehicleClass::Plane, Vtol::Yes)).unwrap();
        assert_eq!(
            (o.method, o.mode, o.speed),
            (OrbitMethod::Reposition, "GUIDED", false)
        );
        let o = orbit_method(k(Firmware::Px4, VehicleClass::Copter, Vtol::No)).unwrap();
        assert_eq!((o.method, o.mode), (OrbitMethod::DoOrbit, "ORBIT"));
        let o = orbit_method(k(Firmware::Px4, VehicleClass::Plane, Vtol::No)).unwrap();
        assert_eq!(
            (o.method, o.mode, o.speed),
            (OrbitMethod::DoOrbit, "HOLD", false)
        );
        // An ArduPilot helicopter flies ArduCopter's modes: no orbit either.
        let heli = Kind {
            heli: true,
            ..k(Firmware::ArduPilot, VehicleClass::Copter, Vtol::No)
        };
        assert!(orbit_method(heli).is_none());
        for (fw, class, vtol) in [
            (Firmware::ArduPilot, VehicleClass::Copter, Vtol::No),
            (Firmware::Px4, VehicleClass::Plane, Vtol::Yes),
            (Firmware::ArduPilot, VehicleClass::Rover, Vtol::No),
            (Firmware::ArduPilot, VehicleClass::Boat, Vtol::No),
            (Firmware::ArduPilot, VehicleClass::Sub, Vtol::No),
            (Firmware::Generic, VehicleClass::Copter, Vtol::No),
        ] {
            assert!(
                orbit_method(k(fw, class, vtol)).is_none(),
                "{fw:?} {class:?}"
            );
        }
    }

    #[test]
    fn px4_vtol_orbits_as_it_flies() {
        let vtol = kind(Firmware::Px4, VehicleClass::Plane, Vtol::Yes);
        assert!(vtol.commands().vtol_transition);
        let o = orbit_method_now(vtol, VTOL_HOVER).unwrap();
        assert_eq!(
            (o.method, o.mode, o.speed),
            (OrbitMethod::DoOrbit, "ORBIT", true)
        );
        let o = orbit_method_now(vtol, VTOL_FORWARD).unwrap();
        assert_eq!(
            (o.method, o.mode, o.speed),
            (OrbitMethod::DoOrbit, "HOLD", false)
        );
        // In between, or not heard yet.
        for s in [0, 1, 2] {
            assert!(orbit_method_now(vtol, s).is_none());
        }
        // Anything else orbits its one way, whatever it reports.
        for (fw, class, v) in [
            (Firmware::Px4, VehicleClass::Copter, Vtol::No),
            (Firmware::Px4, VehicleClass::Plane, Vtol::No),
            (Firmware::ArduPilot, VehicleClass::Plane, Vtol::Yes),
        ] {
            let k = kind(fw, class, v);
            assert!(!k.commands().vtol_transition);
            assert!(orbit_method(k).is_some());
            assert_eq!(orbit_method_now(k, VTOL_FORWARD), orbit_method(k));
        }
    }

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

    // ------------------------------------------------------------------
    // Per-vehicle safety: a button must never mean something else on
    // another kind of vehicle.

    const AP: Firmware = Firmware::ArduPilot;
    const CLASSES: [VehicleClass; 6] = [
        VehicleClass::Copter,
        VehicleClass::Plane,
        VehicleClass::Rover,
        VehicleClass::Boat,
        VehicleClass::Sub,
        VehicleClass::Other,
    ];
    const VTOLS: [Vtol; 3] = [Vtol::Yes, Vtol::No, Vtol::Unknown];

    fn kind(fw: Firmware, class: VehicleClass, vtol: Vtol) -> Kind {
        Kind {
            firmware: fw,
            class,
            vtol,
            flavor: Flavor::Stock,
            heli: false,
        }
    }

    /// The enums in ArduPilot master (ArduCopter/ArduPlane/Rover/ArduSub
    /// mode.h, Dec 2026). Each table must give exactly these numbers.
    #[test]
    fn mode_numbers_match_ardupilot() {
        let golden: &[(VehicleClass, &[(&str, u32)])] = &[
            (
                VehicleClass::Copter,
                &[
                    ("STABILIZE", 0),
                    ("ACRO", 1),
                    ("ALT_HOLD", 2),
                    ("AUTO", 3),
                    ("GUIDED", 4),
                    ("LOITER", 5),
                    ("RTL", 6),
                    ("CIRCLE", 7),
                    ("LAND", 9),
                    ("DRIFT", 11),
                    ("SPORT", 13),
                    ("FLIP", 14),
                    ("AUTOTUNE", 15),
                    ("POSHOLD", 16),
                    ("BRAKE", 17),
                    ("THROW", 18),
                    ("AVOID_ADSB", 19),
                    ("GUIDED_NOGPS", 20),
                    ("SMART_RTL", 21),
                    ("FLOWHOLD", 22),
                    ("FOLLOW", 23),
                    ("ZIGZAG", 24),
                    ("SYSTEMID", 25),
                    ("AUTOROTATE", 26),
                    ("AUTO_RTL", 27),
                ],
            ),
            (
                VehicleClass::Plane,
                &[
                    ("MANUAL", 0),
                    ("CIRCLE", 1),
                    ("STABILIZE", 2),
                    ("TRAINING", 3),
                    ("ACRO", 4),
                    ("FBWA", 5),
                    ("FBWB", 6),
                    ("CRUISE", 7),
                    ("AUTOTUNE", 8),
                    ("AUTO", 10),
                    ("RTL", 11),
                    ("LOITER", 12),
                    ("TAKEOFF", 13),
                    ("AVOID_ADSB", 14),
                    ("GUIDED", 15),
                    ("QSTABILIZE", 17),
                    ("QHOVER", 18),
                    ("QLOITER", 19),
                    ("QLAND", 20),
                    ("QRTL", 21),
                    ("QAUTOTUNE", 22),
                    ("QACRO", 23),
                    ("THERMAL", 24),
                    ("LOITER_ALT_QLAND", 25),
                ],
            ),
            (
                VehicleClass::Rover,
                &[
                    ("MANUAL", 0),
                    ("ACRO", 1),
                    ("STEERING", 3),
                    ("HOLD", 4),
                    ("LOITER", 5),
                    ("FOLLOW", 6),
                    ("SIMPLE", 7),
                    ("DOCK", 8),
                    ("CIRCLE", 9),
                    ("AUTO", 10),
                    ("RTL", 11),
                    ("SMART_RTL", 12),
                    ("GUIDED", 15),
                ],
            ),
            (
                VehicleClass::Sub,
                &[
                    ("STABILIZE", 0),
                    ("ACRO", 1),
                    ("ALT_HOLD", 2),
                    ("AUTO", 3),
                    ("GUIDED", 4),
                    ("CIRCLE", 7),
                    ("SURFACE", 9),
                    ("POSHOLD", 16),
                    ("MANUAL", 19),
                    ("MOTOR_DETECT", 20),
                    ("SURFTRAK", 21),
                ],
            ),
        ];
        for (class, want) in golden {
            let got: Vec<(&str, u32)> = modes(AP, *class)
                .iter()
                .map(|m| (m.name, m.custom_mode))
                .collect();
            assert_eq!(&got, want, "{class:?}");
        }
        // Boats run Rover.
        assert_eq!(
            modes(AP, VehicleClass::Boat),
            modes(AP, VehicleClass::Rover)
        );
    }

    #[test]
    fn ardupilot_modes_that_are_shown_but_not_offered() {
        for (class, number, name) in [
            (VehicleClass::Copter, 28, "TURTLE"),
            (VehicleClass::Plane, 16, "INITIALISING"),
            (VehicleClass::Plane, 26, "AUTOLAND"),
            (VehicleClass::Plane, 27, "GLIDE"),
            (VehicleClass::Rover, 16, "INITIALISING"),
            (VehicleClass::Boat, 16, "INITIALISING"),
        ] {
            assert_eq!(mode_name(AP, class, number), name, "{class:?}");
            assert!(mode_by_name(AP, class, name).is_none(), "{class:?} {name}");
        }
        assert_eq!(mode_name(AP, VehicleClass::Sub, 16), "POSHOLD");
        assert_eq!(mode_name(AP, VehicleClass::Copter, 16), "POSHOLD");
        assert_eq!(mode_name(AP, VehicleClass::Copter, 26), "AUTOROTATE");
    }

    /// The bug this guards against: Copter RTL is 6, which is FBWB on a plane.
    #[test]
    fn same_button_different_number_per_vehicle() {
        let rtl = |c| {
            let k = kind(AP, c, Vtol::No);
            k.mode(k.commands().rtl.unwrap()).unwrap().custom_mode
        };
        assert_eq!(rtl(VehicleClass::Copter), 6);
        assert_eq!(rtl(VehicleClass::Plane), 11);
        assert_eq!(rtl(VehicleClass::Rover), 11);
        assert_eq!(rtl(VehicleClass::Boat), 11);
        assert_eq!(rtl(VehicleClass::Sub), 9); // SURFACE
        assert_eq!(mode_name(AP, VehicleClass::Plane, 6), "FBWB");
    }

    #[test]
    fn unknown_vehicles_get_nothing() {
        // No default table: a vehicle we can't identify can't be commanded.
        for class in CLASSES {
            for vtol in VTOLS {
                let k = kind(Firmware::Generic, class, vtol);
                assert!(!k.supported());
                assert!(k.modes().is_empty());
                let c = k.commands();
                assert!(!c.supported);
                assert_eq!(
                    (c.rtl, c.land, c.hold, c.mission, c.takeoff),
                    (None, None, None, None, None)
                );
                assert!(!c.aux_functions);
            }
        }
        for fw in [Firmware::ArduPilot, Firmware::Px4] {
            let k = kind(fw, VehicleClass::Other, Vtol::No);
            assert!(!k.supported());
            assert!(k.modes().is_empty());
            assert!(k.mode("RTL").is_none());
            assert_eq!(k.commands().rtl, None);
        }
        assert!(!Kind::UNKNOWN.supported());
        // A blimp or an antenna tracker running ArduPilot is not a copter.
        assert_eq!(
            VehicleClass::from_mav_type(MavType::MAV_TYPE_AIRSHIP),
            VehicleClass::Other
        );
        assert_eq!(
            VehicleClass::from_mav_type(MavType::MAV_TYPE_ANTENNA_TRACKER),
            VehicleClass::Other
        );
        assert_eq!(
            VehicleClass::from_mav_type(MavType::MAV_TYPE_GENERIC),
            VehicleClass::Other
        );
    }

    /// Every mode a generic button picks exists in that vehicle's own table,
    /// and every mode in a table round-trips to the same name.
    #[test]
    fn every_command_resolves_in_the_vehicles_own_table() {
        for fw in [Firmware::ArduPilot, Firmware::Px4] {
            for class in CLASSES {
                for vtol in VTOLS {
                    let k = kind(fw, class, vtol);
                    let c = k.commands();
                    let mut named: Vec<&str> =
                        [c.rtl, c.hold, c.mission].into_iter().flatten().collect();
                    if let Some(Land::Mode(m)) = c.land {
                        named.push(m);
                    }
                    if c.takeoff == Some(Takeoff::GuidedNavTakeoff) {
                        named.push("GUIDED");
                    }
                    if c.takeoff == Some(Takeoff::PlaneTakeoffMode) {
                        named.push("TAKEOFF");
                    }
                    for name in named {
                        let m = k
                            .mode(name)
                            .unwrap_or_else(|| panic!("{k:?}: {name} missing"));
                        assert_eq!(mode_name(fw, class, m.custom_mode), m.name, "{k:?}");
                    }
                    for m in k.modes() {
                        assert_eq!(mode_name(fw, class, m.custom_mode), m.name, "{k:?}");
                        let (_, p2, p3) = set_mode_params(fw, m.custom_mode);
                        if fw == Firmware::Px4 {
                            assert_eq!(px4_mode(p2 as u32, p3 as u32), m.custom_mode);
                        } else {
                            assert_eq!(p2 as u32, m.custom_mode);
                        }
                    }
                    // Names are unique per table, so lookup by name is unambiguous.
                    let mut names: Vec<_> = k.modes().iter().map(|m| m.name).collect();
                    names.sort();
                    names.dedup();
                    assert_eq!(names.len(), k.modes().len(), "{k:?}");
                }
            }
        }
    }

    #[test]
    fn land_and_takeoff_per_vehicle() {
        use VehicleClass::*;
        let c = |fw, class, vtol| kind(fw, class, vtol).commands();
        // Copter: LAND, guided takeoff.
        assert_eq!(c(AP, Copter, Vtol::No).land, Some(Land::Mode("LAND")));
        assert_eq!(
            c(AP, Copter, Vtol::No).takeoff,
            Some(Takeoff::GuidedNavTakeoff)
        );
        // QuadPlane: QLAND, guided takeoff.
        assert_eq!(c(AP, Plane, Vtol::Yes).land, Some(Land::Mode("QLAND")));
        assert_eq!(
            c(AP, Plane, Vtol::Yes).takeoff,
            Some(Takeoff::GuidedNavTakeoff)
        );
        // Fixed-wing ArduPlane: the landing sequence; takeoff through
        // TAKEOFF mode (ArduPlane refuses NAV_TAKEOFF without Q).
        assert_eq!(c(AP, Plane, Vtol::No).land, Some(Land::LandStart));
        assert_eq!(
            c(AP, Plane, Vtol::No).takeoff,
            Some(Takeoff::PlaneTakeoffMode)
        );
        // Not known yet: neither.
        assert_eq!(c(AP, Plane, Vtol::Unknown).land, None);
        assert_eq!(c(AP, Plane, Vtol::Unknown).takeoff, None);
        // Ground and water: stop, never take off.
        for class in [Rover, Boat] {
            assert_eq!(c(AP, class, Vtol::No).land, Some(Land::Mode("HOLD")));
            assert_eq!(c(AP, class, Vtol::No).takeoff, None);
            assert_eq!(c(Firmware::Px4, class, Vtol::No).takeoff, None);
            assert_eq!(c(Firmware::Px4, class, Vtol::No).land, None);
        }
        assert!(!c(Firmware::Px4, Sub, Vtol::No).supported);
        assert_eq!(c(AP, Sub, Vtol::No).land, Some(Land::Mode("SURFACE")));
        assert_eq!(c(AP, Sub, Vtol::No).takeoff, None);
        // PX4 aircraft.
        assert_eq!(
            c(Firmware::Px4, Copter, Vtol::No).land,
            Some(Land::Mode("LAND"))
        );
        assert_eq!(
            c(Firmware::Px4, Copter, Vtol::No).takeoff,
            Some(Takeoff::Px4NavTakeoff)
        );
        assert_eq!(
            c(Firmware::Px4, Plane, Vtol::Yes).takeoff,
            Some(Takeoff::Px4NavTakeoff)
        );
    }

    #[test]
    fn quadplane_detection() {
        use MavType::*;
        let fw = MAV_TYPE_FIXED_WING as u32;
        // ArduPilot reports a plain QuadPlane as fixed wing: Q_ENABLE decides.
        assert_eq!(Vtol::detect(AP, fw, None), Vtol::Unknown);
        assert_eq!(Vtol::detect(AP, fw, Some(0.0)), Vtol::No);
        assert_eq!(Vtol::detect(AP, fw, Some(1.0)), Vtol::Yes);
        // Tiltrotors and tailsitters say so in the heartbeat.
        for t in [
            MAV_TYPE_VTOL_TILTROTOR,
            MAV_TYPE_VTOL_TAILSITTER_QUADROTOR,
            MAV_TYPE_VTOL_TAILSITTER_DUOROTOR,
        ] {
            assert_eq!(Vtol::detect(AP, t as u32, None), Vtol::Yes);
            assert_eq!(VehicleClass::from_mav_type(t), VehicleClass::Plane);
        }
        assert_eq!(Vtol::detect(Firmware::Px4, fw, None), Vtol::No);
        assert_eq!(Vtol::detect(AP, MAV_TYPE_QUADROTOR as u32, None), Vtol::No);
        // A plane known not to hover offers no Q modes; unknown keeps them
        // (ArduPlane refuses them itself without Q_ENABLE).
        let plain = kind(AP, VehicleClass::Plane, Vtol::No);
        assert!(plain.mode("QLAND").is_none());
        assert!(plain.mode("QRTL").is_none());
        assert!(plain.mode("LOITER_ALT_QLAND").is_none());
        assert!(plain.mode("RTL").is_some());
        assert!(kind(AP, VehicleClass::Plane, Vtol::Unknown)
            .mode("QLAND")
            .is_some());
        assert!(kind(AP, VehicleClass::Plane, Vtol::Yes)
            .mode("QLAND")
            .is_some());
    }

    #[test]
    fn peripherals_never_decide_the_vehicle_type() {
        use MavAutopilot::*;
        use MavType::*;
        assert!(is_vehicle_heartbeat(
            MAV_AUTOPILOT_ARDUPILOTMEGA,
            MAV_TYPE_FIXED_WING
        ));
        assert!(is_vehicle_heartbeat(MAV_AUTOPILOT_PX4, MAV_TYPE_QUADROTOR));
        for t in [
            MAV_TYPE_GIMBAL,
            MAV_TYPE_CAMERA,
            MAV_TYPE_ONBOARD_CONTROLLER,
            MAV_TYPE_ADSB,
            MAV_TYPE_GCS,
            MAV_TYPE_ODID,
            MAV_TYPE_BATTERY,
        ] {
            assert!(
                !is_vehicle_heartbeat(MAV_AUTOPILOT_ARDUPILOTMEGA, t),
                "{t:?}"
            );
        }
        assert!(!is_vehicle_heartbeat(
            MAV_AUTOPILOT_INVALID,
            MAV_TYPE_QUADROTOR
        ));
    }

    #[test]
    fn only_safe_commands_go_out_before_the_type_is_known() {
        assert!(safe_without_kind(MavCmd::MAV_CMD_COMPONENT_ARM_DISARM, 0.0));
        assert!(!safe_without_kind(
            MavCmd::MAV_CMD_COMPONENT_ARM_DISARM,
            1.0
        ));
        assert!(safe_without_kind(MavCmd::MAV_CMD_REQUEST_MESSAGE, 0.0));
        for c in [
            MavCmd::MAV_CMD_DO_SET_MODE,
            MavCmd::MAV_CMD_NAV_TAKEOFF,
            MavCmd::MAV_CMD_DO_SET_SERVO,
            MavCmd::MAV_CMD_DO_SET_RELAY,
            MavCmd::MAV_CMD_DO_AUX_FUNCTION,
            MavCmd::MAV_CMD_DO_MOTOR_TEST,
            MavCmd::MAV_CMD_DO_REPOSITION,
            MavCmd::MAV_CMD_DO_LAND_START,
        ] {
            assert!(!safe_without_kind(c, 0.0), "{c:?}");
        }
    }

    #[test]
    fn go_around_only_on_arduplane() {
        assert!(go_around(kind(AP, VehicleClass::Plane, Vtol::No)));
        assert!(go_around(kind(AP, VehicleClass::Plane, Vtol::Yes)));
        assert!(go_around(kind(AP, VehicleClass::Plane, Vtol::Unknown)));
        assert!(!go_around(kind(AP, VehicleClass::Copter, Vtol::No)));
        assert!(!go_around(kind(AP, VehicleClass::Rover, Vtol::No)));
        assert!(!go_around(kind(
            Firmware::Px4,
            VehicleClass::Plane,
            Vtol::No
        )));
        assert!(
            !kind(AP, VehicleClass::Copter, Vtol::No)
                .commands()
                .go_around
        );
    }

    #[test]
    fn a_type_change_is_noticed() {
        let copter = kind(AP, VehicleClass::Copter, Vtol::No);
        let plane = kind(AP, VehicleClass::Plane, Vtol::No);
        assert!(!same_vehicle(plane, copter));
        let ap_copter = |t: MavType| Kind::new(AP, VehicleClass::Copter, t as u32, None);
        assert!(!same_vehicle(
            ap_copter(MavType::MAV_TYPE_HELICOPTER),
            ap_copter(MavType::MAV_TYPE_QUADROTOR)
        ));
        assert!(!same_vehicle(
            kind(Firmware::Px4, VehicleClass::Copter, Vtol::No),
            copter
        ));
        // Parameters arriving (VTOL unknown -> known) is the same vehicle.
        assert!(same_vehicle(
            kind(AP, VehicleClass::Plane, Vtol::Yes),
            kind(AP, VehicleClass::Plane, Vtol::Unknown)
        ));
        assert!(!same_vehicle(
            kind(AP, VehicleClass::Plane, Vtol::Yes),
            plane
        ));
    }

    #[test]
    fn only_px4_moves_in_its_hold_mode() {
        let px4 = kind(Firmware::Px4, VehicleClass::Copter, Vtol::No);
        assert!(px4.commands().holds_in_hold);
        let acfly = Kind {
            flavor: Flavor::Acfly,
            ..px4
        };
        assert!(!acfly.commands().holds_in_hold);
        let copter = kind(Firmware::ArduPilot, VehicleClass::Copter, Vtol::No);
        assert!(!copter.commands().holds_in_hold);
    }

    #[test]
    fn pause_per_vehicle() {
        let copter = kind(Firmware::ArduPilot, VehicleClass::Copter, Vtol::No);
        assert_eq!(pause_method(copter, "AUTO"), Some(Pause::Command));
        assert_eq!(pause_method(copter, "GUIDED"), Some(Pause::Command));
        assert_eq!(
            pause_method(copter, "LOITER"),
            Some(Pause::HoldMode { resumable: false })
        );
        // ArduPlane and Rover don't pause in place: Loiter/Hold, and Continue
        // goes back to Auto.
        for class in [VehicleClass::Plane, VehicleClass::Rover] {
            let k = kind(Firmware::ArduPilot, class, Vtol::No);
            assert_eq!(
                pause_method(k, "AUTO"),
                Some(Pause::HoldMode { resumable: true })
            );
            assert_eq!(
                pause_method(k, "GUIDED"),
                Some(Pause::HoldMode { resumable: false })
            );
        }
        let px4 = kind(Firmware::Px4, VehicleClass::Copter, Vtol::No);
        assert_eq!(
            pause_method(px4, "MISSION"),
            Some(Pause::HoldMode { resumable: true })
        );
        assert!(pause_command_modes(px4).is_empty());
        // Nothing for vehicles we can't command.
        let gen = kind(Firmware::Generic, VehicleClass::Copter, Vtol::No);
        assert_eq!(pause_method(gen, "AUTO"), None);
        assert_eq!(
            pause_method(kind(Firmware::Px4, VehicleClass::Sub, Vtol::No), "MISSION"),
            None
        );
    }

    #[test]
    fn change_altitude_only_for_flying_vehicles() {
        for (fw, class, yes) in [
            (Firmware::ArduPilot, VehicleClass::Copter, true),
            (Firmware::ArduPilot, VehicleClass::Plane, true),
            (Firmware::Px4, VehicleClass::Copter, true),
            (Firmware::Px4, VehicleClass::Plane, true),
            (Firmware::ArduPilot, VehicleClass::Rover, false),
            (Firmware::ArduPilot, VehicleClass::Boat, false),
            (Firmware::ArduPilot, VehicleClass::Sub, false),
            (Firmware::Generic, VehicleClass::Copter, false),
        ] {
            assert_eq!(
                changes_altitude(kind(fw, class, Vtol::No)),
                yes,
                "{fw:?} {class:?}"
            );
        }
    }

    #[test]
    fn loiter_radius_only_on_planes() {
        let ap = loiter_radius(kind(Firmware::ArduPilot, VehicleClass::Plane, Vtol::No)).unwrap();
        assert_eq!(ap.param, "WP_LOITER_RAD");
        assert!(ap.direction);
        assert!(ap.hover_modes.is_empty());
        let q = loiter_radius(kind(Firmware::ArduPilot, VehicleClass::Plane, Vtol::Yes)).unwrap();
        // Every Q mode in ArduPlane's table, and nothing else.
        let table: Vec<&str> = PLANE
            .iter()
            .map(|m| m.name)
            .filter(|n| n.starts_with('Q') || *n == "LOITER_ALT_QLAND")
            .collect();
        let mut want = q.hover_modes.to_vec();
        want.sort();
        let mut got = table.clone();
        got.sort();
        assert_eq!(want, got);
        let px4 = loiter_radius(kind(Firmware::Px4, VehicleClass::Plane, Vtol::Yes)).unwrap();
        assert_eq!(
            (px4.param, px4.min, px4.max, px4.direction),
            ("NAV_LOITER_RAD", 25, 1000, false)
        );
        for (fw, class) in [
            (Firmware::ArduPilot, VehicleClass::Copter),
            (Firmware::ArduPilot, VehicleClass::Rover),
            (Firmware::ArduPilot, VehicleClass::Sub),
            (Firmware::Px4, VehicleClass::Copter),
            (Firmware::Generic, VehicleClass::Plane),
        ] {
            assert_eq!(
                loiter_radius(kind(fw, class, Vtol::No)),
                None,
                "{fw:?} {class:?}"
            );
        }
    }

    /// Change speed: planes set airspeed, everything that cruises over the
    /// ground sets ground speed, the rest (ArduSub, unknown) get nothing.
    #[test]
    fn change_speed_type_per_vehicle() {
        use VehicleClass::*;
        for fw in [Firmware::ArduPilot, Firmware::Px4] {
            for vtol in VTOLS {
                assert_eq!(speed_type(kind(fw, Plane, vtol)), Some(SpeedType::Air));
            }
            for class in [Copter, Rover, Boat] {
                if supported(fw, class) {
                    assert_eq!(
                        speed_type(kind(fw, class, Vtol::No)),
                        Some(SpeedType::Ground)
                    );
                }
            }
        }
        assert_eq!(speed_type(kind(Firmware::ArduPilot, Sub, Vtol::No)), None);
        assert_eq!(speed_type(kind(Firmware::Generic, Copter, Vtol::No)), None);
        assert_eq!(speed_type(Kind::UNKNOWN), None);
        // Every mode named is in that vehicle's own table.
        for class in [Copter, Plane, Rover, Boat] {
            let k = kind(Firmware::ArduPilot, class, Vtol::No);
            assert!(!speed_modes(k).is_empty());
            for m in speed_modes(k) {
                assert!(k.mode(m).is_some(), "{class:?} {m}");
            }
        }
        assert!(speed_modes(kind(Firmware::Px4, Copter, Vtol::No)).is_empty());
        assert_eq!(SpeedType::Air.param(), 0.0);
        assert_eq!(SpeedType::Ground.param(), 1.0);
    }

    /// The UI previews fleet commands from `Commands`; its tests use this
    /// file, written from the core's own tables. Regenerate with
    /// `UPDATE_FIXTURES=1 cargo test -p mavcraft-core vehicle_commands_fixture`.
    #[test]
    fn vehicle_commands_fixture() {
        let mut rows = Vec::new();
        for fw in [Firmware::ArduPilot, Firmware::Px4, Firmware::Generic] {
            for class in CLASSES {
                for vtol in VTOLS {
                    if vtol != Vtol::No && class != VehicleClass::Plane {
                        continue;
                    }
                    let k = kind(fw, class, vtol);
                    rows.push(serde_json::json!({
                        "firmware": fw,
                        "class": class,
                        "vtol": vtol,
                        "commands": k.commands(),
                        "modes": k.modes().iter().map(|m| m.name).collect::<Vec<_>>(),
                    }));
                }
            }
        }
        let text = serde_json::to_string_pretty(&rows).unwrap() + "\n";
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../app/src/lib/vehicleCommands.fixture.json"
        );
        if std::env::var("UPDATE_FIXTURES").is_ok() {
            std::fs::write(path, &text).unwrap();
        }
        let on_disk = std::fs::read_to_string(path).unwrap_or_default();
        assert_eq!(
            on_disk, text,
            "run with UPDATE_FIXTURES=1 to refresh the UI fixture"
        );
    }

    #[test]
    fn modes_that_wait_for_arming() {
        let plane = kind(Firmware::ArduPilot, VehicleClass::Plane, Vtol::No);
        assert_eq!(plane.commands().takeoff_mode, Some("TAKEOFF"));
        assert_eq!(waits_for_arming(plane, "TAKEOFF"), Some("takeoff"));
        assert_eq!(waits_for_arming(plane, "AUTO"), Some("mission"));
        assert_eq!(waits_for_arming(plane, "LOITER"), None);
        let copter = kind(Firmware::ArduPilot, VehicleClass::Copter, Vtol::No);
        assert_eq!(copter.commands().takeoff_mode, None);
        assert_eq!(waits_for_arming(copter, "AUTO"), Some("mission"));
        assert_eq!(waits_for_arming(copter, "GUIDED"), None);
        let px4 = kind(Firmware::Px4, VehicleClass::Copter, Vtol::No);
        assert_eq!(waits_for_arming(px4, "TAKEOFF"), Some("takeoff"));
        assert_eq!(waits_for_arming(px4, "MISSION"), Some("mission"));
        // Never for a vehicle we don't command.
        let generic = kind(Firmware::Generic, VehicleClass::Copter, Vtol::No);
        assert_eq!(waits_for_arming(generic, "AUTO"), None);
        let rover = kind(Firmware::ArduPilot, VehicleClass::Rover, Vtol::No);
        assert_eq!(rover.commands().takeoff_mode, None);
    }

    /// Checked on simulated vehicles (ArduPilot 4.6.2, PX4 1.18): what each
    /// refuses, or accepts and then can't fly, isn't offered.
    #[test]
    fn modes_a_vehicle_cant_fly_are_not_offered() {
        let missing = |k: Kind, names: &[&str]| {
            for n in names {
                assert!(k.mode(n).is_none(), "{k:?} offers {n}");
                assert!(!k.modes().iter().any(|m| m.name == *n), "{k:?} lists {n}");
            }
        };
        let offered = |k: Kind, names: &[&str]| {
            for n in names {
                assert!(k.mode(n).is_some(), "{k:?} lacks {n}");
            }
        };
        let copter = VehicleClass::Copter;
        let quad = Kind::new(AP, copter, MavType::MAV_TYPE_QUADROTOR as u32, None);
        missing(quad, &["AUTOROTATE"]);
        offered(quad, &["THROW", "FLIP", "SPORT"]);
        let heli = Kind::new(AP, copter, MavType::MAV_TYPE_HELICOPTER as u32, None);
        missing(heli, &["THROW", "FLIP", "SPORT"]);
        offered(heli, &["AUTOROTATE", "STABILIZE", "AUTO"]);
        // What it reports is still named.
        assert_eq!(mode_name(AP, copter, 26), "AUTOROTATE");

        // Orbit and VTOL Takeoff are started by commands, on every PX4.
        for class in CLASSES {
            for vtol in VTOLS {
                missing(kind(Firmware::Px4, class, vtol), &["ORBIT", "VTOL_TAKEOFF"]);
            }
        }
        let hovering = ["FOLLOW_TARGET", "PRECLAND"];
        let px4 = |class, vtol| kind(Firmware::Px4, class, vtol);
        offered(px4(copter, Vtol::No), &hovering);
        // A VTOL too: it may be flying forward.
        for vtol in VTOLS {
            missing(px4(VehicleClass::Plane, vtol), &hovering);
        }
        offered(
            px4(VehicleClass::Plane, Vtol::No),
            &["TAKEOFF", "LAND", "HOLD"],
        );
        let rover = px4(VehicleClass::Rover, Vtol::No);
        missing(
            rover,
            &["TAKEOFF", "LAND", "ALTCTL", "PRECLAND", "FOLLOW_TARGET"],
        );
        offered(
            rover,
            &["MANUAL", "POSCTL", "HOLD", "MISSION", "RTL", "OFFBOARD"],
        );
        assert_eq!(rover.commands().takeoff_mode, None);
    }

    #[test]
    fn acfly_modes() {
        let px4 = Kind::new(Firmware::Px4, VehicleClass::Copter, 2, None);
        let acfly = px4.with_flavor(Flavor::Acfly);
        // Its POSCTL sub mode 2 is avoidance, not PX4's slow position mode.
        let avoid = px4_mode(PX4_POSCTL, ACFLY_POSCTL_AVOID);
        assert_eq!(
            mode_name(Firmware::Px4, VehicleClass::Copter, avoid),
            "POSCTL_SLOW"
        );
        assert_eq!(
            mode_name_in(Firmware::Px4, VehicleClass::Copter, Flavor::Acfly, avoid),
            "POSCTL_AVOID"
        );
        // DF3's heartbeat: custom_mode 0x30000 is POSCTL either way.
        assert_eq!(
            mode_name_in(Firmware::Px4, VehicleClass::Copter, Flavor::Acfly, 196_608),
            "POSCTL"
        );
        for name in ["ACRO", "ORBIT", "TAKEOFF", "FOLLOW_TARGET", "POSCTL_SLOW"] {
            assert!(acfly.mode(name).is_none(), "{name}");
        }
        for name in [
            "HEADLESS",
            "CIRCLE",
            "RATTITUDE",
            "HOLD",
            "MISSION",
            "RTL",
            "LAND",
        ] {
            assert!(acfly.mode(name).is_some(), "{name}");
        }
        // Reported, never offered.
        assert_eq!(
            mode_name_in(
                Firmware::Px4,
                VehicleClass::Copter,
                Flavor::Acfly,
                px4_mode(PX4_AUTO, PX4_AUTO_TAKEOFF)
            ),
            "TAKEOFF"
        );
        // The generic buttons still work: they use modes ACFLY has.
        let c = acfly.commands();
        assert_eq!(c.rtl, Some("RTL"));
        assert_eq!(c.hold, Some("HOLD"));
        assert_eq!(c.mission, Some("MISSION"));
        assert!(orbit_method(acfly).is_none());
        // Every offered mode encodes the way ACFLY decodes DO_SET_MODE.
        for m in acfly.modes() {
            let (p1, main, sub) = set_mode_params(Firmware::Px4, m.custom_mode);
            assert_eq!(p1, 1.0);
            assert_eq!(px4_mode(main as u32, sub as u32), m.custom_mode);
        }
    }

    #[test]
    fn acfly_detection() {
        assert_eq!(
            Flavor::from_status_text("Welcome to ACFLY!"),
            Some(Flavor::Acfly)
        );
        assert_eq!(Flavor::from_status_text("PreArm: GPS 1: Bad fix"), None);
        assert_eq!(Flavor::from_param_name("Sf_SfRtMode"), Some(Flavor::Acfly));
        assert_eq!(Flavor::from_param_name("COM_RC_LOSS_T"), None);
        // Only a PX4 heartbeat can be ACFLY.
        assert_eq!(
            Flavor::Acfly.for_firmware(Firmware::ArduPilot),
            Flavor::Stock
        );
        let ap = Kind::new(Firmware::ArduPilot, VehicleClass::Copter, 2, None);
        assert_eq!(ap.with_flavor(Flavor::Acfly).flavor, Flavor::Stock);
    }
}
