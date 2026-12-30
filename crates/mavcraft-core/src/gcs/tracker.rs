//! Antenna trackers on the links: find them, feed them the tracked vehicle's
//! position, point them at a vehicle, start and stop tracking.
//!
//! ArduPilot's AntennaTracker listens for the HEARTBEAT, GLOBAL_POSITION_INT
//! and SCALED_PRESSURE of the vehicle whose id is in its `SYSID_TARGET`
//! parameter. When the tracker and the vehicle are on different links (a
//! tracker on USB, the vehicle on a radio), the GCS passes those messages on
//! with the vehicle's own header, so the tracker sees them as from the vehicle.

use std::collections::BTreeMap;
use std::sync::atomic::Ordering;
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;

use super::{CoreEvent, Gcs, LinkRef};
use crate::tracker::{self, Entry, TrackerView};
use crate::Error;

/// Messages a tracker reads from the vehicle it tracks.
fn feeds_tracker(msg: &MavMessage) -> bool {
    matches!(
        msg,
        MavMessage::HEARTBEAT(_)
            | MavMessage::GLOBAL_POSITION_INT(_)
            | MavMessage::SCALED_PRESSURE(_)
    )
}

impl Gcs {
    /// Called for every live message: keeps the trackers' state and passes
    /// the tracked vehicle's position on to trackers on other links.
    pub(crate) fn tracker_on_message(&self, hdr: &MavHeader, msg: &MavMessage, src: &LinkRef) {
        let sysid = hdr.system_id as u8;
        let mut found = false;
        let mut forward = Vec::new();
        {
            let mut s = self.inner.trackers.lock().unwrap();
            if let MavMessage::HEARTBEAT(h) = msg {
                if tracker::is_tracker(h.autopilot, h.mavtype) {
                    let e = s.trackers.entry(sysid).or_insert_with(|| {
                        found = true;
                        Entry::new(hdr.component_id, src.id, src.url.clone(), src.conn.clone())
                    });
                    // Moved to another link (reconnected): talk to it there.
                    if e.link_id != src.id {
                        e.link_id = src.id;
                        e.link_url = src.url.clone();
                        e.conn = src.conn.clone();
                    }
                }
            }
            // The tracker's own messages, on its own link. A vehicle with the
            // same id on another link is still a vehicle.
            if let Some(e) = s.trackers.get_mut(&sysid).filter(|e| e.link_id == src.id) {
                if e.compid == hdr.component_id {
                    e.apply(msg);
                    if let MavMessage::PARAM_VALUE(p) = msg {
                        if crate::params::id_str(&p.param_id) == "SYSID_TARGET" {
                            e.target_set = Some(p.param_value.round() as u8);
                        }
                    }
                    if let MavMessage::MISSION_ACK(a) = msg {
                        e.mission_ack = Some((Instant::now(), a.mavtype));
                    }
                }
            } else if feeds_tracker(msg) && !s.trackers.is_empty() {
                self.tracker_forwards(hdr, msg, src, &mut s, &mut forward);
            }
        }
        if found {
            self.emit(CoreEvent::TrackerFound { sysid });
            let me = self.clone();
            thread::spawn(move || me.tracker_streams(sysid));
        }
        // View only: the tracker is a vehicle too, so it isn't driven from here.
        if self.view_only() {
            forward.clear();
        }
        for c in forward {
            // The vehicle's header, so the tracker takes it as the vehicle's.
            let _ = c.send(hdr, msg);
        }
    }

    /// Trackers on other links that should hear this message from vehicle
    /// `hdr.system_id`: count it and collect their connections.
    fn tracker_forwards(
        &self,
        hdr: &MavHeader,
        msg: &MavMessage,
        src: &LinkRef,
        s: &mut tracker::Store,
        out: &mut Vec<std::sync::Arc<crate::link::Connection>>,
    ) {
        let sysid = hdr.system_id as u8;
        // Only the vehicle's own autopilot, on its own link.
        let own = self
            .inner
            .fleet
            .lock()
            .unwrap()
            .vehicles
            .get(&sysid)
            .is_some_and(|v| v.link_id == src.id && v.compid == hdr.component_id);
        if !own {
            return;
        }
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        for e in s.trackers.values_mut() {
            let target = e.target.or((active != 0).then_some(active));
            if target == Some(sysid) && e.link_id != src.id {
                if matches!(msg, MavMessage::GLOBAL_POSITION_INT(_)) {
                    e.forwarded += 1;
                    e.last_forward = Some(Instant::now());
                }
                out.push(e.conn.clone());
            }
        }
    }

    /// Ask a tracker for where it points (ATTITUDE, NAV_CONTROLLER_OUTPUT)
    /// and its own position.
    fn tracker_streams(&self, sysid: u8) {
        let Some((conn, comp)) = self.tracker_conn(sysid) else {
            return;
        };
        // ATTITUDE, NAV_CONTROLLER_OUTPUT, GLOBAL_POSITION_INT, SERVO_OUTPUT_RAW.
        for (id, hz) in [(30u32, 5.0f32), (62, 5.0), (33, 1.0), (36, 4.0)] {
            let _ = self.tx(
                &conn,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: id as f32,
                    param2: 1_000_000.0 / hz,
                    command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                    target_system: sysid,
                    target_component: comp,
                    ..Default::default()
                }),
            );
        }
        if let Some(e) = self.inner.trackers.lock().unwrap().trackers.get_mut(&sysid) {
            e.streams_asked = Some(Instant::now());
        }
    }

    fn tracker_conn(&self, sysid: u8) -> Option<(std::sync::Arc<crate::link::Connection>, u8)> {
        let s = self.inner.trackers.lock().unwrap();
        s.trackers.get(&sysid).map(|e| (e.conn.clone(), e.compid))
    }

    /// Once a second: drop trackers whose link closed, ask again for
    /// streams that didn't come, and keep `SYSID_TARGET` on the vehicle the
    /// tracker should follow.
    pub(crate) fn tracker_tick(&self) {
        if self.is_replaying() {
            return;
        }
        let links: Vec<u32> = {
            let mut ids = Vec::new();
            if let Some(l) = self.inner.link.lock().unwrap().as_ref() {
                ids.push(l.id);
            }
            ids.extend(self.inner.extra_links.lock().unwrap().iter().map(|l| l.id));
            ids
        };
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        let mut streams = Vec::new();
        let mut retarget = Vec::new();
        let mut gone = Vec::new();
        {
            let mut s = self.inner.trackers.lock().unwrap();
            s.trackers.retain(|sys, e| {
                let keep =
                    links.contains(&e.link_id) && e.last_seen.elapsed() < Duration::from_secs(60);
                if !keep {
                    gone.push(*sys);
                }
                keep
            });
            for (sys, e) in s.trackers.iter_mut() {
                if e.last_seen.elapsed() > tracker::LOST_AFTER {
                    continue;
                }
                if e.wants_streams() {
                    streams.push(*sys);
                }
                let want = e.target.or((active != 0).then_some(active));
                if let Some(t) = want.filter(|t| e.target_set != Some(*t)) {
                    retarget.push((*sys, e.conn.clone(), e.compid, t));
                }
            }
        }
        for sys in gone {
            self.emit(CoreEvent::TrackerLost { sysid: sys });
        }
        for sys in streams {
            self.tracker_streams(sys);
        }
        for (sys, conn, comp, t) in retarget {
            // ArduPilot reads the value as a float whatever the type says.
            let _ = self.tx(
                &conn,
                &MavMessage::PARAM_SET(PARAM_SET_DATA {
                    param_value: t as f32,
                    target_system: sys,
                    target_component: comp,
                    param_id: "SYSID_TARGET".into(),
                    param_type: MavParamType::MAV_PARAM_TYPE_INT16,
                }),
            );
        }
    }

    /// Every tracker heard, with where it points.
    pub fn trackers(&self) -> Vec<TrackerView> {
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        let s = self.inner.trackers.lock().unwrap();
        s.trackers
            .iter()
            .map(|(sys, e)| e.view(*sys, active))
            .collect()
    }

    /// Feed tracker `sysid` this vehicle, or the active vehicle with `None`.
    pub fn tracker_set_target(&self, sysid: u8, target: Option<u8>) -> Result<(), Error> {
        if let Some(t) = target {
            if !self.inner.fleet.lock().unwrap().is_tracked(t) {
                return Err(Error::UnknownVehicle(t));
            }
        }
        let mut s = self.inner.trackers.lock().unwrap();
        let e = s
            .trackers
            .get_mut(&sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        e.target = target;
        Ok(())
    }

    /// Switch a tracker's mode: `AUTO` tracks (and arms its servos), `STOP`
    /// holds still. Only AntennaTracker's own mode numbers are used, and only
    /// on a system that says it is a tracker. Waits for its HEARTBEAT to agree.
    pub fn tracker_mode(&self, sysid: u8, name: &str) -> Result<(), Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        let m = tracker::mode(name).ok_or_else(|| Error::UnknownMode(name.into()))?;
        let (conn, comp) = self
            .tracker_conn(sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        // A servo test still waiting for its ACK must not move it again.
        if let Some(e) = self.inner.trackers.lock().unwrap().trackers.get_mut(&sysid) {
            e.mode_gen += 1;
        }
        let is = |me: &Gcs| {
            me.trackers()
                .into_iter()
                .any(|t| t.sysid == sysid && t.mode.eq_ignore_ascii_case(m.name))
        };
        for attempt in 0..3u8 {
            self.tx(
                &conn,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED.bits() as f32,
                    param2: m.custom_mode as f32,
                    command: MavCmd::MAV_CMD_DO_SET_MODE,
                    target_system: sysid,
                    target_component: comp,
                    confirmation: attempt,
                    ..Default::default()
                }),
            )
            .map_err(crate::view_only::io_err)?;
            let t = Instant::now();
            while t.elapsed() < Duration::from_millis(1500) {
                if is(self) {
                    self.op(crate::logging::OpKind::Command {
                        command: format!("TRACKER #{sysid} MODE {}", m.name),
                        params: Vec::new(),
                        result: "accepted".into(),
                    });
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
        Err(Error::Timeout("tracker mode"))
    }

    /// Restart a tracker, so it uses the settings it reads only when it starts.
    /// AntennaTracker refuses while it is armed, so it is stopped first; it
    /// starts in the mode it is set to start in (usually `AUTO`).
    pub fn tracker_restart(&self, sysid: u8) -> Result<(), Error> {
        self.tracker_mode(sysid, "STOP")?;
        let (conn, comp) = self
            .tracker_conn(sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        for attempt in 0..3u8 {
            let sent = Instant::now();
            self.tx(
                &conn,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: 1.0,
                    command: MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
                    target_system: sysid,
                    target_component: comp,
                    confirmation: attempt,
                    ..Default::default()
                }),
            )
            .map_err(crate::view_only::io_err)?;
            while sent.elapsed() < Duration::from_millis(1500) {
                let mut s = self.inner.trackers.lock().unwrap();
                let ack = s.trackers.get_mut(&sysid).and_then(|e| {
                    let r = e
                        .command_ack
                        .filter(|(t, c, _)| {
                            *t >= sent && *c == MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN
                        })
                        .map(|(_, _, r)| r);
                    if r == Some(MavResult::MAV_RESULT_ACCEPTED) {
                        e.restarting();
                    }
                    r
                });
                drop(s);
                match ack {
                    Some(MavResult::MAV_RESULT_ACCEPTED) => {
                        self.op(crate::logging::OpKind::Command {
                            command: format!("TRACKER #{sysid} RESTART"),
                            params: Vec::new(),
                            result: "accepted".into(),
                        });
                        return Ok(());
                    }
                    Some(r) => return Err(Error::Rejected(format!("{r:?}"))),
                    None => thread::sleep(Duration::from_millis(30)),
                }
            }
        }
        Err(Error::Timeout("tracker restart"))
    }

    /// Tell a tracker where it stands (its home): for a tracker without a GPS.
    /// `alt` is metres above mean sea level. AntennaTracker takes it as
    /// mission item 0; one without a GPS uses it after a restart.
    pub fn tracker_set_position(
        &self,
        sysid: u8,
        lat: f64,
        lon: f64,
        alt: f32,
    ) -> Result<(), Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        if !(-90.0..=90.0).contains(&lat)
            || !(-180.0..=180.0).contains(&lon)
            || (lat == 0.0 && lon == 0.0)
        {
            return Err(Error::BadFile("position".into()));
        }
        let (conn, comp) = self
            .tracker_conn(sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        for _ in 0..3 {
            let sent = Instant::now();
            self.tx(
                &conn,
                &MavMessage::MISSION_WRITE_PARTIAL_LIST(MISSION_WRITE_PARTIAL_LIST_DATA {
                    start_index: 0,
                    end_index: 0,
                    target_system: sysid,
                    target_component: comp,
                    ..Default::default()
                }),
            )
            .map_err(crate::view_only::io_err)?;
            thread::sleep(Duration::from_millis(100));
            self.tx(
                &conn,
                &MavMessage::MISSION_ITEM(MISSION_ITEM_DATA {
                    x: lat as f32,
                    y: lon as f32,
                    z: alt,
                    seq: 0,
                    command: MavCmd::MAV_CMD_NAV_WAYPOINT,
                    target_system: sysid,
                    target_component: comp,
                    frame: MavFrame::MAV_FRAME_GLOBAL,
                    ..Default::default()
                }),
            )
            .map_err(crate::view_only::io_err)?;
            while sent.elapsed() < Duration::from_millis(1500) {
                let ack = self
                    .inner
                    .trackers
                    .lock()
                    .unwrap()
                    .trackers
                    .get(&sysid)
                    .and_then(|e| e.mission_ack)
                    .filter(|(t, _)| *t >= sent)
                    .map(|(_, r)| r);
                match ack {
                    Some(MavMissionResult::MAV_MISSION_ACCEPTED) => return Ok(()),
                    Some(r) => return Err(Error::Rejected(format!("{r:?}"))),
                    None => thread::sleep(Duration::from_millis(50)),
                }
            }
        }
        Err(Error::Timeout("tracker position"))
    }

    /// Read these parameters from tracker `sysid`. Names it doesn't have
    /// (outputs a small board lacks) are left out of the answer.
    pub fn tracker_read_params(
        &self,
        sysid: u8,
        names: &[String],
    ) -> Result<BTreeMap<String, f32>, Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        let (conn, comp) = self
            .tracker_conn(sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        let start = Instant::now();
        let got = |me: &Gcs| -> BTreeMap<String, f32> {
            let s = me.inner.trackers.lock().unwrap();
            let Some(e) = s.trackers.get(&sysid) else {
                return BTreeMap::new();
            };
            names
                .iter()
                .filter_map(|n| {
                    e.params
                        .get(n)
                        .filter(|(_, _, t)| *t >= start)
                        .map(|(v, _, _)| (n.clone(), *v))
                })
                .collect()
        };
        for _ in 0..3 {
            let have = got(self);
            let missing: Vec<&String> = names.iter().filter(|n| !have.contains_key(*n)).collect();
            if missing.is_empty() {
                break;
            }
            for n in missing {
                self.tx(
                    &conn,
                    &MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                        param_index: -1,
                        target_system: sysid,
                        target_component: comp,
                        param_id: n.as_str().into(),
                    }),
                )
                .map_err(crate::view_only::io_err)?;
                // Don't flood a slow radio.
                thread::sleep(Duration::from_millis(5));
            }
            let t = Instant::now();
            while t.elapsed() < Duration::from_millis(1000) && got(self).len() < names.len() {
                thread::sleep(Duration::from_millis(30));
            }
        }
        Ok(got(self))
    }

    /// Write one parameter on tracker `sysid` and return what it reports back.
    pub fn tracker_set_param(&self, sysid: u8, name: &str, value: f32) -> Result<f32, Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        if !value.is_finite() || name.is_empty() || name.len() > 16 {
            return Err(Error::Rejected(format!("{name} = {value}")));
        }
        let (conn, comp) = self
            .tracker_conn(sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        let known = self
            .inner
            .trackers
            .lock()
            .unwrap()
            .trackers
            .get(&sysid)
            .and_then(|e| e.params.get(name).map(|p| (p.0, p.1)));
        let ptype = known.map_or(MavParamType::MAV_PARAM_TYPE_REAL32, |k| k.1);
        for _ in 0..3 {
            let sent = Instant::now();
            self.tx(
                &conn,
                &MavMessage::PARAM_SET(PARAM_SET_DATA {
                    param_value: value,
                    target_system: sysid,
                    target_component: comp,
                    param_id: name.into(),
                    param_type: ptype,
                }),
            )
            .map_err(crate::view_only::io_err)?;
            while sent.elapsed() < Duration::from_millis(1500) {
                let back = self
                    .inner
                    .trackers
                    .lock()
                    .unwrap()
                    .trackers
                    .get(&sysid)
                    .and_then(|e| e.params.get(name).copied())
                    .filter(|(_, _, t)| *t >= sent)
                    .map(|(v, _, _)| v);
                if let Some(v) = back {
                    if let Some(e) = self.inner.trackers.lock().unwrap().trackers.get_mut(&sysid) {
                        e.restart.written(name, known.map(|k| k.0), v);
                    }
                    // Integers come back rounded; anything further off was refused.
                    if (v - value).abs() > 1e-3_f32.max(value.abs() * 1e-4) {
                        return Err(Error::Rejected(format!("{name}: {v}")));
                    }
                    self.op(crate::logging::OpKind::Command {
                        command: format!("TRACKER #{sysid} SET {name}"),
                        params: vec![Some(value)],
                        result: "accepted".into(),
                    });
                    return Ok(v);
                }
                thread::sleep(Duration::from_millis(30));
            }
        }
        Err(Error::Timeout("tracker parameter"))
    }

    /// Move one axis of tracker `sysid` to a PWM (`axis` "yaw" or "pitch").
    /// AntennaTracker switches itself to SERVOTEST for it and stays there
    /// until another mode is chosen.
    pub fn tracker_test_servo(&self, sysid: u8, axis: &str, pwm: u16) -> Result<(), Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        let n = tracker::test_axis(axis).ok_or_else(|| Error::Rejected(axis.into()))?;
        if !tracker::TEST_PWM.contains(&pwm) {
            return Err(Error::Rejected(format!("PWM {pwm}")));
        }
        let (conn, comp) = self
            .tracker_conn(sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        // One test at a time, so each ACK answers the request it is taken for.
        let _one = self.inner.tracker_servo_test.lock().unwrap();
        let gen = |me: &Gcs| {
            me.inner
                .trackers
                .lock()
                .unwrap()
                .trackers
                .get(&sysid)
                .map(|e| e.mode_gen)
        };
        let start_gen = gen(self);
        for attempt in 0..3u8 {
            // Stop (or Track) was pressed meanwhile: don't move it again.
            if gen(self) != start_gen {
                return Err(Error::Cancelled);
            }
            let sent = Instant::now();
            self.tx(
                &conn,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: n as f32,
                    param2: pwm as f32,
                    command: MavCmd::MAV_CMD_DO_SET_SERVO,
                    target_system: sysid,
                    target_component: comp,
                    confirmation: attempt,
                    ..Default::default()
                }),
            )
            .map_err(crate::view_only::io_err)?;
            while sent.elapsed() < Duration::from_millis(1500) {
                let ack = self
                    .inner
                    .trackers
                    .lock()
                    .unwrap()
                    .trackers
                    .get(&sysid)
                    .and_then(|e| e.command_ack)
                    .filter(|(t, c, _)| *t >= sent && *c == MavCmd::MAV_CMD_DO_SET_SERVO)
                    .map(|(_, _, r)| r);
                match ack {
                    Some(MavResult::MAV_RESULT_ACCEPTED) => {
                        self.op(crate::logging::OpKind::Command {
                            command: format!("TRACKER #{sysid} TEST {axis}"),
                            params: vec![Some(pwm as f32)],
                            result: "accepted".into(),
                        });
                        return Ok(());
                    }
                    Some(r) => return Err(Error::Rejected(format!("{r:?}"))),
                    None if gen(self) != start_gen => return Err(Error::Cancelled),
                    None => thread::sleep(Duration::from_millis(30)),
                }
            }
        }
        Err(Error::Timeout("tracker servo test"))
    }
}
