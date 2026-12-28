//! Fly the simulator with logging on, then replay the log and check that
//! the replayed vehicle matches what was flown.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::logging::{export, list_logs, oplog, LogOptions, OpKind, Tlog};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::Sim;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

#[test]
fn log_fly_and_replay() {
    let dir = std::env::temp_dir().join(format!("mavcraft-logtest-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e)));
    gcs.configure_logging(
        true,
        Some(dir.clone()),
        LogOptions {
            after_flight: false,
            keep_unarmed: true,
            csv: true,
            ..LogOptions::default()
        },
    );

    // Nothing arrives: no file.
    let port = 14671;
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    sleep(Duration::from_millis(300));
    assert!(gcs.log_status().path.is_none());
    let _sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    wait_until("vehicle", Duration::from_secs(5), || gcs.target().0 == 1);
    let path = gcs.log_status().path.expect("log started");
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, CoreEvent::LogStarted { .. })));
    wait_until("home", Duration::from_secs(10), || {
        let t = gcs.telemetry();
        t.has_home && t.has_position
    });
    wait_until("params", Duration::from_secs(10), || {
        gcs.params().len() > 300
    });

    gcs.set_param("RTL_ALT", 2500.0).unwrap();
    gcs.set_mode("GUIDED").unwrap();
    gcs.arm(true, false).unwrap();
    wait_until("armed", Duration::from_secs(3), || gcs.telemetry().armed);
    gcs.takeoff(10.0).unwrap();
    wait_until("climb", Duration::from_secs(15), || {
        gcs.telemetry().alt_rel > 6.0
    });
    gcs.bookmark(Some("climbing".into())).unwrap();
    gcs.return_to_launch().unwrap();
    sleep(Duration::from_millis(500));
    let flown_alt = gcs.telemetry().alt_rel;
    gcs.disconnect();
    assert!(gcs.log_status().path.is_none());

    // The operator log has what we did.
    let ops = oplog::read(&oplog::ops_path(std::path::Path::new(&path)));
    let has = |f: &dyn Fn(&OpKind) -> bool| ops.iter().any(|e| f(&e.kind));
    assert!(
        has(&|k| matches!(k, OpKind::Link { open: true, .. })),
        "{ops:?}"
    );
    assert!(has(&|k| matches!(k, OpKind::Link { open: false, .. })));
    assert!(has(
        &|k| matches!(k, OpKind::Param { name, new, ok: true, .. } if name == "RTL_ALT" && *new == 2500.0)
    ));
    assert!(has(
        &|k| matches!(k, OpKind::Mode { to, .. } if to == "GUIDED")
    ));
    assert!(has(
        &|k| matches!(k, OpKind::Mode { to, .. } if to == "RTL")
    ));
    assert!(has(&|k| matches!(k, OpKind::Armed { armed: true })));
    assert!(
        has(
            &|k| matches!(k, OpKind::Command { command, result, .. } if command == "NAV_TAKEOFF" && result == "accepted")
        ),
        "{ops:?}"
    );
    assert!(has(
        &|k| matches!(k, OpKind::Bookmark { label } if label == "climbing")
    ));

    let logs = list_logs(&dir);
    assert_eq!(logs.len(), 1);
    assert_eq!(logs[0].bookmarks, 1);
    assert!(logs[0].end_us > logs[0].start_us);

    // Replay it.
    let info = gcs.open_replay(std::path::Path::new(&path)).unwrap();
    assert!(gcs.is_replaying());
    assert!(gcs.link_url().unwrap().starts_with("replay:"));
    assert_eq!(info.sysid, 1);
    assert!(info.modes.iter().any(|m| m.mode == "GUIDED" && m.armed));
    assert!(info.track.len() > 10);
    // Commands are refused while replaying.
    assert!(matches!(
        gcs.arm(true, false),
        Err(mavcraft_core::Error::Replaying)
    ));

    // Jump to just before the end: state is rebuilt there at once.
    gcs.replay_seek(info.end_us - 200_000).unwrap();
    wait_until("seeked", Duration::from_secs(3), || {
        let t = gcs.telemetry();
        t.mode == "RTL" && t.armed
    });
    let t = gcs.telemetry();
    assert!(
        (t.alt_rel - flown_alt).abs() < 3.0,
        "{} vs {flown_alt}",
        t.alt_rel
    );
    assert!(t.has_home);
    assert!(gcs.params().len() > 300, "params replayed");
    assert_eq!(gcs.param("RTL_ALT"), Some(2500.0));

    // Back to the start and play at 20x to the end.
    gcs.replay_seek(info.start_us).unwrap();
    wait_until("rewound", Duration::from_secs(3), || {
        gcs.telemetry().mode != "RTL"
    });
    gcs.replay_speed(20.0).unwrap();
    gcs.replay_play(true).unwrap();
    wait_until("replayed GUIDED", Duration::from_secs(10), || {
        gcs.telemetry().mode == "GUIDED"
    });
    wait_until("end", Duration::from_secs(20), || {
        !gcs.replay_state().unwrap().playing
    });
    assert_eq!(gcs.replay_state().unwrap().pos_us, info.end_us);
    assert_eq!(gcs.telemetry().mode, "RTL");
    // Link age follows log time: fresh at the end even though playback stopped.
    assert!(gcs.telemetry().heartbeat_age_ms < 2000);

    // A bookmark in replay lands in the replayed log.
    gcs.replay_seek(info.start_us + 1_000_000).unwrap();
    gcs.bookmark(None).unwrap();
    assert_eq!(
        gcs.replay_info()
            .unwrap()
            .ops
            .iter()
            .filter(|e| matches!(e.kind, OpKind::Bookmark { .. }))
            .count(),
        2
    );

    gcs.disconnect();
    assert!(!gcs.is_replaying());
    assert!(!gcs.is_connected());

    // Export.
    let log = Tlog::open(std::path::Path::new(&path)).unwrap();
    let mut csv = Vec::new();
    export::export(&log, export::Format::Csv, &mut csv).unwrap();
    let csv = String::from_utf8(csv).unwrap();
    assert!(csv.lines().count() > 20);
    assert!(csv.contains(",GUIDED,1,"));
    let mut gpx = Vec::new();
    export::export(&log, export::Format::Gpx, &mut gpx).unwrap();
    assert!(String::from_utf8(gpx).unwrap().matches("<trkpt").count() > 10);

    // No log files are written for the replay itself.
    assert_eq!(list_logs(&dir).len(), 1);

    // A copy without location: the track is still there, but out at sea.
    let lats = |log: &Tlog| {
        let mut gpx = Vec::new();
        export::export(log, export::Format::Gpx, &mut gpx).unwrap();
        String::from_utf8(gpx)
            .unwrap()
            .split("lat=\"")
            .skip(1)
            .map(|s| s.split('"').next().unwrap().parse::<f64>().unwrap())
            .collect::<Vec<_>>()
    };
    let before = lats(&log);
    assert!(before.iter().all(|l| l.abs() > 1.0), "{before:?}");
    let report = mavcraft_core::logging::anon::anonymize(std::path::Path::new(&path)).unwrap();
    assert!(report.moved > 10, "{report:?}");
    let after = lats(&Tlog::open(std::path::Path::new(&report.path)).unwrap());
    assert_eq!(after.len(), before.len());
    assert!(after.iter().all(|l| (l - 1.0).abs() < 0.1), "{after:?}");
    let original = std::fs::read(&path).unwrap();
    let home = gcs_home_e7(&original);
    let copy = std::fs::read(&report.path).unwrap();
    assert!(
        !copy.windows(4).any(|w| w == home),
        "home latitude bytes survive"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// The first GLOBAL_POSITION_INT latitude (degE7, little-endian) in a .tlog.
fn gcs_home_e7(tlog: &[u8]) -> [u8; 4] {
    let log = Tlog::from_bytes(tlog.to_vec());
    for f in &log.frames {
        if let Some((_, mavlink::dialects::ardupilotmega::MavMessage::GLOBAL_POSITION_INT(g))) =
            log.decode(f)
        {
            return g.lat.to_le_bytes();
        }
    }
    panic!("no position")
}

/// Quitting the app with a vehicle still connected ends the log like a
/// disconnect does, and what the link brings after that starts no other.
#[test]
fn closing_the_app_finishes_the_log() {
    for (keep_unarmed, port) in [(false, 14986), (true, 14987)] {
        let dir = std::env::temp_dir().join(format!(
            "mavcraft-logquit-{keep_unarmed}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let gcs = Gcs::new(Arc::new(|_| {}));
        gcs.configure_logging(
            true,
            Some(dir.clone()),
            LogOptions {
                keep_unarmed,
                csv: true,
                ..LogOptions::default()
            },
        );
        gcs.connect(&LinkConfig::Udp {
            bind: "127.0.0.1".into(),
            port,
        })
        .unwrap();
        let _sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
        wait_until("log", Duration::from_secs(5), || {
            gcs.log_status().bytes > 5_000
        });
        let path = std::path::PathBuf::from(gcs.log_status().path.unwrap());

        gcs.finish_log();
        assert_eq!(path.exists(), keep_unarmed);
        assert_eq!(path.with_extension("csv").exists(), keep_unarmed);
        let closed = oplog::read(&oplog::ops_path(&path))
            .iter()
            .any(|e| matches!(e.kind, OpKind::Link { open: false, .. }));
        assert_eq!(closed, keep_unarmed, "the operator log ends with the link");
        sleep(Duration::from_millis(500));
        assert!(gcs.log_status().path.is_none(), "a new log started");
        gcs.disconnect();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
