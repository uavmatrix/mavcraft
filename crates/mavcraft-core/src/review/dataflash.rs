//! ArduPilot DataFlash (`.bin`) logs.
//!
//! Every message starts with `A3 95 <type>`; `FMT` messages describe the
//! others (name, field types, field names), `FMTU`/`UNIT` add units and mark
//! the instance field (`#`), so `GPS` with instance 1 becomes `GPS[1]`.
//! Indexing keeps only each message's offset; fields are decoded on demand.

use std::collections::{BTreeMap, HashMap};

use super::{
    gps_to_utc_us, Column, Event, FieldInfo, ModeSpan, MsgInfo, ReviewError, ReviewLog, Track,
    Trigger,
};
use crate::autopilot::{mode_name, Firmware, VehicleClass};

const HEAD: [u8; 2] = [0xA3, 0x95];
const FMT_TYPE: u8 = 128;
pub(crate) const FMT_LEN: usize = 89;

/// Whether `data` starts like a DataFlash log.
pub fn looks_like(data: &[u8]) -> bool {
    data.len() >= 3 && data[..2] == HEAD && data[2] == FMT_TYPE
}

#[derive(Debug, Clone)]
pub(crate) struct Fmt {
    pub name: String,
    /// Whole message length, header included.
    pub len: usize,
    pub format: Vec<u8>,
    pub columns: Vec<String>,
    /// Byte offset of each column within the payload.
    pub offsets: Vec<usize>,
    /// Column holding the time, and whether it is in milliseconds.
    pub time: Option<(usize, bool)>,
    pub units: Vec<Option<String>>,
    pub instance: Option<usize>,
}

fn size_of(c: u8) -> Option<usize> {
    Some(match c {
        b'b' | b'B' | b'M' => 1,
        b'h' | b'H' | b'c' | b'C' | b'g' => 2,
        b'i' | b'I' | b'e' | b'E' | b'L' | b'f' | b'n' => 4,
        b'd' | b'q' | b'Q' => 8,
        b'N' => 16,
        b'Z' | b'a' => 64,
        _ => return None,
    })
}

fn is_numeric(c: u8) -> bool {
    !matches!(c, b'n' | b'N' | b'Z' | b'a')
}

fn half(bits: u16) -> f64 {
    let s = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
    let e = ((bits >> 10) & 0x1f) as i32;
    let m = (bits & 0x3ff) as f64;
    s * match e {
        0 => m * 2f64.powi(-24),
        31 => {
            if m == 0.0 {
                f64::INFINITY
            } else {
                f64::NAN
            }
        }
        _ => (1.0 + m / 1024.0) * 2f64.powi(e - 15),
    }
}

/// A numeric value of type `c` at `p`, scaled as the format says.
pub(crate) fn num(p: &[u8], c: u8) -> f64 {
    let b = |n: usize| -> [u8; 8] {
        let mut a = [0u8; 8];
        a[..n].copy_from_slice(&p[..n]);
        a
    };
    match c {
        b'b' => p[0] as i8 as f64,
        b'B' | b'M' => p[0] as f64,
        b'h' => i16::from_le_bytes([p[0], p[1]]) as f64,
        b'H' => u16::from_le_bytes([p[0], p[1]]) as f64,
        b'c' => i16::from_le_bytes([p[0], p[1]]) as f64 / 100.0,
        b'C' => u16::from_le_bytes([p[0], p[1]]) as f64 / 100.0,
        b'g' => half(u16::from_le_bytes([p[0], p[1]])),
        b'i' => i32::from_le_bytes([p[0], p[1], p[2], p[3]]) as f64,
        b'I' => u32::from_le_bytes([p[0], p[1], p[2], p[3]]) as f64,
        b'e' => i32::from_le_bytes([p[0], p[1], p[2], p[3]]) as f64 / 100.0,
        b'E' => u32::from_le_bytes([p[0], p[1], p[2], p[3]]) as f64 / 100.0,
        b'L' => i32::from_le_bytes([p[0], p[1], p[2], p[3]]) as f64 * 1e-7,
        b'f' => f32::from_le_bytes([p[0], p[1], p[2], p[3]]) as f64,
        b'd' => f64::from_le_bytes(b(8)),
        b'q' => i64::from_le_bytes(b(8)) as f64,
        b'Q' => u64::from_le_bytes(b(8)) as f64,
        _ => f64::NAN,
    }
}

/// The unit of the numbers as they are in the log, where one of them times
/// `mult` is in `unit`: battery use in Ah with 0.001 is logged in mAh.
fn unit_of_logged(unit: &str, mult: f64) -> String {
    let is = |m: f64| (mult - m).abs() < m * 1e-3;
    if mult <= 0.0 || is(1.0) {
        return unit.into();
    }
    if unit == "A.s" {
        if is(3.6) {
            return "mAh".into();
        }
        if is(3600.0) {
            return "Ah".into();
        }
    }
    let prefix = [
        (1e-9, "n"),
        (1e-6, "µ"),
        (1e-3, "m"),
        (1e-2, "c"),
        (1e-1, "d"),
        (1e3, "k"),
    ]
    .iter()
    .find(|(m, _)| is(*m))
    .map(|(_, p)| *p);
    match (unit, prefix) {
        ("m" | "m/s" | "m/s/s" | "l" | "l/s", Some(p)) => format!("{p}{unit}"),
        (
            "s" | "A" | "Ah" | "A.s" | "V" | "W" | "Watt" | "W.h" | "W.s" | "Hz" | "Pa" | "Ohm"
            | "Gauss" | "B" | "B/s" | "N.m" | "rad" | "rad/s",
            Some(p @ ("n" | "µ" | "m" | "k")),
        ) => format!("{p}{unit}"),
        _ => format!("{unit} × {mult}"),
    }
}

fn text(p: &[u8]) -> String {
    let end = p.iter().position(|&b| b == 0).unwrap_or(p.len());
    String::from_utf8_lossy(&p[..end]).trim().to_string()
}

struct Group {
    key: String,
    typ: u8,
    instance: Option<u32>,
    offsets: Vec<u32>,
}

/// One IMU batch (ISBH + its ISBD blocks), samples in the sensor's units
/// (rad/s for a gyro, m/s² for an accelerometer).
#[derive(Debug, Clone)]
pub(crate) struct ImuBatch {
    /// Log time of the first sample, s.
    pub t: f64,
    pub gyro: bool,
    /// As logged: post-filter batches can be offset by the number of IMUs.
    pub instance: u8,
    pub rate_hz: f64,
    pub mul: f64,
    pub x: Vec<f64>,
    pub y: Vec<f64>,
    pub z: Vec<f64>,
}

pub struct DataFlash {
    pub(crate) fmts: Vec<Option<Fmt>>,
    /// Where each FMT message that describes a type starts, in file order.
    pub(crate) fmt_at: Vec<u32>,
    /// Payload offsets of every message, by type.
    pub(crate) by_type: Vec<Vec<u32>>,
    groups: Vec<Group>,
    by_key: HashMap<String, usize>,
    pub(crate) start_us: u64,
    end_us: u64,
}

impl DataFlash {
    pub(crate) fn index(data: &[u8]) -> Result<Self, ReviewError> {
        let mut fmts: Vec<Option<Fmt>> = vec![None; 256];
        let mut by_type: Vec<Vec<u32>> = vec![Vec::new(); 256];
        let mut fmt_at: Vec<u32> = Vec::new();
        let mut i = 0usize;
        let n = data.len();
        let mut start_us = u64::MAX;
        let mut end_us = 0u64;
        while i + 3 <= n {
            if data[i] != HEAD[0] || data[i + 1] != HEAD[1] {
                i += 1;
                continue;
            }
            let typ = data[i + 2];
            if typ == FMT_TYPE {
                if i + FMT_LEN > n {
                    break;
                }
                if let Some((t, f)) = parse_fmt(&data[i + 3..i + FMT_LEN]) {
                    // A log restarted mid-file can repeat its FMTs; the first stays.
                    if fmts[t as usize].is_none() {
                        fmts[t as usize] = Some(f);
                        fmt_at.push(i as u32);
                    }
                }
                i += FMT_LEN;
                continue;
            }
            let Some(f) = &fmts[typ as usize] else {
                i += 1;
                continue;
            };
            if i + f.len > n {
                break;
            }
            // The next message must start right after this one (or the file
            // ends); otherwise this was a false header in corrupt data.
            let next = i + f.len;
            if next + 2 <= n && (data[next] != HEAD[0] || data[next + 1] != HEAD[1]) {
                i += 1;
                continue;
            }
            let p = i + 3;
            if let Some((ti, ms)) = f.time {
                let off = p + f.offsets[ti];
                let t = num(&data[off..], f.format[ti]) as u64 * if ms { 1000 } else { 1 };
                if t > 0 {
                    start_us = start_us.min(t);
                    end_us = end_us.max(t);
                }
            }
            by_type[typ as usize].push(p as u32);
            i = next;
        }
        if start_us == u64::MAX {
            return Err(ReviewError::Empty);
        }
        let mut df = DataFlash {
            fmts,
            fmt_at,
            by_type,
            groups: Vec::new(),
            by_key: HashMap::new(),
            start_us,
            end_us,
        };
        df.apply_units(data);
        df.group(data);
        Ok(df)
    }

    fn type_named(&self, name: &str) -> Option<u8> {
        self.fmts
            .iter()
            .position(|f| f.as_ref().is_some_and(|f| f.name == name))
            .map(|i| i as u8)
    }

    /// Each message of type `name` as a closure-friendly iterator of payloads.
    fn each<'a>(
        &'a self,
        data: &'a [u8],
        name: &str,
    ) -> impl Iterator<Item = (&'a Fmt, &'a [u8])> + 'a {
        let typ = self.type_named(name);
        let f = typ.and_then(|t| self.fmts[t as usize].as_ref());
        let offs: &[u32] = typ.map(|t| &self.by_type[t as usize][..]).unwrap_or(&[]);
        offs.iter().filter_map(move |&o| {
            let f = f?;
            Some((f, &data[o as usize..o as usize + f.len - 3]))
        })
    }

    pub(crate) fn get(f: &Fmt, p: &[u8], col: &str) -> Option<f64> {
        let i = f.columns.iter().position(|c| c == col)?;
        is_numeric(f.format[i]).then(|| num(&p[f.offsets[i]..], f.format[i]))
    }

    pub(crate) fn get_text(f: &Fmt, p: &[u8], col: &str) -> Option<String> {
        let i = f.columns.iter().position(|c| c == col)?;
        let sz = size_of(f.format[i])?;
        Some(text(&p[f.offsets[i]..f.offsets[i] + sz]))
    }

    fn time_s(&self, f: &Fmt, p: &[u8]) -> Option<f64> {
        let (ti, ms) = f.time?;
        let t = num(&p[f.offsets[ti]..], f.format[ti]) * if ms { 1000.0 } else { 1.0 };
        Some((t - self.start_us as f64) / 1e6)
    }

    /// IMU batch samples (ISBH headers, then ISBD data in blocks of 32), as
    /// whole batches. A batch missing a block (a log that dropped messages)
    /// is left out.
    pub(crate) fn imu_batches(&self, data: &[u8]) -> Vec<ImuBatch> {
        let (Some(th), Some(td)) = (self.type_named("ISBH"), self.type_named("ISBD")) else {
            return Vec::new();
        };
        let (Some(fh), Some(fd)) = (
            self.fmts[th as usize].as_ref(),
            self.fmts[td as usize].as_ref(),
        ) else {
            return Vec::new();
        };
        let col = |f: &Fmt, name: &str| f.columns.iter().position(|c| c == name);
        let (Some(dx), Some(dy), Some(dz)) = (col(fd, "x"), col(fd, "y"), col(fd, "z")) else {
            return Vec::new();
        };
        if [dx, dy, dz].iter().any(|&i| fd.format[i] != b'a') {
            return Vec::new();
        }
        // Headers and data interleave in the file: walk both in file order.
        let mut ev: Vec<(u32, bool)> = self.by_type[th as usize]
            .iter()
            .map(|&o| (o, true))
            .chain(self.by_type[td as usize].iter().map(|&o| (o, false)))
            .collect();
        ev.sort_unstable_by_key(|e| e.0);
        let mut out: Vec<ImuBatch> = Vec::new();
        let mut open: HashMap<u16, usize> = HashMap::new();
        let mut filled: Vec<Vec<bool>> = Vec::new();
        for (o, header) in ev {
            let p = &data[o as usize..];
            if header {
                let g = |c: &str| Self::get(fh, p, c);
                let (Some(n), Some(typ), Some(inst), Some(mul), Some(cnt), Some(rate)) = (
                    g("N"),
                    g("type"),
                    g("instance"),
                    g("mul"),
                    g("smp_cnt"),
                    g("smp_rate"),
                ) else {
                    continue;
                };
                let cnt = cnt as usize;
                if cnt == 0 || cnt > 65_536 || mul <= 0.0 || rate <= 0.0 {
                    continue;
                }
                let t0 = g("SampleUS")
                    .filter(|&us| us > 0.0)
                    .or_else(|| g("TimeUS"))
                    .unwrap_or(0.0);
                out.push(ImuBatch {
                    t: (t0 - self.start_us as f64) / 1e6,
                    gyro: typ as u8 == 1,
                    instance: inst as u8,
                    rate_hz: rate,
                    x: vec![0.0; cnt],
                    y: vec![0.0; cnt],
                    z: vec![0.0; cnt],
                    mul,
                });
                filled.push(vec![false; cnt.div_ceil(32)]);
                open.insert(n as u16, out.len() - 1);
            } else {
                let Some(n) = Self::get(fd, p, "N") else {
                    continue;
                };
                let Some(seq) = Self::get(fd, p, "seqno") else {
                    continue;
                };
                let Some(&bi) = open.get(&(n as u16)) else {
                    continue;
                };
                let seen = &mut filled[bi];
                let b = &mut out[bi];
                let k = seq as usize;
                if k >= seen.len() {
                    continue;
                }
                seen[k] = true;
                for (dst, ci) in [(&mut b.x, dx), (&mut b.y, dy), (&mut b.z, dz)] {
                    let a = &p[fd.offsets[ci]..fd.offsets[ci] + 64];
                    for j in 0..32 {
                        let i = k * 32 + j;
                        if i < dst.len() {
                            dst[i] = i16::from_le_bytes([a[2 * j], a[2 * j + 1]]) as f64 / b.mul;
                        }
                    }
                }
            }
        }
        // Keep only batches whose every block arrived.
        out.into_iter()
            .zip(filled)
            .filter(|(_, f)| f.iter().all(|&x| x))
            .map(|(b, _)| b)
            .collect()
    }

    /// FMTU marks units, multipliers and the instance field; UNIT names the
    /// unit ids and MULT has the numbers behind the multiplier ids.
    fn apply_units(&mut self, data: &[u8]) {
        let mut units: HashMap<u8, String> = HashMap::new();
        for (f, p) in self.each(data, "UNIT") {
            if let (Some(id), Some(label)) = (Self::get(f, p, "Id"), Self::get_text(f, p, "Label"))
            {
                units.insert(id as u8, label);
            }
        }
        let mut mults: HashMap<u8, f64> = HashMap::new();
        for (f, p) in self.each(data, "MULT") {
            if let (Some(id), Some(m)) = (Self::get(f, p, "Id"), Self::get(f, p, "Mult")) {
                mults.insert(id as u8, m);
            }
        }
        let mut fmtu: Vec<(u8, Vec<u8>, Vec<u8>)> = Vec::new();
        for (f, p) in self.each(data, "FMTU") {
            if let (Some(t), Some(ids)) =
                (Self::get(f, p, "FmtType"), Self::get_text(f, p, "UnitIds"))
            {
                let m = Self::get_text(f, p, "MultIds").unwrap_or_default();
                fmtu.push((t as u8, ids.into_bytes(), m.into_bytes()));
            }
        }
        for (t, ids, mult_ids) in fmtu {
            let Some(f) = self.fmts[t as usize].as_mut() else {
                continue;
            };
            for (i, &u) in ids.iter().enumerate().take(f.columns.len()) {
                if u == b'#' {
                    f.instance = Some(i);
                } else if let Some(l) = units.get(&u) {
                    if !l.is_empty() {
                        let mult = mult_ids.get(i).and_then(|m| mults.get(m));
                        f.units[i] = Some(match mult {
                            // `num` has already done what these formats say.
                            Some(&m)
                                if !matches!(f.format[i], b'c' | b'C' | b'e' | b'E' | b'L') =>
                            {
                                unit_of_logged(l, m)
                            }
                            _ => l.clone(),
                        });
                    }
                }
            }
        }
    }

    fn group(&mut self, data: &[u8]) {
        for t in 0..256usize {
            let Some(f) = &self.fmts[t] else { continue };
            let offs = &self.by_type[t];
            if offs.is_empty() || f.name == "FMT" || f.name == "FMTU" {
                continue;
            }
            match f.instance {
                Some(ii) if is_numeric(f.format[ii]) => {
                    let mut by: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
                    for &o in offs {
                        let v = num(&data[o as usize + f.offsets[ii]..], f.format[ii]) as u32;
                        by.entry(v).or_default().push(o);
                    }
                    for (inst, o) in by {
                        self.groups.push(Group {
                            key: format!("{}[{inst}]", f.name),
                            typ: t as u8,
                            instance: Some(inst),
                            offsets: o,
                        });
                    }
                }
                // A text instance (NVF/NVI keep each named value under its
                // Name): one group per text, `NVF[batt_temp]`.
                Some(ii) if f.offsets.len() > ii => {
                    let w = size_of(f.format[ii]).unwrap_or(0);
                    let mut by: BTreeMap<String, Vec<u32>> = BTreeMap::new();
                    for &o in offs {
                        let at = o as usize + f.offsets[ii];
                        let name = data.get(at..at + w).map(text).unwrap_or_default();
                        by.entry(name).or_default().push(o);
                    }
                    for (name, o) in by {
                        self.groups.push(Group {
                            key: if name.is_empty() {
                                f.name.clone()
                            } else {
                                format!("{}[{name}]", f.name)
                            },
                            typ: t as u8,
                            instance: None,
                            offsets: o,
                        });
                    }
                }
                _ => self.groups.push(Group {
                    key: f.name.clone(),
                    typ: t as u8,
                    instance: None,
                    offsets: offs.clone(),
                }),
            }
        }
        self.groups.sort_by(|a, b| a.key.cmp(&b.key));
        self.by_key = self
            .groups
            .iter()
            .enumerate()
            .map(|(i, g)| (g.key.clone(), i))
            .collect();
    }

    pub(crate) fn duration_s(&self) -> f64 {
        (self.end_us.saturating_sub(self.start_us)) as f64 / 1e6
    }

    pub(crate) fn messages(&self, data: &[u8]) -> Vec<MsgInfo> {
        self.groups
            .iter()
            .filter_map(|g| {
                let f = self.fmts[g.typ as usize].as_ref()?;
                let fields: Vec<FieldInfo> = f
                    .columns
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| is_numeric(f.format[*i]) && Some(*i) != f.time.map(|t| t.0))
                    .map(|(i, c)| FieldInfo {
                        name: c.clone(),
                        unit: f.units[i].clone(),
                    })
                    .collect();
                if fields.is_empty() || f.time.is_none() {
                    return None;
                }
                let first = g
                    .offsets
                    .first()
                    .and_then(|&o| self.time_s(f, &data[o as usize..]));
                let last = g
                    .offsets
                    .last()
                    .and_then(|&o| self.time_s(f, &data[o as usize..]));
                let span = last.unwrap_or(0.0) - first.unwrap_or(0.0);
                Some(MsgInfo {
                    key: g.key.clone(),
                    name: f.name.clone(),
                    instance: g.instance,
                    fields,
                    count: g.offsets.len(),
                    rate_hz: if span > 0.0 {
                        (g.offsets.len().saturating_sub(1)) as f64 / span
                    } else {
                        0.0
                    },
                })
            })
            .collect()
    }

    pub(crate) fn column(&self, data: &[u8], key: &str, field: &str) -> Option<Column> {
        let g = &self.groups[*self.by_key.get(key)?];
        let f = self.fmts[g.typ as usize].as_ref()?;
        let fi = f.columns.iter().position(|c| c == field)?;
        let c = f.format[fi];
        if !is_numeric(c) {
            return None;
        }
        let mut col = Column {
            t: Vec::with_capacity(g.offsets.len()),
            v: Vec::with_capacity(g.offsets.len()),
        };
        let mut last_t = f64::NEG_INFINITY;
        for &o in &g.offsets {
            let p = &data[o as usize..];
            let Some(t) = self.time_s(f, p) else { continue };
            // Columns are kept in time order; a sample from before the last
            // one (a clock reset, corrupt data) is dropped.
            if t < last_t || t < -1.0 {
                continue;
            }
            last_t = t;
            col.t.push(t);
            col.v.push(num(&p[f.offsets[fi]..], c));
        }
        Some(col)
    }

    /// Whether a field is one whole byte: a mode, a state, a count.
    pub(crate) fn is_byte(&self, key: &str, field: &str) -> bool {
        let f = self
            .by_key
            .get(key)
            .and_then(|&g| self.fmts[self.groups[g].typ as usize].as_ref());
        f.is_some_and(|f| {
            f.columns
                .iter()
                .zip(&f.format)
                .any(|(c, t)| c == field && matches!(t, b'M' | b'B' | b'b'))
        })
    }

    pub(crate) fn params(&self, data: &[u8]) -> Vec<(String, f64)> {
        self.each(data, "PARM")
            .filter_map(|(f, p)| Some((Self::get_text(f, p, "Name")?, Self::get(f, p, "Value")?)))
            .collect()
    }

    /// Every value logged for every parameter, in log order: (time, name,
    /// value).
    pub(crate) fn param_log(&self, data: &[u8]) -> Vec<(f64, String, f64)> {
        self.each(data, "PARM")
            .filter_map(|(f, p)| {
                Some((
                    self.time_s(f, p)?,
                    Self::get_text(f, p, "Name")?,
                    Self::get(f, p, "Value")?,
                ))
            })
            .collect()
    }

    /// Every value logged for a parameter, with its time.
    pub(crate) fn param_history(&self, data: &[u8], name: &str) -> Vec<(f64, f64)> {
        self.each(data, "PARM")
            .filter(|(f, p)| Self::get_text(f, p, "Name").is_some_and(|n| n == name))
            .filter_map(|(f, p)| Some((self.time_s(f, p)?, Self::get(f, p, "Value")?)))
            .collect()
    }

    /// The firmware line ("ArduCopter V4.5.7 (2a3dc4b7)"), from VER or MSG.
    pub(crate) fn firmware(&self, data: &[u8]) -> String {
        if let Some((f, p)) = self.each(data, "VER").next() {
            if let Some(s) = Self::get_text(f, p, "FWS").filter(|s| !s.is_empty()) {
                return s;
            }
        }
        self.each(data, "MSG")
            .filter_map(|(f, p)| Self::get_text(f, p, "Message"))
            .find(|m| {
                [
                    "ArduCopter",
                    "ArduPlane",
                    "ArduRover",
                    "ArduSub",
                    "Rover",
                    "Blimp",
                    "AntennaTracker",
                ]
                .iter()
                .any(|k| m.starts_with(k))
            })
            .unwrap_or_default()
    }

    pub(crate) fn vehicle(&self, data: &[u8]) -> VehicleClass {
        // VER.BU is the build type: 1 Rover, 2 Copter, 3 Plane, 7 Sub, 12 Blimp.
        if let Some(bu) = self
            .each(data, "VER")
            .find_map(|(f, p)| Self::get(f, p, "BU"))
        {
            match bu as u32 {
                1 => return VehicleClass::Rover,
                2 | 9 => return VehicleClass::Copter,
                3 => return VehicleClass::Plane,
                7 => return VehicleClass::Sub,
                _ => {}
            }
        }
        let fw = self.firmware(data);
        if fw.starts_with("ArduCopter") {
            VehicleClass::Copter
        } else if fw.starts_with("ArduPlane") {
            VehicleClass::Plane
        } else if fw.starts_with("ArduRover") || fw.starts_with("Rover") {
            VehicleClass::Rover
        } else if fw.starts_with("ArduSub") {
            VehicleClass::Sub
        } else {
            VehicleClass::Other
        }
    }

    /// When the vehicle armed, in a log that didn't get the message about it:
    /// before `off`, its first disarm, or at any time when it never disarmed
    /// (the power was lost in flight).
    fn missed_arming(&self, data: &[u8], off: Option<f64>) -> Option<f64> {
        let before = off.unwrap_or(f64::INFINITY);
        // Planes and rovers say one, copters the other (a real board doesn't).
        let said = self.each(data, "MSG").filter_map(|(f, p)| {
            let text = Self::get_text(f, p, "Message")?.to_ascii_lowercase();
            matches!(text.trim_end(), "arming motors" | "throttle armed")
                .then(|| self.time_s(f, p))?
        });
        if let Some(t) = said.filter(|t| *t < before).last() {
            return Some(t);
        }
        // Without either, only a copter that took off tells that it was armed:
        // AUTO_ARMED (15) and NOT_LANDED (28).
        let up = self.each(data, "EV").find_map(|(f, p)| {
            matches!(Self::get(f, p, "Id")? as u32, 15 | 28).then(|| self.time_s(f, p))?
        });
        // It armed before it took off, so a break in flight is none of this.
        let before = up.filter(|t| *t < before).or(off)?;
        // A log that an attempt to arm started stops again after 15 seconds,
        // and goes on where the vehicle arms, with the flight mode first.
        // Without such a break it was armed from the start.
        let resumed = self
            .each(data, "MODE")
            .filter_map(|(f, p)| self.time_s(f, p))
            .filter(|&t| t < before && self.resumes_at(data, t))
            .last();
        Some(resumed.unwrap_or(0.0))
    }

    /// Whether the log went on at `t` after a second or more without data. A
    /// vehicle that arms while the log runs has the message about it.
    fn resumes_at(&self, data: &[u8], t: f64) -> bool {
        // What is written on its own, also while nothing else is.
        const ONCE: [&str; 13] = [
            "ARM", "CMD", "ERR", "EV", "FMTU", "FNCE", "MODE", "MSG", "MULT", "PARM", "RALY",
            "UNIT", "VER",
        ];
        // Logged together with the mode, not before it.
        const TOGETHER_S: f64 = 0.2;
        let last = self
            .fmts
            .iter()
            .flatten()
            .filter(|f| !ONCE.contains(&f.name.as_str()))
            .filter_map(|f| {
                let typ = self.type_named(&f.name)?;
                let time = |o: &u32| self.time_s(f, &data[*o as usize..*o as usize + f.len - 3]);
                let offs = &self.by_type[typ as usize];
                let n = offs.partition_point(|o| time(o).is_some_and(|x| x < t - TOGETHER_S));
                time(offs.get(n.checked_sub(1)?)?)
            })
            .fold(f64::NEG_INFINITY, f64::max);
        t - last >= 1.0
    }

    /// Events, flight modes and armed stretches.
    pub(crate) fn timeline(
        &self,
        data: &[u8],
        class: VehicleClass,
    ) -> (Vec<Event>, Vec<ModeSpan>, Vec<[f64; 2]>) {
        let mut ev = Vec::new();
        let mut modes: Vec<ModeSpan> = Vec::new();
        let end = self.duration_s();
        for (f, p) in self.each(data, "MODE") {
            let Some(t) = self.time_s(f, p) else { continue };
            let num = Self::get(f, p, "ModeNum").or_else(|| Self::get(f, p, "Mode"));
            let Some(num) = num else { continue };
            let name = match mode_name(Firmware::ArduPilot, class, num as u32) {
                "UNKNOWN" => format!("MODE {}", num as u32),
                n => n.to_string(),
            };
            if let Some(last) = modes.last_mut() {
                if last.name == name {
                    continue;
                }
                last.t1 = t;
            }
            modes.push(ModeSpan {
                t0: t,
                t1: end,
                name,
            });
        }
        // Armed state: ARM messages when present (4.0+), EV 10/11 otherwise.
        let mut arm_changes: Vec<(f64, bool)> = self
            .each(data, "ARM")
            .filter_map(|(f, p)| Some((self.time_s(f, p)?, Self::get(f, p, "ArmState")? > 0.0)))
            .collect();
        for (f, p) in self.each(data, "EV") {
            let (Some(t), Some(id)) = (self.time_s(f, p), Self::get(f, p, "Id")) else {
                continue;
            };
            let id = id as u32;
            if id == 10 || id == 11 {
                if !self.by_type_named("ARM") {
                    arm_changes.push((t, id == 10));
                }
                continue;
            }
            ev.push(Event::Event { t, id });
        }
        arm_changes.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut armed: Vec<[f64; 2]> = Vec::new();
        let mut since: Option<f64> = None;
        // ArduPilot starts a log when the vehicle arms (LOG_DISARMED off, the
        // default), and the message that says so is often not in it. The first
        // change is then a disarm, or there is none at all.
        let first_off = arm_changes.first().filter(|c| !c.1).map(|c| c.0);
        if first_off.is_some() || arm_changes.is_empty() {
            if let Some(t) = self.missed_arming(data, first_off) {
                since = Some(t);
                ev.push(Event::Armed { t });
            }
        }
        for (t, on) in arm_changes {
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
        if let Some(t0) = since {
            armed.push([t0, end]);
        }
        for (f, p) in self.each(data, "ERR") {
            if let (Some(t), Some(s), Some(c)) = (
                self.time_s(f, p),
                Self::get(f, p, "Subsys"),
                Self::get(f, p, "ECode"),
            ) {
                ev.push(Event::Error {
                    t,
                    subsys: s as u32,
                    code: c as u32,
                });
            }
        }
        for (f, p) in self.each(data, "MSG") {
            if let (Some(t), Some(text)) = (self.time_s(f, p), Self::get_text(f, p, "Message")) {
                let lower = text.to_ascii_lowercase();
                // MSG has no severity: guess it from the words, as people read them.
                let level = if lower.contains("crash") || lower.contains("emergency") {
                    1
                } else if lower.contains("error")
                    || lower.contains("fail")
                    || lower.starts_with("prearm")
                {
                    3
                } else if lower.contains("warn")
                    || lower.contains("glitch")
                    || lower.contains("lost")
                {
                    4
                } else {
                    6
                };
                ev.push(Event::Text { t, level, text });
            }
        }
        ev.sort_by(|a, b| a.t().total_cmp(&b.t()));
        (ev, modes, armed)
    }

    fn by_type_named(&self, name: &str) -> bool {
        self.type_named(name)
            .is_some_and(|t| !self.by_type[t as usize].is_empty())
    }
}

fn parse_fmt(p: &[u8]) -> Option<(u8, Fmt)> {
    let typ = p[0];
    let len = p[1] as usize;
    let name = text(&p[2..6]);
    let format: Vec<u8> = text(&p[6..22]).into_bytes();
    let columns: Vec<String> = text(&p[22..86])
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if name.is_empty() || len < 3 {
        return None;
    }
    let mut offsets = Vec::with_capacity(format.len());
    let mut o = 0;
    for &c in &format {
        offsets.push(o);
        o += size_of(c)?;
    }
    if o + 3 != len || columns.len() != format.len() {
        // FMT itself describes 89 bytes; anything inconsistent is skipped.
        if typ != FMT_TYPE {
            return None;
        }
    }
    let time = columns
        .iter()
        .enumerate()
        .find_map(|(i, c)| match (c.as_str(), format[i]) {
            ("TimeUS", b'Q' | b'q' | b'I') => Some((i, false)),
            ("TimeMS", b'I' | b'i' | b'Q') => Some((i, true)),
            _ => None,
        });
    let units = vec![None; columns.len()];
    Some((
        typ,
        Fmt {
            name,
            len,
            format,
            columns,
            offsets,
            time,
            units,
            instance: None,
        },
    ))
}

/// UTC of t=0, from the first GPS sample with a 3D fix. The second receiver
/// counts when the first one never had a fix.
pub(crate) fn utc_start(log: &ReviewLog) -> Option<u64> {
    log.keys("GPS").iter().find_map(|key| {
        let st = log.column(key, "Status")?;
        let wk = log.column(key, "GWk")?;
        let ms = log.column(key, "GMS")?;
        let i = (0..st.t.len())
            .find(|&i| st.v[i] >= 3.0 && wk.v.get(i).copied().unwrap_or(0.0) > 0.0)?;
        let utc = gps_to_utc_us(wk.v[i] as u32, ms.v[i] as u32);
        Some(utc.saturating_sub((st.t[i] * 1e6) as u64))
    })
}

/// The path: POS (the EKF's position) when logged, else GPS with a fix.
pub(crate) fn track(log: &ReviewLog) -> Track {
    let mut tr = Track::default();
    if let (Some(lat), Some(lon), Some(alt)) = (
        log.col("POS", "Lat"),
        log.col("POS", "Lng"),
        log.col("POS", "Alt"),
    ) {
        // Before the vehicle has an origin, Alt is the barometer's height
        // (near 0), not one above sea level, and RelOriginAlt is NaN.
        let origin = log.col("POS", "RelOriginAlt");
        let no_origin = |i: usize| {
            origin
                .as_ref()
                .and_then(|o| o.v.get(i))
                .is_some_and(|v| v.is_nan())
        };
        for i in 0..lat.t.len().min(lon.t.len()).min(alt.t.len()) {
            if lat.v[i] == 0.0 && lon.v[i] == 0.0 || no_origin(i) {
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
    let Some(key) = log.key("GPS", 0) else {
        return tr;
    };
    let (Some(st), Some(lat), Some(lon), Some(alt)) = (
        log.column(&key, "Status"),
        log.column(&key, "Lat"),
        log.column(&key, "Lng"),
        log.column(&key, "Alt"),
    ) else {
        return tr;
    };
    for i in 0..st
        .t
        .len()
        .min(lat.t.len())
        .min(lon.t.len())
        .min(alt.t.len())
    {
        if st.v[i] < 3.0 || (lat.v[i] == 0.0 && lon.v[i] == 0.0) {
            continue;
        }
        tr.t.push(st.t[i]);
        tr.lat.push(lat.v[i]);
        tr.lon.push(lon.v[i]);
        tr.alt.push(alt.v[i]);
    }
    tr
}

/// CAM (the camera fired and fed back) or else TRIG (the trigger was sent).
pub(crate) fn triggers(log: &ReviewLog) -> Vec<Trigger> {
    for name in ["CAM", "TRIG"] {
        let Some(key) = log.key(name, 0) else {
            continue;
        };
        let (Some(lat), Some(lon)) = (log.column(&key, "Lat"), log.column(&key, "Lng")) else {
            continue;
        };
        let alt = log.column(&key, "Alt");
        let yaw = log.column(&key, "Y").or_else(|| log.column(&key, "Yaw"));
        let out: Vec<Trigger> = (0..lat.t.len().min(lon.t.len()))
            .map(|i| Trigger {
                t: lat.t[i],
                lat: lat.v[i],
                lon: lon.v[i],
                alt: alt
                    .as_ref()
                    .and_then(|a| a.v.get(i).copied())
                    .unwrap_or(0.0),
                yaw: yaw.as_ref().and_then(|a| a.v.get(i).copied()),
            })
            .collect();
        if !out.is_empty() {
            return out;
        }
    }
    Vec::new()
}

/// Write DataFlash logs, for tests and fixtures. Not a full logger: just
/// enough to produce logs real tools read.
pub mod writer {
    use super::{size_of, FMT_LEN, FMT_TYPE, HEAD};

    pub struct Writer {
        pub buf: Vec<u8>,
        fmts: Vec<(u8, String, Vec<u8>)>,
    }

    impl Default for Writer {
        fn default() -> Self {
            Self::new()
        }
    }

    pub enum V<'a> {
        I(i64),
        U(u64),
        F(f64),
        S(&'a str),
        /// An int16[32] array (format `a`).
        A(&'a [i16]),
    }

    impl Writer {
        pub fn new() -> Self {
            let mut w = Writer {
                buf: Vec::new(),
                fmts: Vec::new(),
            };
            w.fmt(FMT_TYPE, "FMT", "BBnNZ", "Type,Length,Name,Format,Columns");
            w
        }

        /// Declare message `typ`.
        pub fn fmt(&mut self, typ: u8, name: &str, format: &str, columns: &str) {
            let len: usize = 3 + format.bytes().map(|c| size_of(c).unwrap()).sum::<usize>();
            self.buf.extend_from_slice(&HEAD);
            self.buf.push(FMT_TYPE);
            self.buf.push(typ);
            self.buf.push(if typ == FMT_TYPE {
                FMT_LEN as u8
            } else {
                len as u8
            });
            pad(&mut self.buf, name.as_bytes(), 4);
            pad(&mut self.buf, format.as_bytes(), 16);
            pad(&mut self.buf, columns.as_bytes(), 64);
            self.fmts
                .push((typ, name.to_string(), format.as_bytes().to_vec()));
        }

        pub fn msg(&mut self, name: &str, vals: &[V]) {
            let (typ, _, format) = self
                .fmts
                .iter()
                .find(|f| f.1 == name)
                .cloned()
                .expect("unknown message");
            assert_eq!(format.len(), vals.len(), "{name}");
            self.buf.extend_from_slice(&HEAD);
            self.buf.push(typ);
            for (c, v) in format.iter().zip(vals) {
                let f = match v {
                    V::I(i) => *i as f64,
                    V::U(u) => *u as f64,
                    V::F(f) => *f,
                    V::S(_) | V::A(_) => 0.0,
                };
                let b = &mut self.buf;
                match c {
                    b'b' => b.push(f as i8 as u8),
                    b'B' | b'M' => b.push(f as u8),
                    b'h' => b.extend((f as i16).to_le_bytes()),
                    b'H' => b.extend((f as u16).to_le_bytes()),
                    b'c' => b.extend(((f * 100.0).round() as i16).to_le_bytes()),
                    b'C' => b.extend(((f * 100.0).round() as u16).to_le_bytes()),
                    b'i' => b.extend((f as i32).to_le_bytes()),
                    b'I' => b.extend((f as u32).to_le_bytes()),
                    b'e' => b.extend(((f * 100.0).round() as i32).to_le_bytes()),
                    b'E' => b.extend(((f * 100.0).round() as u32).to_le_bytes()),
                    b'L' => b.extend(((f * 1e7).round() as i32).to_le_bytes()),
                    b'f' => b.extend((f as f32).to_le_bytes()),
                    b'd' => b.extend(f.to_le_bytes()),
                    b'q' => b.extend(
                        match v {
                            V::I(i) => *i,
                            _ => f as i64,
                        }
                        .to_le_bytes(),
                    ),
                    b'Q' => b.extend(
                        match v {
                            V::U(u) => *u,
                            _ => f as u64,
                        }
                        .to_le_bytes(),
                    ),
                    b'a' => {
                        let a: &[i16] = match v {
                            V::A(a) => a,
                            _ => &[],
                        };
                        for j in 0..32 {
                            b.extend(a.get(j).copied().unwrap_or(0).to_le_bytes());
                        }
                    }
                    b'n' | b'N' | b'Z' => {
                        let s = match v {
                            V::S(s) => s.as_bytes(),
                            _ => b"",
                        };
                        pad(b, s, size_of(*c).unwrap());
                    }
                    _ => panic!("format {c}"),
                }
            }
        }
    }

    fn pad(buf: &mut Vec<u8>, s: &[u8], n: usize) {
        let k = s.len().min(n);
        buf.extend_from_slice(&s[..k]);
        buf.extend(std::iter::repeat_n(0u8, n - k));
    }
}

#[cfg(test)]
mod tests {
    use super::writer::{Writer, V};
    use super::*;

    #[test]
    fn half_floats() {
        assert_eq!(half(0x3c00), 1.0);
        assert_eq!(half(0xc000), -2.0);
        assert!((half(0x3555) - 0.333).abs() < 0.001);
    }

    #[test]
    fn instances_units_and_resync() {
        let mut w = Writer::new();
        w.fmt(129, "UNIT", "QbZ", "TimeUS,Id,Label");
        w.fmt(130, "FMTU", "QBNN", "TimeUS,FmtType,UnitIds,MultIds");
        w.fmt(131, "BAT", "QBff", "TimeUS,Inst,Volt,Curr");
        w.msg("UNIT", &[V::U(1_000_000), V::I(b'v' as i64), V::S("V")]);
        w.msg("UNIT", &[V::U(1_000_000), V::I(b'A' as i64), V::S("A")]);
        w.msg(
            "FMTU",
            &[V::U(1_000_000), V::U(131), V::S("s#vA"), V::S("F-00")],
        );
        for i in 0..10u64 {
            w.msg(
                "BAT",
                &[
                    V::U(1_000_000 + i * 100_000),
                    V::U(0),
                    V::F(16.0 - i as f64 * 0.1),
                    V::F(5.0),
                ],
            );
            w.msg(
                "BAT",
                &[
                    V::U(1_000_000 + i * 100_000),
                    V::U(1),
                    V::F(12.0),
                    V::F(1.0),
                ],
            );
            if i == 4 {
                // Garbage between messages, including a false header.
                w.buf.extend_from_slice(&[0xA3, 0x95, 131, 1, 2, 3, 0xff]);
            }
        }
        let df = DataFlash::index(&w.buf).unwrap();
        let msgs = df.messages(&w.buf);
        let keys: Vec<&str> = msgs.iter().map(|m| m.key.as_str()).collect();
        assert!(
            keys.contains(&"BAT[0]") && keys.contains(&"BAT[1]"),
            "{keys:?}"
        );
        let b0 = msgs.iter().find(|m| m.key == "BAT[0]").unwrap();
        assert_eq!(b0.count, 10);
        assert_eq!(b0.fields[1].unit.as_deref(), Some("V"));
        let v = df.column(&w.buf, "BAT[0]", "Volt").unwrap();
        assert_eq!(v.t.len(), 10);
        assert!((v.v[9] - 15.1).abs() < 1e-4);
        assert!((v.t[9] - 0.9).abs() < 1e-9);
        assert!((b0.rate_hz - 10.0).abs() < 0.01);
    }

    #[test]
    fn units_are_those_of_the_logged_numbers() {
        let mut w = Writer::new();
        w.fmt(133, "MULT", "Qbd", "TimeUS,Id,Mult");
        w.fmt(129, "UNIT", "QbZ", "TimeUS,Id,Label");
        w.fmt(130, "FMTU", "QBNN", "TimeUS,FmtType,UnitIds,MultIds");
        w.fmt(131, "BAT", "QfffH", "TimeUS,Volt,CurrTot,EnrgTot,Vcc");
        w.fmt(132, "GPS", "QIcI", "TimeUS,GMS,HDop,Odd");
        for (id, m) in [
            ('-', 0.0),
            ('?', 1.0),
            ('0', 1.0),
            ('B', 1e-2),
            ('C', 1e-3),
            ('F', 1e-6),
            ('!', 3.6),
        ] {
            w.msg("MULT", &[V::U(1), V::I(id as i64), V::F(m)]);
        }
        for (id, l) in [
            ('v', "V"),
            ('a', "Ah"),
            ('i', "A.s"),
            ('s', "s"),
            ('m', "m"),
        ] {
            w.msg("UNIT", &[V::U(1), V::I(id as i64), V::S(l)]);
        }
        w.msg("UNIT", &[V::U(1), V::I('O' as i64), V::S("degC")]);
        w.msg("FMTU", &[V::U(1), V::U(131), V::S("svaiv"), V::S("F0C!C")]);
        w.msg("FMTU", &[V::U(1), V::U(132), V::S("ssmO"), V::S("FCBB")]);
        w.msg(
            "BAT",
            &[V::U(1), V::F(12.0), V::F(850.0), V::F(850.0), V::U(5012)],
        );
        w.msg("GPS", &[V::U(1), V::U(5000), V::I(80), V::U(2500)]);
        let df = DataFlash::index(&w.buf).unwrap();
        let msgs = df.messages(&w.buf);
        let unit = |key: &str, field: &str| {
            let m = msgs.iter().find(|m| m.key == key).unwrap();
            let f = m.fields.iter().find(|f| f.name == field).unwrap();
            f.unit.clone().unwrap_or_else(|| panic!("{key}.{field}"))
        };
        assert_eq!(unit("BAT", "Volt"), "V");
        assert_eq!(unit("BAT", "CurrTot"), "mAh");
        assert_eq!(unit("BAT", "EnrgTot"), "mAh");
        assert_eq!(unit("BAT", "Vcc"), "mV");
        assert_eq!(unit("GPS", "GMS"), "ms");
        // The format has already made these metres.
        assert_eq!(unit("GPS", "HDop"), "m");
        assert_eq!(unit("GPS", "Odd"), "degC × 0.01");
    }

    #[test]
    fn named_values_split_by_name() {
        // NVF as ArduPilot logs what scripts send with gcs:send_named_float.
        let mut w = Writer::new();
        w.fmt(130, "FMTU", "QBNN", "TimeUS,FmtType,UnitIds,MultIds");
        w.fmt(131, "NVF", "QNf", "TimeUS,Name,Value");
        w.msg(
            "FMTU",
            &[V::U(1_000_000), V::U(131), V::S("s#-"), V::S("F--")],
        );
        for i in 0..5u64 {
            let t = 1_000_000 + i * 100_000;
            w.msg("NVF", &[V::U(t), V::S("batt_temp"), V::F(30.0 + i as f64)]);
            w.msg("NVF", &[V::U(t), V::S("rpm"), V::F(1000.0)]);
        }
        let df = DataFlash::index(&w.buf).unwrap();
        let keys: Vec<String> = df.messages(&w.buf).into_iter().map(|m| m.key).collect();
        assert!(keys.contains(&"NVF[batt_temp]".to_string()), "{keys:?}");
        assert!(keys.contains(&"NVF[rpm]".to_string()), "{keys:?}");
        let v = df.column(&w.buf, "NVF[batt_temp]", "Value").unwrap();
        assert_eq!(v.v, vec![30.0, 31.0, 32.0, 33.0, 34.0]);
    }
}
