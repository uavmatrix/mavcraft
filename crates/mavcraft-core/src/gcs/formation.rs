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

use std::collections::HashSet;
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
    /// Wingmen the user took out; the loop drops them on its next tick.
    remove: Mutex<HashSet<u8>>,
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
    pub fn formation_status(&self) -> Status {
        self.inner.formation.status.lock().unwrap().clone()
    }

    /// Change the shape, gap or altitude step while flying: the wingmen re-form.
    pub fn formation_settings(&self, s: Settings) {
        let s = s.clamped();
        *self.inner.formation.settings.lock().unwrap() = s;
        self.inner.formation.status.lock().unwrap().settings = Some(s);
    }

    /// Take one wingman out. It keeps holding the last point it was sent.
    pub fn formation_remove(&self, sysid: u8) {
        self.inner.formation.remove.lock().unwrap().insert(sysid);
    }

    /// Stop the formation. Wingmen hold the last point they were sent (Guided)
    /// until the pilot does something else.
    pub fn formation_stop(&self) {
        let run = self.inner.formation_run.lock().unwrap().take();
        if run.is_some() {
            drop(run);
            let mut st = self.inner.formation.status.lock().unwrap();
            if st.running() {
                st.state = State::Stopped(StopReason::User);
            }
            let leader = st.leader.unwrap_or(0);
            drop(st);
            self.op(OpKind::Command {
                command: format!("FORMATION_STOP #{leader}"),
                params: Vec::new(),
                result: "user".into(),
            });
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
        self.formation_stop();
        // A wingman that is following the ground station stops doing that.
        if self
            .follow_status()
            .sysid
            .is_some_and(|s| wingmen.contains(&s))
        {
            self.follow_stop();
        }
        let n = wingmen.len();
        let lp = pose(&ltel);
        let mut wings = Vec::with_capacity(n);
        let mut live: Vec<Option<Live>> = Vec::with_capacity(n);
        for (i, &sys) in wingmen.iter().enumerate() {
            let check = || -> Result<Live, Leave> {
                let v = self.fleet_target(sys).map_err(|_| Leave::VehicleLost)?;
                let how = v.kind.commands().follow.ok_or(Leave::CantFollow)?;
                let tel = self.fleet_tel(sys).ok_or(Leave::VehicleLost)?;
                if !flying(v.class, &tel) {
                    return Err(Leave::NotFlying);
                }
                if !tel.has_position {
                    return Err(Leave::NoPosition);
                }
                let t = formation::target(&lp, &pose(&tel), i, n, &settings);
                let gap = geo::distance(tel.lat, tel.lon, t.lat, t.lon);
                if gap > formation::MAX_START_GAP {
                    return Err(Leave::TooFar {
                        metres: gap.round() as u32,
                    });
                }
                Ok(Live {
                    v,
                    how,
                    last_sent: None,
                    seen_mode: false,
                    joined: Instant::now(),
                })
            };
            let (state, l) = match check() {
                Ok(l) => (WingState::Joining, Some(l)),
                Err(d) => (WingState::Dropped(d), None),
            };
            wings.push(Wing {
                sysid: sys,
                slot: i,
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
        if joining == 0 {
            status.state = State::Stopped(StopReason::NoWingmen);
            *self.inner.formation.status.lock().unwrap() = status.clone();
            return Ok(status);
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
        *self.inner.formation.settings.lock().unwrap() = settings;
        self.inner.formation.remove.lock().unwrap().clear();
        *self.inner.formation.status.lock().unwrap() = status.clone();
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
        let thread = thread::Builder::new()
            .name(format!("formation-{leader}"))
            .spawn(move || me.formation_loop(lv, job, n, live, s))
            .map_err(|e| Error::Io(e.to_string()))?;
        *self.inner.formation_run.lock().unwrap() = Some(FormationRun {
            stop,
            thread: Some(thread),
        });
        Ok(status)
    }

    fn formation_wing(&self, sys: u8, f: impl FnOnce(&mut Wing)) {
        let mut st = self.inner.formation.status.lock().unwrap();
        if let Some(w) = st.wingmen.iter_mut().find(|w| w.sysid == sys) {
            f(w);
        }
    }

    fn formation_drop(&self, live: &mut Option<Live>, sys: u8, why: Leave) {
        log::info!("formation: #{sys} left: {why:?}");
        *live = None;
        self.formation_wing(sys, |w| w.state = WingState::Dropped(why));
        self.emit(super::CoreEvent::FormationChanged);
    }

    fn formation_end(&self, leader: u8, live: &mut [Option<Live>], reason: StopReason) {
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
        self.inner.formation.status.lock().unwrap().state = State::Stopped(reason);
        self.emit(super::CoreEvent::FormationChanged);
    }

    fn formation_loop(
        &self,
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
                    self.formation_wing(sys, |w| w.state = WingState::InSlot);
                }
                Err(e) => self.formation_drop(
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
                return self.formation_end(leader, &mut live, StopReason::NoWingmen);
            }
            let settings = *self.inner.formation.settings.lock().unwrap();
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
                return self.formation_end(leader, &mut live, StopReason::LeaderLost);
            };
            match self.fleet_target(leader) {
                Ok(now) if same_vehicle(now.kind, lv.kind) => {}
                _ => return self.formation_end(leader, &mut live, StopReason::LeaderChanged),
            }
            if !ltel.armed {
                return self.formation_end(leader, &mut live, StopReason::LeaderDisarmed);
            }
            let waiting = !flying(lv.class, &ltel) || !ltel.has_position;
            {
                let mut st = self.inner.formation.status.lock().unwrap();
                if st.running() {
                    st.state = State::Running { waiting };
                }
            }
            let removed: HashSet<u8> =
                std::mem::take(&mut *self.inner.formation.remove.lock().unwrap());
            let lp = pose(&ltel);
            for (i, l) in live.iter_mut().enumerate() {
                let Some(w) = l.as_mut() else { continue };
                let sys = w.v.sys;
                if removed.contains(&sys) {
                    self.formation_drop(l, sys, Leave::Removed);
                    continue;
                }
                let Some(tel) = self
                    .fleet_tel(sys)
                    .filter(|_| quiet(sys).is_some_and(|q| q < VEHICLE_QUIET))
                else {
                    self.formation_drop(l, sys, Leave::VehicleLost);
                    continue;
                };
                match self.fleet_target(sys) {
                    Ok(now) if same_vehicle(now.kind, w.v.kind) => {}
                    _ => {
                        self.formation_drop(l, sys, Leave::VehicleChanged);
                        continue;
                    }
                }
                if !self.is_current(job, sys) {
                    self.formation_drop(l, sys, Leave::OtherCommand);
                    continue;
                }
                if !tel.armed {
                    self.formation_drop(l, sys, Leave::Disarmed);
                    continue;
                }
                if tel.mode.eq_ignore_ascii_case(w.how.mode) {
                    w.seen_mode = true;
                } else if w.seen_mode || w.joined.elapsed() > MODE_GRACE {
                    let mode = tel.mode.clone();
                    self.formation_drop(l, sys, Leave::ModeChanged { mode });
                    continue;
                }
                let t = formation::target(&lp, &pose(&tel), i, n, &settings);
                let off = geo::distance(tel.lat, tel.lon, t.lat, t.lon);
                if off > formation::MAX_SLOT_GAP {
                    let hold = self.follow_hold(&w.v);
                    self.formation_drop(l, sys, Leave::SlotJumped { hold });
                    continue;
                }
                self.formation_wing(sys, |wg| wg.off_by = Some(off as f32));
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
                        l,
                        sys,
                        Leave::Error {
                            detail: e.to_string(),
                        },
                    );
                    continue;
                }
                w.last_sent = Some((Instant::now(), t));
                self.formation_wing(sys, |wg| wg.target = Some(t));
                self.inner.formation.status.lock().unwrap().sent += 1;
            }
        }
    }
}
