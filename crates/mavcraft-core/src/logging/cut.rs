//! Save part of a log as a smaller log that still opens like a whole one, to
//! share the minute that matters instead of an hour of flying.
//!
//! A log says once, at its start, what everything after it depends on. Cut
//! from the middle, those would be gone, so the part gets them again, with
//! the time of its own first moment:
//!
//! `.bin` (DataFlash): every format (FMT, units, multipliers), the value each
//! parameter had when the part starts (the start-up dump with the changes up
//! to then), the firmware version and the start-up texts, the mission, fence
//! and rally points, the origin and home, and the flight mode and arming
//! state the part starts in.
//!
//! `.tlog`: the last heartbeat of each sender (vehicle type, mode, armed),
//! the value each parameter had, the firmware version and banner, the
//! mission, fence and rally items as last sent, home and the origin.
//!
//! Everything logged inside the part stays as it is, byte for byte, so the
//! times in it are the original log's. The result is a log in its own right:
//! [`super::anon`] hides its location like any other.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use mavlink::dialects::ardupilotmega::MavMessage;
use serde::Serialize;

use super::anon::{self, AnonReport};
use super::live::is_banner;
use super::tlog::{FrameRef, Tlog};
use crate::review::dataflash::{self, DataFlash, Fmt};
use crate::review::tlog as review_tlog;
use crate::Error;

/// A part cut from a log.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Cut {
    pub bytes: Vec<u8>,
    /// Messages logged inside the part.
    pub kept: u64,
    /// Messages from before it that the part starts with.
    pub carried: u64,
}

/// What saving a part did.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CutReport {
    pub path: String,
    pub bytes: u64,
    /// Messages logged inside the part.
    pub kept: u64,
    /// Messages from before it that the part starts with.
    pub carried: u64,
    /// Set when the location was hidden too.
    pub anon: Option<AnonReport>,
}

/// The part of a `.bin` or `.tlog` between `from_s` and `to_s`, in seconds
/// from the log's first message, as Log review counts them.
pub fn cut_log(data: Vec<u8>, from_s: f64, to_s: f64) -> Result<Cut, Error> {
    if !(from_s.is_finite() && to_s.is_finite()) || to_s <= from_s {
        return Err(Error::BadFile("the part has no length".into()));
    }
    let from_us = (from_s.max(0.0) * 1e6).round() as u64;
    let to_us = (to_s.max(0.0) * 1e6).round() as u64;
    let cut = if dataflash::looks_like(&data) {
        cut_bin(&data, from_us, to_us)?
    } else if review_tlog::looks_like(&data) {
        cut_tlog(data, from_us, to_us)?
    } else {
        return Err(Error::BadFile("only .tlog and .bin logs".into()));
    };
    if cut.kept == 0 {
        return Err(Error::BadFile("nothing was logged in that part".into()));
    }
    Ok(cut)
}

/// Cut `[from_s, to_s]` out of `src` into `dst`, with the location hidden
/// when asked ([`super::anon`]).
pub fn cut_file(
    src: &Path,
    dst: &Path,
    from_s: f64,
    to_s: f64,
    hide_location: bool,
) -> Result<CutReport, Error> {
    let same = |a: &Path, b: &Path| match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    };
    if same(src, dst) {
        return Err(Error::BadFile("the part can't replace its own log".into()));
    }
    let data = std::fs::read(src).map_err(|e| Error::Io(format!("{}: {e}", src.display())))?;
    let cut = cut_log(data, from_s, to_s)?;
    let (bytes, anon) = if hide_location {
        let (b, r) = if dataflash::looks_like(&cut.bytes) {
            anon::bin_bytes(&cut.bytes)?
        } else {
            anon::tlog_bytes(cut.bytes)?
        };
        (b, Some(r))
    } else {
        (cut.bytes, None)
    };
    std::fs::write(dst, &bytes).map_err(|e| Error::Io(format!("{}: {e}", dst.display())))?;
    Ok(CutReport {
        path: dst.to_string_lossy().into_owned(),
        bytes: bytes.len() as u64,
        kept: cut.kept,
        carried: cut.carried,
        anon,
    })
}

// ------------------------------------------------------------- DataFlash

/// What a message from before the part is kept by.
enum Carry {
    /// Every one: units, multipliers, the firmware version.
    All,
    /// The last one: the flight mode, the arming state.
    Last,
    /// The last one for each value of a column: a parameter's name, a
    /// mission item's number.
    LastBy(&'static str),
    /// Only those from the log's own start-up.
    StartUp,
    /// The last arming or disarming event (logs from before ARM existed).
    ArmEvent,
}

fn carry_rule(name: &str) -> Option<Carry> {
    Some(match name {
        "UNIT" | "MULT" | "FMTU" | "VER" => Carry::All,
        "PARM" => Carry::LastBy("Name"),
        "MSG" => Carry::StartUp,
        "MODE" | "ARM" => Carry::Last,
        "ORGN" => Carry::LastBy("Type"),
        "CMD" => Carry::LastBy("CNum"),
        "RALY" | "FNCE" => Carry::LastBy("Seq"),
        "EV" => Carry::ArmEvent,
        _ => return None,
    })
}

/// The list a `New ...` message starts afresh: ArduPilot writes one, then
/// every item, each time a list is uploaded in flight.
fn new_list(text: &str) -> Option<&'static str> {
    Some(match text.trim() {
        "New mission" => "CMD",
        "New rally" => "RALY",
        "New fence" => "FNCE",
        _ => return None,
    })
}

/// A message's time in µs, as logged.
fn bin_time(f: &Fmt, payload: &[u8]) -> Option<u64> {
    let (ti, ms) = f.time?;
    let t = dataflash::num(&payload[f.offsets[ti]..], f.format[ti]);
    Some(t as u64 * if ms { 1000 } else { 1 })
}

/// Write `us` into a message's time column.
fn set_bin_time(f: &Fmt, payload: &mut [u8], us: u64) {
    let Some((ti, ms)) = f.time else { return };
    let v = if ms { us / 1000 } else { us };
    let o = f.offsets[ti];
    match f.format[ti] {
        b'Q' | b'q' => payload[o..o + 8].copy_from_slice(&v.to_le_bytes()),
        b'I' | b'i' => payload[o..o + 4].copy_from_slice(&(v as u32).to_le_bytes()),
        _ => {}
    }
}

fn cut_bin(data: &[u8], from_us: u64, to_us: u64) -> Result<Cut, Error> {
    let df = DataFlash::index(data).map_err(|e| Error::BadFile(e.to_string()))?;
    let t0 = df.start_us.saturating_add(from_us);
    let t1 = df.start_us.saturating_add(to_us);
    // Every message in file order: (payload offset, type).
    let mut all: Vec<(u32, u8)> = Vec::new();
    for (typ, offs) in df.by_type.iter().enumerate() {
        all.extend(offs.iter().map(|&o| (o, typ as u8)));
    }
    all.sort_unstable_by_key(|m| m.0);
    let payload = |o: u32, f: &Fmt| &data[o as usize..o as usize + f.len - 3];

    // The start-up dump ends with the last parameter seen for the first time.
    let parm = df.fmts.iter().flatten().find(|f| f.name == "PARM");
    let mut dump_end = df.start_us;
    if let Some(f) = parm {
        let mut seen = std::collections::HashSet::new();
        for &(o, typ) in &all {
            if df.fmts[typ as usize].as_ref().map(|x| x.name.as_str()) != Some("PARM") {
                continue;
            }
            let p = payload(o, f);
            if let (Some(t), Some(name)) = (bin_time(f, p), DataFlash::get_text(f, p, "Name")) {
                if seen.insert(name) {
                    dump_end = dump_end.max(t);
                }
            }
        }
    }
    let start_up_until = dump_end.saturating_add(2_000_000);

    // Which messages from before the part to keep: index into `all`.
    let mut carried: Vec<usize> = Vec::new();
    let mut last: HashMap<u8, usize> = HashMap::new();
    let mut last_by: HashMap<(u8, Vec<u8>), usize> = HashMap::new();
    let mut arm_event: Option<usize> = None;
    // A message without a time of its own is as old as the one before it.
    let mut prev_t = df.start_us;
    let mut body: Vec<usize> = Vec::new();
    for (i, &(o, typ)) in all.iter().enumerate() {
        let Some(f) = df.fmts[typ as usize].as_ref() else {
            continue;
        };
        let p = payload(o, f);
        let t = bin_time(f, p).filter(|&t| t > 0).unwrap_or(prev_t);
        prev_t = t;
        if t > t1 {
            continue;
        }
        if t >= t0 {
            body.push(i);
            continue;
        }
        if f.name == "MSG" {
            // A shorter mission must not keep the last items of the one before.
            if let Some(list) = DataFlash::get_text(f, p, "Message").and_then(|m| new_list(&m)) {
                last_by.retain(|(typ, _), _| {
                    let f = df.fmts[*typ as usize].as_ref();
                    f.is_none_or(|f| f.name != list)
                });
            }
        }
        match carry_rule(&f.name) {
            Some(Carry::All) => carried.push(i),
            Some(Carry::Last) => {
                last.insert(typ, i);
            }
            Some(Carry::LastBy(col)) => {
                let Some(ci) = f.columns.iter().position(|c| c == col) else {
                    continue;
                };
                let end = f.offsets.get(ci + 1).copied().unwrap_or(f.len - 3);
                last_by.insert((typ, p[f.offsets[ci]..end].to_vec()), i);
            }
            Some(Carry::StartUp) if t <= start_up_until => carried.push(i),
            Some(Carry::ArmEvent) => {
                if matches!(DataFlash::get(f, p, "Id").map(|v| v as u32), Some(10 | 11)) {
                    arm_event = Some(i);
                }
            }
            _ => {}
        }
    }
    carried.extend(last.into_values());
    carried.extend(last_by.into_values());
    carried.extend(arm_event);
    carried.sort_unstable();

    let mut out = Vec::with_capacity(body.len() * 48 + carried.len() * 32 + 8192);
    for &at in &df.fmt_at {
        out.extend_from_slice(&data[at as usize..at as usize + dataflash::FMT_LEN]);
    }
    for &i in &carried {
        let (o, typ) = all[i];
        let Some(f) = df.fmts[typ as usize].as_ref() else {
            continue;
        };
        let at = out.len();
        out.extend_from_slice(&data[o as usize - 3..o as usize + f.len - 3]);
        // As of the part's first moment, or the part would start when the
        // whole log did.
        set_bin_time(f, &mut out[at + 3..], t0);
    }
    for &i in &body {
        let (o, typ) = all[i];
        if let Some(f) = df.fmts[typ as usize].as_ref() {
            out.extend_from_slice(&data[o as usize - 3..o as usize + f.len - 3]);
        }
    }
    Ok(Cut {
        bytes: out,
        kept: body.len() as u64,
        carried: carried.len() as u64,
    })
}

// ------------------------------------------------------------------ tlog

const HEARTBEAT: u32 = 0;
const PARAM_VALUE: u32 = 22;
const MISSION_ITEM: u32 = 39;
const MISSION_COUNT: u32 = 44;
const MISSION_CLEAR_ALL: u32 = 45;
const GPS_GLOBAL_ORIGIN: u32 = 49;
const MISSION_ITEM_INT: u32 = 73;
const AUTOPILOT_VERSION: u32 = 148;
const FENCE_POINT: u32 = 160;
const RALLY_POINT: u32 = 175;
const HOME_POSITION: u32 = 242;
const STATUSTEXT: u32 = 253;

/// What a carried frame replaces: its sender, message and, within the
/// message, which one it is (a parameter's name, a mission item's type and
/// number).
type FrameKey = (u8, u8, u32, Vec<u8>);

fn cut_tlog(data: Vec<u8>, from_us: u64, to_us: u64) -> Result<Cut, Error> {
    let log = Tlog::from_bytes(data);
    if log.frames.is_empty() {
        return Err(Error::BadFile("no MAVLink frames".into()));
    }
    let t0 = log.start_us().saturating_add(from_us);
    let t1 = log.start_us().saturating_add(to_us);
    let first = log.index_at(t0);
    // A telemetry log's frames can be a little out of time order: never an
    // end before the start.
    let end = log.frames.partition_point(|f| f.t_us <= t1).max(first);

    // The last of each from before the part, by what it replaces.
    let mut carried: BTreeMap<FrameKey, usize> = BTreeMap::new();
    for (i, f) in log.frames[..first].iter().enumerate() {
        if !matches!(
            f.msgid,
            HEARTBEAT
                | PARAM_VALUE
                | MISSION_ITEM
                | MISSION_COUNT
                | MISSION_CLEAR_ALL
                | GPS_GLOBAL_ORIGIN
                | MISSION_ITEM_INT
                | AUTOPILOT_VERSION
                | FENCE_POINT
                | RALLY_POINT
                | HOME_POSITION
                | STATUSTEXT
        ) {
            continue;
        }
        let Some((_, msg)) = log.decode(f) else {
            continue;
        };
        let key = |id: u32, part: Vec<u8>| (f.sysid, f.compid, id, part);
        // Both kinds of mission item fill the same list.
        let item = |kind: u8, seq: u16| {
            let mut k = vec![kind];
            k.extend(seq.to_le_bytes());
            key(MISSION_ITEM_INT, k)
        };
        // A new list, or none: the items sent before are gone.
        let drop_items =
            |carried: &mut BTreeMap<FrameKey, usize>, sender: Option<(u8, u8)>, kind: u8| {
                carried.retain(|k, _| {
                    !(k.2 == MISSION_ITEM_INT
                        && k.3.first() == Some(&kind)
                        && sender.is_none_or(|s| (k.0, k.1) == s))
                });
            };
        let k = match msg {
            MavMessage::HEARTBEAT(_) | MavMessage::AUTOPILOT_VERSION(_) => key(f.msgid, vec![]),
            MavMessage::HOME_POSITION(_) | MavMessage::GPS_GLOBAL_ORIGIN(_) => key(f.msgid, vec![]),
            MavMessage::PARAM_VALUE(p) => key(PARAM_VALUE, p.param_id.to_vec()),
            MavMessage::STATUSTEXT(s) => {
                let text = s.text.to_str().unwrap_or("").to_string();
                if !is_banner(&text) {
                    continue;
                }
                key(STATUSTEXT, text.into_bytes())
            }
            MavMessage::MISSION_COUNT(c) => {
                let kind = c.mission_type as u8;
                drop_items(&mut carried, Some((f.sysid, f.compid)), kind);
                key(MISSION_COUNT, vec![kind])
            }
            MavMessage::MISSION_CLEAR_ALL(c) => {
                let kind = c.mission_type as u8;
                drop_items(&mut carried, None, kind);
                carried.retain(|k, _| !(k.2 == MISSION_COUNT && k.3 == [kind]));
                continue;
            }
            MavMessage::MISSION_ITEM_INT(m) => item(m.mission_type as u8, m.seq),
            MavMessage::MISSION_ITEM(m) => item(m.mission_type as u8, m.seq),
            MavMessage::FENCE_POINT(p) => key(FENCE_POINT, vec![p.idx]),
            MavMessage::RALLY_POINT(p) => key(RALLY_POINT, vec![p.idx]),
            _ => continue,
        };
        carried.insert(k, i);
    }
    let mut carried: Vec<usize> = carried.into_values().collect();
    carried.sort_unstable();

    let mut out = Vec::with_capacity((end - first) * 48 + carried.len() * 48);
    let mut put = |t_us: u64, f: &FrameRef| {
        out.extend_from_slice(&t_us.to_be_bytes());
        out.extend_from_slice(log.raw(f));
    };
    for &i in &carried {
        put(t0, &log.frames[i]);
    }
    // By the log's one timeline: a clock set while recording moved the
    // frames before it, and the part is written as they were read.
    for f in &log.frames[first..end] {
        put(f.t_us, f);
    }
    Ok(Cut {
        bytes: out,
        kept: (end - first) as u64,
        carried: carried.len() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logging::tlog::encode;
    use crate::review::ReviewLog;
    use mavlink::dialects::ardupilotmega::*;
    use mavlink::MavHeader;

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

    fn param(name: &str, v: f32) -> MavMessage {
        let mut id = [0u8; 16];
        id[..name.len()].copy_from_slice(name.as_bytes());
        MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
            param_value: v,
            param_id: id.into(),
            param_type: MavParamType::MAV_PARAM_TYPE_REAL32,
            param_count: 2,
            param_index: 0,
        })
    }

    fn item(seq: u16, lat: i32) -> MavMessage {
        MavMessage::MISSION_ITEM_INT(MISSION_ITEM_INT_DATA {
            seq,
            x: lat,
            y: 100_000_000,
            frame: MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
            command: MavCmd::MAV_CMD_NAV_WAYPOINT,
            ..Default::default()
        })
    }

    fn count(n: u16) -> MavMessage {
        MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
            count: n,
            ..Default::default()
        })
    }

    /// 60 s of a copter at 10 Hz: armed in LOITER from 10 s to 50 s, a
    /// mission sent at 2 s and a shorter one at 5 s, a parameter changed at
    /// 20 s and at 40 s.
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
        frame(&mut d, T0 + 10, 1, 1, param("RTL_ALT", 1500.0));
        frame(&mut d, T0 + 20, 1, 1, param("WPNAV_SPEED", 500.0));
        for i in 0..600u64 {
            let t = T0 + 1000 + i * 100_000;
            let armed = (100..500).contains(&i);
            match i {
                20 => {
                    frame(&mut d, t, 255, 190, count(3));
                    for s in 0..3 {
                        frame(&mut d, t, 255, 190, item(s, 600_000_000 + i32::from(s)));
                    }
                }
                50 => {
                    frame(&mut d, t, 255, 190, count(2));
                    for s in 0..2 {
                        frame(&mut d, t, 255, 190, item(s, 600_100_000 + i32::from(s)));
                    }
                }
                200 => frame(&mut d, t, 1, 1, param("WPNAV_SPEED", 800.0)),
                400 => frame(&mut d, t, 1, 1, param("WPNAV_SPEED", 900.0)),
                _ => {}
            }
            if i % 10 == 0 {
                frame(
                    &mut d,
                    t,
                    1,
                    1,
                    MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                        custom_mode: if armed { 5 } else { 0 },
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
                    }),
                );
            }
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
        }
        d
    }

    fn open(bytes: Vec<u8>) -> ReviewLog {
        ReviewLog::from_bytes("part.tlog".into(), bytes).unwrap()
    }

    #[test]
    fn a_part_of_a_tlog_opens_like_a_whole_one() {
        let whole = sample();
        let cut = cut_log(whole.clone(), 30.0, 45.0).unwrap();
        assert!(cut.bytes.len() < whole.len() / 3);
        let part = open(cut.bytes.clone());
        let info = part.info();
        assert!((info.duration_s - 15.0).abs() < 0.2, "{}", info.duration_s);
        assert_eq!(info.firmware, "ArduCopter V4.6.2 (abc)");
        assert_eq!(info.start_utc_us, Some(T0 + 30_000_000));
        // Armed in LOITER from its first moment.
        assert_eq!(info.modes[0].name, "LOITER");
        assert_eq!(info.armed, vec![[0.0, info.duration_s]]);
        // The value the parameter had by then, and the change inside.
        assert_eq!(part.param("RTL_ALT"), Some(1500.0));
        let c = part.param_changes();
        assert_eq!(c.len(), 1);
        assert_eq!((c[0].from, c[0].to), (800.0, 900.0));
        assert!((c[0].t - 10.0).abs() < 0.2, "{}", c[0].t);
        // The mission as last sent: two items, none of the three before.
        let log = Tlog::from_bytes(cut.bytes.clone());
        let items: Vec<(u16, i32)> = log
            .frames
            .iter()
            .filter_map(|f| match log.decode(f)?.1 {
                MavMessage::MISSION_ITEM_INT(m) => Some((m.seq, m.x)),
                _ => None,
            })
            .collect();
        assert_eq!(items, [(0, 600_100_000), (1, 600_100_001)]);
        // Positions only from the part.
        let tr = part.track();
        assert!((tr.len() as i64 - 150).abs() <= 2, "{}", tr.len());
        assert!((tr.lat[0] - 60.003).abs() < 1e-4, "{}", tr.lat[0]);
        // Its location hidden like any log's.
        let (anon, report) = anon::tlog_bytes(cut.bytes).unwrap();
        assert!(report.moved >= 150);
        let moved = open(anon);
        assert!((moved.track().lat[0] - 1.0).abs() < 1e-4);
        assert_eq!(moved.info().modes[0].name, "LOITER");
    }

    /// A telemetry log whose clock stepped back keeps frames out of time
    /// order; a short part of it is cut or refused, never a crash.
    #[test]
    fn a_tlog_whose_times_step_back() {
        let mut d = Vec::new();
        for i in 0..200u64 {
            // Every seventh frame is stamped three seconds early.
            let back = if i % 7 == 6 { 3_000_000 } else { 0 };
            let t = T0 + 5_000_000 + i * 100_000 - back;
            frame(&mut d, t, 1, 1, param("RTL_ALT", i as f32));
        }
        for i in 0..250 {
            let a = f64::from(i) * 0.1;
            if let Ok(cut) = cut_log(d.clone(), a, a + 0.05) {
                assert!(!Tlog::from_bytes(cut.bytes).frames.is_empty());
            }
        }
    }

    #[test]
    fn other_files_and_empty_parts_are_refused() {
        assert!(cut_log(b"not a log at all, just some text".to_vec(), 0.0, 10.0).is_err());
        assert!(cut_log(sample(), 20.0, 10.0).is_err());
        assert!(cut_log(sample(), 100.0, 200.0).is_err());
        assert!(cut_log(sample(), f64::NAN, 10.0).is_err());
    }
}
