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
//! - Each wingman flies its own altitude layer above the leader.
//! - A wingman leaves the formation, and is never pulled back, when its mode
//!   changes, another command is sent to it (RTL, Land...), it disarms or
//!   goes quiet. It then keeps doing what it was last told.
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

/// What the loop keeps for one wingman.
struct Live {
    v: Target,
    how: Follow,
    /// Its place in the shape (0 = first slot).
    slot: usize,
    last_sent: Option<(Instant, follow::Target)>,
    seen_mode: bool,
    joined: Instant,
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
                Ok((
                    Live {
                        v,
                        how,
                        slot: 0,
                        last_sent: None,
                        seen_mode: false,
                        joined: Instant::now(),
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
            for (w, l) in status.wingmen.iter().zip(&live) {
                if l.is_some() {
                    f.current_job.insert(w.sysid, job);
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
            .spawn(move || me.formation_loop(&sh, lv, job, n, live, s))
            .map_err(|e| Error::Io(e.to_string()))?;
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
        *live = None;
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

    fn formation_loop(
        &self,
        sh: &FormationShared,
        lv: Target,
        job: u64,
        n: usize,
        mut live: Vec<Option<Live>>,
        stop: Arc<AtomicBool>,
    ) {
        let leader = lv.sys;
        // Switch the wingmen to the mode they follow in, all at once.
        let switched: Vec<Option<Result<(), Error>>> = thread::scope(|s| {
            let hs: Vec<_> = live
                .iter()
                .map(|l| {
                    l.as_ref().map(|l| {
                        s.spawn(|| {
                            if l.how.method == FollowMethod::PositionTarget
                                || l.v.fw == autopilot::Firmware::ArduPilot
                            {
                                self.follow_mode(&l.v, l.how.mode)
                            } else {
                                Ok(())
                            }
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
                Ok(()) => {
                    let l = l.as_mut().expect("joining wingman");
                    l.seen_mode = l.v.fw == autopilot::Firmware::ArduPilot;
                    l.joined = Instant::now();
                    Self::formation_wing(sh, sys, |w| w.state = WingState::InSlot);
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
        while !stop.load(Ordering::SeqCst) {
            thread::sleep(TICK);
            if stop.load(Ordering::SeqCst) {
                return;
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
                if !self.is_current(job, sys) {
                    // Another formation takes a wingman by marking it here
                    // first and then superseding its job; if the job changed
                    // after `removed` was taken, that mark says why.
                    let why = sh
                        .remove
                        .lock()
                        .unwrap()
                        .remove(&sys)
                        .unwrap_or(Leave::OtherCommand);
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
                let mut t = t;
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
                Self::formation_wing(sh, sys, |wg| wg.target = Some(t));
                sh.status.lock().unwrap().sent += 1;
            }
        }
    }
}
