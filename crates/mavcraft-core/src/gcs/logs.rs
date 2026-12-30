//! The GCS side of logging and replay: feeding the telemetry log from the
//! link, writing the operator log, and running a `.tlog` as a link source so
//! every view works on replayed data.

use std::collections::HashMap;
use std::net::{SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{
    MavAutopilot, MavCmd, MavMessage, COMMAND_LONG_DATA, HIGH_LATENCY2_DATA,
};
use mavlink::{MAVLinkMessageRaw, MavHeader, MessageData};

use super::{header, ActiveLink, CoreEvent, Gcs, LinkRef};
use crate::autopilot::{Firmware, VehicleClass};
pub(super) use crate::frame_reader::raw_bytes;
use crate::link::Connection;
use crate::logging::oplog::{self, OpWriter};
use crate::logging::replay::{self, ReplayClock};
use crate::logging::{
    now_us, LiveLog, LogOptions, LogStatus, OpEntry, OpKind, ReplayInfo, ReplayState, Tlog,
};
use crate::mission::{MissionItem, MissionType, MissionWritten};
use crate::params::ParamStore;
use crate::state::{Telemetry, VehicleState};
use crate::Error;

/// Replay uses a HIGH_LATENCY2 once the vehicle's own heartbeats have been
/// missing this long (log time).
const HL_REPLAY_AFTER_US: u64 = 5_000_000;

#[derive(Default)]
pub(super) struct Logs {
    live: Mutex<LiveLog>,
    replay: Mutex<Option<Arc<Replay>>>,
    /// Events are held back while a seek rebuilds the state.
    muted: AtomicBool,
    forward: Mutex<Forward>,
}

/// Forwarding of the vehicle's traffic.
#[derive(Default)]
struct Forward {
    /// UDP socket that forwards every frame from the vehicle, when enabled.
    sock: Option<UdpSocket>,
    /// Counts the changes asked for: the latest one wins, also when an
    /// earlier one's name takes longer to look up.
    asked: u64,
}

/// A log being replayed.
pub struct Replay {
    pub log: Tlog,
    pub clock: ReplayClock,
    info: Mutex<ReplayInfo>,
    /// Log time of the vehicle's latest heartbeat, for the link-age display.
    last_hb_us: AtomicU64,
    /// Log time of its latest real HEARTBEAT (not one from a HIGH_LATENCY2).
    real_hb_us: AtomicU64,
    /// It is heard only through HIGH_LATENCY2 at this point of the log.
    on_hl: AtomicBool,
}

impl Replay {
    pub fn info(&self) -> ReplayInfo {
        self.info.lock().unwrap().clone()
    }
}

impl Gcs {
    pub(super) fn events_muted(&self) -> bool {
        self.inner.logs.muted.load(Ordering::Relaxed)
    }

    // ------------------------------------------------------------ live log

    /// Turn the telemetry log on or off and choose its folder.
    pub fn configure_logging(&self, enabled: bool, dir: Option<PathBuf>, opts: LogOptions) {
        self.inner
            .logs
            .live
            .lock()
            .unwrap()
            .configure(enabled, dir, opts);
    }

    pub fn log_status(&self) -> LogStatus {
        self.inner.logs.live.lock().unwrap().status()
    }

    pub fn log_dir(&self) -> Option<PathBuf> {
        self.inner
            .logs
            .live
            .lock()
            .unwrap()
            .dir()
            .map(Path::to_path_buf)
    }

    /// The operator log: of the replayed log while replaying, else the live one.
    pub fn op_log(&self) -> Vec<OpEntry> {
        match self.replay() {
            Some(r) => r.info().ops,
            None => self.inner.logs.live.lock().unwrap().recent(),
        }
    }

    /// Stop forwarding. The number returned is for `set_forward`: once this
    /// was called again, a target set with an earlier number changes nothing.
    pub fn stop_forward(&self) -> u64 {
        let mut f = self.inner.logs.forward.lock().unwrap();
        f.sock = None;
        f.asked += 1;
        f.asked
    }

    /// Forward every frame from the vehicle to `host:port` over UDP. `asked`
    /// is the number `stop_forward` gave: whoever got the traffic before is no
    /// longer who the user wants it to go to, also when this target fails.
    /// Looking up a name can take many seconds: don't call it on the UI thread.
    pub fn set_forward(&self, target: &str, asked: u64) -> Result<(), Error> {
        self.set_forward_with(target, asked, crate::link::udp_target)
    }

    fn set_forward_with(
        &self,
        target: &str,
        asked: u64,
        look_up: impl FnOnce(&str) -> std::io::Result<SocketAddr>,
    ) -> Result<(), Error> {
        let t = target.trim();
        let sock = look_up(t)
            .map_err(|_| Error::BadAddress(t.to_string()))
            .and_then(|addr| {
                let sock = UdpSocket::bind(crate::link::any_port_for(&addr))
                    .map_err(crate::view_only::io_err)?;
                sock.connect(addr).map_err(crate::view_only::io_err)?;
                Ok(sock)
            });
        let mut f = self.inner.logs.forward.lock().unwrap();
        // Another target, or none, was asked for meanwhile: this one's
        // failure is no news either.
        if f.asked == asked {
            f.sock = Some(sock?);
        }
        Ok(())
    }

    /// Send a frame from the vehicle on to the forwarding target, if any.
    pub(super) fn forward_rx(&self, raw: &MAVLinkMessageRaw, src: &LinkRef) {
        let on = self.inner.logs.forward.lock().unwrap().sock.is_some();
        if !on || !self.first_copy(raw, src) {
            return;
        }
        if let Some(sock) = &self.inner.logs.forward.lock().unwrap().sock {
            let _ = sock.send(raw_bytes(raw));
        }
    }

    /// Not the second copy of what a vehicle on two links sends.
    fn first_copy(&self, raw: &MAVLinkMessageRaw, src: &LinkRef) -> bool {
        let (sysid, compid) = (raw.system_id() as u8, raw.component_id());
        let mut fleet = self.inner.fleet.lock().unwrap();
        fleet.taken_from(sysid, compid, src.id)
    }

    fn log_raw(&self, raw: &MAVLinkMessageRaw, src: &LinkRef) {
        // A satellite link's own summary is no copy of what the other sends.
        if raw.message_id() != HIGH_LATENCY2_DATA::ID && !self.first_copy(raw, src) {
            return;
        }
        let started = self.inner.logs.live.lock().unwrap().on_rx(raw_bytes(raw));
        if let Some(p) = started {
            self.emit(CoreEvent::LogStarted {
                path: p.display().to_string(),
            });
        }
    }

    /// Log a frame of a message we don't have, or the log would seem to have
    /// lost it. Not one that has the id of a message we know but isn't that
    /// message: to every reader of the log it is damaged.
    pub(super) fn log_unread(&self, raw: &MAVLinkMessageRaw, src: &LinkRef) {
        use mavlink::Message;
        if MavMessage::default_message_from_id(raw.message_id()).is_none() {
            self.log_raw(raw, src);
        }
    }

    /// Log a frame from the link and decode it.
    pub(super) fn log_rx(
        &self,
        raw: &MAVLinkMessageRaw,
        src: &LinkRef,
    ) -> Option<(MavHeader, MavMessage)> {
        self.log_raw(raw, src);
        let msg = crate::newcmd::parse(raw)?;
        Some((
            MavHeader {
                system_id: raw.system_id() as _,
                component_id: raw.component_id(),
                sequence: raw.sequence(),
            },
            msg,
        ))
    }

    /// Send a message on `conn`, logging it.
    pub(crate) fn tx(
        &self,
        conn: &Connection,
        msg: &MavMessage,
    ) -> Result<usize, mavlink::error::MessageWriteError> {
        // A high latency link carries commands only.
        if !self.hl_may_send(conn, msg) {
            return Ok(0);
        }
        // Bound to one vehicle (Setup, Parameters, Tools): never to another one.
        if !self.expect_allows(msg) {
            log::warn!(
                "refused {} for vehicle {:?}: not the vehicle it was meant for",
                mavlink::Message::message_name(msg),
                self.expect
            );
            return Err(crate::gcs::vehicle_lock::wrong_vehicle_write());
        }
        // View only: the last gate before the wire, for every sender in the core.
        let view_only = self.view_only();
        if view_only && !crate::view_only::allows(msg) {
            log::debug!("view only: dropped {}", mavlink::Message::message_name(msg));
            // An error, not a silent Ok: a caller that waits for an answer and
            // retries stops here rather than sending once view only is off.
            return Err(crate::view_only::refused());
        }
        // A drone that lets this computer only watch drops the rest: say so now.
        if !view_only && !crate::view_only::allows(msg) && self.on_view_only_drone(conn) {
            log::debug!(
                "view only on the drone: dropped {}",
                mavlink::Message::message_name(msg)
            );
            return Err(crate::view_only::refused_by_drone());
        }
        {
            let mut live = self.inner.logs.live.lock().unwrap();
            if live.status().path.is_some() {
                live.on_tx(&crate::logging::tlog::encode(header(), msg));
            }
        }
        self.inner.tap.tx(conn, msg);
        let mut h = header();
        if view_only && matches!(msg, MavMessage::HEARTBEAT(_)) {
            h.system_id = crate::view_only::VIEW_ONLY_SYSID as u32;
        }
        let n = conn.send(&h, msg)?;
        self.hl_count_tx(conn, n);
        Ok(n)
    }

    pub(crate) fn op(&self, kind: OpKind) {
        if self.is_replaying() {
            return;
        }
        let e = OpEntry {
            t_us: now_us(),
            kind,
        };
        self.inner.logs.live.lock().unwrap().op(e.clone());
        self.emit(CoreEvent::OpLogged(e));
    }

    pub(super) fn op_link(&self, url: &str, open: bool) {
        self.op(OpKind::Link {
            url: url.into(),
            open,
        });
    }

    /// Note a frame that says what a vehicle is (heartbeat, version,
    /// banner, parameter) for later telemetry logs. Called after
    /// `on_message`, so a first heartbeat has picked the vehicle. Only the
    /// link a vehicle belongs to counts: another link's vehicle with the
    /// same ids, refused by the fleet, must not overwrite it.
    pub(super) fn log_remember(&self, raw: &MAVLinkMessageRaw, msg: &MavMessage, src: &LinkRef) {
        let sysid = raw.system_id() as u8;
        if self
            .inner
            .fleet
            .lock()
            .unwrap()
            .link_of(sysid)
            .is_some_and(|id| id != src.id)
        {
            return;
        }
        let headed = self.inner.logs.live.lock().unwrap().remember(
            src.id,
            sysid,
            raw.component_id(),
            msg,
            raw_bytes(raw),
        );
        if let (true, MavMessage::HEARTBEAT(h)) = (headed, msg) {
            self.ask_version_for_log(sysid, raw.component_id(), h.autopilot);
        }
    }

    /// The vehicle was just heard in a log that lacks its version (it is
    /// sent once when a link opens, and a reconnect forgets it): ask for it
    /// again, over the link it was just heard on, so the log names the
    /// firmware. Nothing is waited for.
    fn ask_version_for_log(&self, sys: u8, comp: u8, autopilot: MavAutopilot) {
        if autopilot == MavAutopilot::MAV_AUTOPILOT_INVALID
            || self.target() != (sys, comp)
            || self.is_replaying()
            || self.inner.logs.live.lock().unwrap().knows_version(sys)
        {
            return;
        }
        let me = self.clone();
        thread::spawn(move || {
            let mut cmds = vec![(MavCmd::MAV_CMD_REQUEST_MESSAGE, 148.0)];
            if Firmware::from_autopilot(autopilot) == Firmware::ArduPilot {
                cmds.push((MavCmd::MAV_CMD_DO_SEND_BANNER, 0.0));
            }
            for (command, param1) in cmds {
                let _ = me.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1,
                    command,
                    target_system: sys,
                    target_component: comp,
                    ..Default::default()
                }));
            }
        });
    }

    /// Finish the telemetry log of a link that closed. `for_good`: the
    /// link is not reconnecting, so what it said about its vehicles goes too.
    pub(super) fn close_log(&self, url: &str, for_good: bool) {
        if url.starts_with("replay:") {
            return;
        }
        self.op_link(url, false);
        self.end_log(for_good);
    }

    /// Finish the telemetry log: no link is open any more.
    pub(super) fn end_log(&self, for_good: bool) {
        let mut live = self.inner.logs.live.lock().unwrap();
        live.close();
        if for_good {
            live.forget_vehicles();
        } else {
            live.forget_versions();
        }
    }

    /// Finish the telemetry log as if the links had closed (the app is
    /// closing): an unarmed one goes when those aren't kept, and its CSV is
    /// written.
    pub fn finish_log(&self) {
        for url in self.link_urls() {
            if !url.starts_with("replay:") {
                self.op_link(&url, false);
            }
        }
        self.inner.logs.live.lock().unwrap().shutdown();
    }

    /// Another vehicle took system id `sysid`: its logs must not carry the
    /// old one's version and parameters.
    pub(super) fn forget_logged_vehicle(&self, sysid: u8) {
        self.inner.logs.live.lock().unwrap().forget_vehicle(sysid);
    }

    /// A link was removed for good (one of several): its vehicles' header
    /// frames go with it.
    pub(super) fn forget_logged_link(&self, link: u32) {
        self.inner.logs.live.lock().unwrap().forget_link(link);
    }

    /// Every link closed: no vehicle's header frames are kept.
    pub(super) fn forget_logged_vehicles(&self) {
        self.inner.logs.live.lock().unwrap().forget_vehicles();
    }

    /// Frames `log_remember` wants: heartbeat, parameter, version, text.
    pub(super) fn describes_vehicle(msgid: u32) -> bool {
        matches!(msgid, 0 | 22 | 148 | 253)
    }

    /// A vehicle's armed state changed or was seen, for the telemetry log.
    pub(crate) fn log_armed(&self, sysid: u8, armed: bool) {
        self.inner.logs.live.lock().unwrap().on_armed(sysid, armed);
    }

    /// Note mode and arming changes after a heartbeat was applied.
    pub(super) fn op_mode_change(&self, (mode, armed): (String, bool)) {
        if self.is_replaying() {
            return;
        }
        let (now_mode, now_armed) = {
            let s = self.inner.state.lock().unwrap();
            (s.telemetry.mode.clone(), s.telemetry.armed)
        };
        if now_mode != mode {
            self.op(OpKind::Mode {
                from: mode,
                to: now_mode,
            });
        }
        if now_armed != armed {
            self.op(OpKind::Armed { armed: now_armed });
        }
    }

    /// Send COMMAND_LONG and wait for COMMAND_ACK, retrying up to 3 times.
    /// Operator commands go in the operator log.
    pub fn command_long(&self, cmd: MavCmd, p: [f32; 7]) -> Result<(), Error> {
        self.command_long_to(None, cmd, p)
    }

    /// `command_long` to another component of the vehicle (a camera, a
    /// gimbal); `None` is the autopilot.
    pub fn command_long_to(&self, to: Option<u8>, cmd: MavCmd, p: [f32; 7]) -> Result<(), Error> {
        self.command_long_logged(to, cmd, p, false)
    }

    /// `command_long_to`; `any_kind` also reaches vehicles of no commandable
    /// kind (see `command_long_maybe_unknown`).
    pub(crate) fn command_long_logged(
        &self,
        to: Option<u8>,
        cmd: MavCmd,
        p: [f32; 7],
        any_kind: bool,
    ) -> Result<(), Error> {
        let r = self.command_long_maybe_unknown(to, cmd, p, any_kind);
        let routine = matches!(
            cmd,
            MavCmd::MAV_CMD_REQUEST_MESSAGE | MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL
        );
        if !routine {
            self.op(OpKind::Command {
                command: format!("{cmd:?}")
                    .trim_start_matches("MAV_CMD_")
                    .to_string(),
                params: p.iter().map(|v| v.is_finite().then_some(*v)).collect(),
                result: result_text(&r),
            });
        }
        r
    }

    /// Write a parameter and wait for the vehicle to echo it back. Returns the stored value.
    pub fn set_param(&self, name: &str, value: f64) -> Result<f64, Error> {
        self.set_param_as(name, value, false)
    }

    /// `set_param`; `calibration`: a calibration's result, not a value the
    /// user picked (see `param_edits`).
    pub(crate) fn set_param_as(
        &self,
        name: &str,
        value: f64,
        calibration: bool,
    ) -> Result<f64, Error> {
        let old = self.param(name);
        let r = self.set_param_inner(name, value, calibration);
        self.op(OpKind::Param {
            name: name.into(),
            old,
            new: *r.as_ref().unwrap_or(&value),
            ok: r.is_ok(),
        });
        r
    }

    /// Upload a mission. For ArduPilot, item 0 is home and is overwritten by the vehicle.
    pub fn mission_upload(&self, items: &[MissionItem]) -> Result<(), Error> {
        self.mission_upload_of(items, MissionType::Mission)
    }

    /// Upload the flight plan, the geofence or the rally points.
    pub fn mission_upload_of(&self, items: &[MissionItem], kind: MissionType) -> Result<(), Error> {
        self.mission_write(items, kind).map(|_| ())
    }

    /// Upload the flight plan, the geofence or the rally points, and say what
    /// the vehicle now holds: the number of items and its id for the plan
    /// (MISSION_ACK opaque_id, 0 when the autopilot doesn't send one), which
    /// it repeats in MISSION_CURRENT.mission_id while that plan is unchanged.
    pub fn mission_write(
        &self,
        items: &[MissionItem],
        kind: MissionType,
    ) -> Result<MissionWritten, Error> {
        let r = self.mission_upload_inner(items, kind);
        if r.is_ok() && kind == MissionType::Mission {
            self.terrain_preload(items);
        }
        self.op(OpKind::Mission {
            op: op_name(kind, "upload"),
            count: items.len(),
            ok: r.is_ok(),
        });
        r.map(|mission_id| MissionWritten {
            count: items.len(),
            mission_id,
        })
    }

    pub fn mission_clear(&self) -> Result<(), Error> {
        self.mission_clear_of(MissionType::Mission)
    }

    /// Clear the flight plan, the geofence or the rally points on the vehicle.
    pub fn mission_clear_of(&self, kind: MissionType) -> Result<(), Error> {
        let r = self.mission_clear_inner(kind);
        self.op(OpKind::Mission {
            op: op_name(kind, "clear"),
            count: 0,
            ok: r.is_ok(),
        });
        r
    }

    /// Mark this moment: in the live log, or at the replay position in the
    /// replayed log's operator log.
    pub fn bookmark(&self, label: Option<String>) -> Result<OpEntry, Error> {
        let label = label.unwrap_or_default();
        if let Some(r) = self.replay() {
            let e = OpEntry {
                t_us: r.clock.pos(),
                kind: OpKind::Bookmark { label },
            };
            let path = oplog::ops_path(&r.log.path);
            OpWriter::open(&path)?
                .write(&e)
                .map_err(|x| Error::Io(x.to_string()))?;
            {
                let mut info = r.info.lock().unwrap();
                let i = info.ops.partition_point(|o| o.t_us <= e.t_us);
                info.ops.insert(i, e.clone());
            }
            self.emit(CoreEvent::OpLogged(e.clone()));
            return Ok(e);
        }
        if self.log_status().path.is_none() {
            return Err(Error::NotConnected);
        }
        let e = OpEntry {
            t_us: now_us(),
            kind: OpKind::Bookmark { label },
        };
        self.inner.logs.live.lock().unwrap().op(e.clone());
        self.emit(CoreEvent::OpLogged(e.clone()));
        Ok(e)
    }

    /// Note the preflight checklist's state in the live operator log.
    /// Skipped while replaying or when nothing is being logged.
    pub fn log_checklist(
        &self,
        profile: String,
        passed: usize,
        total: usize,
        failed: Vec<String>,
        complete: bool,
    ) {
        if self.log_status().path.is_none() {
            return;
        }
        self.op(OpKind::Checklist {
            profile,
            passed,
            total,
            failed,
            complete,
        });
    }

    // ------------------------------------------------------------ replay

    /// Joystick control started or stopped (operator log).
    pub fn log_joystick(&self, on: bool, reason: &str) {
        self.op(OpKind::Joystick {
            on,
            reason: reason.into(),
        });
    }

    /// `is_replaying` that never blocks: true while the replay lock is held.
    pub(super) fn maybe_replaying(&self) -> bool {
        self.inner
            .logs
            .replay
            .try_lock()
            .map(|r| r.is_some())
            .unwrap_or(true)
    }

    pub fn is_replaying(&self) -> bool {
        self.inner.logs.replay.lock().unwrap().is_some()
    }

    /// The log being replayed, with its clock (for syncing video).
    pub fn replay(&self) -> Option<Arc<Replay>> {
        self.inner.logs.replay.lock().unwrap().clone()
    }

    pub fn replay_info(&self) -> Option<ReplayInfo> {
        self.replay().map(|r| r.info())
    }

    pub fn replay_state(&self) -> Option<ReplayState> {
        self.replay().map(|r| r.clock.state())
    }

    /// Replay a `.tlog` in place of a live link. Starts paused at the beginning.
    pub fn open_replay(&self, path: &Path) -> Result<ReplayInfo, Error> {
        let log = Tlog::open(path)?;
        let info = replay::analyze(&log);
        self.disconnect();
        *self.inner.state.lock().unwrap() = VehicleState::new();
        *self.inner.params.lock().unwrap() = ParamStore::default();
        self.inner.target_sys.store(0, Ordering::SeqCst);
        let r = Arc::new(Replay {
            clock: ReplayClock::new(log.start_us(), log.end_us()),
            log,
            info: Mutex::new(info.clone()),
            last_hb_us: AtomicU64::new(0),
            real_hb_us: AtomicU64::new(0),
            on_hl: AtomicBool::new(false),
        });
        let stop = Arc::new(AtomicBool::new(false));
        let url = format!("replay:{}", path.display());
        *self.inner.logs.replay.lock().unwrap() = Some(r.clone());
        let player = {
            let me = self.clone();
            let stop = stop.clone();
            let r = r.clone();
            thread::Builder::new()
                .name("replay".into())
                .spawn(move || me.replay_loop(r, stop))
                .map_err(crate::view_only::io_err)?
        };
        *self.inner.link.lock().unwrap() = Some(ActiveLink {
            id: 0,
            gen: self.inner.link_gen.load(Ordering::SeqCst),
            conn: None,
            stop,
            url: url.clone(),
            threads: vec![player],
            waker: None,
            _guard: None,
        });
        self.emit(CoreEvent::LinkOpened { url });
        self.emit(CoreEvent::Replay(r.clock.state()));
        Ok(info)
    }

    pub fn replay_play(&self, on: bool) -> Result<ReplayState, Error> {
        self.replay_ctl(|c| c.play(on))
    }

    pub fn replay_speed(&self, speed: f64) -> Result<ReplayState, Error> {
        self.replay_ctl(|c| c.set_speed(speed))
    }

    pub fn replay_seek(&self, t_us: u64) -> Result<ReplayState, Error> {
        self.replay_ctl(|c| c.seek(t_us))
    }

    fn replay_ctl(&self, f: impl FnOnce(&ReplayClock)) -> Result<ReplayState, Error> {
        let r = self.replay().ok_or(Error::NotConnected)?;
        f(&r.clock);
        let st = r.clock.state();
        self.emit(CoreEvent::Replay(st));
        Ok(st)
    }

    /// Called by `disconnect` before joining the player.
    pub(super) fn stop_replay(&self) {
        if let Some(r) = self.inner.logs.replay.lock().unwrap().take() {
            r.clock.notify();
        }
    }

    /// While replaying, link age and rate follow log time, not wall time, so
    /// a paused replay doesn't look like a lost link.
    pub(super) fn patch_replay_telemetry(&self, t: &mut Telemetry) {
        if let Some(r) = self.replay() {
            t.high_latency = r.on_hl.load(Ordering::Relaxed);
            let hb = r.last_hb_us.load(Ordering::Relaxed);
            t.heartbeat_age_ms = if hb == 0 {
                u64::MAX
            } else {
                r.clock.pos().saturating_sub(hb) / 1000
            };
            let c = r.clock.state();
            t.link_msgs_per_s = if c.playing {
                t.link_msgs_per_s / c.speed as f32
            } else {
                0.0
            };
        }
    }

    fn replay_frame(&self, r: &Replay, i: usize) {
        let f = &r.log.frames[i];
        let Some((hdr, msg)) = r.log.decode(f) else {
            // Not decoded, but not lost either.
            let mut state = self.inner.state.lock().unwrap();
            if (state.telemetry.sysid, state.telemetry.compid) == (f.sysid, f.compid) {
                state.log_time_us = Some(f.t_us);
                state.count_unread(f.seq);
                state.log_time_us = None;
            }
            return;
        };
        let sysid = r.info.lock().unwrap().sysid;
        self.replay_message(r, f.t_us, sysid, hdr, msg);
    }

    /// Play one message of the log. A HIGH_LATENCY2 stands in for the
    /// heartbeat and telemetry while the vehicle's normal messages are
    /// missing (it was heard only over a high latency link then).
    fn replay_message(&self, r: &Replay, t_us: u64, sysid: u8, hdr: MavHeader, msg: MavMessage) {
        if hdr.system_id as u8 == sysid {
            match &msg {
                // The autopilot's own: a companion or gimbal heartbeat on the
                // same system id doesn't keep a lost vehicle "linked".
                MavMessage::HEARTBEAT(_) if hdr.component_id == r.info.lock().unwrap().compid => {
                    r.last_hb_us.store(t_us, Ordering::Relaxed);
                    r.real_hb_us.store(t_us, Ordering::Relaxed);
                    r.on_hl.store(false, Ordering::Relaxed);
                }
                MavMessage::HIGH_LATENCY2(h) => {
                    let real = r.real_hb_us.load(Ordering::Relaxed);
                    if real == 0 || t_us.saturating_sub(real) > HL_REPLAY_AFTER_US {
                        r.last_hb_us.store(t_us, Ordering::Relaxed);
                        r.on_hl.store(true, Ordering::Relaxed);
                        self.replay_high_latency(hdr, h);
                    }
                }
                _ => {}
            }
        }
        // Heading source freshness follows log time, also when seeking feeds
        // frames far faster than they were recorded.
        self.inner.state.lock().unwrap().log_time_us = Some(t_us);
        self.on_message(hdr, msg, None);
        self.inner.state.lock().unwrap().log_time_us = None;
    }

    /// Rebuild the vehicle state at `t_us`. Returns the next frame to play.
    fn replay_rebuild(&self, r: &Replay, t_us: u64) -> usize {
        let next = r.log.frames.partition_point(|f| f.t_us <= t_us);
        let (sysid, compid, fw, class) = {
            let i = r.info.lock().unwrap();
            (i.sysid, i.compid, i.firmware, i.class)
        };
        // The plan applies the latest heartbeat last, so pick the vehicle first.
        let found_now = sysid != 0 && self.inner.target_sys.load(Ordering::SeqCst) == 0;
        if found_now {
            self.inner.target_sys.store(sysid, Ordering::SeqCst);
            self.inner.target_comp.store(compid, Ordering::SeqCst);
            if let Some(fw) = fw {
                self.inner.params.lock().unwrap().firmware = fw;
            }
        }
        self.inner.logs.muted.store(true, Ordering::Relaxed);
        *self.inner.state.lock().unwrap() = VehicleState::new();
        // The health report is rebuilt from the next complete round in the
        // log; one from another point in the flight would be wrong here.
        self.events_reset();
        r.last_hb_us.store(0, Ordering::Relaxed);
        r.real_hb_us.store(0, Ordering::Relaxed);
        r.on_hl.store(false, Ordering::Relaxed);
        // Feed the plan with consecutive sequence numbers, per component, so
        // the link-loss estimate doesn't count the frames we skipped, nor a
        // companion's frames that never reach the vehicle state.
        let mut seq: HashMap<u8, u8> = HashMap::new();
        for i in replay::seek_plan(&r.log, next, sysid) {
            let f = &r.log.frames[i];
            if let Some((mut hdr, msg)) = r.log.decode(f) {
                let n = seq.entry(hdr.component_id).or_insert(0);
                hdr.sequence = *n;
                *n = n.wrapping_add(1);
                self.replay_message(r, f.t_us, sysid, hdr, msg);
            }
        }
        self.inner.logs.muted.store(false, Ordering::Relaxed);
        if found_now {
            self.emit(CoreEvent::VehicleFound {
                sysid,
                compid,
                firmware: fw.unwrap_or(Firmware::Generic),
                class: class.unwrap_or(VehicleClass::Other),
            });
        }
        next
    }

    fn replay_loop(&self, r: Arc<Replay>, stop: Arc<AtomicBool>) {
        let mut next = 0usize;
        let mut last_emit = Instant::now();
        let n = r.log.frames.len();
        while !stop.load(Ordering::SeqCst) {
            if let Some(t) = r.clock.take_seek() {
                next = self.replay_rebuild(&r, t);
                self.emit(CoreEvent::ReplaySeeked { pos_us: t });
                self.emit(CoreEvent::Replay(r.clock.state()));
            }
            let pos = r.clock.pos();
            // Bounded batches so a seek or stop is noticed quickly at 20x.
            let mut batch = 0;
            while next < n && r.log.frames[next].t_us <= pos && batch < 2000 {
                self.replay_frame(&r, next);
                next += 1;
                batch += 1;
            }
            let playing = r.clock.playing();
            if next >= n && playing {
                r.clock.reached_end();
                self.emit(CoreEvent::Replay(r.clock.state()));
                continue;
            }
            if playing && last_emit.elapsed() >= Duration::from_millis(100) {
                last_emit = Instant::now();
                self.emit(CoreEvent::Replay(r.clock.state()));
            }
            if batch >= 2000 {
                continue;
            }
            let wait = if !playing {
                Duration::from_millis(250)
            } else {
                let dt = r.log.frames[next].t_us.saturating_sub(pos) as f64 / r.clock.speed();
                Duration::from_micros(dt as u64).min(Duration::from_millis(20))
            };
            if !wait.is_zero() {
                r.clock.wait(wait);
            }
        }
    }
}

fn result_text(r: &Result<(), Error>) -> String {
    match r {
        Ok(()) => "accepted".into(),
        Err(Error::Rejected(s)) => s.trim_start_matches("MAV_RESULT_").to_ascii_lowercase(),
        Err(Error::Timeout(_)) => "timeout".into(),
        Err(e) => {
            let v = serde_json::to_value(e).unwrap_or_default();
            v.get("code")
                .and_then(|c| c.as_str())
                .unwrap_or("error")
                .to_string()
        }
    }
}

/// The operator log keeps "upload"/"clear" for the flight plan, as before,
/// and names the list for the others ("fence upload").
fn op_name(kind: MissionType, op: &str) -> String {
    match kind {
        MissionType::Mission => op.into(),
        k => format!("{} {op}", k.as_str()),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;

    /// Ask for a target whose name takes long to look up, do `meanwhile`, let
    /// the look-up end with `found`, and say what came of it and where the
    /// traffic goes then.
    fn after_a_slow_look_up(
        found: Option<u16>,
        meanwhile: &dyn Fn(&Gcs),
    ) -> (Result<(), Error>, Option<u16>) {
        let gcs = Gcs::new(Arc::new(|_| {}));
        let asked = gcs.stop_forward();
        let (looking, looks) = mpsc::channel();
        let (answer, answered) = mpsc::channel::<Option<u16>>();
        let slow = gcs.clone();
        let slow = thread::spawn(move || {
            slow.set_forward_with("tablet:14445", asked, |_| {
                looking.send(()).unwrap();
                let port = answered.recv().unwrap();
                port.map(|p| SocketAddr::from(([127, 0, 0, 1], p)))
                    .ok_or_else(|| std::io::Error::other("no such name"))
            })
        });
        looks.recv().unwrap();
        meanwhile(&gcs);
        answer.send(found).unwrap();
        let result = slow.join().unwrap();
        let f = gcs.inner.logs.forward.lock().unwrap();
        let to = f.sock.as_ref().map(|s| s.peer_addr().unwrap().port());
        (result, to)
    }

    #[test]
    fn the_latest_forwarding_target_wins_over_a_slow_look_up() {
        let other = |g: &Gcs| {
            let asked = g.stop_forward();
            g.set_forward("127.0.0.1:14899", asked).unwrap();
        };
        let off = |g: &Gcs| {
            g.stop_forward();
        };
        let slow = after_a_slow_look_up;
        assert!(matches!(
            slow(Some(14_898), &|_| {}),
            (Ok(()), Some(14_898))
        ));
        assert!(matches!(slow(None, &|_| {}), (Err(_), None)));
        assert!(matches!(slow(Some(14_898), &other), (Ok(()), Some(14_899))));
        assert!(matches!(slow(None, &other), (Ok(()), Some(14_899))));
        assert!(matches!(slow(Some(14_898), &off), (Ok(()), None)));
    }
}
