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

/// Until the vehicle's channel map is here, the joystick waits to drive it.
fn channel_map(gcs: &Gcs) {
    wait_until("the channel map", Duration::from_secs(20), || {
        gcs.param("RCMAP_THROTTLE").is_some() && gcs.param("SYSID_MYGCS").is_some()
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
    if !px4 {
        channel_map(&gcs);
    }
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

/// MANUAL_CONTROL's throttle is channel 3 also on a vehicle whose radio sends
/// throttle on channel 1, so that is the stick to check before it flies.
#[test]
fn manual_control_ignores_the_channel_map() {
    let r = setup(14717, false);
    wait_until("parameters", Duration::from_secs(20), || {
        r.gcs.param("RCMAP_THROTTLE").is_some()
    });
    r.gcs.set_param("RCMAP_THROTTLE", 1.0).unwrap();
    r.gcs.set_param("RCMAP_ROLL", 3.0).unwrap();
    let mut p = r.joy.profile("pad");
    p.output = OutputMode::RcOverride;
    r.joy.set_profile("pad", p.clone());
    wait_until("the channel map", Duration::from_secs(4), || {
        r.joy.live().roles == [2, 1, 0, 3]
    });
    p.output = OutputMode::ManualControl;
    r.joy.set_profile("pad", p.clone());
    wait_until("fixed channels", Duration::from_secs(4), || {
        r.joy.live().roles == [0, 1, 2, 3]
    });

    r.dev.set("pad", "a2", 1.0);
    sleep(Duration::from_millis(200));
    assert_eq!(r.joy.enable(false), Err(JoyError::ThrottleHigh));
    // Full roll is not the throttle.
    r.dev.set("pad", "a2", -1.0);
    r.dev.set("pad", "a0", 1.0);
    sleep(Duration::from_millis(200));
    assert_eq!(r.joy.enable(false), Ok(()));
    // The profile's output only counts from the next time it is turned on.
    p.output = OutputMode::RcOverride;
    r.joy.set_profile("pad", p);
    sleep(Duration::from_millis(300));
    assert!(r.joy.status().enabled);
    assert_eq!(r.joy.live().roles, [0, 1, 2, 3]);
    r.joy.disable();
    wait_until("the channel map again", Duration::from_secs(4), || {
        r.joy.live().roles == [2, 1, 0, 3]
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
    let mut fed = Instant::now();
    while r.gcs.telemetry().alt_rel < 2.0 {
        assert!(t.elapsed() < Duration::from_secs(8), "climb");
        // A busy machine can hold this test up for so long that the sticks
        // rightly count as let go: take them again, and only then.
        if fed.elapsed() > Duration::from_millis(400) {
            r.joy.set_virtual(Some([0.0; 4]));
            sleep(Duration::from_millis(100));
            if r.joy.status().stopped == Some(StopReason::DeviceLost) {
                r.joy
                    .enable_device(mavcraft_joystick::VIRTUAL_KEY, true)
                    .unwrap();
            }
        }
        r.joy.set_virtual(Some([0.0, 1.0, 0.0, 0.0]));
        fed = Instant::now();
        sleep(Duration::from_millis(50));
    }
    // Stop feeding (window hidden or frozen): treated as unplugged.
    wait_until("virtual dropped", Duration::from_secs(2), || {
        r.joy.status().stopped == Some(StopReason::DeviceLost)
    });
    r.joy.shutdown();
}

/// Android has no joystick support (gilrs says so): its on-screen sticks fly
/// all the same, at the same rate.
#[test]
fn on_screen_sticks_need_no_joystick_support() {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: 14716,
    })
    .unwrap();
    let _sim = Sim::start("udpout:127.0.0.1:14716").unwrap();
    wait_until("vehicle type", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    let joy = Joystick::with_backend(
        gcs.clone(),
        None,
        Arc::new(|_| {}),
        Box::new(|| Err("Gilrs does not support current platform.".into())),
    );
    wait_until("the error", Duration::from_secs(2), || {
        joy.status().error.is_some()
    });
    assert!(matches!(joy.enable(false), Err(JoyError::NoBackend(_))));

    joy.set_virtual(Some([0.0; 4]));
    joy.enable_device(mavcraft_joystick::VIRTUAL_KEY, false)
        .unwrap();
    assert!(joy.status().enabled);
    // Right stick: roll reaches the vehicle.
    wait_until("roll", Duration::from_secs(4), || {
        joy.set_virtual(Some([0.0, 0.0, 1.0, 0.0]));
        gcs.telemetry().rc[0] > 1800
    });
    // Read and sent at the profile's rate, not at the slow idle one (10 Hz).
    let mut p = joy.profile(mavcraft_joystick::VIRTUAL_KEY);
    p.rate_hz = 50;
    joy.set_profile(mavcraft_joystick::VIRTUAL_KEY, p);
    let (mut reads, mut last) = (0, f32::NAN);
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(1) {
        joy.set_virtual(Some([0.0, 0.0, t.elapsed().as_secs_f32(), 0.0]));
        sleep(Duration::from_millis(5));
        let now = joy.live().axes[2].value;
        reads += usize::from(now != last);
        last = now;
    }
    assert!(reads > 18, "{reads} reads in a second");
    // Not fed any more: let go.
    wait_until("dropped", Duration::from_secs(2), || {
        joy.status().stopped == Some(StopReason::DeviceLost)
    });
    joy.shutdown();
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

/// Two simulators on their own links, and the joystick driving vehicle 1.
fn two_vehicles(port: u16) -> (Gcs, Joystick, FakeDevices, [Sim; 2]) {
    use mavcraft_sim::{fleet_home, SimOptions};
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.pair_trusted(&[1, 2]);
    let udp = |port: u16| LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    };
    gcs.connect(&udp(port)).unwrap();
    gcs.add_link(&udp(port + 1)).unwrap();
    let sim = |port: u16, sysid: u8| {
        Sim::start_with(
            &format!("udpout:127.0.0.1:{port}"),
            SimOptions {
                sysid,
                home: fleet_home(sysid as usize - 1),
                px4: false,
                ..Default::default()
            },
        )
        .unwrap()
    };
    let sims = [sim(port, 1), sim(port + 1, 2)];
    wait_until("two vehicles", Duration::from_secs(5), || {
        gcs.fleet().len() == 2
    });
    gcs.set_active(1).unwrap();
    wait_until("vehicle 1 type", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    channel_map(&gcs);
    let dev = FakeDevices::default();
    pad(&dev);
    let joy = Joystick::with_backend(gcs.clone(), None, Arc::new(|_| {}), dev.factory(false));
    joy.select(Some("pad".into()));
    let mut p = joy.profile("pad");
    for (ch, axis) in ["a0", "a1", "a2", "a3"].into_iter().enumerate() {
        p.channels[ch].source = Source::Axis { input: axis.into() };
    }
    // Channel 6 too: the simulator's own sticks wander, its channel 6 rests
    // at 1000, so anything else there came from the joystick.
    p.channels[5].source = Source::Axis { input: "a0".into() };
    joy.set_profile("pad", p);
    wait_until("device", Duration::from_secs(2), || joy.status().connected);
    joy.enable(false).unwrap();
    assert_eq!(joy.status().vehicle, Some(1));
    (gcs, joy, dev, sims)
}

/// The joystick follows the active vehicle.
#[test]
fn follows_the_active_vehicle_safely() {
    use mavcraft_core::fleet::FleetAction;
    let (gcs, joy, dev, _sims) = two_vehicles(14691);

    // Vehicle 2 is armed: moving to it waits for a confirmation, and its
    // sticks stay untouched meanwhile.
    gcs.fleet_run(FleetAction::Arm, vec![2]).unwrap();
    wait_until("vehicle 2 armed", Duration::from_secs(10), || {
        gcs.fleet().iter().any(|v| v.sysid == 2 && v.armed)
    });
    dev.set("pad", "a0", 1.0);
    gcs.set_active(2).unwrap();
    wait_until("waits for confirmation", Duration::from_secs(2), || {
        joy.status().waiting == Some(JoyError::ArmedNeedsConfirm)
    });
    let st = joy.status();
    assert!(st.enabled, "stays on, never stops");
    assert_eq!(st.vehicle, Some(2));
    sleep(Duration::from_millis(500));
    let rc = gcs.telemetry().rc;
    assert_eq!(rc[5], 1000, "nothing sent before confirming: {rc:?}");
    // A confirmation for another vehicle is refused.
    assert_eq!(joy.take_over(1), Err(JoyError::VehicleMoved));
    joy.take_over(2).unwrap();
    // Confirmed, but the roll stick is still pushed: waits for centre.
    wait_until("waits for centred sticks", Duration::from_secs(2), || {
        joy.status().waiting == Some(JoyError::SticksOff)
    });
    dev.set("pad", "a0", 0.0);
    wait_until("drives vehicle 2", Duration::from_secs(2), || {
        joy.status().waiting.is_none()
    });
    dev.set("pad", "a0", 1.0);
    wait_until(
        "the joystick reaches vehicle 2",
        Duration::from_secs(5),
        || gcs.telemetry().rc[5] > 1800,
    );
    dev.set("pad", "a0", 0.0);

    // Back to the disarmed vehicle 1: no confirmation needed.
    gcs.set_active(1).unwrap();
    wait_until("drives vehicle 1", Duration::from_secs(2), || {
        let s = joy.status();
        s.vehicle == Some(1) && s.waiting.is_none()
    });
    // And to vehicle 2 again: it was flown with the joystick and is still
    // armed, so no new confirmation.
    gcs.set_active(2).unwrap();
    wait_until("drives vehicle 2 again", Duration::from_secs(2), || {
        let s = joy.status();
        s.vehicle == Some(2) && s.waiting.is_none()
    });
    assert!(joy.status().enabled);

    // Closing the driven vehicle's link makes vehicle 1 active on its own:
    // that is not the user's choice, so the joystick stops.
    let link = gcs.fleet().into_iter().find(|v| v.sysid == 2).unwrap().link;
    gcs.remove_link(&link).unwrap();
    wait_until("link lost", Duration::from_secs(3), || {
        joy.status().stopped == Some(StopReason::LinkLost)
    });
    assert_eq!(gcs.target().0, 1);
    joy.shutdown();
}

/// Closing the link of another vehicle, the first one opened, is nothing to
/// the vehicle being flown: the joystick goes on.
#[test]
fn closing_another_vehicles_link_leaves_the_joystick_on() {
    let (gcs, joy, dev, _sims) = two_vehicles(14711);
    gcs.set_active(2).unwrap();
    wait_until("drives vehicle 2", Duration::from_secs(5), || {
        let s = joy.status();
        s.vehicle == Some(2) && s.waiting.is_none()
    });
    let fleet = gcs.fleet();
    let first = fleet.iter().find(|v| v.sysid == 1).unwrap().link.clone();
    assert_eq!(gcs.link_url().as_ref(), Some(&first));
    gcs.remove_link(&first).unwrap();
    sleep(Duration::from_millis(500));
    let st = joy.status();
    assert!(st.enabled, "stopped: {:?}", st.stopped);
    dev.set("pad", "a0", 1.0);
    wait_until("the sticks still work", Duration::from_secs(5), || {
        gcs.telemetry().rc[5] > 1800
    });
    joy.shutdown();
}

/// The link of the vehicle being flown fails (cable pulled, vehicle restarted)
/// while another one stays open: the joystick stops, and doesn't go on by
/// itself once the link is back.
#[test]
fn a_failed_link_stops_the_joystick() {
    use mavcraft_sim::SimOptions;
    let (gcs, joy, _dev, _sims) = two_vehicles(14713);
    let start = || {
        std::thread::spawn(|| {
            let o = SimOptions {
                sysid: 3,
                ..Default::default()
            };
            Sim::start_with("tcpin:127.0.0.1:14715", o).unwrap()
        })
    };
    let third = start();
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 14715,
    };
    gcs.pair_trusted(&[1, 2, 3]);
    wait_until("vehicle 3's link", Duration::from_secs(5), || {
        gcs.add_link(&tcp).is_ok()
    });
    wait_until("vehicle 3", Duration::from_secs(5), || {
        gcs.fleet().len() == 3
    });
    gcs.set_active(3).unwrap();
    wait_until("drives vehicle 3", Duration::from_secs(5), || {
        let s = joy.status();
        s.vehicle == Some(3) && s.waiting.is_none()
    });
    drop(third.join().unwrap());
    wait_until("link lost", Duration::from_secs(5), || {
        joy.status().stopped == Some(StopReason::LinkLost)
    });
    assert_eq!(gcs.target().0, 3, "still the one in use");
    let back = start();
    wait_until("the link is back", Duration::from_secs(15), || {
        gcs.link_is_open(&tcp.to_url())
    });
    sleep(Duration::from_millis(300));
    assert!(!joy.status().enabled);
    joy.shutdown();
    drop(back.join().unwrap());
}

/// A button for AUTO or Start mission on a disarmed copter isn't sent (AUTO
/// would leave it unable to arm); the app gets `not_armed` and asks to arm.
#[test]
fn disarmed_mission_buttons_ask_to_arm_first() {
    let r = setup(14696, false);
    let mut p = r.joy.profile("pad");
    p.buttons[0].action = Action::Mode {
        mode: "AUTO".into(),
    };
    r.joy.set_profile("pad", p);
    r.joy.enable(false).unwrap();
    let before = r.gcs.telemetry().mode.clone();
    r.dev.set("pad", "b0", 1.0);
    wait_until("not_armed event", Duration::from_secs(5), || {
        r.events.lock().unwrap().iter().any(|e| {
            matches!(
                e,
                JoyEvent::Action {
                    action: Action::Mode { .. },
                    ok: false,
                    code: Some(c),
                    ..
                } if c == "not_armed"
            )
        })
    });
    r.dev.set("pad", "b0", 0.0);
    sleep(Duration::from_millis(500));
    assert_eq!(r.gcs.telemetry().mode, before, "mode left alone");
    assert!(!r.gcs.telemetry().armed);
    r.joy.shutdown();
}

/// "If unplugged, switch to" is for the vehicle flown with the joystick, not
/// for one that became active and that the joystick only waits to drive.
#[test]
fn unplugging_leaves_a_vehicle_it_does_not_drive_alone() {
    use mavcraft_core::fleet::FleetAction;
    let (gcs, joy, dev, _sims) = two_vehicles(14698);
    let mut p = joy.profile("pad");
    p.loss_mode = "RTL".into();
    joy.set_profile("pad", p);
    let mode = |id: u8| {
        let v = gcs.fleet().into_iter().find(|v| v.sysid == id);
        v.map(|v| v.mode).unwrap_or_default()
    };
    let loiter = FleetAction::Mode {
        mode: "LOITER".into(),
    };
    gcs.fleet_run(loiter, vec![1, 2]).unwrap();
    gcs.fleet_run(FleetAction::Arm, vec![2]).unwrap();
    wait_until("vehicle 2 armed", Duration::from_secs(10), || {
        gcs.fleet().iter().any(|v| v.sysid == 2 && v.armed) && mode(2) == "LOITER"
    });

    gcs.set_active(2).unwrap();
    wait_until("waits for confirmation", Duration::from_secs(2), || {
        joy.status().waiting == Some(JoyError::ArmedNeedsConfirm)
    });
    dev.unplug("pad");
    wait_until("stops", Duration::from_secs(2), || {
        joy.status().stopped == Some(StopReason::DeviceLost)
    });
    sleep(Duration::from_millis(1500));
    assert_eq!(mode(2), "LOITER");

    // The one it does drive switches.
    pad(&dev);
    wait_until("plugged in again", Duration::from_secs(2), || {
        joy.status().connected
    });
    joy.enable(true).unwrap();
    dev.unplug("pad");
    wait_until("vehicle 2 returns", Duration::from_secs(3), || {
        mode(2) == "RTL"
    });
    joy.shutdown();
}

/// A servo button held down (a sprayer, a winch) lets go when the joystick
/// stops or moves to another vehicle, on the vehicle it was pressed for.
#[test]
fn a_held_servo_lets_go_when_the_joystick_leaves() {
    use mavcraft_core::fleet::FleetAction;
    let (gcs, joy, dev, _sims) = two_vehicles(14700);
    let mut p = joy.profile("pad");
    p.buttons = vec![ButtonBinding {
        input: "b0".into(),
        action: Action::ServoHold {
            servo: 9,
            pwm: 1900,
            release_pwm: 1100,
        },
        hold_ms: 0,
    }];
    joy.set_profile("pad", p);
    let servo9 = |pwm: u16| {
        wait_until(&format!("servo 9 at {pwm}"), Duration::from_secs(3), || {
            gcs.telemetry().servo[8] == pwm
        })
    };

    dev.set("pad", "b0", 1.0);
    servo9(1900);
    joy.disable();
    servo9(1100);

    dev.set("pad", "b0", 0.0);
    sleep(Duration::from_millis(200));
    joy.enable(false).unwrap();
    dev.set("pad", "b0", 1.0);
    servo9(1900);
    dev.unplug("pad");
    servo9(1100);
    pad(&dev);
    wait_until("plugged in again", Duration::from_secs(2), || {
        joy.status().connected
    });

    dev.set("pad", "b0", 0.0);
    sleep(Duration::from_millis(200));
    joy.enable(false).unwrap();
    dev.set("pad", "b0", 1.0);
    servo9(1900);
    gcs.fleet_run(FleetAction::Arm, vec![2]).unwrap();
    wait_until("vehicle 2 armed", Duration::from_secs(10), || {
        gcs.fleet().iter().any(|v| v.sysid == 2 && v.armed)
    });
    gcs.set_active(2).unwrap();
    wait_until("waits", Duration::from_secs(2), || {
        joy.status().waiting.is_some()
    });
    sleep(Duration::from_millis(300));
    gcs.set_active(1).unwrap();
    servo9(1100);
    joy.shutdown();
}
