//! MAVFTP, onboard logs and the inspector against the built-in simulator.

use std::io::Cursor;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavrix_core::inspector::Inspector;
use mavrix_core::logs::Method;
use mavrix_core::{Gcs, LinkConfig};
use mavrix_sim::Sim;

fn setup(port: u16) -> (Sim, Gcs) {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    let t = Instant::now();
    while gcs.target().0 != 1 {
        assert!(t.elapsed() < Duration::from_secs(5), "vehicle");
        sleep(Duration::from_millis(20));
    }
    (sim, gcs)
}

static NO: AtomicBool = AtomicBool::new(false);

#[test]
fn ftp_browse_read_write() {
    let (sim, gcs) = setup(14671);
    let root = gcs.ftp_list("/APM").unwrap();
    let names: Vec<_> = root.iter().map(|e| (e.name.as_str(), e.dir)).collect();
    assert_eq!(names, vec![("LOGS", true), ("scripts", true)]);
    let logs = gcs.ftp_list("/APM/LOGS").unwrap();
    assert_eq!(logs.len(), 2);
    assert_eq!(logs[0].size, 150_000);

    // Burst read of a 150 kB file, checked against the simulator's copy.
    let cancel = &NO;
    let data = gcs
        .ftp_read("/APM/LOGS/00000001.BIN", &|_, _| {}, cancel)
        .unwrap();
    assert_eq!(
        data.as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000001.BIN")
            .unwrap()
    );

    // Lost packets are filled in.
    sim.files.lock().unwrap().drop_every = 7;
    let data = gcs
        .ftp_read("/APM/LOGS/00000002.BIN", &|_, _| {}, cancel)
        .unwrap();
    sim.files.lock().unwrap().drop_every = 0;
    assert_eq!(
        data.as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000002.BIN")
            .unwrap()
    );

    // Write, CRC, rename, delete, directories.
    let body: Vec<u8> = (0..1000u32).map(|i| (i % 256) as u8).collect();
    gcs.ftp_mkdir("/APM/test").unwrap();
    gcs.ftp_write("/APM/test/a.bin", &body, &|_, _| {}, cancel)
        .unwrap();
    assert_eq!(
        gcs.ftp_crc32("/APM/test/a.bin").unwrap(),
        mavrix_core::ftp::crc32(&body, 0)
    );
    gcs.ftp_rename("/APM/test/a.bin", "/APM/test/b.bin")
        .unwrap();
    let back = gcs.ftp_read("/APM/test/b.bin", &|_, _| {}, cancel).unwrap();
    assert_eq!(back, body);
    assert!(gcs.ftp_rmdir("/APM/test").is_err(), "not empty");
    gcs.ftp_remove("/APM/test/b.bin").unwrap();
    gcs.ftp_rmdir("/APM/test").unwrap();
    assert!(gcs.ftp_read("/APM/nope", &|_, _| {}, cancel).is_err());
}

#[test]
fn logs_list_and_download() {
    let (sim, gcs) = setup(14672);
    let list = gcs.log_list().unwrap();
    assert_eq!(list.iter().map(|e| e.id).collect::<Vec<_>>(), vec![1, 2]);
    assert_eq!(list[1].size, 40_000);

    // Simulator says ArduPilot, so the FTP fast path is used.
    let cancel = &NO;
    let mut out = Cursor::new(Vec::new());
    let m = gcs
        .log_download(&list[1], &mut out, &|_, _| {}, cancel)
        .unwrap();
    assert_eq!(m, Method::Ftp);
    assert_eq!(
        out.get_ref().as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000002.BIN")
            .unwrap()
    );

    // The MAVLink path with dropped messages.
    sim.files.lock().unwrap().drop_every = 13;
    let mut out = Cursor::new(Vec::new());
    let calls = std::sync::Mutex::new(0);
    gcs.log_download_mavlink(
        &list[0],
        &mut out,
        &|_, _| *calls.lock().unwrap() += 1,
        cancel,
    )
    .unwrap();
    sim.files.lock().unwrap().drop_every = 0;
    assert_eq!(
        out.get_ref().as_slice(),
        sim.files
            .lock()
            .unwrap()
            .get("/APM/LOGS/00000001.BIN")
            .unwrap()
    );
    assert!(*calls.lock().unwrap() >= 2);

    // A flight writes a new log.
    gcs.arm(true, true).unwrap();
    sleep(Duration::from_millis(300));
    gcs.arm(false, true).unwrap();
    sleep(Duration::from_millis(300));
    assert_eq!(gcs.log_list().unwrap().len(), 3);
}

#[test]
fn inspector_counts() {
    let (_sim, gcs) = setup(14673);
    let insp = Inspector::start(&gcs);
    sleep(Duration::from_millis(2500));
    let snap = insp.snapshot(&[0]);
    let hb = snap
        .iter()
        .find(|m| m.name == "HEARTBEAT")
        .expect("heartbeat");
    assert!(hb.count >= 1);
    assert!(hb.fields.is_some());
    let att = snap
        .iter()
        .find(|m| m.name == "ATTITUDE")
        .expect("attitude");
    assert!(att.hz > 5.0, "attitude at {} Hz", att.hz);
    assert!(att.fields.is_none());
}

#[test]
fn param_defaults_over_ftp() {
    let (_sim, gcs) = setup(14674);
    let t = Instant::now();
    while gcs.param_defaults().is_empty() {
        assert!(t.elapsed() < Duration::from_secs(15), "defaults");
        sleep(Duration::from_millis(50));
    }
    let d = gcs.param_defaults();
    assert_eq!(d.get("FORMAT_VERSION"), Some(&120.0));
    assert_eq!(d.len(), gcs.params().len());
}

#[test]
fn live_fields_by_name() {
    let (_sim, gcs) = setup(14675);
    sleep(Duration::from_millis(1500));
    let cat = gcs.field_catalog();
    let att = cat.iter().find(|m| m.name == "ATTITUDE").expect("attitude");
    assert!(att.hz > 5.0, "attitude at {} Hz", att.hz);
    assert!(att.fields.iter().any(|(k, _)| k == "roll"));
    let v = gcs.field_values(&[
        "ATTITUDE.time_boot_ms".into(),
        "ATTITUDE.nope".into(),
        "NO_SUCH_MSG.x".into(),
        "garbage".into(),
    ]);
    assert!(v[0].is_some_and(|t| t > 0.0));
    assert_eq!(&v[1..], &[None, None, None]);
}
