//! Ring 3: the agent recipes proven on PX4 SIH (quadcopter, airframe
//! 10040). Every intent the `px4-copter` recipe set lists is flown here
//! through the gate and the supervisor. Runs when `PX4_SITL` points at a
//! PX4 SITL build directory (with `bin/` and `etc/`); otherwise it skips.
//! All SITL runs it on v1.16 (px4-sih) and on v1.18, the archive the
//! built-in simulator downloads (px4-agent-118).

mod sitl;

use std::time::Duration;

use mavcraft_agent::agent::JobStatus;
use mavcraft_core::LinkConfig;
use sitl::*;

#[test]
fn px4_copter_plan() {
    let Ok(build) = std::env::var("PX4_SITL") else {
        eprintln!("PX4_SITL not set: skipping");
        return;
    };
    let _sim = start_px4(&build);
    let r = rig(LinkConfig::Udp {
        bind: "0.0.0.0".into(),
        port: 14550,
    });
    let v = r.ready();
    assert_eq!(
        v.fingerprint.firmware,
        mavcraft_core::autopilot::Firmware::Px4
    );

    // Things PX4 copters are not proven on are refused up front.
    for intent in [
        r#"{"intent":"start_mission"}"#,
        r#"{"intent":"change_speed","m_s":4}"#,
    ] {
        let p = r.plan(&format!(
            r#"{{"vehicles":[1],"steps":[{{"do":{intent}}}]}}"#
        ));
        assert!(!r.agent.validate(&p).ok, "{intent}");
    }

    r.takeoff(10.0);
    let (g_lat, g_lon) = east(&v, 50.0);
    let (o_lat, o_lon) = north(&v, 40.0);
    let j = r.fly(
        &format!(
            r#"{{"vehicles":[1],"purpose":"every PX4 copter intent","envelope":{{"max_alt_m":40,"max_radius_m":300}},"steps":[
              {{"do":{{"intent":"goto","lat":{g_lat},"lon":{g_lon},"alt_m":15}}}},
              {{"do":{{"intent":"change_alt","alt_m":20}}}},
              {{"do":{{"intent":"orbit","lat":{o_lat},"lon":{o_lon},"radius_m":20,"clockwise":true}},"then_wait_s":15}},
              {{"do":{{"intent":"hold"}},"then_wait_s":3}},
              {{"do":{{"intent":"return_home"}},"expect":[{{"check":"landed","within_s":240}}],"then_wait_s":3}},
              {{"do":{{"intent":"disarm"}}}}
            ]}}"#
        ),
        Duration::from_secs(15 * 60),
    );
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);

    // Land where it is, the last PX4 intent.
    r.takeoff(8.0);
    let j = r.fly(
        r#"{"vehicles":[1],"steps":[{"do":{"intent":"land"}},{"do":{"intent":"disarm"}}]}"#,
        Duration::from_secs(5 * 60),
    );
    assert_eq!(j.status, JobStatus::Done, "{:#?}", j.events);
    assert!(!r.fv().armed);
}
