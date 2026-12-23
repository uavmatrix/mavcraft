//! What a plugin may do. Each permission is shown in plain words at install
//! and checked on every call by the broker (UI plugins) or the host (native).

use serde::{Deserialize, Serialize};

/// How much harm a permission could do, which sets its colour in the install
/// dialog and whether a registry update that adds it needs a maintainer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Low,
    Medium,
    High,
    /// Above every sandboxed permission: a program that runs with the
    /// pilot's own rights on this computer (`system.full`). Biggest red
    /// label, its own tick at install, open source and a maintainer review
    /// in the registry.
    Full,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Permission {
    /// Read the connected vehicles' telemetry (position, height, battery...).
    #[serde(rename = "telemetry.read")]
    TelemetryRead,
    /// Add gadget kinds to the Fly view.
    #[serde(rename = "gadget")]
    Gadget,
    /// Show a short message in MavCraft's pop-ups.
    #[serde(rename = "notify")]
    Notify,
    /// Keep its own small settings store.
    #[serde(rename = "storage")]
    Storage,
    /// Reach the internet, only the domains in `[net] domains`.
    #[serde(rename = "net")]
    Net,
    /// Listen on this computer (127.0.0.1 only), for local clients.
    #[serde(rename = "local.server")]
    LocalServer,
    /// Fly the drone through MavCraft's command gate: typed intents, checked
    /// against frame, firmware, state and limits, supervised, per drone.
    #[serde(rename = "flight.command")]
    FlightCommand,
    /// Offer Lua scripts (`[[scripts]]`) for the pilot to install on the
    /// flight controller from Tools › Scripts. Each install is the pilot's
    /// click, never while armed; a script on the vehicle can do anything the
    /// autopilot can, so this is high risk.
    #[serde(rename = "vehicle.scripts")]
    VehicleScripts,
    /// Run a page with no window (`service` in plugin.toml) in the main
    /// window for as long as the plugin is on, to watch telemetry and react
    /// to its own commands without a gadget being shown.
    #[serde(rename = "service")]
    Service,
    /// Read parameters of the shown vehicle and propose changes. A proposal
    /// is a card for the pilot; Review puts the values into the Params page
    /// as unsaved edits, and only its Write button sends them.
    #[serde(rename = "params.propose")]
    ParamsPropose,
    /// Read the plan and propose a mission. Review puts it into the Plan
    /// view as unsaved edits; only the pilot's Write sends it.
    #[serde(rename = "mission.propose")]
    MissionPropose,
    /// Show one of its gadgets in place of a built-in view (`[[replaces]]`),
    /// once the pilot turns that on. MavCraft keeps a bar to go back to the
    /// built-in view and its protected safety layer on top.
    #[serde(rename = "ui.replace")]
    UiReplace,
    /// Drivers: read and write the one serial port, UDP or TCP socket the
    /// pilot assigns on the plugin's page, and publish named values. The
    /// driver's WebAssembly runs in MavCraft's core with fuel and memory
    /// limits; it never gets MAVLink, flight commands, files or any other
    /// network. High risk: the device on that port gets whatever it writes.
    #[serde(rename = "device.port")]
    DevicePort,
    /// Full-access (native) plugins: a helper program of the plugin's own
    /// (`[native] program`) that MavCraft starts as a child process. It runs
    /// with the pilot's user account's full rights: files, network, devices.
    /// MavCraft can't sandbox it; it can only hand it the host API over
    /// stdin/stdout ([`crate::native_api`]), where flight commands still go
    /// through the gate. Never in safe start; open source and maintainer
    /// review required to be listed.
    #[serde(rename = "system.full")]
    SystemFull,
    /// Draw live data on every map (2D, 3D and the map window) in the layers
    /// it declares with `live = true` in `[[map_layers]]`. MavCraft draws the
    /// shapes and their text; the plugin can't draw anything else or take
    /// clicks from the map.
    #[serde(rename = "map.layer")]
    MapLayer,
    /// Read the planned mission's path (positions, heights, times) and add
    /// findings to the Plan airspace check. Findings only warn; Write is the
    /// pilot's.
    #[serde(rename = "plan.check")]
    PlanCheck,
    /// Report one automatic item in the preflight checklist (ok, problem or
    /// unknown, with a line of detail).
    #[serde(rename = "preflight.item")]
    PreflightItem,
    /// Full-access (native) plugins: read the flight logs on this computer
    /// through MavCraft's log reader, as numbers and events: no positions.
    #[serde(rename = "logs.read")]
    LogsRead,
    /// Full-access (native) plugins: list and read files on the shown
    /// vehicle's storage and propose changes to them, while it is disarmed.
    /// A proposal is a card; the pilot sees every file and its contents, and
    /// only their own button makes the changes. High risk: a Lua script put
    /// there runs on the flight controller.
    #[serde(rename = "vehicle.files")]
    VehicleFiles,
}

impl Permission {
    pub const ALL: [Permission; 19] = [
        Permission::TelemetryRead,
        Permission::Gadget,
        Permission::Notify,
        Permission::Storage,
        Permission::Net,
        Permission::LocalServer,
        Permission::FlightCommand,
        Permission::VehicleScripts,
        Permission::Service,
        Permission::ParamsPropose,
        Permission::MissionPropose,
        Permission::UiReplace,
        Permission::DevicePort,
        Permission::SystemFull,
        Permission::MapLayer,
        Permission::PlanCheck,
        Permission::PreflightItem,
        Permission::LogsRead,
        Permission::VehicleFiles,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Permission::TelemetryRead => "telemetry.read",
            Permission::Gadget => "gadget",
            Permission::Notify => "notify",
            Permission::Storage => "storage",
            Permission::Net => "net",
            Permission::LocalServer => "local.server",
            Permission::FlightCommand => "flight.command",
            Permission::VehicleScripts => "vehicle.scripts",
            Permission::Service => "service",
            Permission::ParamsPropose => "params.propose",
            Permission::MissionPropose => "mission.propose",
            Permission::UiReplace => "ui.replace",
            Permission::DevicePort => "device.port",
            Permission::SystemFull => "system.full",
            Permission::MapLayer => "map.layer",
            Permission::PlanCheck => "plan.check",
            Permission::PreflightItem => "preflight.item",
            Permission::LogsRead => "logs.read",
            Permission::VehicleFiles => "vehicle.files",
        }
    }

    pub fn parse(s: &str) -> Option<Permission> {
        Permission::ALL.into_iter().find(|p| p.name() == s)
    }

    pub fn risk(self) -> Risk {
        match self {
            Permission::TelemetryRead
            | Permission::Gadget
            | Permission::Notify
            | Permission::Storage
            | Permission::MapLayer
            | Permission::PlanCheck
            | Permission::PreflightItem => Risk::Low,
            Permission::Net
            | Permission::LocalServer
            | Permission::Service
            | Permission::ParamsPropose
            | Permission::MissionPropose
            | Permission::UiReplace
            | Permission::LogsRead => Risk::Medium,
            Permission::FlightCommand
            | Permission::VehicleScripts
            | Permission::DevicePort
            | Permission::VehicleFiles => Risk::High,
            Permission::SystemFull => Risk::Full,
        }
    }

    /// The red "Flies the drone" badge.
    pub fn flies(self) -> bool {
        self == Permission::FlightCommand
    }

    /// The red "Full access to this computer" badge.
    pub fn full_access(self) -> bool {
        self == Permission::SystemFull
    }
}

/// Permissions in `new` that `old` didn't have: an update that adds any is
/// held until the pilot agrees again.
pub fn added(old: &[Permission], new: &[Permission]) -> Vec<Permission> {
    new.iter().copied().filter(|p| !old.contains(p)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_round_trip_and_match_serde() {
        for p in Permission::ALL {
            assert_eq!(Permission::parse(p.name()), Some(p));
            assert_eq!(
                serde_json::to_string(&p).unwrap(),
                format!("\"{}\"", p.name())
            );
        }
        assert_eq!(Permission::parse("mavlink.raw"), None);
    }

    #[test]
    fn only_flight_command_flies_and_is_high() {
        for p in Permission::ALL {
            assert_eq!(p.flies(), p == Permission::FlightCommand);
            assert_eq!(
                p.risk() == Risk::High,
                p.flies()
                    || p == Permission::VehicleScripts
                    || p == Permission::DevicePort
                    || p == Permission::VehicleFiles
            );
        }
    }

    #[test]
    fn only_system_full_is_full_and_it_is_the_top() {
        for p in Permission::ALL {
            assert_eq!(p.risk() == Risk::Full, p == Permission::SystemFull);
            assert_eq!(p.full_access(), p == Permission::SystemFull);
            assert!(p.risk() <= Risk::Full);
        }
        assert!(Risk::Full > Risk::High);
        assert_eq!(serde_json::to_string(&Risk::Full).unwrap(), "\"full\"");
    }

    #[test]
    fn added_lists_new_ones_only() {
        use Permission::*;
        assert_eq!(added(&[Gadget, Net], &[Gadget, Net, Notify]), vec![Notify]);
        assert!(added(&[Gadget, Net], &[Net]).is_empty());
    }
}
