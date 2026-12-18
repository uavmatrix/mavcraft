//! The supervisor: runs one job closed loop.
//!
//! For each step it sends every vehicle the step's compiled command (through
//! the gate again, with the vehicle as it is now), waits for the core to
//! report it accepted and shown, then checks the step's contract on every
//! tick: expectations by their deadlines, never-conditions all the time.
//! When a contract breaks it steps down the abort ladder by itself (hold,
//! then return home, then land) without waiting for the agent. Whenever the
//! operator (or a failsafe) takes the vehicle over, the job lets go of it at
//! once and sends nothing more.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::fleet::FleetAction;
use serde_json::json;

use crate::agent::{Agent, FleetResult, JobStatus, VehicleState};
use crate::gate::{self, GateCtx};
use crate::intent::{Intent, IntentKind};
use crate::model::VehicleView;
use crate::monitor::{envelope_guards, StepMonitor, Verdict};
use crate::plan::{Never, OnFailure, OnViolation, Plan};
use crate::recipes;

/// What the supervisor needs from the vehicles. `core_io::CoreIo` is the
/// real one; tests script their own.
pub trait FleetIo: Send + Sync + 'static {
    /// Every vehicle MavCraft knows, as it is now.
    fn vehicles(&self) -> Vec<VehicleView>;
    /// Send one fleet command to exactly one vehicle; returns the core's job
    /// id, whose end arrives through `Agent::on_fleet_job`.
    fn run(&self, action: FleetAction, sysid: u8) -> Result<u64, String>;
    /// Whether that fleet command still owns the vehicle (no other command
    /// reached it since).
    fn job_is_current(&self, job: u64, sysid: u8) -> bool;
    fn replaying(&self) -> bool;
    fn view_only(&self) -> bool;
    /// Read one parameter from a vehicle; None if it has none or is silent.
    fn read_param(&self, sysid: u8, name: &str) -> Option<f64>;
}

/// Skipped results that mean "already so": the step's command did its job.
fn skip_is_ok(reason: &str) -> bool {
    matches!(
        reason,
        "alreadyInMode" | "alreadyArmed" | "alreadyDisarmed" | "alreadyPaused"
    )
}

#[derive(Debug)]
enum Phase {
    /// A ground vehicle is being armed; `then` goes once it is.
    Arming {
        fleet: u64,
        since: Instant,
        then: FleetAction,
        guard: StepMonitor,
        /// The mode when the arm went out: arming changes no mode.
        mode: String,
    },
    /// Command sent; waiting for the core to report it done. The limits
    /// are already watched (a plane's takeoff can take 45 s to report).
    Commanding {
        fleet: u64,
        since: Instant,
        guard: StepMonitor,
        /// The mode when the command went out.
        mode: String,
    },
    /// Accepted: checking the contract.
    Watching {
        fleet: u64,
        since: Instant,
        mode: String,
        monitor: StepMonitor,
        met_at: Option<Instant>,
    },
    /// This vehicle's part of the step is done; it is still watched for
    /// takeovers and the limits until the whole step is.
    Done {
        fleet: u64,
        since: Instant,
        mode: String,
        monitor: StepMonitor,
    },
    /// On the abort ladder, one rung per tick so the other vehicles stay
    /// watched and Stop still works.
    Recovering(Recovery),
    /// Told to hold because another vehicle of the plan failed.
    Held,
    Out(VehicleState),
}

impl Phase {
    /// Nothing more to do for this step (a recovery goes on by itself).
    fn settled(&self) -> bool {
        matches!(
            self,
            Phase::Done { .. } | Phase::Held | Phase::Out(_) | Phase::Recovering(_)
        )
    }
}

#[derive(Debug)]
struct Recovery {
    rungs: Vec<Intent>,
    next: usize,
    why: String,
    attitude: bool,
    stage: Rung,
}

#[derive(Debug)]
enum Rung {
    /// Send the next rung.
    Ready,
    Sent {
        fleet: u64,
        since: Instant,
        rung: Intent,
        /// The vehicle's mode when the rung was sent.
        mode: String,
    },
    /// Accepted: is the problem gone after a while?
    Settling {
        fleet: u64,
        rung: Intent,
        until: Instant,
        t0: Instant,
        mode: String,
        mon: StepMonitor,
        still: bool,
    },
}

struct Veh {
    sysid: u8,
    phase: Phase,
    /// The guards in force for this step (envelope + the step's own), kept
    /// for the ladder.
    guards: Vec<Never>,
}

enum Stop {
    Abort(String),
    Expired,
    Rejected,
}

fn find(views: &[VehicleView], sysid: u8) -> Option<&VehicleView> {
    views.iter().find(|v| v.sysid == sysid)
}

fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// Modes a vehicle may move to by itself during a step without that being a
/// takeover: after a takeoff, PX4 switches to Hold and ArduPlane leaves
/// TAKEOFF to loiter. The same when a step was accepted while the vehicle
/// was still finishing a takeoff (`since`): PX4 takes a reposition in
/// TAKEOFF and then moves to Hold by itself. A mission ends in its own
/// return, landing or hold.
fn own_follow_on(intent: IntentKind, v: &VehicleView, since: &str) -> Vec<&'static str> {
    let c = &v.commands;
    let mut m = Vec::new();
    let in_takeoff = c.takeoff_mode.is_some_and(|t| same(t, since));
    let plane = v.fingerprint.class == VehicleClass::Plane;
    if intent == IntentKind::Takeoff || in_takeoff {
        m.extend(c.hold);
        m.extend(c.takeoff_mode);
        if plane {
            m.push("LOITER");
        }
    }
    if intent == IntentKind::Pause {
        m.extend(c.hold);
    }
    if matches!(intent, IntentKind::StartMission | IntentKind::Resume) {
        m.extend(c.hold);
        m.extend(c.rtl);
        m.extend(c.takeoff_mode);
        if let Some(mavcraft_core::autopilot::Land::Mode(l)) = c.land {
            m.push(l);
        }
        if plane {
            m.extend(["LOITER", "QRTL", "QLAND"]);
        }
    }
    m
}

/// Why the vehicle is no longer this job's, if it isn't: another command
/// reached it, or it changed mode in a way the step didn't cause. A step's
/// own follow-on mode becomes the mode watched from then on.
fn taken_over(
    agent: &Agent,
    fleet: u64,
    v: &VehicleView,
    intent: IntentKind,
    mode: &mut String,
) -> Option<String> {
    if !agent.sh.io.job_is_current(fleet, v.sysid) {
        return Some("another command reached the vehicle".into());
    }
    // A disarmed vehicle on the ground picks its own idle mode (PX4 goes to
    // Hold after landing): not a takeover.
    let idle = !v.armed && !(crate::monitor::flies(&v.fingerprint) && v.airborne);
    if idle || same(&v.mode, mode) {
        return None;
    }
    if own_follow_on(intent, v, mode)
        .iter()
        .any(|m| same(&v.mode, m))
    {
        *mode = v.mode.clone();
        return None;
    }
    Some(format!(
        "the vehicle changed to {} (operator or failsafe)",
        v.mode
    ))
}

/// Modes a command of the job may put the vehicle in while the core is
/// still carrying it out. Any other mode (MANUAL, STABILIZE, POSCTL...) is
/// the pilot's switch or a failsafe.
fn automatic_modes(v: &VehicleView) -> Vec<&'static str> {
    let c = &v.commands;
    let mut m: Vec<&'static str> = Vec::new();
    if v.fingerprint.firmware == mavcraft_core::autopilot::Firmware::ArduPilot {
        m.push("GUIDED");
    }
    m.extend(c.hold);
    m.extend(c.rtl);
    m.extend(c.mission);
    m.extend(c.takeoff_mode);
    if let Some(mavcraft_core::autopilot::Land::Mode(l)) = c.land {
        m.push(l);
    }
    if let Some(o) = c.orbit {
        m.push(o.mode);
    }
    if v.fingerprint.class == VehicleClass::Plane {
        m.extend(["LOITER", "QRTL", "QLAND"]);
    }
    m
}

/// A mode change while a command is under way that the job did not cause.
fn switched_away(v: &VehicleView, since: &str) -> bool {
    let idle = !v.armed && !(crate::monitor::flies(&v.fingerprint) && v.airborne);
    !idle && !same(&v.mode, since) && !automatic_modes(v).iter().any(|m| same(&v.mode, m))
}

/// A failure that may still have done part of the command (no answer in
/// time, a broken link mid-way), as opposed to a plain refusal.
fn uncertain(reason: &str) -> bool {
    reason.starts_with("timeout")
        || reason.starts_with("error")
        || reason.starts_with("vehicleChanged")
}

/// The guards for a step on a vehicle under the limits in force now.
fn guards_for(agent: &Agent, plan: &Plan, si: usize, v: &VehicleView) -> Vec<Never> {
    let policy = agent.sh.state.lock().unwrap().policy.clone();
    let limits = gate::effective(&policy.limits, &plan.envelope);
    let mut g = envelope_guards(&limits, v);
    g.extend(plan.steps[si].never.iter().cloned());
    g
}

/// One job's run: the vehicles it has let go of and the fleet command it
/// sent each vehicle last.
struct Run<'a> {
    agent: &'a Agent,
    id: u64,
    plan: &'a Plan,
    out: HashMap<u8, VehicleState>,
    last_fleet: HashMap<u8, u64>,
    failed_any: bool,
    policy_seen: u64,
    /// The step running now.
    si: usize,
}

impl Run<'_> {
    fn event(&self, sys: u8, code: &str, text: String) {
        self.agent.event(self.id, Some(sys), code, text);
    }

    fn send(&mut self, sys: u8, action: FleetAction, what: &str) -> Option<u64> {
        let f = send(self.agent, self.id, sys, action, what)?;
        self.last_fleet.insert(sys, f);
        Some(f)
    }

    /// Start the abort ladder for one vehicle and send its first rung now.
    fn recover(
        &mut self,
        v: &VehicleView,
        first: OnViolation,
        why: String,
        guards: &[Never],
    ) -> Phase {
        let rungs = match first {
            OnViolation::Hold => vec![Intent::Hold, Intent::ReturnHome, Intent::Land],
            OnViolation::ReturnHome => vec![Intent::ReturnHome, Intent::Land],
            OnViolation::Land => vec![Intent::Land],
        };
        let attitude = why.starts_with("tilt") || why.starts_with("vertical speed");
        let mut rec = Recovery {
            rungs,
            next: 0,
            why,
            attitude,
            stage: Rung::Ready,
        };
        self.step_recovery(&mut rec, v, guards)
            .unwrap_or(Phase::Recovering(rec))
    }

    /// Move one vehicle's ladder on. Some(phase) once it has ended.
    fn step_recovery(
        &mut self,
        rec: &mut Recovery,
        v: &VehicleView,
        guards: &[Never],
    ) -> Option<Phase> {
        let sys = v.sysid;
        let sh = self.agent.sh.clone();
        loop {
            match &mut rec.stage {
                Rung::Ready => {
                    let Some(rung) = rec.rungs.get(rec.next).cloned() else {
                        self.event(
                            sys,
                            "ladder",
                            "the abort ladder has no step left: the vehicle's own failsafes are in charge".into(),
                        );
                        return Some(Phase::Out(VehicleState::Failed));
                    };
                    rec.next += 1;
                    if !v.armed {
                        self.event(
                            sys,
                            "ladder",
                            "the vehicle is disarmed: nothing more to do".into(),
                        );
                        return Some(Phase::Out(VehicleState::Failed));
                    }
                    let able = match rung {
                        Intent::Hold => v.commands.hold.is_some(),
                        Intent::ReturnHome => v.commands.rtl.is_some(),
                        _ => v.commands.land.is_some(),
                    };
                    if !able {
                        continue;
                    }
                    self.event(sys, "ladder", format!("{}: {}", rung.summary(), rec.why));
                    if let Some(fleet) = self.send(sys, recipes::compile(&rung), &rung.summary()) {
                        rec.stage = Rung::Sent {
                            fleet,
                            since: Instant::now(),
                            rung,
                            mode: v.mode.clone(),
                        };
                        return None;
                    }
                }
                Rung::Sent {
                    fleet,
                    since,
                    rung,
                    mode,
                } => {
                    let (fleet, rung) = (*fleet, rung.clone());
                    // The pilot's own mode switch (an RC switch moves no
                    // fleet job) takes precedence over a rung not yet
                    // answered, as it does once one is.
                    if switched_away(v, mode) {
                        self.event(
                            sys,
                            "override",
                            format!(
                                "the vehicle changed to {} during the abort (operator or failsafe)",
                                v.mode
                            ),
                        );
                        return Some(Phase::Out(VehicleState::Failed));
                    }
                    let r = sh.state.lock().unwrap().fleet_results.get(&fleet).cloned();
                    let Some(r) = r else {
                        if !sh.io.job_is_current(fleet, sys) {
                            self.event(
                                sys,
                                "override",
                                "the operator took over during the abort".into(),
                            );
                            return Some(Phase::Out(VehicleState::Failed));
                        }
                        if since.elapsed() > sh.cfg.command_timeout {
                            rec.stage = Rung::Ready;
                            continue;
                        }
                        return None;
                    };
                    // Another command replaced the rung: the operator's.
                    if matches!(&r, FleetResult::Failed(s) if s.starts_with("superseded"))
                        || !sh.io.job_is_current(fleet, sys)
                    {
                        self.event(
                            sys,
                            "override",
                            "the operator took over during the abort".into(),
                        );
                        return Some(Phase::Out(VehicleState::Failed));
                    }
                    let ok = matches!(&r, FleetResult::Done)
                        || matches!(&r, FleetResult::Skipped(s) if skip_is_ok(s));
                    if !ok {
                        rec.stage = Rung::Ready;
                        continue;
                    }
                    let settle = match rung {
                        Intent::Hold => sh.cfg.hold_settle,
                        Intent::ReturnHome if rec.attitude => sh.cfg.rtl_settle,
                        // Returning home or landing is where the vehicle's
                        // own logic takes it from here.
                        _ => {
                            self.event(sys, "safe", format!("{} in progress", rung.summary()));
                            return Some(Phase::Out(VehicleState::Failed));
                        }
                    };
                    // The settle time must outlast the breach persistence,
                    // or a breach could never show.
                    let settle = settle.max(Duration::from_secs_f32(
                        crate::monitor::BREACH_PERSIST_S * 3.0,
                    ));
                    rec.stage = Rung::Settling {
                        fleet,
                        rung,
                        until: Instant::now() + settle,
                        t0: Instant::now(),
                        mode: v.mode.clone(),
                        mon: StepMonitor::new(Vec::new(), guards.to_vec(), v),
                        still: false,
                    };
                    return None;
                }
                Rung::Settling {
                    fleet,
                    rung,
                    until,
                    t0,
                    mode,
                    mon,
                    still,
                } => {
                    // The operator or a failsafe (an RC mode switch moves no
                    // fleet job) takes precedence over the ladder.
                    let idle = !v.armed;
                    if !sh.io.job_is_current(*fleet, sys) || !(idle || same(&v.mode, mode)) {
                        self.event(
                            sys,
                            "override",
                            "the operator took over during the abort".into(),
                        );
                        return Some(Phase::Out(VehicleState::Failed));
                    }
                    *still = matches!(
                        mon.check(v, t0.elapsed().as_secs_f32()),
                        Verdict::Breach { .. }
                    );
                    if Instant::now() < *until {
                        return None;
                    }
                    if !*still {
                        let what = rung.summary();
                        self.event(sys, "safe", format!("{what}: the problem cleared"));
                        return Some(Phase::Out(VehicleState::Failed));
                    }
                    rec.stage = Rung::Ready;
                }
            }
        }
    }

    /// The operator changed the limits: every running monitor gets them.
    fn refresh_limits(&mut self, vs: &mut [Veh], views: &[VehicleView], si: usize) {
        let now = self.agent.sh.state.lock().unwrap().policy_version;
        if now == self.policy_seen {
            return;
        }
        self.policy_seen = now;
        for veh in vs.iter_mut() {
            let Some(v) = find(views, veh.sysid) else {
                continue;
            };
            let g = guards_for(self.agent, self.plan, si, v);
            veh.guards = g.clone();
            match &mut veh.phase {
                Phase::Arming { guard, .. } | Phase::Commanding { guard, .. } => {
                    guard.set_nevers(g)
                }
                Phase::Watching { monitor, .. } | Phase::Done { monitor, .. } => {
                    monitor.set_nevers(g)
                }
                Phase::Recovering(Recovery {
                    stage: Rung::Settling { mon, .. },
                    ..
                }) => mon.set_nevers(g),
                _ => {}
            }
        }
    }

    /// One tick of step `si` for every vehicle. True when a vehicle failed.
    fn tick(&mut self, vs: &mut [Veh], si: usize) -> bool {
        let sh = self.agent.sh.clone();
        let views = sh.io.vehicles();
        self.refresh_limits(vs, &views, si);
        let step = &self.plan.steps[si];
        let intent = step.action.kind();
        let mut broke = false;
        for veh in vs.iter_mut() {
            let sys = veh.sysid;
            if matches!(veh.phase, Phase::Held | Phase::Out(_)) {
                continue;
            }
            let lost = match find(&views, sys) {
                None => Some("the vehicle is gone".to_string()),
                Some(v) if v.age_ms > sh.cfg.link_lost_after.as_millis() as u64 => Some(format!(
                    "link lost ({} ms without a message); the vehicle's own failsafe is in charge",
                    v.age_ms
                )),
                _ => None,
            };
            if let Some(why) = lost {
                let was_recovering = matches!(veh.phase, Phase::Recovering(_));
                veh.phase = Phase::Out(VehicleState::Lost);
                lose(
                    self.agent,
                    self.id,
                    sys,
                    &mut self.out,
                    VehicleState::Lost,
                    &why,
                );
                broke |= !was_recovering;
                continue;
            }
            let v = find(&views, sys).unwrap();
            let breach_first = |battery: bool, plan: &Plan| {
                if battery {
                    OnViolation::ReturnHome
                } else {
                    plan.on_violation
                }
            };
            let next: Option<Phase> = match &mut veh.phase {
                Phase::Arming {
                    fleet,
                    since,
                    then,
                    guard,
                    mode,
                } => {
                    let result = sh.state.lock().unwrap().fleet_results.get(fleet).cloned();
                    if !sh.io.job_is_current(*fleet, sys) {
                        self.event(
                            sys,
                            "override",
                            "another command reached the vehicle: the job lets go of it".into(),
                        );
                        Some(override_out(self.agent, self.id, sys, &mut self.out))
                    } else if !same(&v.mode, mode) {
                        // A mode switch by RC or a failsafe while arming: the
                        // queued drive must not take the vehicle back.
                        self.event(sys, "override", format!("the vehicle changed to {} (operator or failsafe): the job lets go of it", v.mode));
                        Some(override_out(self.agent, self.id, sys, &mut self.out))
                    } else if let Verdict::Breach { what, battery } =
                        guard.check(v, since.elapsed().as_secs_f32())
                    {
                        self.event(sys, "breach", what.clone());
                        let first = breach_first(battery, self.plan);
                        Some(self.recover(v, first, what, &veh.guards))
                    } else {
                        match result {
                            Some(FleetResult::Failed(r)) | Some(FleetResult::Skipped(r))
                                if !v.armed =>
                            {
                                self.event(
                                    sys,
                                    "command_failed",
                                    format!("the vehicle didn't arm: {r}"),
                                );
                                Some(Phase::Out(VehicleState::Failed))
                            }
                            _ if v.armed => {
                                let what = step.action.summary();
                                let then = then.clone();
                                let guard = std::mem::replace(
                                    guard,
                                    StepMonitor::new(Vec::new(), Vec::new(), v),
                                );
                                let mode = v.mode.clone();
                                match self.send(sys, then, &what) {
                                    Some(f) => Some(Phase::Commanding {
                                        fleet: f,
                                        since: Instant::now(),
                                        guard,
                                        mode,
                                    }),
                                    None => Some(Phase::Out(VehicleState::Failed)),
                                }
                            }
                            _ if since.elapsed() > sh.cfg.command_timeout => {
                                self.event(
                                    sys,
                                    "command_failed",
                                    "the vehicle didn't arm in time".into(),
                                );
                                Some(Phase::Out(VehicleState::Failed))
                            }
                            _ => None,
                        }
                    }
                }
                Phase::Commanding {
                    fleet,
                    since,
                    guard,
                    mode,
                } => {
                    let fleet = *fleet;
                    let result = sh.state.lock().unwrap().fleet_results.get(&fleet).cloned();
                    if !sh.io.job_is_current(fleet, sys) {
                        self.event(
                            sys,
                            "override",
                            "another command reached the vehicle: the job lets go of it".into(),
                        );
                        Some(override_out(self.agent, self.id, sys, &mut self.out))
                    } else if switched_away(v, mode) {
                        self.event(sys, "override", format!("the vehicle changed to {} (operator or failsafe): the job lets go of it", v.mode));
                        Some(override_out(self.agent, self.id, sys, &mut self.out))
                    } else if let Verdict::Breach { what, battery } =
                        guard.check(v, since.elapsed().as_secs_f32())
                    {
                        self.event(sys, "breach", what.clone());
                        let first = breach_first(battery, self.plan);
                        Some(self.recover(v, first, what, &veh.guards))
                    } else {
                        match result {
                            // No answer can still mean the vehicle took the
                            // command (a lost acknowledgement): it is
                            // recovered, not just let go.
                            None if since.elapsed() > sh.cfg.command_timeout => {
                                let what = "no answer to the command in time; it may still have reached the vehicle".to_string();
                                self.event(sys, "command_failed", what.clone());
                                Some(self.recover(v, self.plan.on_violation, what, &veh.guards))
                            }
                            None => None,
                            Some(FleetResult::Done) => {
                                Some(watching(self.agent, self.id, sys, fleet, v, self.plan, si))
                            }
                            Some(FleetResult::Skipped(r)) if skip_is_ok(&r) => {
                                Some(watching(self.agent, self.id, sys, fleet, v, self.plan, si))
                            }
                            // ArduCopter refuses a disarm in an automatic mode
                            // until its land detector agrees, and then disarms
                            // by itself: watch for that instead of failing.
                            Some(FleetResult::Failed(r))
                                if intent == IntentKind::Disarm
                                    && !(crate::monitor::flies(&v.fingerprint) && v.airborne) =>
                            {
                                self.event(sys, "waiting", format!("disarm refused for now ({r}); waiting for the vehicle to disarm itself after landing"));
                                Some(watching(self.agent, self.id, sys, fleet, v, self.plan, si))
                            }
                            // Part of it may have happened (armed and climbing
                            // when the answer timed out): recover, don't drop.
                            Some(FleetResult::Failed(r)) if uncertain(&r) && v.armed => {
                                let what = format!("the command may have partly run ({r})");
                                self.event(sys, "command_failed", what.clone());
                                Some(self.recover(v, self.plan.on_violation, what, &veh.guards))
                            }
                            Some(FleetResult::Skipped(r)) | Some(FleetResult::Failed(r)) => {
                                self.event(
                                    sys,
                                    "command_failed",
                                    format!("the vehicle refused: {r}"),
                                );
                                Some(Phase::Out(VehicleState::Failed))
                            }
                        }
                    }
                }
                Phase::Watching {
                    fleet,
                    since,
                    mode,
                    monitor,
                    met_at,
                } => {
                    if let Some(why) = taken_over(self.agent, *fleet, v, intent, mode) {
                        self.event(sys, "override", format!("{why}: the job lets go of it"));
                        Some(override_out(self.agent, self.id, sys, &mut self.out))
                    } else {
                        match monitor.check(v, since.elapsed().as_secs_f32()) {
                            Verdict::Pending => None,
                            Verdict::Met => {
                                let wait = step.then_wait_s.unwrap_or(0.0);
                                let at = *met_at.get_or_insert_with(|| {
                                    self.agent.event(
                                        self.id,
                                        Some(sys),
                                        "expect_met",
                                        "contract met".into(),
                                    );
                                    Instant::now()
                                });
                                if at.elapsed().as_secs_f32() >= wait {
                                    let monitor = std::mem::replace(
                                        monitor,
                                        StepMonitor::new(Vec::new(), Vec::new(), v),
                                    );
                                    Some(Phase::Done {
                                        fleet: *fleet,
                                        since: *since,
                                        mode: mode.clone(),
                                        monitor,
                                    })
                                } else {
                                    None
                                }
                            }
                            Verdict::Breach { what, battery } => {
                                self.event(sys, "breach", what.clone());
                                let first = breach_first(battery, self.plan);
                                Some(self.recover(v, first, what, &veh.guards))
                            }
                            Verdict::Missed { what } => {
                                self.event(sys, "missed", what.clone());
                                Some(self.recover(v, self.plan.on_violation, what, &veh.guards))
                            }
                        }
                    }
                }
                Phase::Done {
                    fleet,
                    since,
                    mode,
                    monitor,
                } => {
                    if let Some(why) = taken_over(self.agent, *fleet, v, intent, mode) {
                        self.event(sys, "override", format!("{why}: the job lets go of it"));
                        Some(override_out(self.agent, self.id, sys, &mut self.out))
                    } else if let Verdict::Breach { what, battery } =
                        monitor.check(v, since.elapsed().as_secs_f32())
                    {
                        self.event(sys, "breach", what.clone());
                        let first = breach_first(battery, self.plan);
                        Some(self.recover(v, first, what, &veh.guards))
                    } else {
                        None
                    }
                }
                Phase::Recovering(rec) => {
                    let guards = veh.guards.clone();
                    self.step_recovery(rec, v, &guards)
                }
                Phase::Held | Phase::Out(_) => None,
            };
            let Some(n) = next else { continue };
            let was_recovering = matches!(veh.phase, Phase::Recovering(_));
            match &n {
                Phase::Out(st) => {
                    if *st != VehicleState::Overridden && !was_recovering {
                        broke = true;
                    }
                    self.out.entry(sys).or_insert(*st);
                    let st = *st;
                    self.agent.update(self.id, |j| set_state(j, sys, st, None));
                }
                Phase::Recovering(_) => {
                    broke = true;
                    self.out.entry(sys).or_insert(VehicleState::Failed);
                    self.agent
                        .update(self.id, |j| set_state(j, sys, VehicleState::Failed, None));
                }
                Phase::Done { .. } => {
                    self.event(sys, "step_done", format!("step {} done", si + 1));
                }
                _ => {}
            }
            veh.phase = n;
        }
        broke
    }

    /// Tell every vehicle the job still commands to hold (abort, time limit,
    /// hold-all on failure). Vehicles on the ladder keep their rung.
    fn hold_all(&mut self, vs: &mut [Veh], why: &str, mark: bool) {
        let views = self.agent.sh.io.vehicles();
        let intent = self.plan.steps[self.si.min(self.plan.steps.len() - 1)]
            .action
            .kind();
        for veh in vs.iter_mut() {
            if matches!(
                veh.phase,
                Phase::Out(_) | Phase::Held | Phase::Recovering(_)
            ) {
                continue;
            }
            let sys = veh.sysid;
            let owned = self
                .last_fleet
                .get(&sys)
                .is_none_or(|f| self.agent.sh.io.job_is_current(*f, sys));
            let v = find(&views, sys);
            // Nor over a pilot's mode switch or a failsafe.
            let switched = v.is_some_and(|v| match &mut veh.phase {
                Phase::Arming { mode, .. } => !same(&v.mode, mode),
                Phase::Commanding { mode, .. } => switched_away(v, mode),
                Phase::Watching { fleet, mode, .. } | Phase::Done { fleet, mode, .. } => {
                    taken_over(self.agent, *fleet, v, intent, mode).is_some()
                }
                _ => false,
            });
            if mark {
                veh.phase = Phase::Held;
            }
            // Only a vehicle this job still owns: never over the operator.
            let Some(v) = v else { continue };
            if !owned || switched {
                continue;
            }
            // A command still under way (a takeoff that is arming while the
            // telemetry still says disarmed) is superseded by the hold too.
            let pending = self.last_fleet.get(&sys).is_some_and(|f| {
                !self
                    .agent
                    .sh
                    .state
                    .lock()
                    .unwrap()
                    .fleet_results
                    .contains_key(f)
            });
            if (!v.armed && !pending) || v.commands.hold.is_none() {
                continue;
            }
            self.event(sys, "ladder", format!("hold: {why}"));
            let _ = self.send(sys, FleetAction::Hold, "hold");
        }
    }

    /// Stop now (Stop pressed, time limit): hold what the job owns; a ladder
    /// under way keeps the rung it reached.
    fn stop_all(&mut self, vs: &mut [Veh], why: &str) {
        self.hold_all(vs, why, true);
        for veh in vs.iter() {
            if matches!(veh.phase, Phase::Recovering(_)) {
                self.event(
                    veh.sysid,
                    "ladder",
                    "the job stopped during the abort ladder; the last rung stays in force".into(),
                );
            }
        }
    }
}

pub(crate) fn run_job(agent: Agent, id: u64) {
    let sh = agent.sh.clone();
    let tick = sh.cfg.tick;
    let Some(plan) = agent.job(id).map(|j| j.plan) else {
        return;
    };

    // Approval.
    if agent
        .job(id)
        .is_some_and(|j| j.status == JobStatus::AwaitingApproval)
    {
        match wait_approval(&agent, id) {
            Ok(()) => {
                agent.update(id, |j| j.status = JobStatus::Running);
                agent.event(id, None, "approved", "the operator approved it".into());
            }
            Err(Stop::Rejected) => {
                agent.finish(
                    id,
                    JobStatus::Rejected,
                    "the operator rejected the plan".into(),
                );
                return;
            }
            Err(Stop::Expired) => {
                agent.finish(
                    id,
                    JobStatus::Expired,
                    "nobody approved the plan in time".into(),
                );
                return;
            }
            Err(Stop::Abort(why)) => {
                agent.finish(id, JobStatus::Aborted, why);
                return;
            }
        }
    }

    let sysids: Vec<u8> = agent
        .job(id)
        .map(|j| j.vehicles.iter().map(|v| v.sysid).collect())
        .unwrap_or_default();
    let started = Instant::now();
    let policy_seen = sh.state.lock().unwrap().policy_version;
    let mut run = Run {
        agent: &agent,
        id,
        plan: &plan,
        out: HashMap::new(),
        last_fleet: HashMap::new(),
        failed_any: false,
        policy_seen,
        si: 0,
    };
    let mut vs: Vec<Veh> = Vec::new();
    // Set when the plan stops early (hold-all on a failure).
    let mut ending: Option<String> = None;
    let mut last_si = 0;
    let over_time = |started: Instant| {
        let max = agent.policy().limits.clamped().max_job_s;
        started.elapsed().as_secs_f32() > max
    };

    'steps: for (si, step) in plan.steps.iter().enumerate() {
        last_si = si;
        // Stopped before this step went out (even before the first one):
        // nothing new is sent.
        if let Some(why) = abort_requested(&agent, id) {
            run.stop_all(&mut vs, "aborted");
            agent.finish(id, JobStatus::Aborted, why);
            return;
        }
        run.si = si;
        agent.update(id, |j| j.step = si);
        agent.event(
            id,
            None,
            "step_started",
            format!("step {}: {}", si + 1, step.action.summary()),
        );
        let mut views = sh.io.vehicles();
        // A ground vehicle that was just told to hold may still be rolling:
        // give it up to 10 s to stop before the gate checks a disarm.
        if step.action.kind() == IntentKind::Disarm {
            let rolling = |views: &[VehicleView], out: &HashMap<u8, VehicleState>| {
                sysids.iter().any(|&s| {
                    !out.contains_key(&s)
                        && find(views, s).is_some_and(|v| {
                            !crate::monitor::flies(&v.fingerprint) && v.armed && v.groundspeed > 1.0
                        })
                })
            };
            // The wait is supervised like any other: Stop, the time limit and
            // the previous step's contracts still count.
            let until = Instant::now() + Duration::from_secs(10);
            while rolling(&views, &run.out) && Instant::now() < until {
                if let Some(why) = abort_requested(&agent, id) {
                    run.stop_all(&mut vs, "aborted");
                    agent.finish(id, JobStatus::Aborted, why);
                    return;
                }
                if over_time(started) {
                    run.stop_all(&mut vs, "job time limit");
                    agent.finish(
                        id,
                        JobStatus::Failed,
                        "the job ran past its time limit; vehicles told to hold".into(),
                    );
                    return;
                }
                if si > 0 {
                    run.si = si - 1;
                    run.tick(&mut vs, si - 1);
                    run.si = si;
                }
                std::thread::sleep(tick);
                views = sh.io.vehicles();
            }
        }
        let policy = sh.state.lock().unwrap().policy.clone();

        // Gate every vehicle first: a refusal under hold-all must stop the
        // others before any of them gets the new step.
        let mut go: Vec<(u8, gate::Compiled, VehicleView)> = Vec::new();
        let mut refused = false;
        for &sys in &sysids {
            if run.out.contains_key(&sys) {
                continue;
            }
            // Taken over between two steps: let go, never take it back.
            if run
                .last_fleet
                .get(&sys)
                .is_some_and(|f| !sh.io.job_is_current(*f, sys))
            {
                agent.event(
                    id,
                    Some(sys),
                    "override",
                    "another command reached the vehicle: the job lets go of it".into(),
                );
                override_out(&agent, id, sys, &mut run.out);
                continue;
            }
            let Some(v) = find(&views, sys) else {
                lose(
                    &agent,
                    id,
                    sys,
                    &mut run.out,
                    VehicleState::Lost,
                    "the vehicle is gone",
                );
                refused = true;
                continue;
            };
            // Switched by the pilot (an RC mode switch moves no fleet job)
            // since the step before finished: let go as well.
            if si > 0 {
                let prev = plan.steps[si - 1].action.kind();
                let switched =
                    vs.iter_mut()
                        .find(|x| x.sysid == sys)
                        .and_then(|x| match &mut x.phase {
                            Phase::Done { fleet, mode, .. } => {
                                taken_over(&agent, *fleet, v, prev, mode)
                            }
                            _ => None,
                        });
                if let Some(why) = switched {
                    agent.event(
                        id,
                        Some(sys),
                        "override",
                        format!("{why}: the job lets go of it"),
                    );
                    override_out(&agent, id, sys, &mut run.out);
                    continue;
                }
            }
            let ctx = GateCtx {
                policy: &policy,
                envelope: &plan.envelope,
                replaying: sh.io.replaying(),
                view_only: sh.io.view_only(),
                leased_by_other: None,
            };
            match gate::check(&step.action, v, &ctx) {
                Ok(c) => go.push((sys, c, v.clone())),
                Err(e) => {
                    agent.event(id, Some(sys), "refused", e.message.clone());
                    lose(
                        &agent,
                        id,
                        sys,
                        &mut run.out,
                        VehicleState::Failed,
                        &e.message,
                    );
                    refused = true;
                    // Whatever the step before left it doing (a mission still
                    // flying) must not go on unwatched: the ladder takes it.
                    let prev = vs
                        .iter_mut()
                        .find(|x| x.sysid == sys && matches!(x.phase, Phase::Done { .. }));
                    if let (Some(veh), true) = (prev, v.armed) {
                        let guards = guards_for(&agent, &plan, si, v);
                        veh.guards = guards.clone();
                        let why = format!("step {} refused: {}", si + 1, e.message);
                        veh.phase = run.recover(v, plan.on_violation, why, &guards);
                    }
                }
            }
        }
        if refused {
            run.failed_any = true;
            if plan.on_failure == OnFailure::HoldAll {
                // The vehicles of the step before still belong to the job.
                run.hold_all(&mut vs, "another vehicle of the plan failed", true);
                ending =
                    Some("a vehicle failed and every vehicle of the plan was told to hold".into());
                break 'steps;
            }
        }
        // The step before is over: only ladders under way stay on the list.
        vs.retain(|v| matches!(v.phase, Phase::Recovering(_)));

        if let Some(why) = abort_requested(&agent, id) {
            run.stop_all(&mut vs, "aborted");
            agent.finish(id, JobStatus::Aborted, why);
            return;
        }
        let mut send_failed = false;
        for (sys, compiled, v) in go {
            let guards = guards_for(&agent, &plan, si, &v);
            let (first, what) = if compiled.arm_first {
                (FleetAction::Arm, "arm".to_string())
            } else {
                (compiled.action.clone(), step.action.summary())
            };
            let Some(fleet) = run.send(sys, first, &what) else {
                lose(
                    &agent,
                    id,
                    sys,
                    &mut run.out,
                    VehicleState::Failed,
                    "the command could not be sent",
                );
                send_failed = true;
                continue;
            };
            agent.update(id, |j| set_state(j, sys, VehicleState::Running, None));
            let guard = StepMonitor::new(Vec::new(), guards.clone(), &v);
            let mode = v.mode.clone();
            let phase = if compiled.arm_first {
                Phase::Arming {
                    fleet,
                    since: Instant::now(),
                    then: compiled.action.clone(),
                    guard,
                    mode,
                }
            } else {
                Phase::Commanding {
                    fleet,
                    since: Instant::now(),
                    guard,
                    mode,
                }
            };
            vs.push(Veh {
                sysid: sys,
                phase,
                guards,
            });
        }

        // Watch the step until every vehicle is done, out or recovering.
        loop {
            if let Some(why) = abort_requested(&agent, id) {
                run.stop_all(&mut vs, "aborted");
                agent.finish(id, JobStatus::Aborted, why);
                return;
            }
            if over_time(started) {
                run.stop_all(&mut vs, "job time limit");
                agent.finish(
                    id,
                    JobStatus::Failed,
                    "the job ran past its time limit; vehicles told to hold".into(),
                );
                return;
            }
            let broke = run.tick(&mut vs, si) || std::mem::take(&mut send_failed);
            if broke {
                run.failed_any = true;
                if plan.on_failure == OnFailure::HoldAll {
                    run.hold_all(&mut vs, "another vehicle of the plan failed", true);
                    ending = Some(
                        "a vehicle failed and every vehicle of the plan was told to hold".into(),
                    );
                    break 'steps;
                }
            }
            if vs.iter().all(|v| v.phase.settled()) {
                break;
            }
            std::thread::sleep(tick);
        }
        if run.out.len() == sysids.len() {
            break;
        }
    }

    // Ladders still under way run to their end (Stop and the time limit
    // still count) before the job reports; vehicles already done stay
    // watched meanwhile (a limit broken now still starts their ladder).
    while vs.iter().any(|v| matches!(v.phase, Phase::Recovering(_))) {
        if let Some(why) = abort_requested(&agent, id) {
            run.stop_all(&mut vs, "aborted");
            agent.finish(id, JobStatus::Aborted, why);
            return;
        }
        if over_time(started) {
            run.stop_all(&mut vs, "job time limit");
            agent.finish(
                id,
                JobStatus::Failed,
                "the job ran past its time limit; vehicles told to hold".into(),
            );
            return;
        }
        run.tick(&mut vs, last_si);
        std::thread::sleep(tick);
    }

    if let Some(text) = ending {
        agent.finish(id, JobStatus::Failed, text);
        return;
    }
    for &sys in &sysids {
        if !run.out.contains_key(&sys) {
            agent.update(id, |j| set_state(j, sys, VehicleState::Done, None));
        }
    }
    let overridden = run.out.values().any(|s| *s == VehicleState::Overridden);
    let (status, text) = if run.out.is_empty() {
        (JobStatus::Done, "every step done".to_string())
    } else if overridden && !run.failed_any {
        (JobStatus::Overridden, "the operator took over".to_string())
    } else {
        (
            JobStatus::Failed,
            "not every vehicle finished the plan; see the events".to_string(),
        )
    };
    agent.finish(id, status, text);
}

fn wait_approval(agent: &Agent, id: u64) -> Result<(), Stop> {
    let sh = &agent.sh;
    let until = Instant::now() + sh.cfg.approval_timeout;
    let mut s = sh.state.lock().unwrap();
    loop {
        let Some(j) = s.jobs.get(&id) else {
            return Err(Stop::Abort("job gone".into()));
        };
        if let Some(why) = &j.abort {
            return Err(Stop::Abort(why.clone()));
        }
        match j.approval {
            Some(true) => return Ok(()),
            Some(false) => return Err(Stop::Rejected),
            None => {}
        }
        if !s.policy.enabled {
            return Err(Stop::Abort("agent control was turned off".into()));
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(Stop::Expired);
        }
        s = sh
            .changed
            .wait_timeout(s, left.min(Duration::from_millis(500)))
            .unwrap()
            .0;
    }
}

fn abort_requested(agent: &Agent, id: u64) -> Option<String> {
    let s = agent.sh.state.lock().unwrap();
    s.jobs.get(&id).and_then(|j| j.abort.clone())
}

fn set_state(j: &mut crate::agent::JobSnapshot, sys: u8, st: VehicleState, detail: Option<String>) {
    if let Some(v) = j.vehicles.iter_mut().find(|v| v.sysid == sys) {
        v.state = st;
        if detail.is_some() {
            v.detail = detail;
        }
    }
}

fn lose(
    agent: &Agent,
    id: u64,
    sys: u8,
    out: &mut HashMap<u8, VehicleState>,
    st: VehicleState,
    why: &str,
) {
    out.entry(sys).or_insert(st);
    if st == VehicleState::Lost {
        agent.event(id, Some(sys), "lost", why.to_string());
    }
    let why = why.to_string();
    agent.update(id, |j| set_state(j, sys, st, Some(why)));
}

fn override_out(agent: &Agent, id: u64, sys: u8, out: &mut HashMap<u8, VehicleState>) -> Phase {
    out.entry(sys).or_insert(VehicleState::Overridden);
    agent.update(id, |j| {
        set_state(j, sys, VehicleState::Overridden, Some("taken over".into()))
    });
    Phase::Out(VehicleState::Overridden)
}

fn watching(
    agent: &Agent,
    id: u64,
    sys: u8,
    fleet: u64,
    v: &VehicleView,
    plan: &Plan,
    si: usize,
) -> Phase {
    let step = &plan.steps[si];
    let policy = agent.sh.state.lock().unwrap().policy.clone();
    let limits = gate::effective(&policy.limits, &plan.envelope);
    let mut nevers = envelope_guards(&limits, v);
    nevers.extend(step.never.iter().cloned());
    let expects = if step.expect.is_empty() {
        let (dist, dz) = target_distance(&step.action, v);
        let home = v.has_home.then_some((v.home_lat, v.home_lon));
        recipes::default_expect(&v.fingerprint, &step.action, dist, dz, home)
    } else {
        step.expect.clone()
    };
    agent.event(
        id,
        Some(sys),
        "accepted",
        format!(
            "{} accepted (now {}); watching {} expectation(s) and {} limit(s)",
            step.action.summary(),
            v.mode,
            expects.len(),
            nevers.len()
        ),
    );
    Phase::Watching {
        fleet,
        since: Instant::now(),
        mode: v.mode.clone(),
        monitor: StepMonitor::new(expects, nevers, v),
        met_at: None,
    }
}

/// Horizontal distance to an intent's target and height to change.
fn target_distance(i: &Intent, v: &VehicleView) -> (f64, f32) {
    match i {
        Intent::Goto { lat, lon, alt_m } => (
            mavcraft_core::state::haversine_m(v.lat, v.lon, *lat, *lon),
            alt_m - v.alt_rel,
        ),
        Intent::ChangeAlt { alt_m } | Intent::Takeoff { alt_m } => (0.0, alt_m - v.alt_rel),
        Intent::Land => (0.0, v.alt_rel),
        Intent::ReturnHome => (
            if v.has_home {
                v.dist_to_home as f64
            } else {
                0.0
            },
            v.alt_rel,
        ),
        _ => (0.0, 0.0),
    }
}

/// Send one compiled command and log it.
fn send(agent: &Agent, id: u64, sys: u8, action: FleetAction, what: &str) -> Option<u64> {
    match agent.sh.io.run(action.clone(), sys) {
        Ok(fleet) => {
            {
                let mut s = agent.sh.state.lock().unwrap();
                // The result may already be in (a fast fake, a skip).
                if !s.fleet_results.contains_key(&fleet) {
                    s.in_flight.insert(fleet);
                }
            }
            agent.audit(
                "command",
                json!({ "job": id, "sysid": sys, "action": action, "fleet_job": fleet }),
            );
            agent.event(id, Some(sys), "command_sent", format!("sent: {what}"));
            Some(fleet)
        }
        Err(e) => {
            agent.event(id, Some(sys), "command_failed", format!("{what}: {e}"));
            None
        }
    }
}
