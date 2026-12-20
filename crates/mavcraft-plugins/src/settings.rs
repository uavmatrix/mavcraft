//! Plugin settings: `[[settings]]` in plugin.toml declares a few values the
//! pilot sets on the plugin's page (a switch, a number, a line of text or a
//! choice). MavCraft draws the form, checks every value against its
//! declaration and keeps them; a full-access program reads them with the
//! host API's `settings.get` and hears of changes in a `settings`
//! notification, a UI plugin with `mavcraft.settings.get()` and a `settings`
//! event.
//!
//! ```toml
//! [[settings]]
//! id = "port"
//! kind = "number"          # toggle, number, text, choice
//! name = "Port"
//! help = "The local port it listens on."   # optional
//! default = 8749
//! min = 1024               # number: optional range
//! max = 65535
//! integer = true           # number: whole numbers only
//! unit = ""                # number: optional unit after the field
//!
//! [[settings]]
//! id = "mode"
//! kind = "choice"
//! name = "Mode"
//! default = "fast"
//! choices = [{ id = "fast", name = "Fast" }, { id = "safe", name = "Careful" }]
//!
//! [i18n.nb]
//! settings = { port = "Port", mode = "Modus", "mode.safe" = "Forsiktig" }
//! settings_help = { port = "Den lokale porten den lytter på." }
//! ```
//!
//! Only `kind = "secret"` settings (an API key, a password) are secrets: the
//! app keeps them in the system keychain, never in the plain settings file,
//! and shows them on the page only as "set" or "not set". Every other value
//! is kept in a plain file and shown on the page.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// The most settings one plugin may declare.
pub const MAX_SETTINGS: usize = 32;
/// The most choices in one `choice` setting.
pub const MAX_CHOICES: usize = 16;
/// The longest `text` value unless `max_len` says less.
pub const MAX_TEXT: usize = 1000;
const DEFAULT_TEXT_LEN: usize = 200;

/// What kind of value a setting holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SettingKind {
    /// On or off (a JSON bool).
    Toggle,
    /// A number, optionally in `min..=max` and whole.
    Number,
    /// One line of text, at most `max_len` characters.
    Text,
    /// One of `choices` (its id, a string).
    Choice,
    /// One line of text kept in the system keychain (an API key, a
    /// password): never in the settings file, never shown on the page. No
    /// default.
    Secret,
}

impl SettingKind {
    /// Text-like: a string of one line.
    pub fn is_text(self) -> bool {
        matches!(self, SettingKind::Text | SettingKind::Secret)
    }
}

/// One entry of a `choice` setting.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChoiceDef {
    pub id: String,
    pub name: String,
}

/// One `[[settings]]` entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingDef {
    /// Lower-case letters, digits and `-`; the key the program reads.
    pub id: String,
    pub kind: SettingKind,
    /// What the pilot sees (1 to 60 characters).
    pub name: String,
    /// A line under it (at most 200 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub help: Option<String>,
    /// Its value until the pilot changes it: a bool, a number, a string or
    /// a choice id. Optional: off, `min` or 0, "" and the first choice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    /// Number: whole numbers only.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub integer: bool,
    /// Number: shown after the field ("m", "s").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<String>,
    /// Text: the longest value, in characters (default 200, at most 1000).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_len: Option<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub choices: Vec<ChoiceDef>,
}

fn slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 32
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

impl SettingDef {
    /// Its value before the pilot changes it.
    pub fn default_value(&self) -> Value {
        if let Some(d) = &self.default {
            return d.clone();
        }
        match self.kind {
            SettingKind::Toggle => Value::Bool(false),
            SettingKind::Number => {
                // `min` when there is one (negative too), else 0 or `max`
                // if that is lower; a whole number for whole-number settings.
                let v = match (self.min, self.max) {
                    (Some(lo), _) => lo,
                    (None, Some(hi)) => hi.min(0.0),
                    (None, None) => 0.0,
                };
                let v = if self.integer {
                    if self.min.is_some() {
                        v.ceil()
                    } else {
                        v.floor()
                    }
                } else {
                    v
                };
                serde_json::json!(v)
            }
            SettingKind::Text | SettingKind::Secret => Value::String(String::new()),
            SettingKind::Choice => self
                .choices
                .first()
                .map(|c| Value::String(c.id.clone()))
                .unwrap_or(Value::Null),
        }
    }

    /// The longest text value.
    pub fn text_len(&self) -> usize {
        self.max_len.unwrap_or(DEFAULT_TEXT_LEN).min(MAX_TEXT)
    }

    /// `v` as this setting keeps it, or why it can't take it.
    pub fn check(&self, v: &Value) -> Result<Value, String> {
        match self.kind {
            SettingKind::Toggle => v
                .as_bool()
                .map(Value::Bool)
                .ok_or_else(|| format!("{}: on or off (true or false)", self.id)),
            SettingKind::Number => {
                let x = v
                    .as_f64()
                    .filter(|x| x.is_finite())
                    .ok_or_else(|| format!("{}: a number", self.id))?;
                if self.integer && x.fract() != 0.0 {
                    return Err(format!("{}: a whole number", self.id));
                }
                if self.min.is_some_and(|m| x < m) || self.max.is_some_and(|m| x > m) {
                    return Err(format!(
                        "{}: from {} to {}",
                        self.id,
                        self.min
                            .map(|m| m.to_string())
                            .unwrap_or_else(|| "-".into()),
                        self.max
                            .map(|m| m.to_string())
                            .unwrap_or_else(|| "-".into()),
                    ));
                }
                Ok(if self.integer {
                    serde_json::json!(x as i64)
                } else {
                    serde_json::json!(x)
                })
            }
            SettingKind::Text | SettingKind::Secret => {
                let s = v.as_str().ok_or_else(|| format!("{}: text", self.id))?;
                if s.chars().count() > self.text_len() || s.chars().any(char::is_control) {
                    return Err(format!(
                        "{}: one line of at most {} characters",
                        self.id,
                        self.text_len()
                    ));
                }
                Ok(Value::String(s.to_string()))
            }
            SettingKind::Choice => {
                let s = v.as_str().unwrap_or("");
                if self.choices.iter().any(|c| c.id == s) {
                    Ok(Value::String(s.to_string()))
                } else {
                    Err(format!(
                        "{}: one of {}",
                        self.id,
                        self.choices
                            .iter()
                            .map(|c| c.id.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    ))
                }
            }
        }
    }

    /// Checks the declaration itself (from plugin.toml).
    pub fn validate(&self) -> Result<(), String> {
        let id = &self.id;
        if !slug(id) {
            return Err(format!(
                "settings id \"{id}\" must be lower-case letters, digits and -"
            ));
        }
        if self.name.trim().is_empty() || self.name.chars().count() > 60 {
            return Err(format!(
                "settings \"{id}\": name must be 1 to 60 characters"
            ));
        }
        if self
            .help
            .as_ref()
            .is_some_and(|h| h.trim().is_empty() || h.chars().count() > 200)
        {
            return Err(format!(
                "settings \"{id}\": help must be 1 to 200 characters"
            ));
        }
        let number = self.kind == SettingKind::Number;
        if !number
            && (self.min.is_some() || self.max.is_some() || self.integer || self.unit.is_some())
        {
            return Err(format!(
                "settings \"{id}\": min, max, integer and unit are for numbers"
            ));
        }
        if !self.kind.is_text() && self.max_len.is_some() {
            return Err(format!("settings \"{id}\": max_len is for text"));
        }
        if self.kind != SettingKind::Choice && !self.choices.is_empty() {
            return Err(format!(
                "settings \"{id}\": choices are for kind = \"choice\""
            ));
        }
        match self.kind {
            SettingKind::Number => {
                for x in [self.min, self.max].into_iter().flatten() {
                    if !x.is_finite() {
                        return Err(format!("settings \"{id}\": min and max must be numbers"));
                    }
                }
                if let (Some(a), Some(b)) = (self.min, self.max) {
                    if a > b {
                        return Err(format!("settings \"{id}\": min is above max"));
                    }
                }
                if self.unit.as_ref().is_some_and(|u| u.chars().count() > 12) {
                    return Err(format!("settings \"{id}\": unit is at most 12 characters"));
                }
            }
            SettingKind::Text | SettingKind::Secret => {
                if self.max_len.is_some_and(|n| n == 0 || n > MAX_TEXT) {
                    return Err(format!("settings \"{id}\": max_len is 1 to {MAX_TEXT}"));
                }
                if self.kind == SettingKind::Secret && self.default.is_some() {
                    return Err(format!("settings \"{id}\": a secret has no default"));
                }
            }
            SettingKind::Choice => {
                if self.choices.is_empty() || self.choices.len() > MAX_CHOICES {
                    return Err(format!("settings \"{id}\": 1 to {MAX_CHOICES} choices"));
                }
                let mut seen: Vec<&str> = Vec::new();
                for c in &self.choices {
                    if !slug(&c.id) || seen.contains(&c.id.as_str()) {
                        return Err(format!(
                            "settings \"{id}\": choice id \"{}\" must be unique lower-case letters, digits and -",
                            c.id
                        ));
                    }
                    seen.push(&c.id);
                    if c.name.trim().is_empty() || c.name.chars().count() > 40 {
                        return Err(format!(
                            "settings \"{id}\": choice \"{}\" needs a name of 1 to 40 characters",
                            c.id
                        ));
                    }
                }
            }
            SettingKind::Toggle => {}
        }
        // The default must be a value the setting takes.
        self.check(&self.default_value())
            .map_err(|e| format!("settings \"{id}\": default: {e}"))?;
        Ok(())
    }
}

/// Every setting's value: the kept one where it is still valid, else its
/// default. Kept values of settings that no longer exist are dropped.
pub fn values(defs: &[SettingDef], kept: &Value) -> Map<String, Value> {
    defs.iter()
        .map(|d| {
            let v = kept
                .get(&d.id)
                .and_then(|v| d.check(v).ok())
                .unwrap_or_else(|| d.default_value());
            (d.id.clone(), v)
        })
        .collect()
}

/// Set one setting in `kept` (checked); returns every value after it.
pub fn set(
    defs: &[SettingDef],
    kept: &Value,
    id: &str,
    v: &Value,
) -> Result<Map<String, Value>, String> {
    let d = defs
        .iter()
        .find(|d| d.id == id)
        .ok_or_else(|| format!("no setting \"{id}\""))?;
    let v = d.check(v)?;
    let mut all = values(defs, kept);
    all.insert(id.to_string(), v);
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn def(toml: &str) -> SettingDef {
        toml::from_str(toml).unwrap()
    }

    #[test]
    fn each_kind_checks_its_values() {
        let port = def("id = \"port\"\nkind = \"number\"\nname = \"Port\"\ndefault = 8749\nmin = 1024\nmax = 65535\ninteger = true");
        assert!(port.validate().is_ok());
        assert_eq!(port.check(&json!(9000)).unwrap(), json!(9000));
        assert_eq!(port.check(&json!(9000.0)).unwrap(), json!(9000));
        for bad in [
            json!(80),
            json!(70000),
            json!(9000.5),
            json!("9000"),
            json!(null),
        ] {
            assert!(port.check(&bad).is_err(), "{bad}");
        }
        let on = def("id = \"on\"\nkind = \"toggle\"\nname = \"On\"");
        assert!(on.validate().is_ok());
        assert_eq!(on.default_value(), json!(false));
        // Without a default: the declared bounds decide, negative ones too.
        for (bounds, want) in [
            ("min = -10.0\nmax = -1.0", json!(-10.0)),
            ("min = -10.0\nmax = 10.0", json!(-10.0)),
            ("max = -3.0", json!(-3.0)),
            ("max = 5.0", json!(0.0)),
            ("min = 2.5\ninteger = true", json!(3.0)),
        ] {
            let d = def(&format!(
                "id = \"n\"\nkind = \"number\"\nname = \"N\"\n{bounds}"
            ));
            assert_eq!(d.default_value(), want, "{bounds}");
            assert!(d.check(&d.default_value()).is_ok(), "{bounds}");
        }
        assert!(on.check(&json!(1)).is_err());
        let note = def("id = \"note\"\nkind = \"text\"\nname = \"Note\"\nmax_len = 5");
        assert!(note.validate().is_ok());
        assert!(note.check(&json!("abcde")).is_ok());
        assert!(note.check(&json!("abcdef")).is_err());
        assert!(note.check(&json!("a\nb")).is_err());
        let mode = def("id = \"mode\"\nkind = \"choice\"\nname = \"Mode\"\nchoices = [{ id = \"a\", name = \"A\" }, { id = \"b\", name = \"B\" }]");
        assert!(mode.validate().is_ok());
        assert_eq!(mode.default_value(), json!("a"));
        assert!(mode.check(&json!("b")).is_ok());
        assert!(mode.check(&json!("c")).is_err());
    }

    #[test]
    fn declarations_are_checked() {
        for bad in [
            "id = \"Port\"\nkind = \"number\"\nname = \"P\"",
            "id = \"p\"\nkind = \"number\"\nname = \"\"",
            "id = \"p\"\nkind = \"number\"\nname = \"P\"\nmin = 5\nmax = 1",
            "id = \"p\"\nkind = \"number\"\nname = \"P\"\ndefault = 0\nmin = 5",
            "id = \"p\"\nkind = \"toggle\"\nname = \"P\"\nmin = 5",
            "id = \"p\"\nkind = \"toggle\"\nname = \"P\"\ndefault = \"yes\"",
            "id = \"p\"\nkind = \"choice\"\nname = \"P\"",
            "id = \"p\"\nkind = \"choice\"\nname = \"P\"\nchoices = [{ id = \"a\", name = \"A\" }, { id = \"a\", name = \"B\" }]",
            "id = \"p\"\nkind = \"choice\"\nname = \"P\"\ndefault = \"z\"\nchoices = [{ id = \"a\", name = \"A\" }]",
            "id = \"p\"\nkind = \"text\"\nname = \"P\"\nmax_len = 5000",
            "id = \"p\"\nkind = \"text\"\nname = \"P\"\nchoices = [{ id = \"a\", name = \"A\" }]",
        ] {
            assert!(def(bad).validate().is_err(), "{bad}");
        }
        assert!(
            toml::from_str::<SettingDef>("id = \"p\"\nkind = \"slider\"\nname = \"P\"").is_err()
        );
        assert!(toml::from_str::<SettingDef>(
            "id = \"p\"\nkind = \"toggle\"\nname = \"P\"\nsecret = true"
        )
        .is_err());
    }

    #[test]
    fn secrets_are_one_line_without_a_default() {
        let key = def("id = \"key\"\nkind = \"secret\"\nname = \"API key\"\nmax_len = 64");
        assert!(key.validate().is_ok());
        assert_eq!(key.default_value(), json!(""));
        assert!(key.check(&json!("abc123")).is_ok());
        assert!(key.check(&json!("a\nb")).is_err());
        assert!(key.check(&json!(1)).is_err());
        assert!(
            def("id = \"key\"\nkind = \"secret\"\nname = \"K\"\ndefault = \"x\"")
                .validate()
                .is_err()
        );
    }

    #[test]
    fn kept_values_fall_back_to_defaults() {
        let defs = vec![
            def("id = \"port\"\nkind = \"number\"\nname = \"Port\"\ndefault = 8749\nmin = 1024\nmax = 65535\ninteger = true"),
            def("id = \"on\"\nkind = \"toggle\"\nname = \"On\"\ndefault = true"),
        ];
        let v = values(&defs, &json!({ "port": 80, "on": false, "gone": 1 }));
        assert_eq!(Value::Object(v), json!({ "port": 8749, "on": false }));
        let v = set(&defs, &json!({}), "port", &json!(9000)).unwrap();
        assert_eq!(Value::Object(v), json!({ "port": 9000, "on": true }));
        assert!(set(&defs, &json!({}), "port", &json!(1)).is_err());
        assert!(set(&defs, &json!({}), "nope", &json!(1)).is_err());
    }
}
