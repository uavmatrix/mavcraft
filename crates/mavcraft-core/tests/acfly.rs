//! ACFLY parameter writes. ACFLY stores whatever PARAM_SET carries, without
//! checks, and echoes back the value it was sent, so the echo proves nothing.
//! A fake ACFLY here behaves like that and can refuse to keep a value or
//! answer late, so the core's checks and read-back are tested end to end.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{Firmware, Flavor};
use mavcraft_core::mavlink::dialects::ardupilotmega::*;
use mavcraft_core::mavlink::{self, MavConnection, MavHeader};
use mavcraft_core::params::{decode, encode, REAL32, UINT32};
use mavcraft_core::{CoreEvent, Error, Gcs, LinkConfig};

type Events = Arc<Mutex<Vec<CoreEvent>>>;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

fn gcs() -> (Gcs, Events) {
    let events: Events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    (
        Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e))),
        events,
    )
}

#[derive(Clone, Copy, Default)]
struct Behaviour {
    /// Echo the request but keep the old value (a write that didn't take).
    keep_old: bool,
    /// Echo the first PARAM_SET 1.8 s late, after the ground station has
    /// sent it again, and answer read requests 0.4 s late: the late echo then
    /// arrives between the write and the read-back answer.
    late_first_echo: bool,
}

struct Fake {
    params: Arc<Mutex<BTreeMap<String, (f64, u8)>>>,
    sets: Arc<Mutex<Vec<String>>>,
    stop: Arc<AtomicBool>,
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

fn value_msg(name: &str, value: f64, ptype: u8, index: u16, count: u16) -> MavMessage {
    MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
        param_value: encode(Firmware::Px4, ptype, value),
        param_count: count,
        param_index: index,
        param_id: name.into(),
        param_type: if ptype == REAL32 {
            MavParamType::MAV_PARAM_TYPE_REAL32
        } else {
            MavParamType::MAV_PARAM_TYPE_UINT32
        },
    })
}

impl Fake {
    fn start(port: u16, b: Behaviour) -> Fake {
        let conn: Arc<mavlink::Connection<MavMessage>> =
            Arc::new(mavlink::connect(&format!("udpout:127.0.0.1:{port}")).unwrap());
        let params: BTreeMap<String, (f64, u8)> = [
            ("Sf_RtSpeed", (1000.0, REAL32)),
            ("FENCE_ENABLE", (2.0, UINT32)),
            ("Init_Firmware_V", (118.67, REAL32)),
            ("Sf_SfRtMode", (1.0, UINT32)),
        ]
        .into_iter()
        .map(|(n, v)| (n.to_string(), v))
        .collect();
        let params = Arc::new(Mutex::new(params));
        let sets = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let hdr = MavHeader {
            system_id: 1,
            component_id: 1,
            sequence: 0,
        };
        {
            let (conn, stop) = (conn.clone(), stop.clone());
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let _ = conn.send(
                        &hdr,
                        &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                            custom_mode: 3 << 16,
                            mavtype: MavType::MAV_TYPE_QUADROTOR,
                            autopilot: MavAutopilot::MAV_AUTOPILOT_PX4,
                            base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
                            system_status: MavState::MAV_STATE_STANDBY,
                            mavlink_version: 3,
                        }),
                    );
                    sleep(Duration::from_millis(100));
                }
            });
        }
        {
            let (conn, params, sets, stop) =
                (conn.clone(), params.clone(), sets.clone(), stop.clone());
            thread::spawn(move || {
                let mut first_set = true;
                while !stop.load(Ordering::SeqCst) {
                    let Ok((_, msg)) = conn.recv() else { continue };
                    match msg {
                        MavMessage::PARAM_REQUEST_LIST(_) => {
                            let _ = conn.send(
                                &hdr,
                                &MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                                    severity: MavSeverity::MAV_SEVERITY_INFO,
                                    text: "Welcome to ACFLY!".into(),
                                    ..Default::default()
                                }),
                            );
                            let p = params.lock().unwrap().clone();
                            let count = p.len() as u16;
                            for (i, (n, (v, t))) in p.iter().enumerate() {
                                let _ = conn.send(&hdr, &value_msg(n, *v, *t, i as u16, count));
                            }
                        }
                        MavMessage::PARAM_REQUEST_READ(r) => {
                            let name = r.param_id.to_str().unwrap_or_default().to_string();
                            let p = params.lock().unwrap().clone();
                            let Some((i, (v, t))) = p
                                .iter()
                                .enumerate()
                                .find(|(_, (n, _))| **n == name)
                                .map(|(i, (_, v))| (i, *v))
                            else {
                                continue;
                            };
                            let count = p.len() as u16;
                            let conn = conn.clone();
                            let delay = if b.late_first_echo { 400 } else { 0 };
                            thread::spawn(move || {
                                sleep(Duration::from_millis(delay));
                                let _ = conn.send(&hdr, &value_msg(&name, v, t, i as u16, count));
                            });
                        }
                        MavMessage::PARAM_SET(s) => {
                            let name = s.param_id.to_str().unwrap_or_default().to_string();
                            sets.lock().unwrap().push(name.clone());
                            let mut p = params.lock().unwrap();
                            let count = p.len() as u16;
                            let Some(i) = p.keys().position(|n| *n == name) else {
                                continue;
                            };
                            let t = p[&name].1;
                            let sent = decode(Firmware::Px4, t, s.param_value);
                            if !b.keep_old {
                                p.get_mut(&name).unwrap().0 = sent;
                            }
                            // The echo repeats what was sent, kept or not.
                            let echo = value_msg(&name, sent, t, i as u16, count);
                            let delay = if b.late_first_echo && first_set {
                                1800
                            } else {
                                0
                            };
                            first_set = false;
                            let conn = conn.clone();
                            thread::spawn(move || {
                                sleep(Duration::from_millis(delay));
                                let _ = conn.send(&hdr, &echo);
                            });
                        }
                        _ => {}
                    }
                }
            });
        }
        Fake { params, sets, stop }
    }

    fn value(&self, name: &str) -> f64 {
        self.params.lock().unwrap()[name].0
    }
}

fn connect(port: u16, b: Behaviour) -> (Gcs, Fake) {
    let (gcs, events) = gcs();
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let fake = Fake::start(port, b);
    wait_until("parameters", Duration::from_secs(15), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
    });
    wait_until("ACFLY", Duration::from_secs(5), || {
        gcs.vehicle_kind().flavor == Flavor::Acfly
    });
    (gcs, fake)
}

#[test]
fn writes_are_checked_and_read_back() {
    let (gcs, fake) = connect(14931, Behaviour::default());
    assert_eq!(gcs.set_param("Sf_RtSpeed", 800.0).unwrap(), 800.0);
    assert_eq!(fake.value("Sf_RtSpeed"), 800.0);
    // An integer goes as PX4-style bytes, which is how ACFLY reads it.
    assert_eq!(gcs.set_param("FENCE_ENABLE", 3.0).unwrap(), 3.0);
    assert_eq!(fake.value("FENCE_ENABLE"), 3.0);

    // Out of range, not a whole number, read-only: nothing is sent.
    let before = fake.sets.lock().unwrap().len();
    for (name, v) in [
        ("Sf_RtSpeed", 50.0),
        ("FENCE_ENABLE", 4.0),
        ("FENCE_ENABLE", 1.5),
        ("Init_Firmware_V", 120.0),
    ] {
        assert!(
            matches!(gcs.set_param(name, v), Err(Error::BadParamValue(_))),
            "{name} {v}"
        );
    }
    assert_eq!(fake.sets.lock().unwrap().len(), before);
    assert_eq!(fake.value("Sf_RtSpeed"), 800.0);
}

#[test]
fn a_write_that_did_not_take_is_an_error() {
    let (gcs, _fake) = connect(
        14932,
        Behaviour {
            keep_old: true,
            ..Default::default()
        },
    );
    match gcs.set_param("Sf_RtSpeed", 800.0) {
        Err(Error::ParamNotStored(name, read)) => {
            assert_eq!(name, "Sf_RtSpeed");
            assert_eq!(read, 1000.0);
        }
        r => panic!("expected ParamNotStored, got {r:?}"),
    }
}

#[test]
fn a_late_echo_does_not_pass_for_the_read_back() {
    // The first PARAM_SET's echo comes after the retry's: it would look like
    // a good read-back answer, but the vehicle kept the old value.
    let (gcs, fake) = connect(
        14933,
        Behaviour {
            keep_old: true,
            late_first_echo: true,
        },
    );
    match gcs.set_param("Sf_RtSpeed", 800.0) {
        Err(Error::ParamNotStored(_, read)) => assert_eq!(read, 1000.0),
        r => panic!("expected ParamNotStored, got {r:?}"),
    }
    assert!(
        fake.sets.lock().unwrap().len() >= 2,
        "the write was retried"
    );
}

#[test]
fn a_late_echo_still_lets_a_good_write_through() {
    let (gcs, fake) = connect(
        14934,
        Behaviour {
            late_first_echo: true,
            ..Default::default()
        },
    );
    assert_eq!(gcs.set_param("Sf_RtSpeed", 800.0).unwrap(), 800.0);
    assert_eq!(fake.value("Sf_RtSpeed"), 800.0);
}
