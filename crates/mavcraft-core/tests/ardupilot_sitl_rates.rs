//! Telemetry rates against real ArduPilot SITL (`ARDUPILOT_SITL`): the active
//! vehicle must send its position as often as the Auto rates ask (20 Hz), not
//! the legacy POSITION stream's rate. ArduPilot resets every message of a
//! stream when a REQUEST_DATA_STREAM arrives, so the per-message intervals
//! must be sent after the legacy streams; the other way round
//! GLOBAL_POSITION_INT came at 10 Hz and the synthetic vision view stepped.
//! Skips when `ARDUPILOT_SITL` isn't set.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

// Its own instance, so it never collides with another SITL test.
const INSTANCE: u16 = 52;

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

/// Position samples per second, counted over `secs` seconds.
fn position_hz(gcs: &Gcs, secs: u64) -> f32 {
    let t0 = Instant::now();
    let mut seen = gcs.telemetry().pos_seq;
    let mut n = 0u32;
    while t0.elapsed() < Duration::from_secs(secs) {
        let s = gcs.telemetry().pos_seq;
        n += s.wrapping_sub(seen);
        seen = s;
        sleep(Duration::from_millis(5));
    }
    n as f32 / t0.elapsed().as_secs_f32()
}

#[test]
fn ardupilot_position_rate_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let dir = std::env::temp_dir().join(format!("mavcraft-sitl-rates-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut c = Command::new(&bin);
    c.current_dir(&dir)
        .args(["--model", "+", "--speedup", "1", "-w"])
        .arg(format!("-I{INSTANCE}"))
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(d) = std::env::var("ARDUPILOT_PARAMS") {
        c.args(["--defaults", &d]);
    }
    let _sitl = Sitl {
        child: c.spawn().expect("start SITL"),
        dir,
    };

    let loaded = Arc::new(Mutex::new(false));
    let l = loaded.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::ParamsLoaded { .. } = e {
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
    wait_until("params", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    // Let the stream requests settle.
    sleep(Duration::from_secs(3));
    let hz = position_hz(&gcs, 5);
    eprintln!("GLOBAL_POSITION_INT: {hz:.1} Hz");
    assert!(
        hz >= 15.0,
        "position arrives at {hz:.1} Hz, the Auto rates ask for 20 Hz"
    );
}
