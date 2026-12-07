//! The joystick engine against the built-in simulator, with a fake gamepad.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_joystick::input::{FakeDevices, RawDevice, RawInput};
use mavcraft_joystick::profile::{ButtonBinding, OutputMode, Source};
use mavcraft_joystick::{Action, JoyError, JoyEvent, Joystick, StopReason};
use mavcraft_sim::Sim;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(40));
    }
    panic!("timed out waiting for {what}");
}

fn input(id: &str) -> RawInput {
    RawInput {
        id: id.into(),
        label: String::new(),
        value: 0.0,
    }
}

/// A gamepad with four axes (a0..a3) and two buttons, plugged in.
fn pad(dev: &FakeDevices) {
    dev.plug(RawDevice {
        key: "pad".into(),
        name: "Test Pad".into(),
        axes: (0..4).map(|i| input(&format!("a{i}"))).collect(),
        buttons: vec![input("b0"), input("b1")],
        gamepad: None,
        needs_focus: false,
    });
}

struct Rig {
    _sim: Sim,
    gcs: Gcs,
    joy: Joystick,
    dev: FakeDevices,
    events: Arc<Mutex<Vec<JoyEvent>>>,
    dir: std::path::PathBuf,
}

fn setup(port: u16, px4: bool) -> Rig {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let addr = format!("udpout:127.0.0.1:{port}");
    let sim = if px4 {
        Sim::start_px4(&addr).unwrap()
    } else {
        Sim::start(&addr).unwrap()
    };
    wait_until("vehicle", Duration::from_secs(5), || gcs.target().0 == 1);
    // The joystick picks RC override or MANUAL_CONTROL from the vehicle's
    // type, which is known once a full HEARTBEAT has been read.
    wait_until("vehicle type", Duration::from_secs(5), || {
        gcs.vehicle_kind().supported()
    });
    let dev = FakeDevices::default();
    pad(&dev);
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let dir = std::env::temp_dir().join(format!("mavcraft-joy-test-{port}"));
    let _ = std::fs::remove_dir_all(&dir);
    let joy = Joystick::with_backend(
        gcs.clone(),
        Some(dir.join("joystick.json")),
        Arc::new(move |e| ev.lock().unwrap().push(e)),
        dev.factory(false),
    );
    joy.select(Some("pad".into()));
    // Mode 2: a0 roll, a1 pitch (stick up = +1, reversed), a2 throttle, a3 yaw.
    let mut p = joy.profile("pad");
    for (ch, axis, rev) in [
        (0, "a0", false),
        (1, "a1", true),
        (2, "a2", false),
        (3, "a3", false),
    ] {
        p.channels[ch].source = Source::Axis { input: axis.into() };
        p.channels[ch].reverse = rev;
    }
    p.buttons = vec![
        ButtonBinding {
            input: "b0".into(),
            action: Action::Relay { relay: 0, on: true },
            hold_ms: 0,
        },
        ButtonBinding {
            input: "b1".into(),
            action: Action::DisableJoystick,
            hold_ms: 0,
        },
    ];
    joy.set_profile("pad", p);
    wait_until("device", Duration::from_secs(2), || joy.status().connected);
    Rig {
        _sim: sim,
        gcs,
        joy,
        dev,
        events,
        dir,
    }
}

#[test]
fn flies_the_simulator_and_stops_safely() {
    let r = setup(14681, false);
    // Discovered inputs are remembered in the profile (the engine adds them
    // back on its next tick if a saved profile left them out).
    wait_until("inputs remembered", Duration::from_secs(2), || {
        r.joy.profile("pad").axes.len() == 4
    });

    // Throttle high: refused.
    r.dev.set("pad", "a2", 0.8);
    sleep(Duration::from_millis(100));
    assert_eq!(r.joy.enable(false), Err(JoyError::ThrottleHigh));
    r.dev.set("pad", "a2", 0.0);
    sleep(Duration::from_millis(100));

    r.gcs.set_mode("LOITER").unwrap();
    r.gcs.arm(true, false).unwrap();
    wait_until("armed", Duration::from_secs(3), || r.gcs.telemetry().armed);
    // Armed: needs confirmation.
    assert_eq!(r.joy.enable(false), Err(JoyError::ArmedNeedsConfirm));
    r.joy.enable(true).unwrap();
    assert!(r.joy.status().enabled);
    assert_eq!(r.joy.status().output, Some(OutputMode::RcOverride));

    // Climb, then push forward.
    r.dev.set("pad", "a2", 1.0);
    wait_until("climb", Duration::from_secs(8), || {
        r.gcs.telemetry().alt_rel > 3.0
    });
    r.dev.set("pad", "a2", 0.0);
    r.dev.set("pad", "a1", 1.0);
    wait_until("forward", Duration::from_secs(8), || {
        r.gcs.telemetry().groundspeed > 3.0
    });
    // The vehicle reports the overridden channels.
    let rc = r.gcs.telemetry().rc;
    assert!(rc[1] < 1200, "pitch channel low (forward), got {}", rc[1]);
    r.dev.set("pad", "a1", 0.0);

    // A button fires its action.
    r.dev.set("pad", "b0", 1.0);
    wait_until("relay action", Duration::from_secs(5), || {
        r.events.lock().unwrap().iter().any(|e| {
            matches!(
                e,
                JoyEvent::Action {
                    action: Action::Relay { .. },
                    ok: true,
                    ..
                }
            )
        })
    });
    r.dev.set("pad", "b0", 0.0);

    // Unplugged: output stops and is not resumed when it comes back.
    r.dev.unplug("pad");
    wait_until("device lost", Duration::from_secs(2), || {
        r.joy.status().stopped == Some(StopReason::DeviceLost)
    });
    assert!(!r.joy.status().enabled);
    pad(&r.dev);
    sleep(Duration::from_millis(300));
    assert!(!r.joy.status().enabled, "never re-enables on its own");

    // The kill button stops it too.
    r.joy.enable(true).unwrap();
    r.dev.set("pad", "b1", 1.0);
    wait_until("kill button", Duration::from_secs(2), || {
        r.joy.status().stopped == Some(StopReason::Button)
    });

    // Profiles were saved and load again.
    let saved: mavcraft_joystick::profile::Store =
        serde_json::from_slice(&std::fs::read(r.dir.join("joystick.json")).unwrap()).unwrap();
    assert_eq!(saved.selected.as_deref(), Some("pad"));
    assert_eq!(saved.profiles["pad"].buttons.len(), 2);
    r.joy.shutdown();
}

#[test]
fn px4_gets_manual_control_and_link_loss_stops() {
    let r = setup(14682, true);
    r.joy.enable(false).unwrap();
    assert_eq!(r.joy.status().output, Some(OutputMode::ManualControl));
    r.dev.set("pad", "a0", 1.0);
    wait_until("roll channel echoed", Duration::from_secs(5), || {
        r.gcs.telemetry().rc[0] > 1800
    });
    r.gcs.disconnect();
    wait_until("link lost", Duration::from_secs(2), || {
        r.joy.status().stopped == Some(StopReason::LinkLost)
    });
    r.joy.shutdown();
}

#[test]
fn needs_a_device_and_a_vehicle() {
    let gcs = Gcs::new(Arc::new(|_| {}));
    let dev = FakeDevices::default();
    let joy = Joystick::with_backend(gcs, None, Arc::new(|_| {}), dev.factory(false));
    assert_eq!(joy.enable(true), Err(JoyError::NoDevice));
    pad(&dev);
    joy.select(Some("pad".into()));
    wait_until("device", Duration::from_secs(2), || joy.status().connected);
    assert_eq!(joy.enable(true), Err(JoyError::NoVehicle));
    joy.shutdown();
}

#[test]
fn on_screen_sticks_fly_and_drop_when_not_fed() {
    let r = setup(14683, false);
    // A physical joystick sending blocks the on-screen sticks.
    r.joy.enable(false).unwrap();
    r.joy.set_virtual(Some([0.0; 4]));
    assert_eq!(
        r.joy.enable_device(mavcraft_joystick::VIRTUAL_KEY, false),
        Err(JoyError::Busy)
    );
    r.joy.disable();

    r.gcs.set_mode("LOITER").unwrap();
    r.gcs.arm(true, false).unwrap();
    wait_until("armed", Duration::from_secs(3), || r.gcs.telemetry().armed);
    r.joy.set_virtual(Some([0.0; 4]));
    r.joy
        .enable_device(mavcraft_joystick::VIRTUAL_KEY, true)
        .unwrap();
    assert_eq!(
        r.joy.status().device.as_deref(),
        Some(mavcraft_joystick::VIRTUAL_KEY)
    );
    // Left stick up: climb (mode 2 default mapping).
    let t = Instant::now();
    while r.gcs.telemetry().alt_rel < 2.0 {
        assert!(t.elapsed() < Duration::from_secs(8), "climb");
        r.joy.set_virtual(Some([0.0, 1.0, 0.0, 0.0]));
        sleep(Duration::from_millis(50));
    }
    // Stop feeding (window hidden or frozen): treated as unplugged.
    wait_until("virtual dropped", Duration::from_secs(2), || {
        r.joy.status().stopped == Some(StopReason::DeviceLost)
    });
    r.joy.shutdown();
}

#[test]
fn gimbal_follows_its_axes_and_buttons() {
    let r = setup(14693, false);
    wait_until("payload found", Duration::from_secs(8), || {
        r.gcs.payload().search == mavcraft_core::payload::Search::Done
    });
    let pitch = || r.gcs.payload().gimbals[0].pitch.unwrap_or(f32::NAN);
    // The right stick's x axis tilts the gimbal instead of rolling.
    let mut p = r.joy.profile("pad");
    p.channels[0].source = Source::None;
    p.gimbal.pitch = Some("a0".into());
    p.gimbal.rate = 60.0;
    p.buttons[0].action = Action::GimbalNadir;
    r.joy.set_profile("pad", p);
    r.joy.enable(false).unwrap();
    // Start level.
    r.gcs
        .gimbal_point(r.gcs.first_gimbal().unwrap(), 0.0, 0.0, false, true)
        .unwrap();
    wait_until("level", Duration::from_secs(3), || pitch().abs() < 1.0);
    r.dev.set("pad", "a0", -1.0);
    wait_until("tilting down", Duration::from_secs(3), || pitch() < -20.0);
    r.dev.set("pad", "a0", 0.0);
    sleep(Duration::from_millis(500));
    let held = pitch();
    sleep(Duration::from_millis(500));
    assert!(
        (pitch() - held).abs() < 1.0,
        "stopped when centred: {held} then {}",
        pitch()
    );
    // A button points it straight down.
    r.dev.set("pad", "b0", 1.0);
    wait_until("nadir", Duration::from_secs(4), || {
        (pitch() + 90.0).abs() < 1.0
    });
    r.dev.set("pad", "b0", 0.0);
    r.joy.shutdown();
}
