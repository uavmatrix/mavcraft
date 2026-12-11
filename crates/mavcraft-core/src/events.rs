//! The MAVLink events protocol (EVENT, CURRENT_EVENT_SEQUENCE, REQUEST_EVENT)
//! and PX4's health and arming checks, which ride on it.
//!
//! An event is an id plus packed arguments. What it means (its text, its
//! arguments, its log level) is in a JSON metadata file that the vehicle serves
//! over MAVFTP (`COMPONENT_METADATA` → general file → events file). This module
//! is pure: it parses that file, decodes and formats events, tracks sequence
//! numbers to ask again for lost ones, and folds the arming check and health
//! reports into one [`HealthReport`]. The link side lives in `gcs/events.rs`.

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;
use serde_json::Value as Json;

use crate::Error;

// ---------------------------------------------------------------- metadata

/// A basic argument type, as written in the metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Base {
    U8,
    I8,
    U16,
    I16,
    U32,
    I32,
    U64,
    I64,
    F32,
}

impl Base {
    fn parse(s: &str) -> Option<Base> {
        Some(match s {
            "uint8_t" => Base::U8,
            "int8_t" => Base::I8,
            "uint16_t" => Base::U16,
            "int16_t" => Base::I16,
            "uint32_t" => Base::U32,
            "int32_t" => Base::I32,
            "uint64_t" => Base::U64,
            "int64_t" => Base::I64,
            "float" => Base::F32,
            _ => return None,
        })
    }

    fn size(self) -> usize {
        match self {
            Base::U8 | Base::I8 => 1,
            Base::U16 | Base::I16 => 2,
            Base::U32 | Base::I32 | Base::F32 => 4,
            Base::U64 | Base::I64 => 8,
        }
    }

    /// Read one little-endian value from the front of `b`.
    fn read(self, b: &[u8]) -> Option<ArgValue> {
        let b = b.get(..self.size())?;
        let mut w = [0u8; 8];
        w[..b.len()].copy_from_slice(b);
        let u = u64::from_le_bytes(w);
        Some(match self {
            Base::U8 | Base::U16 | Base::U32 | Base::U64 => ArgValue::UInt(u),
            Base::I8 => ArgValue::Int(u as u8 as i8 as i64),
            Base::I16 => ArgValue::Int(u as u16 as i16 as i64),
            Base::I32 => ArgValue::Int(u as u32 as i32 as i64),
            Base::I64 => ArgValue::Int(u as i64),
            Base::F32 => ArgValue::Float(f32::from_bits(u as u32)),
        })
    }
}

/// One decoded argument.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ArgValue {
    UInt(u64),
    Int(i64),
    Float(f32),
}

impl ArgValue {
    pub fn as_u64(self) -> u64 {
        match self {
            ArgValue::UInt(v) => v,
            ArgValue::Int(v) => v as u64,
            ArgValue::Float(v) => v as u64,
        }
    }
}

#[derive(Debug, Clone)]
pub struct EnumEntry {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone)]
pub struct EnumDef {
    pub base: Base,
    pub bitfield: bool,
    pub separator: String,
    pub entries: BTreeMap<u64, EnumEntry>,
}

#[derive(Debug, Clone)]
pub enum ArgType {
    Base(Base),
    /// Key into `Metadata::enums` ("namespace::name").
    Enum(String),
}

#[derive(Debug, Clone)]
pub struct EventDef {
    pub name: String,
    pub namespace: String,
    pub group: String,
    /// "summary", "append_health_and_arming_messages" or empty.
    pub kind: String,
    pub message: String,
    pub description: String,
    pub args: Vec<ArgType>,
}

/// Everything one component's events metadata file says.
#[derive(Debug, Clone, Default)]
pub struct Metadata {
    pub events: HashMap<u32, EventDef>,
    pub enums: HashMap<String, EnumDef>,
    /// Navigation mode group (bit index) → the custom modes in it.
    pub mode_groups: BTreeMap<u32, Vec<u32>>,
}

fn bad(why: impl Into<String>) -> Error {
    Error::BadFile(format!("events metadata: {}", why.into()))
}

fn str_of<'a>(v: &'a Json, key: &str) -> &'a str {
    v.get(key).and_then(Json::as_str).unwrap_or("")
}

impl Metadata {
    /// Parse an events metadata file (JSON, version 1 or 2).
    pub fn parse(json: &str) -> Result<Metadata, Error> {
        let root: Json = serde_json::from_str(json).map_err(|e| bad(e.to_string()))?;
        if root.get("version").and_then(Json::as_u64).unwrap_or(0) < 1 {
            return Err(bad("no version"));
        }
        let comps = root
            .get("components")
            .and_then(Json::as_object)
            .ok_or_else(|| bad("no components"))?;
        let mut m = Metadata::default();
        // Enums first: events refer to them by name.
        for comp in comps.values() {
            let ns = str_of(comp, "namespace");
            let Some(enums) = comp.get("enums").and_then(Json::as_object) else {
                continue;
            };
            for (name, e) in enums {
                let Some(base) = Base::parse(str_of(e, "type")) else {
                    continue;
                };
                let mut entries = BTreeMap::new();
                if let Some(list) = e.get("entries").and_then(Json::as_object) {
                    for (value, entry) in list {
                        let Ok(value) = value.parse::<u64>() else {
                            continue;
                        };
                        entries.insert(
                            value,
                            EnumEntry {
                                name: str_of(entry, "name").to_string(),
                                description: str_of(entry, "description").to_string(),
                            },
                        );
                    }
                }
                let separator = e
                    .get("separator")
                    .and_then(Json::as_str)
                    .unwrap_or(", ")
                    .to_string();
                m.enums.insert(
                    format!("{ns}::{name}"),
                    EnumDef {
                        base,
                        bitfield: e
                            .get("is_bitfield")
                            .and_then(Json::as_bool)
                            .unwrap_or(false),
                        separator,
                        entries,
                    },
                );
            }
        }
        for (comp_id, comp) in comps {
            let Ok(comp_id) = comp_id.parse::<u32>() else {
                continue;
            };
            let ns = str_of(comp, "namespace").to_string();
            if let Some(groups) = comp.get("event_groups").and_then(Json::as_object) {
                for (group, g) in groups {
                    let Some(events) = g.get("events").and_then(Json::as_object) else {
                        continue;
                    };
                    for (sub_id, ev) in events {
                        let Ok(sub_id) = sub_id.parse::<u32>() else {
                            continue;
                        };
                        let mut args = Vec::new();
                        let mut ok = true;
                        for a in ev
                            .get("arguments")
                            .and_then(Json::as_array)
                            .into_iter()
                            .flatten()
                        {
                            match m.arg_type(&ns, str_of(a, "type")) {
                                Some(t) => args.push(t),
                                None => ok = false,
                            }
                        }
                        if !ok {
                            log::debug!(
                                "events: {ns}::{} has an unknown argument type",
                                str_of(ev, "name")
                            );
                            continue;
                        }
                        m.events.insert(
                            (comp_id << 24) | (sub_id & 0xFF_FFFF),
                            EventDef {
                                name: str_of(ev, "name").to_string(),
                                namespace: ns.clone(),
                                group: group.clone(),
                                kind: str_of(ev, "type").to_string(),
                                message: str_of(ev, "message").to_string(),
                                description: str_of(ev, "description").to_string(),
                                args,
                            },
                        );
                    }
                }
            }
            if let Some(groups) = comp
                .get("navigation_mode_groups")
                .and_then(|g| g.get("groups"))
                .and_then(Json::as_object)
            {
                for (idx, modes) in groups {
                    let Ok(idx) = idx.parse::<u32>() else {
                        continue;
                    };
                    let modes = modes
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_u64().map(|v| v as u32))
                        .collect();
                    m.mode_groups.insert(idx, modes);
                }
            }
        }
        if m.events.is_empty() {
            return Err(bad("no events"));
        }
        Ok(m)
    }

    fn arg_type(&self, ns: &str, ty: &str) -> Option<ArgType> {
        if let Some(b) = Base::parse(ty) {
            return Some(ArgType::Base(b));
        }
        if ty.contains("::") {
            return self
                .enums
                .contains_key(ty)
                .then(|| ArgType::Enum(ty.to_string()));
        }
        [format!("{ns}::{ty}"), format!("common::{ty}")]
            .into_iter()
            .find(|k| self.enums.contains_key(k))
            .map(ArgType::Enum)
    }

    fn base_of(&self, t: &ArgType) -> Base {
        match t {
            ArgType::Base(b) => *b,
            ArgType::Enum(k) => self.enums.get(k).map(|e| e.base).unwrap_or(Base::U8),
        }
    }

    /// The mode group a custom mode belongs to.
    pub fn mode_group_of(&self, custom_mode: u32) -> Option<u32> {
        self.mode_groups
            .iter()
            .find(|(_, modes)| modes.contains(&custom_mode))
            .map(|(g, _)| *g)
    }

    /// Decode a received event. `None` when the id is not in the metadata.
    pub fn decode(&self, id: u32, log_levels: u8, args: &[u8]) -> Option<Decoded> {
        let def = self.events.get(&id)?;
        let mut values = Vec::with_capacity(def.args.len());
        let mut at = 0usize;
        for t in &def.args {
            let base = self.base_of(t);
            let v = base.read(args.get(at..).unwrap_or(&[]))?;
            at += base.size();
            values.push(v);
        }
        let (text, mut params) = self.format(&def.message, def, &values);
        let (description, more) = self.format(&def.description, def, &values);
        params.extend(more);
        params.dedup();
        Some(Decoded {
            id,
            name: format!("{}::{}", def.namespace, def.name),
            group: def.group.clone(),
            kind: def.kind.clone(),
            severity: log_levels & 0x0F,
            text: text.trim().to_string(),
            description: description.trim().to_string(),
            params,
            args: values,
        })
    }

    /// Turn a message template into text: `{n}` arguments, `<param>`, `<a>`
    /// and `<profile>` tags, backslash escapes. Returns the text and the
    /// parameter names it mentions.
    fn format(&self, tpl: &str, def: &EventDef, args: &[ArgValue]) -> (String, Vec<String>) {
        let mut out = String::new();
        let mut params = Vec::new();
        let c: Vec<char> = tpl.chars().collect();
        let mut i = 0;
        while i < c.len() {
            match c[i] {
                '\\' if i + 1 < c.len() => {
                    out.push(c[i + 1]);
                    i += 2;
                }
                '{' => {
                    let Some(end) = c[i..].iter().position(|&x| x == '}') else {
                        out.push('{');
                        i += 1;
                        continue;
                    };
                    let spec: String = c[i + 1..i + end].iter().collect();
                    out.push_str(&self.format_arg(&spec, def, args));
                    i += end + 1;
                }
                '<' => {
                    let rest: String = c[i..].iter().collect();
                    match parse_tag(&rest) {
                        Some(tag) => {
                            let (inner, more) = self.format(&tag.content, def, args);
                            match tag.name.as_str() {
                                "param" => {
                                    params.push(inner.trim().to_string());
                                    out.push_str(&inner);
                                }
                                // Shown to users: the "normal" profile.
                                "profile" => {
                                    let show = match tag.attr.strip_prefix('!') {
                                        Some(not) => not != "normal",
                                        None => tag.attr == "normal",
                                    };
                                    if show {
                                        params.extend(more);
                                        out.push_str(&inner);
                                    }
                                    i += tag.len;
                                    continue;
                                }
                                _ => out.push_str(&inner),
                            }
                            params.extend(more);
                            i += tag.len;
                        }
                        None => {
                            out.push('<');
                            i += 1;
                        }
                    }
                }
                ch => {
                    out.push(ch);
                    i += 1;
                }
            }
        }
        (out, params)
    }

    /// One `{n[:.d][unit]}` placeholder (1-based argument index).
    fn format_arg(&self, spec: &str, def: &EventDef, args: &[ArgValue]) -> String {
        let (idx, fmt) = spec.split_once(':').unwrap_or((spec, ""));
        let Some(n) = idx.trim().parse::<usize>().ok().filter(|&n| n >= 1) else {
            return format!("{{{spec}}}");
        };
        let (Some(v), Some(t)) = (args.get(n - 1), def.args.get(n - 1)) else {
            return "?".into();
        };
        let mut digits = None;
        let mut unit = fmt;
        if let Some(r) = fmt.strip_prefix('.') {
            let d: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits = d.parse::<usize>().ok();
            unit = &r[d.len()..];
        }
        let unit = match unit {
            "m" | "m_v" => " m",
            "m/s" => " m/s",
            "m^2" => " m²",
            "C" => " °C",
            _ => "",
        };
        if let ArgType::Enum(k) = t {
            if let Some(e) = self.enums.get(k) {
                return enum_text(e, v.as_u64());
            }
        }
        let num = match (*v, digits) {
            (ArgValue::Float(f), Some(d)) => format!("{f:.d$}"),
            (ArgValue::Float(f), None) => trim_float(f),
            (ArgValue::UInt(u), _) => u.to_string(),
            (ArgValue::Int(i), _) => i.to_string(),
        };
        format!("{num}{unit}")
    }
}

fn trim_float(f: f32) -> String {
    let s = format!("{f:.3}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s.is_empty() || s == "-" {
        "0".into()
    } else {
        s.to_string()
    }
}

fn enum_text(e: &EnumDef, v: u64) -> String {
    let label = |x: &EnumEntry| {
        if x.description.is_empty() {
            x.name.clone()
        } else {
            x.description.clone()
        }
    };
    if e.bitfield {
        let parts: Vec<String> = e
            .entries
            .iter()
            .filter(|(bit, _)| **bit != 0 && v & **bit == **bit)
            .map(|(_, x)| label(x))
            .collect();
        return parts.join(&e.separator);
    }
    e.entries
        .get(&v)
        .map(label)
        .unwrap_or_else(|| v.to_string())
}

struct Tag {
    name: String,
    attr: String,
    content: String,
    /// Characters from `<` to the end of the closing tag.
    len: usize,
}

/// `<name attr="x">content</name>` at the start of `s`.
fn parse_tag(s: &str) -> Option<Tag> {
    let open_end = s.find('>')?;
    let open = &s[1..open_end];
    let name: String = open
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect();
    if name.is_empty() {
        return None;
    }
    let attr = open
        .find("=\"")
        .and_then(|a| {
            let r = &open[a + 2..];
            r.find('"').map(|e| r[..e].to_string())
        })
        .unwrap_or_default();
    let close = format!("</{name}>");
    let body = &s[open_end + 1..];
    let close_at = body.find(&close)?;
    let content = body[..close_at].to_string();
    let bytes = open_end + 1 + close_at + close.len();
    Some(Tag {
        name,
        attr,
        content,
        len: s[..bytes].chars().count(),
    })
}

/// A decoded event, ready to show.
#[derive(Debug, Clone, Serialize)]
pub struct Decoded {
    pub id: u32,
    /// "namespace::name".
    pub name: String,
    pub group: String,
    pub kind: String,
    /// External log level: 0 emergency … 7 debug (as MAV_SEVERITY), 8 protocol, 9 disabled.
    pub severity: u8,
    pub text: String,
    pub description: String,
    /// Parameter names mentioned in the text or description.
    pub params: Vec<String>,
    #[serde(skip)]
    pub args: Vec<ArgValue>,
}

impl Decoded {
    /// Health and arming check results: folded into the report, not shown as messages.
    pub fn is_check(&self) -> bool {
        self.group == "health" || self.group == "arming_check"
    }

    /// Worth showing in the message list: not a check, and not protocol-only.
    pub fn is_message(&self) -> bool {
        !self.is_check() && self.severity <= 7 && self.group != "calibration"
    }
}

// ---------------------------------------------------------------- sequence

/// What to do after a protocol message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeqAction {
    /// Hand this event on (it is the next one, or the first).
    Deliver,
    /// Ask for this sequence number again (one was missed).
    Request(u16),
    /// Nothing to do (a duplicate, or an event for another receiver).
    Ignore,
}

/// Sequence tracking for one sending component, so that lost events are asked
/// for again with REQUEST_EVENT.
#[derive(Debug, Default, Clone)]
pub struct SeqTracker {
    latest: Option<u16>,
    current: Option<u16>,
    /// Events given up on (the vehicle no longer had them).
    pub lost: u32,
}

/// `incoming` compared with `expected`: 0 equal, -1 older (duplicate), 1 newer (gap).
fn cmp_seq(expected: u16, incoming: u16) -> i8 {
    if expected == incoming {
        0
    } else if incoming.wrapping_sub(expected) > u16::MAX / 2 {
        -1
    } else {
        1
    }
}

impl SeqTracker {
    pub fn reset(&mut self) {
        *self = SeqTracker::default();
    }

    /// An EVENT arrived. A reboot is not guessed from its timestamp (events
    /// sent again keep the time they first happened): CURRENT_EVENT_SEQUENCE's
    /// reset flag says when the vehicle started over.
    pub fn on_event(&mut self, seq: u16) -> SeqAction {
        let latest = *self.latest.get_or_insert(seq.wrapping_sub(1));
        let expected = latest.wrapping_add(1);
        match cmp_seq(expected, seq) {
            -1 => return SeqAction::Ignore,
            1 => return SeqAction::Request(expected),
            _ => {}
        }
        self.latest = Some(seq);
        SeqAction::Deliver
    }

    /// After delivering: the next one to ask for, if the vehicle is ahead.
    pub fn behind(&self) -> Option<u16> {
        let (latest, current) = (self.latest?, self.current?);
        (cmp_seq(latest, current) == 1).then(|| latest.wrapping_add(1))
    }

    /// A CURRENT_EVENT_SEQUENCE arrived (`reset`: the vehicle restarted its
    /// sequence). PX4 sets the flag only while it has sent nothing yet, so a
    /// vehicle whose latest sequence is behind what was already delivered has
    /// rebooted too: start again from its first event (0).
    pub fn on_current(&mut self, seq: u16, reset: bool) -> SeqAction {
        if reset {
            self.latest = None;
        }
        if self.latest.is_some_and(|l| cmp_seq(l, seq) == -1) {
            self.latest = Some(u16::MAX);
        }
        let latest = *self.latest.get_or_insert(seq);
        self.current = Some(seq);
        if cmp_seq(latest, seq) == 1 {
            SeqAction::Request(latest.wrapping_add(1))
        } else {
            SeqAction::Ignore
        }
    }

    /// RESPONSE_EVENT_ERROR: `seq` is gone; carry on from the oldest the vehicle still has.
    pub fn on_error(&mut self, seq: u16, oldest: u16) -> SeqAction {
        let expected = self.latest.map(|l| l.wrapping_add(1));
        if expected != Some(seq) {
            return SeqAction::Ignore;
        }
        self.lost = self.lost.saturating_add(oldest.wrapping_sub(seq) as u32);
        self.latest = Some(oldest.wrapping_sub(1));
        match self.current {
            Some(c) if cmp_seq(oldest.wrapping_sub(1), c) == 1 => SeqAction::Request(oldest),
            _ => SeqAction::Ignore,
        }
    }

    /// Nothing came back for a request: ask again for the next one.
    pub fn retry(&self) -> Option<u16> {
        self.behind()
    }
}

// ---------------------------------------------------------------- health

/// One failing check.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Check {
    /// "arming" (blocks arming) or "health" (a sensor or system is unwell).
    pub kind: &'static str,
    /// 0 emergency … 7 debug.
    pub severity: u8,
    pub text: String,
    pub description: String,
    pub params: Vec<String>,
    /// Name of the component it is about ("magnetometer", "gps"…), if any.
    pub component: Option<String>,
    /// Mode groups it affects (bit n = group n).
    pub modes: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
pub struct ComponentHealth {
    pub name: String,
    pub label: String,
    pub present: bool,
    pub error: bool,
    pub warning: bool,
    pub arming_error: bool,
    pub arming_warning: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ModeGroup {
    pub index: u32,
    pub name: String,
    pub label: String,
    pub can_arm: bool,
    pub can_run: bool,
    /// The custom modes (as in HEARTBEAT) in this group.
    pub custom_modes: Vec<u32>,
}

/// PX4's latest health and arming check report.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
pub struct HealthReport {
    pub checks: Vec<Check>,
    pub components: Vec<ComponentHealth>,
    pub modes: Vec<ModeGroup>,
}

impl HealthReport {
    pub fn mode(&self, group: u32) -> Option<&ModeGroup> {
        self.modes.iter().find(|m| m.index == group)
    }

    /// Checks that affect a mode group.
    pub fn checks_for(&self, group: u32) -> impl Iterator<Item = &Check> {
        self.checks
            .iter()
            .filter(move |c| group < 64 && c.modes & (1u64 << group) != 0)
    }
}

/// Folds the arming check summary, the checks after it and the health summary
/// into reports. Chunks (summaries with a chunk index above 0) are merged.
#[derive(Debug, Default, Clone)]
pub struct HealthChecks {
    /// Between an arming check summary and its health summary.
    in_round: bool,
    chunk: u8,
    chunks: BTreeMap<u8, HealthReport>,
    report: Option<HealthReport>,
}

impl HealthChecks {
    pub fn report(&self) -> Option<&HealthReport> {
        self.report.as_ref()
    }

    pub fn reset(&mut self) {
        *self = HealthChecks::default();
    }

    /// Feed a decoded event. Returns true when a new report is complete.
    pub fn handle(&mut self, meta: &Metadata, ev: &Decoded) -> bool {
        if !ev.is_check() {
            return false;
        }
        let summary = ev.kind == "summary";
        let def = match meta.events.get(&ev.id) {
            Some(d) => d,
            None => return false,
        };
        let enum_of = |i: usize| match def.args.get(i) {
            Some(ArgType::Enum(k)) => meta.enums.get(k),
            _ => None,
        };
        let arg = |i: usize| ev.args.get(i).map(|v| v.as_u64()).unwrap_or(0);
        match (ev.group.as_str(), summary) {
            ("arming_check", true) => {
                let (Some(health), Some(modes)) = (enum_of(1), enum_of(3)) else {
                    self.in_round = false;
                    return false;
                };
                if ev.args.len() < 5 {
                    self.in_round = false;
                    return false;
                }
                // Chunk 0 starts a new round.
                self.chunk = arg(0) as u8;
                if self.chunk == 0 {
                    self.chunks.clear();
                }
                let (error, warning, can_arm, can_run) = (arg(1), arg(2), arg(3), arg(4));
                let mut r = HealthReport::default();
                for (bit, e) in &modes.entries {
                    if *bit == 0 {
                        continue;
                    }
                    let index = bit.trailing_zeros();
                    r.modes.push(ModeGroup {
                        index,
                        name: e.name.clone(),
                        label: e.description.clone(),
                        can_arm: can_arm & bit != 0,
                        can_run: can_run & bit != 0,
                        custom_modes: meta.mode_groups.get(&index).cloned().unwrap_or_default(),
                    });
                }
                for (bit, e) in &health.entries {
                    if *bit <= 1 {
                        continue; // "none"
                    }
                    r.components.push(ComponentHealth {
                        name: e.name.clone(),
                        label: e.description.clone(),
                        arming_error: error & bit != 0,
                        arming_warning: warning & bit != 0,
                        ..Default::default()
                    });
                }
                self.chunks.insert(self.chunk, r);
                self.in_round = true;
                false
            }
            (_, false) => {
                if !self.in_round {
                    return false;
                }
                let Some(r) = self.chunks.get_mut(&self.chunk) else {
                    return false;
                };
                let comp_index = arg(1);
                let component = (comp_index > 0 && comp_index < 64)
                    .then(|| health_name(meta, 1u64 << comp_index))
                    .flatten();
                r.checks.push(Check {
                    kind: if ev.group == "health" {
                        "health"
                    } else {
                        "arming"
                    },
                    severity: ev.severity,
                    text: ev.text.clone(),
                    description: ev.description.clone(),
                    params: ev.params.clone(),
                    component,
                    modes: arg(0),
                });
                false
            }
            ("health", true) => {
                let ok = self.in_round && arg(0) as u8 == self.chunk;
                self.in_round = false;
                if !ok || ev.args.len() < 4 {
                    return false;
                }
                let Some(health) = enum_of(1) else {
                    return false;
                };
                let (present, error, warning) = (arg(1), arg(2), arg(3));
                if let Some(r) = self.chunks.get_mut(&self.chunk) {
                    for c in &mut r.components {
                        let bit = health
                            .entries
                            .iter()
                            .find(|(_, e)| e.name == c.name)
                            .map(|(b, _)| *b)
                            .unwrap_or(0);
                        c.present = present & bit != 0;
                        c.error = error & bit != 0;
                        c.warning = warning & bit != 0;
                    }
                }
                self.report = Some(self.merged());
                true
            }
            _ => false,
        }
    }

    fn merged(&self) -> HealthReport {
        let mut out: Option<HealthReport> = None;
        for r in self.chunks.values() {
            let Some(o) = out.as_mut() else {
                out = Some(r.clone());
                continue;
            };
            for m in &r.modes {
                if let Some(om) = o.modes.iter_mut().find(|x| x.index == m.index) {
                    om.can_arm &= m.can_arm;
                    om.can_run &= m.can_run;
                }
            }
            for c in &r.components {
                match o.components.iter_mut().find(|x| x.name == c.name) {
                    Some(oc) => {
                        oc.present |= c.present;
                        oc.error |= c.error;
                        oc.warning |= c.warning;
                        oc.arming_error |= c.arming_error;
                        oc.arming_warning |= c.arming_warning;
                    }
                    None => o.components.push(c.clone()),
                }
            }
            o.checks.extend(r.checks.iter().cloned());
        }
        out.unwrap_or_default()
    }
}

/// The health component named by a bit, from any bitfield enum called
/// `health_component_t`.
fn health_name(meta: &Metadata, bit: u64) -> Option<String> {
    meta.enums
        .iter()
        .filter(|(k, _)| k.ends_with("::health_component_t"))
        .find_map(|(_, e)| e.entries.get(&bit).map(|x| x.name.clone()))
}

/// Text for an `append_health_and_arming_messages` event: the message, then
/// what fails in the mode it names (its first argument, a custom mode).
pub fn with_checks(meta: &Metadata, ev: &Decoded, report: Option<&HealthReport>) -> String {
    if ev.kind != "append_health_and_arming_messages" {
        return ev.text.clone();
    }
    let (Some(report), Some(mode)) = (report, ev.args.first()) else {
        return ev.text.clone();
    };
    let Some(group) = meta.mode_group_of(mode.as_u64() as u32) else {
        return ev.text.clone();
    };
    let fails: Vec<&str> = report
        .checks_for(group)
        .filter(|c| c.severity <= 4)
        .map(|c| c.text.as_str())
        .collect();
    if fails.is_empty() {
        ev.text.clone()
    } else {
        format!("{} {}", ev.text.trim_end(), fails.join(", "))
    }
}

/// Load an events metadata file from the bytes the vehicle served (xz, gzip or plain).
pub fn load(bytes: &[u8]) -> Result<Metadata, Error> {
    let text = crate::camera_def::decode_file(bytes)?;
    Metadata::parse(&text)
}

/// PX4's own events, bundled (PX4 v1.16): used when the vehicle can't serve its file.
/// The file is `build/px4_sitl_default/events/all_events.json.xz` from a PX4
/// SITL build (PX4 is BSD-3-Clause); replace it to follow a newer PX4.
pub fn bundled_px4() -> Option<Metadata> {
    load(include_bytes!("events/px4-1.16.json.xz")).ok()
}

// ---------------------------------------------------------------- general file

/// Where the events file is, from a component's general metadata file.
#[derive(Debug, Clone, PartialEq)]
pub struct EventsUri {
    pub uri: String,
    pub fallback: Option<String>,
    pub crc: Option<u32>,
}

/// Find the events entry (COMP_METADATA_TYPE_EVENTS = 4) in a general metadata file.
pub fn events_uri(general_json: &str) -> Option<EventsUri> {
    let v: Json = serde_json::from_str(general_json).ok()?;
    v.get("metadataTypes")?
        .as_array()?
        .iter()
        .find(|m| m.get("type").and_then(Json::as_u64) == Some(4))
        .map(|m| EventsUri {
            uri: str_of(m, "uri").to_string(),
            fallback: m
                .get("uriFallback")
                .and_then(Json::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from),
            crc: m.get("fileCrc").and_then(Json::as_u64).map(|c| c as u32),
        })
}

/// The MAVFTP path in an `mftp://` (or `mavlinkftp://`) URI, with an optional `;comp=N`.
pub fn ftp_path(uri: &str) -> Option<(Option<u8>, String)> {
    let rest = uri
        .strip_prefix("mftp://")
        .or_else(|| uri.strip_prefix("mavlinkftp://"))?;
    let (comp, path) = match rest
        .strip_prefix("[;comp=")
        .or_else(|| rest.strip_prefix(";comp="))
    {
        Some(r) => {
            let digits: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
            let comp = digits.parse::<u8>().ok()?;
            let path = r[digits.len()..].trim_start_matches(']');
            (Some(comp), path.to_string())
        }
        None => (None, rest.to_string()),
    };
    (!path.is_empty()).then_some((comp, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small file in the same shape as PX4's all_events.json.
    pub(crate) const META: &str = r#"{
      "version": 2,
      "components": {
        "0": {"namespace": "common", "event_groups": {"default": {"events": {}}}},
        "1": {
          "namespace": "px4",
          "enums": {
            "health_component_t": {"type": "uint64_t", "is_bitfield": true, "entries": {
              "1": {"name": "none", "description": "None"},
              "8": {"name": "gps", "description": "GPS"},
              "134217728": {"name": "magnetometer", "description": "Magnetometer"}}},
            "navigation_mode_group_t": {"type": "uint32_t", "is_bitfield": true, "entries": {
              "1": {"name": "manual", "description": "Fully manual mode"},
              "4": {"name": "posctl", "description": "Position mode"},
              "8": {"name": "mission", "description": "Mission mode"}}},
            "failsafe_action_t": {"type": "uint8_t", "entries": {
              "3": {"name": "rtl", "description": "Return"}}}
          },
          "navigation_mode_groups": {"groups": {"0": [65536], "2": [196608], "3": [67371008]}},
          "event_groups": {
            "arming_check": {"events": {
              "100": {"name": "commander_arming_check_summary", "type": "summary", "message": "Arming check summary event",
                "arguments": [{"name": "chunk_idx", "type": "uint8_t"}, {"name": "error", "type": "px4::health_component_t"},
                  {"name": "warning", "type": "px4::health_component_t"}, {"name": "can_arm", "type": "px4::navigation_mode_group_t"},
                  {"name": "can_run", "type": "px4::navigation_mode_group_t"}]},
              "101": {"name": "check_modes_global_pos", "message": "Navigation error: No valid global position estimate",
                "description": "Wait for GPS. <profile name=\"dev\">Configure with <param>COM_ARM_WO_GPS</param>.</profile>",
                "arguments": [{"name": "modes", "type": "navigation_mode_group_t"}, {"name": "health_component_index", "type": "uint8_t"}]}
            }},
            "health": {"events": {
              "200": {"name": "commander_health_summary", "type": "summary", "message": "Health report summary event",
                "arguments": [{"name": "chunk_idx", "type": "uint8_t"}, {"name": "is_present", "type": "px4::health_component_t"},
                  {"name": "error", "type": "px4::health_component_t"}, {"name": "warning", "type": "px4::health_component_t"}]},
              "201": {"name": "check_mag_uncal", "message": "Compass {3} uncalibrated",
                "description": "Run <param>CAL_MAG0_ID</param> calibration.",
                "arguments": [{"name": "modes", "type": "navigation_mode_group_t"}, {"name": "health_component_index", "type": "uint8_t"}, {"name": "arg0", "type": "uint8_t"}]}
            }},
            "default": {"events": {
              "300": {"name": "wind", "message": "Wind speed above limit ({1:.1m/s}), \\{really\\}",
                "arguments": [{"name": "arg0", "type": "float"}]},
              "301": {"name": "failsafe", "type": "append_health_and_arming_messages", "message": "Failsafe activated: {2}",
                "arguments": [{"name": "arg0", "type": "uint32_t"}, {"name": "arg1", "type": "failsafe_action_t"}]}
            }}
          }
        }
      }
    }"#;

    fn id(sub: u32) -> u32 {
        (1 << 24) | sub
    }

    fn args(parts: &[&[u8]]) -> Vec<u8> {
        parts.concat()
    }

    fn ev(m: &Metadata, sub: u32, a: &[u8]) -> Decoded {
        m.decode(id(sub), 0x44, a).expect("known event")
    }

    #[test]
    fn parses_and_formats() {
        let m = Metadata::parse(META).unwrap();
        let d = ev(&m, 300, &12.34f32.to_le_bytes());
        assert_eq!(d.text, "Wind speed above limit (12.3 m/s), {really}");
        assert_eq!(d.severity, 4);
        assert!(d.is_message());
        // Enum argument, by its description.
        let d = ev(&m, 301, &args(&[&196608u32.to_le_bytes(), &[3]]));
        assert_eq!(d.text, "Failsafe activated: Return");
        // Developer-only text is hidden, parameters in the rest are collected.
        let d = ev(&m, 101, &args(&[&4u32.to_le_bytes(), &[3]]));
        assert_eq!(d.description, "Wait for GPS.");
        assert!(d.params.is_empty());
        let d = ev(&m, 201, &args(&[&4u32.to_le_bytes(), &[27], &[1]]));
        assert_eq!(d.text, "Compass 1 uncalibrated");
        assert_eq!(d.params, vec!["CAL_MAG0_ID".to_string()]);
        // Unknown id, short arguments.
        assert!(m.decode(id(999), 0, &[]).is_none());
        assert!(m.decode(id(300), 0, &[1, 2]).is_none());
    }

    #[test]
    fn mode_groups_map_custom_modes() {
        let m = Metadata::parse(META).unwrap();
        assert_eq!(m.mode_group_of(196608), Some(2));
        assert_eq!(m.mode_group_of(67371008), Some(3));
        assert_eq!(m.mode_group_of(1), None);
    }

    fn summary(m: &Metadata, chunk: u8, err: u64, can_arm: u32) -> Decoded {
        ev(
            m,
            100,
            &args(&[
                &[chunk],
                &err.to_le_bytes(),
                &0u64.to_le_bytes(),
                &can_arm.to_le_bytes(),
                &can_arm.to_le_bytes(),
            ]),
        )
    }

    fn health(m: &Metadata, chunk: u8, present: u64, err: u64) -> Decoded {
        ev(
            m,
            200,
            &args(&[
                &[chunk],
                &present.to_le_bytes(),
                &err.to_le_bytes(),
                &0u64.to_le_bytes(),
            ]),
        )
    }

    #[test]
    fn health_report_round() {
        let m = Metadata::parse(META).unwrap();
        let mut h = HealthChecks::default();
        // No GPS: position and mission can't arm, manual can.
        assert!(!h.handle(&m, &summary(&m, 0, 8, 0b1)));
        let nogps = ev(&m, 101, &args(&[&0b1100u32.to_le_bytes(), &[3]]));
        assert!(!h.handle(&m, &nogps));
        assert!(h.handle(&m, &health(&m, 0, 8 | 134217728, 8)));
        let r = h.report().unwrap();
        assert_eq!(r.checks.len(), 1);
        assert_eq!(r.checks[0].component.as_deref(), Some("gps"));
        assert_eq!(r.checks[0].kind, "arming");
        assert!(r.mode(0).unwrap().can_arm);
        assert!(!r.mode(2).unwrap().can_arm);
        assert_eq!(r.mode(2).unwrap().custom_modes, vec![196608]);
        let gps = r.components.iter().find(|c| c.name == "gps").unwrap();
        assert!(gps.present && gps.error && gps.arming_error);
        assert_eq!(r.checks_for(2).count(), 1);
        assert_eq!(r.checks_for(0).count(), 0);

        // Failsafe message gets the failing checks of the mode appended.
        let fs = ev(&m, 301, &args(&[&196608u32.to_le_bytes(), &[3]]));
        assert_eq!(
            with_checks(&m, &fs, h.report()),
            "Failsafe activated: Return Navigation error: No valid global position estimate"
        );

        // GPS back: an empty round clears it.
        h.handle(&m, &summary(&m, 0, 0, 0b1101));
        assert!(h.handle(&m, &health(&m, 0, 8, 0)));
        let r = h.report().unwrap();
        assert!(r.checks.is_empty());
        assert!(r.mode(2).unwrap().can_arm);
    }

    #[test]
    fn out_of_order_rounds_are_dropped() {
        let m = Metadata::parse(META).unwrap();
        let mut h = HealthChecks::default();
        // A check or health summary without the arming summary first.
        let nogps = ev(&m, 101, &args(&[&0b1100u32.to_le_bytes(), &[3]]));
        assert!(!h.handle(&m, &nogps));
        assert!(!h.handle(&m, &health(&m, 0, 8, 8)));
        assert!(h.report().is_none());
        // Mismatched chunk index.
        h.handle(&m, &summary(&m, 0, 8, 1));
        assert!(!h.handle(&m, &health(&m, 1, 8, 8)));
        assert!(h.report().is_none());
    }

    #[test]
    fn chunks_merge() {
        let m = Metadata::parse(META).unwrap();
        let mut h = HealthChecks::default();
        h.handle(&m, &summary(&m, 0, 0, 0b1101));
        h.handle(&m, &health(&m, 0, 8, 0));
        h.handle(&m, &summary(&m, 1, 134217728, 0b0001));
        let mag = ev(&m, 201, &args(&[&0b1100u32.to_le_bytes(), &[27], &[0]]));
        h.handle(&m, &mag);
        assert!(h.handle(&m, &health(&m, 1, 134217728, 134217728)));
        let r = h.report().unwrap();
        assert_eq!(r.checks.len(), 1);
        assert_eq!(r.checks[0].component.as_deref(), Some("magnetometer"));
        assert!(!r.mode(2).unwrap().can_arm, "AND over chunks");
        assert!(r.components.iter().any(|c| c.name == "gps" && c.present));
    }

    #[test]
    fn sequence_tracking() {
        let mut s = SeqTracker::default();
        assert_eq!(s.on_event(10), SeqAction::Deliver);
        assert_eq!(s.on_event(11), SeqAction::Deliver);
        assert_eq!(s.on_event(11), SeqAction::Ignore, "duplicate");
        // A late copy of an older one (re-sent events keep their old time): ignored.
        assert_eq!(s.on_event(10), SeqAction::Ignore);
        assert_eq!(s.on_event(14), SeqAction::Request(12), "gap");
        assert_eq!(s.on_event(12), SeqAction::Deliver);
        // The vehicle says it is at 15: ask for 13.
        assert_eq!(s.on_current(15, false), SeqAction::Request(13));
        assert_eq!(s.behind(), Some(13));
        // 13 is gone, oldest is 14.
        assert_eq!(s.on_error(13, 14), SeqAction::Request(14));
        assert_eq!(s.lost, 1);
        assert_eq!(s.on_event(14), SeqAction::Deliver);
        assert_eq!(s.on_event(15), SeqAction::Deliver);
        assert_eq!(s.behind(), None);
        // Wraps around.
        let mut s = SeqTracker::default();
        s.on_event(u16::MAX);
        assert_eq!(s.on_event(0), SeqAction::Deliver);
        // A reset flag (the vehicle rebooted) forgets the old sequence.
        assert_eq!(s.on_current(50, true), SeqAction::Ignore);
        assert_eq!(s.on_event(51), SeqAction::Deliver);
        // Rebooted without the flag: its latest is behind ours. Start from 0.
        let mut s = SeqTracker::default();
        s.on_event(500);
        assert_eq!(
            s.on_event(3),
            SeqAction::Ignore,
            "looks old until the vehicle says"
        );
        assert_eq!(s.on_current(4, false), SeqAction::Request(0));
        assert_eq!(s.on_event(0), SeqAction::Deliver);
    }

    #[test]
    fn general_file_and_uris() {
        let g = r#"{"metadataTypes": [{"type": 1, "uri": "mftp://etc/extras/parameters.json.xz"},
          {"fileCrc": 1904669916, "type": 4, "uri": "mftp://etc/extras/all_events.json.xz", "uriFallback": "https://example.com/all_events.json.xz"}], "version": 1}"#;
        let u = events_uri(g).unwrap();
        assert_eq!(u.uri, "mftp://etc/extras/all_events.json.xz");
        assert_eq!(u.crc, Some(1904669916));
        assert_eq!(
            u.fallback.as_deref(),
            Some("https://example.com/all_events.json.xz")
        );
        assert_eq!(events_uri(r#"{"metadataTypes": []}"#), None);
        assert_eq!(
            ftp_path("mftp://etc/extras/all_events.json.xz"),
            Some((None, "etc/extras/all_events.json.xz".into()))
        );
        assert_eq!(
            ftp_path("mftp://[;comp=1]etc/x.json"),
            Some((Some(1), "etc/x.json".into()))
        );
        assert_eq!(ftp_path("https://x"), None);
    }

    #[test]
    fn bundled_px4_events_load() {
        let m = bundled_px4().expect("bundled file parses");
        assert!(m.events.len() > 300);
        assert!(m
            .events
            .values()
            .any(|e| e.kind == "summary" && e.group == "arming_check"));
        assert!(!m.mode_groups.is_empty());
    }
}
