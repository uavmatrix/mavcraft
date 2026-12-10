//! Resume an interrupted mission: rebuild the flight plan so it starts again
//! at a chosen item, after an RTL, a battery swap or a landing part way.
//!
//! The rebuilt mission keeps home, the takeoff, and the last setting of each
//! "state" command flown before the resume point (speed, camera trigger,
//! gimbal, ROI, servos, relays, VTOL transition...), then every item from the
//! resume point on. Waypoints already flown are left out. DO_JUMPs after the
//! cut get their targets renumbered; a jump back into the part that was left
//! out can't be kept and is dropped (the summary counts it).
//!
//! Items use the UI layout: home in slot 0 for both ArduPilot and PX4.

use serde::Serialize;

use crate::mission::{renumber, MissionItem};

/// MAV_CMD values the rebuild treats specially.
pub mod rc {
    pub const NAV_TAKEOFF: u16 = 22;
    pub const NAV_VTOL_TAKEOFF: u16 = 84;
    pub const DO_JUMP: u16 = 177;
    pub const DO_CHANGE_SPEED: u16 = 178;
    pub const DO_SET_RELAY: u16 = 181;
    pub const DO_SET_SERVO: u16 = 183;
    pub const DO_SET_REVERSE: u16 = 194;
    pub const DO_SET_ROI_LOCATION: u16 = 195;
    pub const DO_SET_ROI_WPNEXT_OFFSET: u16 = 196;
    pub const DO_SET_ROI_NONE: u16 = 197;
    pub const DO_SET_ROI: u16 = 201;
    pub const DO_DIGICAM_CONFIGURE: u16 = 202;
    pub const DO_MOUNT_CONTROL: u16 = 205;
    pub const DO_SET_CAM_TRIGG_DIST: u16 = 206;
    pub const DO_FENCE_ENABLE: u16 = 207;
    pub const DO_GRIPPER: u16 = 211;
    pub const DO_SET_CAM_TRIGG_INTERVAL: u16 = 214;
    pub const DO_SET_RESUME_REPEAT_DIST: u16 = 215;
    pub const DO_AUX_FUNCTION: u16 = 218;
    pub const DO_ENGINE_CONTROL: u16 = 223;
    pub const DO_GIMBAL_MANAGER_PITCHYAW: u16 = 1000;
    pub const IMAGE_START_CAPTURE: u16 = 2000;
    pub const IMAGE_STOP_CAPTURE: u16 = 2001;
    pub const VIDEO_START_CAPTURE: u16 = 2500;
    pub const VIDEO_STOP_CAPTURE: u16 = 2501;
    pub const DO_VTOL_TRANSITION: u16 = 3000;
}

/// Navigation commands (they move the vehicle or wait): MAV_CMD 16..=95.
pub fn is_nav(command: u16) -> bool {
    (16..=95).contains(&command)
}

fn is_takeoff(command: u16) -> bool {
    command == rc::NAV_TAKEOFF || command == rc::NAV_VTOL_TAKEOFF
}

/// What a state command sets, so that only the last setting of each thing is
/// carried over. None: the command isn't carried.
fn state_key(it: &MissionItem) -> Option<(u16, i32)> {
    use rc::*;
    let p1 = it.param1.round() as i32;
    Some(match it.command {
        // Speed per speed type (airspeed, groundspeed, climb, descent).
        DO_CHANGE_SPEED => (DO_CHANGE_SPEED, p1),
        // Per channel / instance / function.
        DO_SET_SERVO | DO_SET_RELAY | DO_AUX_FUNCTION | DO_GRIPPER | DO_ENGINE_CONTROL => (
            it.command,
            if it.command == DO_ENGINE_CONTROL {
                0
            } else {
                p1
            },
        ),
        DO_SET_ROI | DO_SET_ROI_LOCATION | DO_SET_ROI_NONE | DO_SET_ROI_WPNEXT_OFFSET => {
            (DO_SET_ROI, 0)
        }
        DO_MOUNT_CONTROL | DO_GIMBAL_MANAGER_PITCHYAW => (DO_MOUNT_CONTROL, 0),
        DO_SET_CAM_TRIGG_DIST | DO_SET_CAM_TRIGG_INTERVAL => (DO_SET_CAM_TRIGG_DIST, 0),
        // Per camera (image) and per stream (video), both in param1.
        IMAGE_START_CAPTURE | IMAGE_STOP_CAPTURE => (IMAGE_START_CAPTURE, p1),
        VIDEO_START_CAPTURE | VIDEO_STOP_CAPTURE => (VIDEO_START_CAPTURE, p1),
        DO_DIGICAM_CONFIGURE
        | DO_SET_REVERSE
        | DO_FENCE_ENABLE
        | DO_SET_RESUME_REPEAT_DIST
        | DO_VTOL_TRANSITION => (it.command, 0),
        _ => return None,
    })
}

/// The rebuilt mission and what changed, for the UI to show.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Resumed {
    pub items: Vec<MissionItem>,
    /// The item it resumes at, in the original mission.
    pub from: u16,
    /// Where that item is in the rebuilt mission.
    pub resume_at: u16,
    /// The rebuilt mission keeps a takeoff item.
    pub has_takeoff: bool,
    /// Navigation items left out (already flown).
    pub skipped: u16,
    /// State commands from before the cut carried over (speed, camera...).
    pub carried: u16,
    /// DO_JUMPs into the part left out, dropped.
    pub dropped_jumps: u16,
    /// `fingerprint` of the rebuilt mission.
    pub fingerprint: String,
    /// The vehicle's copy was read back and matched. False when the upload
    /// was accepted but the read-back failed: the vehicle has the new mission
    /// all the same (its MISSION_ACK said so).
    pub verified: bool,
}

/// A short id of a mission's content (every item but home, which the vehicle
/// moves), to tell whether the mission on a vehicle is still the one a resume
/// offer was made for. Compare fingerprints of missions read from vehicles.
pub fn fingerprint(items: &[MissionItem]) -> String {
    // FNV-1a, 64 bit.
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |v: i64| {
        for b in v.to_le_bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    eat(items.len() as i64);
    for it in items.iter().skip(1) {
        eat(i64::from(it.command));
        for p in [it.param1, it.param2, it.param3, it.param4] {
            eat(if p.is_nan() {
                i64::MIN
            } else {
                (f64::from(p) * 1e4).round() as i64
            });
        }
        eat((it.x * 1e7).round() as i64);
        eat((it.y * 1e7).round() as i64);
        eat((f64::from(it.z) * 100.0).round() as i64);
    }
    format!("{h:016x}")
}

#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum ResumeError {
    #[error("the vehicle has no mission")]
    Empty,
    #[error("item {0} is not in the mission")]
    OutOfRange(u16),
    #[error("item {0} is at or before the takeoff: nothing to skip")]
    NothingToSkip(u16),
}

/// The item to offer by default: the last waypoint reached before the one the
/// vehicle was flying to (`current`), so the leg that was cut short is flown
/// again whole (a survey line keeps all its photos). Resuming at the first
/// waypoint after the takeoff skips nothing, so it is never offered: flying
/// to the second, it offers the second; before that, `current` unchanged
/// (which `rebuild` refuses). The UI's `defaultFrom` does the same.
pub fn default_from(items: &[MissionItem], current: u16) -> u16 {
    let takeoff = items
        .iter()
        .position(|i| is_takeoff(i.command))
        .unwrap_or(0);
    let ok: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(i, it)| {
            *i > takeoff
                && is_nav(it.command)
                && it.has_position()
                && !is_takeoff(it.command)
                && it.command != crate::mission::cmd::NAV_RETURN_TO_LAUNCH
        })
        .map(|(i, _)| i)
        .skip(1)
        .collect();
    let cur = current as usize;
    match ok.first() {
        Some(&first) if cur > first => ok
            .iter()
            .rev()
            .find(|&&i| i < cur)
            .copied()
            .unwrap_or(first) as u16,
        Some(&first) if cur == first => first as u16,
        _ => current,
    }
}

/// Rebuild `items` to resume at `from`. `jump_offset` is what to add to a
/// DO_JUMP target to get the UI index: 0 for ArduPilot (home is item 0 on the
/// vehicle too), 1 for PX4 (its first item is the UI's item 1).
pub fn rebuild(items: &[MissionItem], from: u16, jump_offset: u16) -> Result<Resumed, ResumeError> {
    if items.len() < 2 {
        return Err(ResumeError::Empty);
    }
    let from_i = from as usize;
    if from_i == 0 || from_i >= items.len() {
        return Err(ResumeError::OutOfRange(from));
    }
    let takeoff = items[1..from_i]
        .iter()
        .position(|i| is_takeoff(i.command))
        .map(|p| p + 1);
    // Nothing before the cut but home (and the takeoff): nothing to skip.
    let skipped = items[1..from_i]
        .iter()
        .filter(|i| is_nav(i.command) && !is_takeoff(i.command))
        .count() as u16;
    if skipped == 0 {
        return Err(ResumeError::NothingToSkip(from));
    }

    let mut out = vec![items[0].clone()];
    if let Some(t) = takeoff {
        out.push(items[t].clone());
    }
    // Last setting of each state command before the cut, in mission order.
    let mut last: Vec<((u16, i32), usize)> = Vec::new();
    for (i, it) in items.iter().enumerate().take(from_i).skip(1) {
        if let Some(k) = state_key(it) {
            last.retain(|(lk, _)| *lk != k);
            last.push((k, i));
        }
    }
    last.sort_by_key(|(_, i)| *i);
    // A state command placed before the takeoff stays before it (it was flown
    // on the ground: speed or camera set up first).
    let before_takeoff: Vec<usize> = last
        .iter()
        .map(|(_, i)| *i)
        .filter(|i| takeoff.is_some_and(|t| *i < t))
        .collect();
    let after: Vec<usize> = last
        .iter()
        .map(|(_, i)| *i)
        .filter(|i| !before_takeoff.contains(i))
        .collect();
    if !before_takeoff.is_empty() {
        let tk = out.pop();
        out.extend(before_takeoff.iter().map(|&i| items[i].clone()));
        out.extend(tk);
    }
    out.extend(after.iter().map(|&i| items[i].clone()));
    let carried = last.len() as u16;

    let base = out.len();
    let tail = &items[from_i..];
    let off = jump_offset as usize;
    let target_of = |it: &MissionItem| it.param1.round().max(0.0) as usize + off;
    // Jumps back into the part left out can't be kept. A jump to a dropped
    // jump went there too, so it goes as well.
    let mut dropped = vec![false; tail.len()];
    loop {
        let mut changed = false;
        for (k, it) in tail.iter().enumerate() {
            if dropped[k] || it.command != rc::DO_JUMP {
                continue;
            }
            let t = target_of(it);
            if t < from_i || dropped.get(t - from_i).copied().unwrap_or(false) {
                dropped[k] = true;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    // New index of each kept item from the cut on.
    let mut new_index = vec![0usize; tail.len() + 1];
    let mut n = base;
    for (k, d) in dropped.iter().enumerate() {
        new_index[k] = n;
        if !d {
            n += 1;
        }
    }
    new_index[tail.len()] = n;
    for (k, it) in tail.iter().enumerate() {
        if dropped[k] {
            continue;
        }
        let mut it = it.clone();
        if it.command == rc::DO_JUMP {
            let t = (target_of(&it) - from_i).min(tail.len());
            it.param1 = (new_index[t] - off) as f32;
        }
        out.push(it);
    }
    let dropped_jumps = dropped.iter().filter(|d| **d).count() as u16;
    for it in out.iter_mut() {
        it.current = false;
    }
    renumber(&mut out);
    Ok(Resumed {
        fingerprint: fingerprint(&out),
        verified: false,
        items: out,
        from,
        resume_at: base as u16,
        has_takeoff: takeoff.is_some(),
        skipped,
        carried,
        dropped_jumps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mission::{cmd, FRAME_GLOBAL, FRAME_MISSION};

    fn wp(lat: f64) -> MissionItem {
        MissionItem::waypoint(0, lat, 10.0, 20.0)
    }
    fn do_cmd(command: u16, p1: f32) -> MissionItem {
        MissionItem {
            command,
            frame: FRAME_MISSION,
            param1: p1,
            ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
        }
    }
    fn mission() -> Vec<MissionItem> {
        let mut v = vec![
            MissionItem {
                frame: FRAME_GLOBAL,
                ..MissionItem::waypoint(0, 59.0, 10.0, 0.0)
            },
            MissionItem {
                command: cmd::NAV_TAKEOFF,
                ..MissionItem::waypoint(0, 0.0, 0.0, 15.0)
            },
            do_cmd(rc::DO_CHANGE_SPEED, 1.0),        // 2
            wp(59.001),                              // 3
            do_cmd(rc::DO_SET_CAM_TRIGG_DIST, 20.0), // 4
            wp(59.002),                              // 5
            do_cmd(rc::DO_CHANGE_SPEED, 1.0),        // 6 (replaces 2)
            wp(59.003),                              // 7
            wp(59.004),                              // 8
            do_cmd(rc::DO_JUMP, 7.0),                // 9: back to 7
            wp(59.005),                              // 10
            MissionItem {
                command: cmd::NAV_RETURN_TO_LAUNCH,
                frame: FRAME_MISSION,
                ..MissionItem::waypoint(0, 0.0, 0.0, 0.0)
            }, // 11
        ];
        renumber(&mut v);
        v
    }

    #[test]
    fn keeps_takeoff_and_last_settings() {
        let m = mission();
        let r = rebuild(&m, 8, 0).unwrap();
        let cmds: Vec<u16> = r.items.iter().map(|i| i.command).collect();
        // home, takeoff, trigger dist, speed (the later one), wp 8, jump (dropped), wp 10, RTL
        assert_eq!(
            cmds,
            vec![
                16,
                22,
                rc::DO_SET_CAM_TRIGG_DIST,
                rc::DO_CHANGE_SPEED,
                16,
                16,
                20
            ]
        );
        assert_eq!(r.resume_at, 4);
        assert!((r.items[4].x - 59.004).abs() < 1e-9);
        assert_eq!(r.skipped, 3);
        assert_eq!(r.carried, 2);
        assert_eq!(r.dropped_jumps, 1);
        assert!(r.has_takeoff);
        assert!(r
            .items
            .iter()
            .enumerate()
            .all(|(i, it)| it.seq as usize == i));
    }

    #[test]
    fn jump_after_cut_is_renumbered() {
        let m = mission();
        let r = rebuild(&m, 7, 0).unwrap();
        // home, takeoff, trig, speed, 7, 8, jump->7, 10, rtl
        let j = r.items.iter().find(|i| i.command == rc::DO_JUMP).unwrap();
        assert_eq!(r.resume_at, 4);
        assert_eq!(j.param1, 4.0);
        assert_eq!(r.dropped_jumps, 0);
        // PX4 numbers jump targets without home.
        let mut px4 = m.clone();
        px4[9].param1 = 6.0;
        let r = rebuild(&px4, 7, 1).unwrap();
        let j = r.items.iter().find(|i| i.command == rc::DO_JUMP).unwrap();
        assert_eq!(j.param1, 3.0);
    }

    #[test]
    fn jump_to_dropped_jump_moves_on() {
        let mut m = mission();
        // 10 becomes a jump to the jump at 9 (which jumps before the cut):
        // both go.
        m[10] = do_cmd(rc::DO_JUMP, 9.0);
        renumber(&mut m);
        let r = rebuild(&m, 8, 0).unwrap();
        let cmds: Vec<u16> = r.items.iter().map(|i| i.command).collect();
        assert_eq!(cmds, vec![16, 22, 206, 178, 16, 20]);
        assert_eq!(r.dropped_jumps, 2);
        // A forward jump past a dropped jump lands on the same item.
        let mut m = mission();
        m.insert(8, do_cmd(rc::DO_JUMP, 11.0)); // 8: jump to 11 (wp 59.005 after the shift)
        renumber(&mut m);
        let r = rebuild(&m, 8, 0).unwrap();
        // home, takeoff, trig, speed, jump(->6), wp 59.004, wp 59.005, rtl
        let cmds: Vec<u16> = r.items.iter().map(|i| i.command).collect();
        assert_eq!(cmds, vec![16, 22, 206, 178, rc::DO_JUMP, 16, 16, 20]);
        assert_eq!(r.items[4].param1, 6.0);
        assert!((r.items[6].x - 59.005).abs() < 1e-9);
    }

    #[test]
    fn refuses_nothing_to_skip() {
        let m = mission();
        assert_eq!(rebuild(&m, 3, 0), Err(ResumeError::NothingToSkip(3)));
        assert_eq!(rebuild(&m, 0, 0), Err(ResumeError::OutOfRange(0)));
        assert_eq!(rebuild(&m, 12, 0), Err(ResumeError::OutOfRange(12)));
        assert_eq!(rebuild(&m[..1], 1, 0), Err(ResumeError::Empty));
    }

    #[test]
    fn no_takeoff_mission() {
        let mut m = mission();
        m.remove(1);
        renumber(&mut m);
        let r = rebuild(&m, 6, 0).unwrap();
        assert!(!r.has_takeoff);
        assert_eq!(r.items[0].command, 16);
        assert_eq!(r.items[1].command, rc::DO_SET_CAM_TRIGG_DIST);
    }

    #[test]
    fn settings_before_takeoff_stay_before_it() {
        let mut m = mission();
        m.insert(1, do_cmd(rc::DO_SET_SERVO, 9.0));
        renumber(&mut m);
        let r = rebuild(&m, 9, 0).unwrap();
        let cmds: Vec<u16> = r.items.iter().map(|i| i.command).collect();
        assert_eq!(&cmds[..5], &[16, rc::DO_SET_SERVO, 22, 206, 178]);
    }

    #[test]
    fn video_streams_are_kept_apart() {
        let mut m = mission();
        m.insert(3, do_cmd(rc::VIDEO_START_CAPTURE, 1.0));
        m.insert(4, do_cmd(rc::VIDEO_START_CAPTURE, 2.0));
        m.insert(5, do_cmd(rc::VIDEO_STOP_CAPTURE, 2.0));
        renumber(&mut m);
        let r = rebuild(&m, 10, 0).unwrap();
        let video: Vec<(u16, f32)> = r
            .items
            .iter()
            .filter(|i| i.command >= 2500)
            .map(|i| (i.command, i.param1))
            .collect();
        assert_eq!(video, vec![(2500, 1.0), (2501, 2.0)]);
    }

    #[test]
    fn fingerprint_ignores_home_only() {
        let m = mission();
        let mut moved = m.clone();
        moved[0].x += 0.01;
        assert_eq!(fingerprint(&m), fingerprint(&moved));
        let mut other = m.clone();
        other[5].x += 1e-5;
        assert_ne!(fingerprint(&m), fingerprint(&other));
        assert_ne!(fingerprint(&m), fingerprint(&m[..m.len() - 1]));
        let r = rebuild(&m, 7, 0).unwrap();
        assert_eq!(r.fingerprint, fingerprint(&r.items));
    }

    #[test]
    fn default_is_last_reached() {
        let m = mission();
        // Flying to 7: the last waypoint reached is 5.
        assert_eq!(default_from(&m, 7), 5);
        // Flying to the first waypoint: nothing reached after takeoff.
        assert_eq!(default_from(&m, 3), 3);
        // Flying to the second: resuming at the first would skip nothing.
        assert_eq!(default_from(&m, 5), 5);
        assert_eq!(default_from(&m, 10), 8);
        assert_eq!(default_from(&m, 0), 0);
    }
}
