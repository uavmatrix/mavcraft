//! Formation flight: wingmen keep their slots around a leader.
//!
//! The leader flies however the pilot flies it (sticks, a mission, Fly To);
//! MavCraft streams each wingman the point of its slot, the way follow-me
//! does for the ground station. The geometry is in `crate::formation`.
//!
//! Safety:
//! - Commands come from each vehicle's `Kind` (`Commands::follow`), never a
//!   guess. Vehicles that can't take position targets are left out.
//! - Wingmen must be armed and flying to join; nothing here arms or takes off.
//! - Each wingman flies its own altitude layer above the leader. Joining
//!   wingmen that can stop in the air (not planes) first climb or descend to
//!   their layer where they are and fly to their slots only when all of them
//!   are on it (`formation::Layering`): started from one height, as after a
//!   group takeoff, two of them would otherwise cross at the same height.
//! - A wingman leaves the formation, and is never pulled back, when its mode
//!   changes, a command of its own that steers it is sent to it (Fly to,
//!   RTL, Land...; `FleetAction::steers`), it disarms or goes quiet. It then
//!   keeps doing what it was last told. A camera trigger, gimbal or other
//!   command that doesn't steer leaves it in the formation.
//! - Planes can't stop on a slot (in Guided they circle any point they
//!   reach). A plane wingman is sent a point `PLANE_LEAD` ahead of its slot,
//!   so it flies along with the leader, and its airspeed (DO_CHANGE_SPEED) is
//!   set from the leader's and how far it is behind its slot. When it leaves
//!   or the formation stops, it gets its own cruise speed back. While the
//!   leader is too slow for a plane to keep station it circles its slot.
//! - While the leader is on the ground, wingmen hold where they are.
//! - If the leader goes quiet, disarms or changes kind, every wingman is told
//!   to hold (its `Commands::hold` mode) and the formation stops.
//!
//! Several formations can fly at once, each with its own leader, shape and
//! spacing. A vehicle is in at most one: a wingman put into a new formation
//! leaves its old one, and a leader can't be anyone's wingman.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::Gcs;
use crate::autopilot::{self, same_vehicle, Follow, FollowMethod, VehicleClass};
use crate::fleet::{self, Target};
use crate::follow;
use crate::formation::{self, Leave, Pose, Settings, State, Status, StopReason, Wing, WingState};
use crate::geo;
use crate::logging::OpKind;
use crate::state::Telemetry;
use crate::Error;
use mavlink::dialects::ardupilotmega::*;

/// A running formation loop; dropping it stops the thread.
pub(crate) struct FormationRun {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for FormationRun {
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
pub(crate) struct FormationShared {
    status: Mutex<Status>,
    settings: Mutex<Settings>,
    /// Wingmen taken out (by the user, or moved to another formation); the
    /// loop drops them on its next tick.
    remove: Mutex<HashMap<u8, Leave>>,
}

/// One formation: its shared state and, while it runs, its loop.
pub(crate) struct Formation {
    shared: Arc<FormationShared>,
    run: Option<FormationRun>,
}

impl Formation {
    fn running(&self) -> bool {
        self.run.is_some() && self.shared.status.lock().unwrap().running()
    }

    fn has_wingman(&self, sys: u8) -> bool {
        self.shared
            .status
            .lock()
            .unwrap()
            .wingmen
            .iter()
            .any(|w| w.sysid == sys && !matches!(w.state, WingState::Dropped(_)))
    }
}

/// After switching mode, give the vehicle this long to report it.
const MODE_GRACE: Duration = Duration::from_secs(3);
/// A vehicle silent this long is gone.
const VEHICLE_QUIET: Duration = Duration::from_secs(3);
const TICK: Duration = Duration::from_millis(200);

/// A plane wingman's airspeed limits, read from it when it joins (m/s).
#[derive(Default, Clone, Copy)]
struct PlaneSpeeds {
    min: Option<f32>,
    max: Option<f32>,
    cruise: Option<f32>,
}

/// What the loop keeps for one wingman.
struct Live {
    v: Target,
    how: Follow,
    /// The fleet job that is flying it now; a newer one that steers it
    /// takes it out of the formation.
    job: u64,
    /// Fixed-wing: flown by speed and a point ahead of the slot.
    plane: Option<PlaneSpeeds>,
    last_speed: Option<(Instant, f32)>,
    /// Its place in the shape (0 = first slot).
    slot: usize,
    last_sent: Option<(Instant, follow::Target)>,
    seen_mode: bool,
    joined: Instant,
    /// Until every joining wingman is on its height layer: how far this one
    /// is, and where it climbs (its place when the formation began to fly).
    layering: formation::Layering,
    held: Option<(f64, f64)>,
}

impl Live {
    /// Goes to its height layer before its slot: it can stop in the air.
    /// A plane can't, and a ground vehicle has no height.
    fn layers(&self) -> bool {
        self.plane.is_none() && !self.how.circles && !ground_vehicle(self.v.class)
    }
}

fn pose(t: &Telemetry) -> Pose {
    Pose {
        lat: t.lat,
        lon: t.lon,
        alt_msl: t.alt_msl,
        alt_rel: t.alt_rel,
        heading: t.heading,
    }
}

fn ground_vehicle(class: VehicleClass) -> bool {
    matches!(class, VehicleClass::Rover | VehicleClass::Boat)
}

fn flying(class: VehicleClass, t: &Telemetry) -> bool {
    t.armed && (ground_vehicle(class) || fleet::airborne(t))
}

impl Gcs {
    fn formation_shared(&self, leader: u8) -> Option<Arc<FormationShared>> {
        self.inner
            .formations
            .lock()
            .unwrap()
            .get(&leader)
            .map(|f| f.shared.clone())
    }

    /// Every formation, running or stopped (until dismissed), by leader.
    pub fn formations(&self) -> Vec<Status> {
        self.inner
            .formations
            .lock()
            .unwrap()
            .values()
            .map(|f| f.shared.status.lock().unwrap().clone())
            .collect()
    }

    /// The formation led by `leader`; `Status::default()` (off) if none.
    pub fn formation_status(&self, leader: u8) -> Status {
        self.formation_shared(leader)
            .map(|s| s.status.lock().unwrap().clone())
            .unwrap_or_default()
    }

    /// Change the shape, gap or altitude step while flying: the wingmen re-form.
    pub fn formation_settings(&self, leader: u8, s: Settings) {
        let s = s.clamped();
        if let Some(sh) = self.formation_shared(leader) {
            *sh.settings.lock().unwrap() = s;
            sh.status.lock().unwrap().settings = Some(s);
        }
    }

    /// Take one wingman out. It keeps holding the last point it was sent.
    pub fn formation_remove(&self, leader: u8, sysid: u8) {
        if let Some(sh) = self.formation_shared(leader) {
            sh.remove.lock().unwrap().insert(sysid, Leave::Removed);
        }
    }

    /// Stop the formation led by `leader`. Wingmen hold the last point they
    /// were sent (Guided) until the pilot does something else.
    pub fn formation_stop(&self, leader: u8) {
        let (run, shared) = {
            let mut fs = self.inner.formations.lock().unwrap();
            match fs.get_mut(&leader) {
                Some(f) => (f.run.take(), f.shared.clone()),
                None => return,
            }
        };
        // Joined outside the lock: the loop never takes it, but a stop must
        // not hold up the other formations.
        if run.is_some() {
            drop(run);
            let mut st = shared.status.lock().unwrap();
            if st.running() {
                st.state = State::Stopped(StopReason::User);
            }
            drop(st);
            self.op(OpKind::Command {
                command: format!("FORMATION_STOP #{leader}"),
                params: Vec::new(),
                result: "user".into(),
            });
            self.emit(super::CoreEvent::FormationChanged);
        }
    }

    /// Stop every formation.
    pub fn formation_stop_all(&self) {
        let leaders: Vec<u8> = self
            .inner
            .formations
            .lock()
            .unwrap()
            .keys()
            .copied()
            .collect();
        for l in leaders {
            self.formation_stop(l);
        }
    }

    /// Forget a stopped formation (its bar goes away). A running one stays.
    pub fn formation_dismiss(&self, leader: u8) {
        let mut fs = self.inner.formations.lock().unwrap();
        if fs.get(&leader).is_some_and(|f| !f.running()) {
            fs.remove(&leader);
        }
    }

    /// Fly `wingmen` in formation around `leader`. The leader must be armed
    /// and flying (ground vehicles: armed). Each wingman joins only if it is
    /// armed and flying, can take position targets, and is close enough to
    /// its slot; the status says why one was left out. Returns at once; the
    /// wingmen switch to their follow mode on the loop's thread.
    pub fn formation_start(
        &self,
        leader: u8,
        wingmen: Vec<u8>,
        settings: Settings,
    ) -> Result<Status, Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        let settings = settings.clamped();
        let mut seen = HashSet::new();
        let wingmen: Vec<u8> = wingmen
            .into_iter()
            .filter(|s| *s != leader && seen.insert(*s))
            .take(formation::MAX_WINGMEN)
            .collect();
        if wingmen.is_empty() {
            return Err(Error::NoVehicle);
        }
        let lv = self.fleet_target(leader)?;
        if !lv.kind.supported() {
            return Err(Error::UnsupportedVehicle);
        }
        let ltel = self
            .fleet_tel(leader)
            .ok_or(Error::UnknownVehicle(leader))?;
        if !flying(lv.class, &ltel) {
            return Err(Error::NotFlying);
        }
        if !ltel.has_position {
            return Err(Error::NoPosition);
        }
        self.formation_stop(leader);
        // The new leader can't stay someone else's wingman.
        let others: Vec<(u8, Arc<FormationShared>, bool)> = self
            .inner
            .formations
            .lock()
            .unwrap()
            .iter()
            .filter(|(l, f)| **l != leader && f.running())
            .map(|(l, f)| (*l, f.shared.clone(), f.has_wingman(leader)))
            .collect();
        for (_, sh, has) in &others {
            if *has {
                sh.remove
                    .lock()
                    .unwrap()
                    .insert(leader, Leave::JoinedOther { leader });
            }
        }
        let leading: HashSet<u8> = others.iter().map(|o| o.0).collect();
        // A wingman that is following the ground station stops doing that.
        if self
            .follow_status()
            .sysid
            .is_some_and(|s| wingmen.contains(&s))
        {
            self.follow_stop();
        }
        let lp = pose(&ltel);
        // Who can join at all; slots then go only to those, in order, so a
        // vehicle left out doesn't leave a hole in the shape.
        let checked: Vec<Result<(Live, Telemetry), Leave>> = wingmen
            .iter()
            .map(|&sys| {
                if leading.contains(&sys) {
                    return Err(Leave::LeadsFormation);
                }
                let v = self.fleet_target(sys).map_err(|_| Leave::VehicleLost)?;
                let how = v.kind.commands().follow.ok_or(Leave::CantFollow)?;
                let tel = self.fleet_tel(sys).ok_or(Leave::VehicleLost)?;
                if !flying(v.class, &tel) {
                    return Err(Leave::NotFlying);
                }
                if !tel.has_position {
                    return Err(Leave::NoPosition);
                }
                let plane =
                    (v.class == VehicleClass::Plane && how.circles).then(PlaneSpeeds::default);
                Ok((
                    Live {
                        v,
                        how,
                        job: 0,
                        plane,
                        last_speed: None,
                        slot: 0,
                        last_sent: None,
                        seen_mode: false,
                        joined: Instant::now(),
                        layering: formation::Layering::new(Instant::now()),
                        held: None,
                    },
                    tel,
                ))
            })
            .collect();
        let n = checked.iter().filter(|c| c.is_ok()).count();
        let mut wings = Vec::with_capacity(wingmen.len());
        let mut live: Vec<Option<Live>> = Vec::with_capacity(wingmen.len());
        let mut next = 0;
        for (&sys, c) in wingmen.iter().zip(checked) {
            let slot = next;
            let r = c.and_then(|(mut l, tel)| {
                next += 1;
                let t = formation::target(&lp, &pose(&tel), slot, n, &settings);
                let gap = geo::distance(tel.lat, tel.lon, t.lat, t.lon);
                if gap > formation::MAX_START_GAP {
                    return Err(Leave::TooFar {
                        metres: gap.round() as u32,
                    });
                }
                l.slot = slot;
                Ok(l)
            });
            let (state, l) = match r {
                Ok(l) => (WingState::Joining, Some(l)),
                Err(d) => (WingState::Dropped(d), None),
            };
            wings.push(Wing {
                sysid: sys,
                slot,
                state,
                target: None,
                off_by: None,
            });
            live.push(l);
        }
        let joining = live.iter().filter(|l| l.is_some()).count();
        let mut status = Status {
            state: State::Running { waiting: false },
            leader: Some(leader),
            settings: Some(settings),
            wingmen: wings,
            sent: 0,
        };
        let shared = Arc::new(FormationShared::default());
        if joining == 0 {
            status.state = State::Stopped(StopReason::NoWingmen);
            *shared.status.lock().unwrap() = status.clone();
            self.inner
                .formations
                .lock()
                .unwrap()
                .insert(leader, Formation { shared, run: None });
            return Ok(status);
        }
        // Wingmen flying in another formation move to this one.
        for (other, sh, _) in &others {
            let st = sh.status.lock().unwrap().clone();
            for (w, l) in status.wingmen.iter().zip(&live) {
                if l.is_some()
                    && st
                        .wingmen
                        .iter()
                        .any(|o| o.sysid == w.sysid && !matches!(o.state, WingState::Dropped(_)))
                {
                    log::info!("formation: #{} moves from #{other} to #{leader}", w.sysid);
                    sh.remove
                        .lock()
                        .unwrap()
                        .insert(w.sysid, Leave::JoinedOther { leader });
                }
            }
        }
        // Supersede any fleet command still running on the wingmen; a later
        // command to one of them takes it out of the formation.
        let job = self.inner.job_seq.fetch_add(1, Ordering::SeqCst);
        {
            let mut f = self.inner.fleet.lock().unwrap();
            for (w, l) in status.wingmen.iter().zip(live.iter_mut()) {
                if let Some(l) = l {
                    l.job = job;
                    f.current_job.insert(w.sysid, job);
                    let last = fleet::LastCommand {
                        job,
                        kind: "formation",
                        steers: true,
                    };
                    f.side_job.remove(&w.sysid);
                    f.last_steer.insert(w.sysid, last);
                }
            }
        }
        *shared.settings.lock().unwrap() = settings;
        *shared.status.lock().unwrap() = status.clone();
        self.op(OpKind::Command {
            command: format!("FORMATION_START #{leader}"),
            params: vec![
                Some(settings.gap),
                Some(settings.alt_step),
                Some(joining as f32),
            ],
            result: "accepted".into(),
        });
        let stop = Arc::new(AtomicBool::new(false));
        let me = self.clone();
        let s = stop.clone();
        let sh = shared.clone();
        let thread = thread::Builder::new()
            .name(format!("formation-{leader}"))
            .spawn(move || me.formation_loop(&sh, lv, n, live, s))
            .map_err(crate::view_only::io_err)?;
        self.inner.formations.lock().unwrap().insert(
            leader,
            Formation {
                shared,
                run: Some(FormationRun {
                    stop,
                    thread: Some(thread),
                }),
            },
        );
        self.emit(super::CoreEvent::FormationChanged);
        Ok(status)
    }

    fn formation_wing(sh: &FormationShared, sys: u8, f: impl FnOnce(&mut Wing)) {
        let mut st = sh.status.lock().unwrap();
        if let Some(w) = st.wingmen.iter_mut().find(|w| w.sysid == sys) {
            f(w);
        }
    }

    fn formation_drop(&self, sh: &FormationShared, live: &mut Option<Live>, sys: u8, why: Leave) {
        log::info!("formation: #{sys} left: {why:?}");
        if let Some(l) = live.take() {
            self.formation_cruise(&l);
        }
        Self::formation_wing(sh, sys, |w| w.state = WingState::Dropped(why));
        self.emit(super::CoreEvent::FormationChanged);
    }

    fn formation_end(
        &self,
        sh: &FormationShared,
        leader: u8,
        live: &mut [Option<Live>],
        reason: StopReason,
    ) {
        let hold = !matches!(reason, StopReason::User | StopReason::NoWingmen);
        for l in live.iter().flatten() {
            self.formation_cruise(l);
        }
        if hold {
            // Every wingman at once: a hold that waits for each in turn
            // would leave the last one flying on for seconds.
            thread::scope(|s| {
                for l in live.iter().flatten() {
                    s.spawn(|| self.follow_hold(&l.v));
                }
            });
        }
        log::info!("formation #{leader} stopped: {reason:?}");
        self.op(OpKind::Command {
            command: format!("FORMATION_STOP #{leader}"),
            params: Vec::new(),
            result: format!("{reason:?}"),
        });
        sh.status.lock().unwrap().state = State::Stopped(reason);
        self.emit(super::CoreEvent::FormationChanged);
    }

    /// Set a plane wingman's airspeed (fire and forget: the next tick sends
    /// it again if it changed).
    fn formation_speed(&self, v: &Target, speed: f32) {
        let Ok(conn) = v.conn() else { return };
        let _ = self.tx(
            &conn,
            &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                // Airspeed; param3 -1 leaves the throttle alone.
                param1: autopilot::SpeedType::Air.param(),
                param2: speed,
                param3: -1.0,
                command: MavCmd::MAV_CMD_DO_CHANGE_SPEED,
                target_system: v.sys,
                target_component: v.comp,
                ..Default::default()
            }),
        );
    }

    /// Give a plane wingman its own cruise speed back once the formation
    /// stops setting it, if its id still belongs to the same vehicle.
    fn formation_cruise(&self, l: &Live) {
        if let (Some(p), Some(_)) = (l.plane, l.last_speed) {
            let same = self
                .fleet_target(l.v.sys)
                .is_ok_and(|now| same_vehicle(now.kind, l.v.kind));
            if let Some(c) = p.cruise.filter(|_| same) {
                self.formation_speed(&l.v, c);
            }
        }
    }

    /// Read a plane's airspeed limits: ArduPilot by the 4.5+ names, else the
    /// old ones; PX4 by its FW_AIRSPD_* names.
    fn plane_speeds(&self, v: &Target) -> PlaneSpeeds {
        let read = |names: &[(&str, f64)]| {
            names.iter().find_map(|(n, scale)| {
                self.read_param_from(v, n)
                    .map(|(_, x)| (x * scale) as f32)
                    .filter(|x| x.is_finite() && *x > 0.0)
            })
        };
        if v.fw == autopilot::Firmware::Px4 {
            return PlaneSpeeds {
                min: read(&[("FW_AIRSPD_MIN", 1.0)]),
                max: read(&[("FW_AIRSPD_MAX", 1.0)]),
                cruise: read(&[("FW_AIRSPD_TRIM", 1.0)]),
            };
        }
        PlaneSpeeds {
            min: read(&[("AIRSPEED_MIN", 1.0), ("ARSPD_FBW_MIN", 1.0)]),
            max: read(&[("AIRSPEED_MAX", 1.0), ("ARSPD_FBW_MAX", 1.0)]),
            cruise: read(&[("AIRSPEED_CRUISE", 1.0), ("TRIM_ARSPD_CM", 0.01)]),
        }
    }

    /// Superseded by a newer steering job (commands that don't steer never
    /// supersede it): say which command took it out.
    fn formation_superseded(&self, sh: &FormationShared, w: &Live) -> Leave {
        // Another formation takes a wingman by marking it here first and
        // then superseding its job.
        if let Some(why) = sh.remove.lock().unwrap().remove(&w.v.sys) {
            return why;
        }
        let f = self.inner.fleet.lock().unwrap();
        Leave::OtherCommand {
            command: f
                .last_steer
                .get(&w.v.sys)
                .filter(|c| c.job > w.job)
                .map(|c| c.kind.to_string())
                .unwrap_or_default(),
        }
    }

    fn formation_loop(
        &self,
        sh: &FormationShared,
        lv: Target,
        n: usize,
        mut live: Vec<Option<Live>>,
        stop: Arc<AtomicBool>,
    ) {
        let leader = lv.sys;
        // Switch the wingmen to the mode they follow in, all at once.
        let switched: Vec<Option<Result<Option<PlaneSpeeds>, Error>>> = thread::scope(|s| {
            let hs: Vec<_> = live
                .iter()
                .map(|l| {
                    l.as_ref().map(|l| {
                        s.spawn(|| {
                            // Stopped, taken out or given another command
                            // meanwhile: don't switch it; the first tick
                            // drops it with the reason.
                            let gone = || {
                                stop.load(Ordering::SeqCst)
                                    || !self.is_current(l.job, l.v.sys)
                                    || sh.remove.lock().unwrap().contains_key(&l.v.sys)
                            };
                            if gone() {
                                return Ok(None);
                            }
                            let r = if l.how.method == FollowMethod::PositionTarget
                                || l.v.fw == autopilot::Firmware::ArduPilot
                            {
                                self.follow_mode(&l.v, l.how.mode)
                            } else {
                                Ok(())
                            };
                            // Its limits after the switch, so reading them
                            // doesn't hold it up.
                            r.map(|()| l.plane.map(|_| self.plane_speeds(&l.v)))
                        })
                    })
                })
                .collect();
            hs.into_iter()
                .map(|h| {
                    h.map(|h| {
                        h.join()
                            .unwrap_or_else(|_| Err(Error::Io("mode switch".into())))
                    })
                })
                .collect()
        });
        if stop.load(Ordering::SeqCst) {
            return;
        }
        for (l, r) in live.iter_mut().zip(switched) {
            let Some(r) = r else { continue };
            let sys = l.as_ref().map(|l| l.v.sys).unwrap_or(0);
            match r {
                Ok(speeds) => {
                    let l = l.as_mut().expect("joining wingman");
                    if let Some(p) = speeds {
                        log::info!(
                            "formation: plane #{sys} airspeed min {:?} max {:?} cruise {:?}",
                            p.min,
                            p.max,
                            p.cruise
                        );
                        l.plane = Some(p);
                    }
                    l.seen_mode = l.v.fw == autopilot::Firmware::ArduPilot;
                    l.joined = Instant::now();
                    l.layering = formation::Layering::new(l.joined);
                    // One that goes to its layer first stays "joining" until
                    // all of them fly to their slots.
                    if !l.layers() {
                        Self::formation_wing(sh, sys, |w| w.state = WingState::InSlot);
                    }
                }
                Err(e) => self.formation_drop(
                    sh,
                    l,
                    sys,
                    Leave::Error {
                        detail: e.to_string(),
                    },
                ),
            }
        }
        // The joining wingmen are still on their way to their height layers.
        let mut layering = true;
        while !stop.load(Ordering::SeqCst) {
            thread::sleep(TICK);
            if stop.load(Ordering::SeqCst) {
                break;
            }
            if live.iter().all(|l| l.is_none()) {
                return self.formation_end(sh, leader, &mut live, StopReason::NoWingmen);
            }
            let settings = *sh.settings.lock().unwrap();
            // The leader: still there, same kind, armed.
            let quiet = |sys: u8| {
                self.inner
                    .fleet
                    .lock()
                    .unwrap()
                    .vehicles
                    .get(&sys)
                    .map(|e| e.last_seen.elapsed())
            };
            let Some(ltel) = self
                .fleet_tel(leader)
                .filter(|_| quiet(leader).is_some_and(|q| q < VEHICLE_QUIET))
            else {
                return self.formation_end(sh, leader, &mut live, StopReason::LeaderLost);
            };
            match self.fleet_target(leader) {
                Ok(now) if same_vehicle(now.kind, lv.kind) => {}
                _ => return self.formation_end(sh, leader, &mut live, StopReason::LeaderChanged),
            }
            if !ltel.armed {
                return self.formation_end(sh, leader, &mut live, StopReason::LeaderDisarmed);
            }
            let waiting = !flying(lv.class, &ltel) || !ltel.has_position;
            {
                let mut st = sh.status.lock().unwrap();
                if st.running() {
                    st.state = State::Running { waiting };
                }
            }
            let mut removed: HashMap<u8, Leave> = std::mem::take(&mut *sh.remove.lock().unwrap());
            let lp = pose(&ltel);
            // Someone is not on its layer yet.
            let mut climbing = false;
            for l in live.iter_mut() {
                let Some(w) = l.as_mut() else { continue };
                let i = w.slot;
                let sys = w.v.sys;
                if let Some(why) = removed.remove(&sys) {
                    self.formation_drop(sh, l, sys, why);
                    continue;
                }
                let Some(tel) = self
                    .fleet_tel(sys)
                    .filter(|_| quiet(sys).is_some_and(|q| q < VEHICLE_QUIET))
                else {
                    self.formation_drop(sh, l, sys, Leave::VehicleLost);
                    continue;
                };
                match self.fleet_target(sys) {
                    Ok(now) if same_vehicle(now.kind, w.v.kind) => {}
                    _ => {
                        self.formation_drop(sh, l, sys, Leave::VehicleChanged);
                        continue;
                    }
                }
                if !self.is_current(w.job, sys) {
                    let why = self.formation_superseded(sh, w);
                    self.formation_drop(sh, l, sys, why);
                    continue;
                }
                if !tel.armed {
                    self.formation_drop(sh, l, sys, Leave::Disarmed);
                    continue;
                }
                if tel.mode.eq_ignore_ascii_case(w.how.mode) {
                    w.seen_mode = true;
                } else if w.seen_mode || w.joined.elapsed() > MODE_GRACE {
                    let mode = tel.mode.clone();
                    self.formation_drop(sh, l, sys, Leave::ModeChanged { mode });
                    continue;
                }
                let t = formation::target(&lp, &pose(&tel), i, n, &settings);
                let off = geo::distance(tel.lat, tel.lon, t.lat, t.lon);
                if off > formation::MAX_SLOT_GAP {
                    let hold = self.follow_hold(&w.v);
                    self.formation_drop(sh, l, sys, Leave::SlotJumped { hold });
                    continue;
                }
                Self::formation_wing(sh, sys, |wg| wg.off_by = Some(off as f32));
                if waiting {
                    continue;
                }
                let slot_t = t;
                let mut t = t;
                // First to its own height layer, straight up or down from
                // where it is, until every joining wingman is on its layer.
                if layering && w.layers() {
                    let held = *w.held.get_or_insert((tel.lat, tel.lon));
                    climbing |= !w.layering.done(tel.alt_rel - t.height, Instant::now());
                    t = formation::layer_point(held, &slot_t);
                }
                // A plane flies at a point ahead of its slot, at the speed
                // that closes the gap; with a slow leader it circles the slot.
                if let Some(p) = w.plane {
                    let lspeed = if ltel.airspeed > 1.0 {
                        ltel.airspeed
                    } else {
                        ltel.groundspeed
                    };
                    let speed = if ltel.groundspeed >= formation::PLANE_MIN_LEADER_SPEED {
                        t = formation::plane_lead(lp.heading, &slot_t);
                        let behind = formation::behind_slot(
                            lp.heading,
                            (tel.lat, tel.lon),
                            (slot_t.lat, slot_t.lon),
                        );
                        Some(formation::plane_speed(lspeed, behind, p.min, p.max))
                    } else {
                        p.cruise
                    };
                    if let Some(sp) = speed {
                        let send = match w.last_speed {
                            None => true,
                            Some((at, prev)) => {
                                at.elapsed() >= Duration::from_secs(1)
                                    && ((prev - sp).abs() >= 0.5
                                        || at.elapsed() >= Duration::from_secs(5))
                            }
                        };
                        if send {
                            self.formation_speed(&w.v, sp);
                            w.last_speed = Some((Instant::now(), sp));
                        }
                    }
                }
                let due = match (w.how.method, &w.last_sent) {
                    (_, None) => true,
                    (FollowMethod::PositionTarget, Some(_)) => true,
                    (FollowMethod::Reposition, Some((at, prev))) => {
                        at.elapsed() >= Duration::from_secs(1)
                            && (geo::distance(prev.lat, prev.lon, t.lat, t.lon) > 1.0
                                || (prev.height - t.height).abs() > 0.5
                                || at.elapsed() >= Duration::from_secs(5))
                    }
                };
                if !due {
                    continue;
                }
                // Only multicopters turn to the leader's heading.
                if w.how.circles || ground_vehicle(w.v.class) {
                    t.yaw = None;
                }
                if let Err(e) = self.follow_send(&w.v, w.how, &tel, &t) {
                    self.formation_drop(
                        sh,
                        l,
                        sys,
                        Leave::Error {
                            detail: e.to_string(),
                        },
                    );
                    continue;
                }
                w.last_sent = Some((Instant::now(), t));
                Self::formation_wing(sh, sys, |wg| wg.target = Some(slot_t));
                sh.status.lock().unwrap().sent += 1;
            }
            // All on their layers: from the next tick they fly to their slots.
            if layering && !waiting && !climbing {
                layering = false;
                let mut st = sh.status.lock().unwrap();
                for (wg, l) in st.wingmen.iter_mut().zip(&live) {
                    if l.is_some() && wg.state == WingState::Joining {
                        wg.state = WingState::InSlot;
                    }
                }
                drop(st);
                self.emit(super::CoreEvent::FormationChanged);
            }
        }
        // Stopped: planes get their own cruise speed back.
        for l in live.iter().flatten() {
            self.formation_cruise(l);
        }
    }
}
