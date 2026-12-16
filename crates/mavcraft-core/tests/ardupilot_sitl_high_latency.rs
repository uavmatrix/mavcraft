//! A satellite (high latency) link next to the main link, against real
//! ArduCopter SITL. SERIAL1 runs MAVLink High Latency (protocol 43): it sends
//! nothing until high latency mode is switched on, then one HIGH_LATENCY2
//! every 5 s. The main link goes through a proxy here, so the test can cut
//! it the way a radio going out of range does (the socket stays open, no
//! bytes arrive). Then the map must keep moving from the satellite link, and
//! RTL sent over it must take effect. When the main link is back, high
//! latency mode is switched off again.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (and `ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, sleep};
use std::time::{Duration, Instant};

use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Instance 16 (TCP 5920 main, 5922 satellite): apart from the other SITL tests.
const INSTANCE: u16 = 16;
const HOME: (f64, f64) = (59.9118, 10.7509);

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(200));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

struct Sitl {
    child: Child,
    dir: PathBuf,
}

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Forwards TCP both ways between the GCS and SITL's SERIAL0. While `cut`,
/// bytes are read and dropped: the link is silent but stays open, so SITL
/// never sees its client go (it can hang on reboot without one).
fn proxy(sitl_port: u16, cut: Arc<AtomicBool>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        let sitl = loop {
            match TcpStream::connect(("127.0.0.1", sitl_port)) {
                Ok(s) => break s,
                Err(_) => sleep(Duration::from_millis(200)),
            }
        };
        let (gcs, _) = listener.accept().unwrap();
        let pipe = |mut from: TcpStream, mut to: TcpStream, cut: Arc<AtomicBool>| {
            thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while let Ok(n) = from.read(&mut buf) {
                    if n == 0 {
                        return;
                    }
                    if !cut.load(Ordering::SeqCst) && to.write_all(&buf[..n]).is_err() {
                        return;
                    }
                }
            });
        };
        pipe(
            sitl.try_clone().unwrap(),
            gcs.try_clone().unwrap(),
            cut.clone(),
        );
        pipe(gcs, sitl, cut);
    });
    port
}

#[test]
fn ardupilot_high_latency_link_takes_over() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-hl-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // SERIAL1 is the satellite modem: High Latency protocol, no streams.
    let hl = dir.join("hl.parm");
    std::fs::write(
        &hl,
        "SERIAL1_PROTOCOL 43\nSR1_RAW_SENS 0\nSR1_EXT_STAT 0\nSR1_RC_CHAN 0\nSR1_RAW_CTRL 0\n\
         SR1_POSITION 0\nSR1_EXTRA1 0\nSR1_EXTRA2 0\nSR1_EXTRA3 0\nSR1_PARAMS 0\nSR1_ADSB 0\n",
    )
    .unwrap();
    let mut defaults = vec![hl.display().to_string()];
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        defaults.insert(0, p);
    }
    let child = Command::new(&bin)
        .current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .args(["--home", &format!("{},{},100,0", HOME.0, HOME.1)])
        .args(["--defaults", &defaults.join(",")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start arducopter SITL");
    let _sitl = Sitl { child, dir };

    let events: Arc<Mutex<Vec<String>>> = Arc::default();
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::StatusText(t) = e {
            ev.lock().unwrap().push(t.text);
        }
    }));
    let sat = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: 5762 + 10 * INSTANCE,
    };
    let sat_url = sat.to_url();
    gcs.set_high_latency(&sat_url, true);

    let cut = Arc::new(AtomicBool::new(false));
    let main = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: proxy(5760 + 10 * INSTANCE, cut.clone()),
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&main).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(30), || gcs.target().0 == 1);
    wait_until("satellite link open", Duration::from_secs(30), || {
        gcs.add_link(&sat).is_ok()
    });
    wait_until("home and position", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });

    // The main link works: the modem stays quiet, nothing but commands may
    // go out on it (no GCS heartbeat, no stream requests).
    sleep(Duration::from_secs(8));
    let l = &gcs.high_latency_links()[0];
    assert_eq!(l.url, sat_url);
    assert!(l.open);
    assert_eq!(
        l.rx_bytes, 0,
        "the vehicle sends nothing while its main link is fine"
    );
    assert_eq!(l.tx_bytes, 0, "nothing sent on the satellite link: {l:?}");
    assert!(l.held > 0, "heartbeats were kept off it");
    assert!(!gcs.telemetry().high_latency);

    // A mission that flies 500 m north and back.
    let t = gcs.telemetry();
    let mut items = vec![
        MissionItem {
            frame: FRAME_GLOBAL,
            ..MissionItem::waypoint(0, t.home_lat, t.home_lon, 0.0)
        },
        MissionItem {
            command: cmd::NAV_TAKEOFF,
            ..MissionItem::waypoint(1, 0.0, 0.0, 30.0)
        },
        MissionItem::waypoint(2, t.home_lat + 0.0045, t.home_lon, 30.0),
        MissionItem::waypoint(3, t.home_lat, t.home_lon, 30.0),
    ];
    mavcraft_core::mission::renumber(&mut items);
    gcs.mission_upload(&items).unwrap();
    gcs.set_mode("GUIDED").unwrap();
    let t0 = Instant::now();
    while gcs.arm(true, false).is_err() {
        assert!(t0.elapsed() < Duration::from_secs(120), "never armed");
        sleep(Duration::from_secs(2));
    }
    // A copter on the ground won't start AUTO without throttle: take off first.
    gcs.takeoff(30.0).unwrap();
    wait_until("climb to 20 m", Duration::from_secs(60), || {
        gcs.telemetry().alt_rel > 20.0
    });
    gcs.start_mission().unwrap();
    wait_until("flying north", Duration::from_secs(90), || {
        let t = gcs.telemetry();
        t.alt_rel > 20.0 && t.lat > HOME.0 + 0.0003
    });

    // The radio goes out of range.
    cut.store(true, Ordering::SeqCst);
    let lost = Instant::now();
    wait_until(
        "vehicle on the satellite link",
        Duration::from_secs(60),
        || gcs.telemetry().high_latency,
    );
    eprintln!("on the satellite link after {:?}", lost.elapsed());
    // The map keeps moving: a new position at least every few seconds.
    let mut last = gcs.telemetry().lat;
    let mut moves = 0;
    let t0 = Instant::now();
    while moves < 3 {
        assert!(
            t0.elapsed() < Duration::from_secs(30),
            "the position stopped over satellite"
        );
        sleep(Duration::from_millis(500));
        let t = gcs.telemetry();
        assert!(t.high_latency);
        assert_eq!(t.mode, "AUTO");
        assert!(t.armed, "armed comes with HIGH_LATENCY2 on ArduPilot");
        if (t.lat - last).abs() > 1e-6 {
            moves += 1;
            last = t.lat;
        }
    }
    let fleet = gcs.fleet();
    assert!(fleet[0].high_latency);
    assert_eq!(format!("{:?}", fleet[0].health), "Ok");
    // Parameters and missions don't go over the satellite link.
    assert!(matches!(
        gcs.mission_download(),
        Err(mavcraft_core::Error::HighLatency)
    ));

    // Return over the satellite link: the vehicle turns home.
    gcs.set_mode("RTL").unwrap();
    assert_eq!(gcs.telemetry().mode, "RTL");
    let l = gcs
        .high_latency_links()
        .into_iter()
        .find(|l| l.url == sat_url)
        .unwrap();
    assert!(l.active && l.rx_bytes > 0 && l.tx_bytes > 0, "{l:?}");
    eprintln!(
        "satellite traffic: {} B in, {} B out, {} kept off",
        l.rx_bytes, l.tx_bytes, l.held
    );

    // The radio is back: off the satellite link, high latency mode ends.
    cut.store(false, Ordering::SeqCst);
    wait_until("back on the main link", Duration::from_secs(20), || {
        !gcs.telemetry().high_latency
    });
    wait_until("high latency mode off", Duration::from_secs(20), || {
        events
            .lock()
            .unwrap()
            .iter()
            .any(|t| t.contains("High Latency disabled"))
    });
    let t = gcs.telemetry();
    assert_eq!(t.mode, "RTL");
    assert!(t.armed);
}
