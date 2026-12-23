use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

use super::codec::{self, dtid, Value};
use super::sim::SimNode;
use super::*;

/// Run the bus and the simulated nodes against each other for `ms`, in 5 ms steps.
fn run(bus: &mut Bus, nodes: &mut [SimNode], t: &mut Instant, ms: u64) {
    let end = *t + Duration::from_millis(ms);
    let since = *t - Duration::from_secs(10);
    while *t < end {
        let mut wire = bus.take_out();
        for n in nodes.iter_mut() {
            wire.extend(n.poll(*t));
        }
        for f in &wire {
            bus.on_frame(f.bus, f.id, &f.data, *t);
            for n in nodes.iter_mut() {
                n.on_frame(f, *t);
            }
        }
        bus.tick(*t, Some((0, since)));
        *t += Duration::from_millis(5);
    }
}

fn gps(t: Instant) -> SimNode {
    let mut n = SimNode::new(
        0,
        124,
        "org.ardupilot.sitl_periph_gps",
        vec![
            SimNode::int_param("CAN_NODE", 124, 0, 0, 127),
            SimNode::int_param("GPS_TYPE", 1, 1, 0, 30),
            SimNode::real_param("BARO_OFFSET", 0.0, 0.0),
        ],
        t,
    );
    // gnss.Fix2 shows the GNSS role.
    n.broadcast.push((1063, vec![0; 7]));
    n
}

#[test]
fn finds_nodes_and_their_info() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    let mut nodes = [gps(t), SimNode::new(0, 30, "io.px4.sapog", vec![], t)];
    run(&mut bus, &mut nodes, &mut t, 1500);
    let list = bus.nodes(t);
    assert_eq!(list.iter().map(|n| n.id).collect::<Vec<_>>(), [30, 124]);
    let g = list.iter().find(|n| n.id == 124).unwrap();
    assert!(g.online);
    assert_eq!(
        g.info.as_ref().unwrap().name,
        "org.ardupilot.sitl_periph_gps"
    );
    assert_eq!(g.roles, [Role::Gnss]);
    // Silent for longer than 3 s: offline.
    let mut quiet: [SimNode; 0] = [];
    run(&mut bus, &mut quiet, &mut t, 3500);
    assert!(bus.nodes(t).iter().all(|n| !n.online));
}

#[test]
fn reads_and_writes_parameters() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    let mut nodes = [gps(t)];
    run(&mut bus, &mut nodes, &mut t, 600);
    // Read every parameter by index until the empty answer.
    let mut got = Vec::new();
    for i in 0..10 {
        let (tx, rx) = channel();
        bus.request(
            0,
            124,
            dtid::PARAM_GETSET,
            codec::getset_request(i, &Value::Empty, ""),
            Duration::from_millis(300),
            3,
            Some(tx),
            t,
        );
        run(&mut bus, &mut nodes, &mut t, 50);
        let p = codec::decode_getset_response(&rx.try_recv().unwrap().unwrap()).unwrap();
        if p.name.is_empty() {
            break;
        }
        got.push(p);
    }
    assert_eq!(
        got.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
        ["CAN_NODE", "GPS_TYPE", "BARO_OFFSET"]
    );
    assert_eq!(got[1].max, Value::Int(30));
    // Write by name, then save and restart: the value stays.
    let (tx, rx) = channel();
    bus.request(
        0,
        124,
        dtid::PARAM_GETSET,
        codec::getset_request(0, &Value::Int(17), "GPS_TYPE"),
        Duration::from_millis(300),
        3,
        Some(tx),
        t,
    );
    run(&mut bus, &mut nodes, &mut t, 50);
    let p = codec::decode_getset_response(&rx.try_recv().unwrap().unwrap()).unwrap();
    assert_eq!(p.value, Value::Int(17));
    let (tx, rx) = channel();
    bus.request(
        0,
        124,
        dtid::PARAM_OPCODE,
        codec::opcode_request(0),
        Duration::from_millis(300),
        3,
        Some(tx),
        t,
    );
    run(&mut bus, &mut nodes, &mut t, 50);
    assert_eq!(
        codec::decode_opcode_response(&rx.try_recv().unwrap().unwrap()),
        Some(true)
    );
    bus.request(
        0,
        124,
        dtid::RESTART_NODE,
        codec::restart_request(),
        Duration::from_millis(300),
        1,
        None,
        t,
    );
    run(&mut bus, &mut nodes, &mut t, 50);
    assert_eq!(nodes[0].restarts, 1);
    assert_eq!(nodes[0].params[1].value, Value::Int(17));
}

#[test]
fn request_to_a_missing_node_times_out_after_retries() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    let (tx, rx) = channel();
    bus.request(
        0,
        99,
        dtid::PARAM_GETSET,
        codec::getset_request(0, &Value::Empty, ""),
        Duration::from_millis(100),
        3,
        Some(tx),
        t,
    );
    let mut none: [SimNode; 0] = [];
    run(&mut bus, &mut none, &mut t, 250);
    assert!(rx.try_recv().is_err(), "still retrying");
    run(&mut bus, &mut none, &mut t, 100);
    assert_eq!(rx.try_recv().unwrap(), None);
}

#[test]
fn serves_a_firmware_file() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    let mut nodes = [gps(t)];
    run(&mut bus, &mut nodes, &mut t, 300);
    // Not a multiple of 256, so the last read is short.
    let image: Vec<u8> = (0..3000u32).map(|i| (i * 7 % 251) as u8).collect();
    bus.firmware(0, 124, image.clone(), t);
    assert_eq!(bus.firmware_status().state, FwState::Starting);
    run(&mut bus, &mut nodes, &mut t, 3000);
    assert_eq!(nodes[0].flashed.as_deref(), Some(&image[..]));
    let s = bus.firmware_status();
    assert_eq!((s.sent, s.size), (3000, 3000));
    // The node is back in operational mode.
    assert_eq!(s.state, FwState::Done);
}

#[test]
fn firmware_fails_when_the_node_never_answers() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    bus.firmware(0, 50, vec![1, 2, 3], t);
    let mut none: [SimNode; 0] = [];
    run(&mut bus, &mut none, &mut t, 7000);
    let s = bus.firmware_status();
    assert_eq!(
        (s.state, s.error.as_deref()),
        (FwState::Failed, Some("no_answer"))
    );
}

#[test]
fn traffic_is_recorded_when_capturing() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    bus.capture = true;
    let mut nodes = [gps(t)];
    run(&mut bus, &mut nodes, &mut t, 1200);
    let rows = bus.traffic_since(0);
    assert!(rows
        .iter()
        .any(|r| r.name == Some("uavcan.protocol.NodeStatus") && r.source == 124));
    assert!(rows
        .iter()
        .any(|r| r.kind == "resp" && r.name == Some("uavcan.protocol.GetNodeInfo")));
    let last = rows.last().unwrap().seq;
    assert!(bus.traffic_since(last).is_empty());
}

#[test]
fn moves_off_a_node_id_in_use() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    let mut nodes = [SimNode::new(0, DEFAULT_NODE_ID, "x", vec![], t)];
    run(&mut bus, &mut nodes, &mut t, 100);
    assert_ne!(bus.our_node, DEFAULT_NODE_ID);
}

#[test]
fn type_names_and_roles() {
    assert_eq!(message_name(341), Some("uavcan.protocol.NodeStatus"));
    assert_eq!(service_name(11), Some("uavcan.protocol.param.GetSet"));
    assert_eq!(message_name(1034).and_then(role_of), Some(Role::Esc));
    assert_eq!(message_name(1030).and_then(role_of), Some(Role::Autopilot));
    assert_eq!(message_name(1028).and_then(role_of), Some(Role::Baro));
    // A safety switch sends its button, the autopilot the state.
    assert_eq!(message_name(20001).and_then(role_of), Some(Role::Safety));
    assert_eq!(message_name(20000).and_then(role_of), Some(Role::Autopilot));
}

/// What ArduCopter broadcasts with a safety switch and no DroneCAN ESC set
/// up: it isn't an ESC, a safety switch or a GPS.
#[test]
fn the_autopilot_is_not_taken_for_its_devices() {
    let mut t = Instant::now();
    let mut bus = Bus::new(t);
    let mut fc = SimNode::new(0, 10, "org.ardupilot:0", vec![], t);
    for name in [
        "com.hobbywing.esc.GetEscID",
        "uavcan.equipment.gnss.RTCMStream",
        "uavcan.equipment.gnss.Fix2",
        "ardupilot.indication.SafetyState",
        "uavcan.equipment.safety.ArmingStatus",
        "ardupilot.indication.NotifyState",
        "uavcan.equipment.gnss.Auxiliary",
    ] {
        let id = types::MESSAGES.iter().find(|m| m.1 == name).unwrap().0;
        fc.broadcast.push((id, vec![0; 7]));
    }
    let mut nodes = [fc];
    run(&mut bus, &mut nodes, &mut t, 2500);
    assert_eq!(bus.nodes(t)[0].roles, [Role::Autopilot]);
}
