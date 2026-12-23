//! What was changed from here is kept per drone: by the flight controller's
//! serial, not the system id that many drones share.

use std::path::Path;
use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::calibration::RcChannelCal;
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};

fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(20) {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

/// Connected to a drone with system id 1 and this flight controller, its
/// parameters read and its serial known.
fn drone(file: &Path, port: u16, board: u8, simulator: bool) -> (Gcs, Sim) {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.open_param_edits(file.to_path_buf());
    gcs.pair_trusted(&[1]);
    let link = LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    };
    if simulator {
        gcs.mark_sim_link(&link.to_url());
    }
    gcs.connect(&link).unwrap();
    let sim = Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            board,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("parameters", || gcs.params_owner() == Some(1));
    if !simulator {
        wait_until("serial", || {
            let l = gcs.logbook();
            l.fleet.get(&1).is_some_and(|k| k.starts_with("fc:")) && l.asking.is_empty()
        });
    }
    (gcs, sim)
}

#[test]
fn changes_are_kept_per_flight_controller() {
    let dir = std::env::temp_dir().join(format!("mavcraft-param-edits-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let file = dir.join("param-edits.json");

    let (gcs, sim) = drone(&file, 14880, 0, false);
    assert!(gcs.param_edits().edits.is_empty());
    let old = gcs.param("ATC_RAT_RLL_P").unwrap();
    gcs.set_param("ATC_RAT_RLL_P", 0.2).unwrap();
    // By the other release's name: kept as the vehicle calls it, in its unit.
    let rtl = gcs.param("RTL_ALT").unwrap();
    gcs.set_param("RTL_ALT_M", rtl / 100.0 + 5.0).unwrap();
    // Changed and put back.
    let i = gcs.param("ATC_RAT_RLL_I").unwrap();
    gcs.set_param("ATC_RAT_RLL_I", 0.3).unwrap();
    gcs.set_param("ATC_RAT_RLL_I", i).unwrap();
    // A radio calibration isn't the user's own value.
    gcs.rc_cal_save(&[RcChannelCal {
        ch: 1,
        min: 1011,
        max: 1999,
        trim: 1507,
    }])
    .unwrap();

    let v = gcs.param_edits();
    assert_eq!(v.sysid, 1);
    let names: Vec<&str> = v.edits.keys().map(String::as_str).collect();
    let mut want = vec!["ATC_RAT_RLL_P", "RC1_MAX", "RC1_MIN", "RC1_TRIM", "RTL_ALT"];
    want.sort_unstable();
    assert_eq!(names, want);
    let p = v.edits["ATC_RAT_RLL_P"];
    assert!((p.old - old).abs() < 1e-6 && (p.value - 0.2).abs() < 1e-6);
    assert!(!p.calibration && p.at_ms > 0);
    assert_eq!(v.edits["RTL_ALT"].old, rtl);
    assert_eq!(v.edits["RTL_ALT"].value, rtl + 500.0);
    assert!(v.edits["RC1_MIN"].calibration);
    gcs.close_param_edits();
    gcs.disconnect();
    drop((gcs, sim));

    // Another drone, also system id 1: nothing was changed on it.
    let (gcs, sim) = drone(&file, 14881, 1, false);
    assert!(gcs.param_edits().edits.is_empty());
    gcs.set_param("ATC_RAT_PIT_P", 0.21).unwrap();
    assert_eq!(gcs.param_edits().edits.len(), 1);
    gcs.close_param_edits();
    gcs.disconnect();
    drop((gcs, sim));

    // The first one again: its own list, from the file.
    let (gcs, sim) = drone(&file, 14882, 0, false);
    assert_eq!(gcs.param_edits(), v);
    gcs.disconnect();
    drop((gcs, sim));

    // A simulator's changes are remembered while it runs, never saved.
    let (gcs, sim) = drone(&file, 14883, 0, true);
    assert!(gcs.param_edits().edits.is_empty());
    let before = std::fs::read(&file).unwrap();
    gcs.set_param("ATC_RAT_YAW_P", 0.4).unwrap();
    assert_eq!(gcs.param_edits().edits.len(), 1);
    gcs.close_param_edits();
    assert_eq!(std::fs::read(&file).unwrap(), before);
    gcs.disconnect();
    drop((gcs, sim));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_unreadable_file_is_kept_aside() {
    let dir = std::env::temp_dir().join(format!("mavcraft-param-edits-bad-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("param-edits.json");
    std::fs::write(&file, "{ not json").unwrap();
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.open_param_edits(file.clone());
    let left: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(left.len(), 1);
    assert!(left[0].starts_with("param-edits.json.bad-"), "{left:?}");
    let _ = std::fs::remove_dir_all(&dir);
}
