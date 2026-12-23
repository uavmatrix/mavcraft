//! Writing a plan to real ArduCopter SITL: what the Plan view's Write chip
//! relies on. A write gives back the vehicle's id for the plan, which it then
//! repeats in MISSION_CURRENT (so a plan replaced from elsewhere shows), and a
//! refused write names the result, the plan row and the vehicle's reason. A
//! small fence that ArduPilot erases right after storing it is written again.
//!
//! Runs only when `ARDUPILOT_SITL` points at an `arducopter` SITL binary
//! (`ARDUPILOT_PARAMS` at copter.parm); otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mission::{MissionItem, MissionType, FRAME_GLOBAL};
use mavcraft_core::{Error, Gcs, LinkConfig};

const PORT: u16 = 5760;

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

struct Sitl(Child);

impl Drop for Sitl {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn plan(lat: f64, lon: f64, n: usize) -> Vec<MissionItem> {
    let mut items = vec![MissionItem {
        frame: FRAME_GLOBAL,
        ..MissionItem::waypoint(0, lat, lon, 0.0)
    }];
    for i in 1..=n {
        items.push(MissionItem::waypoint(
            i as u16,
            lat + 0.0005 * i as f64,
            lon,
            20.0,
        ));
    }
    items
}

#[test]
fn ardupilot_sitl_mission_write() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-mw-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(PathBuf::from(bin));
    c.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-I0", "-w"])
        .args(["--home", "-35.363261,149.165230,584,353"])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(p) = std::env::var("ARDUPILOT_PARAMS") {
        c.args(["--defaults", &p]);
    }
    let _sitl = Sitl(c.spawn().expect("start arducopter SITL"));

    let gcs = Gcs::new(Arc::new(|_| {}));
    let tcp = LinkConfig::Tcp {
        host: "127.0.0.1".into(),
        port: PORT,
    };
    wait_until("TCP connect", Duration::from_secs(30), || {
        gcs.connect(&tcp).is_ok()
    });
    wait_until("vehicle", Duration::from_secs(20), || gcs.target().0 == 1);
    wait_until("home", Duration::from_secs(60), || gcs.telemetry().has_home);
    let t = gcs.telemetry();

    // A good plan: written, with the vehicle's id for it.
    let a = plan(t.home_lat, t.home_lon, 3);
    let w = gcs.mission_write(&a, MissionType::Mission).expect("write");
    assert_eq!(w.count, 4);
    println!("plan id after write: {:#x}", w.mission_id);
    sleep(Duration::from_secs(2));
    println!(
        "MISSION_CURRENT.mission_id: {:#x}",
        gcs.telemetry().mission_id
    );
    // The vehicle's item count (without home) follows the write: how a plan
    // replaced from elsewhere shows on autopilots that send no plan id.
    wait_until("MISSION_CURRENT.total", Duration::from_secs(10), || {
        gcs.telemetry().mission_total == Some(3)
    });
    if w.mission_id != 0 {
        // MISSION_CURRENT repeats it while the plan stays the same.
        wait_until(
            "MISSION_CURRENT.mission_id",
            Duration::from_secs(10),
            || gcs.telemetry().mission_id == w.mission_id,
        );
        // Another plan gets another id: a plan replaced from elsewhere shows.
        let b = plan(t.home_lat, t.home_lon, 5);
        let w2 = gcs
            .mission_write(&b, MissionType::Mission)
            .expect("write 2");
        assert_ne!(w2.mission_id, w.mission_id);
        wait_until("new mission_id", Duration::from_secs(10), || {
            gcs.telemetry().mission_id == w2.mission_id
        });
        // The same plan again gives the same id back.
        let w3 = gcs
            .mission_write(&a, MissionType::Mission)
            .expect("write 3");
        println!("same plan again: {:#x}", w3.mission_id);
    } else {
        println!("this ArduPilot sends no plan id; the chip compares the plan only");
    }
    let b = plan(t.home_lat, t.home_lon, 6);
    gcs.mission_write(&b, MissionType::Mission)
        .expect("write 6");
    wait_until("total after another plan", Duration::from_secs(10), || {
        gcs.telemetry().mission_total == Some(6)
    });

    // Parameters 5 and 6 of a command without a place are not degrees:
    // ArduPilot keeps the shutter in a byte, where 1e7 would become 128.
    let mut camera = plan(t.home_lat, t.home_lon, 4);
    camera[2] = MissionItem {
        command: 203, // DO_DIGICAM_CONTROL, as Mission Planner's survey writes it
        frame: 3,
        ..MissionItem::waypoint(2, 1.0, 0.0, 0.0)
    };
    camera[3] = MissionItem {
        command: 1000, // DO_GIMBAL_MANAGER_PITCHYAW: yaw locked to north
        frame: 2,
        param1: -45.0,
        param2: 90.0,
        ..MissionItem::waypoint(3, 16.0, 0.0, 0.0)
    };
    gcs.mission_write(&camera, MissionType::Mission)
        .expect("write camera rows");
    let back = gcs.mission_download().expect("read");
    println!("shutter {} gimbal flags {}", back[2].x, back[3].x);
    assert_eq!((back[2].command, back[2].x), (203, 1.0));
    assert_eq!((back[3].command, back[3].x), (1000, 16.0));
    assert!((back[4].x - camera[4].x).abs() < 1e-6);

    // One or two circles after a polygon: ArduPilot stores them and then
    // erases its fence, a moment after it said yes.
    let fence = |command: u16, param1: f32, dy: f64| MissionItem {
        command,
        param1,
        frame: FRAME_GLOBAL,
        ..MissionItem::waypoint(0, t.home_lat, t.home_lon + dy, 0.0)
    };
    let square: Vec<MissionItem> = [(0.0, 0.0), (0.0, 0.01), (0.01, 0.01), (0.01, 0.0)]
        .iter()
        .map(|(dx, dy)| MissionItem {
            x: t.home_lat + dx,
            ..fence(5001, 4.0, *dy)
        })
        .collect();
    for mut circles in [
        vec![fence(5003, 300.0, 0.0)],
        vec![fence(5003, 300.5, 0.0), fence(5004, 30.0, 0.002)],
    ] {
        let mut square = square.clone();
        mavcraft_core::mission::renumber(&mut square);
        mavcraft_core::mission::renumber(&mut circles);
        gcs.mission_write(&square, MissionType::Fence)
            .expect("write a polygon");
        sleep(Duration::from_secs(2));
        gcs.mission_write(&circles, MissionType::Fence)
            .expect("write circles");
        sleep(Duration::from_secs(3));
        let held = gcs
            .mission_download_of(MissionType::Fence)
            .expect("read the fence");
        let held: Vec<_> = held.iter().map(|i| (i.command, i.param1)).collect();
        let sent: Vec<_> = circles.iter().map(|i| (i.command, i.param1)).collect();
        println!("fence after the write: {held:?}");
        assert_eq!(held, sent);
    }

    // A refused plan: row 2 has a latitude no place on Earth has.
    let mut bad = plan(t.home_lat, t.home_lon, 3);
    bad[2].x = 95.0;
    match gcs.mission_write(&bad, MissionType::Mission) {
        Err(Error::MissionRejected(code, item, why)) => {
            println!("refused: {code} item {item:?} reason {why:?}");
            assert!(code.starts_with("MAV_MISSION_"), "{code}");
            assert_eq!(item, Some(2));
        }
        other => panic!("expected a refusal, got {other:?}"),
    }
}
