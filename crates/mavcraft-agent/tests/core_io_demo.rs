//! The real core: a simulated ArduCopter has SIM_ parameters, so the gate
//! proves it a simulator, except on a link the demo marked. Demo drones
//! never count as simulators for agents and plugins.

use std::sync::Arc;
use std::time::{Duration, Instant};

use mavcraft_agent::core_io::CoreIo;
use mavcraft_agent::FleetIo;
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

fn sim(port: u16, sysid: u8) -> Sim {
    Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid,
            px4: false,
            ..Default::default()
        },
    )
    .unwrap()
}

/// What the gate says about `sysid`, once it says anything (or after 20 s).
fn simulator(io: &CoreIo, sysid: u8) -> Option<bool> {
    let end = Instant::now() + Duration::from_secs(20);
    loop {
        let s = io
            .vehicles()
            .into_iter()
            .find(|v| v.sysid == sysid)
            .and_then(|v| v.simulator);
        if s.is_some() || Instant::now() > end {
            return s;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[test]
fn a_demo_drone_is_never_a_proven_simulator() {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[1, 2]);
    let (plain, demo) = (14881, 14882);
    gcs.mark_sim_link(&udp(demo).to_url());
    gcs.connect(&udp(plain)).unwrap();
    gcs.add_link(&udp(demo)).unwrap();
    let _sims = [sim(plain, 1), sim(demo, 2)];
    let io = CoreIo::new(gcs.clone());
    // Both answer SIM_SPEEDUP; only the one on an ordinary link is proven.
    assert_eq!(simulator(&io, 1), Some(true));
    assert_eq!(simulator(&io, 2), Some(false));
    // And it stays so once its parameters are in.
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(simulator(&io, 2), Some(false));
    // Nothing leaves for it either.
    assert!(io.run(mavcraft_core::fleet::FleetAction::Hold, 2).is_err());
}
