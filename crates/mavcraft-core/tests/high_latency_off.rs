//! Taking the high latency (satellite) mark off a link ends high latency
//! mode on every vehicle that was asked to switch it on over that link, also
//! one that never sent a HIGH_LATENCY2 there: the mark was set on the wrong
//! link, or it is taken off before the first report came. Otherwise the
//! vehicle keeps sending over its satellite modem, which is paid by the
//! message.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavConnection, MavHeader};

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

/// One end of a link as the vehicle sees it: system 1's heartbeats while
/// `beating`, and the high latency commands that arrived (target, on).
struct End {
    beating: Arc<AtomicBool>,
    asked: Arc<Mutex<Vec<(u8, bool)>>>,
}

impl End {
    fn open(address: &str, beating: bool) -> End {
        let conn = Arc::new(mavlink::connect::<MavMessage>(address).unwrap());
        let end = End {
            beating: Arc::new(AtomicBool::new(beating)),
            asked: Arc::default(),
        };
        let (tx, on) = (conn.clone(), end.beating.clone());
        std::thread::spawn(move || {
            let h = MavHeader {
                system_id: 1,
                component_id: 1,
                sequence: 0,
            };
            loop {
                if on.load(Ordering::SeqCst) {
                    let _ = tx.send(
                        &h,
                        &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                            autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                            mavtype: MavType::MAV_TYPE_QUADROTOR,
                            ..Default::default()
                        }),
                    );
                }
                sleep(Duration::from_millis(200));
            }
        });
        let asked = end.asked.clone();
        std::thread::spawn(move || loop {
            if let Ok((_, MavMessage::COMMAND_LONG(c))) = conn.recv() {
                if c.command == MavCmd::MAV_CMD_CONTROL_HIGH_LATENCY {
                    asked
                        .lock()
                        .unwrap()
                        .push((c.target_system, c.param1 == 1.0));
                }
            }
        });
        end
    }

    fn asked(&self) -> Vec<(u8, bool)> {
        self.asked.lock().unwrap().clone()
    }
}

fn age_ms(gcs: &Gcs) -> u64 {
    gcs.fleet()
        .iter()
        .find(|v| v.sysid == 1)
        .map_or(0, |v| v.age_ms)
}

/// The vehicle's only link is marked and unmarked: it never sends a
/// HIGH_LATENCY2 there (its satellite modem is on another port).
#[test]
fn unmarking_the_vehicles_own_link_ends_high_latency_mode() {
    let cfg = LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: 14_881,
    };
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&cfg).unwrap();
    let vehicle = End::open("udpout:127.0.0.1:14881", true);
    wait_until("the vehicle", Duration::from_secs(10), || {
        gcs.target().0 == 1
    });

    gcs.set_high_latency(&cfg.to_url(), true);
    wait_until("high latency mode on", Duration::from_secs(15), || {
        vehicle.asked() == [(1, true)]
    });

    gcs.set_high_latency(&cfg.to_url(), false);
    wait_until("high latency mode off", Duration::from_secs(5), || {
        vehicle.asked() == [(1, true), (1, false)]
    });
}

/// The vehicle's own link is lost and it is asked over the satellite link,
/// but nothing comes back there. Unmarking the satellite link tells it to
/// stop: over the satellite link while its own link is still lost, over its
/// own link once that is back.
#[test]
fn unmarking_a_silent_satellite_link_ends_high_latency_mode() {
    let main = LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: 14_882,
    };
    let satellite = LinkConfig::UdpOut {
        host: "127.0.0.1".into(),
        port: 14_883,
    };
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&main).unwrap();
    let own = End::open("udpout:127.0.0.1:14882", true);
    wait_until("the vehicle", Duration::from_secs(10), || {
        gcs.target().0 == 1
    });
    let modem = End::open("udpin:127.0.0.1:14883", false);
    gcs.set_high_latency(&satellite.to_url(), true);
    gcs.add_link(&satellite).unwrap();

    // Out of range of the main link: asked over the satellite link.
    own.beating.store(false, Ordering::SeqCst);
    wait_until("high latency mode on", Duration::from_secs(20), || {
        modem.asked() == [(1, true)]
    });
    gcs.set_high_latency(&satellite.to_url(), false);
    wait_until(
        "off over the satellite link",
        Duration::from_secs(5),
        || modem.asked() == [(1, true), (1, false)],
    );

    // Marked again and asked again; then the main link is back.
    gcs.set_high_latency(&satellite.to_url(), true);
    wait_until(
        "high latency mode on again",
        Duration::from_secs(20),
        || modem.asked().len() == 3,
    );
    own.beating.store(true, Ordering::SeqCst);
    wait_until("the main link back", Duration::from_secs(10), || {
        age_ms(&gcs) < 1000
    });
    gcs.set_high_latency(&satellite.to_url(), false);
    wait_until("off over the main link", Duration::from_secs(5), || {
        own.asked() == [(1, false)]
    });
    sleep(Duration::from_secs(1));
    assert_eq!(
        modem.asked(),
        [(1, true), (1, false), (1, true)],
        "the paid link carried a command the main link could take"
    );
}
