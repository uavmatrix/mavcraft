//! The operator's rules for agents: whether agent control is on, how much
//! an agent may do on each vehicle, and hard limits no plan can loosen.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Real (non-simulated) vehicles are refused in this version, whatever the
/// policy says. Lifting this needs the hardware and field test ring first.
pub const REAL_VEHICLES_ALLOWED: bool = false;

/// How much an agent may do on one vehicle.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    /// Hidden from agents entirely.
    Off,
    /// Agents may see it but not command it.
    Read,
    /// Agents may command it; every job waits for the operator's approval
    /// (stopping, returning and landing never wait).
    #[default]
    Supervised,
    /// Agents may command it without asking first.
    Autonomous,
}

impl Level {
    pub fn visible(self) -> bool {
        self != Level::Off
    }
    pub fn may_command(self) -> bool {
        self >= Level::Supervised
    }
}

/// Hard limits. A plan's envelope can only tighten them.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Limits {
    /// Highest altitude above home, metres.
    pub max_alt_m: f32,
    /// Farthest from home, metres.
    pub max_radius_m: f32,
    /// Fastest commanded speed, m/s.
    pub max_speed_m_s: f32,
    /// No takeoff or new move below this battery, percent; flying below it
    /// breaks the contract.
    pub min_battery_pct: f32,
    /// Largest roll or pitch, degrees. Planes get at least
    /// [`crate::monitor::PLANE_MIN_TILT_DEG`]: they bank in every turn.
    pub max_tilt_deg: f32,
    /// Longest a job may run, seconds.
    pub max_job_s: f32,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_alt_m: 120.0,
            max_radius_m: 500.0,
            max_speed_m_s: 15.0,
            min_battery_pct: 25.0,
            max_tilt_deg: 60.0,
            max_job_s: 1800.0,
        }
    }
}

impl Limits {
    /// These limits, made sane: every value finite and inside a hard range,
    /// whatever was saved in settings.
    pub fn clamped(self) -> Limits {
        fn c(v: f32, lo: f32, hi: f32, d: f32) -> f32 {
            if v.is_finite() {
                v.clamp(lo, hi)
            } else {
                d
            }
        }
        let d = Limits::default();
        Limits {
            max_alt_m: c(self.max_alt_m, 2.0, 1000.0, d.max_alt_m),
            max_radius_m: c(self.max_radius_m, 10.0, 20000.0, d.max_radius_m),
            max_speed_m_s: c(self.max_speed_m_s, 0.5, 60.0, d.max_speed_m_s),
            min_battery_pct: c(self.min_battery_pct, 0.0, 90.0, d.min_battery_pct),
            max_tilt_deg: c(self.max_tilt_deg, 10.0, 90.0, d.max_tilt_deg),
            max_job_s: c(self.max_job_s, 10.0, 7200.0, d.max_job_s),
        }
    }
}

/// The operator's agent settings, as the app saves them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Policy {
    /// Agent control is on. Off: every request is refused.
    pub enabled: bool,
    /// Level for vehicles with no entry in `levels`.
    pub default_level: Level,
    /// Level per vehicle, keyed by [`vehicle_key`].
    pub levels: BTreeMap<String, Level>,
    pub limits: Limits,
    /// Only simulators, even once real vehicles are allowed: an unverified
    /// (sideloaded) plugin's agent never commands a real vehicle.
    pub simulators_only: bool,
}

impl Default for Policy {
    fn default() -> Self {
        Policy {
            enabled: false,
            default_level: Level::Supervised,
            levels: BTreeMap::new(),
            limits: Limits::default(),
            simulators_only: false,
        }
    }
}

/// The key a vehicle's level is saved under: its system id on its link
/// ("1@tcp:127.0.0.1:5760"), so a new vehicle on another link never
/// inherits another's level.
pub fn vehicle_key(sysid: u8, link: &str) -> String {
    format!("{sysid}@{link}")
}

impl Policy {
    pub fn level_of(&self, sysid: u8, link: &str) -> Level {
        self.levels
            .get(&vehicle_key(sysid, link))
            .copied()
            .unwrap_or(self.default_level)
    }
}
