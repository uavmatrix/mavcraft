//! Every command, on every kind of vehicle, sends what it means on *that*
//! vehicle. A fake autopilot announces itself as Copter, Plane, QuadPlane,
//! Rover, Boat, Sub, PX4, a blimp or an unknown firmware, records every
//! command it receives, and the tests check the exact numbers that went out.
//!
//! The reason: ArduPilot mode numbers differ per vehicle (Copter RTL is 6,
//! which is FBWB on a plane), and a button that sends the wrong number can
//! crash an aircraft.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{Firmware, VehicleClass, Vtol};
use mavcraft_core::fleet::{FleetAction, FleetStep, LinkHealth};
use mavcraft_core::mavlink::dialects::ardupilotmega::*;
use mavcraft_core::mavlink::{self, MavConnection, MavHeader};
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};

type Events = Arc<Mutex<Vec<CoreEvent>>>;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(30));
    }
    panic!("timed out waiting for {what}");
}

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

fn gcs() -> (Gcs, Events) {
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    (
        Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e))),
        events,
    )
}

/// A command the fake vehicle received.
#[derive(Debug, Clone, PartialEq)]
struct Got {
    cmd: MavCmd,
    p: [f32; 7],
}

struct FakeState {
    autopilot: MavAutopilot,
    mavtype: MavType,
    custom_mode: u32,
    armed: bool,
    /// Q_ENABLE, if the vehicle has it.
    q_enable: Option<f32>,
    alt: f32,
    /// An extra component on board that also sends heartbeats (a gimbal).
    gimbal: bool,
    /// Parameters written with PARAM_SET (echoed back).
    params: std::collections::BTreeMap<String, f32>,
    /// A slow link: the parameter list is on its way, nothing has arrived yet.
    list_late: bool,
    /// A STATUSTEXT sent with every heartbeat.
    text: Option<String>,
    /// Refuse every command, saying this as ArduPilot does: before the ACK.
    refuse: Option<String>,
    /// This many commands from the test get lost on the way.
    lose: u32,
}

/// A minimal autopilot: heartbeats and position, ACKs every command and
/// applies mode, arm and takeoff, answers Q_ENABLE and the parameter list.
struct Fake {
    st: Arc<Mutex<FakeState>>,
    got: Arc<Mutex<Vec<Got>>>,
    stop: Arc<AtomicBool>,
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

impl Fake {
    fn start(
        port: u16,
        sysid: u8,
        autopilot: MavAutopilot,
        mavtype: MavType,
        q: Option<f32>,
    ) -> Fake {
        Fake::start_with(port, sysid, autopilot, mavtype, q, false)
    }

    fn start_with(
        port: u16,
        sysid: u8,
        autopilot: MavAutopilot,
        mavtype: MavType,
        q_enable: Option<f32>,
        gimbal: bool,
    ) -> Fake {
        let conn: Arc<mavlink::Connection<MavMessage>> =
            Arc::new(mavlink::connect(&format!("udpout:127.0.0.1:{port}")).unwrap());
        let st = Arc::new(Mutex::new(FakeState {
            autopilot,
            mavtype,
            custom_mode: 0,
            armed: false,
            q_enable,
            alt: 0.0,
            gimbal,
            params: Default::default(),
            list_late: false,
            text: None,
            refuse: None,
            lose: 0,
        }));
        let got = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let hdr = move |comp: u8| MavHeader {
            system_id: sysid as u32,
            component_id: comp,
            sequence: 0,
        };
        {
            let (conn, st, stop) = (conn.clone(), st.clone(), stop.clone());
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let (hb, pos, gimbal, text) = {
                        let s = st.lock().unwrap();
                        let mut base = MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED;
                        if s.armed {
                            base |= MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED;
                        }
                        (
                            HEARTBEAT_DATA {
                                custom_mode: s.custom_mode,
                                mavtype: s.mavtype,
                                autopilot: s.autopilot,
                                base_mode: base,
                                system_status: MavState::MAV_STATE_STANDBY,
                                mavlink_version: 3,
                            },
                            GLOBAL_POSITION_INT_DATA {
                                lat: 599_000_000,
                                lon: 107_000_000,
                                alt: ((100.0 + s.alt) * 1000.0) as i32,
                                relative_alt: (s.alt * 1000.0) as i32,
                                ..Default::default()
                            },
                            s.gimbal,
                            s.text.clone(),
                        )
                    };
                    if gimbal {
                        // A gimbal that (wrongly) claims to be an ArduPilot autopilot.
                        let _ = conn.send(
                            &hdr(154),
                            &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                                mavtype: MavType::MAV_TYPE_GIMBAL,
                                autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                                ..hb.clone()
                            }),
                        );
                    }
                    let _ = conn.send(&hdr(1), &MavMessage::HEARTBEAT(hb));
                    let _ = conn.send(&hdr(1), &MavMessage::GLOBAL_POSITION_INT(pos));
                    if let Some(text) = text {
                        let _ = conn.send(
                            &hdr(1),
                            &MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                                severity: MavSeverity::MAV_SEVERITY_INFO,
                                text: text.as_str().into(),
                                ..Default::default()
                            }),
                        );
                    }
                    sleep(Duration::from_millis(100));
                }
            });
        }
        {
            let (conn, st, got, stop) = (conn.clone(), st.clone(), got.clone(), stop.clone());
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let Ok((_, msg)) = conn.recv() else {
                        sleep(Duration::from_millis(5));
                        continue;
                    };
                    match msg {
                        MavMessage::COMMAND_LONG(c) if c.target_system == sysid => {
                            let p = [
                                c.param1, c.param2, c.param3, c.param4, c.param5, c.param6,
                                c.param7,
                            ];
                            {
                                let mut s = st.lock().unwrap();
                                match c.command {
                                    MavCmd::MAV_CMD_DO_SET_MODE => {
                                        s.custom_mode = if s.autopilot
                                            == MavAutopilot::MAV_AUTOPILOT_PX4
                                        {
                                            ((c.param2 as u32) << 16) | ((c.param3 as u32) << 24)
                                        } else {
                                            c.param2 as u32
                                        };
                                        // ArduPlane TAKEOFF mode (13), armed: it climbs.
                                        if s.mavtype == MavType::MAV_TYPE_FIXED_WING
                                            && s.autopilot != MavAutopilot::MAV_AUTOPILOT_PX4
                                            && s.custom_mode == 13
                                            && s.armed
                                        {
                                            s.alt = 10.0;
                                        }
                                    }
                                    MavCmd::MAV_CMD_COMPONENT_ARM_DISARM => {
                                        s.armed = c.param1 == 1.0
                                    }
                                    MavCmd::MAV_CMD_NAV_TAKEOFF => s.alt = 10.0,
                                    _ => {}
                                }
                            }
                            // Stream-rate housekeeping is the same on every vehicle; record the rest.
                            let housekeeping = matches!(
                                c.command,
                                MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL
                                    | MavCmd::MAV_CMD_REQUEST_MESSAGE
                            );
                            if !housekeeping && st.lock().unwrap().lose > 0 {
                                st.lock().unwrap().lose -= 1;
                                continue;
                            }
                            if !housekeeping {
                                got.lock().unwrap().push(Got { cmd: c.command, p });
                            }
                            // Only what a test sends is refused. The core asks for its
                            // streams in the background all along, and a reason given
                            // for one of those was said before the test's command.
                            let refuse = match housekeeping {
                                true => None,
                                false => st.lock().unwrap().refuse.clone(),
                            };
                            if let Some(why) = &refuse {
                                let _ = conn.send(
                                    &hdr(1),
                                    &MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                                        severity: MavSeverity::MAV_SEVERITY_CRITICAL,
                                        text: why.as_str().into(),
                                        ..Default::default()
                                    }),
                                );
                            }
                            let _ = conn.send(
                                &hdr(1),
                                &MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                                    command: c.command,
                                    result: if refuse.is_some() {
                                        MavResult::MAV_RESULT_FAILED
                                    } else {
                                        MavResult::MAV_RESULT_ACCEPTED
                                    },
                                    ..Default::default()
                                }),
                            );
                        }
                        MavMessage::PARAM_SET(p) if p.target_system == sysid => {
                            let id = p.param_id.to_str().unwrap_or("").to_string();
                            st.lock().unwrap().params.insert(id.clone(), p.param_value);
                            let _ = conn.send(&hdr(1), &param_value(&id, p.param_value, 0, 1));
                        }
                        MavMessage::PARAM_REQUEST_READ(r) if r.target_system == sysid => {
                            let q = st.lock().unwrap().q_enable;
                            let id = r.param_id.to_str().unwrap_or("").to_string();
                            let known = {
                                let s = st.lock().unwrap();
                                s.params.get(&id).copied().or(
                                    // Every fixed-wing ArduPlane has its TAKEOFF mode height.
                                    (id == "TKOFF_ALT" && s.q_enable.is_some()).then_some(50.0),
                                )
                            };
                            if let Some(v) = known {
                                let _ = conn.send(&hdr(1), &param_value(&id, v, 1, 2));
                            }
                            if id == "Q_ENABLE" {
                                if let Some(v) = q {
                                    let _ = conn.send(&hdr(1), &param_value("Q_ENABLE", v, 0, 1));
                                }
                            }
                        }
                        MavMessage::PARAM_REQUEST_LIST(r)
                            if r.target_system == sysid && !st.lock().unwrap().list_late =>
                        {
                            let q = st.lock().unwrap().q_enable;
                            let _ = match q {
                                // A fixed-wing ArduPlane also has its TAKEOFF mode height.
                                Some(v) => conn
                                    .send(&hdr(1), &param_value("Q_ENABLE", v, 0, 2))
                                    .and_then(|_| {
                                        conn.send(&hdr(1), &param_value("TKOFF_ALT", 50.0, 1, 2))
                                    }),
                                None => conn.send(
                                    &hdr(1),
                                    &param_value("SYSID_THISMAV", sysid as f32, 0, 1),
                                ),
                            };
                        }
                        _ => {}
                    }
                }
            });
        }
        Fake { st, got, stop }
    }

    fn got(&self) -> Vec<Got> {
        self.got.lock().unwrap().clone()
    }

    fn clear(&self) {
        self.got.lock().unwrap().clear();
    }

    /// The custom_mode numbers sent with DO_SET_MODE (ArduPilot: param2).
    fn modes_sent(&self) -> Vec<u32> {
        self.got()
            .iter()
            .filter(|g| g.cmd == MavCmd::MAV_CMD_DO_SET_MODE)
            .map(|g| g.p[1] as u32)
            .collect()
    }

    fn sent(&self, cmd: MavCmd) -> bool {
        self.got().iter().any(|g| g.cmd == cmd)
    }
}

fn param_value(name: &str, v: f32, index: u16, count: u16) -> MavMessage {
    MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
        param_value: v,
        param_count: count,
        param_index: index,
        param_id: name.into(),
        param_type: MavParamType::MAV_PARAM_TYPE_INT8,
    })
}

/// One fake vehicle on its own link, connected and active.
fn single(
    port: u16,
    autopilot: MavAutopilot,
    mavtype: MavType,
    q: Option<f32>,
) -> (Fake, Gcs, Events) {
    let (gcs, events) = gcs();
    gcs.connect(&udp(port)).unwrap();
    let fake = Fake::start(port, 1, autopilot, mavtype, q);
    wait_until("vehicle", Duration::from_secs(5), || gcs.target().0 == 1);
    wait_until("heartbeat type", Duration::from_secs(5), || {
        gcs.telemetry().class.is_some()
    });
    (fake, gcs, events)
}

const AP: MavAutopilot = MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA;
const PX4: MavAutopilot = MavAutopilot::MAV_AUTOPILOT_PX4;

/// What each generic button must send on one kind of vehicle.
struct Case {
    name: &'static str,
    autopilot: MavAutopilot,
    mavtype: MavType,
    q_enable: Option<f32>,
    /// custom_mode for Return (ArduPilot numbers; PX4 packed).
    rtl: u32,
    /// Land: a mode number, or None for DO_LAND_START.
    land: Option<u32>,
    /// Takeoff: the GUIDED number it switches to first, or None if refused.
    takeoff_guided: Option<u32>,
}

#[test]
fn every_vehicle_type_gets_its_own_numbers() {
    use MavType::*;
    let px4 = |main: u32, sub: u32| (main << 16) | (sub << 24);
    let cases = [
        Case {
            name: "copter",
            autopilot: AP,
            mavtype: MAV_TYPE_QUADROTOR,
            q_enable: None,
            rtl: 6,
            land: Some(9),
            takeoff_guided: Some(4),
        },
        Case {
            name: "hexa",
            autopilot: AP,
            mavtype: MAV_TYPE_HEXAROTOR,
            q_enable: None,
            rtl: 6,
            land: Some(9),
            takeoff_guided: Some(4),
        },
        Case {
            name: "heli",
            autopilot: AP,
            mavtype: MAV_TYPE_HELICOPTER,
            q_enable: None,
            rtl: 6,
            land: Some(9),
            takeoff_guided: Some(4),
        },
        Case {
            name: "plane",
            autopilot: AP,
            mavtype: MAV_TYPE_FIXED_WING,
            q_enable: Some(0.0),
            rtl: 11,
            land: None,
            takeoff_guided: None,
        },
        Case {
            name: "quadplane",
            autopilot: AP,
            mavtype: MAV_TYPE_FIXED_WING,
            q_enable: Some(1.0),
            rtl: 11,
            land: Some(20),
            takeoff_guided: Some(15),
        },
        Case {
            name: "tiltrotor",
            autopilot: AP,
            mavtype: MAV_TYPE_VTOL_TILTROTOR,
            q_enable: Some(1.0),
            rtl: 11,
            land: Some(20),
            takeoff_guided: Some(15),
        },
        Case {
            name: "rover",
            autopilot: AP,
            mavtype: MAV_TYPE_GROUND_ROVER,
            q_enable: None,
            rtl: 11,
            land: Some(4),
            takeoff_guided: None,
        },
        Case {
            name: "boat",
            autopilot: AP,
            mavtype: MAV_TYPE_SURFACE_BOAT,
            q_enable: None,
            rtl: 11,
            land: Some(4),
            takeoff_guided: None,
        },
        Case {
            name: "sub",
            autopilot: AP,
            mavtype: MAV_TYPE_SUBMARINE,
            q_enable: None,
            rtl: 9,
            land: Some(9),
            takeoff_guided: None,
        },
        Case {
            name: "px4 quad",
            autopilot: PX4,
            mavtype: MAV_TYPE_QUADROTOR,
            q_enable: None,
            rtl: px4(4, 5),
            land: Some(px4(4, 6)),
            takeoff_guided: None,
        },
    ];
    for (i, c) in cases.iter().enumerate() {
        let (fake, gcs, _ev) = single(15100 + i as u16, c.autopilot, c.mavtype, c.q_enable);
        let px4_fw = c.autopilot == PX4;
        // The plane cases need Q_ENABLE; the list has it.
        if c.q_enable.is_some() {
            wait_until("Q_ENABLE", Duration::from_secs(5), || {
                gcs.param("Q_ENABLE").is_some()
            });
        }
        let packed = |g: &Got| {
            if px4_fw {
                ((g.p[1] as u32) << 16) | ((g.p[2] as u32) << 24)
            } else {
                g.p[1] as u32
            }
        };
        let modes = |f: &Fake| -> Vec<u32> {
            f.got()
                .iter()
                .filter(|g| g.cmd == MavCmd::MAV_CMD_DO_SET_MODE)
                .map(packed)
                .collect()
        };

        // Return.
        fake.clear();
        gcs.return_to_launch()
            .unwrap_or_else(|e| panic!("{}: rtl {e}", c.name));
        assert_eq!(modes(&fake), vec![c.rtl], "{}: rtl", c.name);

        // Land.
        fake.clear();
        gcs.land()
            .unwrap_or_else(|e| panic!("{}: land {e}", c.name));
        match c.land {
            Some(m) => assert_eq!(modes(&fake), vec![m], "{}: land", c.name),
            None => {
                assert!(modes(&fake).is_empty(), "{}: land sent a mode", c.name);
                assert!(
                    fake.sent(MavCmd::MAV_CMD_DO_LAND_START),
                    "{}: land start",
                    c.name
                );
            }
        }

        // Takeoff. ArduPilot ignores it while disarmed and PX4 accepts it but
        // stays on the ground, so it is refused before anything is sent;
        // armed, it goes out.
        fake.clear();
        let plane_takeoff = c.name == "plane";
        if px4_fw || c.takeoff_guided.is_some() || plane_takeoff {
            assert!(
                matches!(gcs.takeoff(10.0), Err(Error::NotArmed)),
                "{}: takeoff while disarmed",
                c.name
            );
            assert!(
                fake.got().is_empty(),
                "{}: takeoff while disarmed sent {:?}",
                c.name,
                fake.got()
            );
            fake.st.lock().unwrap().armed = true;
            let t = std::time::Instant::now();
            while !gcs.telemetry().armed && t.elapsed() < Duration::from_secs(5) {
                thread::sleep(Duration::from_millis(50));
            }
            assert!(gcs.telemetry().armed, "{}: armed", c.name);
            fake.clear();
        }
        if plane_takeoff {
            // No height, a negative one or NaN: refused, nothing sent.
            for bad in [0.0, -5.0, f32::NAN] {
                assert!(gcs.takeoff(bad).is_err(), "takeoff to {bad}");
            }
            assert!(fake.got().is_empty(), "{:?}", fake.got());
            assert!(!fake.st.lock().unwrap().params.contains_key("TKOFF_ALT"));
        }
        let r = gcs.takeoff(10.0);
        fake.st.lock().unwrap().armed = false;
        if px4_fw {
            r.unwrap();
            assert!(fake.sent(MavCmd::MAV_CMD_NAV_TAKEOFF));
            assert!(modes(&fake).is_empty());
        } else if plane_takeoff {
            // Fixed-wing ArduPlane: TKOFF_ALT, then TAKEOFF mode (13); never NAV_TAKEOFF.
            r.unwrap_or_else(|e| panic!("{}: takeoff {e}", c.name));
            assert_eq!(modes(&fake), vec![13], "{}: takeoff mode", c.name);
            assert!(!fake.sent(MavCmd::MAV_CMD_NAV_TAKEOFF));
            assert_eq!(
                fake.st.lock().unwrap().params.get("TKOFF_ALT").copied(),
                Some(10.0)
            );
        } else if let Some(guided) = c.takeoff_guided {
            r.unwrap_or_else(|e| panic!("{}: takeoff {e}", c.name));
            assert_eq!(modes(&fake), vec![guided], "{}: takeoff mode", c.name);
            assert!(fake.sent(MavCmd::MAV_CMD_NAV_TAKEOFF));
        } else {
            assert!(
                matches!(r, Err(Error::NotForVehicle(_))),
                "{}: takeoff {r:?}",
                c.name
            );
            assert!(
                fake.got().is_empty(),
                "{}: takeoff sent {:?}",
                c.name,
                fake.got()
            );
        }

        // A mode name from another vehicle's table is refused, never mapped.
        fake.clear();
        let foreign = if c.name.contains("plane") || c.name == "tiltrotor" {
            "ALT_HOLD"
        } else {
            "FBWB"
        };
        assert!(
            matches!(gcs.set_mode(foreign), Err(Error::UnknownMode(_))),
            "{}",
            c.name
        );
        assert!(fake.got().is_empty());
        gcs.disconnect();
    }
}

#[test]
fn unknown_vehicles_are_blocked_except_disarm() {
    use MavType::*;
    for (i, (ap, t)) in [
        (AP, MAV_TYPE_AIRSHIP), // ArduPilot Blimp: its own mode numbers
        (AP, MAV_TYPE_GENERIC),
        (MavAutopilot::MAV_AUTOPILOT_GENERIC, MAV_TYPE_QUADROTOR), // other firmware
    ]
    .into_iter()
    .enumerate()
    {
        let (fake, gcs, _ev) = single(15130 + i as u16, ap, t, None);
        assert!(gcs.available_modes().is_empty());
        assert!(!gcs.vehicle_profile().commands.supported);
        for r in [
            gcs.return_to_launch(),
            gcs.land(),
            gcs.takeoff(10.0),
            gcs.start_mission(),
            gcs.set_mode("RTL"),
            gcs.arm(true, false),
            gcs.set_servo(9, 1900),
            gcs.set_relay(0, true),
            gcs.aux_function(4, 2),
            gcs.motor_test(1, 5.0, 1.0, 1),
        ] {
            assert!(
                matches!(
                    r,
                    Err(Error::UnsupportedVehicle) | Err(Error::UnknownMode(_))
                ),
                "{t:?}: {r:?}"
            );
        }
        assert!(fake.got().is_empty(), "{t:?} got {:?}", fake.got());
        // Disarm always goes out: it is how an operator makes things safe.
        gcs.arm(false, false).unwrap();
        assert!(fake.sent(MavCmd::MAV_CMD_COMPONENT_ARM_DISARM));
        gcs.disconnect();
    }
}

#[test]
fn commands_that_do_not_apply_are_refused() {
    // Aux functions per vehicle: FLIP (2) is a Copter function.
    let (fake, gcs, _ev) = single(15140, AP, MavType::MAV_TYPE_FIXED_WING, Some(0.0));
    wait_until("Q_ENABLE", Duration::from_secs(5), || {
        gcs.param("Q_ENABLE").is_some()
    });
    assert!(matches!(
        gcs.aux_function(2, 2),
        Err(Error::NotForVehicle(_))
    ));
    // Motor test numbers are a multicopter's: a plain plane has none.
    assert!(matches!(
        gcs.motor_test(1, 5.0, 1.0, 1),
        Err(Error::NotForVehicle(_))
    ));
    // Q modes on a plane that isn't a QuadPlane.
    assert!(matches!(gcs.set_mode("QLAND"), Err(Error::UnknownMode(_))));
    assert!(fake.got().is_empty());
    // RTL (4) exists on planes.
    gcs.aux_function(4, 2).unwrap();
    assert!(fake.sent(MavCmd::MAV_CMD_DO_AUX_FUNCTION));
    gcs.disconnect();

    // PX4 has no aux functions.
    let (fake, gcs, _ev) = single(15141, PX4, MavType::MAV_TYPE_QUADROTOR, None);
    assert!(matches!(
        gcs.aux_function(4, 2),
        Err(Error::NotForVehicle(_))
    ));
    assert!(fake.got().is_empty());
    gcs.disconnect();

    // A rover's motor test numbers mean throttle and steering.
    let (fake, gcs, _ev) = single(15142, AP, MavType::MAV_TYPE_GROUND_ROVER, None);
    assert!(matches!(
        gcs.motor_test(1, 5.0, 1.0, 1),
        Err(Error::NotForVehicle(_))
    ));
    assert!(fake.got().is_empty());
    gcs.disconnect();
}

#[test]
fn a_refused_test_or_calibration_says_why() {
    let (fake, gcs, _ev) = single(15143, AP, MavType::MAV_TYPE_QUADROTOR, None);
    let refuse = |why: &str| fake.st.lock().unwrap().refuse = Some(why.into());
    let why = |r: Result<(), Error>| match r {
        Err(Error::Rejected(w)) => w,
        r => panic!("not refused: {r:?}"),
    };
    refuse("Motor Test: Safety switch");
    // The core's stream requests go on meanwhile: they must not be answered with it.
    std::thread::sleep(Duration::from_millis(400));
    // The second time too: said a moment ago, but as the answer to this command.
    for _ in 0..2 {
        assert_eq!(
            why(gcs.motor_test(1, 5.0, 1.0, 1)),
            "Motor Test: Safety switch"
        );
    }
    refuse("PreArm: Gyros not healthy");
    assert_eq!(why(gcs.gyro_cal()), "PreArm: Gyros not healthy");
    // Stop doesn't wait for a reason: the next motor's stop is due.
    let t = Instant::now();
    fake.st.lock().unwrap().refuse = Some("Something else".into());
    assert_eq!(why(gcs.motor_test_stop(4)), "MAV_RESULT_FAILED");
    assert!(
        t.elapsed() < Duration::from_millis(500),
        "{:?}",
        t.elapsed()
    );
    gcs.disconnect();
}

#[test]
fn a_lost_calibration_cancel_is_sent_again() {
    let (fake, gcs, _ev) = single(15239, AP, MavType::MAV_TYPE_QUADROTOR, None);
    let lose = |n: u32| fake.st.lock().unwrap().lose = n;
    // Start is not: a late repeat would undo a cancel.
    lose(1);
    assert!(matches!(gcs.mag_cal_start(0, true), Err(Error::Timeout(_))));
    lose(2);
    gcs.mag_cal_cancel(0).expect("cancel");
    lose(1);
    gcs.mag_cal_accept(0).expect("accept");
    lose(1);
    gcs.px4_cal_cancel().expect("PX4 cancel");
    let got: Vec<_> = fake.got().iter().map(|g| g.cmd).collect();
    assert_eq!(
        got,
        [
            MavCmd::MAV_CMD_DO_CANCEL_MAG_CAL,
            MavCmd::MAV_CMD_DO_ACCEPT_MAG_CAL,
            MavCmd::MAV_CMD_PREFLIGHT_CALIBRATION,
        ]
    );
    gcs.disconnect();
}

#[test]
fn quadplane_is_asked_before_landing() {
    // Parameters not loaded yet: Land asks the plane for Q_ENABLE first.
    let (gcs, _ev) = gcs();
    gcs.connect(&udp(15145)).unwrap();
    let fake = Fake::start(15145, 1, AP, MavType::MAV_TYPE_FIXED_WING, Some(1.0));
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.telemetry().class.is_some()
    });
    gcs.land().unwrap();
    assert_eq!(fake.modes_sent(), vec![20], "QLAND");
    gcs.disconnect();
}

/// Pages keep showing the values they have while the parameters are read
/// again, so a change made then must reach the vehicle.
#[test]
fn a_parameter_can_be_written_while_the_list_is_read_again() {
    let (fake, gcs, _) = single(16573, AP, MavType::MAV_TYPE_FIXED_WING, Some(0.0));
    assert_eq!(gcs.fetch_params().unwrap(), 2);
    fake.st.lock().unwrap().list_late = true;
    let again = gcs.clone();
    let refresh = thread::spawn(move || again.fetch_params());
    wait_until("the new download", Duration::from_secs(5), || {
        gcs.params().is_empty()
    });
    assert_eq!(gcs.param("TKOFF_ALT"), Some(50.0));
    assert_eq!(gcs.set_param("TKOFF_ALT", 60.0).unwrap(), 60.0);
    assert_eq!(fake.st.lock().unwrap().params["TKOFF_ALT"], 60.0);
    assert!(gcs.set_param("NOT_A_PARAM", 1.0).is_err());
    fake.st.lock().unwrap().list_late = false;
    refresh.join().unwrap().unwrap();
}

#[test]
fn a_gimbal_heartbeat_never_decides_the_type() {
    let (gcs, _ev) = gcs();
    gcs.connect(&udp(15150)).unwrap();
    let fake = Fake::start_with(15150, 1, AP, MavType::MAV_TYPE_FIXED_WING, Some(0.0), true);
    wait_until("vehicle", Duration::from_secs(5), || gcs.target().0 == 1);
    sleep(Duration::from_millis(400));
    assert_eq!(gcs.target().1, 1, "the autopilot, not the gimbal (154)");
    assert_eq!(gcs.telemetry().class, Some(VehicleClass::Plane));
    gcs.return_to_launch().unwrap();
    assert_eq!(fake.modes_sent(), vec![11]);
    gcs.disconnect();
}

#[test]
fn a_vehicle_that_changes_type_gets_the_new_numbers() {
    // The same system id on the same link comes back as another vehicle (an
    // airframe swapped behind the same radio, or a reflash).
    let (fake, gcs, _ev) = single(15155, AP, MavType::MAV_TYPE_QUADROTOR, None);
    gcs.return_to_launch().unwrap();
    assert_eq!(fake.modes_sent(), vec![6]);
    {
        let mut s = fake.st.lock().unwrap();
        s.mavtype = MavType::MAV_TYPE_GROUND_ROVER;
        s.custom_mode = 0;
    }
    wait_until("rover", Duration::from_secs(3), || {
        gcs.telemetry().class == Some(VehicleClass::Rover)
    });
    fake.clear();
    gcs.return_to_launch().unwrap();
    assert_eq!(
        fake.modes_sent(),
        vec![11],
        "Rover RTL, not Copter's 6 (which is nothing on a rover)"
    );
    // The fleet list follows too.
    wait_until("fleet type", Duration::from_secs(3), || {
        gcs.fleet()[0].class == VehicleClass::Rover
    });
    assert_eq!(
        gcs.fleet_modes(1)
            .unwrap()
            .iter()
            .find(|m| m.name == "RTL")
            .unwrap()
            .custom_mode,
        11
    );
    gcs.disconnect();
}

#[test]
fn a_vehicle_that_changes_type_forgets_the_old_ones_messages() {
    // A tailsitter SITL stopped and a Copter started on the same port and
    // system id: the plane's texts are not the copter's.
    let (fake, gcs, _ev) = single(
        15157,
        AP,
        MavType::MAV_TYPE_VTOL_TAILSITTER_QUADROTOR,
        Some(1.0),
    );
    let said = |g: &Gcs| g.status_messages().iter().any(|m| m.text == "Angle assist");
    fake.st.lock().unwrap().text = Some("Angle assist".into());
    wait_until("plane text", Duration::from_secs(3), || said(&gcs));
    {
        let mut s = fake.st.lock().unwrap();
        s.text = None;
        s.mavtype = MavType::MAV_TYPE_QUADROTOR;
        s.custom_mode = 0;
    }
    wait_until("copter", Duration::from_secs(3), || {
        gcs.telemetry().class == Some(VehicleClass::Copter)
    });
    sleep(Duration::from_millis(300));
    assert!(!said(&gcs), "the plane's messages are gone");
    assert_eq!(gcs.telemetry().sysid, 1);
    gcs.disconnect();
}

fn job_results(events: &Events, job: u64) -> BTreeMap<u8, String> {
    let mut out = BTreeMap::new();
    for e in events.lock().unwrap().iter() {
        if let CoreEvent::FleetJob(j) = e {
            if j.job != job {
                continue;
            }
            match &j.step {
                FleetStep::Done => {
                    out.insert(j.sysid, "done".to_string());
                }
                FleetStep::Skipped { reason } => {
                    out.insert(j.sysid, format!("skipped:{reason}"));
                }
                FleetStep::Failed { reason, .. } => {
                    out.insert(j.sysid, format!("failed:{reason}"));
                }
                _ => {}
            }
        }
    }
    out
}

fn wait_job(events: &Events, job: u64, n: usize) -> BTreeMap<u8, String> {
    wait_until("job results", Duration::from_secs(15), || {
        job_results(events, job).len() >= n
    });
    job_results(events, job)
}

/// The fleet list keeps a plane's own takeoff height once another vehicle is
/// active, for the UI to offer that and not the multirotors' height.
#[test]
fn the_fleet_list_has_a_planes_own_takeoff_height() {
    let base = 15190;
    let (gcs, _events) = gcs();
    gcs.pair_trusted(&[1, 2]);
    gcs.connect(&udp(base)).unwrap();
    let _plane = Fake::start(base, 1, AP, MavType::MAV_TYPE_FIXED_WING, Some(0.0));
    wait_until("the plane", Duration::from_secs(5), || gcs.target().0 == 1);
    gcs.add_link(&udp(base + 1)).unwrap();
    let _copter = Fake::start(base + 1, 2, AP, MavType::MAV_TYPE_QUADROTOR, None);
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    gcs.fetch_params().unwrap();
    let height = |s: u8| {
        let f = gcs.fleet();
        f.iter().find(|v| v.sysid == s).unwrap().takeoff_alt
    };
    assert_eq!((height(1), height(2)), (Some(50.0), None));
    gcs.set_active(2).unwrap();
    assert_eq!((height(1), height(2)), (Some(50.0), None));
    // Active again: not unknown for a moment, or the app would offer ArduPlane's default.
    gcs.set_active(1).unwrap();
    assert_eq!((height(1), height(2)), (Some(50.0), None));
    // Nor while its parameters are read again.
    let again = gcs.clone();
    let read = std::thread::spawn(move || again.fetch_params());
    while !read.is_finished() {
        assert_eq!(height(1), Some(50.0));
    }
    read.join().unwrap().unwrap();
}

/// A plane that joins next to the active vehicle and has never been active
/// itself: the fleet list still has its own takeoff height and knows whether
/// it is a QuadPlane. Without that the app offers ArduPlane's default, 50 m,
/// and a takeoff of the group writes it over the plane's own TKOFF_ALT.
#[test]
fn a_plane_that_was_never_active_tells_its_own_takeoff_height() {
    use mavcraft_core::autopilot::Takeoff;
    let base = 15170;
    let (gcs, _events) = gcs();
    gcs.pair_trusted(&[1, 2, 3]);
    gcs.connect(&udp(base)).unwrap();
    let _copter = Fake::start(base, 1, AP, MavType::MAV_TYPE_QUADROTOR, None);
    wait_until("the copter", Duration::from_secs(5), || gcs.target().0 == 1);
    gcs.add_link(&udp(base + 1)).unwrap();
    gcs.add_link(&udp(base + 2)).unwrap();
    let plane = Fake::start(base + 1, 2, AP, MavType::MAV_TYPE_FIXED_WING, Some(0.0));
    // Set by its owner: it climbs out over trees.
    let own = |f: &Fake, alt: f32| {
        let mut st = f.st.lock().unwrap();
        st.params.insert("TKOFF_ALT".into(), alt);
    };
    own(&plane, 100.0);
    let quadplane = Fake::start(base + 2, 3, AP, MavType::MAV_TYPE_FIXED_WING, Some(1.0));
    own(&quadplane, 80.0);
    let by = |s: u8| {
        let f = gcs.fleet();
        f.iter().find(|v| v.sysid == s).cloned()
    };
    wait_until("what the planes are", Duration::from_secs(8), || {
        let known =
            |s: u8| by(s).is_some_and(|v| v.vtol != Vtol::Unknown && v.takeoff_alt.is_some());
        known(2) && known(3)
    });
    let (p, q) = (by(2).unwrap(), by(3).unwrap());
    assert_eq!((p.vtol, p.takeoff_alt), (Vtol::No, Some(100.0)));
    assert_eq!(p.commands.takeoff, Some(Takeoff::PlaneTakeoffMode));
    assert_eq!((q.vtol, q.takeoff_alt), (Vtol::Yes, Some(80.0)));
    assert_eq!(q.commands.takeoff, Some(Takeoff::GuidedNavTakeoff));
    // The copter was never asked, and has no such height.
    assert_eq!(by(1).unwrap().takeoff_alt, None);
    assert_eq!(gcs.target().0, 1, "nothing was made active for it");

    // A takeoff with a typed height sets it on the plane: the list follows.
    gcs.fleet_run(
        FleetAction::Takeoff {
            alt: 120.0,
            alts: vec![],
        },
        vec![2],
    )
    .unwrap();
    wait_until("the new height", Duration::from_secs(5), || {
        by(2).unwrap().takeoff_alt == Some(120.0)
    });

    // Made active: known from the first moment, before its parameters are read.
    gcs.set_active(2).unwrap();
    let p = by(2).unwrap();
    assert_eq!((p.vtol, p.takeoff_alt), (Vtol::No, Some(120.0)));

    // Switched off, set up differently and switched on again while the app
    // ran: it is asked again.
    gcs.set_active(1).unwrap();
    drop(plane);
    wait_until("the plane is lost", Duration::from_secs(10), || {
        by(2).is_some_and(|v| v.health == LinkHealth::Lost)
    });
    let plane = Fake::start(base + 1, 2, AP, MavType::MAV_TYPE_FIXED_WING, Some(0.0));
    own(&plane, 70.0);
    wait_until("its height now", Duration::from_secs(8), || {
        by(2).unwrap().takeoff_alt == Some(70.0)
    });
}

#[test]
fn a_mixed_fleet_gets_one_command_with_each_vehicles_meaning() {
    use MavType::*;
    let base = 15160;
    let (gcs, events) = gcs();
    gcs.pair_trusted(&[1, 2, 3, 4, 5, 6]);
    gcs.connect(&udp(base)).unwrap();
    for i in 1..6 {
        gcs.add_link(&udp(base + i)).unwrap();
    }
    let fakes = [
        Fake::start(base, 1, AP, MAV_TYPE_QUADROTOR, None),
        Fake::start(base + 1, 2, AP, MAV_TYPE_FIXED_WING, Some(0.0)),
        Fake::start(base + 2, 3, AP, MAV_TYPE_FIXED_WING, Some(1.0)),
        Fake::start(base + 3, 4, AP, MAV_TYPE_GROUND_ROVER, None),
        Fake::start(base + 4, 5, AP, MAV_TYPE_SUBMARINE, None),
        Fake::start(base + 5, 6, AP, MAV_TYPE_AIRSHIP, None),
    ];
    wait_until("six vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 6
    });
    let all = vec![1, 2, 3, 4, 5, 6];
    let fleet = gcs.fleet();
    let by = |s: u8| fleet.iter().find(|v| v.sysid == s).unwrap().clone();
    assert_eq!(by(2).class, VehicleClass::Plane);
    assert_eq!(by(6).firmware, Firmware::ArduPilot);
    assert!(!by(6).commands.supported);
    assert_eq!(by(4).commands.takeoff, None);

    // RTL: Copter 6, planes 11, rover 11, sub SURFACE 9, blimp nothing.
    let job = gcs
        .fleet_run(FleetAction::Rtl { alts: vec![] }, all.clone())
        .unwrap();
    let r = wait_job(&events, job, 6);
    assert_eq!(r[&6], "failed:unsupported", "{r:?}");
    for s in 1..=5 {
        assert_eq!(r[&s], "done", "{s}: {r:?}");
    }
    let want = [6, 11, 11, 11, 9];
    for (f, w) in fakes.iter().zip(want) {
        assert_eq!(f.modes_sent(), vec![w]);
    }
    assert!(fakes[5].got().is_empty());

    // Takeoff: the copter and the QuadPlane lift off in GUIDED, the plane
    // uses TAKEOFF mode. Nothing else is even armed.
    fakes.iter().for_each(Fake::clear);
    let job = gcs
        .fleet_run(
            FleetAction::Takeoff {
                alt: 10.0,
                alts: vec![],
            },
            all.clone(),
        )
        .unwrap();
    let r = wait_job(&events, job, 6);
    assert_eq!(r[&1], "done", "{r:?}");
    assert_eq!(r[&3], "done", "{r:?}");
    assert_eq!(r[&2], "done", "{r:?}");
    for s in [4, 5] {
        assert_eq!(r[&s], "failed:notForVehicle", "{s}: {r:?}");
        assert!(
            !fakes[s as usize - 1].sent(MavCmd::MAV_CMD_COMPONENT_ARM_DISARM),
            "{s} was armed"
        );
        assert!(
            fakes[s as usize - 1].got().is_empty(),
            "{s}: {:?}",
            fakes[s as usize - 1].got()
        );
    }
    assert_eq!(r[&6], "failed:unsupported");
    assert_eq!(fakes[0].modes_sent(), vec![4], "Copter GUIDED");
    assert_eq!(fakes[2].modes_sent(), vec![15], "QuadPlane GUIDED");
    assert_eq!(fakes[1].modes_sent(), vec![13], "Plane TAKEOFF");
    assert!(fakes[1].sent(MavCmd::MAV_CMD_COMPONENT_ARM_DISARM));
    assert!(!fakes[1].sent(MavCmd::MAV_CMD_NAV_TAKEOFF));

    // Land: copter LAND 9, plane landing sequence, QuadPlane QLAND 20, rover HOLD 4, sub SURFACE 9.
    fakes.iter().for_each(Fake::clear);
    let job = gcs.fleet_run(FleetAction::Land, all.clone()).unwrap();
    let r = wait_job(&events, job, 6);
    for s in 1..=5 {
        assert!(
            r[&s] == "done" || r[&s].starts_with("skipped:alreadyInMode"),
            "{s}: {r:?}"
        );
    }
    assert_eq!(fakes[0].modes_sent(), vec![9]);
    assert!(fakes[1].modes_sent().is_empty() && fakes[1].sent(MavCmd::MAV_CMD_DO_LAND_START));
    assert_eq!(fakes[2].modes_sent(), vec![20]);
    assert_eq!(fakes[3].modes_sent(), vec![4]);
    // The sub is already in SURFACE (9) from RTL.

    // A named mode only goes to vehicles that have it: LOITER is 5 on the
    // copter, 12 on the planes, 5 on the rover; the sub has none.
    fakes.iter().for_each(Fake::clear);
    let job = gcs
        .fleet_run(
            FleetAction::Mode {
                mode: "LOITER".into(),
            },
            all.clone(),
        )
        .unwrap();
    let r = wait_job(&events, job, 6);
    assert_eq!(r[&5], "failed:unknownMode", "{r:?}");
    assert_eq!(fakes[0].modes_sent(), vec![5]);
    assert_eq!(fakes[1].modes_sent(), vec![12]);
    assert_eq!(fakes[2].modes_sent(), vec![12]);
    assert_eq!(fakes[3].modes_sent(), vec![5]);
    assert!(fakes[4].got().is_empty() && fakes[5].got().is_empty());

    // Change speed: ground speed (type 1) on the copter and rover, airspeed
    // (type 0) on both planes; the sub and the blimp get nothing.
    fakes.iter().for_each(Fake::clear);
    let job = gcs
        .fleet_run(FleetAction::ChangeSpeed { speed: 7.0 }, all.clone())
        .unwrap();
    let r = wait_job(&events, job, 6);
    for s in 1..=4 {
        assert_eq!(r[&s], "done", "{s}: {r:?}");
    }
    assert_eq!(r[&5], "failed:notForVehicle", "{r:?}");
    assert_eq!(r[&6], "failed:unsupported", "{r:?}");
    for (i, ty) in [(0, 1.0), (1, 0.0), (2, 0.0), (3, 1.0)] {
        let got = fakes[i].got();
        assert_eq!(got.len(), 1, "{i}: {got:?}");
        assert_eq!(got[0].cmd, MavCmd::MAV_CMD_DO_CHANGE_SPEED);
        assert_eq!(&got[0].p[..3], &[ty, 7.0, -1.0], "{i}");
    }
    assert!(fakes[4].got().is_empty() && fakes[5].got().is_empty());
    // A speed no vehicle cruises at is refused before anything is sent.
    fakes.iter().for_each(Fake::clear);
    let job = gcs
        .fleet_run(FleetAction::ChangeSpeed { speed: 0.0 }, vec![1])
        .unwrap();
    let r = wait_job(&events, job, 1);
    assert!(r[&1].starts_with("failed:"), "{r:?}");
    assert!(fakes[0].got().is_empty());

    // Disarm reaches even the unknown vehicle.
    fakes[5].st.lock().unwrap().armed = true;
    sleep(Duration::from_millis(300));
    let job = gcs.fleet_run(FleetAction::Disarm, vec![6]).unwrap();
    let r = wait_job(&events, job, 1);
    assert_eq!(r[&6], "done", "{r:?}");
    assert_eq!(
        gcs.fleet().iter().find(|v| v.sysid == 6).unwrap().vtol,
        Vtol::No
    );
}
