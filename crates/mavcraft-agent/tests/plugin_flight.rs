//! Plugins that fly ([`mavcraft_agent::pilots`]): each plugin's policy comes
//! from the pilot's grants, every call is refused while the plugin may not
//! fly, an unverified plugin never commands a real vehicle, revoking or
//! turning the plugin off aborts its jobs (the vehicle holds), and a vehicle
//! is never in two jobs of two agents.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::*;
use mavcraft_agent::agent::{JobSnapshot, JobStatus};
use mavcraft_agent::pilots::{Access, Pilots};
use mavcraft_agent::{
    Agent, AgentConfig, FleetIo, LeaseBoard, Level, Plan, Policy, RefusalCode, VehicleView,
};
use mavcraft_core::autopilot::{Firmware, Flavor, VehicleClass};
use mavcraft_core::fleet::{FleetAction, FleetJobEvent, FleetStep};

type Feed = Arc<dyn Fn(&FleetJobEvent) + Send + Sync>;

/// A fleet that accepts every command at once and stays where it is.
struct Fleet {
    views: Mutex<Vec<VehicleView>>,
    sent: Mutex<Vec<(u8, String)>>,
    current: Mutex<HashMap<u8, u64>>,
    next: Mutex<u64>,
    feeds: Mutex<Vec<Feed>>,
}

impl Fleet {
    fn new(views: Vec<VehicleView>) -> Arc<Fleet> {
        Arc::new(Fleet {
            views: Mutex::new(views),
            sent: Mutex::new(Vec::new()),
            current: Mutex::new(HashMap::new()),
            next: Mutex::new(100),
            feeds: Mutex::new(Vec::new()),
        })
    }
    fn sent(&self, sys: u8) -> Vec<String> {
        self.sent
            .lock()
            .unwrap()
            .iter()
            .filter(|(s, _)| *s == sys)
            .map(|(_, k)| k.clone())
            .collect()
    }
}

impl FleetIo for Fleet {
    fn vehicles(&self) -> Vec<VehicleView> {
        self.views.lock().unwrap().clone()
    }
    fn run(&self, action: FleetAction, sysid: u8) -> Result<u64, String> {
        let kind = serde_json::to_value(&action).unwrap()["kind"]
            .as_str()
            .unwrap()
            .to_string();
        let job = {
            let mut n = self.next.lock().unwrap();
            *n += 1;
            *n
        };
        self.current.lock().unwrap().insert(sysid, job);
        self.sent.lock().unwrap().push((sysid, kind));
        if let FleetAction::Hold = action {
            for v in self.views.lock().unwrap().iter_mut() {
                if v.sysid == sysid {
                    v.mode = v.commands.hold.unwrap_or("LOITER").into();
                }
            }
        }
        let feeds = self.feeds.lock().unwrap().clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            for f in feeds {
                f(&FleetJobEvent {
                    job,
                    sysid,
                    step: FleetStep::Done,
                });
            }
        });
        Ok(job)
    }
    fn job_is_current(&self, job: u64, sysid: u8) -> bool {
        self.current.lock().unwrap().get(&sysid) == Some(&job)
    }
    fn replaying(&self) -> bool {
        false
    }
    fn view_only(&self) -> bool {
        false
    }
    fn read_param(&self, _: u8, _: &str) -> Option<f64> {
        None
    }
}

fn copter(sysid: u8) -> VehicleView {
    flying(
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
        ),
        20.0,
    )
}

fn cfg() -> AgentConfig {
    AgentConfig {
        tick: Duration::from_millis(10),
        approval_timeout: Duration::from_secs(5),
        command_timeout: Duration::from_secs(2),
        link_lost_after: Duration::from_secs(5),
        hold_settle: Duration::from_millis(300),
        rtl_settle: Duration::from_millis(300),
        keep_jobs: 50,
    }
}

const ON: Access = Access {
    runs: true,
    acked: true,
    verified: true,
};
const ID: &str = "com.example.orbit";

fn setup(
    views: Vec<VehicleView>,
    store: Option<std::path::PathBuf>,
) -> (Arc<Fleet>, Arc<Pilots>, Arc<LeaseBoard>) {
    let fleet = Fleet::new(views);
    let board = LeaseBoard::new();
    let pilots = Arc::new(Pilots::new(
        fleet.clone(),
        cfg(),
        board.clone(),
        None,
        store,
    ));
    let p = Arc::downgrade(&pilots);
    fleet.feeds.lock().unwrap().push(Arc::new(move |e| {
        if let Some(p) = p.upgrade() {
            p.on_fleet_job(e);
        }
    }));
    (fleet, pilots, board)
}

fn plan(json: &str) -> Plan {
    serde_json::from_str(json).unwrap()
}

const HOLD: &str = r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"then_wait_s":30}]}"#;

fn job(p: &Pilots, id: u64) -> JobSnapshot {
    p.job(ID, ON, id).unwrap().unwrap()
}

fn until_status(p: &Pilots, id: u64, want: impl Fn(JobStatus) -> bool) -> JobSnapshot {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        let j = p
            .jobs()
            .into_iter()
            .find(|x| x.plugin == ID && x.job.id == id)
            .unwrap()
            .job;
        if want(j.status) {
            return j;
        }
        assert!(
            Instant::now() < end,
            "job {id} stuck at {:?}: {:#?}",
            j.status,
            j.events
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn codes(e: &mavcraft_agent::agent::Validation) -> Vec<RefusalCode> {
    e.refusals.iter().map(|r| r.refusal.code).collect()
}

#[test]
fn without_a_grant_a_plugin_sees_but_cannot_command() {
    let (fleet, p, _) = setup(vec![copter(1)], None);
    let v = p.vehicles(ID, ON).unwrap();
    assert_eq!(v["vehicles"][0]["sysid"], 1);
    assert_eq!(v["vehicles"][0]["level"], "read");
    let e = p.run(ID, ON, plan(HOLD)).unwrap_err();
    assert_eq!(codes(&e), vec![RefusalCode::ReadOnly]);
    assert!(fleet.sent(1).is_empty());
}

#[test]
fn every_call_is_refused_while_the_plugin_is_off_or_not_agreed() {
    let (fleet, p, _) = setup(vec![copter(1)], None);
    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    for (a, code) in [
        (Access { runs: false, ..ON }, RefusalCode::PluginOff),
        (Access { acked: false, ..ON }, RefusalCode::NotGranted),
    ] {
        assert_eq!(p.vehicles(ID, a).unwrap_err().code, code);
        assert_eq!(codes(&p.run(ID, a, plan(HOLD)).unwrap_err()), vec![code]);
        assert_eq!(p.job(ID, a, 1).unwrap_err().code, code);
        assert_eq!(p.abort(ID, a, 1).unwrap_err().code, code);
        let one = mavcraft_agent::VehicleRef::Id(1);
        assert_eq!(p.validate(ID, a, &plan(HOLD)).unwrap_err().code, code);
        assert_eq!(p.vehicle_state(ID, a, &one).unwrap_err().code, code);
        assert_eq!(p.params(ID, a, &one, &[]).unwrap_err().code, code);
        assert_eq!(p.jobs_of(ID, a).unwrap_err().code, code);
    }
    assert!(fleet.sent(1).is_empty());
}

#[test]
fn an_unverified_plugin_never_commands_a_real_vehicle() {
    let (fleet, p, _) = setup(vec![copter(1), copter(2)], None);
    let side = Access {
        verified: false,
        ..ON
    };
    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    p.set_grant(ID, "2@sim", Level::Autonomous, false).unwrap();
    // Vehicle 1 turns out to be real after the grant (another vehicle on
    // the same id and link): the gate still refuses it.
    fleet.views.lock().unwrap()[0].simulator = Some(false);
    let e = p.run(ID, side, plan(HOLD)).unwrap_err();
    assert_eq!(codes(&e), vec![RefusalCode::NotSimulator]);
    assert!(fleet.sent(1).is_empty());
    // Its own policy says simulators only, whatever the global switch.
    let v = p.vehicles(ID, side).unwrap();
    assert_eq!(v["simulators_only"], true);
    // A simulator is fine.
    let j = p
        .run(
            ID,
            side,
            plan(r#"{"vehicles":[2],"steps":[{"do":{"intent":"hold"}}]}"#),
        )
        .unwrap();
    until_status(&p, j.id, |s| s.finished());
    assert_eq!(fleet.sent(2), vec!["hold"]);
}

#[test]
fn supervised_jobs_wait_for_the_pilot_and_carry_the_plugin_as_source() {
    let (fleet, p, _) = setup(vec![copter(1)], None);
    p.set_grant(ID, "1@sim", Level::Supervised, false).unwrap();
    let j = p
        .run(
            ID,
            ON,
            plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":25}}]}"#),
        )
        .unwrap();
    assert_eq!(j.status, JobStatus::AwaitingApproval);
    assert_eq!(j.source, format!("plugin:{ID}"));
    std::thread::sleep(Duration::from_millis(100));
    assert!(fleet.sent(1).is_empty());
    // Approval is the pilot's (the app's), and only for this plugin's job.
    assert!(!p.approve("com.example.other", j.id, true));
    assert!(p.approve(ID, j.id, false));
    let j = until_status(&p, j.id, |s| s.finished());
    assert_eq!(j.status, JobStatus::Rejected);
    assert!(fleet.sent(1).is_empty());
}

#[test]
fn revoke_aborts_the_job_and_the_vehicle_holds() {
    let (fleet, p, _) = setup(vec![copter(1)], None);
    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    let j = p.run(ID, ON, plan(HOLD)).unwrap();
    until_status(&p, j.id, |s| s == JobStatus::Running);
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(p.revoke(ID, None), 1);
    let j = until_status(&p, j.id, |s| s.finished());
    assert_eq!(j.status, JobStatus::Aborted, "{:#?}", j.events);
    assert_eq!(fleet.sent(1).last().unwrap(), "hold");
    assert!(p.grants(ID).is_empty());
    // Back to Read: the next plan is refused.
    let e = p.run(ID, ON, plan(HOLD)).unwrap_err();
    assert_eq!(codes(&e), vec![RefusalCode::ReadOnly]);
}

#[test]
fn revoking_one_vehicle_and_turning_the_plugin_off_abort_too() {
    let (_, p, _) = setup(vec![copter(1)], None);
    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    let j = p.run(ID, ON, plan(HOLD)).unwrap();
    until_status(&p, j.id, |s| s == JobStatus::Running);
    assert_eq!(p.revoke(ID, Some("1@sim")), 1);
    assert_eq!(
        until_status(&p, j.id, |s| s.finished()).status,
        JobStatus::Aborted
    );

    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    let j = p.run(ID, ON, plan(HOLD)).unwrap();
    until_status(&p, j.id, |s| s == JobStatus::Running);
    p.sync(ID, Access { runs: false, ..ON });
    let j = until_status(&p, j.id, |s| s.finished());
    assert_eq!(j.status, JobStatus::Aborted);
    assert!(
        j.result.as_deref().unwrap_or("").contains("turned off"),
        "{:?}",
        j.result
    );
    // The grant stays (for this session) but the plugin can't use it while off.
    assert_eq!(p.grants(ID).len(), 1);
    assert!(p.run(ID, Access { runs: false, ..ON }, plan(HOLD)).is_err());
}

#[test]
fn a_vehicle_in_another_agents_job_is_busy_for_plugins() {
    let (_, p, board) = setup(vec![copter(1)], None);
    let fleet = Fleet::new(vec![copter(1)]);
    let mcp = Agent::with_leases(fleet, cfg(), None, board);
    mcp.set_policy(Policy {
        enabled: true,
        default_level: Level::Autonomous,
        ..Policy::default()
    });
    let m = mcp.run(plan(HOLD), "other").unwrap();
    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    let e = p.run(ID, ON, plan(HOLD)).unwrap_err();
    assert_eq!(codes(&e), vec![RefusalCode::Busy]);
    mcp.abort(m.id, "test");
    let end = Instant::now() + Duration::from_secs(5);
    while !mcp.job(m.id).unwrap().status.finished() {
        assert!(Instant::now() < end);
        std::thread::sleep(Duration::from_millis(20));
    }
    let j = p.run(ID, ON, plan(HOLD)).unwrap();
    assert_eq!(job(&p, j.id).status, JobStatus::Running);
    p.stop(Some(ID), None);
}

#[test]
fn always_grants_are_saved_and_session_grants_are_not() {
    let dir = std::env::temp_dir().join(format!("mavcraft-plugin-flight-{}", std::process::id()));
    let path = dir.join("plugin-flight.json");
    {
        let (_, p, _) = setup(vec![copter(1), copter(2)], Some(path.clone()));
        p.set_grant(ID, "1@sim", Level::Autonomous, true).unwrap();
        p.set_grant(ID, "2@sim", Level::Supervised, false).unwrap();
        assert!(p
            .set_grant(ID, "nonsense", Level::Supervised, true)
            .is_err());
    }
    let (_, p, _) = setup(vec![copter(1)], Some(path.clone()));
    let g = p.grants(ID);
    assert_eq!(g.len(), 1);
    assert_eq!(g["1@sim"].level, Level::Autonomous);
    assert!(g["1@sim"].always);
    // Removing the plugin forgets them, on disk too.
    p.forget(ID);
    let (_, p, _) = setup(vec![copter(1)], Some(path));
    assert!(p.grants(ID).is_empty());
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn read_calls_see_what_the_grants_allow_and_change_nothing() {
    let (fleet, p, _) = setup(vec![copter(1)], None);
    let one = mavcraft_agent::VehicleRef::Id(1);
    // Without a grant: the plan would be refused as read only, the state
    // and parameters can be read, and nothing is sent.
    let v = p.validate(ID, ON, &plan(HOLD)).unwrap();
    assert!(!v.ok);
    assert_eq!(codes(&v), vec![RefusalCode::ReadOnly]);
    let st = p.vehicle_state(ID, ON, &one).unwrap();
    assert_eq!(st["sysid"], 1);
    let prm = p.params(ID, ON, &one, &["RTL_ALT".into()]).unwrap();
    assert!(prm["params"]["RTL_ALT"].is_null());
    assert!(p.params(ID, ON, &one, &["bad name".into()]).is_err());
    assert!(p
        .vehicle_state(ID, ON, &mavcraft_agent::VehicleRef::Id(9))
        .is_err());
    assert!(fleet.sent(1).is_empty());
    // With a grant the same plan validates, then runs; the plugin lists its
    // own job and stops it with its reason.
    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    assert!(p.validate(ID, ON, &plan(HOLD)).unwrap().ok);
    let j = p.run(ID, ON, plan(HOLD)).unwrap();
    let mine = p.jobs_of(ID, ON).unwrap();
    assert_eq!(mine.len(), 1);
    assert_eq!(mine[0].id, j.id);
    assert!(p.jobs_of("com.example.other", ON).unwrap().is_empty());
    assert!(p
        .abort_why(ID, ON, j.id, Some("the  agent\nis done"))
        .unwrap());
    let done = until_status(&p, j.id, |s| s.finished());
    assert!(
        done.events
            .iter()
            .map(|e| e.text.as_str())
            .chain(done.result.as_deref())
            .any(|t| t.contains("stopped by the plugin: the agent is done")),
        "{:#?}",
        done
    );
    let r = mavcraft_agent::recipes::as_json();
    assert!(r.as_array().is_some_and(|a| !a.is_empty()));
    assert!(r[0]["intents"].is_array());
}

#[test]
fn a_reinstalled_plugin_starts_from_its_own_access() {
    // Removed before it ever had an agent, then installed again: its first
    // read isn't refused by a remembered "removed".
    let (_, p, _) = setup(vec![copter(1)], None);
    p.forget(ID);
    p.set_grant(ID, "1@sim", Level::Autonomous, false).unwrap();
    assert!(p.validate(ID, ON, &plan(HOLD)).unwrap().ok);
}

#[test]
fn real_unproven_demo_and_absent_vehicles_cannot_be_granted() {
    let mut real = copter(1);
    real.simulator = Some(false);
    let mut unknown = copter(2);
    unknown.simulator = None;
    let (fleet, p, _) = setup(vec![real, unknown, copter(3)], None);
    // The registry's Agent MCP is verified; real drones are still refused.
    p.sync(ID, ON);
    for level in [Level::Supervised, Level::Autonomous] {
        for always in [false, true] {
            for key in ["1@sim", "2@sim", "4@sim", "3@tcp:other"] {
                let e = p.set_grant(ID, key, level, always).unwrap_err();
                assert!(e.contains("simulator"), "{key}: {e}");
            }
        }
    }
    assert!(p.grants(ID).is_empty());
    // Taking a grant away always works, and a proven simulator is fine.
    p.set_grant(ID, "1@sim", Level::Read, false).unwrap();
    p.set_grant(ID, "3@sim", Level::Autonomous, false).unwrap();
    assert_eq!(p.grants(ID).len(), 1);
    let s = p.simulators();
    assert_eq!(s["1@sim"], Some(false));
    assert_eq!(s["2@sim"], None);
    assert_eq!(s["3@sim"], Some(true));
    // Once vehicle 2 is proven a simulator it can be granted.
    fleet.views.lock().unwrap()[1].simulator = Some(true);
    p.set_grant(ID, "2@sim", Level::Supervised, false).unwrap();
    assert!(fleet.sent(1).is_empty());
}
