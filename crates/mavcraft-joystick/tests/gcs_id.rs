//! ArduPilot takes RC override and MANUAL_CONTROL only from the ground station
//! named in SYSID_MYGCS. The app's own system ID is a setting for the whole process,
//! so this has a test binary to itself.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_joystick::input::{FakeDevices, RawDevice};
use mavcraft_joystick::profile::OutputMode;
use mavcraft_joystick::{JoyError, Joystick};
use mavcraft_sim::Sim;

fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(10) {
        if f() {
            return;
        }
        sleep(Duration::from_millis(40));
    }
    panic!("timed out waiting for {what}");
}

#[test]
fn the_sticks_need_the_vehicle_to_accept_the_id_the_app_uses() {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.set_identity(245, true);
    let link = LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: 14704,
    };
    gcs.connect(&link).unwrap();
    let _sim = Sim::start("udpout:127.0.0.1:14704").unwrap();
    wait_until("the vehicle's parameters", || {
        gcs.vehicle_kind().supported() && gcs.param("SYSID_MYGCS").is_some()
    });
    let dev = FakeDevices::default();
    dev.plug(RawDevice {
        key: "pad".into(),
        name: "Test Pad".into(),
        axes: Vec::new(),
        buttons: Vec::new(),
        gamepad: None,
        needs_focus: false,
    });
    let joy = Joystick::with_backend(gcs.clone(), None, Arc::new(|_| {}), dev.factory(false));
    joy.select(Some("pad".into()));
    wait_until("the joystick", || joy.status().connected);

    // The vehicle listens to 255, the app sends as 245.
    let output = |o| {
        let mut p = joy.profile("pad");
        p.output = o;
        joy.set_profile("pad", p);
    };
    for o in [OutputMode::RcOverride, OutputMode::ManualControl] {
        output(o);
        assert_eq!(joy.enable(false), Err(JoyError::MyGcs(255)), "{o:?}");
    }
    gcs.set_param("SYSID_MYGCS", 245.0).unwrap();
    wait_until("the new value", || gcs.param("SYSID_MYGCS") == Some(245.0));
    for o in [OutputMode::RcOverride, OutputMode::ManualControl] {
        output(o);
        assert_eq!(joy.enable(false), Ok(()), "{o:?}");
        joy.disable();
    }
    joy.shutdown();
}
