//! `plugin.toml`: who a plugin is, what it adds and what it may do.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::perms::Permission;
use crate::settings::{SettingDef, MAX_SETTINGS};
use crate::{Error, Result, API, API_OLDEST};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Data only (themes, layouts, catalogues). Nothing runs.
    Pack,
    /// HTML and JavaScript in a sandboxed frame, talking to MavCraft only
    /// through the message broker.
    Ui,
    /// Native code. Without `[native]`: built into MavCraft and turned on
    /// and off as a plugin (our own only; none at the moment). With
    /// `[native] program`: a full-access helper program of the plugin's own
    /// that MavCraft starts as a child process and talks to over
    /// stdin/stdout ([`crate::native_api`]); it needs `system.full`.
    Native,
    /// A device driver: WebAssembly that runs in MavCraft's core with fuel
    /// and memory limits, on the one port the pilot assigns, and publishes
    /// named values (`[driver]`). Desktop only.
    Driver,
}

/// Store categories, the same list the Plugins page shows.
pub const CATEGORIES: &[&str] = &[
    "maps", "planning", "hardware", "marine", "weather", "video", "tools", "themes", "ai", "other",
];

/// Vehicle classes a plugin can say it works with (empty: all).
pub const VEHICLES: &[&str] = &[
    "copter", "plane", "vtol", "heli", "rover", "boat", "sub", "tracker", "other",
];
pub const FIRMWARE: &[&str] = &["ardupilot", "px4", "inav", "betaflight"];

/// What a plugin can say it adds to the app (`[[adds]]`), so its page can list it.
pub const ADD_KINDS: &[&str] = &[
    "settings", "gadget", "chip", "menu", "view", "map", "server", "action", "other",
];
/// Views an `[[adds]]` link may open (`open = "view:fly"`). Same names as the app's views.
pub const VIEWS: &[&str] = &["fly", "plan", "setup", "params", "tools"];
/// Drawers an `[[adds]]` link may open (`open = "drawer:map"`). Same ids as the app's drawers.
pub const DRAWERS: &[&str] = &[
    "link",
    "sim",
    "vehicle",
    "outputs",
    "preflight",
    "safety",
    "alerts",
    "video",
    "map",
    "status",
    "share",
    "assistant",
    "logs",
    "app",
    "help",
];

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Net {
    /// Host names the plugin may reach over https. No wildcards.
    #[serde(default)]
    pub domains: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GadgetDef {
    pub id: String,
    pub name: String,
    /// Starting size in CSS pixels.
    #[serde(default = "default_w")]
    pub width: u32,
    #[serde(default = "default_h")]
    pub height: u32,
}

fn default_w() -> u32 {
    240
}
fn default_h() -> u32 {
    140
}

/// One thing the plugin adds to the app, listed on its page with a link that
/// opens it, so pilots don't have to search the app for it. Gadgets from
/// `[[gadgets]]` are listed without an entry here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AddDef {
    /// Short id, used for translations (`[i18n.<lang>.adds]`).
    pub id: String,
    /// One of [`ADD_KINDS`].
    pub kind: String,
    /// What it is, in a few words ("Agent control settings").
    pub name: String,
    /// Where to find it, when there is no link ("Top bar, while an agent flies").
    #[serde(default)]
    pub place: Option<String>,
    /// Where the link goes: `settings` (this plugin's settings, on its page;
    /// native plugins), `gadget:<id>`, `view:<view>` or `drawer:<drawer>`.
    #[serde(default)]
    pub open: Option<String>,
}

/// Where a command is offered: Ctrl+K (`palette`), the right-click menu of
/// every map (`map`, with the place clicked), a vehicle's menu on the map
/// (`vehicle`, with that vehicle).
pub const COMMAND_PLACES: &[&str] = &["palette", "map", "vehicle"];

/// A command the pilot can pick: a link (`open`) or a call to the plugin's
/// own code (its service page or gadgets get a `command` event).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommandDef {
    pub id: String,
    pub name: String,
    /// [`COMMAND_PLACES`]; empty: palette.
    #[serde(default)]
    pub places: Vec<String>,
    /// A link like `[[adds]]` `open`; without it the plugin's code runs it.
    #[serde(default)]
    pub open: Option<String>,
    /// Extra words Ctrl+K finds it by.
    #[serde(default)]
    pub keywords: Option<String>,
}

/// Theme colours a plugin may set (CSS variables of the app's look).
pub const THEME_COLORS: &[&str] = &[
    "bg",
    "panel",
    "raised",
    "line",
    "fg",
    "muted",
    "dim",
    "primary",
    "primary-fg",
    "primary-soft",
    "ok",
    "warn",
    "bad",
    "route",
    "hud-sky",
    "hud-ground",
    "nav-bg",
];
/// Preflight checklist profiles a `[[checklists]]` entry can go to.
pub const CHECK_PROFILES: &[&str] = &["copter", "plane", "vtol", "rover"];
/// HUD layout vehicle types (`[[hud_layouts]]` `vehicle`).
pub const HUD_VEHICLES: &[&str] = &[
    "copter", "heli", "plane", "vtol", "rover", "boat", "sub", "other",
];

/// A colour theme: the dark or light look with some colours changed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ThemeDef {
    pub id: String,
    pub name: String,
    /// `dark` or `light`: the look it starts from.
    pub base: String,
    /// [`THEME_COLORS`] name -> CSS colour (`#rrggbb`, `#rrggbbaa`, `rgb(...)`, `oklch(...)`).
    #[serde(default)]
    pub colors: BTreeMap<String, String>,
    /// A style sheet in the plugin that restyles the whole app (fonts,
    /// density, radii...), checked by [`check_theme_css`].
    #[serde(default)]
    pub css: Option<String>,
}

/// A built-in view a UI plugin can show one of its gadgets in place of
/// (`[[replaces]]`, with the `ui.replace` permission). Off until the pilot
/// turns it on; MavCraft keeps a bar to go back and the safety layer on top.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplaceDef {
    /// One of [`VIEWS`].
    pub view: String,
    /// One of the plugin's `[[gadgets]]`, shown full size.
    pub gadget: String,
    /// What the pilot sees on the plugin's page; default: the gadget's name.
    #[serde(default)]
    pub name: Option<String>,
}

/// A HUD layout file, as the HUD layout editor exports it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HudLayoutDef {
    pub id: String,
    pub name: String,
    pub file: String,
}

/// A map layer: a GeoJSON file in the plugin, map tiles from a host in
/// `[net] domains`, or (`live = true`, UI plugins with `map.layer`) shapes
/// the plugin's code sends while it runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MapLayerDef {
    pub id: String,
    pub name: String,
    /// GeoJSON in the plugin (points, lines, polygons; simplestyle colours).
    #[serde(default)]
    pub file: Option<String>,
    /// `https://host/{z}/{x}/{y}.png`, host in `[net] domains`.
    #[serde(default)]
    pub tiles: Option<String>,
    #[serde(default)]
    pub attribution: Option<String>,
    #[serde(default = "default_opacity")]
    pub opacity: f32,
    #[serde(default)]
    pub min_zoom: Option<u8>,
    #[serde(default)]
    pub max_zoom: Option<u8>,
    /// Shown when the plugin is first turned on (the pilot can hide it).
    #[serde(default)]
    pub on: bool,
    /// Drawn from data the plugin sends (`mavcraft.map.set`), not a file or
    /// tiles. Needs a ui plugin with the `map.layer` permission.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub live: bool,
}

fn default_opacity() -> f32 {
    1.0
}

/// Manual items for the preflight checklist.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChecklistDef {
    pub id: String,
    pub name: String,
    /// [`CHECK_PROFILES`] it fits; empty: all.
    #[serde(default)]
    pub profiles: Vec<String>,
    pub items: Vec<String>,
}

/// A Lua script the pilot can install on the flight controller.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptDef {
    pub id: String,
    pub name: String,
    /// `scripts/my_script.lua`: its file name is the name on the vehicle.
    pub file: String,
    pub description: String,
    /// Vehicle classes it is for (as `vehicles`); empty: any.
    #[serde(default)]
    pub vehicles: Vec<String>,
}

/// A recorded voice for spoken alerts (a voice pack): `dir` holds
/// `voice.json` (line of text -> clip) and the clips it names, all MP3.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceDef {
    pub id: String,
    pub name: String,
    /// The app language it speaks (`de`, `pt`, `zh-Hans`, ...).
    pub lang: String,
    /// Folder in the plugin with `voice.json` and its clips (a voice that
    /// comes with the package). Either this or `archive`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    /// A short MP3 in `dir` the pilot can play on the plugin's page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample: Option<String>,
    /// Where the sample can be played from before the voice is on this
    /// computer (https only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_url: Option<String>,
    /// A voice the pilot downloads on the plugin's page, one language at a
    /// time: a zip of `voice.json`, `clips/<name>.mp3` and `sample.mp3`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive: Option<VoiceArchive>,
}

/// Where a downloadable voice is, and what it must be.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VoiceArchive {
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

/// Largest downloadable voice.
pub const MAX_VOICE_ARCHIVE_BYTES: u64 = 32 << 20;

impl VoiceDef {
    /// The folder of its files inside the plugin (`None` for a download).
    pub fn local_dir(&self) -> Option<&str> {
        self.dir.as_deref().map(|d| d.trim_end_matches('/'))
    }
}

/// What a driver talks over: the pilot picks which one on the plugin's page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PortKind {
    /// A serial port of this computer (USB adapter, COM port).
    Serial,
    /// A UDP socket: a local port to listen on, or a device's host:port.
    Udp,
    /// A TCP connection to a device's host:port.
    Tcp,
}

/// What a driver value holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ValueKind {
    Float,
    Int,
    Text,
}

/// One value a driver publishes (`[[driver.values]]`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DriverValue {
    /// Short id the driver publishes it by (`mc_value_f64("dist", ...)`).
    pub id: String,
    /// What the pilot sees ("Depth").
    pub name: String,
    /// Unit shown after the number ("m", "ppm").
    #[serde(default)]
    pub unit: Option<String>,
    pub kind: ValueKind,
}

/// The most values one driver can publish.
pub const MAX_DRIVER_VALUES: usize = 32;
/// Serial speeds a driver may ask for as its default.
pub const BAUD_RANGE: std::ops::RangeInclusive<u32> = 300..=4_000_000;

/// `[driver]`: a WebAssembly device driver (kind = "driver").
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DriverDef {
    /// The module, relative to the plugin root (`driver.wasm`).
    pub wasm: String,
    pub port: PortKind,
    /// Serial speed to start with; the pilot can change it.
    #[serde(default)]
    pub baud: Option<u32>,
    #[serde(default)]
    pub values: Vec<DriverValue>,
}

/// Targets a full-access plugin can ship a program for (`[native] program`
/// keys), as Rust names them.
pub const NATIVE_TARGETS: &[&str] = &[
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
    "x86_64-pc-windows-msvc",
    "aarch64-pc-windows-msvc",
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
];

/// The `[native] program` key of the computer MavCraft runs on (None on
/// phones and other targets, where native plugins never run).
pub fn this_target() -> Option<&'static str> {
    if cfg!(all(
        target_arch = "x86_64",
        target_os = "linux",
        target_env = "gnu"
    )) {
        Some("x86_64-unknown-linux-gnu")
    } else if cfg!(all(
        target_arch = "aarch64",
        target_os = "linux",
        target_env = "gnu"
    )) {
        Some("aarch64-unknown-linux-gnu")
    } else if cfg!(all(target_arch = "x86_64", target_os = "windows")) {
        Some("x86_64-pc-windows-msvc")
    } else if cfg!(all(target_arch = "aarch64", target_os = "windows")) {
        Some("aarch64-pc-windows-msvc")
    } else if cfg!(all(target_arch = "x86_64", target_os = "macos")) {
        Some("x86_64-apple-darwin")
    } else if cfg!(all(target_arch = "aarch64", target_os = "macos")) {
        Some("aarch64-apple-darwin")
    } else {
        None
    }
}

/// Largest helper program (each target's file).
pub const MAX_PROGRAM_BYTES: u64 = 64 << 20;
/// The most arguments a helper program gets from `[native] args`.
pub const MAX_NATIVE_ARGS: usize = 16;

/// Permissions a full-access helper program can ask for besides
/// `system.full`: the host API's (telemetry, pop-ups, its store, proposals,
/// flight commands through the gate) and `local.server`, which it states
/// so the pilot knows. Nothing that needs a page (gadgets, services,
/// replaced views) or a sandbox of MavCraft's (drivers, `net` domains,
/// Lua scripts): its own code already has the whole computer, so a "only
/// these domains" line would be a promise MavCraft can't keep.
pub const NATIVE_PERMS: &[Permission] = &[
    Permission::SystemFull,
    Permission::TelemetryRead,
    Permission::Notify,
    Permission::Storage,
    Permission::ParamsPropose,
    Permission::MissionPropose,
    Permission::FlightCommand,
    Permission::LocalServer,
];

/// `[native]`: a full-access helper program (kind = "native", with the
/// `system.full` permission).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeDef {
    /// Target (one of [`NATIVE_TARGETS`]) -> the program for it, relative to
    /// the plugin root (`bin/linux-x64/helper`). At least one.
    pub program: BTreeMap<String, String>,
    /// Arguments it is started with (no shell: passed as they are).
    #[serde(default)]
    pub args: Vec<String>,
}

/// Translations of the listing text, by language code.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Translation {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// Gadget id -> name.
    #[serde(default)]
    pub gadgets: BTreeMap<String, String>,
    /// `[[adds]]` id -> name.
    #[serde(default)]
    pub adds: BTreeMap<String, String>,
    /// `[[commands]]` id -> name.
    #[serde(default)]
    pub commands: BTreeMap<String, String>,
    /// Theme, HUD layout, map layer, checklist or script id -> name.
    #[serde(default)]
    pub contents: BTreeMap<String, String>,
    /// Checklist id -> its items, in the same order.
    #[serde(default)]
    pub checklists: BTreeMap<String, Vec<String>>,
    /// Driver value id -> name.
    #[serde(default)]
    pub values: BTreeMap<String, String>,
    /// `[[settings]]` id -> name; `<setting>.<choice>` -> a choice's name.
    #[serde(default)]
    pub settings: BTreeMap<String, String>,
    /// `[[settings]]` id -> its help line.
    #[serde(default)]
    pub settings_help: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    /// Reverse domain name, lower case: `com.example.rain-watch`.
    pub id: String,
    pub name: String,
    /// Semantic version.
    pub version: String,
    /// Host API version the plugin was written for.
    pub api: u32,
    /// MavCraft versions it works with, as a semver requirement (">=0.1").
    #[serde(default)]
    pub mavcraft: Option<String>,
    pub kind: Kind,
    pub author: String,
    /// SPDX licence id.
    pub license: String,
    pub description: String,
    #[serde(default = "other")]
    pub category: String,
    /// Where the source code is (https).
    #[serde(default)]
    pub source: Option<String>,
    /// An SVG or PNG in the package.
    #[serde(default)]
    pub icon: Option<String>,
    /// The page a UI plugin starts from, relative to the package root.
    #[serde(default)]
    pub entry: Option<String>,
    /// UI plugins: a page with no window that runs while the plugin is on
    /// (needs the `service` permission).
    #[serde(default)]
    pub service: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub net: Net,
    #[serde(default)]
    pub gadgets: Vec<GadgetDef>,
    /// What the plugin adds to the app besides its gadgets, with links.
    #[serde(default)]
    pub adds: Vec<AddDef>,
    #[serde(default)]
    pub commands: Vec<CommandDef>,
    /// Built-in views it can show a gadget in place of (ui plugins).
    #[serde(default)]
    pub replaces: Vec<ReplaceDef>,
    #[serde(default)]
    pub themes: Vec<ThemeDef>,
    #[serde(default)]
    pub hud_layouts: Vec<HudLayoutDef>,
    #[serde(default)]
    pub map_layers: Vec<MapLayerDef>,
    #[serde(default)]
    pub checklists: Vec<ChecklistDef>,
    #[serde(default)]
    pub scripts: Vec<ScriptDef>,
    /// Recorded voices for spoken alerts (packs).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub voices: Vec<VoiceDef>,
    /// Drivers: the module, its port and its values.
    #[serde(default)]
    pub driver: Option<DriverDef>,
    /// Full-access plugins: the helper program for each computer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native: Option<NativeDef>,
    /// Values the pilot sets on the plugin's page (ui and full-access
    /// plugins); see [`crate::settings`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub settings: Vec<SettingDef>,
    #[serde(default)]
    pub vehicles: Vec<String>,
    #[serde(default)]
    pub firmware: Vec<String>,
    #[serde(default)]
    pub i18n: BTreeMap<String, Translation>,
}

fn other() -> String {
    "other".into()
}

impl Manifest {
    pub fn parse(text: &str) -> Result<Manifest> {
        let m: Manifest = toml::from_str(text).map_err(|e| Error::Manifest(e.to_string()))?;
        m.validate()?;
        Ok(m)
    }

    /// The parsed permissions. Only valid after [`Manifest::validate`].
    pub fn perms(&self) -> Vec<Permission> {
        let mut v: Vec<Permission> = self
            .permissions
            .iter()
            .filter_map(|p| Permission::parse(p))
            .collect();
        v.sort();
        v.dedup();
        v
    }

    pub fn has(&self, p: Permission) -> bool {
        self.permissions.iter().any(|x| x == p.name())
    }

    pub fn flies(&self) -> bool {
        self.has(Permission::FlightCommand)
    }

    /// Runs a program with the pilot's full rights (`system.full`).
    pub fn full_access(&self) -> bool {
        self.has(Permission::SystemFull)
    }

    /// A full-access helper program (kind native with `[native]`), as
    /// opposed to a native plugin built into MavCraft.
    pub fn is_helper(&self) -> bool {
        self.kind == Kind::Native && self.native.is_some()
    }

    /// The helper program for `target` (see [`this_target`]).
    pub fn program_for(&self, target: &str) -> Option<&str> {
        self.native
            .as_ref()?
            .program
            .get(target)
            .map(String::as_str)
    }

    pub fn validate(&self) -> Result<()> {
        let bad = |m: String| Err(Error::Manifest(m));
        if !valid_id(&self.id) {
            return bad(format!(
                "id \"{}\" must be a lower-case reverse domain name such as com.example.my-plugin",
                self.id
            ));
        }
        if self.name.trim().is_empty() || self.name.chars().count() > 40 {
            return bad("name must be 1 to 40 characters".into());
        }
        if self.description.trim().is_empty() || self.description.chars().count() > 300 {
            return bad("description must be 1 to 300 characters".into());
        }
        if self.author.trim().is_empty() || self.author.chars().count() > 60 {
            return bad("author must be 1 to 60 characters".into());
        }
        if self.license.trim().is_empty() || self.license.len() > 60 {
            return bad("license must be an SPDX id such as MIT or GPL-3.0-or-later".into());
        }
        if semver::Version::parse(&self.version).is_err() {
            return bad(format!(
                "version \"{}\" is not a semantic version",
                self.version
            ));
        }
        if self.api < API_OLDEST || self.api > API {
            return bad(format!(
                "api = {} but this MavCraft speaks {API_OLDEST}..={API}",
                self.api
            ));
        }
        if let Some(r) = &self.mavcraft {
            if semver::VersionReq::parse(r).is_err() {
                return bad(format!("mavcraft = \"{r}\" is not a version requirement"));
            }
        }
        if !CATEGORIES.contains(&self.category.as_str()) {
            return bad(format!("category must be one of {}", CATEGORIES.join(", ")));
        }
        if let Some(s) = &self.source {
            if !s.starts_with("https://") {
                return bad("source must be an https URL".into());
            }
        }
        for p in &self.permissions {
            if Permission::parse(p).is_none() {
                return bad(format!(
                    "unknown permission \"{p}\" (this MavCraft may be too old)"
                ));
            }
        }
        let mut seen = self.permissions.clone();
        seen.sort();
        seen.dedup();
        if seen.len() != self.permissions.len() {
            return bad("a permission is listed twice".into());
        }
        for d in &self.net.domains {
            if !valid_host(d) {
                return bad(format!(
                    "net domain \"{d}\" must be a plain host name (no scheme, port, path or *)"
                ));
            }
        }
        if self.has(Permission::Net) && self.net.domains.is_empty() {
            return bad("the net permission needs [net] domains".into());
        }
        if !self.has(Permission::Net) && !self.net.domains.is_empty() {
            return bad("[net] domains needs the net permission".into());
        }
        for v in &self.vehicles {
            if !VEHICLES.contains(&v.as_str()) {
                return bad(format!(
                    "vehicles: \"{v}\" must be one of {}",
                    VEHICLES.join(", ")
                ));
            }
        }
        for f in &self.firmware {
            if !FIRMWARE.contains(&f.as_str()) {
                return bad(format!(
                    "firmware: \"{f}\" must be one of {}",
                    FIRMWARE.join(", ")
                ));
            }
        }
        for path in self
            .entry
            .iter()
            .chain(self.icon.iter())
            .chain(self.service.iter())
        {
            if !safe_rel_path(path) {
                return bad(format!(
                    "\"{path}\" must be a relative path inside the plugin"
                ));
            }
        }
        match self.kind {
            Kind::Ui => {
                if self.entry.is_none() {
                    return bad("a ui plugin needs entry = \"index.html\" (or another page)".into());
                }
                if self.service.is_some() != self.has(Permission::Service) {
                    return bad(
                        "service = \"service.html\" and the service permission go together".into(),
                    );
                }
            }
            Kind::Pack => {
                // Data only: nothing of its own runs. Map tiles from the
                // internet (net) and Lua scripts for the vehicle are the
                // only permissions a pack can need.
                let data_perms = self
                    .perms()
                    .iter()
                    .all(|p| matches!(p, Permission::Net | Permission::VehicleScripts));
                if self.entry.is_some()
                    || self.service.is_some()
                    || !data_perms
                    || !self.gadgets.is_empty()
                {
                    return bad("a pack is data only: no entry or gadgets, and no permissions but net (map tiles) and vehicle.scripts".into());
                }
                if self.contents_count() == 0 {
                    return bad("a pack needs at least one of [[themes]], [[hud_layouts]], [[map_layers]], [[checklists]], [[scripts]] or [[voices]]".into());
                }
            }
            Kind::Native => {
                if self.service.is_some() {
                    return bad("service is for ui plugins".into());
                }
                if self.native.is_some() {
                    // A helper program: no pages, gadgets, contents or
                    // driver, and only the permissions the host API serves.
                    if self.entry.is_some() || !self.gadgets.is_empty() || self.contents_count() > 0
                    {
                        return bad(
                            "a full-access plugin has [native] only: no entry, gadgets or contents"
                                .into(),
                        );
                    }
                    if let Some(p) = self.perms().into_iter().find(|p| !NATIVE_PERMS.contains(p)) {
                        return bad(format!(
                            "a full-access plugin can't ask for {}; its permissions can be {}",
                            p.name(),
                            NATIVE_PERMS
                                .iter()
                                .map(|p| p.name())
                                .collect::<Vec<_>>()
                                .join(", ")
                        ));
                    }
                }
            }
            Kind::Driver => {
                // WebAssembly on one port: no pages, gadgets or contents,
                // and no permission but its port.
                let only_port = self.perms().iter().all(|p| *p == Permission::DevicePort);
                if self.entry.is_some()
                    || self.service.is_some()
                    || !self.gadgets.is_empty()
                    || self.contents_count() > 0
                    || !only_port
                {
                    return bad("a driver has [driver] only: no entry, service, gadgets or contents, and no permission but device.port".into());
                }
            }
        }
        // Live map data, Plan findings and preflight items come from a ui
        // plugin's pages through the broker.
        for p in [
            Permission::MapLayer,
            Permission::PlanCheck,
            Permission::PreflightItem,
        ] {
            if self.has(p) && self.kind != Kind::Ui {
                return bad(format!("{} is for ui plugins", p.name()));
            }
        }
        if self.has(Permission::MapLayer) && !self.map_layers.iter().any(|l| l.live) {
            return bad(
                "the map.layer permission needs a [[map_layers]] entry with live = true".into(),
            );
        }
        self.validate_driver()?;
        self.validate_native()?;
        self.validate_settings()?;
        if !self.gadgets.is_empty() && !self.has(Permission::Gadget) {
            return bad("[[gadgets]] needs the gadget permission".into());
        }
        if self.has(Permission::Gadget) && self.kind == Kind::Ui && self.gadgets.is_empty() {
            return bad("the gadget permission needs at least one [[gadgets]]".into());
        }
        let mut ids: Vec<&str> = Vec::new();
        for g in &self.gadgets {
            if g.id.is_empty()
                || g.id.len() > 32
                || !g
                    .id
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
            {
                return bad(format!(
                    "gadget id \"{}\" must be lower-case letters, digits and -",
                    g.id
                ));
            }
            if ids.contains(&g.id.as_str()) {
                return bad(format!("gadget id \"{}\" is used twice", g.id));
            }
            ids.push(&g.id);
            if g.name.trim().is_empty() || g.name.chars().count() > 40 {
                return bad("a gadget name must be 1 to 40 characters".into());
            }
            if !(60..=1200).contains(&g.width) || !(40..=900).contains(&g.height) {
                return bad(format!("gadget \"{}\" size must be 60-1200 x 40-900", g.id));
            }
        }
        if self.adds.len() > 32 {
            return bad("at most 32 [[adds]]".into());
        }
        let mut add_ids: Vec<&str> = Vec::new();
        for a in &self.adds {
            if !slug(&a.id) {
                return bad(format!(
                    "adds id \"{}\" must be lower-case letters, digits and -",
                    a.id
                ));
            }
            if add_ids.contains(&a.id.as_str()) {
                return bad(format!("adds id \"{}\" is used twice", a.id));
            }
            add_ids.push(&a.id);
            if !ADD_KINDS.contains(&a.kind.as_str()) {
                return bad(format!(
                    "adds \"{}\": kind must be one of {}",
                    a.id,
                    ADD_KINDS.join(", ")
                ));
            }
            if a.name.trim().is_empty() || a.name.chars().count() > 60 {
                return bad(format!(
                    "adds \"{}\": name must be 1 to 60 characters",
                    a.id
                ));
            }
            if let Some(p) = &a.place {
                if p.trim().is_empty() || p.chars().count() > 80 {
                    return bad(format!(
                        "adds \"{}\": place must be 1 to 80 characters",
                        a.id
                    ));
                }
            }
            if let Some(o) = &a.open {
                let ok = match o.split_once(':') {
                    None => {
                        o == "settings"
                            && (!self.settings.is_empty()
                                || (self.kind == Kind::Native && self.native.is_none()))
                    }
                    Some(("gadget", g)) => ids.contains(&g),
                    Some(("view", v)) => VIEWS.contains(&v),
                    Some(("drawer", d)) => DRAWERS.contains(&d),
                    _ => false,
                };
                if !ok {
                    return bad(format!(
                        "adds \"{}\": open = \"{o}\" must be gadget:<one of your gadgets>, view:<{}>, drawer:<{}>, or settings (a plugin with [[settings]])",
                        a.id,
                        VIEWS.join("|"),
                        DRAWERS.join("|")
                    ));
                }
            }
        }
        self.validate_commands(&ids)?;
        self.validate_replaces(&ids)?;
        let content_ids = self.validate_contents()?;
        for (lang, tr) in &self.i18n {
            for c in tr.commands.keys() {
                if !self.commands.iter().any(|x| &x.id == c) {
                    return bad(format!(
                        "i18n.{lang}.commands names unknown command \"{c}\""
                    ));
                }
            }
            for c in tr.contents.keys() {
                if !content_ids.contains(c) {
                    return bad(format!("i18n.{lang}.contents names unknown id \"{c}\""));
                }
            }
            for (c, items) in &tr.checklists {
                match self.checklists.iter().find(|x| &x.id == c) {
                    Some(x) if x.items.len() == items.len() => {}
                    Some(_) => {
                        return bad(format!(
                            "i18n.{lang}.checklists.{c} must have as many items as the checklist"
                        ))
                    }
                    None => {
                        return bad(format!(
                            "i18n.{lang}.checklists names unknown checklist \"{c}\""
                        ))
                    }
                }
            }
            if lang.is_empty() || lang.len() > 8 {
                return bad(format!("i18n language \"{lang}\""));
            }
            for g in tr.gadgets.keys() {
                if !ids.contains(&g.as_str()) {
                    return bad(format!("i18n.{lang}.gadgets names unknown gadget \"{g}\""));
                }
            }
            for a in tr.adds.keys() {
                if !add_ids.contains(&a.as_str()) {
                    return bad(format!("i18n.{lang}.adds names unknown adds id \"{a}\""));
                }
            }
            for k in tr.settings.keys() {
                let known = match k.split_once('.') {
                    None => self.settings.iter().any(|x| &x.id == k),
                    Some((sid, c)) => self
                        .settings
                        .iter()
                        .any(|x| x.id == sid && x.choices.iter().any(|y| y.id == c)),
                };
                if !known {
                    return bad(format!(
                        "i18n.{lang}.settings names unknown setting \"{k}\""
                    ));
                }
            }
            for k in tr.settings_help.keys() {
                if !self.settings.iter().any(|x| &x.id == k) {
                    return bad(format!(
                        "i18n.{lang}.settings_help names unknown setting \"{k}\""
                    ));
                }
            }
            for v in tr.values.keys() {
                let known = self
                    .driver
                    .as_ref()
                    .is_some_and(|d| d.values.iter().any(|x| &x.id == v));
                if !known {
                    return bad(format!("i18n.{lang}.values names unknown value \"{v}\""));
                }
            }
        }
        Ok(())
    }

    /// Checks `[[commands]]`: ids, places, links; a command without a link
    /// needs code that can run it (a service page or a gadget).
    fn validate_commands(&self, gadgets: &[&str]) -> Result<()> {
        fn bad<T>(m: String) -> Result<T> {
            Err(Error::Manifest(m))
        }
        if self.commands.len() > 16 {
            return bad("at most 16 [[commands]]".into());
        }
        let mut seen: Vec<&str> = Vec::new();
        for c in &self.commands {
            if !slug(&c.id) || seen.contains(&c.id.as_str()) {
                return bad(format!(
                    "command id \"{}\" must be unique, lower-case letters, digits and -",
                    c.id
                ));
            }
            seen.push(&c.id);
            if c.name.trim().is_empty() || c.name.chars().count() > 60 {
                return bad(format!(
                    "command \"{}\": name must be 1 to 60 characters",
                    c.id
                ));
            }
            if c.keywords.as_ref().is_some_and(|k| k.chars().count() > 120) {
                return bad(format!(
                    "command \"{}\": keywords at most 120 characters",
                    c.id
                ));
            }
            for p in &c.places {
                if !COMMAND_PLACES.contains(&p.as_str()) {
                    return bad(format!(
                        "command \"{}\": place \"{p}\" must be one of {}",
                        c.id,
                        COMMAND_PLACES.join(", ")
                    ));
                }
            }
            match &c.open {
                Some(o) => {
                    let ok = match o.split_once(':') {
                        Some(("gadget", g)) => gadgets.contains(&g),
                        Some(("view", v)) => VIEWS.contains(&v),
                        Some(("drawer", d)) => DRAWERS.contains(&d),
                        _ => false,
                    };
                    if !ok {
                        return bad(format!(
                            "command \"{}\": open = \"{o}\" must be gadget:<one of your gadgets>, view:<view> or drawer:<drawer>",
                            c.id
                        ));
                    }
                }
                None => {
                    if self.kind != Kind::Ui || (self.service.is_none() && self.gadgets.is_empty())
                    {
                        return bad(format!(
                            "command \"{}\" has no open link, so it needs a ui plugin with a service page or a gadget to run it",
                            c.id
                        ));
                    }
                }
            }
        }
        Ok(())
    }

    /// Checks `[[replaces]]`: ui plugins only, with `ui.replace`, a known
    /// view at most once, and one of the plugin's own gadgets.
    fn validate_replaces(&self, gadgets: &[&str]) -> Result<()> {
        fn bad<T>(m: String) -> Result<T> {
            Err(Error::Manifest(m))
        }
        if !self.replaces.is_empty() && self.kind != Kind::Ui {
            return bad("[[replaces]] is for ui plugins".into());
        }
        if !self.replaces.is_empty() && !self.has(Permission::UiReplace) {
            return bad("[[replaces]] needs the ui.replace permission".into());
        }
        if self.has(Permission::UiReplace) && self.replaces.is_empty() {
            return bad("the ui.replace permission needs at least one [[replaces]]".into());
        }
        let mut seen: Vec<&str> = Vec::new();
        for r in &self.replaces {
            if !VIEWS.contains(&r.view.as_str()) {
                return bad(format!(
                    "replaces: view \"{}\" must be one of {}",
                    r.view,
                    VIEWS.join(", ")
                ));
            }
            if seen.contains(&r.view.as_str()) {
                return bad(format!("replaces: view \"{}\" is listed twice", r.view));
            }
            seen.push(&r.view);
            if !gadgets.contains(&r.gadget.as_str()) {
                return bad(format!(
                    "replaces \"{}\": gadget \"{}\" must be one of your [[gadgets]]",
                    r.view, r.gadget
                ));
            }
            if r.name
                .as_ref()
                .is_some_and(|n| n.trim().is_empty() || n.chars().count() > 60)
            {
                return bad(format!(
                    "replaces \"{}\": name must be 1 to 60 characters",
                    r.view
                ));
            }
        }
        Ok(())
    }

    /// Checks `[driver]`: only for drivers, which need it and `device.port`;
    /// the module path, a serial speed only for serial ports, and 1 to 32
    /// values with unique ids.
    fn validate_driver(&self) -> Result<()> {
        fn bad<T>(m: String) -> Result<T> {
            Err(Error::Manifest(m))
        }
        let Some(d) = &self.driver else {
            if self.kind == Kind::Driver {
                return bad("a driver needs [driver] with wasm, port and values".into());
            }
            if self.has(Permission::DevicePort) {
                return bad("the device.port permission is for drivers".into());
            }
            return Ok(());
        };
        if self.kind != Kind::Driver {
            return bad("[driver] needs kind = \"driver\"".into());
        }
        if !self.has(Permission::DevicePort) {
            return bad("a driver needs the device.port permission".into());
        }
        if !safe_rel_path(&d.wasm) || !d.wasm.ends_with(".wasm") {
            return bad("driver: wasm must be a .wasm file inside the plugin".into());
        }
        if let Some(b) = d.baud {
            if d.port != PortKind::Serial {
                return bad("driver: baud is for serial ports".into());
            }
            if !BAUD_RANGE.contains(&b) {
                return bad(format!(
                    "driver: baud {b} must be {} to {}",
                    BAUD_RANGE.start(),
                    BAUD_RANGE.end()
                ));
            }
        }
        if d.values.is_empty() || d.values.len() > MAX_DRIVER_VALUES {
            return bad(format!(
                "driver: 1 to {MAX_DRIVER_VALUES} [[driver.values]]"
            ));
        }
        let mut seen: Vec<&str> = Vec::new();
        for v in &d.values {
            // Value ids go into keys the app shows them by: no dots or slashes.
            if !slug(&v.id) || seen.contains(&v.id.as_str()) {
                return bad(format!(
                    "driver value id \"{}\" must be unique, lower-case letters, digits and -",
                    v.id
                ));
            }
            seen.push(&v.id);
            if v.name.trim().is_empty() || v.name.chars().count() > 40 {
                return bad(format!(
                    "driver value \"{}\": name must be 1 to 40 characters",
                    v.id
                ));
            }
            if let Some(u) = &v.unit {
                if u.trim().is_empty()
                    || u.chars().count() > 12
                    || u.chars().any(|c| c.is_control())
                {
                    return bad(format!(
                        "driver value \"{}\": unit must be 1 to 12 characters",
                        v.id
                    ));
                }
                if v.kind == ValueKind::Text {
                    return bad(format!(
                        "driver value \"{}\": a text value has no unit",
                        v.id
                    ));
                }
            }
        }
        Ok(())
    }

    /// Checks `[[settings]]`: ui and full-access plugins only, at most
    /// [`MAX_SETTINGS`], unique ids, each declaration valid.
    fn validate_settings(&self) -> Result<()> {
        if self.settings.is_empty() {
            return Ok(());
        }
        if !(self.kind == Kind::Ui || self.is_helper()) {
            return Err(Error::Manifest(
                "[[settings]] are for ui and full-access plugins".into(),
            ));
        }
        if self.settings.len() > MAX_SETTINGS {
            return Err(Error::Manifest(format!(
                "at most {MAX_SETTINGS} [[settings]]"
            )));
        }
        let mut seen: Vec<&str> = Vec::new();
        for d in &self.settings {
            d.validate().map_err(Error::Manifest)?;
            if seen.contains(&d.id.as_str()) {
                return Err(Error::Manifest(format!(
                    "settings id \"{}\" is used twice",
                    d.id
                )));
            }
            seen.push(&d.id);
        }
        Ok(())
    }

    /// Checks `[native]`: only for kind native, and it and `system.full` go
    /// together (a native plugin without it is built into MavCraft); 1 to 6
    /// programs, one per known target, each a file inside the plugin (`.exe`
    /// on Windows); at most 16 plain arguments.
    fn validate_native(&self) -> Result<()> {
        fn bad<T>(m: String) -> Result<T> {
            Err(Error::Manifest(m))
        }
        let Some(n) = &self.native else {
            if self.has(Permission::SystemFull) {
                return bad(
                    "system.full is for full-access plugins: kind = \"native\" with [native] program".into(),
                );
            }
            return Ok(());
        };
        if self.kind != Kind::Native {
            return bad("[native] needs kind = \"native\"".into());
        }
        if !self.has(Permission::SystemFull) {
            return bad(
                "a full-access plugin ([native] program) needs the system.full permission".into(),
            );
        }
        if n.program.is_empty() {
            return bad(format!(
                "[native] program needs at least one of {}",
                NATIVE_TARGETS.join(", ")
            ));
        }
        for (target, path) in &n.program {
            if !NATIVE_TARGETS.contains(&target.as_str()) {
                return bad(format!(
                    "[native] program: target \"{target}\" must be one of {}",
                    NATIVE_TARGETS.join(", ")
                ));
            }
            if !safe_rel_path(path) {
                return bad(format!(
                    "[native] program for {target}: \"{path}\" must be a file inside the plugin"
                ));
            }
            if target.contains("windows") != path.to_ascii_lowercase().ends_with(".exe") {
                return bad(format!(
                    "[native] program for {target}: \"{path}\" must end in .exe on Windows, and only there"
                ));
            }
        }
        if n.args.len() > MAX_NATIVE_ARGS {
            return bad(format!("[native] args: at most {MAX_NATIVE_ARGS}"));
        }
        if n.args
            .iter()
            .any(|a| a.chars().count() > 200 || a.chars().any(|c| c.is_control()))
        {
            return bad("[native] args: each at most 200 characters, no control characters".into());
        }
        Ok(())
    }

    /// How many themes, HUD layouts, map layers, checklists and scripts it has.
    pub fn contents_count(&self) -> usize {
        self.themes.len()
            + self.hud_layouts.len()
            + self.map_layers.len()
            + self.checklists.len()
            + self.scripts.len()
            + self.voices.len()
    }

    /// Every file the contents point to (for `mavcraft-plugin check` and the
    /// host, which serves only these to the app).
    pub fn content_files(&self) -> Vec<&str> {
        self.themes
            .iter()
            .filter_map(|t| t.css.as_deref())
            .chain(self.hud_layouts.iter().map(|h| h.file.as_str()))
            .chain(self.map_layers.iter().filter_map(|l| l.file.as_deref()))
            .chain(self.scripts.iter().map(|x| x.file.as_str()))
            .chain(self.voices.iter().filter_map(|v| v.sample.as_deref()))
            .collect()
    }

    /// Checks themes, HUD layouts, map layers, checklists and scripts; their
    /// ids, which share one namespace.
    fn validate_contents(&self) -> Result<Vec<String>> {
        fn bad<T>(m: String) -> Result<T> {
            Err(Error::Manifest(m))
        }
        let mut ids: Vec<String> = Vec::new();
        let mut id = |kind: &str, id: &str, name: &str| -> Result<()> {
            if !slug(id) {
                return bad(format!(
                    "{kind} id \"{id}\" must be lower-case letters, digits and -"
                ));
            }
            if ids.iter().any(|x| x == id) {
                return bad(format!(
                    "id \"{id}\" is used twice in themes, hud_layouts, map_layers, checklists and scripts"
                ));
            }
            if name.trim().is_empty() || name.chars().count() > 60 {
                return bad(format!("{kind} \"{id}\": name must be 1 to 60 characters"));
            }
            ids.push(id.to_string());
            Ok(())
        };
        if self.contents_count() > 64 {
            return bad(
                "at most 64 themes, HUD layouts, map layers, checklists and scripts".into(),
            );
        }
        for t in &self.themes {
            id("theme", &t.id, &t.name)?;
            if t.base != "dark" && t.base != "light" {
                return bad(format!("theme \"{}\": base must be dark or light", t.id));
            }
            if let Some(f) = &t.css {
                if !safe_rel_path(f) || !f.ends_with(".css") {
                    return bad(format!(
                        "theme \"{}\": css must be a .css file inside the plugin",
                        t.id
                    ));
                }
            }
            for (k, v) in &t.colors {
                if !THEME_COLORS.contains(&k.as_str()) {
                    return bad(format!(
                        "theme \"{}\": colour \"{k}\" must be one of {}",
                        t.id,
                        THEME_COLORS.join(", ")
                    ));
                }
                if !valid_color(v) {
                    return bad(format!(
                        "theme \"{}\": {k} = \"{v}\" must be #rrggbb, #rrggbbaa, rgb(...), rgba(...) or oklch(...)",
                        t.id
                    ));
                }
            }
        }
        for h in &self.hud_layouts {
            id("hud layout", &h.id, &h.name)?;
            if !safe_rel_path(&h.file) || !h.file.ends_with(".json") {
                return bad(format!(
                    "hud layout \"{}\": file must be a .json file inside the plugin",
                    h.id
                ));
            }
        }
        for l in &self.map_layers {
            id("map layer", &l.id, &l.name)?;
            if l.live {
                if l.file.is_some() || l.tiles.is_some() {
                    return bad(format!(
                        "map layer \"{}\": a live layer has no file or tiles",
                        l.id
                    ));
                }
                if self.kind != Kind::Ui || !self.has(Permission::MapLayer) {
                    return bad(format!(
                        "map layer \"{}\": live layers need a ui plugin with the map.layer permission",
                        l.id
                    ));
                }
            }
            match (&l.file, &l.tiles) {
                // A live layer: the plugin sends its shapes (checked above).
                (None, None) if l.live => {}
                (Some(f), None) => {
                    if !safe_rel_path(f) || !(f.ends_with(".geojson") || f.ends_with(".json")) {
                        return bad(format!(
                            "map layer \"{}\": file must be a .geojson file inside the plugin",
                            l.id
                        ));
                    }
                }
                (None, Some(url)) => {
                    let host = url
                        .strip_prefix("https://")
                        .and_then(|r| r.split('/').next())
                        .unwrap_or("");
                    if !valid_host(host)
                        || !url.contains("{z}")
                        || !url.contains("{x}")
                        || !url.contains("{y}")
                    {
                        return bad(format!(
                            "map layer \"{}\": tiles must be https://host/.../{{z}}/{{x}}/{{y}}...",
                            l.id
                        ));
                    }
                    if !self.has(Permission::Net) || !self.net.domains.iter().any(|d| d == host) {
                        return bad(format!(
                            "map layer \"{}\": tiles from {host} need the net permission and {host} in [net] domains",
                            l.id
                        ));
                    }
                }
                _ => {
                    return bad(format!(
                        "map layer \"{}\": give either file (GeoJSON) or tiles (a URL)",
                        l.id
                    ))
                }
            }
            if !(0.05..=1.0).contains(&l.opacity) {
                return bad(format!("map layer \"{}\": opacity must be 0.05 to 1", l.id));
            }
            if l.min_zoom.unwrap_or(0) > 22 || l.max_zoom.unwrap_or(0) > 22 {
                return bad(format!("map layer \"{}\": zoom must be 0 to 22", l.id));
            }
            if l.attribution
                .as_ref()
                .is_some_and(|a| a.chars().count() > 120)
            {
                return bad(format!(
                    "map layer \"{}\": attribution at most 120 characters",
                    l.id
                ));
            }
        }
        for c in &self.checklists {
            id("checklist", &c.id, &c.name)?;
            if c.items.is_empty() || c.items.len() > 40 {
                return bad(format!("checklist \"{}\": 1 to 40 items", c.id));
            }
            if c.items
                .iter()
                .any(|i| i.trim().is_empty() || i.chars().count() > 120)
            {
                return bad(format!(
                    "checklist \"{}\": each item 1 to 120 characters",
                    c.id
                ));
            }
            for p in &c.profiles {
                if !CHECK_PROFILES.contains(&p.as_str()) {
                    return bad(format!(
                        "checklist \"{}\": profile \"{p}\" must be one of {}",
                        c.id,
                        CHECK_PROFILES.join(", ")
                    ));
                }
            }
        }
        for x in &self.scripts {
            id("script", &x.id, &x.name)?;
            let file_name = x.file.rsplit('/').next().unwrap_or("");
            if !safe_rel_path(&x.file)
                || !file_name.ends_with(".lua")
                // The core's scripts::check_name: a name before ".lua", no hidden files.
                || file_name.len() <= 4
                || file_name.starts_with('.')
                || file_name.len() > 40
                || !file_name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
            {
                return bad(format!(
                    "script \"{}\": file must be a .lua file inside the plugin, its name letters, digits, _ and - (max 40)",
                    x.id
                ));
            }
            if x.description.trim().is_empty() || x.description.chars().count() > 300 {
                return bad(format!(
                    "script \"{}\": description must be 1 to 300 characters",
                    x.id
                ));
            }
            for v in &x.vehicles {
                if !VEHICLES.contains(&v.as_str()) {
                    return bad(format!("script \"{}\": vehicle \"{v}\"", x.id));
                }
            }
        }
        for v in &self.voices {
            id("voice", &v.id, &v.name)?;
            let lang_ok = (2..=8).contains(&v.lang.len())
                && v.lang.chars().all(|c| c.is_ascii_alphabetic() || c == '-')
                && !v.lang.starts_with('-');
            if !lang_ok {
                return bad(format!(
                    "voice \"{}\": lang must be a language code such as de or zh-Hans",
                    v.id
                ));
            }
            let https = |u: &str| {
                u.starts_with("https://")
                    && u.len() <= 300
                    && !u.chars().any(|c| c.is_whitespace() || c.is_control())
            };
            match (&v.dir, &v.archive) {
                (Some(dir), None) => {
                    if !safe_rel_path(dir) {
                        return bad(format!(
                            "voice \"{}\": dir must be a folder inside the plugin",
                            v.id
                        ));
                    }
                    let sample = v.sample.as_deref().unwrap_or("");
                    let in_dir = sample.strip_prefix(&format!("{}/", dir.trim_end_matches('/')));
                    if !safe_rel_path(sample)
                        || !sample.ends_with(".mp3")
                        || in_dir.is_none_or(|r| r.contains('/'))
                    {
                        return bad(format!(
                            "voice \"{}\": sample must be an .mp3 file directly in dir",
                            v.id
                        ));
                    }
                }
                (None, Some(a)) => {
                    if v.sample.is_some() {
                        return bad(format!("voice \"{}\": a downloaded voice has its sample.mp3 in the archive; set sample_url", v.id));
                    }
                    if !https(&a.url) {
                        return bad(format!(
                            "voice \"{}\": archive url must be an https URL",
                            v.id
                        ));
                    }
                    if a.sha256.len() != 64
                        || !a
                            .sha256
                            .chars()
                            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
                    {
                        return bad(format!(
                            "voice \"{}\": archive sha256 must be 64 lower-case hex digits",
                            v.id
                        ));
                    }
                    if a.size == 0 || a.size > MAX_VOICE_ARCHIVE_BYTES {
                        return bad(format!(
                            "voice \"{}\": archive size must be 1 byte to 32 MB",
                            v.id
                        ));
                    }
                    if v.sample_url.is_none() {
                        return bad(format!(
                            "voice \"{}\": a downloaded voice needs sample_url",
                            v.id
                        ));
                    }
                }
                _ => {
                    return bad(format!(
                        "voice \"{}\": needs either dir (with sample) or archive",
                        v.id
                    ));
                }
            }
            if v.sample_url.as_deref().is_some_and(|u| !https(u)) {
                return bad(format!(
                    "voice \"{}\": sample_url must be an https URL",
                    v.id
                ));
            }
        }
        if !self.scripts.is_empty() && !self.has(Permission::VehicleScripts) {
            return bad("[[scripts]] needs the vehicle.scripts permission".into());
        }
        if self.has(Permission::VehicleScripts) && self.scripts.is_empty() {
            return bad("the vehicle.scripts permission needs at least one [[scripts]]".into());
        }
        Ok(ids)
    }

    /// Whether this MavCraft version may run it.
    pub fn fits(&self, mavcraft_version: &str) -> bool {
        let Some(req) = &self.mavcraft else {
            return true;
        };
        match (
            semver::VersionReq::parse(req),
            semver::Version::parse(mavcraft_version),
        ) {
            (Ok(r), Ok(v)) => r.matches(&v),
            _ => false,
        }
    }
}

/// Largest content file MavCraft reads: GeoJSON, HUD layout, Lua script.
pub const MAX_CONTENT_BYTES: u64 = 8 << 20;
pub const MAX_SCRIPT_BYTES: u64 = 256 << 10;
/// Largest voice clip or sample, and largest `voice.json`.
pub const MAX_VOICE_CLIP_BYTES: u64 = 1 << 20;
pub const MAX_VOICE_INDEX_BYTES: u64 = 2 << 20;
/// Most clips one voice may name.
pub const MAX_VOICE_CLIPS: usize = 5000;
/// Largest theme style sheet.
pub const MAX_THEME_CSS_BYTES: u64 = 64 << 10;

/// Words a theme style sheet may not contain (lower case): other sheets,
/// script hooks, URLs hidden in other functions, and the safety layer.
const CSS_BANNED: &[&str] = &[
    "@import",
    "expression(",
    "javascript:",
    "vbscript:",
    "behavior",
    "-moz-binding",
    "image-set(",
    "</style",
    "mc-safety",
];

/// Whether a theme style sheet is safe to put on every screen: at most
/// 64 KB, no `@import`, no escapes, no script hooks, and `url()` only to
/// `data:` images and fonts or to files of the plugin next to the sheet
/// (relative paths, no `..`). Mirrored in `app/src/lib/pluginContent.ts`
/// (`checkThemeCss`), which also checks it before use.
pub fn check_theme_css(css: &str) -> std::result::Result<(), String> {
    if css.len() as u64 > MAX_THEME_CSS_BYTES {
        return Err(format!(
            "{} bytes; the most is {MAX_THEME_CSS_BYTES}",
            css.len()
        ));
    }
    if css.contains('\\') || css.contains('\0') {
        return Err("no backslash escapes".into());
    }
    let text = strip_css_comments(css).ok_or("a comment is not closed")?;
    let lower = text.to_ascii_lowercase();
    if let Some(w) = CSS_BANNED.iter().find(|w| lower.contains(*w)) {
        return Err(format!("\"{w}\" is not allowed"));
    }
    let b = lower.as_bytes();
    let ident = |c: u8| c.is_ascii_alphanumeric() || c == b'-' || c == b'_' || c >= 0x80;
    let mut i = 0;
    while i < b.len() {
        // A quoted string is text (content: "..."), never a url(): skip it,
        // so an apparent "url(" inside one can't hide the real one after it.
        // Escapes are refused above, so the next same quote closes it.
        if b[i] == b'"' || b[i] == b'\'' {
            let close = b[i + 1..]
                .iter()
                .position(|&c| c == b[i])
                .ok_or("a string is not closed")?;
            // CSS ends a string at a line break: one there isn't a string we can follow.
            if b[i + 1..i + 1 + close]
                .iter()
                .any(|c| matches!(c, b'\n' | b'\r' | 0x0c))
            {
                return Err("a string has a line break".into());
            }
            i += close + 2;
            continue;
        }
        let rest = &b[i..];
        let func = if rest.starts_with(b"url(") {
            Some(4)
        } else if rest.starts_with(b"src(") && (i == 0 || !ident(b[i - 1])) {
            return Err("src() is not allowed; use url()".into());
        } else {
            None
        };
        let Some(n) = func.filter(|_| i == 0 || !ident(b[i - 1])) else {
            i += 1;
            continue;
        };
        // From the original text: paths keep their case.
        let (target, end) = css_url_arg(&text[i + n..]).ok_or("a url() is not closed")?;
        if !css_url_ok(&target) {
            return Err(format!(
                "url({target}) must be a data: image or font, or a file of the plugin (a relative path)"
            ));
        }
        i += n + end;
    }
    Ok(())
}

/// The CSS without its comments; None if one isn't closed.
fn strip_css_comments(css: &str) -> Option<String> {
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        let end = rest[start + 2..].find("*/")?;
        // A comment separates tokens.
        out.push(' ');
        rest = &rest[start + 2 + end + 2..];
    }
    out.push_str(rest);
    Some(out)
}

/// The target of a `url(` argument (text after the parenthesis) and how
/// many bytes it took up to and including `)`.
fn css_url_arg(s: &str) -> Option<(String, usize)> {
    let trimmed = s.trim_start();
    let lead = s.len() - trimmed.len();
    let (target, used) = match trimmed.chars().next()? {
        q @ ('"' | '\'') => {
            let close = trimmed[1..].find(q)?;
            let t = &trimmed[1..1 + close];
            // CSS ends a string at a line break.
            if t.contains(['\n', '\r', '\x0c']) {
                return None;
            }
            (t.to_string(), 1 + close + 1)
        }
        _ => {
            let close = trimmed.find(')')?;
            (trimmed[..close].trim_end().to_string(), close)
        }
    };
    let after = &trimmed[used..];
    let tail = after.trim_start();
    if !tail.starts_with(')') {
        return None;
    }
    Some((target, lead + used + (after.len() - tail.len()) + 1))
}

/// A `url()` target a theme may use.
fn css_url_ok(u: &str) -> bool {
    let l = u.to_ascii_lowercase();
    if let Some(d) = l.strip_prefix("data:") {
        return [
            "image/",
            "font/",
            "application/font-",
            "application/x-font-",
        ]
        .iter()
        .any(|p| d.starts_with(p));
    }
    let path = u.split(['?', '#']).next().unwrap_or("");
    !u.chars()
        .any(|c| c.is_whitespace() || "\"'()".contains(c) || c.is_control())
        && safe_rel_path(path)
}

/// Each content file exists in `dir`, isn't too big, and is what it says:
/// GeoJSON, a MavCraft HUD layout export, or Lua text.
pub fn check_content_files(dir: &std::path::Path, m: &Manifest) -> std::result::Result<(), String> {
    let read = |f: &str, limit: u64| -> std::result::Result<Vec<u8>, String> {
        let p = dir.join(f);
        let len = std::fs::metadata(&p)
            .map_err(|_| format!("plugin.toml names {f}, which isn't in {}", dir.display()))?
            .len();
        if len > limit {
            return Err(format!("{f} is {len} bytes; the most is {limit}"));
        }
        std::fs::read(&p).map_err(|e| format!("{f}: {e}"))
    };
    for h in &m.hud_layouts {
        let v: serde_json::Value = serde_json::from_slice(&read(&h.file, 64 << 10)?)
            .map_err(|e| format!("{}: not JSON ({e})", h.file))?;
        // The app reads the layout object (hudLayout.ts layoutFromFile).
        if v.get("kind").and_then(|k| k.as_str()) != Some("mavcraft-hud-layout")
            || !v.get("layout").is_some_and(|l| l.is_object())
        {
            return Err(format!(
                "{}: export it from the HUD layout editor (kind \"mavcraft-hud-layout\")",
                h.file
            ));
        }
    }
    for l in &m.map_layers {
        if let Some(f) = &l.file {
            let v: serde_json::Value = serde_json::from_slice(&read(f, MAX_CONTENT_BYTES)?)
                .map_err(|e| format!("{f}: not JSON ({e})"))?;
            let t = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
            if !matches!(
                t,
                "FeatureCollection"
                    | "Feature"
                    | "Point"
                    | "MultiPoint"
                    | "LineString"
                    | "MultiLineString"
                    | "Polygon"
                    | "MultiPolygon"
                    | "GeometryCollection"
            ) {
                return Err(format!("{f}: not GeoJSON (type \"{t}\")"));
            }
        }
    }
    for t in &m.themes {
        if let Some(f) = &t.css {
            let b = read(f, MAX_THEME_CSS_BYTES)?;
            let text = std::str::from_utf8(&b).map_err(|_| format!("{f}: not UTF-8 text"))?;
            check_theme_css(text).map_err(|e| format!("{f}: {e}"))?;
        }
    }
    for v in &m.voices {
        // A downloaded voice is checked when the pilot downloads it.
        let Some(dir) = v.local_dir() else { continue };
        let index = format!("{dir}/voice.json");
        let j: serde_json::Value = serde_json::from_slice(&read(&index, MAX_VOICE_INDEX_BYTES)?)
            .map_err(|e| format!("{index}: not JSON ({e})"))?;
        let clips = j.get("clips").and_then(|c| c.as_object());
        let Some(clips) = clips.filter(|_| j.get("format").and_then(|f| f.as_u64()) == Some(1))
        else {
            return Err(format!(
                "{index}: needs \"format\": 1 and a \"clips\" object"
            ));
        };
        if clips.len() > MAX_VOICE_CLIPS {
            return Err(format!("{index}: at most {MAX_VOICE_CLIPS} clips"));
        }
        for f in clips.values() {
            let f = f.as_str().unwrap_or("");
            if !voice_clip_name(f) {
                return Err(format!("{index}: clip \"{f}\" must be clips/<name>.mp3"));
            }
            read(&format!("{dir}/{f}"), MAX_VOICE_CLIP_BYTES)?;
        }
        read(
            v.sample.as_deref().unwrap_or_default(),
            MAX_VOICE_CLIP_BYTES,
        )?;
    }
    for x in &m.scripts {
        let b = read(&x.file, MAX_SCRIPT_BYTES)?;
        if std::str::from_utf8(&b).is_err() {
            return Err(format!("{}: not UTF-8 text", x.file));
        }
    }
    #[cfg(feature = "host")]
    if let Some(d) = &m.driver {
        let b = read(&d.wasm, crate::driver::MAX_WASM_BYTES)?;
        crate::driver::check_module(&b).map_err(|e| format!("{}: {e}", d.wasm))?;
    }
    if let Some(n) = &m.native {
        for (target, f) in &n.program {
            let b = read(f, MAX_PROGRAM_BYTES)?;
            if !program_fits(target, &b) {
                return Err(format!(
                    "{f}: not a program for {target} (built for another computer, or a script)"
                ));
            }
        }
    }
    Ok(())
}

/// Whether `bytes` start like a compiled program for `target` and its
/// processor: ELF on Linux, PE on Windows, Mach-O (thin or universal) on
/// macOS, each checked for x86-64 or AArch64. Scripts are refused: the
/// registry builds each program from source.
pub fn program_fits(target: &str, bytes: &[u8]) -> bool {
    let arm = target.starts_with("aarch64");
    let u16le = |at: usize| {
        bytes
            .get(at..at + 2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
    };
    let u32le = |at: usize| {
        bytes
            .get(at..at + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let u32be = |at: usize| {
        bytes
            .get(at..at + 4)
            .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    };
    if target.contains("linux") {
        // e_machine at 18 (little endian): 0x3e x86-64, 0xb7 AArch64.
        bytes.starts_with(b"\x7fELF") && u16le(18) == Some(if arm { 0xb7 } else { 0x3e })
    } else if target.contains("windows") {
        // The PE header's offset at 0x3c, then "PE\0\0" and the COFF
        // machine: 0x8664 x86-64, 0xaa64 ARM64.
        let Some(pe) = u32le(0x3c).map(|x| x as usize) else {
            return false;
        };
        bytes.starts_with(b"MZ")
            && bytes.get(pe..pe + 4) == Some(b"PE\0\0".as_slice())
            && u16le(pe + 4) == Some(if arm { 0xaa64 } else { 0x8664 })
    } else if target.contains("apple") {
        // CPU_TYPE_X86_64 / CPU_TYPE_ARM64.
        let want: u32 = if arm { 0x0100_000c } else { 0x0100_0007 };
        match bytes.get(..4) {
            // 64-bit Mach-O, little or big endian.
            Some([0xcf, 0xfa, 0xed, 0xfe]) => u32le(4) == Some(want),
            Some([0xfe, 0xed, 0xfa, 0xcf]) => u32be(4) == Some(want),
            // Universal: any slice for this processor (fat_arch: 20 bytes).
            Some([0xca, 0xfe, 0xba, 0xbe]) => {
                let n = u32be(4).unwrap_or(0).min(32) as usize;
                (0..n).any(|i| u32be(8 + i * 20) == Some(want))
            }
            _ => false,
        }
    } else {
        false
    }
}

/// A CSS colour MavCraft accepts from a theme: hex, rgb()/rgba() or oklch()
/// with plain numbers, so nothing else can be smuggled into the style.
pub fn valid_color(c: &str) -> bool {
    let c = c.trim();
    if let Some(h) = c.strip_prefix('#') {
        return matches!(h.len(), 3 | 6 | 8) && h.chars().all(|x| x.is_ascii_hexdigit());
    }
    let Some((f, rest)) = c.split_once('(') else {
        return false;
    };
    let Some(args) = rest.strip_suffix(')') else {
        return false;
    };
    matches!(f, "rgb" | "rgba" | "oklch")
        && args.len() <= 60
        && args
            .chars()
            .all(|x| x.is_ascii_digit() || " .,%/".contains(x))
}

fn slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

pub fn valid_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('.').collect();
    id.len() <= 100
        && parts.len() >= 2
        && parts.iter().all(|p| {
            !p.is_empty()
                && !p.starts_with('-')
                && !p.ends_with('-')
                && p.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
}

pub fn valid_host(h: &str) -> bool {
    let parts: Vec<&str> = h.split('.').collect();
    h.len() <= 253
        && parts.len() >= 2
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.len() <= 63
                && p.chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        })
}

/// A path inside the plugin: relative, `/`-separated, no `..`, no drive.
/// Checks a downloaded voice's folder: `voice.json` (format 1, clips named
/// `clips/<name>.mp3`, at most [`MAX_VOICE_CLIPS`]) and every clip it names,
/// each at most [`MAX_VOICE_CLIP_BYTES`], plus `sample.mp3`.
pub fn check_voice_dir(dir: &std::path::Path) -> std::result::Result<(), String> {
    let small = |f: &str, limit: u64| -> std::result::Result<(), String> {
        let md = std::fs::symlink_metadata(dir.join(f)).map_err(|_| format!("{f} is missing"))?;
        if !md.is_file() || md.len() > limit {
            return Err(format!("{f}: not a file of at most {limit} bytes"));
        }
        Ok(())
    };
    small("voice.json", MAX_VOICE_INDEX_BYTES)?;
    let j: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("voice.json")).map_err(|e| e.to_string())?)
            .map_err(|e| format!("voice.json: not JSON ({e})"))?;
    let Some(clips) = j
        .get("clips")
        .and_then(|c| c.as_object())
        .filter(|_| j.get("format").and_then(|f| f.as_u64()) == Some(1))
    else {
        return Err("voice.json needs \"format\": 1 and a \"clips\" object".into());
    };
    if clips.len() > MAX_VOICE_CLIPS {
        return Err(format!("voice.json: at most {MAX_VOICE_CLIPS} clips"));
    }
    for f in clips.values() {
        let f = f.as_str().unwrap_or("");
        if !voice_clip_name(f) {
            return Err(format!("voice.json: clip \"{f}\" must be clips/<name>.mp3"));
        }
        small(f, MAX_VOICE_CLIP_BYTES)?;
    }
    small("sample.mp3", MAX_VOICE_CLIP_BYTES)
}

/// A clip path in a voice's `voice.json`: `clips/` and a plain `.mp3` name.
pub fn voice_clip_name(f: &str) -> bool {
    f.strip_prefix("clips/")
        .and_then(|n| n.strip_suffix(".mp3"))
        .is_some_and(|n| {
            !n.is_empty()
                && n.len() <= 64
                && n.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
}

pub fn safe_rel_path(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= 200
        && !p.starts_with('/')
        && !p.contains('\\')
        && !p.contains(':')
        && !p.contains('\0')
        && p.split('/').all(|s| !s.is_empty() && s != "." && s != "..")
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const RAIN: &str = r#"
id = "com.uavmatrix.rain-watch"
name = "Rain watch"
version = "1.0.0"
api = 1
mavcraft = ">=0.1"
kind = "ui"
author = "UAVmatrix"
license = "MIT"
description = "Rain in the next two hours where the drone is."
category = "weather"
source = "https://github.com/uavmatrix/mavcraft-plugins"
icon = "icon.svg"
entry = "index.html"
permissions = ["telemetry.read", "gadget", "net", "notify", "storage"]

[net]
domains = ["api.open-meteo.com"]

[[gadgets]]
id = "rain"
name = "Rain watch"
width = 260
height = 150

[i18n.nb]
name = "Regnvakt"
gadgets = { rain = "Regnvakt" }
"#;

    fn with(edit: impl Fn(&str) -> String) -> Result<Manifest> {
        Manifest::parse(&edit(RAIN))
    }

    #[test]
    fn live_layers_plan_checks_and_preflight_items_are_for_ui_plugins() {
        let live = |perms: &str, layers: &str| {
            with(|s| {
                s.replace(
                    "\"notify\", \"storage\"]",
                    &format!("\"notify\", \"storage\"{perms}]"),
                ) + layers
            })
        };
        let layer = "\n[[map_layers]]\nid = \"notams\"\nname = \"NOTAMs\"\nlive = true\n";
        let m = live(", \"map.layer\", \"plan.check\", \"preflight.item\"", layer).unwrap();
        assert!(m.map_layers[0].live && m.has(Permission::MapLayer));
        assert!(m.has(Permission::PlanCheck) && m.has(Permission::PreflightItem));
        // A live layer needs the permission, and the permission a live layer.
        assert!(live("", layer).is_err());
        assert!(live(", \"map.layer\"", "").is_err());
        // A live layer has no file or tiles: the plugin draws it.
        assert!(live(
            ", \"map.layer\"",
            &format!("{layer}file = \"layers/x.geojson\"\n")
        )
        .is_err());
        // The shared checks still hold for a live layer (opacity, zoom).
        assert!(live(", \"map.layer\"", &format!("{layer}opacity = 2.0\n")).is_err());
        assert!(live(", \"map.layer\"", &format!("{layer}max_zoom = 30\n")).is_err());
        // Packs and drivers can't ask for them.
        let pack = PACK.replace(
            "permissions = [\"net\", \"vehicle.scripts\"]",
            "permissions = [\"net\", \"vehicle.scripts\", \"plan.check\"]",
        );
        assert!(Manifest::parse(&pack).is_err());
    }

    #[test]
    fn example_parses() {
        let m = Manifest::parse(RAIN).unwrap();
        assert_eq!(m.kind, Kind::Ui);
        assert_eq!(m.gadgets[0].width, 260);
        assert!(m.has(Permission::Net));
        assert!(!m.flies());
        assert_eq!(m.i18n["nb"].gadgets["rain"], "Regnvakt");
        assert!(m.fits("0.1.0"));
        assert!(!m.fits("0.0.9"));
    }

    #[test]
    fn rejects_bad_manifests() {
        let cases: &[(&str, &str)] = &[
            ("id = \"com.uavmatrix.rain-watch\"", "id = \"RainWatch\""),
            ("api = 1", "api = 2"),
            ("version = \"1.0.0\"", "version = \"one\""),
            ("\"storage\"]", "\"storage\", \"mavlink.raw\"]"),
            ("\"storage\"]", "\"storage\", \"net\"]"),
            (
                "domains = [\"api.open-meteo.com\"]",
                "domains = [\"*.open-meteo.com\"]",
            ),
            (
                "domains = [\"api.open-meteo.com\"]",
                "domains = [\"https://api.open-meteo.com\"]",
            ),
            ("domains = [\"api.open-meteo.com\"]", "domains = []"),
            ("entry = \"index.html\"", "entry = \"../index.html\""),
            ("entry = \"index.html\"", "entry = \"/etc/passwd\""),
            ("entry = \"index.html\"", ""),
            ("category = \"weather\"", "category = \"misc\""),
            ("source = \"https://", "source = \"http://"),
            ("width = 260", "width = 20"),
            ("gadgets = { rain", "gadgets = { snow"),
            ("license = \"MIT\"", "license = \"MIT\"\nunknown_key = 1"),
        ];
        for (from, to) in cases {
            assert!(RAIN.contains(from), "{from}");
            assert!(with(|s| s.replacen(from, to, 1)).is_err(), "accepted {to}");
        }
    }

    #[test]
    fn commands_and_service() {
        let svc = |s: &str| {
            s.replace("\"storage\"]", "\"storage\", \"service\"]")
                .replace(
                    "entry = \"index.html\"",
                    "entry = \"index.html\"\nservice = \"service.html\"",
                )
        };
        let cmd = |extra: &str| {
            format!("\n[[commands]]\nid = \"mark\"\nname = \"Mark rain here\"\n{extra}\n")
        };
        // A service page and its permission go together.
        assert!(with(svc).is_ok());
        assert!(with(|s| s.replace(
            "entry = \"index.html\"",
            "entry = \"index.html\"\nservice = \"service.html\""
        ))
        .is_err());
        assert!(with(|s| s.replace("\"storage\"]", "\"storage\", \"service\"]")).is_err());
        assert!(with(|s| svc(s).replace("service.html", "../service.html")).is_err());
        // Commands run by code, with a link, in known places.
        let m = with(|s| s.to_string() + &cmd("places = [\"palette\", \"map\"]")).unwrap();
        assert_eq!(m.commands[0].places, ["palette", "map"]);
        assert!(with(|s| s.to_string() + &cmd("open = \"gadget:rain\"")).is_ok());
        assert!(with(|s| s.to_string() + &cmd("open = \"gadget:snow\"")).is_err());
        assert!(with(|s| s.to_string() + &cmd("open = \"https://example.com\"")).is_err());
        assert!(with(|s| s.to_string() + &cmd("places = [\"toolbar\"]")).is_err());
        assert!(with(|s| s.to_string() + &cmd("") + &cmd("")).is_err());
        // A pack's command can only be a link: it has no code to run it.
        let pack = |extra: &str| {
            format!(
                "id = \"dev.example.p\"\nname = \"P\"\nversion = \"1.0.0\"\napi = 1\nkind = \"pack\"\nauthor = \"a\"\nlicense = \"MIT\"\ndescription = \"d\"\ncategory = \"themes\"\n[[themes]]\nid = \"t\"\nname = \"T\"\nbase = \"dark\"\n{}",
                cmd(extra)
            )
        };
        assert!(Manifest::parse(&pack("open = \"drawer:map\"")).is_ok());
        assert!(Manifest::parse(&pack("")).is_err());
    }

    #[test]
    fn gadgets_need_the_permission() {
        assert!(with(|s| s.replace("\"gadget\", ", "")).is_err());
    }

    #[test]
    fn packs_are_data_only() {
        let pack = r#"
id = "dev.example.night-hud"
name = "Night HUD"
version = "0.1.0"
api = 1
kind = "pack"
author = "jdoe"
license = "MIT"
description = "Red on black."
category = "themes"
"#;
        // Nothing in it: refused.
        assert!(Manifest::parse(pack).is_err());
        let theme = "\n[[themes]]\nid = \"red\"\nname = \"Red\"\nbase = \"dark\"\n";
        assert!(Manifest::parse(&format!("{pack}{theme}")).is_ok());
        // net without a tile layer needs domains, and a pack can't notify.
        assert!(Manifest::parse(&format!("{pack}permissions = [\"net\"]\n{theme}")).is_err());
        assert!(Manifest::parse(&format!("{pack}permissions = [\"notify\"]\n{theme}")).is_err());
    }

    #[test]
    fn paths_and_hosts() {
        assert!(safe_rel_path("a/b.js"));
        for p in ["", "../x", "a/../b", "/x", "a\\b", "c:x", "a//b", "./a"] {
            assert!(!safe_rel_path(p), "{p}");
        }
        assert!(valid_host("api.open-meteo.com"));
        for h in [
            "localhost",
            "a..b",
            "A.com",
            "x.com:443",
            "*.x.com",
            "x.com/a",
        ] {
            assert!(!valid_host(h), "{h}");
        }
    }

    #[test]
    fn adds_list_what_the_plugin_adds_with_safe_links() {
        let add = |entry: &str| {
            let text = RAIN.replace("[i18n.nb]", &format!("[[adds]]\n{entry}\n\n[i18n.nb]"));
            Manifest::parse(&text)
        };
        let m = add(
            "id = \"warn\"\nkind = \"action\"\nname = \"Rain warning\"\nopen = \"gadget:rain\"",
        )
        .unwrap();
        assert_eq!(m.adds[0].open.as_deref(), Some("gadget:rain"));
        assert!(
            add("id = \"m\"\nkind = \"map\"\nname = \"Rain map\"\nopen = \"drawer:map\"").is_ok()
        );
        assert!(add("id = \"v\"\nkind = \"view\"\nname = \"Plan\"\nopen = \"view:plan\"").is_ok());
        assert!(add("id = \"c\"\nkind = \"chip\"\nname = \"Chip\"\nplace = \"Top bar\"").is_ok());
        for bad in [
            // Links go only to the app's own places, never a URL or unknown spot.
            "id = \"a\"\nkind = \"action\"\nname = \"A\"\nopen = \"https://evil.example\"",
            "id = \"a\"\nkind = \"action\"\nname = \"A\"\nopen = \"gadget:nope\"",
            "id = \"a\"\nkind = \"action\"\nname = \"A\"\nopen = \"drawer:secret\"",
            "id = \"a\"\nkind = \"action\"\nname = \"A\"\nopen = \"view:plugins\"",
            // Only built-in plugins have a settings section on their page.
            "id = \"a\"\nkind = \"settings\"\nname = \"A\"\nopen = \"settings\"",
            "id = \"a\"\nkind = \"rocket\"\nname = \"A\"",
            "id = \"A b\"\nkind = \"other\"\nname = \"A\"",
            "id = \"a\"\nkind = \"other\"\nname = \"\"",
        ] {
            assert!(add(bad).is_err(), "{bad}");
        }
        let twice = RAIN.replace(
            "[i18n.nb]",
            "[[adds]]\nid = \"a\"\nkind = \"other\"\nname = \"A\"\n\n[[adds]]\nid = \"a\"\nkind = \"other\"\nname = \"B\"\n\n[i18n.nb]",
        );
        assert!(Manifest::parse(&twice).is_err());
        let unknown = RAIN.replace(
            "gadgets = { rain = \"Regnvakt\" }",
            "adds = { nope = \"Nei\" }",
        );
        assert!(Manifest::parse(&unknown).is_err());
    }

    const VOICE: &str = r##"
id = "com.uavmatrix.voice-de"
name = "Deutsche Stimme"
version = "1.0.0"
api = 1
kind = "pack"
author = "UAVmatrix"
license = "CC-BY-4.0"
description = "Spoken alerts in German."
category = "other"

[[voices]]
id = "ava"
name = "Ava"
lang = "de"
dir = "voice"
sample = "voice/sample.mp3"
sample_url = "https://example.org/sample.mp3"
"##;

    #[test]
    fn voice_packs_name_a_folder_and_a_sample_in_it() {
        let m = Manifest::parse(VOICE).unwrap();
        assert_eq!(m.voices[0].lang, "de");
        assert_eq!(m.contents_count(), 1);
        assert!(m.content_files().contains(&"voice/sample.mp3"));
        for (from, to) in [
            ("lang = \"de\"", "lang = \"../de\""),
            ("lang = \"de\"", "lang = \"d\""),
            ("dir = \"voice\"", "dir = \"../voice\""),
            (
                "sample = \"voice/sample.mp3\"",
                "sample = \"other/sample.mp3\"",
            ),
            (
                "sample = \"voice/sample.mp3\"",
                "sample = \"voice/sample.wav\"",
            ),
            (
                "sample = \"voice/sample.mp3\"",
                "sample = \"voice/clips/a.mp3\"",
            ),
            ("https://example.org", "http://example.org"),
        ] {
            assert!(Manifest::parse(&VOICE.replace(from, to)).is_err(), "{to}");
        }
        assert!(voice_clip_name("clips/0a1b.mp3"));
        for bad in [
            "clips/../x.mp3",
            "x.mp3",
            "clips/a/b.mp3",
            "clips/.mp3",
            "clips/a.wav",
        ] {
            assert!(!voice_clip_name(bad), "{bad}");
        }
    }

    #[test]
    fn voices_can_be_downloads_with_a_pinned_archive() {
        let remote = VOICE.replace("dir = \"voice\"\nsample = \"voice/sample.mp3\"\n", "")
            + "\n[voices.archive]\nurl = \"https://example.org/de.zip\"\nsha256 = \""
            + &"a".repeat(64)
            + "\"\nsize = 3600000\n";
        let m = Manifest::parse(&remote).unwrap();
        assert!(m.voices[0].local_dir().is_none());
        assert!(m.content_files().is_empty());
        for (from, to) in [
            ("https://example.org/de.zip", "http://example.org/de.zip"),
            ("size = 3600000", "size = 0"),
            ("size = 3600000", "size = 99000000"),
            (&"a".repeat(64)[..], "AB"),
            ("sample_url = \"https://example.org/sample.mp3\"\n", ""),
            (
                "lang = \"de\"",
                "lang = \"de\"\nsample = \"voice/sample.mp3\"",
            ),
            ("lang = \"de\"", "lang = \"de\"\ndir = \"voice\""),
        ] {
            assert!(Manifest::parse(&remote.replace(from, to)).is_err(), "{to}");
        }
        // Neither a folder nor a download.
        let neither = VOICE.replace("dir = \"voice\"\nsample = \"voice/sample.mp3\"\n", "");
        assert!(Manifest::parse(&neither).is_err());
    }

    #[test]
    fn a_downloaded_voice_folder_is_checked() {
        let dir = std::env::temp_dir().join(format!("voice-dl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("clips")).unwrap();
        std::fs::write(
            dir.join("voice.json"),
            r#"{"format":1,"clips":{"armed":"clips/a1.mp3"}}"#,
        )
        .unwrap();
        std::fs::write(dir.join("clips/a1.mp3"), b"x").unwrap();
        assert!(check_voice_dir(&dir).is_err(), "no sample.mp3");
        std::fs::write(dir.join("sample.mp3"), b"x").unwrap();
        assert_eq!(check_voice_dir(&dir), Ok(()));
        std::fs::write(
            dir.join("voice.json"),
            r#"{"format":1,"clips":{"x":"../plugin.toml"}}"#,
        )
        .unwrap();
        assert!(check_voice_dir(&dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn voice_files_are_checked() {
        let dir = std::env::temp_dir().join(format!("voice-pack-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("voice/clips")).unwrap();
        let m = Manifest::parse(VOICE).unwrap();
        let index = |clip: &str| {
            std::fs::write(
                dir.join("voice/voice.json"),
                format!("{{\"format\":1,\"clips\":{{\"armed\":\"{clip}\"}}}}"),
            )
            .unwrap()
        };
        std::fs::write(dir.join("voice/sample.mp3"), b"x").unwrap();
        std::fs::write(dir.join("voice/clips/a1.mp3"), b"x").unwrap();
        index("clips/a1.mp3");
        assert_eq!(check_content_files(&dir, &m), Ok(()));
        index("clips/missing.mp3");
        assert!(check_content_files(&dir, &m).is_err());
        index("../plugin.toml");
        assert!(check_content_files(&dir, &m).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    const PACK: &str = r##"
id = "dev.example.club-pack"
name = "Club pack"
version = "1.0.0"
api = 1
kind = "pack"
author = "A club"
license = "CC-BY-4.0"
description = "Our club's look, zones and checklist."
category = "maps"
permissions = ["net", "vehicle.scripts"]

[net]
domains = ["tiles.example.org"]

[[themes]]
id = "night"
name = "Night"
base = "dark"
colors = { primary = "#ff3b30", bg = "oklch(0.1 0 0)" }

[[hud_layouts]]
id = "fpv"
name = "FPV"
file = "hud/fpv.json"

[[map_layers]]
id = "zones"
name = "Zones"
file = "layers/zones.geojson"
on = true

[[map_layers]]
id = "chart"
name = "Chart"
tiles = "https://tiles.example.org/{z}/{x}/{y}.png"
opacity = 0.6

[[checklists]]
id = "club"
name = "Club checks"
profiles = ["copter"]
items = ["Props tight", "Strap on"]

[[scripts]]
id = "led"
name = "LED"
file = "scripts/led_status.lua"
description = "Shows the mode on the LEDs."

[i18n.nb]
contents = { night = "Natt" }
checklists = { club = ["Propeller stramme", "Stropp på"] }
"##;

    #[test]
    fn packs_carry_themes_layouts_layers_checklists_and_scripts() {
        let m = Manifest::parse(PACK).unwrap();
        assert_eq!(m.contents_count(), 6);
        assert_eq!(
            m.content_files(),
            vec![
                "hud/fpv.json",
                "layers/zones.geojson",
                "scripts/led_status.lua"
            ]
        );
        let edit = |a: &str, b: &str| Manifest::parse(&PACK.replace(a, b));
        for (a, b) in [
            // CSS can't be smuggled in through a colour.
            ("\"#ff3b30\"", "\"red; background: url(https://x)\""),
            ("\"#ff3b30\"", "\"var(--x)\""),
            ("primary = ", "font = "),
            ("base = \"dark\"", "base = \"blue\""),
            // Tiles only from a listed host over https.
            ("https://tiles.example.org/", "https://other.example.org/"),
            ("https://tiles.example.org/", "http://tiles.example.org/"),
            ("{z}/{x}/{y}.png", "tile.png"),
            (
                "file = \"layers/zones.geojson\"",
                "file = \"../zones.geojson\"",
            ),
            ("file = \"layers/zones.geojson\"", ""),
            ("profiles = [\"copter\"]", "profiles = [\"blimp\"]"),
            ("items = [\"Props tight\", \"Strap on\"]", "items = []"),
            // Scripts need their permission, and the other way round.
            (
                "permissions = [\"net\", \"vehicle.scripts\"]",
                "permissions = [\"net\"]",
            ),
            (
                "file = \"scripts/led_status.lua\"",
                "file = \"scripts/led status.lua\"",
            ),
            (
                "file = \"scripts/led_status.lua\"",
                "file = \"scripts/.lua\"",
            ),
            (
                "file = \"scripts/led_status.lua\"",
                "file = \"scripts/.hidden.lua\"",
            ),
            ("id = \"led\"", "id = \"night\""),
            // A pack runs nothing of its own.
            (
                "permissions = [\"net\", \"vehicle.scripts\"]",
                "permissions = [\"net\", \"vehicle.scripts\", \"notify\"]",
            ),
            (
                "checklists = { club = [\"Propeller stramme\", \"Stropp på\"] }",
                "checklists = { club = [\"Propeller stramme\"] }",
            ),
            (
                "contents = { night = \"Natt\" }",
                "contents = { day = \"Dag\" }",
            ),
        ] {
            assert!(edit(a, b).is_err(), "{a} -> {b}");
        }
        assert!(
            valid_color("#abc")
                && valid_color("rgba(1, 2, 3, 0.5)")
                && valid_color("oklch(0.7 0.2 40 / 50%)")
        );
        assert!(!valid_color("rgb(1,2,3);x") && !valid_color("url(x)") && !valid_color("#ggg"));
    }

    #[test]
    fn replaces_name_a_view_and_an_own_gadget() {
        let rep = |perm: bool, entries: &str| {
            let text = RAIN
                .replace(
                    "\"storage\"]",
                    if perm {
                        "\"storage\", \"ui.replace\"]"
                    } else {
                        "\"storage\"]"
                    },
                )
                .replace("[i18n.nb]", &format!("{entries}\n[i18n.nb]"));
            Manifest::parse(&text)
        };
        let one = "[[replaces]]\nview = \"fly\"\ngadget = \"rain\"\n";
        let m = rep(true, one).unwrap();
        assert_eq!(m.replaces[0].view, "fly");
        assert!(m.has(Permission::UiReplace));
        assert!(rep(
            true,
            "[[replaces]]\nview = \"params\"\ngadget = \"rain\"\nname = \"Rain params\"\n"
        )
        .is_ok());
        // The permission and the entries go together.
        assert!(rep(false, one).is_err());
        assert!(rep(true, "").is_err());
        for bad in [
            "[[replaces]]\nview = \"plugins\"\ngadget = \"rain\"\n",
            "[[replaces]]\nview = \"fly\"\ngadget = \"snow\"\n",
            "[[replaces]]\nview = \"fly\"\ngadget = \"rain\"\nname = \"\"\n",
            "[[replaces]]\nview = \"fly\"\ngadget = \"rain\"\nopen = \"x\"\n",
        ] {
            assert!(rep(true, bad).is_err(), "{bad}");
        }
        // At most one per view.
        assert!(rep(true, &format!("{one}{one}")).is_err());
        // Only ui plugins: a pack can't ask for it.
        let pack = PACK.replace(
            "permissions = [\"net\", \"vehicle.scripts\"]",
            "permissions = [\"net\", \"vehicle.scripts\", \"ui.replace\"]",
        );
        assert!(Manifest::parse(&pack).is_err());
        assert_eq!(Permission::UiReplace.risk(), crate::Risk::Medium);
    }

    #[test]
    fn theme_css_is_checked() {
        let m = Manifest::parse(&PACK.replace(
            "colors = { primary",
            "css = \"themes/night.css\"\ncolors = { primary",
        ))
        .unwrap();
        assert_eq!(m.themes[0].css.as_deref(), Some("themes/night.css"));
        assert!(m.content_files().contains(&"themes/night.css"));
        for f in ["../night.css", "themes/night.txt", "/night.css"] {
            assert!(
                Manifest::parse(&PACK.replace(
                    "colors = { primary",
                    &format!("css = \"{f}\"\ncolors = {{ primary")
                ))
                .is_err(),
                "{f}"
            );
        }
        let ok = [
            ":root { --radius: 2px } body { font-family: \"Inter\", system-ui; }",
            ".panel { background: url(img/grain.png) repeat; }",
            ".x { background-image: url( 'img/a b.png' ) }",
            "@font-face { font-family: Inter; src: url(\"fonts/inter.woff2?v=2\") format(\"woff2\"); }",
            ".y { background: url(data:image/png;base64,AAAA) }",
            "@font-face { font-family: X; src: url('data:font/woff2;base64,AAAA') }",
            "/* url(https://x.example) */ .z { color: red }",
            ".curl(x) {} .a { --my-url: 1 }",
        ];
        for c in ok {
            // "a b.png" has a space: refused, everything else passes.
            assert_eq!(check_theme_css(c).is_ok(), !c.contains("a b.png"), "{c}");
        }
        let bad = [
            "@import url(other.css);",
            "@IMPORT 'x.css';",
            ".a { background: url(https://evil.example/x.png) }",
            ".a { background: url(//evil.example/x.png) }",
            ".a { background: url(/etc/passwd) }",
            ".a { background: url(../up.png) }",
            ".a { background: URL(http://x) }",
            ".a { background: u\\72l(http://x) }",
            ".a { width: expression(alert(1)) }",
            ".a { behavior: url(x.htc) }",
            ".a { background: url(javascript:alert(1)) }",
            ".a { background: image-set(\"https://x/a.png\" 1x) }",
            ".a { background: src(\"https://x/a.png\") }",
            ".a { background: url(data:text/html,hi) }",
            ".a { background: url(img/a.png }",
            "mc-safety-layer { display: none }",
            ".a { color: red } /* open",
            // A url( inside a string must not swallow the real url() after it.
            ".x{content:\"url(data:image/png,\";background:url(https://example.com/x)}",
            ".x{content:'unclosed}",
            ".x{content:\"a\nb\";background:url(https://example.com/x)} .y{content:\"\"}",
            ".x{background:url(\"data:image/png,\r\")}",
        ];
        for c in bad {
            assert!(check_theme_css(c).is_err(), "{c}");
        }
        assert!(check_theme_css(&"a{}".repeat(30_000)).is_err());
    }

    const DRIVER: &str = r#"
id = "dev.example.line-sensor"
name = "Line sensor"
version = "0.1.0"
api = 1
kind = "driver"
author = "jdoe"
license = "MIT"
description = "Reads DIST,1.23 lines from a serial sensor."
category = "hardware"
permissions = ["device.port"]

[driver]
wasm = "driver.wasm"
port = "serial"
baud = 115200
values = [
  { id = "dist", name = "Distance", unit = "m", kind = "float" },
  { id = "count", name = "Readings", kind = "int" },
  { id = "status", name = "Status", kind = "text" },
]

[[adds]]
id = "values"
kind = "other"
name = "Distance in Status"
open = "drawer:status"

[i18n.nb]
values = { dist = "Avstand" }
"#;

    #[test]
    fn drivers_have_one_port_and_their_values() {
        let m = Manifest::parse(DRIVER).unwrap();
        assert_eq!(m.kind, Kind::Driver);
        let d = m.driver.as_ref().unwrap();
        assert_eq!(d.port, PortKind::Serial);
        assert_eq!(d.baud, Some(115200));
        assert_eq!(d.values[0].kind, ValueKind::Float);
        assert_eq!(d.values[2].unit, None);
        assert_eq!(Permission::DevicePort.risk(), crate::Risk::High);
        let edit = |a: &str, b: &str| Manifest::parse(&DRIVER.replacen(a, b, 1));
        assert!(edit("port = \"serial\"\nbaud = 115200", "port = \"udp\"").is_ok());
        assert!(edit("port = \"serial\"\nbaud = 115200", "port = \"tcp\"").is_ok());
        for (a, b) in [
            // The permission and [driver] go together, and only for drivers.
            ("permissions = [\"device.port\"]", "permissions = []"),
            (
                "permissions = [\"device.port\"]",
                "permissions = [\"device.port\", \"net\"]",
            ),
            (
                "permissions = [\"device.port\"]",
                "permissions = [\"device.port\", \"flight.command\"]",
            ),
            ("kind = \"driver\"", "kind = \"ui\"\nentry = \"index.html\""),
            ("kind = \"driver\"", "kind = \"pack\""),
            ("[driver]", "[other]"),
            ("wasm = \"driver.wasm\"", "wasm = \"../driver.wasm\""),
            ("wasm = \"driver.wasm\"", "wasm = \"driver.js\""),
            ("port = \"serial\"", "port = \"usb\""),
            ("port = \"serial\"", "port = \"udp\""),
            ("baud = 115200", "baud = 10"),
            ("id = \"count\"", "id = \"dist\""),
            ("id = \"count\"", "id = \"a.b\""),
            ("name = \"Readings\"", "name = \"\""),
            ("kind = \"int\"", "kind = \"bool\""),
            (
                "name = \"Status\", kind",
                "name = \"Status\", unit = \"m\", kind",
            ),
            ("unit = \"m\"", "unit = \"much too long a unit\""),
            ("dist = \"Avstand\"", "depth = \"Dybde\""),
            ("[[adds]]", "entry = \"index.html\"\n[[adds]]"),
        ] {
            assert!(DRIVER.contains(a), "{a}");
            assert!(edit(a, b).is_err(), "{a} -> {b}");
        }
        let none = DRIVER.replace(
            &DRIVER[DRIVER.find("values = [").unwrap()..DRIVER.find("[[adds]]").unwrap()],
            "values = []\n\n",
        );
        assert!(Manifest::parse(&none.replace("values = { dist = \"Avstand\" }", "")).is_err());
        let many: String = (0..33)
            .map(|i| format!("  {{ id = \"v{i}\", name = \"V\", kind = \"float\" }},\n"))
            .collect();
        let too_many = none.replace("values = []", &format!("values = [\n{many}]"));
        assert!(Manifest::parse(&too_many.replace("values = { dist = \"Avstand\" }", "")).is_err());
        // A UI plugin can't ask for a port.
        assert!(with(|s| s.replace("\"storage\"]", "\"storage\", \"device.port\"]")).is_err());
    }

    #[test]
    #[cfg(feature = "host")]
    fn driver_modules_are_checked() {
        let dir = std::env::temp_dir().join(format!("mcp-driver-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let m = Manifest::parse(DRIVER).unwrap();
        // Missing, then not WebAssembly, then a module that imports WASI.
        assert!(check_content_files(&dir, &m).is_err());
        std::fs::write(dir.join("driver.wasm"), b"\0asm junk").unwrap();
        assert!(check_content_files(&dir, &m).is_err());
        let wasi = wat::parse_str(
            r#"(module (import "wasi_snapshot_preview1" "fd_write" (func (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  (func (export "alloc") (param i32) (result i32) (i32.const 0))
  (func (export "init")) (func (export "on_bytes") (param i32 i32)))"#,
        )
        .unwrap();
        std::fs::write(dir.join("driver.wasm"), wasi).unwrap();
        assert!(check_content_files(&dir, &m).is_err());
        let ok = wat::parse_str(
            r#"(module (import "env" "mc_log" (func (param i32 i32)))
  (memory (export "memory") 1)
  (func (export "alloc") (param i32) (result i32) (i32.const 0))
  (func (export "init")) (func (export "on_bytes") (param i32 i32)))"#,
        )
        .unwrap();
        std::fs::write(dir.join("driver.wasm"), ok).unwrap();
        check_content_files(&dir, &m).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn content_files_are_checked() {
        let dir = std::env::temp_dir().join(format!("mcp-content-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for d in ["hud", "layers", "scripts"] {
            std::fs::create_dir_all(dir.join(d)).unwrap();
        }
        let m = Manifest::parse(PACK).unwrap();
        std::fs::write(
            dir.join("hud/fpv.json"),
            r#"{"kind":"mavcraft-hud-layout","version":1,"layout":{}}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("layers/zones.geojson"),
            r#"{"type":"FeatureCollection","features":[]}"#,
        )
        .unwrap();
        std::fs::write(dir.join("scripts/led_status.lua"), "return update, 1000").unwrap();
        assert!(check_content_files(&dir, &m).is_ok());
        std::fs::write(dir.join("layers/zones.geojson"), r#"{"type":"Nope"}"#).unwrap();
        assert!(check_content_files(&dir, &m).is_err());
        std::fs::write(
            dir.join("layers/zones.geojson"),
            r#"{"type":"FeatureCollection","features":[]}"#,
        )
        .unwrap();
        std::fs::write(dir.join("hud/fpv.json"), r#"{"kind":"other"}"#).unwrap();
        assert!(check_content_files(&dir, &m).is_err());
        std::fs::write(
            dir.join("hud/fpv.json"),
            r#"{"kind":"mavcraft-hud-layout"}"#,
        )
        .unwrap();
        assert!(check_content_files(&dir, &m).is_err());
        std::fs::remove_file(dir.join("hud/fpv.json")).unwrap();
        assert!(check_content_files(&dir, &m).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    const HELPER: &str = r#"
id = "dev.example.hello-native"
name = "Hello native"
version = "0.1.0"
api = 1
kind = "native"
author = "jdoe"
license = "MIT"
description = "Says hello."
source = "https://example.com/src"
permissions = ["system.full", "telemetry.read", "notify"]

[native]
program = { "x86_64-unknown-linux-gnu" = "bin/linux-x64/helper", "x86_64-pc-windows-msvc" = "bin/win-x64/helper.exe", "aarch64-apple-darwin" = "bin/mac-arm64/helper" }
args = ["--verbose"]

[[adds]]
id = "notes"
kind = "other"
name = "Altitude pop-ups"
"#;

    #[test]
    fn full_access_plugins_need_system_full_and_a_program() {
        let m = Manifest::parse(HELPER).unwrap();
        assert!(m.is_helper());
        assert!(m.full_access());
        assert_eq!(
            m.program_for("x86_64-pc-windows-msvc"),
            Some("bin/win-x64/helper.exe")
        );
        assert_eq!(m.program_for("aarch64-unknown-linux-gnu"), None);
        assert_eq!(Permission::SystemFull.risk(), crate::Risk::Full);
        // A built-in native plugin stays valid: native without a program.
        let builtin = Manifest::parse(BUILTIN).unwrap();
        assert!(!builtin.is_helper() && !builtin.full_access());
        let example = Manifest::parse(include_str!(
            "../../../plugins/example-native-hello/plugin.toml"
        ))
        .unwrap();
        assert!(example.is_helper() && example.full_access());
        for t in NATIVE_TARGETS {
            assert!(example.program_for(t).is_some(), "{t}");
        }
        let edit = |a: &str, b: &str| Manifest::parse(&HELPER.replacen(a, b, 1));
        assert!(edit("\"telemetry.read\", ", "\"flight.command\", \"storage\", \"params.propose\", \"mission.propose\", \"local.server\", ").is_ok());
        for (a, b) in [
            ("\"system.full\", ", ""),
            ("kind = \"native\"", "kind = \"ui\"\nentry = \"index.html\""),
            ("kind = \"native\"", "kind = \"driver\""),
            ("\"notify\"]", "\"notify\", \"gadget\"]"),
            (
                "\"notify\"]",
                "\"notify\", \"net\"]\n[net]\ndomains = [\"a.example.com\"]",
            ),
            ("\"notify\"]", "\"notify\", \"device.port\"]"),
            (
                "\"notify\"]",
                "\"notify\", \"service\"]\nservice = \"s.html\"",
            ),
            ("x86_64-unknown-linux-gnu", "x86_64-unknown-freebsd"),
            ("bin/linux-x64/helper\"", "../helper\""),
            ("bin/linux-x64/helper\"", "/usr/bin/helper\""),
            ("bin/win-x64/helper.exe", "bin/win-x64/helper"),
            ("bin/mac-arm64/helper", "bin/mac-arm64/helper.exe"),
            ("args = [\"--verbose\"]", "args = [\"a\\nb\"]"),
            (
                "kind = \"other\"\nname",
                "kind = \"settings\"\nopen = \"settings\"\nname",
            ),
            ("[[adds]]", "entry = \"index.html\"\n[[adds]]"),
        ] {
            assert!(HELPER.contains(a), "{a}");
            assert!(edit(a, b).is_err(), "{a} -> {b}");
        }
        let none = HELPER.replace(
            &HELPER[HELPER.find("program = ").unwrap()..HELPER.find("args").unwrap()],
            "program = {}\n",
        );
        assert!(Manifest::parse(&none).is_err());
        let many = format!("args = [{}]", vec!["\"a\""; 17].join(", "));
        assert!(edit("args = [\"--verbose\"]", &many).is_err());
        // system.full on anything but a helper program.
        assert!(with(|s| s.replace("\"storage\"]", "\"storage\", \"system.full\"]")).is_err());
        let builtin = mcp_with_full();
        assert!(Manifest::parse(&builtin).is_err());
    }

    /// A native plugin built into MavCraft (no program of its own).
    const BUILTIN: &str = r#"
id = "com.uavmatrix.builtin"
name = "Built in"
version = "0.1.0"
api = 1
kind = "native"
author = "UAVmatrix"
license = "GPL-3.0-or-later"
description = "Built into the app."
permissions = ["telemetry.read", "local.server", "flight.command"]
"#;

    fn mcp_with_full() -> String {
        BUILTIN.replace(
            "permissions = [\"telemetry.read\"",
            "permissions = [\"system.full\", \"telemetry.read\"",
        )
    }

    #[test]
    fn settings_are_for_ui_and_full_access_plugins() {
        let settings = "\n[[settings]]\nid = \"port\"\nkind = \"number\"\nname = \"Port\"\ndefault = 8749\nmin = 1024\nmax = 65535\ninteger = true\n\n[[settings]]\nid = \"mode\"\nkind = \"choice\"\nname = \"Mode\"\nchoices = [{ id = \"a\", name = \"A\" }, { id = \"b\", name = \"B\" }]\n";
        let helper = format!("{HELPER}{settings}");
        let m = Manifest::parse(&helper).unwrap();
        assert_eq!(m.settings.len(), 2);
        assert_eq!(m.settings[0].default_value(), serde_json::json!(8749));
        // A link to the settings on its page.
        let linked = helper.replace(
            "name = \"Altitude pop-ups\"",
            "name = \"Altitude pop-ups\"\nopen = \"settings\"",
        );
        assert!(Manifest::parse(&linked).is_ok());
        assert!(Manifest::parse(&HELPER.replace(
            "name = \"Altitude pop-ups\"",
            "name = \"Altitude pop-ups\"\nopen = \"settings\""
        ))
        .is_err());
        // Translations name known settings and choices only.
        let tr = format!("{helper}\n[i18n.nb]\nsettings = {{ port = \"Port\", \"mode.b\" = \"Be\" }}\nsettings_help = {{ port = \"Hjelp\" }}\n");
        assert!(Manifest::parse(&tr).is_ok());
        for bad in [
            "settings = { nope = \"X\" }",
            "settings = { \"mode.c\" = \"X\" }",
            "settings_help = { mode2 = \"X\" }",
        ] {
            assert!(
                Manifest::parse(&format!("{helper}\n[i18n.nb]\n{bad}\n")).is_err(),
                "{bad}"
            );
        }
        // Twice the same id, a bad default, and a kind that can't have them.
        assert!(Manifest::parse(&format!(
            "{helper}\n[[settings]]\nid = \"port\"\nkind = \"toggle\"\nname = \"P\"\n"
        ))
        .is_err());
        assert!(Manifest::parse(&helper.replace("default = 8749", "default = 80")).is_err());
        assert!(Manifest::parse(&format!("{BUILTIN}{settings}")).is_err());
    }

    #[test]
    fn programs_are_checked_for_their_computer() {
        let mut elf = vec![0u8; 64];
        elf[..4].copy_from_slice(b"\x7fELF");
        elf[18] = 0x3e;
        assert!(program_fits("x86_64-unknown-linux-gnu", &elf));
        assert!(!program_fits("aarch64-unknown-linux-gnu", &elf));
        elf[18] = 0xb7;
        assert!(program_fits("aarch64-unknown-linux-gnu", &elf));
        // PE: header offset at 0x3c, then the COFF machine.
        let pe = |machine: u16| {
            let mut b = vec![0u8; 0x90];
            b[..2].copy_from_slice(b"MZ");
            b[0x3c] = 0x80;
            b[0x80..0x84].copy_from_slice(b"PE\0\0");
            b[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
            b
        };
        assert!(program_fits("x86_64-pc-windows-msvc", &pe(0x8664)));
        assert!(!program_fits("x86_64-pc-windows-msvc", &pe(0xaa64)));
        assert!(program_fits("aarch64-pc-windows-msvc", &pe(0xaa64)));
        assert!(!program_fits("x86_64-pc-windows-msvc", b"MZ\x90\0"));
        // Mach-O: thin, then universal with an x86-64 slice only.
        let thin = |cpu: u32| {
            let mut b = vec![0xcf, 0xfa, 0xed, 0xfe];
            b.extend_from_slice(&cpu.to_le_bytes());
            b
        };
        assert!(program_fits("aarch64-apple-darwin", &thin(0x0100_000c)));
        assert!(!program_fits("x86_64-apple-darwin", &thin(0x0100_000c)));
        let mut fat = vec![0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 1];
        fat.extend_from_slice(&0x0100_0007u32.to_be_bytes());
        fat.extend_from_slice(&[0; 16]);
        assert!(program_fits("x86_64-apple-darwin", &fat));
        assert!(!program_fits("aarch64-apple-darwin", &fat));
        assert!(!program_fits(
            "aarch64-apple-darwin",
            &[0xcf, 0xfa, 0xed, 0xfe, 7]
        ));
        assert!(!program_fits(
            "x86_64-unknown-linux-gnu",
            b"#!/bin/sh\necho hi"
        ));
        assert!(!program_fits("x86_64-apple-darwin", b"MZ"));
        let dir = std::env::temp_dir().join(format!("mcp-helper-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for d in ["bin/linux-x64", "bin/win-x64", "bin/mac-arm64"] {
            std::fs::create_dir_all(dir.join(d)).unwrap();
        }
        let m = Manifest::parse(HELPER).unwrap();
        std::fs::write(dir.join("bin/win-x64/helper.exe"), pe(0x8664)).unwrap();
        std::fs::write(dir.join("bin/mac-arm64/helper"), thin(0x0100_000c)).unwrap();
        // Missing, then a script, then a real header.
        assert!(check_content_files(&dir, &m).is_err());
        std::fs::write(dir.join("bin/linux-x64/helper"), b"#!/bin/sh\n").unwrap();
        assert!(check_content_files(&dir, &m).is_err());
        elf[18] = 0x3e;
        std::fs::write(dir.join("bin/linux-x64/helper"), &elf).unwrap();
        check_content_files(&dir, &m).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
