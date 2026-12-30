//! The ground station's own position (NMEA GPS, network NMEA or the
//! computer's location) and follow-me: one vehicle keeps itself at a set
//! place around the ground station.
//!
//! Safety: the vehicle's commands come from its `Kind` (`Commands::follow`),
//! never a guess. Following stops when the pilot changes mode, the vehicle
//! disarms or goes quiet. When the ground position goes stale, or jumps
//! far from the vehicle (a bad fix), the vehicle is told to hold (its
//! `Commands::hold` mode) and following stops.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;

use super::Gcs;
use crate::autopilot::{self, same_vehicle, Follow, FollowMethod};
use crate::fleet::{self, Target};
use crate::follow::{self, Reference, Settings, State, StopReason};
use crate::geo;
use crate::ground::{self, DevicePosition, Source, Stamped};
use crate::logging::OpKind;
use crate::Error;

/// A running follow loop; dropping it stops the thread.
pub(crate) struct FollowRun {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for FollowRun {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            if t.thread().id() != thread::current().id() {
                let _ = t.join();
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct FollowShared {
    pub(crate) status: Mutex<follow::Status>,
    pub(crate) settings: Mutex<Settings>,
}

/// After switching mode, give the vehicle this long to report it.
const MODE_GRACE: Duration = Duration::from_secs(3);
/// A vehicle silent this long is gone.
const VEHICLE_QUIET: Duration = Duration::from_secs(3);
/// Faster than this between two positions is a bad fix, not travel (m/s).
const MAX_SPEED: f64 = 60.0;

impl Gcs {
    // ------------------------------------------------------ ground position

    /// Start reading the ground station's position from `source`, or stop with `None`.
    pub fn ground_source(&self, source: Option<Source>) {
        let mut slot = self.inner.ground.lock().unwrap();
        slot.take();
        *self.inner.ground_live.lock().unwrap() = Default::default();
        if let Some(s) = source {
            *slot = Some(ground::Runner::start(s, self.inner.ground_live.clone()));
        }
    }

    /// A position from the computer's location service (source `Device` only).
    pub fn ground_push(&self, p: DevicePosition) {
        if !(-90.0..=90.0).contains(&p.lat) || !(-180.0..=180.0).contains(&p.lon) {
            return;
        }
        let mut l = self.inner.ground_live.lock().unwrap();
        if l.snapshot().source == Some(Source::Device) {
            l.on_device(p, Instant::now());
        }
    }

    pub fn ground_status(&self) -> ground::Status {
        self.inner.ground_live.lock().unwrap().snapshot()
    }

    fn ground_fix(&self) -> Option<Stamped> {
        self.inner.ground_live.lock().unwrap().last()
    }

    // ------------------------------------------------------------ follow-me

    pub fn follow_status(&self) -> follow::Status {
        self.inner.follow.status.lock().unwrap().clone()
    }

    /// Change the placement, distance or height while following.
    pub fn follow_settings(&self, s: Settings) {
        let s = s.clamped();
        *self.inner.follow.settings.lock().unwrap() = s;
        self.inner.follow.status.lock().unwrap().settings = Some(s);
    }

    /// Stop following. The vehicle stays where it is (holding in Guided, or
    /// circling the last point) until the pilot does something else.
    pub fn follow_stop(&self) {
        let run = self.inner.follow_run.lock().unwrap().take();
        if run.is_some() {
            drop(run);
            let mut st = self.inner.follow.status.lock().unwrap();
            if matches!(st.state, State::Following | State::Starting) {
                st.state = State::Stopped(StopReason::User);
            }
            let sys = st.sysid.unwrap_or(0);
            drop(st);
            self.op(OpKind::Command {
                command: format!("FOLLOW_STOP #{sys}"),
                params: Vec::new(),
                result: "user".into(),
            });
        }
    }

    /// Start vehicle `sysid` following the ground station. Checks that the
    /// vehicle can follow and is flying (or, on the ground, armed), that the
    /// ground position is fresh and close, then switches the vehicle to its
    /// follow mode and starts the loop. Blocks for the mode change.
    pub fn follow_start(&self, sysid: u8, settings: Settings) -> Result<(), Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        let settings = settings.clamped();
        let v = self.fleet_target(sysid)?;
        if !v.kind.supported() {
            return Err(Error::UnsupportedVehicle);
        }
        let how = v
            .kind
            .commands()
            .follow
            .ok_or_else(|| Error::NotForVehicle("follow".into()))?;
        let tel = self.fleet_tel(sysid).ok_or(Error::UnknownVehicle(sysid))?;
        let ground_vehicle = matches!(
            v.class,
            autopilot::VehicleClass::Rover | autopilot::VehicleClass::Boat
        );
        if !tel.armed || !(ground_vehicle || fleet::airborne(&tel)) {
            return Err(Error::NotFlying);
        }
        if !tel.has_position {
            return Err(Error::NoPosition);
        }
        let fix = self
            .ground_fix()
            .filter(|f| f.at.elapsed().as_secs_f32() < settings.lost_after)
            .ok_or(Error::NoGroundPosition)?;
        let r = Reference::start((tel.lat, tel.lon), &fix.fix);
        let t = follow::target(&fix.fix, &r, &settings, how.circles);
        let gap = geo::distance(tel.lat, tel.lon, t.lat, t.lon);
        if gap > follow::MAX_START_GAP {
            return Err(Error::TooFar(gap.round() as u32));
        }
        // One vehicle follows at a time.
        self.follow_stop();
        *self.inner.follow.settings.lock().unwrap() = settings;
        *self.inner.follow.status.lock().unwrap() = follow::Status {
            state: State::Starting,
            sysid: Some(sysid),
            settings: Some(settings),
            ..Default::default()
        };
        // Supersede any fleet command still running on this vehicle.
        let job = {
            let job = self.inner.job_seq.fetch_add(1, Ordering::SeqCst);
            let mut f = self.inner.fleet.lock().unwrap();
            f.current_job.insert(sysid, job);
            let last = fleet::LastCommand {
                job,
                kind: "followMe",
                steers: true,
            };
            f.side_job.remove(&sysid);
            f.last_steer.insert(sysid, last);
            job
        };
        if how.method == FollowMethod::PositionTarget || v.fw == autopilot::Firmware::ArduPilot {
            if let Err(e) = self.follow_mode(&v, how.mode) {
                self.inner.follow.status.lock().unwrap().state =
                    State::Stopped(StopReason::Error {
                        detail: e.to_string(),
                    });
                return Err(e);
            }
        }
        self.op(OpKind::Command {
            command: format!("FOLLOW_START #{sysid}"),
            params: vec![Some(settings.distance), Some(settings.height)],
            result: "accepted".into(),
        });
        let stop = Arc::new(AtomicBool::new(false));
        let me = self.clone();
        let s = stop.clone();
        let thread = thread::Builder::new()
            .name(format!("follow-{sysid}"))
            .spawn(move || me.follow_loop(v, how, r, job, s))
            .map_err(crate::view_only::io_err)?;
        *self.inner.follow_run.lock().unwrap() = Some(FollowRun {
            stop,
            thread: Some(thread),
        });
        Ok(())
    }

    /// Switch `v` to `name` (from its own mode table), up to 3 attempts, and
    /// wait for its HEARTBEAT to agree.
    pub(super) fn follow_mode(&self, v: &Target, name: &str) -> Result<(), Error> {
        let mode = v
            .kind
            .mode(name)
            .ok_or_else(|| Error::UnknownMode(name.into()))?;
        let (p1, p2, p3) = autopilot::set_mode_params(v.fw, mode.custom_mode);
        for attempt in 0..3u8 {
            match self.fleet_target(v.sys) {
                Ok(now) if same_vehicle(now.kind, v.kind) => {}
                Ok(_) => return Err(Error::VehicleChanged),
                Err(e) => return Err(e),
            }
            self.tx(
                &*v.conn()?,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: p1,
                    param2: p2,
                    param3: p3,
                    command: MavCmd::MAV_CMD_DO_SET_MODE,
                    target_system: v.sys,
                    target_component: v.comp,
                    confirmation: attempt,
                    ..Default::default()
                }),
            )
            .map_err(crate::view_only::io_err)?;
            if self.wait_tel(v.sys, Duration::from_millis(1500), |t| {
                t.mode.eq_ignore_ascii_case(mode.name)
            }) {
                return Ok(());
            }
        }
        Err(Error::Timeout("mode change"))
    }

    /// Tell the vehicle to hold (its own Hold mode). Best effort: the loop
    /// stops either way.
    pub(super) fn follow_hold(&self, v: &Target) -> Option<String> {
        let hold = v.kind.commands().hold?;
        match self.follow_mode(v, hold) {
            Ok(()) => Some(hold.to_string()),
            Err(e) => {
                log::warn!("follow-me: could not switch #{} to {hold}: {e}", v.sys);
                Some(hold.to_string())
            }
        }
    }

    fn follow_end(&self, sys: u8, reason: StopReason) {
        log::info!("follow-me #{sys} stopped: {reason:?}");
        self.op(OpKind::Command {
            command: format!("FOLLOW_STOP #{sys}"),
            params: Vec::new(),
            result: format!("{reason:?}"),
        });
        self.inner.follow.status.lock().unwrap().state = State::Stopped(reason);
        self.emit(super::CoreEvent::FollowStopped { sysid: sys });
    }

    fn follow_loop(
        &self,
        v: Target,
        how: Follow,
        mut r: Reference,
        job: u64,
        stop: Arc<AtomicBool>,
    ) {
        let started = Instant::now();
        let mut last_sent: Option<(Instant, follow::Target)> = None;
        let mut last_fix: Option<(f64, f64, Instant)> = None;
        let mut good_fix_at = Instant::now();
        let sys = v.sys;
        let mut seen_mode = v.fw == autopilot::Firmware::ArduPilot;
        let mut taken_over: Option<Instant> = None;
        while !stop.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(100));
            if stop.load(Ordering::SeqCst) {
                return;
            }
            let settings = *self.inner.follow.settings.lock().unwrap();
            // The vehicle: still there, same kind, armed, in the follow mode.
            let quiet = self
                .inner
                .fleet
                .lock()
                .unwrap()
                .vehicles
                .get(&sys)
                .map(|e| e.last_seen.elapsed());
            let Some(tel) = self
                .fleet_tel(sys)
                .filter(|_| quiet.is_some_and(|q| q < VEHICLE_QUIET))
            else {
                return self.follow_end(sys, StopReason::VehicleLost);
            };
            match self.fleet_target(sys) {
                Ok(now) if same_vehicle(now.kind, v.kind) => {}
                _ => return self.follow_end(sys, StopReason::VehicleChanged),
            }
            // A command that stays in the follow mode (Fly to, Change altitude)
            // shows no mode change.
            if !self.is_current(job, sys) {
                let command = self.last_steer(sys, job).unwrap_or_default();
                let since = *taken_over.get_or_insert_with(Instant::now);
                // One that picks a mode ends it below, with the mode's name.
                if command != "mode" || since.elapsed() > MODE_GRACE {
                    return self.follow_end(sys, StopReason::OtherCommand { command });
                }
            }
            if !tel.armed {
                return self.follow_end(sys, StopReason::Disarmed);
            }
            // ArduPilot was switched (and confirmed) before the loop; PX4
            // switches to Hold on the first reposition, so give it time.
            if tel.mode.eq_ignore_ascii_case(how.mode) {
                seen_mode = true;
            } else if seen_mode || started.elapsed() > MODE_GRACE {
                return self.follow_end(
                    sys,
                    StopReason::ModeChanged {
                        mode: tel.mode.clone(),
                    },
                );
            }
            if taken_over.is_some() {
                continue;
            }
            // The ground position: fresh, and not a jump no one could make.
            let fix = self.ground_fix().filter(|f| match last_fix {
                Some((lat, lon, at)) if f.at > at => {
                    let dt = (f.at - at).as_secs_f64().max(0.1);
                    geo::distance(lat, lon, f.fix.lat, f.fix.lon) / dt < MAX_SPEED
                }
                _ => true,
            });
            let fresh = fix
                .as_ref()
                .filter(|f| f.at.elapsed().as_secs_f32() < settings.lost_after);
            let Some(fix) = fresh.cloned() else {
                if good_fix_at.elapsed().as_secs_f32() >= settings.lost_after {
                    let hold = self.follow_hold(&v);
                    return self.follow_end(sys, StopReason::PositionLost { hold });
                }
                continue;
            };
            let new_fix = last_fix.is_none_or(|(_, _, at)| fix.at > at);
            if new_fix {
                last_fix = Some((fix.fix.lat, fix.fix.lon, fix.at));
                good_fix_at = fix.at;
            }
            r.update(&fix.fix);
            let t = follow::target(&fix.fix, &r, &settings, how.circles);
            if geo::distance(tel.lat, tel.lon, t.lat, t.lon) > follow::MAX_GAP {
                let hold = self.follow_hold(&v);
                return self.follow_end(sys, StopReason::TooFar { hold });
            }
            {
                let mut st = self.inner.follow.status.lock().unwrap();
                st.distance =
                    Some(geo::distance(tel.lat, tel.lon, fix.fix.lat, fix.fix.lon) as f32);
            }
            // Position targets go out with each new fix (at most 5 a second)
            // and at least every second; repositions (acknowledged commands)
            // at most once a second, when the point moved.
            let due = match (how.method, &last_sent) {
                (_, None) => true,
                (FollowMethod::PositionTarget, Some((at, _))) => {
                    (new_fix && at.elapsed() >= Duration::from_millis(200))
                        || at.elapsed() >= Duration::from_secs(1)
                }
                (FollowMethod::Reposition, Some((at, prev))) => {
                    at.elapsed() >= Duration::from_secs(1)
                        && (geo::distance(prev.lat, prev.lon, t.lat, t.lon) > 1.0
                            || (prev.height - t.height).abs() > 0.5
                            || at.elapsed() >= Duration::from_secs(5))
                }
            };
            // Asked again right here: a point sent after another command's own
            // would undo it.
            if !due || !self.is_current(job, sys) {
                continue;
            }
            if let Err(e) = self.follow_send(&v, how, &tel, &t) {
                return self.follow_end(
                    sys,
                    StopReason::Error {
                        detail: e.to_string(),
                    },
                );
            }
            last_sent = Some((Instant::now(), t));
            let mut st = self.inner.follow.status.lock().unwrap();
            st.target = Some(t);
            st.sent += 1;
            st.settings = Some(settings);
            if st.state == State::Starting {
                st.state = State::Following;
            }
        }
    }

    pub(super) fn follow_send(
        &self,
        v: &Target,
        how: Follow,
        tel: &crate::state::Telemetry,
        t: &follow::Target,
    ) -> Result<(), Error> {
        let conn = v.conn()?;
        let msg = match how.method {
            FollowMethod::PositionTarget => {
                // Position only; yaw when the vehicle should face us.
                let mut mask = PositionTargetTypemask::POSITION_TARGET_TYPEMASK_VX_IGNORE
                    | PositionTargetTypemask::POSITION_TARGET_TYPEMASK_VY_IGNORE
                    | PositionTargetTypemask::POSITION_TARGET_TYPEMASK_VZ_IGNORE
                    | PositionTargetTypemask::POSITION_TARGET_TYPEMASK_AX_IGNORE
                    | PositionTargetTypemask::POSITION_TARGET_TYPEMASK_AY_IGNORE
                    | PositionTargetTypemask::POSITION_TARGET_TYPEMASK_AZ_IGNORE
                    | PositionTargetTypemask::POSITION_TARGET_TYPEMASK_YAW_RATE_IGNORE;
                if t.yaw.is_none() {
                    mask |= PositionTargetTypemask::POSITION_TARGET_TYPEMASK_YAW_IGNORE;
                }
                MavMessage::SET_POSITION_TARGET_GLOBAL_INT(SET_POSITION_TARGET_GLOBAL_INT_DATA {
                    lat_int: (t.lat * 1e7).round() as i32,
                    lon_int: (t.lon * 1e7).round() as i32,
                    alt: t.height,
                    yaw: t.yaw.map(|y| y.to_radians()).unwrap_or(0.0),
                    type_mask: mask,
                    target_system: v.sys,
                    target_component: v.comp,
                    coordinate_frame: MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                    ..Default::default()
                })
            }
            FollowMethod::Reposition => MavMessage::COMMAND_INT(reposition(
                v.fw,
                (v.sys, v.comp),
                tel.alt_msl - tel.alt_rel,
                t,
            )),
        };
        self.tx(&conn, &msg)
            .map(|_| ())
            .map_err(crate::view_only::io_err)
    }
}

/// DO_REPOSITION to `t`, for a vehicle whose home is `home_alt` above mean sea level.
fn reposition(
    fw: autopilot::Firmware,
    (sys, comp): (u8, u8),
    home_alt: f32,
    t: &follow::Target,
) -> COMMAND_INT_DATA {
    let (frame, z) = if fw == autopilot::Firmware::Px4 {
        // PX4 takes the altitude above mean sea level.
        (MavFrame::MAV_FRAME_GLOBAL_INT, home_alt + t.height)
    } else {
        (MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, t.height)
    };
    COMMAND_INT_DATA {
        // Default speed; bit 0: switch to the guided/hold mode.
        param1: -1.0,
        param2: 1.0,
        // Radians, though older message definitions say degrees.
        param4: t.yaw.map_or(f32::NAN, f32::to_radians),
        x: (t.lat * 1e7).round() as i32,
        y: (t.lon * 1e7).round() as i32,
        z,
        command: MavCmd::MAV_CMD_DO_REPOSITION,
        target_system: sys,
        target_component: comp,
        frame,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reposition_sends_the_heading_in_radians() {
        let mut t = follow::Target {
            lat: 47.0,
            lon: 8.0,
            height: 20.0,
            yaw: Some(270.0),
        };
        let m = reposition(autopilot::Firmware::Px4, (1, 1), 480.0, &t);
        assert!((m.param4 - 1.5 * std::f32::consts::PI).abs() < 1e-3);
        assert_eq!((m.x, m.y, m.z), (470_000_000, 80_000_000, 500.0));
        t.yaw = None;
        let m = reposition(autopilot::Firmware::ArduPilot, (1, 1), 480.0, &t);
        assert!(m.param4.is_nan());
        assert_eq!(m.z, 20.0);
    }
}
