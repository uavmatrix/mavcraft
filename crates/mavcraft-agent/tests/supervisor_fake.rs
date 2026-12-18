//! Ring 2: the supervisor closed loop against a scripted fake autopilot.
//!
//! The fake answers fleet commands the way the core reports them (done,
//! refused, or never), moves its vehicles toward their targets fast, and
//! lets each test inject a fault: a climb past the ceiling, a battery drop,
//! a vehicle that won't move, an operator taking over, a dead link. Every
//! test then checks what the supervisor sent (and did not send) and how
//! the job ended.

mod common;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use common::*;
use mavcraft_agent::agent::{JobSnapshot, JobStatus, VehicleState};
use mavcraft_agent::{Agent, AgentConfig, FleetIo, Level, Plan, Policy, VehicleView};
use mavcraft_core::autopilot::{Firmware, Flavor, VehicleClass};
use mavcraft_core::fleet::{FleetAction, FleetJobEvent, FleetStep};

const H_SPEED: f64 = 60.0; // m/s, so steps finish in well under a second
const V_SPEED: f32 = 30.0;

struct Sim {
    v: VehicleView,
    target: Option<(f64, f64, f32)>,
    /// Lands and disarms when it reaches the target (land, return home).
    land_at_target: bool,
}

#[derive(Default)]
struct Script {
    /// Fleet action kinds the vehicle refuses.
    refuse: HashSet<&'static str>,
    /// Fleet action kinds that never get an answer.
    silent: HashSet<&'static str>,
    /// The vehicle accepts commands but does not move.
    frozen: HashSet<u8>,
    /// Forced values, applied after every physics tick.
    force_alt: HashMap<u8, f32>,
    force_battery: HashMap<u8, i8>,
    /// No messages from it any more.
    mute: HashSet<u8>,
    /// Fleet action kinds that run but end in a core timeout.
    time_out: HashSet<&'static str>,
    /// Forced ground speed, applied after every physics tick.
    force_speed: HashMap<u8, f32>,
    /// `vehicles()` waits while this is set (to stop a job between its
    /// look at the fleet and its first command).
    hold_reads: bool,
}

struct Inner {
    sims: Vec<Sim>,
    next_job: u64,
    current: HashMap<u8, u64>,
    sent: Vec<(u8, String)>,
    script: Script,
    last_tick: Instant,
    muted_at: HashMap<u8, Instant>,
}

struct Fake {
    inner: Mutex<Inner>,
    agent: OnceLock<Weak<Agent>>,
}

fn kind_of(a: &FleetAction) -> &'static str {
    let k = serde_json::to_value(a).unwrap()["kind"]
        .as_str()
        .unwrap()
        .to_string();
    Box::leak(k.into_boxed_str())
}

fn move_toward(v: &mut VehicleView, (lat, lon, alt): (f64, f64, f32), dt: f64) -> bool {
    let d = mavcraft_core::state::haversine_m(v.lat, v.lon, lat, lon);
    let step = H_SPEED * dt;
    if d <= step || d < 0.01 {
        v.lat = lat;
        v.lon = lon;
    } else {
        let f = step / d;
        v.lat += (lat - v.lat) * f;
        v.lon += (lon - v.lon) * f;
    }
    let dz = alt - v.alt_rel;
    let sz = V_SPEED * dt as f32;
    v.climb = dz.signum() * dz.abs().min(sz) / dt as f32;
    v.climb = v.climb.clamp(-3.0, 3.0);
    if dz.abs() <= sz {
        v.alt_rel = alt;
    } else {
        v.alt_rel += sz * dz.signum();
    }
    v.groundspeed = if d > 0.5 { 5.0 } else { 0.0 };
    d <= step && dz.abs() <= sz
}

impl Fake {
    fn new(views: Vec<VehicleView>) -> Arc<Fake> {
        let sims = views
            .into_iter()
            .map(|v| Sim {
                v,
                target: None,
                land_at_target: false,
            })
            .collect();
        Arc::new(Fake {
            inner: Mutex::new(Inner {
                sims,
                next_job: 1000,
                current: HashMap::new(),
                sent: Vec::new(),
                script: Script::default(),
                last_tick: Instant::now(),
                muted_at: HashMap::new(),
            }),
            agent: OnceLock::new(),
        })
    }

    fn tick(&self) {
        let mut s = self.inner.lock().unwrap();
        let dt = s.last_tick.elapsed().as_secs_f64().min(0.2);
        s.last_tick = Instant::now();
        let frozen = s.script.frozen.clone();
        let force_alt = s.script.force_alt.clone();
        let force_bat = s.script.force_battery.clone();
        let force_speed = s.script.force_speed.clone();
        for sim in s.sims.iter_mut() {
            let sys = sim.v.sysid;
            if let (Some(t), false) = (sim.target, frozen.contains(&sys)) {
                let reached = move_toward(&mut sim.v, t, dt);
                if reached && sim.land_at_target {
                    if t.2 > 0.0 {
                        sim.target = Some((t.0, t.1, 0.0));
                    } else {
                        sim.v.airborne = false;
                        sim.v.armed = false;
                        sim.target = None;
                        sim.land_at_target = false;
                    }
                }
            }
            let flies = matches!(
                sim.v.fingerprint.class,
                VehicleClass::Copter | VehicleClass::Plane
            );
            if flies && sim.v.armed && sim.v.alt_rel > 0.5 {
                sim.v.airborne = true;
            }
            if let Some(a) = force_alt.get(&sys) {
                sim.v.alt_rel = *a;
            }
            if let Some(b) = force_bat.get(&sys) {
                sim.v.battery_remaining = *b;
            }
            if let Some(g) = force_speed.get(&sys) {
                sim.v.groundspeed = *g;
            }
            sim.v.dist_to_home = mavcraft_core::state::haversine_m(
                sim.v.home_lat,
                sim.v.home_lon,
                sim.v.lat,
                sim.v.lon,
            ) as f32;
        }
        let muted: Vec<u8> = s.script.mute.iter().copied().collect();
        for m in muted {
            let at = *s.muted_at.entry(m).or_insert_with(Instant::now);
            if let Some(sim) = s.sims.iter_mut().find(|x| x.v.sysid == m) {
                sim.v.age_ms = at.elapsed().as_millis() as u64;
            }
        }
    }

    fn with<R>(&self, f: impl FnOnce(&mut Inner) -> R) -> R {
        f(&mut self.inner.lock().unwrap())
    }

    fn sent(&self) -> Vec<(u8, String)> {
        self.with(|s| s.sent.clone())
    }

    fn sent_kinds(&self, sys: u8) -> Vec<String> {
        self.sent()
            .into_iter()
            .filter(|(s, _)| *s == sys)
            .map(|(_, k)| k)
            .collect()
    }

    /// The operator (or a failsafe) switches the vehicle's mode: the core
    /// marks the agent's fleet job as no longer current.
    fn operator_mode(&self, sys: u8, mode: &str) {
        self.with(|s| {
            s.next_job += 1;
            let j = s.next_job;
            s.current.insert(sys, j);
            let sim = s.sims.iter_mut().find(|x| x.v.sysid == sys).unwrap();
            sim.v.mode = mode.into();
            sim.target = None;
        });
    }

    fn view(&self, sys: u8) -> VehicleView {
        self.with(|s| s.sims.iter().find(|x| x.v.sysid == sys).unwrap().v.clone())
    }

    fn reply(&self, job: u64, sysid: u8, step: FleetStep) {
        let agent = self.agent.get().and_then(|w| w.upgrade());
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            if let Some(a) = agent {
                a.on_fleet_job(&FleetJobEvent { job, sysid, step });
            }
        });
    }
}

impl FleetIo for Fake {
    fn vehicles(&self) -> Vec<VehicleView> {
        while self.with(|s| s.script.hold_reads) {
            std::thread::sleep(Duration::from_millis(5));
        }
        self.tick();
        self.with(|s| s.sims.iter().map(|x| x.v.clone()).collect())
    }

    fn run(&self, action: FleetAction, sysid: u8) -> Result<u64, String> {
        self.tick();
        let kind = kind_of(&action);
        let (job, answer) = self.with(|s| {
            s.next_job += 1;
            let job = s.next_job;
            s.current.insert(sysid, job);
            s.sent.push((sysid, kind.to_string()));
            if s.script.refuse.contains(kind) {
                return (
                    job,
                    Some(FleetStep::Failed {
                        reason: "denied".into(),
                        detail: None,
                    }),
                );
            }
            if s.script.silent.contains(kind) {
                return (job, None);
            }
            let sim = s
                .sims
                .iter_mut()
                .find(|x| x.v.sysid == sysid)
                .expect("command to an unknown sysid");
            let v = &mut sim.v;
            let c = v.commands;
            let here = (v.lat, v.lon, v.alt_rel);
            match &action {
                FleetAction::Arm => v.armed = true,
                FleetAction::Disarm => {
                    if v.airborne {
                        return (
                            job,
                            Some(FleetStep::Failed {
                                reason: "flying".into(),
                                detail: None,
                            }),
                        );
                    }
                    v.armed = false;
                }
                FleetAction::Takeoff { alt, .. } => {
                    v.armed = true;
                    v.mode = c.takeoff_mode.unwrap_or("GUIDED").into();
                    sim.target = Some((here.0, here.1, *alt));
                }
                FleetAction::FlyTo { lat, lon, alt, .. } => {
                    v.mode = "GUIDED".into();
                    let alt = if matches!(
                        v.fingerprint.class,
                        VehicleClass::Copter | VehicleClass::Plane
                    ) {
                        *alt
                    } else {
                        0.0
                    };
                    sim.target = Some((*lat, *lon, alt));
                }
                FleetAction::ChangeAlt { alt } => {
                    v.mode = "GUIDED".into();
                    sim.target = Some((here.0, here.1, *alt));
                }
                FleetAction::Hold | FleetAction::Pause => {
                    v.mode = c.hold.unwrap_or("HOLD").into();
                    sim.target = Some(here);
                }
                FleetAction::Rtl { .. } => {
                    v.mode = c.rtl.unwrap_or("RTL").into();
                    sim.target = Some((v.home_lat, v.home_lon, here.2.max(15.0)));
                    sim.land_at_target = matches!(v.fingerprint.class, VehicleClass::Copter);
                }
                FleetAction::Land => {
                    v.mode = "LAND".into();
                    sim.target = Some((here.0, here.1, 0.0));
                    sim.land_at_target = true;
                }
                FleetAction::Orbit { .. } => v.mode = "CIRCLE".into(),
                FleetAction::StartMission | FleetAction::Continue => {
                    v.mode = c.mission.unwrap_or("AUTO").into()
                }
                FleetAction::ChangeSpeed { .. } => {}
                other => panic!("the agent sent a fleet command it never should: {other:?}"),
            }
            if s.script.time_out.contains(kind) {
                return (
                    job,
                    Some(FleetStep::Failed {
                        reason: "timeout".into(),
                        detail: Some("no answer".into()),
                    }),
                );
            }
            (job, Some(FleetStep::Done))
        });
        if let Some(step) = answer {
            self.reply(job, sysid, step);
        }
        Ok(job)
    }

    fn job_is_current(&self, job: u64, sysid: u8) -> bool {
        self.with(|s| s.current.get(&sysid) == Some(&job))
    }
    fn replaying(&self) -> bool {
        false
    }
    fn view_only(&self) -> bool {
        false
    }
    fn read_param(&self, _sysid: u8, _name: &str) -> Option<f64> {
        None
    }
}

fn copter(sysid: u8) -> VehicleView {
    view(
        sysid,
        fingerprint(
            Firmware::ArduPilot,
            Flavor::Stock,
            VehicleClass::Copter,
            QUAD,
            None,
            Some("4.6.2"),
        ),
    )
}

fn rover(sysid: u8) -> VehicleView {
    view(
        sysid,
        fingerprint(
            Firmware::ArduPilot,
            Flavor::Stock,
            VehicleClass::Rover,
            GROUND_ROVER,
            None,
            Some("4.6.2"),
        ),
    )
}

fn cfg() -> AgentConfig {
    AgentConfig {
        tick: Duration::from_millis(10),
        approval_timeout: Duration::from_secs(2),
        command_timeout: Duration::from_secs(2),
        link_lost_after: Duration::from_millis(600),
        hold_settle: Duration::from_millis(400),
        rtl_settle: Duration::from_millis(400),
        keep_jobs: 50,
    }
}

fn setup(views: Vec<VehicleView>, level: Level) -> (Arc<Fake>, Arc<Agent>) {
    let fake = Fake::new(views);
    let agent = Arc::new(Agent::new(fake.clone(), cfg(), None));
    let _ = fake.agent.set(Arc::downgrade(&agent));
    agent.set_policy(Policy {
        enabled: true,
        default_level: level,
        ..Policy::default()
    });
    (fake, agent)
}

fn plan(json: &str) -> Plan {
    serde_json::from_str(json).unwrap_or_else(|e| panic!("{e}: {json}"))
}

fn finish(agent: &Agent, id: u64, within: Duration) -> JobSnapshot {
    let until = Instant::now() + within;
    loop {
        let j = agent.job(id).unwrap();
        if j.status.finished() {
            return j;
        }
        assert!(
            Instant::now() < until,
            "job {id} still {:?}: {:#?}",
            j.status,
            j.events
        );
        agent.wait(id, j.version, Duration::from_millis(100));
    }
}

fn codes(j: &JobSnapshot) -> Vec<String> {
    j.events.iter().map(|e| e.code.clone()).collect()
}

fn far(m: f64) -> (f64, f64) {
    (HOME.0 + m / 111_320.0, HOME.1)
}

#[test]
fn a_plan_flies_through_and_sends_only_typed_fleet_commands() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    let (lat, lon) = far(80.0);
    let p = plan(&format!(
        r#"{{"vehicles":[1],"steps":[
            {{"do":{{"intent":"takeoff","alt_m":10}}}},
            {{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":15}}}},
            {{"do":{{"intent":"change_alt","alt_m":20}}}},
            {{"do":{{"intent":"land"}}}},
            {{"do":{{"intent":"disarm"}}}}]}}"#
    ));
    let j = agent.run(p, "test").expect("valid plan");
    assert_eq!(j.status, JobStatus::Running, "autonomous: no approval");
    let j = finish(&agent, j.id, Duration::from_secs(20));
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    assert_eq!(
        fake.sent_kinds(1),
        ["takeoff", "flyTo", "changeAlt", "land", "disarm"]
    );
    assert!(fake.sent().iter().all(|(s, _)| *s == 1));
    let v = fake.view(1);
    assert!(!v.armed && !v.airborne);
    // The lease is released: a new job may take the vehicle.
    assert!(agent
        .run(
            plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"}}]}"#),
            "test"
        )
        .is_ok());
}

#[test]
fn supervised_jobs_wait_for_approval_and_rejection_sends_nothing() {
    let (fake, agent) = setup(vec![copter(1)], Level::Supervised);
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"takeoff","alt_m":10}}]}"#);
    assert!(agent.validate(&p).needs_approval);
    let j = agent.run(p.clone(), "test").unwrap();
    assert_eq!(j.status, JobStatus::AwaitingApproval);
    std::thread::sleep(Duration::from_millis(200));
    assert!(fake.sent().is_empty(), "nothing goes out before approval");
    assert!(agent.approve(j.id, false));
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Rejected);
    assert!(fake.sent().is_empty());

    // Nobody answers: it expires, still nothing sent.
    let j = agent.run(p.clone(), "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Expired);
    assert!(fake.sent().is_empty());

    // Approved: it flies.
    let j = agent.run(p, "test").unwrap();
    assert!(agent.approve(j.id, true));
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1), ["takeoff"]);
}

#[test]
fn stopping_returning_and_landing_never_wait_for_approval() {
    let (_fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Supervised);
    for intent in ["hold", "return_home", "land"] {
        let p = plan(&format!(
            r#"{{"vehicles":[1],"steps":[{{"do":{{"intent":"{intent}"}}}}]}}"#
        ));
        assert!(!agent.validate(&p).needs_approval, "{intent}");
    }
}

#[test]
fn a_ceiling_breach_that_outlasts_hold_returns_home() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"envelope":{"max_alt_m":30},"steps":[
            {"do":{"intent":"takeoff","alt_m":10}},
            {"do":{"intent":"hold"},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    // Wait for the hold step, then the vehicle "climbs away" and stays there.
    let until = Instant::now() + Duration::from_secs(10);
    while agent.job(j.id).unwrap().step < 1 {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(100));
    fake.with(|s| s.script.force_alt.insert(1, 80.0));
    let j = finish(&agent, j.id, Duration::from_secs(20));
    assert_eq!(j.status, JobStatus::Failed, "{:#?}", j.events);
    assert!(codes(&j).contains(&"breach".to_string()), "{:#?}", j.events);
    // hold (step 2), then the ladder: hold, and return home when the
    // problem outlasts the hold. The vehicle's own return logic takes it
    // from there (only an attitude problem goes on to land).
    assert_eq!(
        fake.sent_kinds(1),
        ["takeoff", "hold", "hold", "rtl"],
        "{:#?}",
        j.events
    );
    assert_eq!(
        j.vehicles[0].state,
        VehicleState::Failed,
        "the vehicle is out of the job after a breach"
    );
}

#[test]
fn an_attitude_problem_that_outlasts_return_home_lands() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"steps":[
            {"do":{"intent":"takeoff","alt_m":10}},
            {"do":{"intent":"hold"},"never":[{"check":"tilt_over","deg":30}],"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    while agent.job(j.id).unwrap().step < 1 || fake.sent_kinds(1).len() < 2 {
        std::thread::sleep(Duration::from_millis(20));
    }
    fake.with(|s| {
        s.sims[0].v.roll = 50f32.to_radians();
        // Struggling: it doesn't get anywhere either.
        s.script.frozen.insert(1);
    });
    let j = finish(&agent, j.id, Duration::from_secs(20));
    assert_eq!(j.status, JobStatus::Failed);
    assert_eq!(
        fake.sent_kinds(1),
        ["takeoff", "hold", "hold", "rtl", "land"],
        "{:#?}",
        j.events
    );
}

#[test]
fn a_breach_that_clears_after_hold_stops_the_ladder() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"steps":[
            {"do":{"intent":"takeoff","alt_m":10}},
            {"do":{"intent":"change_alt","alt_m":12},"never":[{"check":"alt_above","alt_m":25}],"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    while agent.job(j.id).unwrap().step < 1 || fake.sent_kinds(1).len() < 2 {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(300));
    fake.with(|s| s.script.force_alt.insert(1, 40.0));
    // Clear the fault as soon as the ladder's hold goes out.
    let until = Instant::now() + Duration::from_secs(10);
    while fake.sent_kinds(1).len() < 3 {
        assert!(
            Instant::now() < until,
            "{:#?}",
            agent.job(j.id).unwrap().events
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    fake.with(|s| {
        s.script.force_alt.remove(&1);
        s.sims[0].v.alt_rel = 12.0;
        let (lat, lon) = (s.sims[0].v.lat, s.sims[0].v.lon);
        s.sims[0].target = Some((lat, lon, 12.0));
    });
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    assert_eq!(
        fake.sent_kinds(1),
        ["takeoff", "changeAlt", "hold"],
        "{:#?}",
        j.events
    );
    assert!(j
        .events
        .iter()
        .any(|e| e.code == "safe" && e.text.contains("cleared")));
}

#[test]
fn low_battery_starts_the_ladder_at_return_home() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"envelope":{"min_battery_pct":30},"steps":[
            {"do":{"intent":"takeoff","alt_m":10}},
            {"do":{"intent":"hold"},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    while agent.job(j.id).unwrap().step < 1 {
        std::thread::sleep(Duration::from_millis(20));
    }
    fake.with(|s| s.script.force_battery.insert(1, 12));
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    let sent = fake.sent_kinds(1);
    assert_eq!(&sent[sent.len() - 1], "rtl", "{sent:?} {:#?}", j.events);
    assert!(
        !sent[2..].contains(&"hold".to_string()),
        "battery skips hold: {sent:?}"
    );
}

#[test]
fn a_missed_expectation_holds_the_vehicle() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    fake.with(|s| s.script.frozen.insert(1));
    let (lat, lon) = far(100.0);
    let p = plan(&format!(
        r#"{{"vehicles":[1],"steps":[{{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":20}},
            "expect":[{{"check":"reach","lat":{lat},"lon":{lon},"within_s":0.5}}]}}]}}"#
    ));
    let j = agent.run(p, "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    assert!(codes(&j).contains(&"missed".to_string()), "{:#?}", j.events);
    assert_eq!(
        fake.sent_kinds(1)[..2],
        ["flyTo".to_string(), "hold".to_string()]
    );
}

#[test]
fn the_operator_taking_over_ends_the_job_and_nothing_more_is_sent() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"then_wait_s":30},{"do":{"intent":"land"}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    std::thread::sleep(Duration::from_millis(300));
    fake.operator_mode(1, "LOITER");
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Overridden, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1), ["hold"], "no land after the takeover");
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(fake.sent_kinds(1), ["hold"]);
}

#[test]
fn a_mode_change_by_a_failsafe_also_counts_as_a_takeover() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"then_wait_s":30}]}"#);
    let j = agent.run(p, "test").unwrap();
    std::thread::sleep(Duration::from_millis(300));
    // The vehicle switches mode by itself; the core's job stays current.
    fake.with(|s| s.sims[0].v.mode = "RTL".into());
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Overridden, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1), ["hold"]);
}

#[test]
fn a_lost_link_lets_the_vehicle_failsafe_and_sends_nothing() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"then_wait_s":30}]}"#);
    let j = agent.run(p, "test").unwrap();
    std::thread::sleep(Duration::from_millis(200));
    fake.with(|s| s.script.mute.insert(1));
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Failed);
    assert_eq!(j.vehicles[0].state, VehicleState::Lost);
    assert_eq!(fake.sent_kinds(1), ["hold"]);
}

#[test]
fn abort_holds_every_vehicle_the_job_still_owns() {
    let (fake, agent) = setup(vec![copter(1), copter(2)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1,2],"steps":[{"do":{"intent":"takeoff","alt_m":10}},{"do":{"intent":"change_alt","alt_m":60},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    while agent.job(j.id).unwrap().step < 1 {
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(100));
    // The operator took vehicle 2 meanwhile: abort must not command it.
    fake.operator_mode(2, "LOITER");
    std::thread::sleep(Duration::from_millis(100));
    assert!(agent.abort(j.id, "test abort"));
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Aborted, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1).last().unwrap(), "hold");
    assert!(
        !fake.sent_kinds(2).contains(&"hold".to_string()),
        "{:?}",
        fake.sent_kinds(2)
    );
}

#[test]
fn a_refused_command_isolates_that_vehicle_or_holds_all() {
    // Isolate (default): vehicle 2 carries on.
    let (fake, agent) = setup(
        vec![flying(copter(1), 20.0), flying(copter(2), 20.0)],
        Level::Autonomous,
    );
    fake.with(|s| s.script.refuse.insert("changeAlt"));
    let p = plan(
        r#"{"vehicles":[1,2],"steps":[{"do":{"intent":"change_alt","alt_m":25}},{"do":{"intent":"hold"}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    assert!(
        j.vehicles.iter().all(|v| v.state == VehicleState::Failed),
        "{:#?}",
        j.vehicles
    );

    // Only vehicle 1 refuses; hold_all: vehicle 2 is held, not sent on.
    let (fake, agent) = setup(
        vec![flying(copter(1), 20.0), flying(copter(2), 20.0)],
        Level::Autonomous,
    );
    let p = plan(
        r#"{"vehicles":[1,2],"on_failure":"hold_all","steps":[
            {"do":{"intent":"change_alt","alt_m":25},"then_wait_s":0.5},{"do":{"intent":"land"}}]}"#,
    );
    fake.with(|s| s.sims[0].v.health = mavcraft_core::fleet::LinkHealth::Stale);
    let j = agent.run(p, "test");
    // A stale link is refused up front: the plan does not start at all.
    assert!(j.is_err());
    fake.with(|s| s.sims[0].v.health = mavcraft_core::fleet::LinkHealth::Ok);
    fake.with(|s| s.script.silent.insert("changeAlt"));
    let p = plan(
        r#"{"vehicles":[1,2],"on_failure":"hold_all","steps":[
            {"do":{"intent":"change_alt","alt_m":25}},{"do":{"intent":"land"}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed, "{:#?}", j.events);
    for sys in [1, 2] {
        assert!(
            !fake.sent_kinds(sys).contains(&"land".to_string()),
            "{sys}: {:?}",
            fake.sent_kinds(sys)
        );
    }
}

#[test]
fn one_job_per_vehicle_and_turning_agent_control_off_aborts() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let hold = r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"then_wait_s":30}]}"#;
    let j = agent.run(plan(hold), "test").unwrap();
    let second = agent.run(plan(hold), "test").unwrap_err();
    assert!(
        second
            .refusals
            .iter()
            .any(|r| r.refusal.code == mavcraft_agent::RefusalCode::Busy),
        "{second:?}"
    );
    std::thread::sleep(Duration::from_millis(300));
    agent.set_policy(Policy::default());
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Aborted);
    assert_eq!(fake.sent_kinds(1).last().unwrap(), "hold");
    assert!(agent.run(plan(hold), "test").is_err(), "off means off");
}

#[test]
fn real_vehicles_are_refused_and_never_receive_anything() {
    let mut v = copter(1);
    v.simulator = Some(false);
    let (fake, agent) = setup(vec![v], Level::Autonomous);
    for intent in [
        r#"{"intent":"takeoff","alt_m":10}"#,
        r#"{"intent":"hold"}"#,
        r#"{"intent":"land"}"#,
    ] {
        let p = plan(&format!(
            r#"{{"vehicles":[1],"steps":[{{"do":{intent}}}]}}"#
        ));
        let e = agent.run(p, "test").unwrap_err();
        assert!(e
            .refusals
            .iter()
            .any(|r| r.refusal.code == mavcraft_agent::RefusalCode::NotSimulator));
    }
    std::thread::sleep(Duration::from_millis(100));
    assert!(fake.sent().is_empty());
}

#[test]
fn a_rover_is_armed_on_its_way_and_never_sent_flight_commands() {
    let (fake, agent) = setup(vec![rover(3)], Level::Autonomous);
    let (lat, lon) = far(40.0);
    let p = plan(&format!(
        r#"{{"vehicles":[3],"steps":[{{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":0}}}},{{"do":{{"intent":"hold"}}}},{{"do":{{"intent":"disarm"}}}}]}}"#
    ));
    let j = agent.run(p, "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(3), ["arm", "flyTo", "hold", "disarm"]);
    for bad in [
        r#"{"intent":"takeoff","alt_m":5}"#,
        r#"{"intent":"change_alt","alt_m":5}"#,
    ] {
        let p = plan(&format!(r#"{{"vehicles":[3],"steps":[{{"do":{bad}}}]}}"#));
        assert!(agent.run(p, "test").is_err(), "{bad}");
    }
}

#[test]
fn a_copter_is_never_armed_except_by_takeoff() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    let (lat, lon) = far(40.0);
    for intent in [
        format!(r#"{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":10}}"#),
        r#"{"intent":"change_alt","alt_m":10}"#.to_string(),
        r#"{"intent":"start_mission"}"#.to_string(),
        r#"{"intent":"change_speed","m_s":5}"#.to_string(),
    ] {
        let p = plan(&format!(
            r#"{{"vehicles":[1],"steps":[{{"do":{intent}}}]}}"#
        ));
        assert!(agent.run(p, "test").is_err(), "{intent}");
    }
    std::thread::sleep(Duration::from_millis(100));
    assert!(fake.sent().is_empty());
}

#[test]
fn a_disarm_refused_after_landing_waits_for_the_vehicle_to_disarm_itself() {
    // ArduCopter in RTL and PX4 refuse a disarm until their land detector
    // agrees, then disarm by themselves (and PX4 switches to Hold).
    let mut v = copter(1);
    v.armed = true;
    v.mode = "RTL".into();
    let (fake, agent) = setup(vec![v], Level::Autonomous);
    fake.with(|s| s.script.refuse.insert("disarm"));
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"disarm"}}]}"#);
    let j = agent.run(p, "test").unwrap();
    std::thread::sleep(Duration::from_millis(400));
    fake.with(|s| {
        s.sims[0].v.armed = false;
        s.sims[0].v.mode = "HOLD".into();
    });
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    assert!(codes(&j).contains(&"waiting".to_string()));
    assert_eq!(fake.sent_kinds(1), ["disarm"], "asked once, never pushed");
}

/// Wait until vehicle `sys` has been sent `n` commands.
fn wait_sent(fake: &Fake, sys: u8, n: usize, agent: &Agent, id: u64) {
    let until = Instant::now() + Duration::from_secs(10);
    while fake.sent_kinds(sys).len() < n {
        assert!(
            Instant::now() < until,
            "{:?} {:#?}",
            fake.sent_kinds(sys),
            agent.job(id).unwrap().events
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn a_takeover_during_the_abort_ladder_stops_it() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"envelope":{"max_alt_m":30},"steps":[{"do":{"intent":"hold"},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    std::thread::sleep(Duration::from_millis(100));
    fake.with(|s| s.script.force_alt.insert(1, 80.0));
    // The ladder's hold goes out; then the pilot flips a mode switch (no
    // fleet command: only the mode changes).
    wait_sent(&fake, 1, 2, &agent, j.id);
    std::thread::sleep(Duration::from_millis(100));
    fake.with(|s| s.sims[0].v.mode = "STABILIZE".into());
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    assert!(
        codes(&j).contains(&"override".to_string()),
        "{:#?}",
        j.events
    );
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(
        fake.sent_kinds(1),
        ["hold", "hold"],
        "no return home over the pilot"
    );
}

#[test]
fn peers_stay_watched_and_stop_works_during_a_ladder() {
    let (fake, agent) = setup(
        vec![flying(copter(1), 20.0), flying(copter(2), 20.0)],
        Level::Autonomous,
    );
    let p = plan(
        r#"{"vehicles":[1,2],"envelope":{"max_alt_m":30},"steps":[{"do":{"intent":"hold"},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    wait_sent(&fake, 2, 1, &agent, j.id);
    std::thread::sleep(Duration::from_millis(100));
    fake.with(|s| s.script.force_alt.insert(1, 80.0));
    wait_sent(&fake, 1, 2, &agent, j.id);
    // Vehicle 1 is settling on its hold rung; vehicle 2 breaks meanwhile and
    // must be caught at once, not after the ladder.
    fake.with(|s| s.script.force_alt.insert(2, 80.0));
    wait_sent(&fake, 2, 2, &agent, j.id);
    // Stop goes through at once too.
    let t = Instant::now();
    assert!(agent.abort(j.id, "test stop"));
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Aborted, "{:#?}", j.events);
    assert!(
        t.elapsed() < Duration::from_millis(700),
        "{:?}",
        t.elapsed()
    );
}

#[test]
fn a_command_with_no_answer_is_recovered_not_dropped() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    fake.with(|s| s.script.silent.insert("changeAlt"));
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":25}}]}"#);
    let j = agent.run(p, "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    assert_eq!(fake.sent_kinds(1), ["changeAlt", "hold"], "{:#?}", j.events);
}

#[test]
fn limits_are_watched_while_a_command_is_still_running() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    fake.with(|s| s.script.silent.insert("changeAlt"));
    let p = plan(
        r#"{"vehicles":[1],"envelope":{"max_alt_m":30},"steps":[{"do":{"intent":"change_alt","alt_m":25}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    let t = Instant::now();
    fake.with(|s| s.script.force_alt.insert(1, 80.0));
    wait_sent(&fake, 1, 2, &agent, j.id);
    assert!(
        t.elapsed() < Duration::from_millis(1500),
        "caught before the command timeout: {:?}",
        t.elapsed()
    );
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert!(codes(&j).contains(&"breach".to_string()), "{:#?}", j.events);
}

#[test]
fn a_vehicle_done_early_is_still_watched_and_never_taken_back() {
    let (fake, agent) = setup(
        vec![flying(copter(1), 20.0), flying(copter(2), 20.0)],
        Level::Autonomous,
    );
    fake.with(|s| s.script.frozen.insert(2));
    let p = plan(
        r#"{"vehicles":[1,2],"steps":[{"do":{"intent":"change_alt","alt_m":25}},{"do":{"intent":"land"}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    // Vehicle 1 reaches 25 m and is done; vehicle 2 is stuck.
    let until = Instant::now() + Duration::from_secs(10);
    while !codes(&agent.job(j.id).unwrap()).contains(&"step_done".to_string()) {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
    // The pilot switches vehicle 1 by RC while it waits for its peer.
    fake.with(|s| s.sims[0].v.mode = "LOITER".into());
    std::thread::sleep(Duration::from_millis(200));
    fake.with(|s| s.script.frozen.remove(&2));
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(
        j.vehicles[0].state,
        VehicleState::Overridden,
        "{:#?}",
        j.events
    );
    assert_eq!(fake.sent_kinds(1), ["changeAlt"], "never taken back");
    assert_eq!(fake.sent_kinds(2), ["changeAlt", "land"]);
}

#[test]
fn lowering_a_limit_mid_step_applies_at_once() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"then_wait_s":30}]}"#);
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    std::thread::sleep(Duration::from_millis(100));
    let mut pol = agent.policy();
    pol.limits.max_alt_m = 10.0;
    agent.set_policy(pol);
    wait_sent(&fake, 1, 2, &agent, j.id);
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert!(codes(&j).contains(&"breach".to_string()), "{:#?}", j.events);
}

#[test]
fn revoking_a_vehicle_stops_its_job() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":22},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    std::thread::sleep(Duration::from_millis(100));
    let mut pol = agent.policy();
    pol.default_level = Level::Read;
    agent.set_policy(pol);
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Aborted, "{:#?}", j.events);
}

#[test]
fn a_refusal_at_a_later_step_holds_the_others_under_hold_all() {
    let (fake, agent) = setup(
        vec![flying(copter(1), 20.0), flying(copter(2), 20.0)],
        Level::Autonomous,
    );
    let p = plan(
        r#"{"vehicles":[1,2],"on_failure":"hold_all","steps":[
            {"do":{"intent":"change_alt","alt_m":22},"then_wait_s":0.5},{"do":{"intent":"change_alt","alt_m":30}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    // Vehicle 1's link goes stale: the gate refuses it the next step.
    fake.with(|s| s.sims[0].v.health = mavcraft_core::fleet::LinkHealth::Stale);
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed, "{:#?}", j.events);
    // Neither gets step 2; both (still the job's) are told to hold.
    assert_eq!(fake.sent_kinds(1), ["changeAlt", "hold"], "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(2), ["changeAlt", "hold"], "{:#?}", j.events);
}

#[test]
fn one_vehicle_named_twice_is_refused() {
    let (_fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(r#"{"vehicles":[1,"1"],"steps":[{"do":{"intent":"hold"}}]}"#);
    let v = agent.validate(&p);
    assert!(!v.ok, "{v:?}");
    assert!(agent.run(p, "test").is_err());
}

#[test]
fn a_mission_is_watched_until_it_ends() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"envelope":{"max_alt_m":30},"steps":[{"do":{"intent":"start_mission"}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(agent.job(j.id).unwrap().status, JobStatus::Running);
    // The mission's own return is not a takeover.
    fake.with(|s| s.sims[0].v.mode = "RTL".into());
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(agent.job(j.id).unwrap().status, JobStatus::Running);
    fake.with(|s| s.sims[0].v.mission_state = 5);
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);

    // A mission past the limits is caught while it flies.
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"envelope":{"max_alt_m":30},"steps":[{"do":{"intent":"start_mission"}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    std::thread::sleep(Duration::from_millis(300));
    fake.with(|s| s.script.force_alt.insert(1, 80.0));
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert!(codes(&j).contains(&"breach".to_string()), "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1)[..2], ["startMission", "hold"]);
}

#[test]
fn an_operator_hold_while_arming_cancels_the_drive() {
    let (fake, agent) = setup(vec![rover(1)], Level::Autonomous);
    fake.with(|s| s.script.silent.insert("arm"));
    let (lat, lon) = far(50.0);
    let p = plan(&format!(
        r#"{{"vehicles":[1],"steps":[{{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":0}}}}]}}"#
    ));
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    let arm_job = fake.with(|s| s.current[&1]);
    fake.with(|s| s.sims[0].v.armed = true);
    fake.operator_mode(1, "HOLD");
    agent.on_fleet_job(&FleetJobEvent {
        job: arm_job,
        sysid: 1,
        step: FleetStep::Done,
    });
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Overridden, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1), ["arm"]);
}

#[test]
fn a_stop_before_the_first_command_sends_nothing() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"takeoff","alt_m":10}}]}"#);
    // Validation reads the fleet before the hold goes on.
    let v = agent.validate(&p);
    assert!(v.ok, "{v:?}");
    fake.with(|s| s.script.hold_reads = true);
    let agent2 = agent.clone();
    let runner = std::thread::spawn(move || agent2.run(p, "test"));
    std::thread::sleep(Duration::from_millis(200));
    // run() itself reads the fleet: let it, then hold the supervisor's read.
    fake.with(|s| s.script.hold_reads = false);
    let j = runner.join().unwrap().unwrap();
    fake.with(|s| s.script.hold_reads = true);
    assert!(agent.abort(j.id, "stopped at once"));
    fake.with(|s| s.script.hold_reads = false);
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Aborted, "{:#?}", j.events);
    assert!(fake.sent_kinds(1).is_empty(), "{:?}", fake.sent_kinds(1));
}

#[test]
fn an_rc_mode_switch_while_arming_or_commanding_is_a_takeover() {
    // Arming a rover: the pilot flips to MANUAL (no fleet command).
    let (fake, agent) = setup(vec![rover(1)], Level::Autonomous);
    fake.with(|s| s.script.silent.insert("arm"));
    let (lat, lon) = far(50.0);
    let p = plan(&format!(
        r#"{{"vehicles":[1],"steps":[{{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":0}}}}]}}"#
    ));
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    let arm_job = fake.with(|s| s.current[&1]);
    fake.with(|s| {
        s.sims[0].v.armed = true;
        s.sims[0].v.mode = "MANUAL".into();
    });
    agent.on_fleet_job(&FleetJobEvent {
        job: arm_job,
        sysid: 1,
        step: FleetStep::Done,
    });
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Overridden, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1), ["arm"]);

    // A command still under way: the pilot flips to STABILIZE.
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    fake.with(|s| s.script.silent.insert("changeAlt"));
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":25}}]}"#);
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    fake.with(|s| s.sims[0].v.mode = "STABILIZE".into());
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Overridden, "{:#?}", j.events);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(fake.sent_kinds(1), ["changeAlt"], "no hold over the pilot");
}

#[test]
fn a_command_that_timed_out_half_way_is_recovered() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    // The takeoff runs (armed, climbing) but the core reports a timeout.
    fake.with(|s| s.script.time_out.insert("takeoff"));
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"takeoff","alt_m":10}}]}"#);
    let j = agent.run(p, "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    assert_eq!(
        fake.sent_kinds(1)[..2],
        ["takeoff", "hold"],
        "{:#?}",
        j.events
    );
}

#[test]
fn stop_supersedes_a_takeoff_that_is_still_arming() {
    let (fake, agent) = setup(vec![copter(1)], Level::Autonomous);
    // The takeoff never answers and the telemetry still says disarmed.
    fake.with(|s| s.script.silent.insert("takeoff"));
    let p = plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"takeoff","alt_m":10}}]}"#);
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    assert!(!fake.view(1).armed);
    assert!(agent.abort(j.id, "stop"));
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Aborted);
    assert_eq!(fake.sent_kinds(1), ["takeoff", "hold"], "{:#?}", j.events);
}

#[test]
fn stop_works_while_a_rover_rolls_to_a_halt() {
    let (fake, agent) = setup(vec![rover(1)], Level::Autonomous);
    let (lat, lon) = far(30.0);
    let p = plan(&format!(
        r#"{{"vehicles":[1],"steps":[{{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":0}}}},{{"do":{{"intent":"disarm"}}}}]}}"#
    ));
    // It keeps rolling: the disarm step waits for it to stop.
    fake.with(|s| s.script.force_speed.insert(1, 3.0));
    let j = agent.run(p, "test").unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    while agent.job(j.id).unwrap().step < 1 {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(10));
    }
    std::thread::sleep(Duration::from_millis(200));
    let t = Instant::now();
    assert!(agent.abort(j.id, "stop"));
    let j = finish(&agent, j.id, Duration::from_secs(5));
    assert_eq!(j.status, JobStatus::Aborted);
    assert!(t.elapsed() < Duration::from_secs(1), "{:?}", t.elapsed());
    assert!(
        !fake.sent_kinds(1).contains(&"disarm".to_string()),
        "{:?}",
        fake.sent_kinds(1)
    );
}

#[test]
fn a_vehicle_refused_a_later_step_is_recovered_not_dropped() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"steps":[
            {"do":{"intent":"start_mission"},"expect":[{"check":"armed","within_s":5}],"then_wait_s":0.3},
            {"do":{"intent":"change_alt","alt_m":25}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    // The link goes stale while the mission flies: step 2 is refused, and
    // the mission must not fly on unwatched.
    fake.with(|s| s.sims[0].v.health = mavcraft_core::fleet::LinkHealth::Stale);
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Failed);
    assert!(codes(&j).contains(&"ladder".to_string()), "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1)[..2], ["startMission", "hold"]);
}

#[test]
fn closing_the_app_stops_jobs_and_waits_for_their_holds() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":25},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    std::thread::sleep(Duration::from_millis(100));
    assert!(agent.stop_all_and_wait("closing", Duration::from_secs(3)));
    assert_eq!(agent.job(j.id).unwrap().status, JobStatus::Aborted);
    assert_eq!(fake.sent_kinds(1), ["changeAlt", "hold"]);

    // A hold that never gets an answer: the wait is bounded.
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    let j = agent.run(plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":25},"then_wait_s":30}]}"#), "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    std::thread::sleep(Duration::from_millis(100));
    fake.with(|s| s.script.silent.insert("hold"));
    let t = Instant::now();
    assert!(!agent.stop_all_and_wait("closing", Duration::from_millis(500)));
    assert!(t.elapsed() < Duration::from_secs(2));
}

#[test]
fn a_pilot_switch_before_a_rung_answers_stops_the_ladder() {
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    fake.with(|s| s.script.silent.insert("hold"));
    let p = plan(
        r#"{"vehicles":[1],"envelope":{"max_alt_m":30},"steps":[{"do":{"intent":"change_alt","alt_m":25},"then_wait_s":30}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    std::thread::sleep(Duration::from_millis(300));
    fake.with(|s| s.script.force_alt.insert(1, 80.0));
    // The ladder's hold goes out and gets no answer; the pilot flips to
    // STABILIZE by RC meanwhile.
    wait_sent(&fake, 1, 2, &agent, j.id);
    fake.with(|s| s.sims[0].v.mode = "STABILIZE".into());
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert!(
        codes(&j).contains(&"override".to_string()),
        "{:#?}",
        j.events
    );
    std::thread::sleep(Duration::from_millis(2500));
    assert_eq!(
        fake.sent_kinds(1),
        ["changeAlt", "hold"],
        "no return home over the pilot"
    );
}

#[test]
fn a_vehicle_done_stays_watched_while_a_peers_ladder_finishes() {
    let (fake, agent) = setup(
        vec![flying(copter(1), 20.0), flying(copter(2), 20.0)],
        Level::Autonomous,
    );
    // Ladder rungs get no answer: vehicle 1's ladder lasts a while.
    fake.with(|s| s.script.silent.insert("hold"));
    let p = plan(
        r#"{"vehicles":[1,2],"envelope":{"max_alt_m":30},"on_failure":"isolate","steps":[{"do":{"intent":"change_alt","alt_m":25}}]}"#,
    );
    let j = agent.run(p, "test").unwrap();
    wait_sent(&fake, 1, 1, &agent, j.id);
    fake.with(|s| s.script.force_alt.insert(1, 80.0));
    wait_sent(&fake, 1, 2, &agent, j.id);
    // Vehicle 2 is done with the last step; then it breaks a limit.
    let until = Instant::now() + Duration::from_secs(5);
    while fake.with(|s| (s.sims[1].v.alt_rel - 25.0).abs() > 0.5) {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(5));
    }
    std::thread::sleep(Duration::from_millis(100));
    fake.with(|s| s.script.force_alt.insert(2, 80.0));
    wait_sent(&fake, 2, 2, &agent, j.id);
    assert_eq!(fake.sent_kinds(2), ["changeAlt", "hold"]);
    let _ = finish(&agent, j.id, Duration::from_secs(15));
}

#[test]
fn a_return_home_waits_for_the_landing_only_where_it_lands() {
    // A copter's return lands: the plan may disarm after it, and the step
    // lasts until it is down.
    let (fake, agent) = setup(vec![flying(copter(1), 20.0)], Level::Autonomous);
    fake.with(|s| {
        let (lat, lon) = far(200.0);
        s.sims[0].v.lat = lat;
        s.sims[0].v.lon = lon;
    });
    let p = plan(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"return_home"}},{"do":{"intent":"disarm"}}]}"#,
    );
    assert!(agent.validate(&p).ok);
    let j = agent.run(p, "test").unwrap();
    let j = finish(&agent, j.id, Duration::from_secs(10));
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    assert_eq!(fake.sent_kinds(1)[0], "rtl");

    // A plane loiters over home: a disarm after its return is refused.
    let plane = flying(
        view(
            1,
            fingerprint(
                Firmware::ArduPilot,
                Flavor::Stock,
                VehicleClass::Plane,
                FIXED_WING,
                None,
                Some("4.6.2"),
            ),
        ),
        60.0,
    );
    let (_fake, agent) = setup(vec![plane], Level::Autonomous);
    let p = plan(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"return_home"}},{"do":{"intent":"disarm"}}]}"#,
    );
    let v = agent.validate(&p);
    assert!(!v.ok);
    assert_eq!(v.refusals[0].step, 2);
}
