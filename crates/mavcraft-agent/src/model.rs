//! What the agent layer knows about one vehicle: a snapshot taken from the
//! core's fleet list, plus its fingerprint (what decides which commands mean
//! what on it).

use mavcraft_core::autopilot::{Commands, Firmware, Flavor, VehicleClass, Vtol};
use mavcraft_core::fleet::LinkHealth;
use serde::Serialize;

/// Everything that decides what a command means on a vehicle. Two vehicles
/// with the same fingerprint get the same recipes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Fingerprint {
    pub firmware: Firmware,
    pub flavor: Flavor,
    pub class: VehicleClass,
    /// Whether a plane hovers (QuadPlane). Unknown until the vehicle says.
    pub vtol: Vtol,
    /// HEARTBEAT MAV_TYPE (quad, hexa, heli...).
    pub mav_type: u32,
    /// Firmware version from AUTOPILOT_VERSION ("4.6.2"), once it answered.
    pub version: Option<String>,
    /// Release type: 255 official, 192 rc, 128 beta, 64 alpha, 0 dev.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release: Option<u8>,
}

impl Fingerprint {
    /// (major, minor) of the version, when known and well formed.
    pub fn major_minor(&self) -> Option<(u32, u32)> {
        let v = self.version.as_deref()?;
        let mut it = v.split('.');
        let major = it.next()?.trim().parse().ok()?;
        let minor = it.next()?.trim().parse().ok()?;
        Some((major, minor))
    }

    /// "ArduPilot 4.6.2 copter (quad)" style text for refusals and logs.
    pub fn describe(&self) -> String {
        let fw = match self.firmware {
            Firmware::ArduPilot => "ArduPilot",
            Firmware::Px4 if self.flavor == Flavor::Acfly => "ACFLY",
            Firmware::Px4 => "PX4",
            Firmware::Inav => "INAV",
            Firmware::Betaflight => "Betaflight",
            Firmware::Generic => "unknown firmware",
        };
        let class = match (self.class, self.vtol) {
            (VehicleClass::Plane, Vtol::Yes) => "VTOL plane",
            (VehicleClass::Plane, _) => "plane",
            (VehicleClass::Copter, _) => "copter",
            (VehicleClass::Rover, _) => "rover",
            (VehicleClass::Boat, _) => "boat",
            (VehicleClass::Sub, _) => "sub",
            (VehicleClass::Other, _) => "vehicle",
        };
        match &self.version {
            Some(v) => format!("{fw} {v} {class}"),
            None => format!("{fw} {class} (version not reported yet)"),
        }
    }
}

/// One vehicle as the gate and supervisor see it. Built from
/// `mavcraft_core::fleet::FleetVehicle` by [`crate::core_io`], or by hand in
/// tests.
#[derive(Debug, Clone, Serialize)]
pub struct VehicleView {
    pub sysid: u8,
    /// The operator's name for it (from the app), if any.
    pub name: Option<String>,
    /// The link it is heard on.
    pub link: String,
    pub fingerprint: Fingerprint,
    /// Some(true): a simulator (built-in SITL, or SIM_* parameters found).
    /// Some(false): it answered and is not one. None: not known yet.
    pub simulator: Option<bool>,
    /// What each generic command does on it, as the core will send it.
    #[serde(skip)]
    pub commands: Commands,
    pub health: LinkHealth,
    /// ms since the last message.
    pub age_ms: u64,
    pub high_latency: bool,
    pub mode: String,
    pub armed: bool,
    pub airborne: bool,
    pub lat: f64,
    pub lon: f64,
    pub has_position: bool,
    /// Metres above home.
    pub alt_rel: f32,
    /// m/s, up positive.
    pub climb: f32,
    pub groundspeed: f32,
    pub airspeed: f32,
    /// Radians.
    pub roll: f32,
    pub pitch: f32,
    /// -1 when unknown.
    pub battery_remaining: i8,
    pub gps_fix: u8,
    pub gps_sats: u8,
    pub has_home: bool,
    pub home_lat: f64,
    pub home_lon: f64,
    pub dist_to_home: f32,
    /// MISSION_CURRENT.mission_state (5 = flown to the end; 0 unknown).
    pub mission_state: u8,
    /// Latest warning from the vehicle (untrusted text).
    pub warning: Option<String>,
}

impl VehicleView {
    /// The name the operator gave it, else "vehicle <sysid>".
    pub fn label(&self) -> String {
        match &self.name {
            Some(n) if !n.trim().is_empty() => format!("{n} (id {})", self.sysid),
            _ => format!("vehicle {}", self.sysid),
        }
    }

    /// Tilt from level, degrees (the larger of roll and pitch).
    pub fn tilt_deg(&self) -> f32 {
        self.roll.abs().max(self.pitch.abs()).to_degrees()
    }

    /// Horizontal distance from home to a point, metres. None without home.
    pub fn from_home_m(&self, lat: f64, lon: f64) -> Option<f64> {
        self.has_home
            .then(|| mavcraft_core::state::haversine_m(self.home_lat, self.home_lon, lat, lon))
    }

    /// Fresh enough to act on: link healthy and heard in the last 3 s.
    pub fn fresh(&self) -> bool {
        self.health == LinkHealth::Ok && self.age_ms < 3000
    }
}
