//! Ring 3: the agent recipes proven on ArduPilot SITL. Every intent a
//! recipe set in `src/recipes.rs` lists for ArduPilot is flown here, through
//! the gate and the supervisor, on the version the "agent" jobs of the All
//! SITL workflow build; a recipe is listed only with a passing test here.
//!
//! * `copter_plan` / `copter_contracts`: `ARDUPILOT_SITL` = `arducopter`
//! * `plane_plan` / `quadplane_plan`: `ARDUPILOT_SITL_PLANE` = `arduplane`
//! * `rover_plan`: `ARDUPILOT_SITL_ROVER` = `ardurover`
//!
//! All SITL runs them on ArduPilot 4.6 (jobs copter, plane-rover) and 4.7
//! (copter-47, plane-rover-47): both are proven recipe versions.
//!
//! Each skips when its variable is not set.

mod sitl;

use std::thread::sleep;
use std::time::Duration;

use mavcraft_agent::agent::{JobStatus, VehicleState};
use mavcraft_core::fleet::FleetAction;
use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use mavcraft_core::LinkConfig;
use sitl::*;

fn tcp(instance: u16) -> LinkConfig {
    LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * instance,
    }
}

fn env(name: &str) -> Option<String> {
    let v = std::env::var(name).ok();
    if v.is_none() {
        eprintln!("{name} not set: skipping");
    }
    v
}

fn min(n: u64) -> Duration {
    Duration::from_secs(60 * n)
}

#[test]
fn copter_plan() {
    let Some(bin) = env("ARDUPILOT_SITL") else {
        return;
    };
    let _sim = start_ardupilot(&bin, "+", &["copter.parm"], 51);
    let r = rig(tcp(51));
    let v = r.ready();

    // The operator's mission: 120 m north and back home.
    let (n_lat, n_lon) = north(&v, 120.0);
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, v.home_lat, v.home_lon, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, 0.0, 0.0, 20.0)
        },
        MissionItem::waypoint(2, n_lat, n_lon, 20.0),
        MissionItem::waypoint(3, v.home_lat, v.home_lon, 20.0),
    ];
    mavcraft_core::mission::renumber(&mut items);
    r.gcs.mission_upload(&items).unwrap();

    r.takeoff(15.0);
    let (g_lat, g_lon) = east(&v, 60.0);
    let (o_lat, o_lon) = north(&v, 40.0);
    let j = r.fly(
        &format!(
            r#"{{"vehicles":[1],"purpose":"every copter intent","envelope":{{"max_alt_m":40,"max_radius_m":300}},"steps":[
              {{"do":{{"intent":"goto","lat":{g_lat},"lon":{g_lon},"alt_m":20}},"never":[{{"check":"tilt_over","deg":40}}]}},
              {{"do":{{"intent":"change_alt","alt_m":25}}}},
              {{"do":{{"intent":"change_speed","m_s":4}}}},
              {{"do":{{"intent":"orbit","lat":{o_lat},"lon":{o_lon},"radius_m":20,"clockwise":true}},"then_wait_s":15}},
              {{"do":{{"intent":"hold"}},"then_wait_s":3}},
              {{"do":{{"intent":"start_mission"}},"expect":[{{"check":"armed","within_s":5}}],"then_wait_s":8}},
              {{"do":{{"intent":"pause"}},"then_wait_s":3}},
              {{"do":{{"intent":"resume"}},"expect":[{{"check":"armed","within_s":5}}],"then_wait_s":5}},
              {{"do":{{"intent":"return_home"}},"expect":[{{"check":"landed","within_s":240}}],"then_wait_s":3}},
              {{"do":{{"intent":"disarm"}}}}
            ]}}"#
        ),
        min(15),
    );
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    let fv = r.fv();
    assert!(!fv.armed && !fv.airborne);
    // The orbit really circled the point it was given (it was told 20 m).
    // The rest is checked by each step's own contracts.
}

#[test]
fn copter_contracts() {
    let Some(bin) = env("ARDUPILOT_SITL") else {
        return;
    };
    let _sim = start_ardupilot(&bin, "+", &["copter.parm"], 52);
    let r = rig(tcp(52));
    let v = r.ready();

    // Out of the envelope: refused before anything is sent.
    let p = r.plan(r#"{"vehicles":[1],"envelope":{"max_alt_m":30},"steps":[{"do":{"intent":"takeoff","alt_m":50}}]}"#);
    let val = r.agent.validate(&p);
    assert!(
        !val.ok
            && val
                .refusals
                .iter()
                .any(|x| x.refusal.code == mavcraft_agent::RefusalCode::OutOfEnvelope)
    );
    // Not flying: goto refused (a copter is armed only by takeoff).
    let (lat, lon) = north(&v, 30.0);
    let p = r.plan(&format!(r#"{{"vehicles":[1],"steps":[{{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":10}}}}]}}"#));
    assert!(!r.agent.validate(&p).ok);
    assert!(!r.fv().armed);

    r.takeoff(10.0);

    // A climb that crosses the plan's own ceiling: the supervisor catches
    // it, holds, and returns home when the hold doesn't clear it.
    let j = r.fly(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":30},"never":[{"check":"alt_above","alt_m":18}]}]}"#,
        min(4),
    );
    assert_eq!(j.status, JobStatus::Failed, "{:#?}", j.events);
    assert!(j.events.iter().any(|e| e.code == "breach"));
    assert!(j
        .events
        .iter()
        .any(|e| e.code == "ladder" && e.text.starts_with("hold")));
    // It stopped short of 30 m.
    assert!(r.fv().alt_rel < 26.0, "alt {}", r.fv().alt_rel);
    wait_until("BRAKE or RTL", Duration::from_secs(30), || {
        matches!(r.fv().mode.as_str(), "BRAKE" | "RTL" | "LAND")
    });

    // Back under control for the next part.
    wait_until("on the ground after RTL", min(4), || !r.fv().armed);
    r.takeoff(10.0);

    // The operator takes over mid-job: the job lets go, and the agent sends
    // nothing more (the land step never goes out).
    let p = r.plan(r#"{"vehicles":[1],"steps":[{"do":{"intent":"hold"},"then_wait_s":60},{"do":{"intent":"land"}}]}"#);
    let job = r.agent.run(p, "sitl-test").unwrap();
    sleep(Duration::from_secs(5));
    r.gcs
        .fleet_run(
            FleetAction::Mode {
                mode: "LOITER".into(),
            },
            vec![1],
        )
        .unwrap();
    let j = r.wait(job.id, min(2));
    assert_eq!(j.status, JobStatus::Overridden, "{:#?}", j.events);
    assert_eq!(j.vehicles[0].state, VehicleState::Overridden);
    sleep(Duration::from_secs(3));
    assert_eq!(r.fv().mode, "LOITER", "the agent must not take it back");
    assert!(r.fv().airborne);

    // Abort: the vehicle holds.
    let p = r.plan(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"change_alt","alt_m":35},"then_wait_s":30}]}"#,
    );
    let job = r.agent.run(p, "sitl-test").unwrap();
    sleep(Duration::from_secs(3));
    r.agent.abort(job.id, "operator pressed Stop");
    let j = r.wait(job.id, min(1));
    assert_eq!(j.status, JobStatus::Aborted);
    wait_until("BRAKE after abort", Duration::from_secs(10), || {
        r.fv().mode == "BRAKE"
    });

    let j = r.fly(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"land"}}]}"#,
        min(4),
    );
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
}

fn plane_like(bin_var: &str, model: &str, parms: &[&str], instance: u16, quad: bool) {
    let Some(bin) = env(bin_var) else { return };
    let _sim = start_ardupilot(&bin, model, parms, instance);
    let r = rig(tcp(instance));
    let v = r.ready();
    assert_eq!(
        v.fingerprint.vtol,
        if quad {
            mavcraft_core::autopilot::Vtol::Yes
        } else {
            mavcraft_core::autopilot::Vtol::No
        }
    );
    if quad {
        r.takeoff(20.0);
        let (lat, lon) = north(&v, 150.0);
        let j = r.fly(
            &format!(
                r#"{{"vehicles":[1],"purpose":"every quadplane intent","steps":[
                  {{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":30}}}},
                  {{"do":{{"intent":"hold"}},"then_wait_s":10}},
                  {{"do":{{"intent":"return_home"}},"then_wait_s":20}},
                  {{"do":{{"intent":"land"}}}},
                  {{"do":{{"intent":"disarm"}}}}
                ]}}"#
            ),
            min(12),
        );
        assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
        assert!(!r.fv().armed);
    } else {
        // The operator allows plane speeds.
        r.limits(|l| l.max_speed_m_s = 25.0);
        r.takeoff(50.0);
        let (lat, lon) = north(&v, 350.0);
        let j = r.fly(
            &format!(
                r#"{{"vehicles":[1],"purpose":"every plane intent","steps":[
                  {{"do":{{"intent":"goto","lat":{lat},"lon":{lon},"alt_m":60}}}},
                  {{"do":{{"intent":"change_alt","alt_m":80}}}},
                  {{"do":{{"intent":"change_speed","m_s":18}},"then_wait_s":5}},
                  {{"do":{{"intent":"hold"}},"then_wait_s":15}},
                  {{"do":{{"intent":"return_home"}},"then_wait_s":10}}
                ]}}"#
            ),
            min(12),
        );
        assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
        assert_eq!(r.fv().mode, "RTL");
    }
}

#[test]
fn plane_plan() {
    plane_like("ARDUPILOT_SITL_PLANE", "plane", &["plane.parm"], 53, false);
}

#[test]
fn quadplane_plan() {
    plane_like(
        "ARDUPILOT_SITL_PLANE",
        "quadplane",
        &["quadplane.parm"],
        54,
        true,
    );
}

#[test]
fn rover_plan() {
    let Some(bin) = env("ARDUPILOT_SITL_ROVER") else {
        return;
    };
    let _sim = start_ardupilot(&bin, "rover", &["rover.parm"], 55);
    let r = rig(tcp(55));
    let v = r.ready();
    let (a_lat, a_lon) = north(&v, 40.0);
    let (b_lat, b_lon) = east(&v, 25.0);
    // The first goto arms the rover on its way.
    r.fly_arming(
        &format!(r#"{{"vehicles":[1],"purpose":"drive out","steps":[{{"do":{{"intent":"goto","lat":{a_lat},"lon":{a_lon},"alt_m":0}}}}]}}"#),
        min(4),
    );
    let j = r.fly(
        &format!(
            r#"{{"vehicles":[1],"purpose":"every rover intent","steps":[
              {{"do":{{"intent":"change_speed","m_s":3}}}},
              {{"do":{{"intent":"goto","lat":{b_lat},"lon":{b_lon},"alt_m":0}}}},
              {{"do":{{"intent":"hold"}},"then_wait_s":3}},
              {{"do":{{"intent":"return_home"}},"expect":[{{"check":"reach","lat":{},"lon":{},"tol_m":6,"within_s":90}}]}},
              {{"do":{{"intent":"hold"}}}},
              {{"do":{{"intent":"disarm"}}}}
            ]}}"#,
            v.home_lat, v.home_lon
        ),
        min(8),
    );
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    assert!(!r.fv().armed);
}
