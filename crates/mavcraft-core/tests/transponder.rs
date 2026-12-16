//! ADS-B transponder control against the simulator, which has a uAvionix
//! UCP style transponder behind the autopilot (ADSB_TYPE 3).

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::transponder::{Control, Emergency, Kind, Mode};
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

fn setup(port: u16) -> (Sim, Gcs) {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    wait_until("vehicle and parameters", Duration::from_secs(10), || {
        gcs.target().0 == 1 && gcs.param("ADSB_TYPE").is_some()
    });
    (sim, gcs)
}

#[test]
fn reports_and_controls_the_transponder() {
    let (_sim, gcs) = setup(14781);
    wait_until("status", Duration::from_secs(5), || {
        gcs.transponder().status.is_some_and(|s| !s.stale)
    });
    let v = gcs.transponder();
    assert_eq!(v.kind, Kind::UavionixUcp);
    assert!(v.controllable);
    let s = v.status.unwrap();
    assert_eq!((s.squawk, s.mode), (1200, Some(Mode::Standby)));
    assert_eq!(s.flight_id, "OXSIM");
    assert!(s.on_ground);
    assert!(!v.ident_active);

    gcs.transponder_control(Control {
        squawk: 7000,
        mode: Mode::Alt,
        emergency: Emergency::None,
        ident: false,
    })
    .unwrap();
    wait_until("squawk 7000 in Alt", Duration::from_secs(4), || {
        gcs.transponder()
            .status
            .is_some_and(|s| s.squawk == 7000 && s.mode == Some(Mode::Alt))
    });

    gcs.transponder_control(Control {
        squawk: 7000,
        mode: Mode::Alt,
        emergency: Emergency::None,
        ident: true,
    })
    .unwrap();
    // Shown at once, before the transponder reports it.
    assert!(gcs.transponder().ident_active);
    wait_until("ident reported", Duration::from_secs(4), || {
        gcs.transponder().status.is_some_and(|s| s.ident)
    });
    // The flight id the transponder had is kept.
    assert_eq!(gcs.transponder().status.unwrap().flight_id, "OXSIM");
    let c = gcs.transponder().commanded.unwrap().control;
    assert_eq!((c.squawk, c.mode, c.ident), (7000, Mode::Alt, false));
}

#[test]
fn sends_the_callsign_with_a_fixed_address() {
    let (_sim, gcs) = setup(14783);
    // ADSB_ICAO_ID 0: the autopilot makes one up, which the message would wipe.
    assert!(matches!(
        gcs.transponder_callsign("UAV1"),
        Err(Error::Rejected(_))
    ));
    gcs.set_param("ADSB_ICAO_ID", 0xA1B2C3 as f64).unwrap();
    assert_eq!(gcs.transponder_callsign(" uav-7 ").unwrap(), "UAV7");
    wait_until("flight id", Duration::from_secs(4), || {
        gcs.transponder()
            .status
            .is_some_and(|s| s.flight_id == "UAV7" && !s.stale)
    });
}

#[test]
fn refuses_bad_squawks_and_unsupported_drivers() {
    let (_sim, gcs) = setup(14782);
    let c = |squawk| Control {
        squawk,
        mode: Mode::On,
        emergency: Emergency::None,
        ident: false,
    };
    assert!(matches!(
        gcs.transponder_control(c(1280)),
        Err(Error::Rejected(_))
    ));
    // The uAvionix MAVLink driver takes no control messages.
    gcs.set_param("ADSB_TYPE", 1.0).unwrap();
    assert_eq!(gcs.transponder().kind, Kind::UavionixMavlink);
    assert!(matches!(
        gcs.transponder_control(c(1200)),
        Err(Error::NotForVehicle(_))
    ));
    gcs.set_param("ADSB_TYPE", 0.0).unwrap();
    assert_eq!(gcs.transponder().kind, Kind::Off);
}
