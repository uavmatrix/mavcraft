//! Telemetry logs (`.tlog`, what MavCraft and other ground stations record)
//! in Log review. Every MAVLink message becomes a "message" with its numeric
//! fields, like a DataFlash message, so the graphs, map, timeline and report
//! work the same. Times are seconds from the first frame; the frames carry
//! wall-clock time, so the log has a UTC start without GPS.
//!
//! Messages from the vehicle's autopilot use the plain name (`ATTITUDE`);
//! the same message from another sender (a gimbal, a second vehicle, the GCS)
//! gets its sender in the key (`ATTITUDE[1:154]`) and an instance number, so
//! presets pick the autopilot's first. So does a message that comes once per
//! device: the second battery is `BATTERY_STATUS[1]`, and named values go by
//! their name (`NAMED_VALUE_FLOAT[rpm]`).

use std::collections::{BTreeMap, HashMap};

use mavlink::dialects::ardupilotmega::{MavMessage, MavModeFlag};
use mavlink::Message as _;
use serde_json::Value;

use super::{Column, Event, FieldInfo, ModeSpan, MsgInfo, ReviewError, Track, Trigger};
use crate::autopilot::{self, Firmware, VehicleClass};
use crate::logging::replay::find_vehicle;
use crate::logging::Tlog;
use crate::statustext::{LogText, LogTexts};

/// One sender's stream of one message.
struct Group {
    key: String,
    name: String,
    instance: Option<u32>,
    /// Indexes into `Tlog::frames`.
    frames: Vec<u32>,
    fields: Vec<String>,
}

pub struct TlogLog {
    pub(crate) log: Tlog,
    sysid: u8,
    compid: u8,
    groups: Vec<Group>,
    by_key: HashMap<String, usize>,
}

/// What tells apart the devices a sender reports in one message.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Part {
    Whole,
    /// A battery or a distance sensor.
    Id(u8),
    /// A named value, from a script or a companion computer.
    Name(String),
}

/// BATTERY_STATUS, DISTANCE_SENSOR, NAMED_VALUE_FLOAT and NAMED_VALUE_INT.
const PARTED: [u32; 4] = [147, 132, 251, 252];

fn part_of(msg: &MavMessage) -> Part {
    let name = |s: &str| Part::Name(s.trim_end_matches('\0').trim().to_string());
    match msg {
        MavMessage::BATTERY_STATUS(b) => Part::Id(b.id),
        MavMessage::DISTANCE_SENSOR(d) => Part::Id(d.id),
        MavMessage::NAMED_VALUE_FLOAT(v) => name(v.name.to_str().unwrap_or("")),
        MavMessage::NAMED_VALUE_INT(v) => name(v.name.to_str().unwrap_or("")),
        _ => Part::Whole,
    }
}

/// Units of common fields, as MAVLink sends them (no scaling is applied, so
/// the numbers match the inspector and other ground stations).
fn unit(msg: &str, field: &str) -> Option<&'static str> {
    Some(match (msg, field) {
        ("ATTITUDE", "roll" | "pitch" | "yaw") => "rad",
        ("ATTITUDE", "rollspeed" | "pitchspeed" | "yawspeed") => "rad/s",
        ("GLOBAL_POSITION_INT", "lat" | "lon") => "degE7",
        ("GLOBAL_POSITION_INT", "alt" | "relative_alt") => "mm",
        ("GLOBAL_POSITION_INT", "vx" | "vy" | "vz") => "cm/s",
        ("GLOBAL_POSITION_INT", "hdg") => "cdeg",
        ("GPS_RAW_INT" | "GPS2_RAW", "lat" | "lon") => "degE7",
        ("GPS_RAW_INT" | "GPS2_RAW", "alt") => "mm",
        // HDOP/VDOP × 100, not a distance.
        ("GPS_RAW_INT" | "GPS2_RAW", "eph" | "epv") => "DOP×100",
        ("GPS_RAW_INT" | "GPS2_RAW", "vel") => "cm/s",
        // Course and GPS yaw in centidegrees; 65535 = unknown.
        ("GPS_RAW_INT" | "GPS2_RAW", "cog" | "yaw") => "cdeg",
        ("VFR_HUD", "airspeed" | "groundspeed" | "climb") => "m/s",
        ("VFR_HUD", "alt") => "m",
        ("VFR_HUD", "heading") => "deg",
        ("VFR_HUD", "throttle") => "%",
        ("SYS_STATUS", "voltage_battery") => "mV",
        ("SYS_STATUS", "current_battery") => "cA",
        ("SYS_STATUS", "battery_remaining") => "%",
        ("BATTERY_STATUS", "current_battery") => "cA",
        ("BATTERY_STATUS", "battery_remaining") => "%",
        ("VIBRATION", "vibration_x" | "vibration_y" | "vibration_z") => "m/s/s",
        ("SERVO_OUTPUT_RAW", _) if field.starts_with("servo") => "us",
        ("RC_CHANNELS", _) if field.starts_with("chan") && field.ends_with("_raw") => "us",
        ("NAV_CONTROLLER_OUTPUT", "nav_roll" | "nav_pitch") => "deg",
        ("NAV_CONTROLLER_OUTPUT", "wp_dist") => "m",
        ("WIND", "direction") => "deg",
        ("WIND", "speed" | "speed_z") => "m/s",
        _ => return None,
    })
}

/// Numeric fields of a decoded message: numbers, booleans, bit flags,
/// arrays (`voltages[0]`...) and the enums worth graphing.
fn numeric_fields(msg: &MavMessage) -> Vec<(String, f64)> {
    let mut out = Vec::new();
    let v = serde_json::to_value(msg).unwrap_or_default();
    if let Some(obj) = v.as_object() {
        for (k, val) in obj {
            if k == "type" {
                continue;
            }
            match val {
                Value::Number(n) => {
                    if let Some(x) = n.as_f64() {
                        out.push((k.clone(), x));
                    }
                }
                Value::Bool(b) => out.push((k.clone(), f64::from(u8::from(*b)))),
                // serde_json writes a NaN float as null; MAVLink has no
                // optional fields, so null is always a NaN number.
                Value::Null => out.push((k.clone(), f64::NAN)),
                Value::Object(o) => {
                    if let Some(x) = o.get("bits").and_then(Value::as_f64) {
                        out.push((k.clone(), x));
                    }
                }
                Value::Array(a)
                    if a.len() <= 32
                        && a.iter().all(|x| x.is_number() || x.is_null())
                        && a.iter().any(Value::is_number) =>
                {
                    for (i, x) in a.iter().enumerate() {
                        out.push((format!("{k}[{i}]"), x.as_f64().unwrap_or(f64::NAN)));
                    }
                }
                _ => {}
            }
        }
    }
    // Enums serialise as names; these are the ones people graph.
    let mut e = |k: &str, x: u32| out.push((k.to_string(), f64::from(x)));
    match msg {
        MavMessage::HEARTBEAT(h) => {
            e("type", h.mavtype as u32);
            e("autopilot", h.autopilot as u32);
            e("system_status", h.system_status as u32);
        }
        MavMessage::GPS_RAW_INT(g) => e("fix_type", g.fix_type as u32),
        MavMessage::GPS2_RAW(g) => e("fix_type", g.fix_type as u32),
        MavMessage::STATUSTEXT(s) => e("severity", s.severity as u32),
        MavMessage::EXTENDED_SYS_STATE(s) => {
            e("vtol_state", s.vtol_state as u32);
            e("landed_state", s.landed_state as u32);
        }
        MavMessage::BATTERY_STATUS(b) => e("charge_state", b.charge_state as u32),
        MavMessage::MISSION_CURRENT(m) => e("mission_state", m.mission_state as u32),
        _ => {}
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.dedup_by(|a, b| a.0 == b.0);
    out
}

fn text_of(s: &mavlink::dialects::ardupilotmega::STATUSTEXT_DATA) -> String {
    s.text
        .to_str()
        .unwrap_or("")
        .trim_end_matches('\0')
        .trim()
        .to_string()
}

impl TlogLog {
    pub fn index(data: Vec<u8>) -> Result<Self, ReviewError> {
        let log = Tlog::from_bytes(data);
        if log.frames.is_empty() {
            return Err(ReviewError::Empty);
        }
        let (sysid, compid) = find_vehicle(&log).unwrap_or((log.frames[0].sysid, 1));
        let mut seen: BTreeMap<(u8, u8, u32, Part), usize> = BTreeMap::new();
        let mut groups: Vec<Group> = Vec::new();
        for (i, f) in log.frames.iter().enumerate() {
            let part = if PARTED.contains(&f.msgid) {
                match log.decode(f) {
                    Some((_, msg)) => part_of(&msg),
                    None => continue,
                }
            } else {
                Part::Whole
            };
            let k = (f.sysid, f.compid, f.msgid, part);
            let gi = match seen.get(&k) {
                Some(&g) => g,
                None => {
                    // The first frame names the message and lists its fields.
                    let Some((_, msg)) = log.decode(f) else {
                        continue;
                    };
                    let name = msg.message_name().to_string();
                    let fields: Vec<String> =
                        numeric_fields(&msg).into_iter().map(|(n, _)| n).collect();
                    // Its key and instance follow once all devices are known.
                    groups.push(Group {
                        key: String::new(),
                        name,
                        instance: None,
                        frames: Vec::new(),
                        fields,
                    });
                    seen.insert(k, groups.len() - 1);
                    groups.len() - 1
                }
            };
            groups[gi].frames.push(i as u32);
        }
        let mut last = None;
        let mut n = 0;
        // In order of sender, message and device: a sender's first is 0.
        for ((s, c, msgid, part), &gi) in &seen {
            n = if last == Some((*s, *c, *msgid)) {
                n + 1
            } else {
                0
            };
            last = Some((*s, *c, *msgid));
            let primary = *s == sysid && *c == compid;
            let device = match part {
                // A colon in a name mustn't look like the sender's.
                Part::Name(name) => Some(name.replace('\\', "\\\\").replace(':', "\\:")),
                Part::Id(id) if n > 0 => Some(id.to_string()),
                _ => None,
            };
            let g = &mut groups[gi];
            g.key = match (primary, device) {
                (true, None) => g.name.clone(),
                (true, Some(d)) => format!("{}[{d}]", g.name),
                (false, None) => format!("{}[{s}:{c}]", g.name),
                (false, Some(d)) => format!("{}[{s}:{c}:{d}]", g.name),
            };
            g.instance = if primary {
                (n > 0).then_some(n)
            } else {
                Some(u32::from(*s) << 8 | u32::from(*c))
            };
        }
        groups.retain(|g| !g.fields.is_empty());
        if groups.is_empty() {
            return Err(ReviewError::Empty);
        }
        groups.sort_by(|a, b| a.name.cmp(&b.name).then(a.instance.cmp(&b.instance)));
        let by_key = groups
            .iter()
            .enumerate()
            .map(|(i, g)| (g.key.clone(), i))
            .collect();
        Ok(Self {
            log,
            sysid,
            compid,
            groups,
            by_key,
        })
    }

    fn t(&self, t_us: u64) -> f64 {
        t_us.saturating_sub(self.log.start_us()) as f64 / 1e6
    }

    pub fn messages(&self) -> Vec<MsgInfo> {
        let dur = self.duration_s();
        self.groups
            .iter()
            .map(|g| {
                let span = match (g.frames.first(), g.frames.last()) {
                    (Some(&a), Some(&b)) => {
                        self.t(self.log.frames[b as usize].t_us)
                            - self.t(self.log.frames[a as usize].t_us)
                    }
                    _ => 0.0,
                };
                MsgInfo {
                    key: g.key.clone(),
                    name: g.name.clone(),
                    instance: g.instance,
                    fields: g
                        .fields
                        .iter()
                        .map(|f| FieldInfo {
                            name: f.clone(),
                            unit: unit(&g.name, f).map(str::to_string),
                        })
                        .collect(),
                    count: g.frames.len(),
                    rate_hz: if span > 0.0 {
                        g.frames.len() as f64 / span
                    } else if dur > 0.0 {
                        g.frames.len() as f64 / dur
                    } else {
                        0.0
                    },
                }
            })
            .collect()
    }

    pub fn duration_s(&self) -> f64 {
        self.t(self.log.end_us())
    }

    pub fn start_utc_us(&self) -> Option<u64> {
        Some(self.log.start_us()).filter(|&t| t > 0)
    }

    fn vehicle_msgs(&self, ids: &[u32]) -> impl Iterator<Item = (f64, MavMessage)> + '_ {
        let ids = ids.to_vec();
        self.log
            .frames
            .iter()
            .filter(move |f| {
                f.sysid == self.sysid
                    && ids.contains(&f.msgid)
                    // STATUSTEXT may come from any component of the vehicle.
                    && (f.compid == self.compid || f.msgid == 253)
            })
            .filter_map(|f| Some((self.t(f.t_us), self.log.decode(f)?.1)))
    }

    /// What the vehicle said, long texts put back together. They may come from
    /// any component of the vehicle.
    fn texts(&self) -> Vec<LogText> {
        let mut joiner = LogTexts::default();
        let mut out = Vec::new();
        let frames = self.log.frames.iter();
        for f in frames.filter(|f| f.sysid == self.sysid && f.msgid == 253) {
            if let Some((_, MavMessage::STATUSTEXT(s))) = self.log.decode(f) {
                out.extend(joiner.push(f.compid, &s, f.t_us));
            }
        }
        out.extend(joiner.finish());
        out
    }

    fn heartbeat(&self) -> Option<(Firmware, VehicleClass)> {
        self.vehicle_msgs(&[0]).find_map(|(_, m)| match m {
            MavMessage::HEARTBEAT(h) => Some((
                Firmware::from_autopilot(h.autopilot),
                VehicleClass::from_mav_type(h.mavtype),
            )),
            _ => None,
        })
    }

    pub fn vehicle(&self) -> VehicleClass {
        self.heartbeat().map(|h| h.1).unwrap_or(VehicleClass::Other)
    }

    /// "ArduCopter V4.6.2 (abc123)" from the banner the autopilot sends on
    /// connect, else AUTOPILOT_VERSION, else the autopilot's name.
    pub fn firmware(&self) -> String {
        for (_, m) in self.vehicle_msgs(&[253]) {
            if let MavMessage::STATUSTEXT(s) = m {
                let t = text_of(&s);
                if crate::logging::live::is_banner(&t) {
                    return t;
                }
            }
        }
        let fw = self.heartbeat().map(|h| h.0);
        let name = match fw {
            Some(Firmware::ArduPilot) => "ArduPilot",
            Some(Firmware::Px4) => "PX4",
            _ => "",
        };
        for (_, m) in self.vehicle_msgs(&[148]) {
            if let MavMessage::AUTOPILOT_VERSION(v) = m {
                // iNav and Betaflight (over MSP) say GENERIC in the heartbeat
                // and name themselves in AUTOPILOT_VERSION.
                let name = match Firmware::from_msp_variant(&v.middleware_custom_version) {
                    Some(Firmware::Inav) => "INAV",
                    Some(Firmware::Betaflight) => "Betaflight",
                    _ => name,
                };
                return format!("{name} {}", crate::inspector::version_text(&v))
                    .trim()
                    .to_string();
            }
        }
        name.to_string()
    }

    /// The last value each parameter had (PARAM_VALUE from the vehicle).
    pub fn params(&self) -> Vec<(String, f64)> {
        let fw = self.heartbeat().map(|h| h.0).unwrap_or(Firmware::Generic);
        let mut last: BTreeMap<String, f64> = BTreeMap::new();
        for (_, m) in self.vehicle_msgs(&[22]) {
            if let MavMessage::PARAM_VALUE(p) = m {
                let name = crate::camera_def::id_text(&p.param_id[..]);
                if !name.is_empty() {
                    // PX4 sends integers as the bytes of the float.
                    let v = crate::params::decode(fw, p.param_type as u8, p.param_value);
                    last.insert(name, v);
                }
            }
        }
        last.into_iter().collect()
    }

    /// Every value the vehicle reported for every parameter, in log order:
    /// (time, name, value).
    pub(crate) fn param_log(&self) -> Vec<(f64, String, f64)> {
        let fw = self.heartbeat().map(|h| h.0).unwrap_or(Firmware::Generic);
        self.vehicle_msgs(&[22])
            .filter_map(|(t, m)| match m {
                MavMessage::PARAM_VALUE(p) => {
                    let name = crate::camera_def::id_text(&p.param_id[..]);
                    let v = crate::params::decode(fw, p.param_type as u8, p.param_value);
                    (!name.is_empty()).then_some((t, name, v))
                }
                _ => None,
            })
            .collect()
    }

    /// When someone asked the vehicle to set a parameter (PARAM_SET to it from
    /// any sender): (time, name), in log order.
    pub(crate) fn param_sets(&self) -> Vec<(f64, String)> {
        let frames = self.log.frames.iter().filter(|f| f.msgid == 23);
        frames
            .filter_map(|f| match self.log.decode(f)?.1 {
                MavMessage::PARAM_SET(p) if p.target_system == self.sysid => {
                    let name = crate::camera_def::id_text(&p.param_id[..]);
                    (!name.is_empty()).then_some((self.t(f.t_us), name))
                }
                _ => None,
            })
            .collect()
    }

    /// Events, mode spans and armed stretches.
    pub fn timeline(&self) -> (Vec<Event>, Vec<ModeSpan>, Vec<[f64; 2]>) {
        let (fw, class) = self
            .heartbeat()
            .unwrap_or((Firmware::Generic, VehicleClass::Other));
        let end = self.duration_s();
        let mut events = Vec::new();
        let mut modes: Vec<ModeSpan> = Vec::new();
        let mut armed: Vec<[f64; 2]> = Vec::new();
        let mut armed_since: Option<f64> = None;
        for (t, m) in self.vehicle_msgs(&[0]) {
            if let MavMessage::HEARTBEAT(h) = m {
                let name = autopilot::mode_name(fw, class, h.custom_mode).to_string();
                if modes.last().is_none_or(|m| m.name != name) {
                    if let Some(l) = modes.last_mut() {
                        l.t1 = t;
                    }
                    modes.push(ModeSpan {
                        t0: t,
                        t1: end,
                        name,
                    });
                }
                let a = h
                    .base_mode
                    .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                match (a, armed_since) {
                    (true, None) => {
                        armed_since = Some(t);
                        events.push(Event::Armed { t });
                    }
                    (false, Some(t0)) => {
                        armed.push([t0, t]);
                        armed_since = None;
                        events.push(Event::Disarmed { t });
                    }
                    _ => {}
                }
            }
        }
        if let Some(t0) = armed_since {
            armed.push([t0, end]);
        }
        events.extend(
            self.texts()
                .into_iter()
                .map(|(t, level, text)| Event::Text {
                    t: self.t(t),
                    level,
                    text,
                }),
        );
        events.sort_by(|a, b| a.t().total_cmp(&b.t()));
        (events, modes, armed)
    }

    /// The vehicle's path from GLOBAL_POSITION_INT, else GPS_RAW_INT.
    pub fn track(&self) -> Track {
        let mut tr = Track::default();
        for id in [33u32, 24] {
            for (t, m) in self.vehicle_msgs(&[id]) {
                let (lat, lon, alt) = match m {
                    MavMessage::GLOBAL_POSITION_INT(p) => (p.lat, p.lon, p.alt),
                    MavMessage::GPS_RAW_INT(g) if g.fix_type as u32 >= 2 => (g.lat, g.lon, g.alt),
                    _ => continue,
                };
                if lat == 0 && lon == 0 {
                    continue;
                }
                tr.t.push(t);
                tr.lat.push(f64::from(lat) / 1e7);
                tr.lon.push(f64::from(lon) / 1e7);
                tr.alt.push(f64::from(alt) / 1e3);
            }
            if !tr.is_empty() {
                break;
            }
        }
        tr
    }

    /// The highest ground speed the vehicle reported while `counts`, in m/s;
    /// None when it never moved by its own account.
    pub fn top_speed(&self, counts: impl Fn(f64) -> bool) -> Option<f64> {
        for id in [33u32, 24] {
            let top = self
                .vehicle_msgs(&[id])
                .filter(|(t, _)| counts(*t))
                .filter_map(|(_, m)| match m {
                    MavMessage::GLOBAL_POSITION_INT(p) => {
                        Some(f64::from(p.vx).hypot(f64::from(p.vy)) / 100.0)
                    }
                    // 65535 means unknown.
                    MavMessage::GPS_RAW_INT(g) if g.fix_type as u32 >= 2 && g.vel < u16::MAX => {
                        Some(f64::from(g.vel) / 100.0)
                    }
                    _ => None,
                })
                .fold(0.0, f64::max);
            if top > 0.0 {
                return Some(top);
            }
        }
        None
    }

    /// Camera shots the vehicle reported (CAMERA_FEEDBACK, CAMERA_IMAGE_CAPTURED).
    pub fn triggers(&self) -> Vec<Trigger> {
        let mut out = Vec::new();
        for (t, m) in self.vehicle_msgs(&[180]) {
            if let MavMessage::CAMERA_FEEDBACK(c) = m {
                out.push(Trigger {
                    t,
                    lat: f64::from(c.lat) / 1e7,
                    lon: f64::from(c.lng) / 1e7,
                    alt: f64::from(c.alt_msl),
                    yaw: Some(f64::from(c.yaw)),
                });
            }
        }
        if out.is_empty() {
            // Any component: the camera reports its own captures.
            for f in self
                .log
                .frames
                .iter()
                .filter(|f| f.sysid == self.sysid && f.msgid == 263)
            {
                if let Some((_, MavMessage::CAMERA_IMAGE_CAPTURED(c))) = self.log.decode(f) {
                    out.push(Trigger {
                        t: self.t(f.t_us),
                        lat: f64::from(c.lat) / 1e7,
                        lon: f64::from(c.lon) / 1e7,
                        alt: f64::from(c.alt) / 1e3,
                        yaw: None,
                    });
                }
            }
        }
        out
    }

    pub fn column(&self, key: &str, field: &str) -> Option<Column> {
        let g = &self.groups[*self.by_key.get(key)?];
        if !g.fields.iter().any(|f| f == field) {
            return None;
        }
        let mut c = Column {
            t: Vec::with_capacity(g.frames.len()),
            v: Vec::with_capacity(g.frames.len()),
        };
        for &i in &g.frames {
            let f = &self.log.frames[i as usize];
            let Some((_, msg)) = self.log.decode(f) else {
                continue;
            };
            if let Some((_, v)) = numeric_fields(&msg).into_iter().find(|(n, _)| n == field) {
                c.t.push(self.t(f.t_us));
                c.v.push(v);
            }
        }
        Some(c)
    }
}

/// Whether `data` looks like a `.tlog`: a plausible timestamp followed by a
/// MAVLink frame start.
pub fn looks_like(data: &[u8]) -> bool {
    if data.len() < 16 {
        return false;
    }
    let t = u64::from_be_bytes(data[..8].try_into().unwrap());
    (946_684_800_000_000..4_102_444_800_000_000).contains(&t) && matches!(data[8], 0xFE | 0xFD)
}

#[cfg(test)]
mod tests {
    use super::super::{analysis, Format, ReviewLog};
    use crate::logging::tlog::encode;
    use mavlink::dialects::ardupilotmega::*;
    use mavlink::MavHeader;
    use std::path::PathBuf;

    const T0: u64 = 1_765_400_000_000_000;

    fn frame(out: &mut Vec<u8>, t_us: u64, sys: u8, comp: u8, msg: MavMessage) {
        out.extend_from_slice(&t_us.to_be_bytes());
        out.extend_from_slice(&encode(
            MavHeader {
                system_id: sys.into(),
                component_id: comp,
                sequence: 0,
            },
            &msg,
        ));
    }

    fn hb(armed: bool, mode: u32) -> MavMessage {
        MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            custom_mode: mode,
            mavtype: MavType::MAV_TYPE_QUADROTOR,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            base_mode: if armed {
                MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED
                    | MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED
            } else {
                MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED
            },
            system_status: MavState::MAV_STATE_ACTIVE,
            mavlink_version: 3,
        })
    }

    /// 60 s of a copter: disarmed 10 s, armed in LOITER (5) for 40 s, then disarmed.
    fn sample() -> Vec<u8> {
        let mut d = Vec::new();
        let mut text = [0u8; 50];
        text[..23].copy_from_slice(b"ArduCopter V4.6.2 (abc)");
        frame(
            &mut d,
            T0,
            1,
            1,
            MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                severity: MavSeverity::MAV_SEVERITY_INFO,
                text: text.into(),
                ..Default::default()
            }),
        );
        for i in 0..600u64 {
            let t = T0 + 1000 + i * 100_000;
            let armed = (100..500).contains(&i);
            if i == 50 {
                // A gimbal on the same vehicle also sends ATTITUDE.
                frame(
                    &mut d,
                    t,
                    1,
                    154,
                    MavMessage::ATTITUDE(ATTITUDE_DATA::default()),
                );
                let mut id = [0u8; 16];
                id[..7].copy_from_slice(b"RTL_ALT");
                frame(
                    &mut d,
                    t,
                    1,
                    1,
                    MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                        param_value: 1500.0,
                        param_id: id.into(),
                        param_type: MavParamType::MAV_PARAM_TYPE_REAL32,
                        param_count: 1,
                        param_index: 0,
                    }),
                );
            }
            if i % 10 == 0 {
                frame(&mut d, t, 1, 1, hb(armed, if armed { 5 } else { 0 }));
                // The GCS's own heartbeat must not be taken for the vehicle.
                frame(
                    &mut d,
                    t,
                    255,
                    190,
                    MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                        mavtype: MavType::MAV_TYPE_GCS,
                        autopilot: MavAutopilot::MAV_AUTOPILOT_INVALID,
                        ..Default::default()
                    }),
                );
            }
            frame(
                &mut d,
                t,
                1,
                1,
                MavMessage::ATTITUDE(ATTITUDE_DATA {
                    time_boot_ms: i as u32 * 100,
                    roll: i as f32 * 0.001,
                    ..Default::default()
                }),
            );
            frame(
                &mut d,
                t,
                1,
                1,
                MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                    lat: 600_000_000 + i as i32 * 100,
                    lon: 100_000_000,
                    alt: 100_000,
                    ..Default::default()
                }),
            );
            frame(
                &mut d,
                t,
                1,
                1,
                MavMessage::VIBRATION(VIBRATION_DATA {
                    vibration_x: 5.0,
                    vibration_y: 6.0,
                    vibration_z: if (300..320).contains(&i) { 45.0 } else { 8.0 },
                    ..Default::default()
                }),
            );
            frame(
                &mut d,
                t,
                1,
                1,
                MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
                    fix_type: GpsFixType::GPS_FIX_TYPE_3D_FIX,
                    eph: 80,
                    satellites_visible: 14,
                    lat: 600_000_000,
                    lon: 100_000_000,
                    ..Default::default()
                }),
            );
        }
        d
    }

    /// A MAVLink camera without a GPS reports its photos at 0, 0: they go
    /// where the vehicle was.
    #[test]
    fn a_camera_without_a_gps_gets_the_vehicles_place() {
        let mut d = sample();
        let shot = |d: &mut Vec<u8>, k: u64, lat: i32, lon: i32| {
            frame(
                d,
                T0 + 1000 + k * 100_000,
                1,
                100,
                MavMessage::CAMERA_IMAGE_CAPTURED(CAMERA_IMAGE_CAPTURED_DATA {
                    lat,
                    lon,
                    capture_result: MavBool::MAV_BOOL_TRUE,
                    ..Default::default()
                }),
            )
        };
        shot(&mut d, 600, 0, 0);
        frame(
            &mut d,
            T0 + 1000 + 601 * 100_000,
            1,
            1,
            MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                lat: 600_060_100,
                lon: 100_000_000,
                alt: 100_000,
                ..Default::default()
            }),
        );
        shot(&mut d, 602, 600_099_999, 100_000_000);
        let shots = ReviewLog::from_bytes(PathBuf::from("a.tlog"), d)
            .unwrap()
            .triggers();
        let at: Vec<(f64, f64)> = shots.iter().map(|s| (s.lat, s.lon)).collect();
        assert_eq!(at.len(), 2);
        assert!((at[0].0 - 60.006).abs() < 1e-6 && at[0].1 == 10.0, "{at:?}");
        // One with a position keeps its own.
        assert_eq!(at[1], (60.0099999, 10.0));
        assert_eq!(shots[0].alt, 100.0);
    }

    /// The mode comes once a second with the heartbeat: a formula at the
    /// attitude's times reads the last one, not a number between two modes.
    #[test]
    fn a_formula_reads_the_mode_of_the_last_heartbeat() {
        let log = ReviewLog::from_bytes(PathBuf::from("a.tlog"), sample()).unwrap();
        let mode = log
            .formula("HEARTBEAT.custom_mode + 0 * ATTITUDE.roll")
            .unwrap();
        assert!(mode.v.len() >= 600);
        assert!(mode.v.iter().all(|v| v.is_nan() || [0.0, 5.0].contains(v)));
        assert_eq!((mode.at(9.95), mode.at(10.05)), (Some(0.0), Some(5.0)));
    }

    #[test]
    fn a_tlog_opens_in_log_review() {
        let log = ReviewLog::from_bytes(PathBuf::from("flight.tlog"), sample()).unwrap();
        let info = log.info();
        assert_eq!(info.format, Format::Tlog);
        assert_eq!(info.firmware, "ArduCopter V4.6.2 (abc)");
        assert_eq!(info.vehicle, crate::autopilot::VehicleClass::Copter);
        assert_eq!(info.start_utc_us, Some(T0));
        assert!((info.duration_s - 59.9).abs() < 0.1, "{}", info.duration_s);
        assert_eq!(info.params, 1);
        assert_eq!(log.param("RTL_ALT"), Some(1500.0));

        // The autopilot's ATTITUDE has the plain key, the gimbal's its sender.
        let att = info.messages.iter().find(|m| m.key == "ATTITUDE").unwrap();
        assert_eq!(att.count, 600);
        assert!((att.rate_hz - 10.0).abs() < 0.1);
        assert!(att
            .fields
            .iter()
            .any(|f| f.name == "roll" && f.unit.as_deref() == Some("rad")));
        assert_eq!(super::unit("GPS_RAW_INT", "cog"), Some("cdeg"));
        assert_eq!(super::unit("GPS2_RAW", "cog"), Some("cdeg"));
        assert_eq!(super::unit("VFR_HUD", "heading"), Some("deg"));
        assert!(info
            .messages
            .iter()
            .any(|m| m.key == "ATTITUDE[1:154]" && m.instance.is_some()));
        // No GCS heartbeat stream mixed into the vehicle's.
        assert!(info.messages.iter().any(|m| m.key == "HEARTBEAT[255:190]"));

        let roll = log.column("ATTITUDE", "roll").unwrap();
        assert_eq!(roll.v.len(), 600);
        assert!((roll.v[100] - 0.1).abs() < 1e-6);
        let fix = log.column("GPS_RAW_INT", "fix_type").unwrap();
        assert_eq!(fix.v[0], 3.0);

        // One armed stretch, in LOITER.
        assert_eq!(info.armed.len(), 1);
        assert!((info.armed[0][0] - 10.0).abs() < 0.01 && (info.armed[0][1] - 50.0).abs() < 0.01);
        assert!(info.modes.iter().any(|m| m.name == "LOITER"));
        assert!(info.events.iter().any(|e| matches!(e, super::super::Event::Text { text, .. } if text.starts_with("ArduCopter"))));
        assert_eq!(log.track().len(), 600);
        assert!(info.stats.distance_m > 0.0);

        let report = analysis::analyze(&log);
        let get = |id: &str| report.checks.iter().find(|c| c.id == id).unwrap();
        assert_eq!(get("vibration").status, analysis::Status::Warn);
        assert_eq!(get("gps").status, analysis::Status::Pass);
    }

    /// GPS fix type at each second of a log armed at 10-20 s and 30-40 s.
    fn gps_check(first: fn(u64) -> u32, second: Option<u32>) -> analysis::Check {
        use mavlink::dialects::ardupilotmega::GPS2_RAW_DATA;
        let fix = |f: u32| num_traits::FromPrimitive::from_u32(f).unwrap();
        let mut d = Vec::new();
        for s in 0..50u64 {
            let t = T0 + s * 1_000_000;
            let armed = (10..20).contains(&s) || (30..40).contains(&s);
            frame(&mut d, t, 1, 1, hb(armed, 0));
            let gps = GPS_RAW_INT_DATA {
                fix_type: fix(first(s)),
                eph: 80,
                satellites_visible: 14,
                ..Default::default()
            };
            frame(&mut d, t, 1, 1, MavMessage::GPS_RAW_INT(gps));
            if let Some(f) = second {
                let gps = GPS2_RAW_DATA {
                    fix_type: fix(f),
                    eph: 90,
                    satellites_visible: 12,
                    ..Default::default()
                };
                frame(&mut d, t, 1, 1, MavMessage::GPS2_RAW(gps));
            }
        }
        let log = ReviewLog::from_bytes(PathBuf::from("gps.tlog"), d).unwrap();
        let report = analysis::analyze(&log);
        report.checks.into_iter().find(|c| c.id == "gps").unwrap()
    }

    #[test]
    fn only_a_fix_that_was_there_is_lost() {
        use analysis::Status::*;
        // ArduPilot always sends GPS_RAW_INT: 0 without a GPS.
        let c = gps_check(|_| 0, None);
        assert_eq!((c.status, c.reason), (Na, "noData"), "{c:?}");
        let c = gps_check(|_| 0, Some(3));
        assert_eq!((c.status, c.reason), (Pass, "ok"), "{c:?}");
        assert_eq!(c.fields[0][0], "GPS2_RAW");
        // Outdoors first, then a flight indoors.
        let c = gps_check(|s| if s < 25 { 3 } else { 1 }, None);
        assert_eq!((c.status, c.reason), (Warn, "noFix"), "{c:?}");
        assert!((c.t.unwrap() - 30.0).abs() < 1.1, "{c:?}");
        let c = gps_check(|s| if s < 35 { 3 } else { 1 }, None);
        assert_eq!((c.status, c.reason), (Fail, "lost"), "{c:?}");
    }

    #[test]
    fn clipping_points_at_the_counter_that_rose() {
        let mut d = Vec::new();
        for i in 0..60u64 {
            let t = T0 + i * 1_000_000;
            frame(&mut d, t, 1, 1, hb(true, 5));
            let vib = MavMessage::VIBRATION(VIBRATION_DATA {
                vibration_x: if i == 20 { 17.0 } else { 5.0 },
                clipping_0: 3,
                clipping_1: if i >= 40 { 12 } else { 0 },
                ..Default::default()
            });
            frame(&mut d, t, 1, 1, vib);
        }
        let log = ReviewLog::from_bytes(PathBuf::from("clip.tlog"), d).unwrap();
        let report = analysis::analyze(&log);
        let c = report.checks.iter().find(|c| c.id == "vibration").unwrap();
        assert_eq!((c.status, c.reason), (analysis::Status::Warn, "clipping"));
        assert_eq!(c.values["clips"], 12);
        assert_eq!(
            c.fields[0],
            ["VIBRATION".to_string(), "clipping_1".to_string()]
        );
        assert!((c.t.unwrap() - 40.0).abs() < 0.1, "{c:?}");
    }

    #[test]
    fn batteries_and_named_values_do_not_mix() {
        use mavlink::dialects::ardupilotmega::{BATTERY_STATUS_DATA, NAMED_VALUE_FLOAT_DATA};
        let mut d = Vec::new();
        frame(&mut d, T0, 1, 1, hb(true, 5));
        for i in 0..20u64 {
            let t = T0 + i * 100_000;
            // The second battery happens to come first in this log.
            for id in [1u8, 0] {
                let bat = |remaining| {
                    MavMessage::BATTERY_STATUS(BATTERY_STATUS_DATA {
                        id,
                        battery_remaining: remaining,
                        ..Default::default()
                    })
                };
                frame(&mut d, t, 1, 1, bat(80 - 60 * id as i8));
                frame(&mut d, t, 1, 154, bat(50 + id as i8));
            }
            for (compid, name, value) in [
                (1, "rpm", 5000.0),
                (1, "temp", 21.5),
                (1, "1:154:rpm", 1.0),
                (154, "rpm", 2.0),
            ] {
                let msg = NAMED_VALUE_FLOAT_DATA {
                    name: name.into(),
                    value,
                    ..Default::default()
                };
                frame(&mut d, t, 1, compid, MavMessage::NAMED_VALUE_FLOAT(msg));
            }
        }
        let log = ReviewLog::from_bytes(PathBuf::from("two.tlog"), d).unwrap();
        let all = |key: &str, field: &str| {
            let c = log.column(key, field).unwrap();
            assert_eq!(c.v.len(), 20, "{key}");
            assert!(c.v.iter().all(|v| *v == c.v[0]), "{key}: {:?}", c.v);
            c.v[0]
        };
        assert_eq!(all("BATTERY_STATUS", "battery_remaining"), 80.0);
        assert_eq!(all("BATTERY_STATUS[1]", "battery_remaining"), 20.0);
        assert_eq!(all("BATTERY_STATUS[1:154]", "battery_remaining"), 50.0);
        assert_eq!(all("BATTERY_STATUS[1:154:1]", "battery_remaining"), 51.0);
        assert_eq!(all("NAMED_VALUE_FLOAT[rpm]", "value"), 5000.0);
        assert_eq!(all("NAMED_VALUE_FLOAT[temp]", "value"), 21.5);
        assert_eq!(all(r"NAMED_VALUE_FLOAT[1\:154\:rpm]", "value"), 1.0);
        assert_eq!(all("NAMED_VALUE_FLOAT[1:154:rpm]", "value"), 2.0);
        // Presets take the first battery.
        assert_eq!(log.key("BATTERY_STATUS", 0).unwrap(), "BATTERY_STATUS");
        assert_eq!(log.key("BATTERY_STATUS", 1).unwrap(), "BATTERY_STATUS[1]");
    }

    /// The distance and top speed of 20 s due north at 10 m/s, armed, with
    /// the positions arriving at these times (seconds). `vx`: the speed the
    /// vehicle says it has, cm/s.
    fn flown(times: impl Iterator<Item = f64>, vx: i16) -> (f64, f64) {
        let mut d = Vec::new();
        frame(&mut d, T0, 1, 1, hb(true, 5));
        for (i, at) in times.enumerate() {
            let t = T0 + (at * 1e6) as u64;
            // 0.05 s of flight between two positions: 0.5 m.
            let north = i as f64 * 0.5;
            frame(
                &mut d,
                t,
                1,
                1,
                MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                    lat: 600_000_000 + (north / 111_195.0 * 1e7) as i32,
                    lon: 100_000_000,
                    vx,
                    ..Default::default()
                }),
            );
        }
        let log = ReviewLog::from_bytes(PathBuf::from("flight.tlog"), d).unwrap();
        let s = &log.info().stats;
        (s.distance_m, s.max_speed_ms)
    }

    #[test]
    fn speed_and_distance_at_any_message_rate() {
        // 20 positions a second.
        let (dist, speed) = flown((0..400).map(|i| f64::from(i) * 0.05), 0);
        assert!((dist - 199.0).abs() < 1.5, "{dist}");
        assert!((speed - 10.0).abs() < 0.5, "{speed}");
        // The same flight, delivered four at a time a millisecond apart.
        let (dist, speed) = flown(
            (0..400).map(|i| f64::from(i / 4) * 0.2 + f64::from(i % 4) * 0.001),
            0,
        );
        assert!((dist - 199.0).abs() < 2.5, "{dist}");
        assert!((speed - 10.0).abs() < 0.5, "{speed}");
        // Four and eight at a time, so the arrival times say nothing about
        // the speed: the vehicle's own number counts.
        let (dist, speed) = flown(
            (0..400).map(|i| {
                let (round, n) = (i / 12, i % 12);
                let (sent, k) = if n < 4 { (3, n) } else { (11, n - 4) };
                f64::from(round * 12 + sent) * 0.05 + f64::from(k) * 0.001
            }),
            1000,
        );
        assert!((dist - 199.0).abs() < 5.0, "{dist}");
        assert!((speed - 10.0).abs() < 0.01, "{speed}");
    }

    /// Recorded from power-on: ArduPlane reports a position that wanders off
    /// from 0°, 0° until the GPS has its first fix, and jumps to the real one.
    #[test]
    fn only_a_jump_while_armed_is_a_gps_glitch() {
        // The GPS check for 60 s, armed for `armed` and near 0°, 0° for `far` (tenths of a second).
        let gps = |armed: std::ops::Range<u64>, far: std::ops::Range<u64>| {
            let mut d = Vec::new();
            for i in 0..600u64 {
                let t = T0 + 1000 + i * 100_000;
                frame(&mut d, t, 1, 1, hb(armed.contains(&i), 5));
                let (lat, lon) = if far.contains(&i) {
                    (1638 + i as i32, -562)
                } else {
                    (600_000_000 + i as i32 * 100, 100_000_000)
                };
                frame(
                    &mut d,
                    t,
                    1,
                    1,
                    MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                        lat,
                        lon,
                        ..Default::default()
                    }),
                );
                frame(
                    &mut d,
                    t,
                    1,
                    1,
                    MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
                        fix_type: GpsFixType::GPS_FIX_TYPE_3D_FIX,
                        eph: 80,
                        satellites_visible: 14,
                        ..Default::default()
                    }),
                );
            }
            let log = ReviewLog::from_bytes(PathBuf::from("cold.tlog"), d).unwrap();
            let r = analysis::analyze(&log);
            r.checks.into_iter().find(|c| c.id == "gps").unwrap()
        };
        use analysis::Status;
        // The first fix before arming, a jump after the landing, and the first fix of a log that never armed.
        for (armed, far) in [(200..500, 0..90), (200..500, 520..530), (0..0, 0..90)] {
            let c = gps(armed, far);
            assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
        }
        // Away and back in flight.
        let c = gps(200..500, 300..310);
        assert_eq!((c.status, c.reason), (Status::Warn, "glitch"), "{c:?}");
        assert_eq!(c.values["count"], 2);
        assert!((c.t.unwrap() - 30.0).abs() < 0.2, "{c:?}");
        // Right when it armed.
        let c = gps(200..500, 0..200);
        assert_eq!((c.status, c.reason), (Status::Warn, "glitch"), "{c:?}");
    }

    #[test]
    fn battery_ekf_and_motors_are_checked_in_a_tlog() {
        // 40 s armed with a 4S pack that sags to `mv`, an EKF ratio and motor 1
        // at `pwm` on output 2; `functions` says whether the outputs are known.
        let report = |mv: u16, ratio: f32, pwm: u16, functions: bool, heli: bool| {
            let mut d = Vec::new();
            for n in 2..=(if heli { 6 } else { 5 }) {
                let mut id = [0u8; 16];
                // The last one says it is a helicopter.
                let name = match n {
                    6 => "H_RSC_MODE".to_string(),
                    _ => format!("SERVO{n}_FUNCTION"),
                };
                id[..name.len()].copy_from_slice(name.as_bytes());
                if functions {
                    frame(
                        &mut d,
                        T0,
                        1,
                        1,
                        MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                            param_value: 31.0 + n as f32,
                            param_id: id.into(),
                            param_type: MavParamType::MAV_PARAM_TYPE_INT16,
                            param_count: 4,
                            param_index: n - 2,
                        }),
                    );
                }
            }
            for i in 0..80u64 {
                let t = T0 + 1000 + i * 500_000;
                frame(&mut d, t, 1, 1, hb(true, 5));
                let voltage_battery = match i {
                    0 => u16::MAX, // not measured yet
                    1..40 => 16_400,
                    _ => mv,
                };
                frame(
                    &mut d,
                    t,
                    1,
                    1,
                    MavMessage::SYS_STATUS(SYS_STATUS_DATA {
                        voltage_battery,
                        ..Default::default()
                    }),
                );
                frame(
                    &mut d,
                    t,
                    1,
                    1,
                    MavMessage::EKF_STATUS_REPORT(EKF_STATUS_REPORT_DATA {
                        velocity_variance: 0.1,
                        airspeed_variance: ratio,
                        ..Default::default()
                    }),
                );
                for port in 0..2 {
                    // Outputs 17 and up (port 1) are not the motors.
                    let v = |x: u16| if port == 0 { x } else { 1950 };
                    frame(
                        &mut d,
                        t,
                        1,
                        1,
                        MavMessage::SERVO_OUTPUT_RAW(SERVO_OUTPUT_RAW_DATA {
                            port,
                            servo1_raw: v(1950), // not a motor
                            servo2_raw: v(pwm),
                            servo3_raw: v(1500),
                            servo4_raw: v(1500),
                            servo5_raw: v(1500),
                            ..Default::default()
                        }),
                    );
                }
            }
            let log = ReviewLog::from_bytes(PathBuf::from("flight.tlog"), d).unwrap();
            // The Motors graph goes by the same parameters.
            let known: &[usize] = if functions && !heli {
                &[2, 3, 4, 5]
            } else {
                &[]
            };
            assert_eq!(log.info().motors, known);
            let r = analysis::analyze(&log);
            move |id: &str| r.checks.iter().find(|c| c.id == id).unwrap().clone()
        };
        use analysis::Status;

        let get = report(15_200, 0.2, 1510, true, false);
        for id in ["battery", "ekf", "motors"] {
            assert_eq!(get(id).status, Status::Pass, "{:?}", get(id));
        }
        assert_eq!(get("battery").values["cells"], 4);
        assert_eq!(get("battery").values["min"], 15.2);

        let get = report(13_000, 1.2, 1950, true, false);
        assert_eq!(get("battery").status, Status::Fail);
        assert_eq!(get("battery").values["perCell"], 3.25);
        assert_eq!(get("ekf").reason, "rejected");
        assert_eq!(get("ekf").values["which"], "airspeed_variance");
        assert_eq!(get("motors").reason, "saturated");
        assert_eq!(get("motors").values["motor"], 1);

        // Not known which outputs are motors: no guess.
        let get = report(15_200, 0.2, 1950, false, false);
        assert_eq!(get("motors").status, Status::Na);
        // A helicopter's servos aren't motors.
        let get = report(15_200, 0.2, 1950, true, true);
        assert_eq!(get("motors").reason, "notMulti");
    }

    #[test]
    fn summary_of_a_tlog() {
        let dir = std::env::temp_dir().join(format!("mavcraft-sum-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("f.tlog");
        std::fs::write(&p, sample()).unwrap();
        let s = super::super::summary(&p).unwrap();
        assert_eq!(s.format, Format::Tlog);
        assert!((s.flight_s - 40.0).abs() < 0.1);
        assert!(!s.track.is_empty() && s.track.len() <= 151);
        assert_eq!(s.report, analysis::Status::Warn);
        assert_eq!(s.worst, Some("vibration"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn nan_fields_numbers_and_banners() {
        // A field that starts NaN is still listed and graphed later.
        let mut d = Vec::new();
        frame(&mut d, T0, 1, 1, hb(false, 0));
        let mut warn = [0u8; 50];
        warn[..23].copy_from_slice(b"PreArm: Voltage too low");
        frame(
            &mut d,
            T0 + 10,
            1,
            1,
            MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                severity: MavSeverity::MAV_SEVERITY_CRITICAL,
                text: warn.into(),
                ..Default::default()
            }),
        );
        for (i, v) in [f32::NAN, 2.5].into_iter().enumerate() {
            frame(
                &mut d,
                T0 + 100 + i as u64 * 100_000,
                1,
                1,
                MavMessage::ATTITUDE(ATTITUDE_DATA {
                    rollspeed: v,
                    ..Default::default()
                }),
            );
        }
        let log = ReviewLog::from_bytes(PathBuf::from("n.tlog"), d).unwrap();
        let c = log.column("ATTITUDE", "rollspeed").unwrap();
        assert!(c.v[0].is_nan());
        assert_eq!(c.v[1], 2.5);
        // A warning with " V" in it is not the firmware banner.
        assert_eq!(log.info().firmware, "ArduPilot");
    }

    #[test]
    fn px4_integer_params_are_decoded() {
        let mut d = Vec::new();
        frame(
            &mut d,
            T0,
            1,
            1,
            MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                mavtype: MavType::MAV_TYPE_QUADROTOR,
                autopilot: MavAutopilot::MAV_AUTOPILOT_PX4,
                ..Default::default()
            }),
        );
        let mut id = [0u8; 16];
        id[..8].copy_from_slice(b"MAV_TYPE");
        frame(
            &mut d,
            T0 + 10,
            1,
            1,
            MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                param_value: f32::from_le_bytes(2i32.to_le_bytes()),
                param_id: id.into(),
                param_type: MavParamType::MAV_PARAM_TYPE_INT32,
                param_count: 1,
                param_index: 0,
            }),
        );
        let log = ReviewLog::from_bytes(PathBuf::from("p.tlog"), d).unwrap();
        assert_eq!(log.param("MAV_TYPE"), Some(2.0));
    }

    #[test]
    fn not_a_tlog() {
        assert!(!super::looks_like(b"hello world, not a tlog at all"));
        assert!(super::looks_like(&sample()));
    }
}
