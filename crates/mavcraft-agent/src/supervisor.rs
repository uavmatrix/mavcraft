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
    },
    /// Command sent; waiting for the core to report it done.
    Commanding {
        fleet: u64,
        since: Instant,
    },
    /// Accepted: checking the contract.
    Watching {
        fleet: u64,
        since: Instant,
        mode: String,
        monitor: StepMonitor,
        met_at: Option<Instant>,
    },
    Done,
    Out(VehicleState),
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

/// Modes a vehicle may move to by itself during a step without that being a
/// takeover: after a takeoff, PX4 switches to Hold and ArduPlane leaves
/// TAKEOFF to loiter. The same when a step was accepted while the vehicle
/// was still finishing a takeoff (`since`): PX4 takes a reposition in
/// TAKEOFF and then moves to Hold by itself.
fn own_follow_on(intent: IntentKind, v: &VehicleView, since: &str) -> Vec<&'static str> {
    let c = &v.commands;
    let mut m = Vec::new();
    let in_takeoff = c
        .takeoff_mode
        .is_some_and(|t| t.eq_ignore_ascii_case(since));
    if intent == IntentKind::Takeoff || in_takeoff {
        m.extend(c.hold);
        m.extend(c.takeoff_mode);
        if v.fingerprint.class == VehicleClass::Plane {
            m.push("LOITER");
        }
    }
    if intent == IntentKind::Pause {
        m.extend(c.hold);
    }
    m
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
    let mut failed_any = false;
    let mut out_states: HashMap<u8, VehicleState> = HashMap::new();
    let mut last_fleet: HashMap<u8, u64> = HashMap::new();

    for (si, step) in plan.steps.iter().enumerate() {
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
            let rolling = |views: &[VehicleView]| {
                sysids.iter().any(|&s| {
                    find(views, s).is_some_and(|v| {
                        !crate::monitor::flies(&v.fingerprint) && v.armed && v.groundspeed > 1.0
                    })
                })
            };
            let until = Instant::now() + Duration::from_secs(10);
            while rolling(&views) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(100));
                views = sh.io.vehicles();
            }
        }
        let policy = sh.state.lock().unwrap().policy.clone();
        let mut vs: Vec<Veh> = Vec::new();
        for &sys in &sysids {
            if out_states.contains_key(&sys) {
                continue;
            }
            let Some(v) = find(&views, sys) else {
                lose(
                    &agent,
                    id,
                    sys,
                    &mut out_states,
                    VehicleState::Lost,
                    "the vehicle is gone",
                );
                failed_any = true;
                continue;
            };
            let ctx = GateCtx {
                policy: &policy,
                envelope: &plan.envelope,
                replaying: sh.io.replaying(),
                view_only: sh.io.view_only(),
                leased_by_other: None,
            };
            let compiled = match gate::check(&step.action, v, &ctx) {
                Ok(c) => c,
                Err(e) => {
                    agent.event(id, Some(sys), "refused", e.message.clone());
                    lose(
                        &agent,
                        id,
                        sys,
                        &mut out_states,
                        VehicleState::Failed,
                        &e.message,
                    );
                    failed_any = true;
                    continue;
                }
            };
            let limits = gate::effective(&policy.limits, &plan.envelope);
            let mut guards = envelope_guards(&limits, v);
            guards.extend(step.never.iter().cloned());
            let (first, what) = if compiled.arm_first {
                (FleetAction::Arm, "arm".to_string())
            } else {
                (compiled.action.clone(), step.action.summary())
            };
            let fleet = match send(&agent, id, sys, first, &what) {
                Some(f) => f,
                None => {
                    lose(
                        &agent,
                        id,
                        sys,
                        &mut out_states,
                        VehicleState::Failed,
                        "the command could not be sent",
                    );
                    failed_any = true;
                    continue;
                }
            };
            last_fleet.insert(sys, fleet);
            agent.update(id, |j| set_state(j, sys, VehicleState::Running, None));
            let phase = if compiled.arm_first {
                Phase::Arming {
                    fleet,
                    since: Instant::now(),
                    then: compiled.action.clone(),
                }
            } else {
                Phase::Commanding {
                    fleet,
                    since: Instant::now(),
                }
            };
            vs.push(Veh {
                sysid: sys,
                phase,
                guards,
            });
        }

        // Watch the step until every vehicle is done or out.
        loop {
            if let Some(why) = abort_requested(&agent, id) {
                hold_all(&agent, id, &vs, &last_fleet, "aborted");
                agent.finish(id, JobStatus::Aborted, why);
                return;
            }
            if started.elapsed().as_secs_f32() > policy.limits.clamped().max_job_s {
                hold_all(&agent, id, &vs, &last_fleet, "job time limit");
                agent.finish(
                    id,
                    JobStatus::Failed,
                    "the job ran past its time limit; vehicles told to hold".into(),
                );
                return;
            }
            let views = sh.io.vehicles();
            let mut broke: Option<u8> = None;
            for veh in vs.iter_mut() {
                let sys = veh.sysid;
                let Some(v) = find(&views, sys) else {
                    veh.phase = Phase::Out(VehicleState::Lost);
                    lose(
                        &agent,
                        id,
                        sys,
                        &mut out_states,
                        VehicleState::Lost,
                        "the vehicle is gone",
                    );
                    broke = Some(sys);
                    continue;
                };
                if matches!(veh.phase, Phase::Done | Phase::Out(_)) {
                    continue;
                }
                if v.age_ms > sh.cfg.link_lost_after.as_millis() as u64 {
                    veh.phase = Phase::Out(VehicleState::Lost);
                    lose(
                        &agent,
                        id,
                        sys,
                        &mut out_states,
                        VehicleState::Lost,
                        &format!("link lost ({} ms without a message); the vehicle's own failsafe is in charge", v.age_ms),
                    );
                    broke = Some(sys);
                    continue;
                }
                let next = match &mut veh.phase {
                    Phase::Arming { fleet, since, then } => {
                        let result = sh.state.lock().unwrap().fleet_results.get(fleet).cloned();
                        match result {
                            None if !sh.io.job_is_current(*fleet, sys) => {
                                Some(override_out(&agent, id, sys, &mut out_states))
                            }
                            Some(FleetResult::Failed(r)) | Some(FleetResult::Skipped(r))
                                if !v.armed =>
                            {
                                agent.event(
                                    id,
                                    Some(sys),
                                    "command_failed",
                                    format!("the vehicle didn't arm: {r}"),
                                );
                                Some(Phase::Out(VehicleState::Failed))
                            }
                            _ if v.armed => {
                                let what = plan.steps[si].action.summary();
                                match send(&agent, id, sys, then.clone(), &what) {
                                    Some(f) => {
                                        last_fleet.insert(sys, f);
                                        Some(Phase::Commanding {
                                            fleet: f,
                                            since: Instant::now(),
                                        })
                                    }
                                    None => Some(Phase::Out(VehicleState::Failed)),
                                }
                            }
                            _ if since.elapsed() > sh.cfg.command_timeout => {
                                agent.event(
                                    id,
                                    Some(sys),
                                    "command_failed",
                                    "the vehicle didn't arm in time".into(),
                                );
                                Some(Phase::Out(VehicleState::Failed))
                            }
                            _ => None,
                        }
                    }
                    Phase::Commanding { fleet, since } => {
                        let result = sh.state.lock().unwrap().fleet_results.get(fleet).cloned();
                        match result {
                            None if !sh.io.job_is_current(*fleet, sys) => {
                                Some(override_out(&agent, id, sys, &mut out_states))
                            }
                            None if since.elapsed() > sh.cfg.command_timeout => {
                                agent.event(
                                    id,
                                    Some(sys),
                                    "command_failed",
                                    "the vehicle didn't carry out the command in time".into(),
                                );
                                Some(Phase::Out(VehicleState::Failed))
                            }
                            None => None,
                            Some(FleetResult::Done) => {
                                Some(watching(&agent, id, sys, *fleet, v, &plan, si))
                            }
                            Some(FleetResult::Skipped(r)) if skip_is_ok(&r) => {
                                Some(watching(&agent, id, sys, *fleet, v, &plan, si))
                            }
                            // ArduCopter refuses a disarm in an automatic mode
                            // until its land detector agrees, and then disarms
                            // by itself: watch for that instead of failing.
                            Some(FleetResult::Failed(r))
                                if plan.steps[si].action.kind() == IntentKind::Disarm
                                    && !(crate::monitor::flies(&v.fingerprint) && v.airborne) =>
                            {
                                agent.event(
                                    id,
                                    Some(sys),
                                    "waiting",
                                    format!("disarm refused for now ({r}); waiting for the vehicle to disarm itself after landing"),
                                );
                                Some(watching(&agent, id, sys, *fleet, v, &plan, si))
                            }
                            Some(FleetResult::Skipped(r)) | Some(FleetResult::Failed(r)) => {
                                agent.event(
                                    id,
                                    Some(sys),
                                    "command_failed",
                                    format!("the vehicle refused: {r}"),
                                );
                                Some(Phase::Out(VehicleState::Failed))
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
                        let follow = own_follow_on(plan.steps[si].action.kind(), v, mode);
                        // A disarmed vehicle on the ground picks its own idle
                        // mode (PX4 goes to Hold after landing): not a takeover.
                        let idle =
                            !v.armed && !(crate::monitor::flies(&v.fingerprint) && v.airborne);
                        let mode_changed = !idle
                            && !v.mode.eq_ignore_ascii_case(mode)
                            && !follow.iter().any(|m| v.mode.eq_ignore_ascii_case(m));
                        let taken = !sh.io.job_is_current(*fleet, sys);
                        if taken || mode_changed {
                            let why = if taken {
                                "another command reached the vehicle".to_string()
                            } else {
                                format!("the vehicle changed to {} (operator or failsafe)", v.mode)
                            };
                            agent.event(
                                id,
                                Some(sys),
                                "override",
                                format!("{why}: the job lets go of it"),
                            );
                            Some(override_out(&agent, id, sys, &mut out_states))
                        } else {
                            if follow.iter().any(|m| v.mode.eq_ignore_ascii_case(m)) {
                                *mode = v.mode.clone();
                            }
                            match monitor.check(v, since.elapsed().as_secs_f32()) {
                                Verdict::Pending => None,
                                Verdict::Met => {
                                    let wait = plan.steps[si].then_wait_s.unwrap_or(0.0);
                                    let at = *met_at.get_or_insert_with(|| {
                                        agent.event(
                                            id,
                                            Some(sys),
                                            "expect_met",
                                            "contract met".into(),
                                        );
                                        Instant::now()
                                    });
                                    (at.elapsed().as_secs_f32() >= wait).then_some(Phase::Done)
                                }
                                Verdict::Breach { what, battery } => {
                                    agent.event(id, Some(sys), "breach", what.clone());
                                    let first = if battery {
                                        OnViolation::ReturnHome
                                    } else {
                                        plan.on_violation
                                    };
                                    ladder(&agent, id, sys, first, &veh.guards, &what);
                                    Some(Phase::Out(VehicleState::Failed))
                                }
                                Verdict::Missed { what } => {
                                    agent.event(id, Some(sys), "missed", what.clone());
                                    ladder(&agent, id, sys, plan.on_violation, &veh.guards, &what);
                                    Some(Phase::Out(VehicleState::Failed))
                                }
                            }
                        }
                    }
                    Phase::Done | Phase::Out(_) => None,
                };
                if let Some(n) = next {
                    match &n {
                        Phase::Out(st) => {
                            if *st != VehicleState::Overridden {
                                broke = Some(sys);
                            }
                            out_states.entry(sys).or_insert(*st);
                            let st = *st;
                            agent.update(id, |j| set_state(j, sys, st, None));
                        }
                        Phase::Done => {
                            agent.event(
                                id,
                                Some(sys),
                                "step_done",
                                format!("step {} done", si + 1),
                            );
                        }
                        _ => {}
                    }
                    veh.phase = n;
                }
            }
            if broke.is_some() {
                failed_any = true;
                if plan.on_failure == OnFailure::HoldAll {
                    hold_all(
                        &agent,
                        id,
                        &vs,
                        &last_fleet,
                        "another vehicle of the plan failed",
                    );
                    agent.finish(
                        id,
                        JobStatus::Failed,
                        "a vehicle failed and every vehicle of the plan was told to hold".into(),
                    );
                    return;
                }
            }
            if vs
                .iter()
                .all(|v| matches!(v.phase, Phase::Done | Phase::Out(_)))
            {
                break;
            }
            if out_states.len() == sysids.len() {
                break;
            }
            std::thread::sleep(tick);
        }
        if out_states.len() == sysids.len() {
            break;
        }
    }

    for &sys in &sysids {
        if !out_states.contains_key(&sys) {
            agent.update(id, |j| set_state(j, sys, VehicleState::Done, None));
        }
    }
    let overridden = out_states.values().any(|s| *s == VehicleState::Overridden);
    let (status, text) = if out_states.is_empty() {
        (JobStatus::Done, "every step done".to_string())
    } else if overridden && !failed_any {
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
        recipes::default_expect(&v.fingerprint, &step.action, dist, dz)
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
        _ => (0.0, 0.0),
    }
}

/// Send one compiled command and log it.
fn send(agent: &Agent, id: u64, sys: u8, action: FleetAction, what: &str) -> Option<u64> {
    match agent.sh.io.run(action.clone(), sys) {
        Ok(fleet) => {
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

/// Wait for a fleet command's end, at most `timeout`. None: no answer, or
/// another command took the vehicle over (then `taken` is set).
fn wait_fleet(
    agent: &Agent,
    fleet: u64,
    sys: u8,
    timeout: Duration,
    taken: &mut bool,
) -> Option<FleetResult> {
    let until = Instant::now() + timeout;
    loop {
        if let Some(r) = agent
            .sh
            .state
            .lock()
            .unwrap()
            .fleet_results
            .get(&fleet)
            .cloned()
        {
            return Some(r);
        }
        if !agent.sh.io.job_is_current(fleet, sys) {
            *taken = true;
            return None;
        }
        if Instant::now() >= until {
            return None;
        }
        std::thread::sleep(agent.sh.cfg.tick);
    }
}

/// The abort ladder for one vehicle: from `first`, hold, then return home,
/// then land, each only if the vehicle can and the problem is still there.
/// De-escalations go out without approval but still through the vehicle's
/// own command table and bound to its system id.
fn ladder(agent: &Agent, id: u64, sys: u8, first: OnViolation, guards: &[Never], why: &str) {
    let rungs: &[Intent] = match first {
        OnViolation::Hold => &[Intent::Hold, Intent::ReturnHome, Intent::Land],
        OnViolation::ReturnHome => &[Intent::ReturnHome, Intent::Land],
        OnViolation::Land => &[Intent::Land],
    };
    let attitude = why.starts_with("tilt") || why.starts_with("vertical speed");
    for rung in rungs {
        let views = agent.sh.io.vehicles();
        let Some(v) = find(&views, sys) else { return };
        if !v.armed {
            agent.event(
                id,
                Some(sys),
                "ladder",
                "the vehicle is disarmed: nothing more to do".into(),
            );
            return;
        }
        let able = match rung {
            Intent::Hold => v.commands.hold.is_some(),
            Intent::ReturnHome => v.commands.rtl.is_some(),
            _ => v.commands.land.is_some(),
        };
        if !able {
            continue;
        }
        agent.event(
            id,
            Some(sys),
            "ladder",
            format!("{}: {}", rung.summary(), why),
        );
        let Some(fleet) = send(agent, id, sys, recipes::compile(rung), &rung.summary()) else {
            continue;
        };
        let mut taken = false;
        let r = wait_fleet(agent, fleet, sys, agent.sh.cfg.command_timeout, &mut taken);
        if taken {
            agent.event(
                id,
                Some(sys),
                "override",
                "the operator took over during the abort".into(),
            );
            return;
        }
        let ok = matches!(&r, Some(FleetResult::Done))
            || matches!(&r, Some(FleetResult::Skipped(s)) if skip_is_ok(s));
        if !ok {
            continue;
        }
        let settle = match rung {
            Intent::Hold => agent.sh.cfg.hold_settle,
            Intent::ReturnHome if attitude => agent.sh.cfg.rtl_settle,
            // Returning home or landing is where the vehicle's own logic
            // takes it from here.
            _ => {
                agent.event(
                    id,
                    Some(sys),
                    "safe",
                    format!("{} in progress", rung.summary()),
                );
                return;
            }
        };
        // Still broken after settling? Then the next rung. The settle time
        // must outlast the breach persistence, or a breach could never show.
        let settle = settle.max(Duration::from_secs_f32(
            crate::monitor::BREACH_PERSIST_S * 3.0,
        ));
        let until = Instant::now() + settle;
        let mut mon = StepMonitor::new(Vec::new(), guards.to_vec(), v);
        let t0 = Instant::now();
        let mut still = false;
        while Instant::now() < until {
            if !agent.sh.io.job_is_current(fleet, sys) {
                agent.event(
                    id,
                    Some(sys),
                    "override",
                    "the operator took over during the abort".into(),
                );
                return;
            }
            let views = agent.sh.io.vehicles();
            let Some(v) = find(&views, sys) else { return };
            still = matches!(
                mon.check(v, t0.elapsed().as_secs_f32()),
                Verdict::Breach { .. }
            );
            std::thread::sleep(agent.sh.cfg.tick);
        }
        if !still {
            agent.event(
                id,
                Some(sys),
                "safe",
                format!("{}: the problem cleared", rung.summary()),
            );
            return;
        }
    }
}

/// Tell every vehicle the job still commands to hold (abort, time limit,
/// hold-all on failure).
fn hold_all(agent: &Agent, id: u64, vs: &[Veh], last: &HashMap<u8, u64>, why: &str) {
    let views = agent.sh.io.vehicles();
    for veh in vs {
        if matches!(veh.phase, Phase::Out(_)) {
            continue;
        }
        let sys = veh.sysid;
        // Only a vehicle this job still owns: never over the operator.
        if last
            .get(&sys)
            .is_some_and(|f| !agent.sh.io.job_is_current(*f, sys))
        {
            continue;
        }
        let Some(v) = find(&views, sys) else { continue };
        if !v.armed || v.commands.hold.is_none() {
            continue;
        }
        agent.event(id, Some(sys), "ladder", format!("hold: {why}"));
        let _ = send(agent, id, sys, FleetAction::Hold, "hold");
    }
}
