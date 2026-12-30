//! The joystick turned on while the vehicle's parameters are still on their
//! way (a minute or more over a telemetry radio): its channel map isn't known
//! yet, so neither is which stick is the throttle.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mavlink::dialects::ardupilotmega::*;
use mavcraft_core::mavlink::{self, MavConnection, MavHeader};
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_joystick::input::{FakeDevices, RawDevice, RawInput};
use mavcraft_joystick::profile::{OutputMode, Source};
use mavcraft_joystick::{JoyError, Joystick};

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

/// A copter with its throttle on channel 1. Its parameters come once `ready`
/// is set. Returns the first channel of the last override it got.
fn copter(address: &str, ready: Arc<AtomicBool>) -> Arc<Mutex<Option<u16>>> {
    let conn = Arc::new(mavlink::connect::<MavMessage>(address).unwrap());
    let h = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: 0,
    };
    let tx = conn.clone();
    std::thread::spawn(move || loop {
        let _ = tx.send(
            &h,
            &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                mavtype: MavType::MAV_TYPE_QUADROTOR,
                base_mode: MavModeFlag::MAV_MODE_FLAG_CUSTOM_MODE_ENABLED,
                ..Default::default()
            }),
        );
        if ready.load(Ordering::SeqCst) {
            let all = [
                ("RCMAP_ROLL", 3.0),
                ("RCMAP_PITCH", 2.0),
                ("RCMAP_THROTTLE", 1.0),
                ("RCMAP_YAW", 4.0),
                ("SYSID_MYGCS", 255.0),
            ];
            for (i, (name, value)) in all.into_iter().enumerate() {
                let _ = tx.send(
                    &h,
                    &MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
                        param_id: name.into(),
                        param_value: value,
                        param_type: MavParamType::MAV_PARAM_TYPE_REAL32,
                        param_count: all.len() as u16,
                        param_index: i as u16,
                    }),
                );
            }
        }
        sleep(Duration::from_millis(200));
    });
    let first = Arc::new(Mutex::new(None));
    let log = first.clone();
    std::thread::spawn(move || loop {
        if let Ok((_, MavMessage::RC_CHANNELS_OVERRIDE(o))) = conn.recv() {
            *log.lock().unwrap() = Some(o.chan1_raw);
        }
    });
    first
}

struct Rig {
    gcs: Gcs,
    joy: Joystick,
    dev: FakeDevices,
    /// Set to let the parameters come.
    ready: Arc<AtomicBool>,
    /// The first channel of the last override the copter got.
    sent: Arc<Mutex<Option<u16>>>,
}

/// The copter without its parameters, and a joystick with its throttle stick up.
fn setup(port: u16) -> Rig {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let ready = Arc::new(AtomicBool::new(false));
    let sent = copter(&format!("udpout:127.0.0.1:{port}"), ready.clone());
    wait_until("the vehicle", || gcs.vehicle_kind().supported());

    let dev = FakeDevices::default();
    let axis = |id: &str, value| RawInput {
        id: id.into(),
        label: String::new(),
        value,
    };
    // The throttle stick is right up.
    dev.plug(RawDevice {
        key: "pad".into(),
        name: "Test Pad".into(),
        axes: vec![axis("a0", 1.0), axis("a1", 0.0), axis("a2", 0.0)],
        buttons: Vec::new(),
        gamepad: None,
        needs_focus: false,
    });
    let joy = Joystick::with_backend(gcs.clone(), None, Arc::new(|_| {}), dev.factory(false));
    joy.select(Some("pad".into()));
    let mut p = joy.profile("pad");
    for (i, id) in ["a0", "a1", "a2"].into_iter().enumerate() {
        p.channels[i].source = Source::Axis { input: id.into() };
    }
    joy.set_profile("pad", p);
    wait_until("the joystick", || joy.status().connected);
    Rig {
        gcs,
        joy,
        dev,
        ready,
        sent,
    }
}

#[test]
fn turned_on_before_the_parameters_it_waits_for_them() {
    let Rig {
        joy,
        dev,
        ready,
        sent,
        ..
    } = setup(14718);
    assert_eq!(joy.enable(false), Ok(()));
    assert_eq!(joy.status().waiting, Some(JoyError::ParamsLoading));
    sleep(Duration::from_millis(500));
    assert_eq!(*sent.lock().unwrap(), None);

    // Now it knows that channel 1 is the throttle.
    ready.store(true, Ordering::SeqCst);
    wait_until("the throttle check", || {
        joy.status().waiting == Some(JoyError::ThrottleHigh)
    });
    assert_eq!(*sent.lock().unwrap(), None);

    // Throttle down: it flies.
    dev.set("pad", "a0", -1.0);
    wait_until("the first override", || sent.lock().unwrap().is_some());
    assert_eq!(joy.status().waiting, None);
    assert!(sent.lock().unwrap().unwrap() < 1200);
    joy.shutdown();
}

/// Turned on in the moment they arrive: the channel map is read once a second,
/// so the joystick may still go by the default one.
#[test]
fn turned_on_as_the_parameters_arrive_it_checks_the_right_stick() {
    let r = setup(14720);
    // Long enough for the default map to have been read again just now or a while ago.
    sleep(Duration::from_millis(1300));
    r.ready.store(true, Ordering::SeqCst);
    let t = Instant::now();
    while r.gcs.param("SYSID_MYGCS").is_none() || r.gcs.param("RCMAP_THROTTLE").is_none() {
        assert!(t.elapsed() < Duration::from_secs(10), "no parameters");
        sleep(Duration::from_millis(1));
    }
    if let Err(e) = r.joy.enable(false) {
        assert_eq!(e, JoyError::ThrottleHigh);
    }
    sleep(Duration::from_millis(600));
    assert_eq!(*r.sent.lock().unwrap(), None);
    r.joy.shutdown();
}

/// MANUAL_CONTROL needs no channel map, but it too only counts from the ground
/// station the vehicle listens to.
#[test]
fn manual_control_waits_to_know_who_the_vehicle_listens_to() {
    let r = setup(14722);
    r.dev.set("pad", "a0", -1.0);
    let mut p = r.joy.profile("pad");
    p.output = OutputMode::ManualControl;
    r.joy.set_profile("pad", p);
    sleep(Duration::from_millis(200));
    assert_eq!(r.joy.enable(false), Ok(()));
    assert_eq!(r.joy.status().waiting, Some(JoyError::ParamsLoading));
    r.ready.store(true, Ordering::SeqCst);
    wait_until("the parameters", || {
        r.joy.status().waiting != Some(JoyError::ParamsLoading)
    });
    r.joy.shutdown();
}
