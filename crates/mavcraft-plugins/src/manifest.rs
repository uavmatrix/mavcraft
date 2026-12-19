//! `plugin.toml`: who a plugin is, what it adds and what it may do.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::perms::Permission;
use crate::{Error, Result, API, API_OLDEST};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// Data only (themes, layouts, catalogues). Nothing runs.
    Pack,
    /// HTML and JavaScript in a sandboxed frame, talking to MavCraft only
    /// through the message broker.
    Ui,
    /// Built into MavCraft and turned on and off as a plugin (our own only).
    Native,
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
        for path in self.entry.iter().chain(self.icon.iter()) {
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
            }
            Kind::Pack => {
                if self.entry.is_some() || !self.permissions.is_empty() || !self.gadgets.is_empty()
                {
                    return bad("a pack is data only: no entry, permissions or gadgets".into());
                }
            }
            Kind::Native => {}
        }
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
                    None => o == "settings" && self.kind == Kind::Native,
                    Some(("gadget", g)) => ids.contains(&g),
                    Some(("view", v)) => VIEWS.contains(&v),
                    Some(("drawer", d)) => DRAWERS.contains(&d),
                    _ => false,
                };
                if !ok {
                    return bad(format!(
                        "adds \"{}\": open = \"{o}\" must be gadget:<one of your gadgets>, view:<{}>, drawer:<{}>, or settings (built-in plugins)",
                        a.id,
                        VIEWS.join("|"),
                        DRAWERS.join("|")
                    ));
                }
            }
        }
        for (lang, tr) in &self.i18n {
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
        }
        Ok(())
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
        assert!(Manifest::parse(pack).is_ok());
        assert!(Manifest::parse(&format!("{pack}\npermissions = [\"net\"]")).is_err());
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
}
