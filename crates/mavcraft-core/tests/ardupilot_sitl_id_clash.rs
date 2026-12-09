//! Two real ArduCopter SITL instances with the same system id (1), each on its
//! own link, like a second drone added with UAVcast's default id. MavCraft
//! gives the second one a new id: on 4.6 the write is answered from the old
//! id and the new one takes effect at a reboot; 4.7 switches at once and
//! answers from the new id. Either way the job ends done, the first copter is
//! untouched and the second one is heard with its new id on its own link.
//!
//! Runs when `ARDUPILOT_SITL` points at `arducopter`; otherwise it skips.

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::FleetStep;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

const FIRST_INSTANCE: u16 = 21;
const PORT: u16 = 14990;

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

impl Sitl {
    /// Instance `n` (0, 1) with system id 1, sending to MavCraft on PORT + n.
    fn start(bin: &str, n: u16, params: &str) -> Sitl {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-sitl-idclash-{n}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("extra.parm");
        std::fs::write(&file, format!("{params}\nSYSID_THISMAV 1\n")).unwrap();
        let child = Command::new(bin)
            .current_dir(&dir)
            .args(["--model", "+", "--speedup", "1", "-w"])
            .args([
                "--home",
                &format!("-35.363261,{},584,0", 149.165230 + 0.0001 * n as f64),
            ])
            .arg(format!("-I{}", FIRST_INSTANCE + n))
            .args(["--serial0", &format!("udpclient:127.0.0.1:{}", PORT + n)])
            .args(["--defaults", &file.display().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap_or_else(|e| panic!("start SITL {n}: {e}"));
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

fn udp(port: u16) -> LinkConfig {
    LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    }
}

#[test]
fn ardupilot_id_clash_sitl() {
    let Ok(bin) = std::env::var("ARDUPILOT_SITL") else {
        eprintln!("ARDUPILOT_SITL not set: skipping");
        return;
    };
    let params = std::env::var("ARDUPILOT_PARAMS")
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();

    let steps: Arc<Mutex<Vec<(u64, FleetStep)>>> = Arc::new(Mutex::new(Vec::new()));
    let s = steps.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::FleetJob(j) = e {
            eprintln!("job {} #{}: {:?}", j.job, j.sysid, j.step);
            s.lock().unwrap().push((j.job, j.step));
        }
    }));
    gcs.set_paired([1]);
    gcs.connect(&udp(PORT)).unwrap();
    gcs.add_link(&udp(PORT + 1)).unwrap();
    let _a = Sitl::start(&bin, 0, &params);
    wait_until("copter 1", Duration::from_secs(60), || gcs.target().0 == 1);
    let _b = Sitl::start(&bin, 1, &params);
    let url_b = format!("udpin:127.0.0.1:{}", PORT + 1);
    wait_until("the clash", Duration::from_secs(60), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 1 && c.link == url_b && c.clash && !c.armed)
    });

    gcs.pair_start(300, false).unwrap();
    let job = gcs.pair_reassign(1, &url_b, 3).unwrap();
    let end = |steps: &[(u64, FleetStep)]| {
        steps.iter().rev().find_map(|(j, s)| match s {
            FleetStep::Done if *j == job => Some(Ok(())),
            FleetStep::Failed { reason, detail } if *j == job => {
                Some(Err(format!("{reason}: {detail:?}")))
            }
            _ => None,
        })
    };
    wait_until("the id change", Duration::from_secs(90), || {
        end(&steps.lock().unwrap()).is_some()
    });
    let r = end(&steps.lock().unwrap()).unwrap();
    assert!(r.is_ok(), "id change failed: {r:?}");

    // The new id is heard on the second link only; copter 1 stays on the first.
    wait_until("id 3 can be added", Duration::from_secs(30), || {
        gcs.pairing()
            .candidates
            .iter()
            .any(|c| c.sysid == 3 && c.link == url_b && c.can_add && !c.clash)
    });
    gcs.pair_add(3, &url_b).unwrap();
    wait_until("both in the fleet", Duration::from_secs(10), || {
        let f = gcs.fleet();
        f.iter()
            .any(|v| v.sysid == 1 && v.link == format!("udpin:127.0.0.1:{PORT}"))
            && f.iter().any(|v| v.sysid == 3 && v.link == url_b)
    });
    gcs.set_active(3).unwrap();
    wait_until("id 3's own parameters", Duration::from_secs(60), || {
        gcs.param("SYSID_THISMAV") == Some(3.0)
    });
    gcs.disconnect();
}
