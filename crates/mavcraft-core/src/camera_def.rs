//! MAVLink camera definition files: the XML a camera points to from
//! CAMERA_INFORMATION (`cam_definition_uri`), which lists the settings it has
//! (ISO, shutter speed, white balance, video resolution...), their types,
//! choices and limits, and how they depend on each other.
//!
//! Settings are read and written as extended parameters (PARAM_EXT_*), with
//! the value packed into a 128-byte field by type. This module is the pure
//! part: parsing, packing values, and working out which settings to show and
//! which choices each has, given the values the camera reports.
//!
//! Dependencies between settings:
//! * An option can exclude other settings while it is chosen (`exclusions`):
//!   in automatic exposure there is no shutter speed to set.
//! * An option can narrow another setting's choices (`parameterranges`),
//!   optionally only while a third setting has a given value (`condition`).

use std::collections::HashMap;

use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, XmlVersion};
use serde::{Deserialize, Serialize};

use mavlink::dialects::ardupilotmega::MavParamExtType;

use crate::Error;

/// Largest definition file accepted, bytes (after decompression).
pub const MAX_SIZE: usize = 2 * 1024 * 1024;
/// Settings in one file at most.
const MAX_PARAMS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueType {
    Bool,
    U8,
    I8,
    U16,
    I16,
    U32,
    I32,
    U64,
    I64,
    F32,
    F64,
    /// Free text (MAV_PARAM_EXT_TYPE_CUSTOM).
    Custom,
}

impl ValueType {
    fn parse(s: &str) -> Option<ValueType> {
        Some(match s.trim().to_ascii_lowercase().as_str() {
            "bool" => ValueType::Bool,
            "uint8" => ValueType::U8,
            "int8" => ValueType::I8,
            "uint16" => ValueType::U16,
            "int16" => ValueType::I16,
            "uint32" => ValueType::U32,
            "int32" => ValueType::I32,
            "uint64" => ValueType::U64,
            "int64" => ValueType::I64,
            "float" => ValueType::F32,
            "double" => ValueType::F64,
            "custom" | "string" => ValueType::Custom,
            _ => return None,
        })
    }

    /// The PARAM_EXT type it travels as. A bool goes as a uint8.
    pub fn ext(self) -> MavParamExtType {
        use MavParamExtType::*;
        match self {
            ValueType::Bool | ValueType::U8 => MAV_PARAM_EXT_TYPE_UINT8,
            ValueType::I8 => MAV_PARAM_EXT_TYPE_INT8,
            ValueType::U16 => MAV_PARAM_EXT_TYPE_UINT16,
            ValueType::I16 => MAV_PARAM_EXT_TYPE_INT16,
            ValueType::U32 => MAV_PARAM_EXT_TYPE_UINT32,
            ValueType::I32 => MAV_PARAM_EXT_TYPE_INT32,
            ValueType::U64 => MAV_PARAM_EXT_TYPE_UINT64,
            ValueType::I64 => MAV_PARAM_EXT_TYPE_INT64,
            ValueType::F32 => MAV_PARAM_EXT_TYPE_REAL32,
            ValueType::F64 => MAV_PARAM_EXT_TYPE_REAL64,
            ValueType::Custom => MAV_PARAM_EXT_TYPE_CUSTOM,
        }
    }

    fn is_int(self) -> bool {
        !matches!(self, ValueType::F32 | ValueType::F64 | ValueType::Custom)
    }
}

/// A setting's value: a number (bools are 0 and 1) or text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Value {
    Num(f64),
    Text(String),
}

impl Value {
    pub fn num(&self) -> Option<f64> {
        match self {
            Value::Num(v) => Some(*v),
            Value::Text(_) => None,
        }
    }

    /// Equal as the camera sees it: floats within rounding of a 32-bit float.
    pub fn same(&self, other: &Value) -> bool {
        match (self, other) {
            (Value::Num(a), Value::Num(b)) => {
                a == b || (a - b).abs() <= 1e-6 * a.abs().max(b.abs()).max(1e-3)
            }
            (Value::Text(a), Value::Text(b)) => a == b,
            _ => false,
        }
    }

    /// Parse the text of a definition file as a value of `kind`.
    fn parse(kind: ValueType, s: &str) -> Option<Value> {
        let s = s.trim();
        match kind {
            ValueType::Custom => Some(Value::Text(s.to_string())),
            ValueType::Bool => match s.to_ascii_lowercase().as_str() {
                "true" | "1" | "on" | "yes" => Some(Value::Num(1.0)),
                "false" | "0" | "off" | "no" => Some(Value::Num(0.0)),
                _ => None,
            },
            _ => s
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite())
                .map(Value::Num),
        }
    }
}

/// One choice of a setting.
#[derive(Debug, Clone, PartialEq)]
pub struct Choice {
    pub name: String,
    pub value: Value,
    /// Settings hidden while this choice is made.
    pub exclusions: Vec<String>,
    /// Other settings' choices narrowed while this choice is made.
    pub ranges: Vec<Range>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Range {
    /// The setting whose choices are narrowed.
    pub param: String,
    /// Only while this setting has this value.
    pub condition: Option<(String, String)>,
    /// The choices left: (name, value as written).
    pub options: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Param {
    pub name: String,
    pub kind: ValueType,
    pub default: Option<Value>,
    pub description: String,
    /// Shown as a setting (`control="0"` settings are driven elsewhere, such
    /// as the camera mode).
    pub control: bool,
    pub readonly: bool,
    pub writeonly: bool,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    pub decimals: Option<u8>,
    pub options: Vec<Choice>,
    /// Settings the camera may change when this one changes: read again after.
    pub updates: Vec<String>,
}

impl Param {
    pub fn choice(&self, v: &Value) -> Option<&Choice> {
        self.options.iter().find(|c| c.value.same(v))
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Definition {
    pub version: u32,
    pub model: String,
    pub vendor: String,
    pub params: Vec<Param>,
}

impl Definition {
    pub fn param(&self, name: &str) -> Option<&Param> {
        self.params.iter().find(|p| p.name == name)
    }
}

fn bad(why: impl Into<String>) -> Error {
    Error::BadFile(format!("camera definition: {}", why.into()))
}

fn attr(e: &BytesStart, name: &str) -> Option<String> {
    e.attributes().flatten().find_map(|a| {
        (a.key.local_name().as_ref() == name).then(|| {
            a.normalized_value(XmlVersion::Implicit1_0)
                .map(|v| v.into_owned())
                .unwrap_or_default()
        })
    })
}

fn flag(e: &BytesStart, name: &str, default: bool) -> bool {
    match attr(e, name) {
        Some(v) => matches!(v.trim(), "1" | "true" | "True" | "TRUE"),
        None => default,
    }
}

fn number(e: &BytesStart, name: &str) -> Option<f64> {
    attr(e, name)?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
}

/// Parse a definition file.
pub fn parse(xml: &str) -> Result<Definition, Error> {
    if xml.len() > MAX_SIZE {
        return Err(bad("file too large"));
    }
    let mut r = Reader::from_str(xml);
    let mut def = Definition::default();
    let mut stack: Vec<String> = Vec::new();
    let mut text = String::new();
    let mut param: Option<Param> = None;
    let mut choice: Option<Choice> = None;
    let mut range: Option<Range> = None;
    let mut seen_root = false;
    // Option values as written, parsed once the setting's type is known.
    let mut raw_default: Option<String> = None;
    let mut raw_choices: Vec<(Choice, String)> = Vec::new();

    loop {
        let ev = r.read_event().map_err(|e| bad(e.to_string()))?;
        let (e, empty) = match &ev {
            Event::Start(e) => (Some(e.clone()), false),
            Event::Empty(e) => (Some(e.clone()), true),
            _ => (None, false),
        };
        if let Some(e) = e {
            let n = e.local_name().as_ref().to_string();
            text.clear();
            match n.as_str() {
                "mavlinkcamera" => seen_root = true,
                "definition" if stack.last().is_some_and(|p| p == "mavlinkcamera") => {
                    def.version = number(&e, "version").unwrap_or(0.0).max(0.0) as u32;
                }
                "parameter" if stack.last().is_some_and(|p| p == "parameters") => {
                    let name = attr(&e, "name").unwrap_or_default().trim().to_string();
                    let kind = attr(&e, "type").and_then(|t| ValueType::parse(&t));
                    match kind {
                        Some(kind) if !name.is_empty() && name.len() <= 16 => {
                            raw_default = attr(&e, "default");
                            raw_choices.clear();
                            param = Some(Param {
                                name,
                                kind,
                                default: None,
                                description: String::new(),
                                control: flag(&e, "control", true),
                                readonly: flag(&e, "readonly", false),
                                writeonly: flag(&e, "writeonly", false),
                                min: number(&e, "min"),
                                max: number(&e, "max"),
                                step: number(&e, "step").filter(|s| *s > 0.0),
                                decimals: number(&e, "decimalPlaces")
                                    .map(|d| d.clamp(0.0, 9.0) as u8),
                                options: Vec::new(),
                                updates: Vec::new(),
                            });
                        }
                        // A setting of a type we don't know is skipped, not guessed.
                        _ => param = None,
                    }
                }
                "option" if param.is_some() && stack.last().is_some_and(|p| p == "options") => {
                    let value = attr(&e, "value").unwrap_or_default();
                    let c = Choice {
                        name: attr(&e, "name").unwrap_or_else(|| value.clone()),
                        value: Value::Num(0.0),
                        exclusions: Vec::new(),
                        ranges: Vec::new(),
                    };
                    if empty {
                        raw_choices.push((c, value));
                    } else {
                        choice = Some(c);
                        // Keep the written value with the open choice.
                        raw_choices.push((
                            Choice {
                                name: String::new(),
                                value: Value::Num(0.0),
                                exclusions: Vec::new(),
                                ranges: Vec::new(),
                            },
                            value,
                        ));
                    }
                }
                "parameterrange" if choice.is_some() => {
                    let condition = attr(&e, "condition").and_then(|c| {
                        let (a, b) = c.split_once('=')?;
                        Some((a.trim().to_string(), b.trim().to_string()))
                    });
                    let r = Range {
                        param: attr(&e, "parameter").unwrap_or_default(),
                        condition,
                        options: Vec::new(),
                    };
                    if empty {
                        if let Some(c) = choice.as_mut() {
                            c.ranges.push(r);
                        }
                    } else {
                        range = Some(r);
                    }
                }
                "roption" => {
                    if let Some(r) = range.as_mut() {
                        let v = attr(&e, "value").unwrap_or_default();
                        r.options
                            .push((attr(&e, "name").unwrap_or_else(|| v.clone()), v));
                    }
                }
                _ => {}
            }
            if !empty {
                stack.push(n);
            }
            continue;
        }
        match ev {
            Event::Text(t) => text.push_str(&t.xml10_content()),
            Event::CData(t) => text.push_str(&t.xml10_content()),
            Event::GeneralRef(g) => {
                let c = match g.resolve_char_ref() {
                    Ok(Some(c)) => Some(c),
                    _ => match g.xml10_content().as_ref() {
                        "amp" => Some('&'),
                        "lt" => Some('<'),
                        "gt" => Some('>'),
                        "quot" => Some('"'),
                        "apos" => Some('\''),
                        _ => None,
                    },
                };
                if let Some(c) = c {
                    text.push(c);
                }
            }
            Event::End(_) => {
                let Some(n) = stack.pop() else { continue };
                let parent = stack.last().map(String::as_str);
                let t = text.trim().to_string();
                match (n.as_str(), parent) {
                    ("model", Some("definition")) => def.model = t,
                    ("vendor", Some("definition")) => def.vendor = t,
                    ("description", Some("parameter")) => {
                        if let Some(p) = param.as_mut() {
                            p.description = t;
                        }
                    }
                    ("update", Some("updates")) => {
                        if let Some(p) = param.as_mut() {
                            if !t.is_empty() {
                                p.updates.push(t);
                            }
                        }
                    }
                    ("exclude", Some("exclusions")) => {
                        if let Some(c) = choice.as_mut() {
                            // Some files list several, separated by commas.
                            c.exclusions.extend(
                                t.split(',')
                                    .map(|s| s.trim().to_string())
                                    .filter(|s| !s.is_empty()),
                            );
                        }
                    }
                    ("parameterrange", _) => {
                        if let (Some(r), Some(c)) = (range.take(), choice.as_mut()) {
                            c.ranges.push(r);
                        }
                    }
                    ("option", Some("options")) => {
                        if let Some(c) = choice.take() {
                            if let Some(last) = raw_choices.last_mut() {
                                let value = std::mem::take(&mut last.1);
                                *last = (c, value);
                            }
                        }
                    }
                    ("parameter", Some("parameters")) => {
                        if let Some(mut p) = param.take() {
                            p.default = raw_default.take().and_then(|d| Value::parse(p.kind, &d));
                            for (mut c, v) in raw_choices.drain(..) {
                                if let Some(v) = Value::parse(p.kind, &v) {
                                    c.value = v;
                                    p.options.push(c);
                                }
                            }
                            if def.params.len() >= MAX_PARAMS {
                                return Err(bad("too many settings"));
                            }
                            if def.param(&p.name).is_none() {
                                def.params.push(p);
                            }
                        }
                    }
                    _ => {}
                }
                text.clear();
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !seen_root {
        return Err(bad("not a MAVLink camera definition"));
    }
    Ok(def)
}

/// Decompress a definition file if it is xz or gzip compressed, and read it as text.
pub fn decode_file(bytes: &[u8]) -> Result<String, Error> {
    use std::io::Read;
    let raw = if bytes.starts_with(&[0xFD, b'7', b'z', b'X', b'Z', 0x00]) {
        let mut out = Vec::new();
        lzma_rs::xz_decompress(&mut std::io::BufReader::new(bytes), &mut out)
            .map_err(|e| bad(format!("xz: {e}")))?;
        out
    } else if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(bytes)
            .take(MAX_SIZE as u64 + 1)
            .read_to_end(&mut out)
            .map_err(|e| bad(format!("gzip: {e}")))?;
        out
    } else {
        bytes.to_vec()
    };
    if raw.len() > MAX_SIZE {
        return Err(bad("file too large"));
    }
    let s = String::from_utf8_lossy(&raw);
    Ok(s.trim_start_matches('\u{feff}').to_string())
}

// ------------------------------------------------------------------ values on the wire

/// Pack a value into PARAM_EXT's 128-byte field.
pub fn encode(kind: ValueType, v: &Value) -> Option<[u8; 128]> {
    let mut out = [0u8; 128];
    match (kind, v) {
        (ValueType::Custom, Value::Text(s)) => {
            let b = s.as_bytes();
            if b.len() > 128 {
                return None;
            }
            out[..b.len()].copy_from_slice(b);
        }
        (ValueType::Custom, Value::Num(_)) | (_, Value::Text(_)) => return None,
        (k, Value::Num(n)) => {
            let n = *n;
            if !n.is_finite() {
                return None;
            }
            let int = |lo: f64, hi: f64| -> Option<i128> {
                let r = n.round();
                ((r - n).abs() < 1e-9 && r >= lo && r <= hi).then_some(r as i128)
            };
            let bytes: Vec<u8> = match k {
                ValueType::Bool => vec![(n != 0.0) as u8],
                ValueType::U8 => vec![int(0.0, u8::MAX as f64)? as u8],
                ValueType::I8 => (int(i8::MIN as f64, i8::MAX as f64)? as i8)
                    .to_le_bytes()
                    .to_vec(),
                ValueType::U16 => (int(0.0, u16::MAX as f64)? as u16).to_le_bytes().to_vec(),
                ValueType::I16 => (int(i16::MIN as f64, i16::MAX as f64)? as i16)
                    .to_le_bytes()
                    .to_vec(),
                ValueType::U32 => (int(0.0, u32::MAX as f64)? as u32).to_le_bytes().to_vec(),
                ValueType::I32 => (int(i32::MIN as f64, i32::MAX as f64)? as i32)
                    .to_le_bytes()
                    .to_vec(),
                ValueType::U64 => (int(0.0, u64::MAX as f64)? as u64).to_le_bytes().to_vec(),
                ValueType::I64 => (int(i64::MIN as f64, i64::MAX as f64)? as i64)
                    .to_le_bytes()
                    .to_vec(),
                ValueType::F32 => (n as f32).to_le_bytes().to_vec(),
                ValueType::F64 => n.to_le_bytes().to_vec(),
                ValueType::Custom => unreachable!(),
            };
            out[..bytes.len()].copy_from_slice(&bytes);
        }
    }
    Some(out)
}

/// Unpack PARAM_EXT's value field as `ty`.
pub fn decode(ty: MavParamExtType, raw: &[u8]) -> Option<Value> {
    use MavParamExtType::*;
    let b = |n: usize| -> Option<&[u8]> { raw.get(..n) };
    Some(Value::Num(match ty {
        MAV_PARAM_EXT_TYPE_UINT8 => *raw.first()? as f64,
        MAV_PARAM_EXT_TYPE_INT8 => *raw.first()? as i8 as f64,
        MAV_PARAM_EXT_TYPE_UINT16 => u16::from_le_bytes(b(2)?.try_into().ok()?) as f64,
        MAV_PARAM_EXT_TYPE_INT16 => i16::from_le_bytes(b(2)?.try_into().ok()?) as f64,
        MAV_PARAM_EXT_TYPE_UINT32 => u32::from_le_bytes(b(4)?.try_into().ok()?) as f64,
        MAV_PARAM_EXT_TYPE_INT32 => i32::from_le_bytes(b(4)?.try_into().ok()?) as f64,
        MAV_PARAM_EXT_TYPE_UINT64 => u64::from_le_bytes(b(8)?.try_into().ok()?) as f64,
        MAV_PARAM_EXT_TYPE_INT64 => i64::from_le_bytes(b(8)?.try_into().ok()?) as f64,
        MAV_PARAM_EXT_TYPE_REAL32 => {
            let v = f32::from_le_bytes(b(4)?.try_into().ok()?);
            if !v.is_finite() {
                return None;
            }
            // 1/250 s sent as a float reads back as 0.004000000189: keep what it meant.
            format!("{v}").parse::<f64>().ok()?
        }
        MAV_PARAM_EXT_TYPE_REAL64 => f64::from_le_bytes(b(8)?.try_into().ok()?),
        MAV_PARAM_EXT_TYPE_CUSTOM => {
            let end = raw.iter().position(|c| *c == 0).unwrap_or(raw.len());
            return Some(Value::Text(
                String::from_utf8_lossy(&raw[..end]).trim().to_string(),
            ));
        }
    }))
}

/// A 16-character parameter id as text.
pub fn id_text(id: &[u8]) -> String {
    let end = id.iter().position(|c| *c == 0).unwrap_or(id.len());
    String::from_utf8_lossy(&id[..end]).trim().to_string()
}

pub fn id_bytes(name: &str) -> [u8; 16] {
    let mut out = [0u8; 16];
    let b = name.as_bytes();
    let n = b.len().min(16);
    out[..n].copy_from_slice(&b[..n]);
    out
}

// ------------------------------------------------------------------ what to show

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Control {
    /// Pick one of a list.
    Select,
    /// On or off.
    Toggle,
    /// A number between limits, by step.
    Slider,
    /// A number without limits.
    Number,
    Text,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OptionView {
    pub label: String,
    pub value: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SettingView {
    pub name: String,
    pub label: String,
    pub control: Control,
    /// As the camera last reported it (None until it has).
    pub value: Option<Value>,
    /// The choices left, for a select.
    pub options: Vec<OptionView>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub step: Option<f64>,
    pub decimals: Option<u8>,
    pub readonly: bool,
}

/// The choices of `p` left after other settings' `parameterranges`.
fn allowed(def: &Definition, values: &HashMap<String, Value>, p: &Param) -> Option<Vec<Value>> {
    let mut left: Option<Vec<Value>> = None;
    for other in &def.params {
        let Some(c) = values.get(&other.name).and_then(|v| other.choice(v)) else {
            continue;
        };
        for r in c.ranges.iter().filter(|r| r.param == p.name) {
            if let Some((cp, cv)) = &r.condition {
                let holds = match (values.get(cp), def.param(cp)) {
                    (Some(v), Some(cparam)) => {
                        Value::parse(cparam.kind, cv).is_some_and(|want| want.same(v))
                    }
                    _ => false,
                };
                if !holds {
                    continue;
                }
            }
            let these: Vec<Value> = r
                .options
                .iter()
                .filter_map(|(_, v)| Value::parse(p.kind, v))
                .collect();
            left = Some(match left {
                None => these,
                Some(prev) => prev
                    .into_iter()
                    .filter(|v| these.iter().any(|t| t.same(v)))
                    .collect(),
            });
        }
    }
    left
}

/// Settings hidden by the choices made now.
pub fn excluded(def: &Definition, values: &HashMap<String, Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for p in &def.params {
        if let Some(c) = values.get(&p.name).and_then(|v| p.choice(v)) {
            for x in &c.exclusions {
                if !out.contains(x) {
                    out.push(x.clone());
                }
            }
        }
    }
    out
}

/// The settings to show, in the file's order, with the choices each has now.
pub fn settings(def: &Definition, values: &HashMap<String, Value>) -> Vec<SettingView> {
    let hidden = excluded(def, values);
    def.params
        .iter()
        .filter(|p| p.control && !hidden.contains(&p.name))
        .map(|p| {
            let value = values.get(&p.name).cloned();
            let mut options: Vec<OptionView> = match allowed(def, values, p) {
                Some(left) => p
                    .options
                    .iter()
                    .filter(|c| left.iter().any(|v| v.same(&c.value)))
                    .map(|c| OptionView {
                        label: c.name.clone(),
                        value: c.value.clone(),
                    })
                    .collect(),
                None => p
                    .options
                    .iter()
                    .map(|c| OptionView {
                        label: c.name.clone(),
                        value: c.value.clone(),
                    })
                    .collect(),
            };
            // A value the camera reports that the file doesn't list is still shown.
            if !p.options.is_empty() {
                if let Some(v) = &value {
                    if !options.iter().any(|o| o.value.same(v)) {
                        let label = p
                            .choice(v)
                            .map(|c| c.name.clone())
                            .unwrap_or_else(|| show(v));
                        options.push(OptionView {
                            label,
                            value: v.clone(),
                        });
                    }
                }
            }
            let control = if !p.options.is_empty() {
                Control::Select
            } else if p.kind == ValueType::Bool {
                Control::Toggle
            } else if p.kind == ValueType::Custom {
                Control::Text
            } else if p.min.is_some() && p.max.is_some() {
                Control::Slider
            } else {
                Control::Number
            };
            SettingView {
                name: p.name.clone(),
                label: if p.description.is_empty() {
                    p.name.clone()
                } else {
                    p.description.clone()
                },
                control,
                value: if p.writeonly { None } else { value },
                options,
                min: p.min,
                max: p.max,
                step: p.step.or(p.kind.is_int().then_some(1.0)),
                decimals: p.decimals,
                readonly: p.readonly,
            }
        })
        .collect()
}

fn show(v: &Value) -> String {
    match v {
        Value::Num(n) => format!("{n}"),
        Value::Text(s) => s.clone(),
    }
}

/// Check a value before it is written: a known choice (of those left), or
/// within the limits, of the right type.
pub fn check(
    def: &Definition,
    values: &HashMap<String, Value>,
    name: &str,
    v: &Value,
) -> Result<(), Error> {
    let p = def
        .param(name)
        .ok_or_else(|| Error::UnknownParam(name.to_string()))?;
    if p.readonly || !p.control {
        return Err(Error::Rejected(format!("{name} is read-only")));
    }
    if excluded(def, values).iter().any(|x| x == name) {
        return Err(Error::Rejected(format!("{name} is not available now")));
    }
    if encode(p.kind, v).is_none() {
        return Err(Error::Rejected(format!("{name}: wrong type")));
    }
    if !p.options.is_empty() {
        let ok = match allowed(def, values, p) {
            Some(left) => left.iter().any(|x| x.same(v)),
            None => p.choice(v).is_some(),
        };
        if !ok {
            return Err(Error::Rejected(format!("{name}: not one of its choices")));
        }
    } else if let Some(n) = v.num() {
        if p.min.is_some_and(|m| n < m - 1e-9) || p.max.is_some_and(|m| n > m + 1e-9) {
            return Err(Error::Rejected(format!("{name}: out of range")));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const XML: &str = r#"<?xml version="1.0" encoding="UTF-8" ?>
<mavlinkcamera>
  <definition version="3">
    <model>EO-4K</model>
    <vendor>Acme &amp; Co</vendor>
  </definition>
  <parameters>
    <parameter name="CAM_MODE" type="uint32" default="1" control="0">
      <description>Camera Mode</description>
      <options>
        <option name="Photo" value="0">
          <exclusions><exclude>CAM_VIDRES</exclude></exclusions>
        </option>
        <option name="Video" value="1">
          <exclusions><exclude>CAM_PHOTOFMT, CAM_PHOTORATIO</exclude></exclusions>
        </option>
      </options>
    </parameter>
    <parameter name="CAM_EXPMODE" type="uint32" default="0">
      <description>Exposure Mode</description>
      <options>
        <option name="Auto" value="0">
          <exclusions>
            <exclude>CAM_ISO</exclude>
            <exclude>CAM_SHUTTERSPD</exclude>
          </exclusions>
        </option>
        <option name="Manual" value="1">
          <exclusions><exclude>CAM_EV</exclude></exclusions>
        </option>
      </options>
      <updates><update>CAM_ISO</update><update>CAM_SHUTTERSPD</update></updates>
    </parameter>
    <parameter name="CAM_ISO" type="uint32" default="100">
      <description>ISO</description>
      <options>
        <option name="100" value="100" />
        <option name="400" value="400" />
        <option name="1600" value="1600" />
      </options>
    </parameter>
    <parameter name="CAM_SHUTTERSPD" type="float" default="0.004">
      <description>Shutter Speed</description>
      <options>
        <option name="1/60" value="0.0166666" />
        <option name="1/250" value="0.004" />
      </options>
    </parameter>
    <parameter name="CAM_EV" type="float" default="0" min="-2" max="2" step="0.5" decimalPlaces="1">
      <description>Exposure Compensation</description>
    </parameter>
    <parameter name="CAM_PHOTOFMT" type="uint8" default="0">
      <description>Image Format</description>
      <options>
        <option name="JPEG" value="0" />
        <option name="RAW" value="1">
          <parameterranges>
            <parameterrange parameter="CAM_PHOTORATIO" condition="CAM_MODE=0">
              <roption name="4:3" value="1" />
            </parameterrange>
          </parameterranges>
        </option>
      </options>
    </parameter>
    <parameter name="CAM_PHOTORATIO" type="uint8" default="1">
      <description>Aspect Ratio</description>
      <options>
        <option name="16:9" value="0" />
        <option name="4:3" value="1" />
      </options>
    </parameter>
    <parameter name="CAM_VIDRES" type="uint32" default="0">
      <description>Video Resolution</description>
      <options>
        <option name="4K 30" value="0" />
        <option name="1080p 60" value="1" />
      </options>
    </parameter>
    <parameter name="CAM_STAMP" type="bool" default="false">
      <description>Date stamp</description>
    </parameter>
    <parameter name="CAM_ARTIST" type="custom" default="">
      <description>Artist</description>
    </parameter>
    <parameter name="CAM_ODD" type="quaternion" default="0" />
  </parameters>
  <localization>
    <locale name="de_DE"><substitute original="Photo">Foto</substitute></locale>
  </localization>
</mavlinkcamera>"#;

    fn vals(v: &[(&str, Value)]) -> HashMap<String, Value> {
        v.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    #[test]
    fn parses_a_definition() {
        let d = parse(XML).unwrap();
        assert_eq!(d.version, 3);
        assert_eq!(d.model, "EO-4K");
        assert_eq!(d.vendor, "Acme & Co");
        // The unknown type is skipped, not guessed.
        assert_eq!(d.params.len(), 10);
        let mode = d.param("CAM_MODE").unwrap();
        assert!(!mode.control);
        assert_eq!(mode.default, Some(Value::Num(1.0)));
        assert_eq!(
            mode.options[1].exclusions,
            ["CAM_PHOTOFMT", "CAM_PHOTORATIO"]
        );
        let exp = d.param("CAM_EXPMODE").unwrap();
        assert_eq!(exp.options[0].exclusions, ["CAM_ISO", "CAM_SHUTTERSPD"]);
        assert_eq!(exp.updates, ["CAM_ISO", "CAM_SHUTTERSPD"]);
        let ev = d.param("CAM_EV").unwrap();
        assert_eq!(
            (ev.min, ev.max, ev.step, ev.decimals),
            (Some(-2.0), Some(2.0), Some(0.5), Some(1))
        );
        let fmt = d.param("CAM_PHOTOFMT").unwrap();
        assert_eq!(fmt.options[1].ranges[0].param, "CAM_PHOTORATIO");
        assert_eq!(
            fmt.options[1].ranges[0].condition,
            Some(("CAM_MODE".into(), "0".into()))
        );
        assert_eq!(d.param("CAM_STAMP").unwrap().default, Some(Value::Num(0.0)));
        assert_eq!(d.param("CAM_ARTIST").unwrap().kind, ValueType::Custom);
        assert_eq!(d.param("CAM_ISO").unwrap().options.len(), 3);
    }

    #[test]
    fn refuses_what_is_not_a_definition() {
        assert!(parse("<html><body>404</body></html>").is_err());
        assert!(parse("not xml <<<").is_err());
    }

    #[test]
    fn exclusions_follow_the_choices() {
        let d = parse(XML).unwrap();
        let auto_photo = vals(&[
            ("CAM_MODE", Value::Num(0.0)),
            ("CAM_EXPMODE", Value::Num(0.0)),
        ]);
        let names: Vec<String> = settings(&d, &auto_photo)
            .into_iter()
            .map(|s| s.name)
            .collect();
        assert_eq!(
            names,
            [
                "CAM_EXPMODE",
                "CAM_EV",
                "CAM_PHOTOFMT",
                "CAM_PHOTORATIO",
                "CAM_STAMP",
                "CAM_ARTIST"
            ]
        );
        let manual_video = vals(&[
            ("CAM_MODE", Value::Num(1.0)),
            ("CAM_EXPMODE", Value::Num(1.0)),
        ]);
        let names: Vec<String> = settings(&d, &manual_video)
            .into_iter()
            .map(|s| s.name)
            .collect();
        assert_eq!(
            names,
            [
                "CAM_EXPMODE",
                "CAM_ISO",
                "CAM_SHUTTERSPD",
                "CAM_VIDRES",
                "CAM_STAMP",
                "CAM_ARTIST"
            ]
        );
        // Writing a hidden setting is refused.
        assert!(check(&d, &manual_video, "CAM_EV", &Value::Num(0.5)).is_err());
        assert!(check(&d, &manual_video, "CAM_ISO", &Value::Num(400.0)).is_ok());
        assert!(check(&d, &manual_video, "CAM_ISO", &Value::Num(500.0)).is_err());
        assert!(check(&d, &manual_video, "CAM_MODE", &Value::Num(0.0)).is_err());
    }

    #[test]
    fn ranges_narrow_choices_only_while_their_condition_holds() {
        let d = parse(XML).unwrap();
        let raw_photo = vals(&[
            ("CAM_MODE", Value::Num(0.0)),
            ("CAM_PHOTOFMT", Value::Num(1.0)),
        ]);
        let s = settings(&d, &raw_photo);
        let ratio = s.iter().find(|s| s.name == "CAM_PHOTORATIO").unwrap();
        assert_eq!(ratio.options.len(), 1);
        assert_eq!(ratio.options[0].label, "4:3");
        assert!(check(&d, &raw_photo, "CAM_PHOTORATIO", &Value::Num(0.0)).is_err());
        // JPEG: both ratios.
        let jpeg = vals(&[
            ("CAM_MODE", Value::Num(0.0)),
            ("CAM_PHOTOFMT", Value::Num(0.0)),
        ]);
        let s = settings(&d, &jpeg);
        assert_eq!(
            s.iter()
                .find(|s| s.name == "CAM_PHOTORATIO")
                .unwrap()
                .options
                .len(),
            2
        );
        // Condition not met (survey mode 2): no narrowing.
        let other = vals(&[
            ("CAM_MODE", Value::Num(2.0)),
            ("CAM_PHOTOFMT", Value::Num(1.0)),
        ]);
        let s = settings(&d, &other);
        assert_eq!(
            s.iter()
                .find(|s| s.name == "CAM_PHOTORATIO")
                .unwrap()
                .options
                .len(),
            2
        );
    }

    #[test]
    fn controls_follow_the_type() {
        let d = parse(XML).unwrap();
        let s = settings(&d, &vals(&[("CAM_EXPMODE", Value::Num(0.0))]));
        let get = |n: &str| s.iter().find(|x| x.name == n).unwrap().clone();
        assert_eq!(get("CAM_EXPMODE").control, Control::Select);
        assert_eq!(get("CAM_EXPMODE").label, "Exposure Mode");
        assert_eq!(get("CAM_EV").control, Control::Slider);
        assert_eq!(get("CAM_STAMP").control, Control::Toggle);
        assert_eq!(get("CAM_ARTIST").control, Control::Text);
        assert_eq!(get("CAM_EV").value, None);
        assert!(check(&d, &HashMap::new(), "CAM_EV", &Value::Num(2.5)).is_err());
        assert!(check(&d, &HashMap::new(), "CAM_EV", &Value::Num(-1.5)).is_ok());
    }

    #[test]
    fn an_unlisted_value_is_still_shown() {
        let d = parse(XML).unwrap();
        let s = settings(
            &d,
            &vals(&[
                ("CAM_EXPMODE", Value::Num(1.0)),
                ("CAM_ISO", Value::Num(3200.0)),
            ]),
        );
        let iso = s.iter().find(|x| x.name == "CAM_ISO").unwrap();
        assert_eq!(iso.options.len(), 4);
        assert_eq!(iso.options[3].label, "3200");
    }

    #[test]
    fn values_pack_and_unpack() {
        use MavParamExtType::*;
        let cases: [(ValueType, Value); 8] = [
            (ValueType::U8, Value::Num(200.0)),
            (ValueType::I8, Value::Num(-5.0)),
            (ValueType::U16, Value::Num(65000.0)),
            (ValueType::I32, Value::Num(-70000.0)),
            (ValueType::U32, Value::Num(1600.0)),
            (ValueType::F32, Value::Num(0.004)),
            (ValueType::F64, Value::Num(1.0 / 3.0)),
            (ValueType::Custom, Value::Text("Bernt".into())),
        ];
        for (k, v) in cases {
            let raw = encode(k, &v).unwrap();
            assert!(decode(k.ext(), &raw).unwrap().same(&v), "{k:?}");
        }
        assert_eq!(
            decode(
                MAV_PARAM_EXT_TYPE_REAL32,
                &encode(ValueType::F32, &Value::Num(0.004)).unwrap()
            ),
            Some(Value::Num(0.004))
        );
        assert_eq!(encode(ValueType::Bool, &Value::Num(1.0)).unwrap()[0], 1);
        assert!(encode(ValueType::U8, &Value::Num(256.0)).is_none());
        assert!(encode(ValueType::U8, &Value::Num(1.5)).is_none());
        assert!(encode(ValueType::U8, &Value::Text("x".into())).is_none());
        assert!(encode(ValueType::Custom, &Value::Text("x".repeat(129))).is_none());
        assert_eq!(id_text(&id_bytes("CAM_SHUTTERSPD")), "CAM_SHUTTERSPD");
    }

    #[test]
    fn compressed_files_are_read() {
        use std::io::Write;
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(XML.as_bytes()).unwrap();
        let gz = gz.finish().unwrap();
        assert_eq!(parse(&decode_file(&gz).unwrap()).unwrap().model, "EO-4K");
        let mut xz = Vec::new();
        lzma_rs::xz_compress(&mut std::io::BufReader::new(XML.as_bytes()), &mut xz).unwrap();
        assert_eq!(parse(&decode_file(&xz).unwrap()).unwrap().model, "EO-4K");
    }
}
