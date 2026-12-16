//! ACFLY parameter writes. ACFLY stores whatever PARAM_SET carries, without
//! checks, and echoes back the value it was sent, so the echo proves nothing.
//! A fake ACFLY here behaves like that and can refuse to keep a value or
//! answer late, so the core's checks and read-back are tested end to end.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{Firmware, Flavor};
use mavcraft_core::fleet::FleetStep;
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
    /// Its system id (Lk_SysId); 0 means 1.
    sysid: u8,
}

struct Fake {
    /// The id it speaks with now: Lk_SysId as it was at the last boot.
    sysid: Arc<AtomicU8>,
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
            ("Lk_SysId", (b.sysid.max(1) as f64, UINT32)),
        ]
        .into_iter()
        .map(|(n, v)| (n.to_string(), v))
        .collect();
        let params = Arc::new(Mutex::new(params));
        let sets = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let sysid = Arc::new(AtomicU8::new(b.sysid.max(1)));
        // Restarting: silent until then (ms since `born`), like a real boot.
        let down_until = Arc::new(Mutex::new(None::<Instant>));
        let id = sysid.clone();
        let hdr = move || MavHeader {
            system_id: id.load(Ordering::SeqCst) as _,
            component_id: 1,
            sequence: 0,
        };
        {
            let (conn, stop, down, hdr) =
                (conn.clone(), stop.clone(), down_until.clone(), hdr.clone());
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    if down.lock().unwrap().is_some_and(|t| Instant::now() < t) {
                        sleep(Duration::from_millis(50));
                        continue;
                    }
                    let _ = conn.send(
                        &hdr(),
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
            let (sysid, down) = (sysid.clone(), down_until.clone());
            thread::spawn(move || {
                let mut first_set = true;
                while !stop.load(Ordering::SeqCst) {
                    let Ok((_, msg)) = conn.recv() else { continue };
                    match msg {
                        MavMessage::PARAM_REQUEST_LIST(_) => {
                            let _ = conn.send(
                                &hdr(),
                                &MavMessage::STATUSTEXT(STATUSTEXT_DATA {
                                    severity: MavSeverity::MAV_SEVERITY_INFO,
                                    text: "Welcome to ACFLY!".into(),
                                    ..Default::default()
                                }),
                            );
                            let p = params.lock().unwrap().clone();
                            let count = p.len() as u16;
                            for (i, (n, (v, t))) in p.iter().enumerate() {
                                let _ = conn.send(&hdr(), &value_msg(n, *v, *t, i as u16, count));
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
                            let h = hdr();
                            let delay = if b.late_first_echo { 400 } else { 0 };
                            thread::spawn(move || {
                                sleep(Duration::from_millis(delay));
                                let _ = conn.send(&h, &value_msg(&name, v, t, i as u16, count));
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
                            let h = hdr();
                            thread::spawn(move || {
                                sleep(Duration::from_millis(delay));
                                let _ = conn.send(&h, &echo);
                            });
                        }
                        // Reboot: Lk_SysId is read at boot (ACFLY Commulink init).
                        MavMessage::COMMAND_LONG(c)
                            if c.command == MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN
                                && c.param1 == 1.0 =>
                        {
                            *down.lock().unwrap() =
                                Some(Instant::now() + Duration::from_millis(1500));
                            let id = params.lock().unwrap()["Lk_SysId"].0 as u8;
                            sysid.store(id, Ordering::SeqCst);
                        }
                        _ => {}
                    }
                }
            });
        }
        Fake {
            sysid,
            params,
            sets,
            stop,
        }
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
            ..Default::default()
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

// ------------------------------------------------------------ id clash

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

fn url(port: u16) -> String {
    format!("udpin:127.0.0.1:{port}")
}

/// The end of a reassign job: "done" or "failed:<reason> <detail>".
fn job_end(events: &Events, job: u64, timeout: Duration) -> String {
    let find = || {
        events.lock().unwrap().iter().find_map(|e| match e {
            CoreEvent::FleetJob(j) if j.job == job => match &j.step {
                FleetStep::Done => Some("done".to_string()),
                FleetStep::Failed { reason, detail } => Some(format!(
                    "failed:{reason} {}",
                    detail.clone().unwrap_or_default()
                )),
                _ => None,
            },
            _ => None,
        })
    };
    wait_until("the job's end", timeout, || find().is_some());
    find().unwrap()
}

/// Two ACFLY boards, both id 1, on two links: the first is in the fleet,
/// the second is heard as a clash.
fn two_on_id_1(base: u16, second: Behaviour) -> (Gcs, Events, Fake, Fake) {
    let (gcs, events) = gcs();
    gcs.set_paired([1]);
    gcs.connect(&udp(base)).unwrap();
    gcs.add_link(&udp(base + 1)).unwrap();
    let a = Fake::start(base, Behaviour::default());
    wait_until("the first board", Duration::from_secs(5), || {
        gcs.fleet()
            .iter()
            .any(|v| v.sysid == 1 && v.link == url(base))
    });
    let b = Fake::start(base + 1, second);
    wait_until("the clash", Duration::from_secs(10), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 1 && c.clash && c.link == url(base + 1))
    });
    (gcs, events, a, b)
}

#[test]
fn an_acfly_board_gets_a_new_id_through_lk_sysid() {
    let (gcs, events, a, b) = two_on_id_1(14940, Behaviour::default());
    let to = gcs.pairing().free_sysid;
    assert_eq!(to, 2);
    let job = gcs.pair_reassign(1, &url(14941), to).unwrap();
    assert_eq!(job_end(&events, job, Duration::from_secs(40)), "done");
    // Written on the second board only, under ACFLY's own name.
    assert_eq!(b.value("Lk_SysId"), 2.0);
    assert_eq!(b.sysid.load(Ordering::SeqCst), 2);
    assert_eq!(a.value("Lk_SysId"), 1.0);
    assert!(!a.sets.lock().unwrap().iter().any(|n| n == "Lk_SysId"));
    // Both in the fleet now, each on its own link.
    wait_until("both in the fleet", Duration::from_secs(5), || {
        let f = gcs.fleet();
        f.iter().any(|v| v.sysid == 1 && v.link == url(14940))
            && f.iter().any(|v| v.sysid == 2 && v.link == url(14941))
    });
}

#[test]
fn the_vehicle_already_in_the_fleet_can_be_the_one_to_change() {
    let (gcs, events, a, b) = two_on_id_1(14944, Behaviour::default());
    let job = gcs.pair_reassign(1, &url(14944), 5).unwrap();
    assert_eq!(job_end(&events, job, Duration::from_secs(40)), "done");
    assert_eq!(a.sysid.load(Ordering::SeqCst), 5);
    assert_eq!(b.sysid.load(Ordering::SeqCst), 1);
    // The other board takes id 1 in the fleet.
    wait_until("swapped", Duration::from_secs(5), || {
        let f = gcs.fleet();
        f.iter().any(|v| v.sysid == 5 && v.link == url(14944))
            && f.iter().any(|v| v.sysid == 1 && v.link == url(14945))
    });
}

#[test]
fn an_id_that_did_not_stick_is_an_error_not_a_restart() {
    let (gcs, events, _a, b) = two_on_id_1(
        14948,
        Behaviour {
            keep_old: true,
            ..Default::default()
        },
    );
    let job = gcs.pair_reassign(1, &url(14949), 3).unwrap();
    let end = job_end(&events, job, Duration::from_secs(40));
    assert!(
        end.starts_with("failed:rejected") && end.contains("Lk_SysId"),
        "{end}"
    );
    assert_eq!(b.sysid.load(Ordering::SeqCst), 1);
}

#[test]
fn ids_in_use_are_refused() {
    let (gcs, _events, _a, _b) = two_on_id_1(14952, Behaviour::default());
    // Taken by a remembered vehicle that isn't heard now.
    gcs.set_paired([1, 7]);
    assert!(gcs.pairing().taken_sysids.contains(&7));
    assert!(matches!(
        gcs.pair_reassign(1, &url(14953), 7),
        Err(Error::SysidClash(7))
    ));
}

#[test]
fn the_clashing_drone_can_be_swapped_into_the_fleet() {
    let (gcs, _events, _a, _b) = two_on_id_1(14956, Behaviour::default());
    gcs.pair_swap(1, &url(14957)).unwrap();
    assert!(gcs
        .fleet()
        .iter()
        .any(|v| v.sysid == 1 && v.link == url(14957)));
    // The one it replaced is the clash now.
    wait_until("the other as the clash", Duration::from_secs(10), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 1 && c.clash && c.link == url(14956))
    });
}

#[test]
fn an_id_changed_by_hand_moves_the_drone_over() {
    let (gcs, _events, _a, b) = two_on_id_1(14960, Behaviour::default());
    // Change it manually: the second board goes in the fleet as id 1...
    gcs.pair_swap(1, &url(14961)).unwrap();
    // ...the user sets Lk_SysId to 6 in Parameters and restarts it.
    b.params.lock().unwrap().get_mut("Lk_SysId").unwrap().0 = 6.0;
    b.sysid.store(6, Ordering::SeqCst);
    // Not while its old id may still be heard.
    assert!(gcs.pair_moved(1, &url(14961), 6).is_err());
    wait_until("moved", Duration::from_secs(15), || {
        gcs.pair_moved(1, &url(14961), 6).is_ok()
    });
    wait_until("both in the fleet", Duration::from_secs(5), || {
        let f = gcs.fleet();
        f.iter().any(|v| v.sysid == 6 && v.link == url(14961))
            && f.iter().any(|v| v.sysid == 1 && v.link == url(14960))
    });
}
