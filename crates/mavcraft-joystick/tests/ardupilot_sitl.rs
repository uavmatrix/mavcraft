//! A joystick flying real ArduCopter SITL through RC override: the copter
//! must climb and move the way the sticks say, report the overridden
//! channels, and get its own radio back when the joystick goes away.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips. CI runs it
//! in `.github/workflows/sitl.yml`.

use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_joystick::input::{FakeDevices, RawDevice, RawInput};
use mavcraft_joystick::profile::{OutputMode, Source};
use mavcraft_joystick::{JoyError, Joystick, StopReason};

// Instance 3 (TCP 5790): never collides with the core's SITL tests.
const INSTANCE: u16 = 3;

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

#[test]
fn joystick_flies_ardupilot_copter_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-joy-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(&bin);
    c.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", "-35.363261,149.165230,584,353"])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        c.args(["--defaults", &p]);
    }
    let _sitl = Sitl {
        child: c.spawn().expect("start arducopter SITL"),
        dir: dir.clone(),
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
        port: 5760 + 10 * INSTANCE,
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

    // A gamepad, mode 2: a0 roll, a1 pitch (stick up = +1, reversed),
    // a2 throttle, a3 yaw.
    let dev = FakeDevices::default();
    dev.plug(RawDevice {
        key: "pad".into(),
        name: "Test Pad".into(),
        axes: (0..4).map(|i| input(&format!("a{i}"))).collect(),
        buttons: vec![],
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

    // Throttle to the middle and the pitch stick forward: it flies forward.
    dev.set("pad", "a2", 0.0);
    dev.set("pad", "a1", 1.0);
    wait_until("forward", Duration::from_secs(15), || {
        gcs.telemetry().groundspeed > 3.0
    });
    let rc = gcs.telemetry().rc;
    assert!(rc[1] < 1200, "pitch channel low (forward), got {}", rc[1]);
    dev.set("pad", "a1", 0.0);

    // Unplugged: the joystick stops and hands the channels back to the
    // copter's own radio (SITL's, pitch centred).
    dev.unplug("pad");
    wait_until("device lost", Duration::from_secs(3), || {
        joy.status().stopped == Some(StopReason::DeviceLost)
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
