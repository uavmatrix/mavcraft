//! PX4 ULog (`.ulg`) logs.
//!
//! A 16-byte header, then messages of `[size u16][type u8][payload]`: formats
//! (`F`), info (`I`/`M`), parameters (`P`), subscriptions (`A`), data (`D`),
//! log text (`L`/`C`) and dropouts (`O`). Nested types are flattened into
//! `parent.child` and arrays into `name[i]`. As with DataFlash, indexing
//! keeps offsets only and fields are decoded when asked for.

use std::collections::{BTreeMap, HashMap};

use super::{Column, Event, FieldInfo, ModeSpan, MsgInfo, ReviewError, ReviewLog, Track, Trigger};
use crate::autopilot::VehicleClass;

pub const MAGIC: &[u8] = b"ULog\x01\x12\x35";

#[derive(Debug, Clone, Copy, PartialEq)]
enum Prim {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    I64,
    U64,
    F32,
    F64,
    Bool,
    Char,
}

impl Prim {
    fn parse(s: &str) -> Option<Prim> {
        Some(match s {
            "int8_t" => Prim::I8,
            "uint8_t" => Prim::U8,
            "int16_t" => Prim::I16,
            "uint16_t" => Prim::U16,
            "int32_t" => Prim::I32,
            "uint32_t" => Prim::U32,
            "int64_t" => Prim::I64,
            "uint64_t" => Prim::U64,
            "float" => Prim::F32,
            "double" => Prim::F64,
            "bool" => Prim::Bool,
            "char" => Prim::Char,
            _ => return None,
        })
    }
    fn size(self) -> usize {
        match self {
            Prim::I8 | Prim::U8 | Prim::Bool | Prim::Char => 1,
            Prim::I16 | Prim::U16 => 2,
            Prim::I32 | Prim::U32 | Prim::F32 => 4,
            Prim::I64 | Prim::U64 | Prim::F64 => 8,
        }
    }
    fn read(self, p: &[u8]) -> Option<f64> {
        let n = self.size();
        if p.len() < n {
            return None;
        }
        let mut b = [0u8; 8];
        b[..n].copy_from_slice(&p[..n]);
        Some(match self {
            Prim::I8 => p[0] as i8 as f64,
            Prim::U8 | Prim::Bool | Prim::Char => p[0] as f64,
            Prim::I16 => i16::from_le_bytes([b[0], b[1]]) as f64,
            Prim::U16 => u16::from_le_bytes([b[0], b[1]]) as f64,
            Prim::I32 => i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
            Prim::U32 => u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
            Prim::F32 => f32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f64,
            Prim::I64 => i64::from_le_bytes(b) as f64,
            Prim::U64 => u64::from_le_bytes(b) as f64,
            Prim::F64 => f64::from_le_bytes(b),
        })
    }
}

/// A raw field of a format: type name, array length, field name.
#[derive(Debug, Clone)]
struct RawField {
    ty: String,
    len: Option<usize>,
    name: String,
}

#[derive(Debug, Clone)]
struct Flat {
    name: String,
    prim: Prim,
    offset: usize,
}

struct Sub {
    name: String,
    multi: u8,
    fields: Vec<Flat>,
    ts: Option<Flat>,
    offsets: Vec<u32>,
    /// Payload length of each data message is `size - 2`; kept to bound reads.
    lens: Vec<u16>,
    key: String,
}

/// PX4 logs attitudes as quaternions, which say little on a graph. Messages
/// with one get these fields too.
const ANGLES: [&str; 3] = ["roll", "pitch", "yaw"];

impl Sub {
    /// The quaternion ANGLES come from: `q`, or `q_d` in a setpoint.
    fn angles(&self) -> Option<&'static str> {
        let has = |name: &str| self.fields.iter().any(|f| f.name == name);
        let own = ANGLES.iter().any(|a| has(a));
        ["q", "q_d"]
            .into_iter()
            .find(|q| !own && (0..4).all(|i| has(&format!("{q}[{i}]"))))
    }
}

pub struct ULog {
    subs: Vec<Sub>,
    by_key: HashMap<String, usize>,
    info: BTreeMap<String, String>,
    info_u: BTreeMap<String, f64>,
    params: Vec<(String, f64)>,
    /// When each entry of `params` was logged, µs; 0 for the values the log
    /// starts with.
    param_times: Vec<u64>,
    texts: Vec<(u64, u8, String)>,
    dropouts: Vec<(u64, u16)>,
    start_us: u64,
    end_us: u64,
}

fn split_field(s: &str) -> Option<RawField> {
    let s = s.trim();
    let (ty, name) = s.rsplit_once(' ')?;
    let (ty, len) = match ty.split_once('[') {
        Some((t, rest)) => (t, rest.trim_end_matches(']').parse().ok()),
        None => (ty, None),
    };
    Some(RawField {
        ty: ty.to_string(),
        len,
        name: name.to_string(),
    })
}

fn flatten(
    formats: &HashMap<String, Vec<RawField>>,
    fields: &[RawField],
    prefix: &str,
    base: usize,
    out: &mut Vec<Flat>,
    depth: usize,
) -> usize {
    let mut off = base;
    for f in fields {
        let count = f.len.unwrap_or(1);
        if let Some(p) = Prim::parse(&f.ty) {
            let skip = f.name.starts_with("_padding") || p == Prim::Char;
            for i in 0..count {
                if !skip {
                    let name = match f.len {
                        Some(_) => format!("{prefix}{}[{i}]", f.name),
                        None => format!("{prefix}{}", f.name),
                    };
                    out.push(Flat {
                        name,
                        prim: p,
                        offset: off,
                    });
                }
                off += p.size();
            }
        } else if let Some(nested) = formats.get(&f.ty) {
            if depth > 8 {
                return off;
            }
            for i in 0..count {
                let pre = match f.len {
                    Some(_) => format!("{prefix}{}[{i}].", f.name),
                    None => format!("{prefix}{}.", f.name),
                };
                off = flatten(formats, nested, &pre, off, out, depth + 1);
            }
        }
    }
    off
}

fn u16le(d: &[u8], i: usize) -> u16 {
    u16::from_le_bytes([d[i], d[i + 1]])
}
fn u64le(d: &[u8], i: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[i..i + 8]);
    u64::from_le_bytes(b)
}

impl ULog {
    pub(crate) fn index(data: &[u8]) -> Result<Self, ReviewError> {
        if data.len() < 16 || !data.starts_with(MAGIC) {
            return Err(ReviewError::UnknownFormat);
        }
        let mut formats: HashMap<String, Vec<RawField>> = HashMap::new();
        let mut subs_by_id: HashMap<u16, Sub> = HashMap::new();
        let mut info = BTreeMap::new();
        let mut info_u = BTreeMap::new();
        let mut params: Vec<(String, f64)> = Vec::new();
        let mut param_times: Vec<u64> = Vec::new();
        let mut texts = Vec::new();
        let mut dropouts = Vec::new();
        let mut appended: Vec<u64> = Vec::new();
        let mut start_us = u64::MAX;
        let mut end_us = 0u64;
        let mut last_ts = 0u64;
        let mut i = 16usize;
        let n = data.len();
        loop {
            if i + 3 > n {
                break;
            }
            let size = u16le(data, i) as usize;
            let typ = data[i + 2];
            let p = i + 3;
            let valid = matches!(
                typ,
                b'B' | b'F'
                    | b'I'
                    | b'M'
                    | b'P'
                    | b'Q'
                    | b'A'
                    | b'R'
                    | b'D'
                    | b'L'
                    | b'C'
                    | b'S'
                    | b'O'
            );
            if !valid || p + size > n {
                // Corrupt: carry on at the next appended section, if any.
                match appended.iter().copied().find(|&o| o as usize > i) {
                    Some(o) => {
                        i = o as usize;
                        continue;
                    }
                    None => break,
                }
            }
            let m = &data[p..p + size];
            match typ {
                b'B' if size >= 40 => {
                    for k in 0..3 {
                        let o = u64le(m, 16 + k * 8);
                        if o > 0 {
                            appended.push(o);
                        }
                    }
                }
                b'F' => {
                    let s = String::from_utf8_lossy(m);
                    if let Some((name, rest)) = s.split_once(':') {
                        let fields = rest
                            .split(';')
                            .filter(|x| !x.trim().is_empty())
                            .filter_map(split_field)
                            .collect();
                        formats.insert(name.to_string(), fields);
                    }
                }
                b'I' | b'M' | b'P' | b'Q' => {
                    let skip = usize::from(typ == b'M' || typ == b'Q');
                    if m.len() < 1 + skip {
                        i = p + size;
                        continue;
                    }
                    let kl = m[skip] as usize;
                    let ks = 1 + skip;
                    if ks + kl > m.len() {
                        i = p + size;
                        continue;
                    }
                    let key = String::from_utf8_lossy(&m[ks..ks + kl]).to_string();
                    let val = &m[ks + kl..];
                    if let Some(f) = split_field(&key) {
                        match (typ, Prim::parse(&f.ty), f.len) {
                            (b'I' | b'M', Some(Prim::Char), Some(_)) => {
                                let e = val.iter().position(|&b| b == 0).unwrap_or(val.len());
                                info.entry(f.name).or_insert_with(|| {
                                    String::from_utf8_lossy(&val[..e]).to_string()
                                });
                            }
                            (b'I' | b'M', Some(pr), None) => {
                                if let Some(v) = pr.read(val) {
                                    info_u.insert(f.name, v);
                                }
                            }
                            (b'P', Some(pr), None) => {
                                if let Some(v) = pr.read(val) {
                                    params.push((f.name, v));
                                    // A change has no time of its own: it
                                    // sits in the data where it happened.
                                    param_times.push(last_ts);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                b'A' if size >= 3 => {
                    let multi = m[0];
                    let id = u16le(m, 1);
                    let name = String::from_utf8_lossy(&m[3..])
                        .trim_end_matches('\0')
                        .to_string();
                    let mut flat = Vec::new();
                    if let Some(fs) = formats.get(&name) {
                        flatten(&formats, fs, "", 0, &mut flat, 0);
                    }
                    let ts = flat
                        .iter()
                        .position(|f| f.name == "timestamp")
                        .map(|k| flat.remove(k));
                    subs_by_id.insert(
                        id,
                        Sub {
                            name,
                            multi,
                            fields: flat,
                            ts,
                            offsets: Vec::new(),
                            lens: Vec::new(),
                            key: String::new(),
                        },
                    );
                }
                b'D' if size >= 2 => {
                    let id = u16le(m, 0);
                    if let Some(s) = subs_by_id.get_mut(&id) {
                        let body = p + 2;
                        if let Some(ts) = &s.ts {
                            if let Some(t) = ts
                                .prim
                                .read(&data[body + ts.offset.min(size - 2)..p + size])
                            {
                                let t = t as u64;
                                if t > 0 {
                                    start_us = start_us.min(t);
                                    end_us = end_us.max(t);
                                    last_ts = last_ts.max(t);
                                }
                            }
                        }
                        s.offsets.push(body as u32);
                        s.lens.push((size - 2) as u16);
                    }
                }
                b'L' if size >= 9 => {
                    let lvl = m[0];
                    let t = u64le(m, 1);
                    texts.push((t, lvl, text(&m[9..])));
                }
                b'C' if size >= 11 => {
                    let lvl = m[0];
                    let t = u64le(m, 3);
                    texts.push((t, lvl, text(&m[11..])));
                }
                b'O' if size >= 2 => dropouts.push((last_ts, u16le(m, 0))),
                _ => {}
            }
            i = p + size;
        }
        if start_us == u64::MAX {
            return Err(ReviewError::Empty);
        }
        // t=0 is the logger start in the header, like PX4's own tools; an
        // odd early sample (a topic stamped at boot) must not stretch the log.
        let header = u64le(data, 8);
        if header > 0 && header < end_us {
            start_us = header;
        }
        // Keys: `name` for a topic with one instance, `name[i]` otherwise.
        let mut subs: Vec<Sub> = subs_by_id
            .into_values()
            .filter(|s| !s.offsets.is_empty())
            .collect();
        let mut multi: HashMap<String, usize> = HashMap::new();
        for s in &subs {
            *multi.entry(s.name.clone()).or_default() += 1;
        }
        for s in &mut subs {
            s.key = if multi[&s.name] > 1 || s.multi > 0 {
                format!("{}[{}]", s.name, s.multi)
            } else {
                s.name.clone()
            };
        }
        subs.sort_by(|a, b| a.key.cmp(&b.key));
        let by_key = subs
            .iter()
            .enumerate()
            .map(|(i, s)| (s.key.clone(), i))
            .collect();
        Ok(ULog {
            subs,
            by_key,
            info,
            info_u,
            params,
            param_times,
            texts,
            dropouts,
            start_us,
            end_us,
        })
    }

    pub(crate) fn duration_s(&self) -> f64 {
        self.end_us.saturating_sub(self.start_us) as f64 / 1e6
    }

    fn rel(&self, t_us: u64) -> f64 {
        (t_us as f64 - self.start_us as f64) / 1e6
    }

    pub(crate) fn messages(&self) -> Vec<MsgInfo> {
        self.subs
            .iter()
            .filter(|s| s.ts.is_some() && !s.fields.is_empty())
            .map(|s| MsgInfo {
                key: s.key.clone(),
                name: s.name.clone(),
                instance: (s.key != s.name).then_some(s.multi as u32),
                fields: s
                    .fields
                    .iter()
                    .map(|f| FieldInfo {
                        name: f.name.clone(),
                        unit: unit_of(&f.name),
                    })
                    .chain(s.angles().into_iter().flat_map(|_| {
                        ANGLES.map(|name| FieldInfo {
                            name: name.into(),
                            unit: Some("deg".into()),
                        })
                    }))
                    .collect(),
                count: s.offsets.len(),
                rate_hz: 0.0,
            })
            .collect()
    }

    pub(crate) fn column(&self, data: &[u8], key: &str, field: &str) -> Option<Column> {
        let s = &self.subs[*self.by_key.get(key)?];
        let ts = s.ts.as_ref()?;
        let Some(f) = s.fields.iter().find(|f| f.name == field) else {
            let angle = ANGLES.iter().position(|a| *a == field)?;
            return self.angle(data, key, s.angles()?, angle);
        };
        let mut col = Column {
            t: Vec::with_capacity(s.offsets.len()),
            v: Vec::with_capacity(s.offsets.len()),
        };
        let mut last = f64::NEG_INFINITY;
        for (k, &o) in s.offsets.iter().enumerate() {
            let body = &data[o as usize..o as usize + s.lens[k] as usize];
            let Some(t) = body.get(ts.offset..).and_then(|b| ts.prim.read(b)) else {
                continue;
            };
            let Some(v) = body.get(f.offset..).and_then(|b| f.prim.read(b)) else {
                continue;
            };
            let t = self.rel(t as u64);
            if t < last {
                continue;
            }
            last = t;
            col.t.push(t);
            col.v.push(v);
        }
        Some(col)
    }

    /// Whether a field is one whole byte: a mode, a state, a flag, a count.
    pub(crate) fn is_byte(&self, key: &str, field: &str) -> bool {
        let s = self.by_key.get(key).map(|&i| &self.subs[i]);
        s.is_some_and(|s| {
            s.fields.iter().any(|f| {
                f.name == field && matches!(f.prim, Prim::I8 | Prim::U8 | Prim::Bool | Prim::Char)
            })
        })
    }

    /// An angle in degrees (as in ANGLES) from the quaternion fields `q`.
    fn angle(&self, data: &[u8], key: &str, q: &str, angle: usize) -> Option<Column> {
        let q: Vec<Column> = (0..4)
            .map(|i| self.column(data, key, &format!("{q}[{i}]")))
            .collect::<Option<_>>()?;
        let n = q.iter().map(|c| c.v.len()).min()?;
        let mut out = Column::default();
        for i in 0..n {
            let (w, x, y, z) = (q[0].v[i], q[1].v[i], q[2].v[i], q[3].v[i]);
            // Not filled in yet: no attitude, rather than a level one.
            let known = w * w + x * x + y * y + z * z > 0.5;
            let a = match angle {
                _ if !known => f64::NAN,
                0 => (2.0 * (w * x + y * z)).atan2(1.0 - 2.0 * (x * x + y * y)),
                1 => (2.0 * (w * y - z * x)).clamp(-1.0, 1.0).asin(),
                _ => (2.0 * (w * z + x * y))
                    .atan2(1.0 - 2.0 * (y * y + z * z))
                    .rem_euclid(std::f64::consts::TAU),
            };
            out.t.push(q[0].t[i]);
            out.v.push(a.to_degrees());
        }
        Some(out)
    }

    pub(crate) fn params(&self) -> Vec<(String, f64)> {
        self.params.clone()
    }

    /// Every value logged for every parameter, in log order: (time, name,
    /// value). The values the log starts with are at 0.
    pub(crate) fn param_log(&self) -> Vec<(f64, String, f64)> {
        self.params
            .iter()
            .zip(&self.param_times)
            .map(|((n, v), &t)| {
                let t = if t == 0 { 0.0 } else { self.rel(t).max(0.0) };
                (t, n.clone(), *v)
            })
            .collect()
    }

    pub(crate) fn firmware(&self) -> String {
        let name = self
            .info
            .get("sys_name")
            .cloned()
            .unwrap_or_else(|| "PX4".into());
        let ver = self
            .info_u
            .get("ver_sw_release")
            .map(|&v| {
                let v = v as u32;
                let kind = match v & 0xff {
                    255 => "",
                    192..=254 => "-rc",
                    128..=191 => "-beta",
                    64..=127 => "-alpha",
                    _ => "-dev",
                };
                format!(
                    " v{}.{}.{}{kind}",
                    v >> 24,
                    (v >> 16) & 0xff,
                    (v >> 8) & 0xff
                )
            })
            .unwrap_or_default();
        let hw = self
            .info
            .get("ver_hw")
            .map(|h| format!(" ({h})"))
            .unwrap_or_default();
        format!("{name}{ver}{hw}")
    }

    pub(crate) fn vehicle(&self, data: &[u8]) -> VehicleClass {
        // vehicle_status.vehicle_type: 1 rotary wing, 2 fixed wing, 3 rover; is_vtol.
        let vtype = self
            .column(data, "vehicle_status", "vehicle_type")
            .and_then(|c| c.v.last().copied());
        let vtol = self
            .column(data, "vehicle_status", "is_vtol")
            .and_then(|c| c.v.last().copied());
        match (vtype.map(|v| v as u32), vtol.unwrap_or(0.0) > 0.0) {
            (_, true) => VehicleClass::Plane,
            (Some(1), _) => VehicleClass::Copter,
            (Some(2), _) => VehicleClass::Plane,
            (Some(3), _) => VehicleClass::Rover,
            _ => {
                let mav = self
                    .params
                    .iter()
                    .rev()
                    .find(|p| p.0 == "MAV_TYPE")
                    .map(|p| p.1 as u32);
                match mav {
                    Some(1) => VehicleClass::Plane,
                    Some(10) => VehicleClass::Rover,
                    Some(2..=4 | 13..=15) => VehicleClass::Copter,
                    _ => VehicleClass::Other,
                }
            }
        }
    }

    pub(crate) fn timeline(&self, log: &ReviewLog) -> (Vec<Event>, Vec<ModeSpan>, Vec<[f64; 2]>) {
        let end = self.duration_s();
        let mut ev = Vec::new();
        let mut modes: Vec<ModeSpan> = Vec::new();
        if let Some(nav) = log.column("vehicle_status", "nav_state") {
            for (k, &t) in nav.t.iter().enumerate() {
                // Samples stamped before the logger started (t=0) happened at
                // its start as far as the timeline goes: no "-0:01" events.
                let t = t.max(0.0);
                let name = nav_state_name(nav.v[k] as u32);
                if modes.last().is_some_and(|m| m.name == name) {
                    continue;
                }
                // Only the last mode before the start counts: earlier ones
                // would be zero-length spans at 0:00.
                if t == 0.0 {
                    if let Some(m) = modes.last_mut().filter(|m| m.t0 == 0.0) {
                        m.name = name;
                        continue;
                    }
                }
                if let Some(m) = modes.last_mut() {
                    m.t1 = t;
                }
                modes.push(ModeSpan {
                    t0: t,
                    t1: end,
                    name,
                });
            }
        }
        let mut armed = Vec::new();
        if let Some(a) = log.column("vehicle_status", "arming_state") {
            let mut since: Option<f64> = None;
            // Samples before the start only tell the state at 0:00; arming
            // and disarming before it is not part of this log.
            let mut pre: Option<bool> = None;
            let start = |pre: &mut Option<bool>, since: &mut Option<f64>, ev: &mut Vec<Event>| {
                if pre.take() == Some(true) {
                    *since = Some(0.0);
                    ev.push(Event::Armed { t: 0.0 });
                }
            };
            for (k, &t) in a.t.iter().enumerate() {
                let on = a.v[k] as u32 == 2;
                if t <= 0.0 {
                    pre = Some(on);
                    continue;
                }
                start(&mut pre, &mut since, &mut ev);
                match (on, since) {
                    (true, None) => {
                        since = Some(t);
                        ev.push(Event::Armed { t });
                    }
                    (false, Some(t0)) => {
                        armed.push([t0, t]);
                        since = None;
                        ev.push(Event::Disarmed { t });
                    }
                    _ => {}
                }
            }
            start(&mut pre, &mut since, &mut ev);
            if let Some(t0) = since {
                armed.push([t0, end]);
            }
        }
        for (t, lvl, text) in &self.texts {
            // ULog levels are ASCII '0'..'7' or raw 0..7, like syslog.
            let level = if (b'0'..=b'7').contains(lvl) {
                lvl - b'0'
            } else {
                (*lvl).min(7)
            };
            ev.push(Event::Text {
                t: self.rel(*t).max(0.0),
                level,
                text: text.clone(),
            });
        }
        ev.sort_by(|a, b| a.t().total_cmp(&b.t()));
        (ev, modes, armed)
    }

    pub(crate) fn dropouts(&self) -> (usize, u64) {
        (
            self.dropouts.len(),
            self.dropouts.iter().map(|d| d.1 as u64).sum(),
        )
    }
}

/// Unit labels for common PX4 field name endings.
fn unit_of(name: &str) -> Option<String> {
    let base = name.rsplit('.').next().unwrap_or(name);
    let base = base.split('[').next().unwrap_or(base);
    let u = if base.ends_with("_m_s") || base == "vx" || base == "vy" || base == "vz" {
        "m/s"
    } else if base.ends_with("_rad_s")
        || base == "rollspeed"
        || base == "pitchspeed"
        || base == "yawspeed"
    {
        "rad/s"
    } else if base.ends_with("_rad") {
        "rad"
    } else if base.ends_with("_deg") || base == "lat" || base == "lon" {
        "deg"
    } else if base.ends_with("_m") || base == "alt" || base == "x" || base == "y" || base == "z" {
        "m"
    } else if base.ends_with("_v") || base.starts_with("voltage") {
        "V"
    } else if base.ends_with("_a") || base.starts_with("current") {
        "A"
    } else if base.ends_with("_ga") {
        "Ga"
    } else if base.ends_with("_us") || base == "timestamp" {
        "us"
    } else if base.ends_with("_c") || base.starts_with("temperature") {
        "degC"
    } else {
        return None;
    };
    Some(u.into())
}

/// A logged message as people read it. PX4 colours some of them for its
/// console ("ESC[32mReady for takeoff!ESC[0m"), and ends the ones it also sends
/// as an event with a tab.
fn text(raw: &[u8]) -> String {
    let raw = String::from_utf8_lossy(raw);
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw.trim_end_matches('\0');
    while let Some(i) = rest.find("\u{1b}[") {
        out.push_str(&rest[..i]);
        // Numbers and separators, then one closing character.
        let code = &rest[i + 2..];
        rest = match code.find(|c: char| ('@'..='~').contains(&c)) {
            Some(end) => &code[end + 1..],
            None => "",
        };
    }
    out.push_str(rest);
    out.truncate(out.trim_end().len());
    out
}

/// PX4 navigation state as MavCraft's mode names (same as the live mode).
pub(crate) fn nav_state_name(n: u32) -> String {
    match n {
        0 => "MANUAL",
        1 => "ALTCTL",
        2 => "POSCTL",
        3 => "MISSION",
        4 => "HOLD",
        5 => "RTL",
        6 => "POSCTL_SLOW",
        10 => "ACRO",
        12 => "DESCEND",
        13 => "TERMINATION",
        14 => "OFFBOARD",
        15 => "STABILIZED",
        17 => "TAKEOFF",
        18 => "LAND",
        19 => "FOLLOW_TARGET",
        20 => "PRECLAND",
        21 => "ORBIT",
        22 => "VTOL_TAKEOFF",
        _ => return format!("NAV {n}"),
    }
    .into()
}

fn gps_key(log: &ReviewLog) -> Option<String> {
    ["vehicle_gps_position", "sensor_gps"]
        .iter()
        .find_map(|n| log.key(n, 0))
}

/// UTC of t=0, from the GPS's UTC time.
pub(crate) fn utc_start(log: &ReviewLog) -> Option<u64> {
    let key = gps_key(log)?;
    let utc = log.column(&key, "time_utc_usec")?;
    let fix = log.column(&key, "fix_type");
    for i in 0..utc.t.len() {
        let ok = fix
            .as_ref()
            .is_none_or(|f| f.v.get(i).copied().unwrap_or(0.0) >= 3.0);
        if ok && utc.v[i] > 1e15 {
            return Some((utc.v[i] - utc.t[i] * 1e6) as u64);
        }
    }
    None
}

pub(crate) fn track(log: &ReviewLog) -> Track {
    let mut tr = Track::default();
    if let (Some(lat), Some(lon), Some(alt)) = (
        log.col("vehicle_global_position", "lat"),
        log.col("vehicle_global_position", "lon"),
        log.col("vehicle_global_position", "alt"),
    ) {
        for i in 0..lat.t.len().min(lon.t.len()).min(alt.t.len()) {
            if lat.v[i] == 0.0 && lon.v[i] == 0.0 || !lat.v[i].is_finite() {
                continue;
            }
            tr.t.push(lat.t[i]);
            tr.lat.push(lat.v[i]);
            tr.lon.push(lon.v[i]);
            tr.alt.push(alt.v[i]);
        }
        if !tr.is_empty() {
            return tr;
        }
    }
    let Some(key) = gps_key(log) else { return tr };
    let fields = log.fields(&key);
    // Newer PX4 logs degrees as doubles, older as 1e-7 integers (and mm).
    let (lat, lon, alt, s, sa) = if fields.iter().any(|f| f == "latitude_deg") {
        ("latitude_deg", "longitude_deg", "altitude_msl_m", 1.0, 1.0)
    } else {
        ("lat", "lon", "alt", 1e-7, 1e-3)
    };
    let (Some(la), Some(lo), Some(al)) = (
        log.column(&key, lat),
        log.column(&key, lon),
        log.column(&key, alt),
    ) else {
        return tr;
    };
    let fix = log.column(&key, "fix_type");
    for i in 0..la.t.len().min(lo.t.len()).min(al.t.len()) {
        if fix
            .as_ref()
            .is_some_and(|f| f.v.get(i).copied().unwrap_or(0.0) < 3.0)
            || la.v[i] == 0.0
        {
            continue;
        }
        tr.t.push(la.t[i]);
        tr.lat.push(la.v[i] * s);
        tr.lon.push(lo.v[i] * s);
        tr.alt.push(al.v[i] * sa);
    }
    tr
}

/// camera_capture (with position) or camera_trigger (position from the track).
pub(crate) fn triggers(log: &ReviewLog) -> Vec<Trigger> {
    if let (Some(lat), Some(lon)) = (
        log.col("camera_capture", "lat"),
        log.col("camera_capture", "lon"),
    ) {
        let alt = log.col("camera_capture", "alt");
        let out: Vec<Trigger> = (0..lat.t.len().min(lon.t.len()))
            .filter(|&i| lat.v[i] != 0.0)
            .map(|i| Trigger {
                t: lat.t[i],
                lat: lat.v[i],
                lon: lon.v[i],
                alt: alt
                    .as_ref()
                    .and_then(|a| a.v.get(i).copied())
                    .unwrap_or(0.0),
                yaw: None,
            })
            .collect();
        if !out.is_empty() {
            return out;
        }
    }
    let Some(seq) = log.col("camera_trigger", "seq") else {
        return Vec::new();
    };
    seq.t
        .iter()
        .filter_map(|&t| {
            let (lat, lon, alt) = log.track().at(t)?;
            Some(Trigger {
                t,
                lat,
                lon,
                alt,
                yaw: None,
            })
        })
        .collect()
}

/// Write ULog files, for tests and fixtures.
pub mod writer {
    use super::MAGIC;

    pub struct Writer {
        pub buf: Vec<u8>,
        next_id: u16,
    }

    impl Default for Writer {
        fn default() -> Self {
            Self::new()
        }
    }

    impl Writer {
        pub fn new() -> Self {
            let mut buf = MAGIC.to_vec();
            buf.push(1);
            buf.extend(0u64.to_le_bytes());
            let mut w = Writer { buf, next_id: 0 };
            // Flag bits: no flags.
            w.raw(b'B', &[0u8; 40]);
            w
        }

        pub fn raw(&mut self, typ: u8, payload: &[u8]) {
            self.buf.extend((payload.len() as u16).to_le_bytes());
            self.buf.push(typ);
            self.buf.extend_from_slice(payload);
        }

        /// `format("vehicle_status", "uint64_t timestamp;uint8_t nav_state;")`
        pub fn format(&mut self, name: &str, fields: &str) {
            self.raw(b'F', format!("{name}:{fields}").as_bytes());
        }

        pub fn info(&mut self, key: &str, value: &[u8]) {
            let mut p = vec![key.len() as u8];
            p.extend_from_slice(key.as_bytes());
            p.extend_from_slice(value);
            self.raw(b'I', &p);
        }

        pub fn param_f(&mut self, name: &str, v: f32) {
            let key = format!("float {name}");
            let mut p = vec![key.len() as u8];
            p.extend_from_slice(key.as_bytes());
            p.extend(v.to_le_bytes());
            self.raw(b'P', &p);
        }

        pub fn param_i(&mut self, name: &str, v: i32) {
            let key = format!("int32_t {name}");
            let mut p = vec![key.len() as u8];
            p.extend_from_slice(key.as_bytes());
            p.extend(v.to_le_bytes());
            self.raw(b'P', &p);
        }

        /// Subscribe to `name` instance `multi`; returns the message id.
        pub fn add(&mut self, name: &str, multi: u8) -> u16 {
            let id = self.next_id;
            self.next_id += 1;
            let mut p = vec![multi];
            p.extend(id.to_le_bytes());
            p.extend_from_slice(name.as_bytes());
            self.raw(b'A', &p);
            id
        }

        pub fn data(&mut self, id: u16, body: &[u8]) {
            let mut p = id.to_le_bytes().to_vec();
            p.extend_from_slice(body);
            self.raw(b'D', &p);
        }

        pub fn text(&mut self, level: u8, t_us: u64, msg: &str) {
            let mut p = vec![level];
            p.extend(t_us.to_le_bytes());
            p.extend_from_slice(msg.as_bytes());
            self.raw(b'L', &p);
        }
    }

    /// Little-endian body builder.
    #[derive(Default)]
    pub struct Body(pub Vec<u8>);
    impl Body {
        pub fn u64(mut self, v: u64) -> Self {
            self.0.extend(v.to_le_bytes());
            self
        }
        pub fn u8(mut self, v: u8) -> Self {
            self.0.push(v);
            self
        }
        pub fn i32(mut self, v: i32) -> Self {
            self.0.extend(v.to_le_bytes());
            self
        }
        pub fn u32(mut self, v: u32) -> Self {
            self.0.extend(v.to_le_bytes());
            self
        }
        pub fn f32(mut self, v: f32) -> Self {
            self.0.extend(v.to_le_bytes());
            self
        }
        pub fn f64(mut self, v: f64) -> Self {
            self.0.extend(v.to_le_bytes());
            self
        }
    }
}

#[cfg(test)]
mod tests {
    use super::writer::{Body, Writer};
    use super::*;

    #[test]
    fn nested_arrays_and_instances() {
        let mut w = Writer::new();
        w.format("vec3", "float x;float y;float z;");
        w.format(
            "thing",
            "uint64_t timestamp;vec3[2] v;uint8_t[3] _padding0;int16_t k;char[4] tag;",
        );
        w.info("char[9] sys_name", b"PX4-test\0");
        w.param_f("MPC_XY_VEL_MAX", 12.0);
        let a = w.add("thing", 0);
        let b = w.add("thing", 1);
        for i in 0..5u64 {
            let mut body = Body::default().u64(1_000_000 + i * 200_000);
            for k in 0..6 {
                body = body.f32((i * 10 + k) as f32);
            }
            body.0.extend([0, 0, 0]);
            body.0.extend((-(i as i16)).to_le_bytes());
            body.0.extend(b"abcd");
            w.data(a, &body.0);
            w.data(b, &body.0);
        }
        w.text(b'4', 1_200_000, "something odd");
        w.text(
            b'6',
            1_300_000,
            "[commander] \u{1b}[32mReady for takeoff!\u{1b}[0m",
        );
        w.text(b'6', 1_400_000, "Takeoff detected [ok]\t");
        let u = ULog::index(&w.buf).unwrap();
        let msgs = u.messages();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].key, "thing[0]");
        let names: Vec<&str> = msgs[0].fields.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            names,
            ["v[0].x", "v[0].y", "v[0].z", "v[1].x", "v[1].y", "v[1].z", "k"]
        );
        let c = u.column(&w.buf, "thing[1]", "v[1].y").unwrap();
        assert_eq!(c.v, vec![4.0, 14.0, 24.0, 34.0, 44.0]);
        assert!((c.t[4] - 0.8).abs() < 1e-9);
        let k = u.column(&w.buf, "thing[0]", "k").unwrap();
        assert_eq!(k.v[3], -3.0);
        assert_eq!(u.params(), vec![("MPC_XY_VEL_MAX".to_string(), 12.0)]);
        assert!(u.firmware().starts_with("PX4-test"));
        assert_eq!(u.texts[0].1, b'4');
        assert_eq!(u.texts[0].2, "something odd");
        assert_eq!(u.texts[1].2, "[commander] Ready for takeoff!");
        assert_eq!(u.texts[2].2, "Takeoff detected [ok]");
    }

    /// A quaternion gives its message roll, pitch and yaw in degrees.
    #[test]
    fn quaternions_as_angles() {
        let mut w = Writer::new();
        w.format("vehicle_attitude", "uint64_t timestamp;float[4] q;");
        w.format(
            "vehicle_attitude_setpoint",
            "uint64_t timestamp;float[4] q_d;",
        );
        let at = w.add("vehicle_attitude", 0);
        let sp = w.add("vehicle_attitude_setpoint", 0);
        let half = |deg: f64| (deg.to_radians() / 2.0).sin_cos();
        // Roll 30, then pitch -20, then yaw west; then one not filled in.
        let (a, b, c) = (half(30.0), half(-20.0), half(270.0));
        for (k, q) in [
            [a.1, a.0, 0.0, 0.0],
            [b.1, 0.0, b.0, 0.0],
            [c.1, 0.0, 0.0, c.0],
            [0.0; 4],
        ]
        .iter()
        .enumerate()
        {
            for id in [at, sp] {
                let mut body = Body::default().u64(1_000_000 + k as u64 * 100_000);
                for v in q {
                    body = body.f32(*v as f32);
                }
                w.data(id, &body.0);
            }
        }
        let u = ULog::index(&w.buf).unwrap();
        for key in ["vehicle_attitude", "vehicle_attitude_setpoint"] {
            let m = u.messages().into_iter().find(|m| m.key == key).unwrap();
            assert!(m
                .fields
                .iter()
                .any(|f| f.name == "yaw" && f.unit.as_deref() == Some("deg")));
            for (field, want) in [
                ("roll", [30.0, 0.0, 0.0]),
                ("pitch", [0.0, -20.0, 0.0]),
                ("yaw", [0.0, 0.0, 270.0]),
            ] {
                let c = u.column(&w.buf, key, field).unwrap();
                for (got, want) in c.v.iter().zip(want) {
                    // North can come out as a hair under 360.
                    let off = (got - want + 180.0).rem_euclid(360.0) - 180.0;
                    assert!(off.abs() < 1e-3, "{key}.{field}: {:?}", c.v);
                }
                assert!(c.v[3].is_nan());
            }
        }
        assert!(u.column(&w.buf, "vehicle_attitude", "heading").is_none());
    }
}
