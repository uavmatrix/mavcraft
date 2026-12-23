//! Replay of a `.tlog`: the playback clock, and a one-pass analysis of the
//! log for the timeline (mode changes, arming, errors, bookmarks) and the
//! map (the whole track).

use std::collections::HashMap;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{MavMessage, MavModeFlag};
use serde::Serialize;

use super::oplog::{self, OpEntry};
use super::tlog::{FrameRef, Tlog};
use crate::autopilot::{self, Firmware, VehicleClass};
use crate::livefields::{named_value_name, NAMED_MAX};
use crate::statustext::LogTexts;

pub const MIN_SPEED: f64 = 0.25;
pub const MAX_SPEED: f64 = 20.0;

/// Where playback is, for the UI.
#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct ReplayState {
    pub playing: bool,
    pub speed: f64,
    pub pos_us: u64,
    pub start_us: u64,
    pub end_us: u64,
}

struct Clock {
    playing: bool,
    speed: f64,
    /// Log time at `anchor`.
    anchor_pos: u64,
    anchor: Instant,
    start: u64,
    end: u64,
    /// A seek the player hasn't done yet.
    seek: Option<u64>,
}

impl Clock {
    fn pos(&self) -> u64 {
        if !self.playing {
            return self.anchor_pos;
        }
        let dt = self.anchor.elapsed().as_secs_f64() * self.speed * 1e6;
        (self.anchor_pos + dt as u64).min(self.end)
    }

    fn reanchor(&mut self) {
        self.anchor_pos = self.pos();
        self.anchor = Instant::now();
    }
}

/// The playback clock, shared by the player thread, the UI commands and the
/// replayed video. Log time runs at `speed` × wall time while playing.
pub struct ReplayClock {
    c: Mutex<Clock>,
    cv: Condvar,
}

impl ReplayClock {
    pub fn new(start: u64, end: u64) -> Self {
        Self {
            c: Mutex::new(Clock {
                playing: false,
                speed: 1.0,
                anchor_pos: start,
                anchor: Instant::now(),
                start,
                end,
                seek: None,
            }),
            cv: Condvar::new(),
        }
    }

    pub fn pos(&self) -> u64 {
        self.c.lock().unwrap().pos()
    }

    pub fn state(&self) -> ReplayState {
        let c = self.c.lock().unwrap();
        ReplayState {
            playing: c.playing,
            speed: c.speed,
            pos_us: c.pos(),
            start_us: c.start,
            end_us: c.end,
        }
    }

    pub fn play(&self, on: bool) {
        let mut c = self.c.lock().unwrap();
        c.reanchor();
        // Play at the end starts over.
        if on && c.anchor_pos >= c.end {
            c.anchor_pos = c.start;
            c.seek = Some(c.start);
        }
        c.playing = on;
        self.cv.notify_all();
    }

    pub fn set_speed(&self, speed: f64) {
        let mut c = self.c.lock().unwrap();
        c.reanchor();
        c.speed = speed.clamp(MIN_SPEED, MAX_SPEED);
        self.cv.notify_all();
    }

    pub fn seek(&self, t_us: u64) {
        let mut c = self.c.lock().unwrap();
        let t = t_us.clamp(c.start, c.end);
        c.anchor_pos = t;
        c.anchor = Instant::now();
        c.seek = Some(t);
        self.cv.notify_all();
    }

    /// Take a pending seek (player thread).
    pub fn take_seek(&self) -> Option<u64> {
        self.c.lock().unwrap().seek.take()
    }

    /// Stop at the end of the log (player thread).
    pub fn reached_end(&self) {
        let mut c = self.c.lock().unwrap();
        c.anchor_pos = c.end;
        c.playing = false;
    }

    /// Sleep up to `max`, waking early on any control change.
    pub fn wait(&self, max: Duration) {
        let c = self.c.lock().unwrap();
        let _ = self.cv.wait_timeout(c, max);
    }

    pub fn speed(&self) -> f64 {
        self.c.lock().unwrap().speed
    }

    pub fn playing(&self) -> bool {
        self.c.lock().unwrap().playing
    }

    /// Wake waiting threads (on close).
    pub fn notify(&self) {
        self.cv.notify_all();
    }
}

/// A stretch of the flight in one mode.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ModeSpan {
    pub t_us: u64,
    pub mode: String,
    pub armed: bool,
}

/// A warning or error the vehicle reported.
#[derive(Debug, Clone, Serialize)]
pub struct LogMessage {
    pub t_us: u64,
    pub severity: u8,
    pub text: String,
}

/// Everything the replay UI shows besides live telemetry.
#[derive(Debug, Clone, Serialize)]
pub struct ReplayInfo {
    pub path: String,
    pub name: String,
    pub start_us: u64,
    pub end_us: u64,
    pub frames: usize,
    pub sysid: u8,
    pub compid: u8,
    pub firmware: Option<Firmware>,
    pub class: Option<VehicleClass>,
    /// Mode and arming changes, in order.
    pub modes: Vec<ModeSpan>,
    /// Status texts of severity warning (4) or worse.
    pub messages: Vec<LogMessage>,
    /// The operator log: commands, mode changes, parameter writes, bookmarks.
    pub ops: Vec<OpEntry>,
    /// The whole track as `[t_s_from_start, lat, lon]`, at most ~4000 points.
    pub track: Vec<[f64; 3]>,
}

/// The vehicle a log is about: the first autopilot heartbeat that isn't a GCS.
/// A log recorded only over a high latency link has no heartbeats: then the
/// first HIGH_LATENCY2.
pub fn find_vehicle(log: &Tlog) -> Option<(u8, u8)> {
    let first = |id: u32| {
        log.frames
            .iter()
            .filter(|f| f.msgid == id)
            .find_map(|f| match log.decode(f)? {
                (h, MavMessage::HEARTBEAT(hb))
                    if autopilot::is_vehicle_heartbeat(hb.autopilot, hb.mavtype) =>
                {
                    Some((h.system_id as u8, h.component_id))
                }
                (h, MavMessage::HIGH_LATENCY2(_)) => Some((h.system_id as u8, h.component_id)),
                _ => None,
            })
    };
    first(0).or_else(|| first(HIGH_LATENCY2))
}

const HIGH_LATENCY2: u32 = 235;
/// A HIGH_LATENCY2 counts while the vehicle's own heartbeats have been
/// missing this long (it was heard only over the high latency link).
const HL_AFTER_US: u64 = 5_000_000;

/// Read the log once for the timeline and the map.
pub fn analyze(log: &Tlog) -> ReplayInfo {
    let (sysid, compid) = find_vehicle(log).unwrap_or((0, 0));
    let mut modes: Vec<ModeSpan> = Vec::new();
    let mut joiner = LogTexts::default();
    let mut texts = Vec::new();
    let mut track_full: Vec<[f64; 3]> = Vec::new();
    let mut fw = None;
    let mut class = None;
    let start = log.start_us();
    let mut real_hb: Option<u64> = None;
    let mut armed_now = false;
    for f in &log.frames {
        if f.sysid != sysid || !matches!(f.msgid, 0 | 33 | 253 | HIGH_LATENCY2) {
            continue;
        }
        if f.msgid != 253 && f.compid != compid {
            continue;
        }
        let Some((_, msg)) = log.decode(f) else {
            continue;
        };
        // Over a high latency link only: its HIGH_LATENCY2 gives the mode
        // and the position.
        let msg = match msg {
            MavMessage::HEARTBEAT(h) => {
                real_hb = Some(f.t_us);
                MavMessage::HEARTBEAT(h)
            }
            MavMessage::HIGH_LATENCY2(h) => {
                if real_hb.is_some_and(|t| f.t_us.saturating_sub(t) <= HL_AFTER_US) {
                    continue;
                }
                if h.latitude != 0 || h.longitude != 0 {
                    track_full.push([
                        (f.t_us - start) as f64 / 1e6,
                        h.latitude as f64 / 1e7,
                        h.longitude as f64 / 1e7,
                    ]);
                }
                MavMessage::HEARTBEAT(crate::high_latency::heartbeat_from(&h, armed_now))
            }
            m => m,
        };
        match msg {
            MavMessage::HEARTBEAT(h) => {
                let w = Firmware::from_autopilot(h.autopilot);
                let c = VehicleClass::from_mav_type(h.mavtype);
                fw = Some(w);
                class = Some(c);
                let mode = autopilot::mode_name(w, c, h.custom_mode).to_string();
                let armed = h
                    .base_mode
                    .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                armed_now = armed;
                if modes
                    .last()
                    .is_none_or(|m| m.mode != mode || m.armed != armed)
                {
                    modes.push(ModeSpan {
                        t_us: f.t_us,
                        mode,
                        armed,
                    });
                }
            }
            MavMessage::GLOBAL_POSITION_INT(p) if p.lat != 0 || p.lon != 0 => {
                track_full.push([
                    (f.t_us - start) as f64 / 1e6,
                    p.lat as f64 / 1e7,
                    p.lon as f64 / 1e7,
                ]);
            }
            MavMessage::STATUSTEXT(s) => texts.extend(joiner.push(f.compid, &s, f.t_us)),
            _ => {}
        }
    }
    texts.extend(joiner.finish());
    texts.sort_by_key(|t| t.0);
    let messages = texts
        .into_iter()
        .filter(|t| t.1 <= 4)
        .map(|(t_us, severity, text)| LogMessage {
            t_us,
            severity,
            text,
        })
        .collect();
    let mut ops = oplog::read(&oplog::ops_path(&log.path));
    for o in &mut ops {
        o.t_us = log.on_timeline(o.t_us);
    }
    ops.sort_by_key(|o| o.t_us);
    let step = track_full.len().div_ceil(4000).max(1);
    let mut track: Vec<[f64; 3]> = track_full.iter().step_by(step).copied().collect();
    if let (Some(last), Some(t)) = (track_full.last(), track.last()) {
        if last != t {
            track.push(*last);
        }
    }
    ReplayInfo {
        path: log.path.display().to_string(),
        name: log
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        start_us: start,
        end_us: log.end_us(),
        frames: log.frames.len(),
        sysid,
        compid,
        firmware: fw,
        class,
        modes,
        messages,
        ops,
        track,
    }
}

/// Which one a message is about, when the vehicle sends the same message for
/// several batteries, output groups or rangefinders in turn.
fn one_of_several(log: &Tlog, f: &FrameRef) -> u8 {
    // Decoding is only worth it for these.
    if !matches!(f.msgid, 36 | 132 | 147 | 290 | 291 | 370 | 372) {
        return 0;
    }
    match log.decode(f) {
        Some((_, MavMessage::SERVO_OUTPUT_RAW(m))) => m.port,
        Some((_, MavMessage::DISTANCE_SENSOR(m))) => m.orientation as u8,
        Some((_, MavMessage::BATTERY_STATUS(m))) => m.id,
        Some((_, MavMessage::SMART_BATTERY_INFO(m))) => m.id,
        Some((_, MavMessage::BATTERY_INFO(m))) => m.id,
        Some((_, MavMessage::ESC_INFO(m))) => m.index,
        Some((_, MavMessage::ESC_STATUS(m))) => m.index,
        _ => 0,
    }
}

/// The frames to apply, in order, to rebuild the vehicle state at frame
/// `target` without replaying everything before it: the latest of each
/// message type (most state is "last value wins"), the last 200 status
/// texts, every parameter value and the latest of each named value (by name).
/// "Latest" is per component: a companion computer, gimbal or camera shares
/// the vehicle's system id and sends its own HEARTBEAT, ATTITUDE..., and the
/// autopilot's last one must not be lost behind it.
/// Fast enough to run on every scrub.
pub fn seek_plan(log: &Tlog, target: usize, sysid: u8) -> Vec<usize> {
    // (message, component, which one of several)
    let mut latest: HashMap<(u32, u8, u8), usize> = HashMap::new();
    let mut named: HashMap<(u32, String), usize> = HashMap::new();
    let mut texts = 0;
    let mut out = Vec::new();
    for i in (0..target.min(log.frames.len())).rev() {
        let f = &log.frames[i];
        if f.sysid != sysid {
            continue;
        }
        match f.msgid {
            22 => out.push(i), // PARAM_VALUE
            // NAMED_VALUE_FLOAT, NAMED_VALUE_INT: one per name.
            251 | 252 => {
                let name = log.decode(f).and_then(|(_, m)| match m {
                    MavMessage::NAMED_VALUE_FLOAT(n) => named_value_name(n.name.as_ref()),
                    MavMessage::NAMED_VALUE_INT(n) => named_value_name(n.name.as_ref()),
                    _ => None,
                });
                match name {
                    Some(n) if named.len() < 2 * NAMED_MAX => {
                        named.entry((f.msgid, n)).or_insert(i);
                    }
                    Some(_) => {}
                    None => {
                        latest.entry((f.msgid, f.compid, 0)).or_insert(i);
                    }
                }
            }
            253 => {
                if texts < 200 {
                    texts += 1;
                    out.push(i);
                }
            }
            id => {
                let which = one_of_several(log, f);
                latest.entry((id, f.compid, which)).or_insert(i);
            }
        }
    }
    out.extend(latest.into_values());
    out.extend(named.into_values());
    out.sort_unstable();
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::logging::tlog::encode;
    use mavlink::dialects::ardupilotmega::*;
    use mavlink::MavHeader;

    fn frame(data: &mut Vec<u8>, t: u64, seq: u8, msg: MavMessage) {
        data.extend_from_slice(&t.to_be_bytes());
        data.extend_from_slice(&encode(
            MavHeader {
                system_id: 1,
                component_id: 1,
                sequence: seq,
            },
            &msg,
        ));
    }

    pub(crate) fn hb(mode: u32, armed: bool) -> MavMessage {
        MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            custom_mode: mode,
            mavtype: MavType::MAV_TYPE_QUADROTOR,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            base_mode: if armed {
                MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED
            } else {
                MavModeFlag::empty()
            },
            system_status: MavState::MAV_STATE_ACTIVE,
            mavlink_version: 3,
        })
    }

    pub(crate) fn pos(lat: f64, lon: f64) -> MavMessage {
        MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
            time_boot_ms: 0,
            lat: (lat * 1e7) as i32,
            lon: (lon * 1e7) as i32,
            alt: 100_000,
            relative_alt: 10_000,
            vx: 0,
            vy: 0,
            vz: 0,
            hdg: 9000,
        })
    }

    #[test]
    fn timeline_and_track() {
        let t0 = 1_764_850_000_000_000u64;
        let mut d = Vec::new();
        frame(&mut d, t0, 0, hb(0, false)); // STABILIZE
        frame(&mut d, t0 + 1_000_000, 1, hb(0, false));
        frame(&mut d, t0 + 2_000_000, 2, hb(4, true)); // GUIDED, armed
        for i in 0..10 {
            frame(
                &mut d,
                t0 + 2_100_000 + i * 100_000,
                3 + i as u8,
                pos(59.9 + i as f64 * 1e-4, 10.7),
            );
        }
        frame(&mut d, t0 + 4_000_000, 20, hb(6, true)); // RTL
        let log = Tlog::from_bytes(d);
        let info = analyze(&log);
        assert_eq!(info.sysid, 1);
        let m: Vec<_> = info
            .modes
            .iter()
            .map(|m| (m.mode.as_str(), m.armed))
            .collect();
        assert_eq!(m, [("STABILIZE", false), ("GUIDED", true), ("RTL", true)]);
        assert_eq!(info.track.len(), 10);
        assert!((info.track[0][0] - 2.1).abs() < 1e-6);
        // Seeking to the end needs one heartbeat and one position.
        let plan = seek_plan(&log, log.frames.len(), 1);
        assert_eq!(plan.len(), 2);
        assert_eq!(plan, vec![12, 13]);
    }

    #[test]
    fn seek_keeps_the_autopilot_heartbeat_behind_a_companion() {
        let t0 = 1_764_850_000_000_000u64;
        let mut d = Vec::new();
        frame(&mut d, t0, 0, hb(4, true)); // autopilot: GUIDED, armed
                                           // A companion computer on the vehicle's system id, after it.
        let companion = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            mavtype: MavType::MAV_TYPE_ONBOARD_CONTROLLER,
            autopilot: MavAutopilot::MAV_AUTOPILOT_INVALID,
            system_status: MavState::MAV_STATE_ACTIVE,
            mavlink_version: 3,
            ..Default::default()
        });
        d.extend_from_slice(&(t0 + 500_000).to_be_bytes());
        d.extend_from_slice(&encode(
            MavHeader {
                system_id: 1,
                component_id: 191,
                sequence: 0,
            },
            &companion,
        ));
        let log = Tlog::from_bytes(d);
        assert_eq!(log.frames.len(), 2);
        let plan = seek_plan(&log, log.frames.len(), 1);
        assert_eq!(plan, vec![0, 1], "both heartbeats, the autopilot's first");
    }

    fn nvf(name: &str, value: f32) -> MavMessage {
        let mut n = [0u8; 10];
        n[..name.len()].copy_from_slice(name.as_bytes());
        MavMessage::NAMED_VALUE_FLOAT(NAMED_VALUE_FLOAT_DATA {
            time_boot_ms: 0,
            value,
            name: n.into(),
        })
    }

    fn hl2(mode: u16, armed: bool, lat: f64) -> MavMessage {
        let base = if armed { 0x81u8 } else { 0x01 };
        MavMessage::HIGH_LATENCY2(HIGH_LATENCY2_DATA {
            latitude: (lat * 1e7) as i32,
            longitude: (10.7 * 1e7) as i32,
            custom_mode: mode,
            custom0: base as i8,
            mavtype: MavType::MAV_TYPE_QUADROTOR,
            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
            ..Default::default()
        })
    }

    #[test]
    fn high_latency_fills_the_gap() {
        let t0 = 1_764_850_000_000_000u64;
        let mut d = Vec::new();
        frame(&mut d, t0, 0, hb(3, true)); // AUTO
                                           // Normal link lost; the satellite link sends every 5 s.
        frame(&mut d, t0 + 1_000_000, 1, hl2(3, true, 59.9)); // heartbeats still fresh: ignored
        frame(&mut d, t0 + 10_000_000, 2, hl2(3, true, 59.91));
        frame(&mut d, t0 + 15_000_000, 3, hl2(6, true, 59.92)); // RTL
        let log = Tlog::from_bytes(d);
        let info = analyze(&log);
        let m: Vec<_> = info
            .modes
            .iter()
            .map(|m| (m.mode.as_str(), m.armed))
            .collect();
        assert_eq!(m, [("AUTO", true), ("RTL", true)]);
        assert_eq!(info.track.len(), 2);
    }

    #[test]
    fn satellite_only_log() {
        let t0 = 1_764_850_000_000_000u64;
        let mut d = Vec::new();
        frame(&mut d, t0, 0, hl2(5, false, 59.9)); // LOITER
        frame(&mut d, t0 + 5_000_000, 1, hl2(5, true, 59.9));
        let log = Tlog::from_bytes(d);
        assert_eq!(find_vehicle(&log), Some((1, 1)));
        let info = analyze(&log);
        assert_eq!(info.sysid, 1);
        assert_eq!(info.modes.len(), 2);
        assert_eq!(info.modes[0].mode, "LOITER");
        assert!(info.modes[1].armed);
    }

    #[test]
    fn seek_keeps_each_battery_and_output_group() {
        let t0 = 1_764_850_000_000_000u64;
        let bat = |id| {
            MavMessage::BATTERY_STATUS(BATTERY_STATUS_DATA {
                id,
                ..Default::default()
            })
        };
        let out = |port| {
            MavMessage::SERVO_OUTPUT_RAW(SERVO_OUTPUT_RAW_DATA {
                port,
                ..Default::default()
            })
        };
        let mut d = Vec::new();
        let mut seq = 0;
        for _ in 0..2 {
            for m in [bat(0), bat(1), out(0), out(1)] {
                frame(&mut d, t0 + 100_000 * u64::from(seq), seq, m);
                seq += 1;
            }
        }
        let log = Tlog::from_bytes(d);
        let plan = seek_plan(&log, log.frames.len(), 1);
        assert_eq!(plan, vec![4, 5, 6, 7]);
    }

    #[test]
    fn long_texts_are_joined() {
        let t0 = 1_764_850_000_000_000u64;
        let text = |id, chunk_seq, t: &str| {
            MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                severity: MavSeverity::MAV_SEVERITY_CRITICAL,
                text: t.into(),
                id,
                chunk_seq,
            })
        };
        let a = "PreArm: Battery 1 is below the lowest voltage that ";
        let mut d = Vec::new();
        frame(&mut d, t0, 0, hb(0, false));
        frame(&mut d, t0 + 1000, 1, text(7, 0, &a[..50]));
        frame(&mut d, t0 + 2000, 2, text(7, 1, " arming allows"));
        frame(&mut d, t0 + 3000, 3, text(8, 0, &a[..50])); // the rest got lost
        frame(&mut d, t0 + 4000, 4, text(0, 0, "Short"));
        let info = analyze(&Tlog::from_bytes(d));
        let got: Vec<_> = info.messages.iter().map(|m| m.text.as_str()).collect();
        assert_eq!(
            got,
            [
                "PreArm: Battery 1 is below the lowest voltage that arming allows",
                "PreArm: Battery 1 is below the lowest voltage that …",
                "Short"
            ]
        );
    }

    #[test]
    fn seek_keeps_each_named_value() {
        let t0 = 1_764_850_000_000_000u64;
        let mut d = Vec::new();
        frame(&mut d, t0, 0, hb(0, false));
        for i in 0..3u64 {
            let t = t0 + 100_000 * (i + 1);
            frame(&mut d, t, 1 + 3 * i as u8, nvf("temp", i as f32));
            frame(&mut d, t, 2 + 3 * i as u8, nvf("rpm", 1000.0 + i as f32));
            frame(&mut d, t, 3 + 3 * i as u8, nvf("tank", 9.0 - i as f32));
        }
        let log = Tlog::from_bytes(d);
        let plan = seek_plan(&log, log.frames.len(), 1);
        // The heartbeat and the last of each of the three names.
        assert_eq!(plan, vec![0, 7, 8, 9]);
    }

    #[test]
    fn clock() {
        let c = ReplayClock::new(1_000, 1_000_000_000);
        assert_eq!(c.pos(), 1_000);
        c.set_speed(100.0);
        assert_eq!(c.speed(), MAX_SPEED);
        c.seek(500_000);
        assert_eq!(c.take_seek(), Some(500_000));
        assert_eq!(c.take_seek(), None);
        c.play(true);
        std::thread::sleep(Duration::from_millis(50));
        let p = c.pos();
        // 50 ms at 20x = 1 s of log time.
        assert!(p > 500_000 + 800_000 && p < 500_000 + 3_000_000, "{p}");
        c.play(false);
        let p = c.pos();
        std::thread::sleep(Duration::from_millis(20));
        assert_eq!(c.pos(), p);
    }
}
