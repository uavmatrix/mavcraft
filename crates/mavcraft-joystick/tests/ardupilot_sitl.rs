//! A joystick flying real ArduCopter SITL through RC override: the copter
//! must climb and move the way the sticks say, report the overridden
//! channels, and get its own radio back when the joystick goes away.
//!
//! And a rover, whose throttle stick centres on the vehicle's own trim.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm), or `ARDUPILOT_SITL_ROVER` at an
//! `ardurover` one (and `ARDUPILOT_DEFAULTS` at the directory of rover.parm);
//! otherwise it skips. CI runs it in `.github/workflows/sitl.yml`.

use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{geo, CoreEvent, Gcs, LinkConfig};
use mavcraft_joystick::input::{FakeDevices, RawDevice, RawInput};
use mavcraft_joystick::profile::{Action, ButtonBinding, OutputMode, Source};
use mavcraft_joystick::{JoyError, Joystick, StopReason};

// Instances 3 and 4 (TCP 5790, 5800): never collide with the core's SITL tests.
const COPTER: u16 = 3;
const ROVER: u16 = 4;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Sitl {
    child: Child,
    dir: std::path::PathBuf,
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn input(id: &str) -> RawInput {
    RawInput {
        id: id.into(),
        label: String::new(),
        value: 0.0,
    }
}

/// Start an ArduPilot SITL and connect: parameters, home and position are in.
fn connect(bin: &str, model: &str, params: Option<&str>, instance: u16) -> (Sitl, Gcs) {
    let dir = std::env::temp_dir().join(format!(
        "mavcraft-sitl-joy-{instance}-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(bin);
    c.current_dir(&dir)
        .args(["--model", model, "--speedup", "1", "-w"])
        .arg(format!("-I{instance}"))
        .args(["--home", "-35.363261,149.165230,584,353"])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(p) = params {
        c.args(["--defaults", p]);
    }
    let sitl = Sitl {
        child: c.spawn().expect("start ArduPilot SITL"),
        dir,
    };

    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
            *l.lock().unwrap() = true;
        }
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760 + 10 * instance,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    // The joystick scales to the vehicle's own radio calibration.
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    (sitl, gcs)
}

/// A gamepad, mode 2: a0 roll, a1 pitch (stick up = +1, reversed), a2
/// throttle, a3 yaw; and two buttons.
fn gamepad(gcs: &Gcs, dir: &std::path::Path) -> (FakeDevices, Joystick) {
    let dev = FakeDevices::default();
    dev.plug(RawDevice {
        key: "pad".into(),
        name: "Test Pad".into(),
        axes: (0..4).map(|i| input(&format!("a{i}"))).collect(),
        buttons: vec![input("b0"), input("b1")],
        gamepad: None,
        needs_focus: false,
    });
    let joy = Joystick::with_backend(
        gcs.clone(),
        Some(dir.join("joystick.json")),
        Arc::new(|_| {}),
        dev.factory(false),
    );
    joy.select(Some("pad".into()));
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
    joy.set_profile("pad", p);
    wait_until("device", Duration::from_secs(2), || joy.status().connected);
    (dev, joy)
}

#[test]
fn joystick_flies_ardupilot_copter_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_PARAMS").ok();
    let (sitl, gcs) = connect(&bin, "+", params.as_deref(), COPTER);
    let (dev, joy) = gamepad(&gcs, &sitl.dir);
    let mut p = joy.profile("pad");
    // Channel 9: a button that latches high.
    p.channels[8].source = Source::Buttons {
        up: Some("b0".into()),
        down: None,
        latch: true,
    };
    p.buttons = vec![ButtonBinding {
        input: "b1".into(),
        action: Action::RelayToggle { relay: 0 },
        hold_ms: 0,
    }];
    joy.set_profile("pad", p);
    wait_until("device", Duration::from_secs(2), || joy.status().connected);

    // Arm in LOITER (throttle low), then take over the armed copter.
    gcs.set_mode("LOITER").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(
            t0.elapsed() < Duration::from_secs(120),
            "never armed: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sleep(Duration::from_secs(2));
    }
    wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
    assert_eq!(joy.enable(false), Err(JoyError::ArmedNeedsConfirm));
    joy.enable(true).unwrap();
    assert_eq!(joy.status().output, Some(OutputMode::RcOverride));

    // Throttle up: the copter takes off and climbs.
    dev.set("pad", "a2", 1.0);
    wait_until("climb to 5 m", Duration::from_secs(30), || {
        gcs.telemetry().alt_rel > 5.0
    });
    assert!(
        gcs.telemetry().rc[2] > 1700,
        "throttle channel high, got {}",
        gcs.telemetry().rc[2]
    );

    // The radio's roll centre isn't the middle of its range. (Set in the
    // air: SITL's own radio sends 1500, off this centre, and couldn't arm.)
    gcs.set_param("RC1_TRIM", 1550.0).unwrap();
    wait_until("RC1_TRIM", Duration::from_secs(10), || {
        gcs.param("RC1_TRIM") == Some(1550.0)
    });
    sleep(Duration::from_millis(1500));

    // Throttle to the middle and the pitch stick forward: it flies forward.
    dev.set("pad", "a2", 0.0);
    dev.set("pad", "a1", 1.0);
    wait_until("forward", Duration::from_secs(15), || {
        gcs.telemetry().groundspeed > 3.0
    });
    let rc = gcs.telemetry().rc;
    assert!(rc[1] < 1200, "pitch channel low (forward), got {}", rc[1]);
    dev.set("pad", "a1", 0.0);

    // Hands off: roll sits at the vehicle's own centre, so it stands still.
    wait_until("roll at its trim", Duration::from_secs(3), || {
        gcs.telemetry().rc[0] == 1550
    });
    wait_until("standing still", Duration::from_secs(20), || {
        gcs.telemetry().groundspeed < 0.2
    });

    dev.set("pad", "b0", 1.0);
    wait_until("channel 9 high", Duration::from_secs(3), || {
        gcs.telemetry().rc[8] > 1800
    });

    // A relay switched on some other way: the first press switches it off.
    // Nothing here asks for RELAY_STATUS but connecting.
    let relay = || {
        let t = gcs.telemetry();
        (t.relay_present & 1 != 0).then_some(t.relay_on & 1 != 0)
    };
    wait_until("relay state", Duration::from_secs(5), || relay().is_some());
    gcs.set_relay(0, true).unwrap();
    wait_until("relay on", Duration::from_secs(3), || relay() == Some(true));
    dev.set("pad", "b1", 1.0);
    wait_until("relay toggled off", Duration::from_secs(3), || {
        relay() == Some(false)
    });
    dev.set("pad", "b1", 0.0);

    // Unplugged: the joystick stops and hands the channels back to the
    // copter's own radio (SITL's, pitch centred).
    dev.unplug("pad");
    wait_until("device lost", Duration::from_secs(3), || {
        joy.status().stopped == Some(StopReason::DeviceLost)
    });
    // Sooner than RC_OVERRIDE_TIME (3 s) would drop it.
    wait_until("channel 9 let go", Duration::from_millis(2000), || {
        gcs.telemetry().rc[8] < 1800
    });
    wait_until("pitch back to the radio", Duration::from_secs(5), || {
        (1400..=1600).contains(&gcs.telemetry().rc[1])
    });
    joy.shutdown();

    gcs.land().unwrap();
    wait_until("landed and disarmed", Duration::from_secs(120), || {
        !gcs.telemetry().armed
    });
    gcs.disconnect();
}

#[test]
fn joystick_drives_ardupilot_rover_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL_ROVER") else {
        eprintln!("ARDUPILOT_SITL_ROVER not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_DEFAULTS")
        .ok()
        .map(|d| format!("{d}/rover.parm"));
    let (sitl, gcs) = connect(&bin, "rover", params.as_deref(), ROVER);
    let (dev, joy) = gamepad(&gcs, &sitl.dir);
    let speed = || gcs.telemetry().groundspeed;
    let heading = || gcs.telemetry().heading;

    gcs.set_mode("MANUAL").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed");
        sleep(Duration::from_secs(2));
    }
    wait_until("armed", Duration::from_secs(5), || gcs.telemetry().armed);
    // This radio's throttle doesn't rest in the middle of its range.
    gcs.set_param("RC3_TRIM", 1400.0).unwrap();
    wait_until("RC3_TRIM", Duration::from_secs(10), || {
        gcs.param("RC3_TRIM") == Some(1400.0)
    });
    sleep(Duration::from_millis(1500));

    // Hands off: it stands still.
    joy.enable(true).unwrap();
    wait_until("throttle at its trim", Duration::from_secs(3), || {
        gcs.telemetry().rc[2] == 1400
    });
    wait_until("standing still", Duration::from_secs(20), || speed() < 0.1);
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(5) {
        assert!(speed() < 0.2, "drives off at {} m/s", speed());
        sleep(Duration::from_millis(200));
    }

    // Forward, a turn to the right, hands off, and backwards.
    dev.set("pad", "a2", 0.5);
    wait_until("forward", Duration::from_secs(15), || speed() > 2.0);
    let from = heading();
    dev.set("pad", "a0", 0.5);
    wait_until("a right turn", Duration::from_secs(15), || {
        (45.0..180.0).contains(&(heading() - from).rem_euclid(360.0))
    });
    dev.set("pad", "a0", 0.0);
    dev.set("pad", "a2", 0.0);
    wait_until("stopped", Duration::from_secs(30), || speed() < 0.2);
    let (lat, lon, nose) = {
        let t = gcs.telemetry();
        (t.lat, t.lon, t.heading)
    };
    dev.set("pad", "a2", -0.5);
    wait_until("driving", Duration::from_secs(15), || speed() > 1.0);
    sleep(Duration::from_secs(2));
    let t = gcs.telemetry();
    let way = geo::bearing(lat, lon, t.lat, t.lon) as f32;
    let off = (way - nose).rem_euclid(360.0);
    assert!(
        (135.0..225.0).contains(&off),
        "backwards, went {off}° off its nose"
    );
    dev.set("pad", "a2", 0.0);
    wait_until("stopped", Duration::from_secs(30), || speed() < 0.2);
    joy.shutdown();
    gcs.arm(false, false).unwrap();
    gcs.disconnect();
}
