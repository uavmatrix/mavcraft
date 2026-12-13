//! WiFi module (MavESP8266) setup against the simulator's module on
//! component 240: found from its RADIO_STATUS, settings read as raw 32-bit
//! parameters, only changed ones written, saved, restarted; reset to defaults;
//! refused while armed.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::wifi_bridge::{BridgeKind, WifiMode};
use mavcraft_core::{Error, Gcs, LinkConfig};
use mavcraft_sim::Sim;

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

fn setup(port: u16, bridge: bool) -> (Sim, Gcs) {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    if bridge {
        sim.add_wifi_bridge();
    }
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    // The module doesn't take the autopilot's place.
    assert_eq!(gcs.target(), (1, 1));
    (sim, gcs)
}

fn word(s: &str, i: usize) -> u32 {
    mavcraft_core::wifi_bridge::text_word(s, i)
}

#[test]
fn finds_reads_writes_and_restarts() {
    let (sim, gcs) = setup(14994, true);
    wait_until("module found", Duration::from_secs(5), || {
        gcs.telemetry().wifi_bridge == Some(BridgeKind::MavEsp)
    });
    let v = gcs.wifi_bridge_read().unwrap();
    assert!(v.loaded);
    let s = v.settings.clone().unwrap();
    assert_eq!(s.mode, WifiMode::Ap);
    assert_eq!(s.ap_ssid, "PixRacer");
    assert_eq!(s.ap_password, "pixracer");
    assert_eq!(s.channel, 11);
    assert_eq!(s.baud, 921_600);
    assert_eq!(v.ip.as_deref(), Some("192.168.4.1"));
    assert_eq!(v.version.as_deref(), Some("1.2.2"));
    assert_eq!((v.gcs_port, v.local_port), (Some(14550), Some(14555)));
    // The autopilot's parameters didn't take the module's.
    assert!(gcs.param("WIFI_CHANNEL").is_none());

    // Nothing changed: nothing written, no restart.
    let r = gcs.wifi_bridge_write(&s).unwrap();
    assert!(r.written.is_empty() && !r.restarted);

    let mut n = s.clone();
    n.ap_ssid = "Hangar-Drone-07".into();
    n.ap_password = "flysafe2026".into();
    n.channel = 6;
    n.baud = 115_200;
    n.mode = WifiMode::Client;
    n.sta_ssid = "Field".into();
    n.sta_password = "groundctl".into();
    n.sta_ip = "10.1.2.50".into();
    n.sta_gateway = "10.1.2.1".into();
    n.sta_subnet = "255.255.255.0".into();
    let r = gcs.wifi_bridge_write(&n).unwrap();
    assert!(r.restarted);
    assert!(r.written.contains(&"WIFI_CHANNEL".to_string()));
    // Unchanged words aren't sent again ("Fiel" vs "PixR" changes, the AP
    // password's 4th word stays zero).
    assert!(!r.written.contains(&"WIFI_PASSWORD4".to_string()));
    assert!(gcs.wifi_bridge().restarting);

    // Saved on the module, which restarted once.
    let (run, saved, restarts) = sim.wifi_bridge_value("WIFI_SSID1").unwrap();
    assert_eq!(
        (run, saved),
        (word("Hangar-Drone-07", 0), word("Hangar-Drone-07", 0))
    );
    assert_eq!(restarts, 1);
    assert_eq!(sim.wifi_bridge_value("WIFI_MODE").unwrap().1, 1);
    assert_eq!(
        sim.wifi_bridge_value("WIFI_IPSTA").unwrap().1,
        u32::from_le_bytes([10, 1, 2, 50])
    );
    assert_eq!(sim.wifi_bridge_value("UART_BAUDRATE").unwrap().1, 115_200);

    // Back after the restart, with what was written.
    wait_until("module back", Duration::from_secs(8), || {
        !gcs.wifi_bridge().restarting
    });
    let back = gcs.wifi_bridge_read().unwrap().settings.unwrap();
    assert_eq!(back, n);

    // Reset to defaults: saved and restarted.
    gcs.wifi_bridge_reset().unwrap();
    let (_, saved, restarts) = sim.wifi_bridge_value("WIFI_CHANNEL").unwrap();
    assert_eq!((saved, restarts), (11, 2));
    wait_until("module back", Duration::from_secs(8), || {
        !gcs.wifi_bridge().restarting
    });
    assert_eq!(gcs.wifi_bridge_read().unwrap().settings.unwrap(), s);

    // Nothing carries over to the next link.
    gcs.disconnect();
    assert!(gcs.wifi_bridge_kind(1).is_none());
}

#[test]
fn bad_settings_and_armed_are_refused() {
    let (sim, gcs) = setup(14995, true);
    wait_until("module found", Duration::from_secs(5), || {
        gcs.telemetry().wifi_bridge.is_some()
    });
    let s = gcs.wifi_bridge_read().unwrap().settings.unwrap();
    let mut bad = s.clone();
    bad.ap_password = "short".into();
    assert!(matches!(
        gcs.wifi_bridge_write(&bad),
        Err(Error::BadParamValue(_))
    ));
    assert_eq!(sim.wifi_bridge_value("WIFI_PASSWORD1").unwrap().2, 0);

    gcs.arm(true, false).unwrap();
    wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
    let mut n = s.clone();
    n.channel = 1;
    assert!(matches!(gcs.wifi_bridge_write(&n), Err(Error::Armed)));
    assert!(matches!(gcs.wifi_bridge_reset(), Err(Error::Armed)));
    assert_eq!(sim.wifi_bridge_value("WIFI_CHANNEL").unwrap(), (11, 11, 0));
}

#[test]
fn no_module_no_page() {
    let (_sim, gcs) = setup(14996, false);
    sleep(Duration::from_secs(2));
    assert_eq!(gcs.telemetry().wifi_bridge, None);
    assert!(gcs.wifi_bridge().kind.is_none());
    assert!(gcs.wifi_bridge_read().is_err());
}
