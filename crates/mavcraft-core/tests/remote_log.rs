//! Remote DataFlash logging against the simulator, which streams a 60-block
//! log and drops block 3 the first time.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_sim::Sim;

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while !f() {
        assert!(t.elapsed() < timeout, "timed out waiting for {what}");
        sleep(Duration::from_millis(50));
    }
}

#[test]
fn streams_the_log_into_a_bin_and_fills_gaps() {
    let port = 14680;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let _sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.firmware() == mavcraft_core::autopilot::Firmware::ArduPilot
    });
    let _ = gcs.fetch_params();
    wait_until("parameters", Duration::from_secs(10), || {
        gcs.param("LOG_BACKEND_TYPE").is_some()
    });
    gcs.set_param("LOG_BACKEND_TYPE", 3.0).unwrap();

    let dir = std::env::temp_dir().join(format!("mavcraft-remote-log-{}", std::process::id()));
    let path = gcs.remote_log_start(&dir).unwrap();
    assert!(path.to_string_lossy().ends_with("_sys1_remote.bin"));
    wait_until("all blocks", Duration::from_secs(10), || {
        let s = gcs.remote_log_status();
        s.blocks == 60 && s.missing == 0
    });
    let st = gcs.remote_log_stop().unwrap();
    assert!(!st.active);
    assert_eq!(st.bytes, 60 * 200);
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(bytes.len(), 60 * 200);
    // Every byte where it belongs, the dropped block 3 included.
    assert!(bytes.iter().enumerate().all(|(i, b)| *b == (i % 251) as u8));
    assert!(!gcs.remote_log_status().active);
    let _ = std::fs::remove_dir_all(dir);
}

/// ArduPilot starts no log before arming: started and stopped on the ground,
/// the stream must not leave an empty .bin among the logs.
#[test]
fn leaves_no_file_when_the_vehicle_sent_nothing() {
    let port = 14690;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    // The simulator streams only once LOG_BACKEND_TYPE has the MAVLink bit.
    let _sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.firmware() == mavcraft_core::autopilot::Firmware::ArduPilot
    });

    let dir = std::env::temp_dir().join(format!("mavcraft-remote-none-{}", std::process::id()));
    let path = gcs.remote_log_start(&dir).unwrap();
    assert!(path.exists());
    sleep(Duration::from_millis(500));
    let st = gcs.remote_log_stop().unwrap();
    assert_eq!(st.blocks, 0);
    assert!(!path.exists());
    assert_eq!(st.path, "");
    let _ = std::fs::remove_dir_all(dir);
}
