//! iNav waypoint missions as MAVLink mission items, and back.
//!
//! Everything here follows iNav's own sources (tag 9.1.0): the MSP messages
//! in `fc/fc_msp.c` (MSP_WP_GETINFO, MSP_WP, MSP_SET_WP,
//! MSP_WP_MISSION_SAVE), how the navigation code reads each waypoint in
//! `navigation/navigation.c`, and `docs/Navigation.md`.
//!
//! The plan keeps ArduPilot's layout: item 0 is home (iNav's waypoint 0),
//! then the mission. iNav waypoint actions map to MAVLink commands:
//!
//! | iNav            | MAVLink                       | iNav parameters                     |
//! |-----------------|-------------------------------|-------------------------------------|
//! | WAYPOINT (1)    | NAV_WAYPOINT (16)             | p1 speed (cm/s)                     |
//! | HOLD_TIME (3)   | NAV_LOITER_TIME (19)          | p1 seconds → param1, p2 speed       |
//! | RTH (4)         | NAV_RETURN_TO_LAUNCH (20)     | p1 > 0 lands → param1 (1 = land)    |
//! | SET_POI (5)     | DO_SET_ROI_LOCATION (195)     | position                            |
//! | JUMP (6)        | DO_JUMP (177)                 | p1 target → param1, p2 repeat       |
//! | SET_HEAD (7)    | CONDITION_YAW (115)           | p1 heading 0-359 → param1           |
//! | SET_HEAD -1     | DO_SET_ROI_NONE (197)         | ends SET_HEAD and SET_POI           |
//! | LAND (8)        | NAV_LAND (21)                 | p1 speed, p2 ground elevation (m) → param3 |
//!
//! Two of those use a MAVLink parameter the common definition leaves empty:
//! RETURN_TO_LAUNCH param1 (iNav's "land at home") and NAV_LAND param3
//! (iNav's ground elevation). Other autopilots ignore them.
//!
//! iNav sets a speed per waypoint (cm/s; it applies only from 50 cm/s up to
//! nav_max_auto_speed). MAVLink changes speed with DO_CHANGE_SPEED, which
//! lasts until the next one. So a download puts a DO_CHANGE_SPEED before each
//! waypoint whose speed differs from the one before it (speed -2 = back to
//! the default), and an upload gives each waypoint the speed in effect when
//! the list is read top to bottom.
//!
//! Altitude: p3 bit 0 clear is relative to home (frame 3), set is above mean
//! sea level (frame 0). The other p3 bits are user actions for the logic
//! conditions, which MAVLink can't carry.

use crate::mission::{cmd, MissionItem, FRAME_GLOBAL, FRAME_GLOBAL_RELATIVE_ALT, FRAME_MISSION};

use super::decode::Waypoint;

/// iNav `navWaypointActions_e`.
pub mod action {
    pub const WAYPOINT: u8 = 1;
    pub const HOLD_TIME: u8 = 3;
    pub const RTH: u8 = 4;
    pub const SET_POI: u8 = 5;
    pub const JUMP: u8 = 6;
    pub const SET_HEAD: u8 = 7;
    pub const LAND: u8 = 8;
}

/// `NAV_WP_FLAG_LAST`: the last waypoint of a mission.
pub const FLAG_LAST: u8 = 0xA5;
/// p3 bit 0: altitude above mean sea level, not relative to home.
pub const P3_ALT_AMSL: u16 = 1;

const CONDITION_YAW: u16 = 115;
const DO_JUMP: u16 = 177;
const DO_SET_ROI_LOCATION: u16 = 195;
const DO_SET_ROI_NONE: u16 = 197;
const FRAME_GLOBAL_INT: u8 = 5;
const FRAME_GLOBAL_RELATIVE_ALT_INT: u8 = 6;

/// The MAVLink commands an iNav mission can hold.
pub const COMMANDS: [u16; 9] = [
    cmd::NAV_WAYPOINT,
    cmd::NAV_LOITER_TIME,
    cmd::NAV_RETURN_TO_LAUNCH,
    cmd::NAV_LAND,
    DO_SET_ROI_LOCATION,
    DO_SET_ROI_NONE,
    DO_JUMP,
    CONDITION_YAW,
    cmd::DO_CHANGE_SPEED,
];

/// What this board can do with a waypoint speed. iNav uses per-waypoint
/// speed on multirotors only (`getActiveSpeed`, navigation.c: "Currently
/// only applicable for multicopter"), and only from 50 cm/s up to
/// nav_max_auto_speed, which caps anything faster.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub multirotor: bool,
    /// nav_max_auto_speed in cm/s, when read from the board.
    pub max_speed: Option<i16>,
}

/// The lowest per-waypoint speed iNav uses (cm/s); below it flies the default.
pub const MIN_WP_SPEED: i16 = 50;

impl Default for Limits {
    fn default() -> Self {
        Limits {
            multirotor: true,
            max_speed: None,
        }
    }
}

/// Why a plan can't go to the board, and which MISSION_ACK result says so.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    /// The plan item it is about (MAVLink seq), if one.
    pub seq: Option<u16>,
    pub kind: RefusalKind,
    pub why: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefusalKind {
    Unsupported,
    Frame,
    /// Parameter 1-4.
    Param(u8),
    Sequence,
    Other,
}

fn refuse(seq: u16, kind: RefusalKind, why: impl Into<String>) -> Refusal {
    Refusal {
        seq: Some(seq),
        kind,
        why: why.into(),
    }
}

fn name(command: u16) -> String {
    use mavlink::dialects::ardupilotmega::MavCmd;
    use num_traits::FromPrimitive;
    match MavCmd::from_u16(command) {
        Some(c) => format!("{c:?}").trim_start_matches("MAV_CMD_").to_string(),
        None => format!("command {command}"),
    }
}

fn unset(v: f32) -> bool {
    v.is_nan() || v == 0.0
}

/// Which of params 1-4 iNav uses for each command (the rest must be 0 or
/// unset: iNav would silently ignore them).
fn used_params(command: u16) -> [bool; 4] {
    match command {
        cmd::NAV_LOITER_TIME => [true, false, false, false],
        cmd::NAV_RETURN_TO_LAUNCH => [true, false, false, false],
        cmd::NAV_LAND => [false, false, true, false],
        DO_JUMP => [true, true, false, false],
        CONDITION_YAW => [true, false, false, false],
        // Speed type (any: iNav has one speed) and speed. Throttle and the
        // "relative" flag are checked separately.
        cmd::DO_CHANGE_SPEED => [true, true, true, true],
        _ => [false; 4],
    }
}

fn has_position_cmd(command: u16) -> bool {
    matches!(
        command,
        cmd::NAV_WAYPOINT | cmd::NAV_LOITER_TIME | cmd::NAV_LAND | DO_SET_ROI_LOCATION
    )
}

fn whole(v: f32, lo: f32, hi: f32) -> Option<i16> {
    (v.is_finite() && v.fract() == 0.0 && v >= lo && v <= hi).then_some(v as i16)
}

/// Check one plan item on its own, as it arrives. Item 0 (home) is the
/// board's own and is never checked.
pub fn check_item(it: &MissionItem) -> Result<(), Refusal> {
    let seq = it.seq;
    if seq == 0 {
        return Ok(());
    }
    if !COMMANDS.contains(&it.command) {
        return Err(refuse(
            seq,
            RefusalKind::Unsupported,
            format!("INAV can't fly {} (item {seq})", name(it.command)),
        ));
    }
    if !it.autocontinue {
        // iNav always goes on to the next waypoint; a hold is HOLD_TIME.
        return Err(refuse(
            seq,
            RefusalKind::Other,
            format!("INAV can't stop at item {seq} (autocontinue off)"),
        ));
    }
    let used = used_params(it.command);
    for (i, v) in [it.param1, it.param2, it.param3, it.param4]
        .iter()
        .enumerate()
    {
        if !used[i] && !unset(*v) {
            return Err(refuse(
                seq,
                RefusalKind::Param(i as u8 + 1),
                format!("INAV can't use param {} of item {seq}", i + 1),
            ));
        }
    }
    if has_position_cmd(it.command) {
        if !matches!(
            it.frame,
            FRAME_GLOBAL
                | FRAME_GLOBAL_INT
                | FRAME_GLOBAL_RELATIVE_ALT
                | FRAME_GLOBAL_RELATIVE_ALT_INT
        ) {
            return Err(refuse(
                seq,
                RefusalKind::Frame,
                format!("INAV can't use this altitude frame (item {seq})"),
            ));
        }
        if it.x == 0.0 && it.y == 0.0 {
            return Err(refuse(
                seq,
                RefusalKind::Other,
                format!("Item {seq} needs a position on INAV"),
            ));
        }
        if !(it.z.is_finite() && (it.z * 100.0).abs() < i32::MAX as f32) {
            return Err(refuse(
                seq,
                RefusalKind::Other,
                format!("Invalid altitude (item {seq})"),
            ));
        }
    }
    let bad = |p: u8, what: &str| {
        Err(refuse(
            seq,
            RefusalKind::Param(p),
            format!("{what} (item {seq})"),
        ))
    };
    match it.command {
        cmd::NAV_LOITER_TIME if whole(it.param1, 0.0, i16::MAX as f32).is_none() => {
            bad(1, "Invalid hold time, whole seconds")
        }
        cmd::NAV_RETURN_TO_LAUNCH if !(unset(it.param1) || it.param1 == 1.0) => {
            bad(1, "Invalid land at home, 0 or 1")
        }
        cmd::NAV_LAND
            if !unset(it.param3)
                && whole(it.param3.round(), i16::MIN as f32, i16::MAX as f32).is_none() =>
        {
            bad(3, "Invalid ground elevation")
        }
        DO_JUMP if whole(it.param2, -1.0, i16::MAX as f32).is_none() => {
            bad(2, "Invalid repeat, -1 (forever) or more")
        }
        CONDITION_YAW if whole(it.param1, 0.0, 359.0).is_none() => {
            bad(1, "Invalid heading, 0-359 whole degrees")
        }
        cmd::DO_CHANGE_SPEED => {
            let s = it.param2;
            if !(s == -1.0 || s == -2.0 || (s > 0.0 && s * 100.0 <= i16::MAX as f32)) {
                return bad(2, "Invalid speed, over 0, -1 or -2");
            }
            if !(unset(it.param3) || it.param3 == -1.0) {
                return bad(3, "INAV can't set throttle");
            }
            if !unset(it.param4) {
                return bad(4, "INAV can't use a relative speed");
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// A plan turned into iNav waypoints, numbered from 1.
#[derive(Debug, Clone, PartialEq)]
pub struct Upload {
    pub wps: Vec<Waypoint>,
    /// The plan item (seq) each waypoint came from; index 0 is home (seq 0).
    pub wp_seq: Vec<u16>,
}

/// Turn a whole plan (item 0 = home, ignored) into iNav waypoints, with the
/// checks iNav makes before it arms (`navigation.c`
/// `checkMissionCommand…`/NAV_ARMING_BLOCKER_JUMP_WAYPOINT_ERROR): a JUMP
/// can't be first, can't go to the waypoint before, at or after it, must
/// land on a WAYPOINT, HOLD_TIME or LAND, and repeats -1 or more.
///
/// Speeds: see [`Limits`]. A speed change on a board that ignores it, or one
/// it would fly differently, is refused. And since iNav stores one speed per
/// waypoint while DO_CHANGE_SPEED lasts until the next, a jump must arrive at
/// its target with the speed the list sets there (or a speed change must
/// follow the target), else the waypoints after it would fly at another
/// speed on the second pass.
pub fn to_msp(items: &[MissionItem], limits: Limits) -> Result<Upload, Refusal> {
    for it in items {
        check_item(it)?;
        if it.seq > 0 && it.command == cmd::DO_CHANGE_SPEED && it.param2 > 0.0 {
            let cm = (it.param2 * 100.0).round();
            let bad = |why: String| Err(refuse(it.seq, RefusalKind::Param(2), why));
            if !limits.multirotor {
                return bad(format!(
                    "INAV can't set waypoint speed on this aircraft (item {})",
                    it.seq
                ));
            }
            if cm < MIN_WP_SPEED as f32 {
                return bad(format!(
                    "Invalid speed, INAV needs 0.5 m/s or more (item {})",
                    it.seq
                ));
            }
            if let Some(max) = limits.max_speed.filter(|m| cm > *m as f32) {
                return bad(format!(
                    "Invalid speed, over nav_max_auto_speed {} m/s (item {})",
                    max as f32 / 100.0,
                    it.seq
                ));
            }
        }
    }
    check_jump_speeds(items)?;
    let mut wps: Vec<Waypoint> = Vec::new();
    let mut wp_seq = vec![0u16];
    // Speed in cm/s now in effect (0 = iNav's default).
    let mut speed: i16 = 0;
    // For each plan item, the waypoint number made from it or the first one
    // after it (to resolve jump targets).
    let mut first_wp_at: Vec<Option<u8>> = vec![None; items.len()];
    let mut jumps: Vec<(usize, u16, u16)> = Vec::new(); // (wp index, jump seq, target seq)
    for (i, it) in items.iter().enumerate().skip(1) {
        let alt_amsl = matches!(it.frame, FRAME_GLOBAL | FRAME_GLOBAL_INT);
        let geo = |action: u8, p1: i16, p2: i16| Waypoint {
            number: 0,
            action,
            lat: (it.x * 1e7).round() as i32,
            lon: (it.y * 1e7).round() as i32,
            alt_cm: (it.z * 100.0).round() as i32,
            p1,
            p2,
            p3: if alt_amsl { P3_ALT_AMSL } else { 0 },
            flag: 0,
        };
        let plain = |action: u8, p1: i16, p2: i16| Waypoint {
            action,
            p1,
            p2,
            ..Default::default()
        };
        let wp = match it.command {
            cmd::DO_CHANGE_SPEED => {
                let s = it.param2;
                if s == -2.0 {
                    speed = 0;
                } else if s > 0.0 {
                    speed = (s * 100.0).round() as i16;
                }
                None
            }
            cmd::NAV_WAYPOINT => Some(geo(action::WAYPOINT, speed, 0)),
            cmd::NAV_LOITER_TIME => Some(geo(action::HOLD_TIME, it.param1 as i16, speed)),
            cmd::NAV_LAND => {
                let elev = if unset(it.param3) {
                    0
                } else {
                    it.param3.round() as i16
                };
                Some(geo(action::LAND, speed, elev))
            }
            DO_SET_ROI_LOCATION => Some(geo(action::SET_POI, 0, 0)),
            cmd::NAV_RETURN_TO_LAUNCH => Some(plain(action::RTH, i16::from(it.param1 == 1.0), 0)),
            CONDITION_YAW => Some(plain(action::SET_HEAD, it.param1 as i16, 0)),
            DO_SET_ROI_NONE => Some(plain(action::SET_HEAD, -1, 0)),
            DO_JUMP => {
                let target = it.param1;
                if !(target.is_finite()
                    && target.fract() == 0.0
                    && target >= 1.0
                    && (target as usize) < items.len())
                {
                    return Err(refuse(
                        it.seq,
                        RefusalKind::Param(1),
                        format!("Invalid jump target (item {})", it.seq),
                    ));
                }
                jumps.push((wps.len(), it.seq, target as u16));
                Some(plain(action::JUMP, 0, it.param2 as i16))
            }
            _ => unreachable!("checked"),
        };
        if let Some(mut w) = wp {
            if wps.len() >= u8::MAX as usize - 1 {
                return Err(Refusal {
                    seq: None,
                    kind: RefusalKind::Other,
                    why: "INAV can't hold that many waypoints".into(),
                });
            }
            w.number = wps.len() as u8 + 1;
            wps.push(w);
            wp_seq.push(it.seq);
            first_wp_at[i] = Some(w.number);
        }
    }
    if wps.is_empty() {
        return Err(Refusal {
            seq: None,
            kind: RefusalKind::Other,
            why: "INAV can't hold an empty mission".into(),
        });
    }
    // Back-fill: a target on a speed change jumps to the waypoint after it.
    for i in (0..first_wp_at.len()).rev() {
        if first_wp_at[i].is_none() {
            first_wp_at[i] = first_wp_at.get(i + 1).copied().flatten();
        }
    }
    let count = wps.len();
    for (j, seq, target) in jumps {
        let Some(t) = first_wp_at[target as usize] else {
            return Err(refuse(
                seq,
                RefusalKind::Param(1),
                format!("Invalid jump target (item {seq})"),
            ));
        };
        let t = t as usize - 1; // index
        if j == 0 {
            return Err(refuse(
                seq,
                RefusalKind::Sequence,
                "INAV: a mission can't start with a jump",
            ));
        }
        if t >= count || (t + 1 >= j && t <= j + 1) {
            return Err(refuse(
                seq,
                RefusalKind::Sequence,
                format!("INAV can't jump next to itself (item {seq})"),
            ));
        }
        if !matches!(
            wps[t].action,
            action::WAYPOINT | action::HOLD_TIME | action::LAND
        ) {
            return Err(refuse(
                seq,
                RefusalKind::Sequence,
                format!("INAV can't jump to a non-waypoint (item {seq})"),
            ));
        }
        wps[j].p1 = t as i16 + 1; // MSP carries the waypoint number
    }
    if let Some(last) = wps.last_mut() {
        last.flag = FLAG_LAST;
    }
    Ok(Upload { wps, wp_seq })
}

/// A mission read from the board as plan items.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Download {
    pub items: Vec<MissionItem>,
    /// The plan item (seq) for each waypoint number; index 0 is home.
    pub wp_seq: Vec<u16>,
    /// Things the plan can't show, said once to the user.
    pub notes: Vec<String>,
}

fn speed_item(seq: u16, cm_s: i16) -> MissionItem {
    MissionItem {
        seq,
        frame: FRAME_MISSION,
        command: cmd::DO_CHANGE_SPEED,
        current: false,
        autocontinue: true,
        param1: 1.0,
        param2: if cm_s > 0 { cm_s as f32 / 100.0 } else { -2.0 },
        param3: -1.0,
        param4: 0.0,
        x: 0.0,
        y: 0.0,
        z: 0.0,
    }
}

/// The board's waypoints (MSP_WP 1..count) as plan items, home first.
/// iNav can hold several missions back to back (multi-mission, each ending
/// with the LAST flag); only the first is shown, with a note.
///
/// A speed iNav doesn't fly (not a multirotor, or under 50 cm/s) shows as
/// the default speed; one over nav_max_auto_speed as that maximum.
pub fn to_mavlink(
    home: Option<&Waypoint>,
    wps: &[Waypoint],
    limits: Limits,
) -> Result<Download, String> {
    let mut out = Download::default();
    let h = home.copied().unwrap_or_default();
    out.items.push(MissionItem {
        seq: 0,
        frame: FRAME_GLOBAL,
        command: cmd::NAV_WAYPOINT,
        current: false,
        autocontinue: true,
        param1: 0.0,
        param2: 0.0,
        param3: 0.0,
        param4: 0.0,
        x: h.lat as f64 / 1e7,
        y: h.lon as f64 / 1e7,
        z: h.alt_cm as f32 / 100.0,
    });
    out.wp_seq.push(0);
    let end = wps
        .iter()
        .position(|w| w.flag == FLAG_LAST)
        .map_or(wps.len(), |i| i + 1);
    if end < wps.len() {
        let more = wps[end..]
            .iter()
            .filter(|w| w.flag == FLAG_LAST)
            .count()
            .max(1);
        out.notes.push(format!(
            "Board holds {} missions; showing the first",
            more + 1
        ));
    }
    let mission = &wps[..end];
    // Waypoints that a jump lands on: a speed change goes before them even
    // when the list above already set it, since the jump comes from elsewhere.
    let targets: Vec<usize> = mission
        .iter()
        .filter(|w| w.action == action::JUMP)
        .map(|w| w.p1 as usize)
        .collect();
    let has_speeds = mission.iter().any(|w| wp_speed(w, limits) > 0);
    let mut speed: i16 = 0;
    let mut user_actions = Vec::new();
    // (item index, waypoint number it jumps to)
    let mut jumps: Vec<(usize, usize)> = Vec::new();
    // Per waypoint number, the item a jump to it goes to: the speed change
    // put before it, if any (out.wp_seq names the waypoint's own item).
    let mut jump_seq: Vec<u16> = vec![0];
    for w in mission {
        let seq = out.items.len() as u16;
        let n = jump_seq.len();
        if !matches!(
            w.action,
            action::WAYPOINT
                | action::HOLD_TIME
                | action::RTH
                | action::SET_POI
                | action::JUMP
                | action::SET_HEAD
                | action::LAND
        ) {
            return Err(format!("Waypoint {n} has unknown action {}", w.action));
        }
        let geo_wp = matches!(
            w.action,
            action::WAYPOINT | action::HOLD_TIME | action::LAND
        );
        jump_seq.push(seq);
        let mut seq = seq;
        if geo_wp {
            let s = wp_speed(w, limits);
            if s != speed || (has_speeds && targets.contains(&n)) {
                out.items.push(speed_item(seq, s));
                seq += 1;
                speed = s;
            }
            if w.p3 & !P3_ALT_AMSL & 0x1E != 0 {
                user_actions.push(n);
            }
        }
        out.wp_seq.push(seq);
        let frame = if w.p3 & P3_ALT_AMSL != 0 {
            FRAME_GLOBAL
        } else {
            FRAME_GLOBAL_RELATIVE_ALT
        };
        let mut it = MissionItem {
            seq,
            frame,
            command: cmd::NAV_WAYPOINT,
            current: false,
            autocontinue: true,
            param1: 0.0,
            param2: 0.0,
            param3: 0.0,
            param4: 0.0,
            x: w.lat as f64 / 1e7,
            y: w.lon as f64 / 1e7,
            z: w.alt_cm as f32 / 100.0,
        };
        let no_pos = |it: &mut MissionItem| {
            it.frame = FRAME_MISSION;
            it.x = 0.0;
            it.y = 0.0;
            it.z = 0.0;
        };
        match w.action {
            action::WAYPOINT => {}
            action::HOLD_TIME => {
                it.command = cmd::NAV_LOITER_TIME;
                it.param1 = w.p1 as f32;
            }
            action::LAND => {
                it.command = cmd::NAV_LAND;
                it.param3 = w.p2 as f32;
            }
            action::SET_POI => it.command = DO_SET_ROI_LOCATION,
            action::RTH => {
                it.command = cmd::NAV_RETURN_TO_LAUNCH;
                it.param1 = if w.p1 > 0 { 1.0 } else { 0.0 };
                no_pos(&mut it);
            }
            action::SET_HEAD if (0..=359).contains(&w.p1) => {
                it.command = CONDITION_YAW;
                it.param1 = w.p1 as f32;
                no_pos(&mut it);
            }
            action::SET_HEAD => {
                it.command = DO_SET_ROI_NONE;
                no_pos(&mut it);
            }
            action::JUMP => {
                it.command = DO_JUMP;
                it.param2 = w.p2 as f32;
                jumps.push((out.items.len(), w.p1 as usize));
                no_pos(&mut it);
            }
            _ => unreachable!(),
        }
        out.items.push(it);
    }
    for (i, n) in jumps {
        let Some(&seq) = jump_seq.get(n).filter(|_| n >= 1) else {
            return Err(format!(
                "Jump at item {i} goes to waypoint {n}, not in the mission"
            ));
        };
        out.items[i].param1 = seq as f32;
    }
    if !user_actions.is_empty() {
        out.notes.push(format!(
            "Waypoint user actions not shown (WP {}); an upload clears them",
            user_actions
                .iter()
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    Ok(out)
}

/// The speed iNav flies to a waypoint, in cm/s (0 = its default).
fn wp_speed(w: &Waypoint, limits: Limits) -> i16 {
    let raw = match w.action {
        action::WAYPOINT | action::LAND => w.p1,
        action::HOLD_TIME => w.p2,
        _ => 0,
    };
    if !limits.multirotor || raw < MIN_WP_SPEED {
        return 0;
    }
    limits.max_speed.map_or(raw, |m| raw.min(m))
}

/// The DO_CHANGE_SPEED speed an item sets (cm/s, 0 = default), or None
/// when it doesn't change it.
fn speed_change(it: &MissionItem) -> Option<i16> {
    if it.command != cmd::DO_CHANGE_SPEED {
        return None;
    }
    if it.param2 == -2.0 {
        Some(0)
    } else if it.param2 > 0.0 {
        Some((it.param2 * 100.0).round() as i16)
    } else {
        None
    }
}

/// See [`to_msp`]: every jump arrives at its target with the speed the list
/// sets there, or a speed change comes between the target and its waypoint.
fn check_jump_speeds(items: &[MissionItem]) -> Result<(), Refusal> {
    // The speed in effect as each item starts, reading the list in order.
    let mut before = Vec::with_capacity(items.len());
    let mut speed = 0i16;
    for it in items {
        before.push(speed);
        if it.seq > 0 {
            if let Some(s) = speed_change(it) {
                speed = s;
            }
        }
    }
    for (j, it) in items.iter().enumerate().skip(1) {
        if it.command != DO_JUMP {
            continue;
        }
        let t = it.param1 as usize;
        if t == 0 || t >= items.len() {
            continue; // refused later as an invalid target
        }
        // A speed change from the target up to the first waypoint that
        // flies a speed sets the speed for that pass whatever came before.
        let mut resets = false;
        for x in &items[t..] {
            if speed_change(x).is_some() {
                resets = true;
                break;
            }
            if matches!(
                x.command,
                cmd::NAV_WAYPOINT | cmd::NAV_LOITER_TIME | cmd::NAV_LAND
            ) {
                break;
            }
        }
        if !resets && before[j] != before[t] {
            return Err(refuse(
                it.seq,
                RefusalKind::Sequence,
                format!(
                    "Invalid speed after jump at item {}: add DO_CHANGE_SPEED at item {t}",
                    it.seq
                ),
            ));
        }
    }
    Ok(())
}

/// MSP_SET_WP's 21-byte payload.
pub fn set_wp_payload(w: &Waypoint) -> Vec<u8> {
    let mut p = Vec::with_capacity(21);
    p.push(w.number);
    p.push(w.action);
    p.extend_from_slice(&w.lat.to_le_bytes());
    p.extend_from_slice(&w.lon.to_le_bytes());
    p.extend_from_slice(&w.alt_cm.to_le_bytes());
    p.extend_from_slice(&w.p1.to_le_bytes());
    p.extend_from_slice(&w.p2.to_le_bytes());
    p.extend_from_slice(&w.p3.to_le_bytes());
    p.push(w.flag);
    p
}

/// Whether the board kept waypoint `want` as sent. iNav hands back what it
/// stored; a JUMP's p3 is its live repeat counter, so it isn't compared.
pub fn same_wp(want: &Waypoint, got: &Waypoint) -> bool {
    let p3 = if want.action == action::JUMP {
        true
    } else {
        want.p3 == got.p3
    };
    want.number == got.number
        && want.action == got.action
        && want.lat == got.lat
        && want.lon == got.lon
        && want.alt_cm == got.alt_cm
        && want.p1 == got.p1
        && want.p2 == got.p2
        && p3
        && want.flag == got.flag
}

/// MSP_WP_GETINFO: (max waypoints, list valid, count).
pub fn wp_info(p: &[u8]) -> Option<(u8, bool, u8)> {
    Some((*p.get(1)?, *p.get(2)? != 0, *p.get(3)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home() -> MissionItem {
        let mut h = MissionItem::waypoint(0, 59.9, 10.7, 30.0);
        h.frame = FRAME_GLOBAL;
        h
    }

    fn wp(seq: u16, lat: f64, lon: f64, alt: f32) -> MissionItem {
        let mut w = MissionItem::waypoint(seq, lat, lon, alt);
        w.param4 = 0.0;
        w
    }

    fn with(mut it: MissionItem, command: u16, p: [f32; 4]) -> MissionItem {
        it.command = command;
        it.param1 = p[0];
        it.param2 = p[1];
        it.param3 = p[2];
        it.param4 = p[3];
        it
    }

    fn nopos(seq: u16, command: u16, p: [f32; 4]) -> MissionItem {
        let mut it = with(wp(seq, 0.0, 0.0, 0.0), command, p);
        it.frame = FRAME_MISSION;
        it
    }

    fn plan() -> Vec<MissionItem> {
        vec![
            home(),
            wp(1, 59.91, 10.71, 40.0),
            nopos(2, cmd::DO_CHANGE_SPEED, [1.0, 3.5, -1.0, 0.0]),
            wp(3, 59.92, 10.72, 50.0),
            with(
                wp(4, 59.93, 10.73, 50.0),
                cmd::NAV_LOITER_TIME,
                [12.0, 0.0, 0.0, 0.0],
            ),
            nopos(5, DO_JUMP, [2.0, 3.0, 0.0, 0.0]),
            nopos(6, CONDITION_YAW, [90.0, 0.0, 0.0, 0.0]),
            nopos(7, DO_SET_ROI_NONE, [0.0; 4]),
            with(wp(8, 59.94, 10.74, 60.0), DO_SET_ROI_LOCATION, [0.0; 4]),
            nopos(9, cmd::DO_CHANGE_SPEED, [1.0, -2.0, -1.0, 0.0]),
            {
                let mut l = with(
                    wp(10, 59.95, 10.75, 20.0),
                    cmd::NAV_LAND,
                    [0.0, 0.0, 120.0, 0.0],
                );
                l.frame = FRAME_GLOBAL;
                l
            },
            nopos(11, cmd::NAV_RETURN_TO_LAUNCH, [1.0, 0.0, 0.0, 0.0]),
        ]
    }

    #[test]
    fn plan_to_waypoints() {
        let up = to_msp(&plan(), Limits::default()).unwrap();
        let a: Vec<u8> = up.wps.iter().map(|w| w.action).collect();
        use action::*;
        assert_eq!(
            a,
            [WAYPOINT, WAYPOINT, HOLD_TIME, JUMP, SET_HEAD, SET_HEAD, SET_POI, LAND, RTH]
        );
        let w = &up.wps;
        assert_eq!(
            (w[0].number, w[0].lat, w[0].lon, w[0].alt_cm, w[0].p1),
            (1, 599_100_000, 107_100_000, 4000, 0)
        );
        assert_eq!(w[1].p1, 350, "speed from the DO_CHANGE_SPEED above, cm/s");
        assert_eq!((w[2].p1, w[2].p2), (12, 350), "hold seconds, then speed");
        // Jump to plan item 2 (the speed change) lands on the waypoint after it: number 2.
        assert_eq!((w[3].p1, w[3].p2), (2, 3));
        assert_eq!(w[4].p1, 90);
        assert_eq!(w[5].p1, -1);
        assert_eq!((w[6].lat, w[6].p3), (599_400_000, 0));
        assert_eq!(
            (w[7].p1, w[7].p2, w[7].p3),
            (0, 120, P3_ALT_AMSL),
            "default speed again, elevation, AMSL"
        );
        assert_eq!((w[8].p1, w[8].flag), (1, FLAG_LAST));
        assert!(w[..8].iter().all(|w| w.flag == 0));
        assert_eq!(up.wp_seq, [0, 1, 3, 4, 5, 6, 7, 8, 10, 11]);
    }

    #[test]
    fn round_trip() {
        let up = to_msp(&plan(), Limits::default()).unwrap();
        let h = Waypoint {
            lat: 599_000_000,
            lon: 107_000_000,
            alt_cm: 3000,
            flag: 0x48,
            ..Default::default()
        };
        let down = to_mavlink(Some(&h), &up.wps, Limits::default()).unwrap();
        assert!(down.notes.is_empty(), "{:?}", down.notes);
        let again = to_msp(&down.items, Limits::default()).unwrap();
        assert_eq!(again.wps, up.wps);
        let cmds: Vec<u16> = down.items.iter().map(|i| i.command).collect();
        assert_eq!(
            cmds,
            [16, 16, 178, 16, 19, 177, 115, 197, 195, 178, 21, 20],
            "speed changes before waypoint 2 (and before it again as a jump target, \
             here the same item) and back to default before LAND"
        );
        assert_eq!(
            down.items[5].param1, 2.0,
            "jump to the speed change before waypoint 2"
        );
        assert_eq!(down.items[9].param2, -2.0);
        assert_eq!(down.items[10].frame, FRAME_GLOBAL);
        assert_eq!(down.items[10].param3, 120.0);
        assert_eq!(down.items[11].param1, 1.0);
        assert_eq!(down.items[0].x, 59.9);
        assert!(down
            .items
            .iter()
            .enumerate()
            .all(|(i, it)| it.seq as usize == i));
    }

    #[test]
    fn jump_target_gets_its_speed_again() {
        // WP1 default, WP2 at 5 m/s, WP3 at 2 m/s, jump back to WP2: going
        // back must set 5 m/s again, so the speed item comes before WP2.
        let w = |n: u8, action: u8, p1: i16, p2: i16, flag: u8| Waypoint {
            number: n,
            action,
            lat: 1,
            lon: 1,
            p1,
            p2,
            flag,
            ..Default::default()
        };
        let wps = [
            w(1, action::WAYPOINT, 0, 0, 0),
            w(2, action::WAYPOINT, 500, 0, 0),
            w(3, action::WAYPOINT, 200, 0, 0),
            Waypoint {
                lat: 0,
                lon: 0,
                ..w(4, action::JUMP, 2, 1, FLAG_LAST)
            },
        ];
        let d = to_mavlink(None, &wps, Limits::default()).unwrap();
        let cmds: Vec<u16> = d.items.iter().map(|i| i.command).collect();
        assert_eq!(cmds, [16, 16, 178, 16, 178, 16, 177]);
        assert_eq!(d.items[6].param1, 2.0);
        assert_eq!(to_msp(&d.items, Limits::default()).unwrap().wps, wps);
    }

    #[test]
    fn refusals() {
        let mut p = plan();
        p[1].command = cmd::NAV_TAKEOFF;
        let r = to_msp(&p, Limits::default()).unwrap_err();
        assert_eq!((r.seq, r.kind), (Some(1), RefusalKind::Unsupported));
        assert_eq!(r.why, "INAV can't fly NAV_TAKEOFF (item 1)");

        let mut p = plan();
        p[1].param1 = 5.0; // hold delay
        assert_eq!(
            to_msp(&p, Limits::default()).unwrap_err().kind,
            RefusalKind::Param(1)
        );

        let mut p = plan();
        p[1].frame = 10; // terrain
        assert_eq!(
            to_msp(&p, Limits::default()).unwrap_err().kind,
            RefusalKind::Frame
        );

        let mut p = plan();
        p[5].param1 = 4.0; // jump to the hold just before it
        assert_eq!(
            to_msp(&p, Limits::default()).unwrap_err().kind,
            RefusalKind::Sequence
        );

        let mut p = plan();
        p[5].param1 = 6.0; // jump to SET_HEAD
        assert_eq!(
            to_msp(&p, Limits::default()).unwrap_err().kind,
            RefusalKind::Sequence
        );

        let p = vec![
            home(),
            nopos(1, DO_JUMP, [1.0, 1.0, 0.0, 0.0]),
            wp(2, 1.0, 1.0, 10.0),
        ];
        assert!(to_msp(&p, Limits::default())
            .unwrap_err()
            .why
            .contains("start with a jump"));

        assert_eq!(
            to_msp(&[home()], Limits::default()).unwrap_err().why,
            "INAV can't hold an empty mission"
        );

        let mut p = plan();
        p[2].param3 = 50.0; // throttle
        assert_eq!(
            to_msp(&p, Limits::default()).unwrap_err().kind,
            RefusalKind::Param(3)
        );

        // Home's content is never checked: the board owns it.
        let mut p = plan();
        p[0].command = cmd::NAV_TAKEOFF;
        assert!(to_msp(&p, Limits::default()).is_ok());
    }

    #[test]
    fn speeds_inav_would_fly_differently_are_refused() {
        let mut p = plan();
        p[2].param2 = 0.3;
        assert!(to_msp(&p, Limits::default())
            .unwrap_err()
            .why
            .contains("0.5 m/s"));
        let p = plan();
        let max = Limits {
            multirotor: true,
            max_speed: Some(300),
        };
        assert!(to_msp(&p, max)
            .unwrap_err()
            .why
            .contains("nav_max_auto_speed 3 m/s"));
        let plane = Limits {
            multirotor: false,
            max_speed: None,
        };
        assert!(to_msp(&p, plane)
            .unwrap_err()
            .why
            .contains("can't set waypoint speed"));
        // Back to default (-2) is fine anywhere.
        let mut p = plan();
        p[2].param2 = -2.0;
        assert!(to_msp(&p, plane).is_ok());
    }

    #[test]
    fn jump_must_arrive_with_the_targets_speed() {
        // speed 5 → WP A → speed 2 → WP B → WP C → jump to A: MAVLink flies A
        // at 2 m/s on the second pass, iNav would fly 5.
        let p = vec![
            home(),
            nopos(1, cmd::DO_CHANGE_SPEED, [1.0, 5.0, -1.0, 0.0]),
            wp(2, 1.0, 1.0, 10.0),
            nopos(3, cmd::DO_CHANGE_SPEED, [1.0, 2.0, -1.0, 0.0]),
            wp(4, 1.1, 1.0, 10.0),
            wp(5, 1.2, 1.0, 10.0),
            nopos(6, DO_JUMP, [2.0, 1.0, 0.0, 0.0]),
        ];
        let r = to_msp(&p, Limits::default()).unwrap_err();
        assert_eq!((r.seq, r.kind), (Some(6), RefusalKind::Sequence));
        // Jumping to the speed change instead sets 5 m/s again: fine.
        let mut ok = p.clone();
        ok[6].param1 = 1.0;
        assert!(to_msp(&ok, Limits::default()).is_ok());
    }

    #[test]
    fn autocontinue_off_is_refused() {
        let mut p = plan();
        p[3].autocontinue = false;
        assert!(to_msp(&p, Limits::default())
            .unwrap_err()
            .why
            .contains("can't stop at item 3"));
    }

    #[test]
    fn speeds_shown_as_flown() {
        let w = |p1: i16| Waypoint {
            number: 1,
            action: action::WAYPOINT,
            lat: 1,
            lon: 1,
            p1,
            flag: FLAG_LAST,
            ..Default::default()
        };
        // Under 50 cm/s iNav flies its default: no speed item.
        assert_eq!(
            to_mavlink(None, &[w(30)], Limits::default())
                .unwrap()
                .items
                .len(),
            2
        );
        let capped = Limits {
            multirotor: true,
            max_speed: Some(400),
        };
        let d = to_mavlink(None, &[w(900)], capped).unwrap();
        assert_eq!(d.items[1].param2, 4.0);
        assert_eq!(
            d.wp_seq,
            [0, 2],
            "current waypoint is the waypoint row, not its speed row"
        );
        let plane = Limits {
            multirotor: false,
            max_speed: None,
        };
        assert_eq!(to_mavlink(None, &[w(900)], plane).unwrap().items.len(), 2);
    }

    #[test]
    fn multi_mission_shows_the_first() {
        let w = |n: u8, flag: u8| Waypoint {
            number: n,
            action: action::WAYPOINT,
            lat: n as i32,
            lon: 1,
            flag,
            ..Default::default()
        };
        let d = to_mavlink(
            None,
            &[w(1, 0), w(2, FLAG_LAST), w(3, FLAG_LAST), w(4, FLAG_LAST)],
            Limits::default(),
        )
        .unwrap();
        assert_eq!(d.items.len(), 3);
        assert_eq!(d.notes, ["Board holds 3 missions; showing the first"]);
    }

    #[test]
    fn user_actions_are_noted() {
        let w = Waypoint {
            number: 1,
            action: action::WAYPOINT,
            lat: 1,
            lon: 1,
            p3: P3_ALT_AMSL | 0b0100,
            flag: FLAG_LAST,
            ..Default::default()
        };
        let d = to_mavlink(None, &[w], Limits::default()).unwrap();
        assert_eq!(d.items[1].frame, FRAME_GLOBAL);
        assert_eq!(d.notes.len(), 1);
    }

    #[test]
    fn set_wp_bytes() {
        let w = Waypoint {
            number: 3,
            action: action::JUMP,
            p1: 2,
            p2: -1,
            flag: FLAG_LAST,
            ..Default::default()
        };
        let p = set_wp_payload(&w);
        assert_eq!(p.len(), 21);
        assert_eq!(&p[..2], &[3, 6]);
        assert_eq!(&p[14..21], &[2, 0, 0xFF, 0xFF, 0, 0, 0xA5]);
        // MSP_WP's reply has the same layout as MSP_SET_WP's request.
        assert_eq!(super::super::decode::waypoint(&p), Some(w));
    }
}
