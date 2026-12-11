//! ArduSub against real ArduSub SITL (vectored frame): the sub's own
//! readouts (depth, water, lights, camera tilt, pilot gain), the screen
//! buttons that press its joystick-button functions (lights brighter and
//! dimmer, gain up and down, mapping free buttons for the rest), Depth hold
//! holding a depth with the target the UI draws, the camera tilt through the
//! gimbal, and a leak probe getting wet: the leak alarm comes on, and the
//! alarm's Surface now either surfaces the sub or says why it can't.
//!
//! Runs only when `ARDUPILOT_SITL_SUB` (an `ardusub` binary, `./waf sub`)
//! and `ARDUPILOT_SUB_PARAMS` (ArduPilot's `default_params/sub.parm`) are
//! set, otherwise it skips. CI sets them in `.github/workflows/sitl.yml`.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::sub::{neutral_manual_control, SubButton};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

/// Lights 1 and 2 on outputs 9 and 10, and a digital leak probe on GPIO pin
/// 5 that reads low when dry (SIM_PIN_MASK makes it wet), leak failsafe
/// warning only.
const EXTRA: &str = "\
SERVO9_FUNCTION 181
SERVO10_FUNCTION 182
LEAK1_PIN 5
LEAK1_TYPE 1
LEAK1_LOGIC 0
FS_LEAK_ENABLE 1
SIM_PIN_MASK 0
";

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
    dir: PathBuf,
}

impl Sitl {
    fn start(bin: &Path, params: &str) -> Sitl {
        let dir = std::env::temp_dir().join(format!("mavcraft-sitl-sub-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let extra = dir.join("extra.parm");
        std::fs::write(&extra, EXTRA).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "vectored", "--speedup", "1", "-w", "-I0"])
            .args(["--home", "33.810313,-118.393867,0,185"])
            .args(["--defaults", &format!("{params},{}", extra.display())])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("start SITL");
        Sitl { child, dir }
    }
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn connect() -> Gcs {
    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if matches!(e, CoreEvent::ParamsLoaded { .. }) {
            *l.lock().unwrap() = true;
        }
    }));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5760,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    gcs
}

/// Stick input the way a joystick sends it, for `d`: `z` 0..1000 (500 is
/// neutral throttle, lower dives).
fn sticks(gcs: &Gcs, z: i16, d: Duration) {
    let t = Instant::now();
    while t.elapsed() < d {
        let mut m = neutral_manual_control(1, 0);
        if let mavcraft_core::mavlink::dialects::ardupilotmega::MavMessage::MANUAL_CONTROL(c) =
            &mut m
        {
            c.z = z;
        }
        gcs.send(&m).unwrap();
        sleep(Duration::from_millis(50));
    }
}

#[test]
fn ardupilot_sub_sitl() {
    let (Ok(bin), Ok(params)) = (
        std::env::var("ARDUPILOT_SITL_SUB"),
        std::env::var("ARDUPILOT_SUB_PARAMS"),
    ) else {
        eprintln!("ARDUPILOT_SITL_SUB / ARDUPILOT_SUB_PARAMS not set: skipping");
        return;
    };
    let _sitl = Sitl::start(Path::new(&bin), &params);
    let gcs = connect();
    let k = gcs.vehicle_kind();
    assert_eq!(k.class, VehicleClass::Sub);
    let modes: Vec<_> = gcs.available_modes().iter().map(|m| m.name).collect();
    assert!(modes.contains(&"SURFTRAK"), "{modes:?}");

    // ArduSub's readouts arrive as the sub state.
    wait_until("sub info and water", Duration::from_secs(20), || {
        let s = gcs.telemetry().sub;
        s.has_info && s.has_water && s.has_depth && s.has_inside
    });
    let s0 = gcs.telemetry().sub;
    eprintln!("sub at start: {s0:?}");
    assert!(
        s0.water_pressure > 0.9 && s0.water_pressure < 1.2,
        "surface pressure {}",
        s0.water_pressure
    );

    // Screen buttons find ArduSub's own default mapping (lights 13/14, gain 11/12).
    let map = gcs.sub_button_map();
    eprintln!("buttons: {map:?}");
    assert!(map.contains(&(SubButton::Lights1Brighter, Some(14))));
    assert!(map.contains(&(SubButton::GainInc, Some(11))));

    // Lights brighter twice: the sub reports more light and output 9 rises.
    let lights = |g: &Gcs| g.telemetry().sub.lights1;
    let l0 = lights(&gcs);
    let pwm0 = gcs.telemetry().servo[8];
    assert_eq!(gcs.sub_button(SubButton::Lights1Brighter).unwrap(), 14);
    wait_until("lights 1 up", Duration::from_secs(5), || {
        lights(&gcs) > l0 + 0.05
    });
    gcs.sub_button(SubButton::Lights1Brighter).unwrap();
    let l2 = l0 + 2.0 / gcs.param("JS_LIGHTS_STEPS").unwrap_or(8.0) as f32;
    wait_until("lights 1 up twice", Duration::from_secs(5), || {
        (lights(&gcs) - l2).abs() < 0.03
    });
    wait_until("lights servo follows", Duration::from_secs(5), || {
        gcs.telemetry().servo[8] > pwm0 + 100
    });
    gcs.sub_button(SubButton::Lights1Dimmer).unwrap();
    wait_until("lights 1 down", Duration::from_secs(5), || {
        lights(&gcs) < l2 - 0.05
    });

    // Pilot gain up, then down again.
    let gain = |g: &Gcs| g.telemetry().sub.pilot_gain;
    let g0 = gain(&gcs);
    gcs.sub_button(SubButton::GainDec).unwrap();
    wait_until("gain down", Duration::from_secs(5), || {
        gain(&gcs) < g0 - 0.01
    });
    gcs.sub_button(SubButton::GainInc).unwrap();
    wait_until("gain back", Duration::from_secs(5), || {
        (gain(&gcs) - g0).abs() < 0.01
    });

    // Lights 2 has no button by default: mapping writes free high buttons,
    // and then it works too.
    assert!(gcs.sub_button(SubButton::Lights2Brighter).is_err());
    let plan = gcs.sub_map_buttons().unwrap();
    eprintln!("mapped: {plan:?}");
    assert!(
        plan.iter()
            .any(|(n, b)| *b == SubButton::Lights2Brighter && *n >= 16),
        "{plan:?}"
    );
    let pwm10 = gcs.telemetry().servo[9];
    gcs.sub_button(SubButton::Lights2Brighter).unwrap();
    wait_until("lights 2 servo up", Duration::from_secs(5), || {
        gcs.telemetry().servo[9] > pwm10 + 50
    });

    // Camera tilt through the gimbal: down 20°, the sub's CamTilt follows.
    {
        use mavcraft_core::payload::{PartRef, Search};
        gcs.payload_search();
        wait_until("payload search", Duration::from_secs(20), || {
            gcs.payload().search == Search::Done
        });
        let p = gcs.payload();
        eprintln!("payload: {p:?}");
        let g = p.gimbals.first().expect("the camera mount is found");
        let gr = PartRef {
            comp: g.comp,
            device: g.device,
        };
        let tilt = |g: &Gcs| {
            let s = g.telemetry().sub;
            s.has_cam_pitch.then_some(s.cam_pitch)
        };
        gcs.gimbal_point(gr, -20.0, 0.0, false, true).unwrap();
        wait_until("camera tilted down 20", Duration::from_secs(5), || {
            tilt(&gcs).is_some_and(|p| (p + 20.0).abs() < 2.0)
        });
        gcs.sub_button(SubButton::MountCenter).unwrap();
        wait_until("camera centred", Duration::from_secs(5), || {
            tilt(&gcs).is_some_and(|p| p.abs() < 2.0)
        });
    }

    // Dive in Depth hold, let go of the sticks: it holds, and the target
    // the depth tape draws is where it holds.
    gcs.set_mode("ALT_HOLD").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(
            t0.elapsed() < Duration::from_secs(60),
            "never armed: {:?}",
            gcs.status_messages()
                .iter()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
        );
        sticks(&gcs, 500, Duration::from_secs(1));
    }
    let t0 = Instant::now();
    while gcs.telemetry().sub.depth < 5.0 {
        assert!(
            t0.elapsed() < Duration::from_secs(60),
            "never dived: {:?}",
            gcs.telemetry().sub
        );
        sticks(&gcs, 150, Duration::from_millis(500));
    }
    sticks(&gcs, 500, Duration::from_secs(3));
    let held = gcs.telemetry().sub.depth;
    sticks(&gcs, 500, Duration::from_secs(8));
    let s = gcs.telemetry().sub;
    eprintln!("holding: {s:?}");
    assert!(
        (s.depth - held).abs() < 0.3,
        "depth hold: {held} then {}",
        s.depth
    );
    assert!(
        s.has_target && (s.target_depth - s.depth).abs() < 0.3,
        "{s:?}"
    );
    assert!(
        s.water_pressure > s0.water_pressure + 0.4,
        "deeper is more pressure: {s:?}"
    );

    // The Dive card's target −/+ (0.5 m a press): Depth hold goes to each
    // new depth and holds it. Shallower, because the simulated sea floor is
    // just under 7 m. (ArduSub limits how far its depth target may lead
    // the sub, about a metre, so the card moves it in steps.)
    let mut want = held;
    for _ in 0..2 {
        want -= 0.5;
        gcs.sub_set_depth(gcs.telemetry().sub.target_depth - 0.5)
            .unwrap();
        let t0 = Instant::now();
        loop {
            let s = gcs.telemetry().sub;
            if (s.depth - want).abs() < 0.2 && (s.target_depth - want).abs() < 0.2 {
                break;
            }
            assert!(
                t0.elapsed() < Duration::from_secs(20),
                "never reached {want} m: {s:?}"
            );
            sticks(&gcs, 500, Duration::from_millis(500));
        }
    }
    sticks(&gcs, 500, Duration::from_secs(4));
    let s = gcs.telemetry().sub;
    assert!((s.depth - want).abs() < 0.3, "holds {want} m: {}", s.depth);

    // A leak: the alarm comes on at once.
    assert!(!gcs.telemetry().sub.leak);
    gcs.set_param("SIM_PIN_MASK", 32.0).unwrap();
    let wet = Instant::now();
    while !gcs.telemetry().sub.leak {
        assert!(wet.elapsed() < Duration::from_secs(10), "no leak alarm");
        sticks(&gcs, 500, Duration::from_millis(200));
    }
    eprintln!("leak alarm after {:?}", wet.elapsed());
    // The banner's Surface now. ArduSub 4.5 enters SURFACE only with a
    // position estimate (no DVL here underwater), and then says why; with
    // one, the sub rises.
    match gcs.set_mode("SURFACE") {
        Ok(()) => {
            let d0 = gcs.telemetry().sub.depth;
            sticks(&gcs, 500, Duration::from_secs(5));
            let d1 = gcs.telemetry().sub.depth;
            assert!(d1 < d0 - 1.0, "rising: {d0} then {d1}");
        }
        Err(e) => {
            eprintln!("SURFACE refused: {e}");
            assert!(e.to_string().contains("requires position"), "{e}");
            // Rising on the sticks still works.
            let d0 = gcs.telemetry().sub.depth;
            sticks(&gcs, 900, Duration::from_secs(4));
            assert!(gcs.telemetry().sub.depth < d0 - 1.0, "rising");
        }
    }
    assert!(gcs.telemetry().sub.leak, "still leaking");
    gcs.set_param("SIM_PIN_MASK", 0.0).unwrap();
    let _ = gcs.arm(false, true);
}
