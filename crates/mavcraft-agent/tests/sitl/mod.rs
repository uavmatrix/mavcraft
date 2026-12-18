//! Running the agent against a real simulator: the whole stack, from a plan
//! to the core's fleet commands over a MAVLink link to SITL, with the
//! supervisor watching what the vehicle reports.

#![allow(dead_code)]

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_agent::agent::{JobSnapshot, JobStatus};
use mavcraft_agent::audit::Audit;
use mavcraft_agent::core_io::CoreIo;
use mavcraft_agent::{Agent, AgentConfig, FleetIo, Level, Plan, Policy, VehicleView};
use mavcraft_core::fleet::FleetVehicle;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

pub fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(200));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

pub struct Child2(Child, PathBuf);

impl Drop for Child2 {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
        let _ = std::fs::remove_dir_all(&self.1);
    }
}

/// The SITL defaults the app ships for a frame.
fn defaults(name: &str) -> String {
    let p = format!(
        "{}/../mavcraft-firmware/sitl-defaults/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{p}: {e}"))
}

/// Start ArduPilot SITL `bin` as `model` with the shipped `parm` files.
pub fn start_ardupilot(bin: &str, model: &str, parms: &[&str], instance: u16) -> Child2 {
    let dir = std::env::temp_dir().join(format!(
        "mavcraft-agent-sitl-{model}-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let mut text = String::new();
    for p in parms {
        text.push_str(&defaults(p));
        text.push('\n');
    }
    let file = dir.join("defaults.parm");
    std::fs::write(&file, text).unwrap();
    let child = Command::new(bin)
        .current_dir(&dir)
        .args(["--model", model, "--speedup", "1", "-w"])
        .args(["--home", "-35.363261,149.165230,584,353"])
        .arg(format!("-I{instance}"))
        .args(["--defaults", &file.display().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|e| panic!("start {bin}: {e}"));
    Child2(child, dir)
}

/// Start PX4 SIH (built tree `build`, quad airframe 10040).
pub fn start_px4(build: &str) -> Child2 {
    let dir = std::env::temp_dir().join(format!("mavcraft-agent-px4-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let child = Command::new(format!("{build}/bin/px4"))
        .current_dir(&dir)
        .env("PX4_SYS_AUTOSTART", "10040")
        .env("PX4_SIM_MODEL", "sihsim_quadx")
        .arg(format!("{build}/etc"))
        .args(["-s", "etc/init.d-posix/rcS", "-w"])
        .arg(&dir)
        .env("HEADLESS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|e| panic!("start PX4: {e}"));
    Child2(child, dir)
}

/// MavCraft's core, the agent on top, and the vehicle's fleet command
/// results fed back the way the app does it.
pub struct Rig {
    pub gcs: Gcs,
    pub agent: Agent,
    pub io: Arc<CoreIo>,
    pub log: Arc<Mutex<Vec<String>>>,
}

pub fn rig(link: LinkConfig) -> Rig {
    let slot: Arc<OnceLock<Agent>> = Arc::new(OnceLock::new());
    let s2 = slot.clone();
    let loaded = Arc::new(Mutex::new(false));
    let l2 = loaded.clone();
    let log: Arc<Mutex<Vec<String>>> = Default::default();
    let log2 = log.clone();
    let gcs = Gcs::new(Arc::new(move |e| match e {
        CoreEvent::FleetJob(j) => {
            log2.lock()
                .unwrap()
                .push(format!("fleet job {} #{}: {:?}", j.job, j.sysid, j.step));
            if let Some(a) = s2.get() {
                a.on_fleet_job(&j);
            }
        }
        CoreEvent::ParamsLoaded { .. } => *l2.lock().unwrap() = true,
        _ => {}
    }));
    gcs.pair_trusted(&[1]);
    wait_until("the link", Duration::from_secs(60), || {
        gcs.connect(&link).is_ok()
    });
    wait_until("the vehicle", Duration::from_secs(60), || {
        !gcs.fleet().is_empty()
    });
    wait_until("parameters", Duration::from_secs(180), || {
        *loaded.lock().unwrap()
    });
    let io = Arc::new(CoreIo::new(gcs.clone()));
    let audit = Audit::new(
        std::env::temp_dir().join(format!("mavcraft-agent-audit-{}.jsonl", std::process::id())),
    );
    let agent = Agent::new(io.clone(), AgentConfig::default(), Some(audit));
    let _ = slot.set(agent.clone());
    agent.set_policy(Policy {
        enabled: true,
        default_level: Level::Autonomous,
        ..Policy::default()
    });
    Rig {
        gcs,
        agent,
        io,
        log,
    }
}

impl Rig {
    pub fn fv(&self) -> FleetVehicle {
        self.gcs
            .fleet()
            .into_iter()
            .find(|v| v.sysid == 1)
            .expect("vehicle 1")
    }

    pub fn view(&self) -> VehicleView {
        self.io
            .vehicles()
            .into_iter()
            .find(|v| v.sysid == 1)
            .expect("vehicle 1")
    }

    /// Wait until the agent sees a confirmed simulator with a version and a
    /// home position.
    pub fn ready(&self) -> VehicleView {
        wait_until(
            "a confirmed simulator with version and home",
            Duration::from_secs(240),
            || {
                let v = self.view();
                v.simulator == Some(true)
                    && v.fingerprint.version.is_some()
                    && v.has_home
                    && v.has_position
                    && v.gps_fix >= 3
                    && v.fingerprint.vtol != mavcraft_core::autopilot::Vtol::Unknown
            },
        );
        let v = self.view();
        eprintln!("ready: {}", v.fingerprint.describe());
        v
    }

    /// The operator's limits (a plane cruises faster than the default).
    pub fn limits(&self, f: impl FnOnce(&mut mavcraft_agent::Limits)) {
        let mut p = self.agent.policy();
        f(&mut p.limits);
        self.agent.set_policy(p);
    }

    pub fn plan(&self, json: &str) -> Plan {
        serde_json::from_str(json).unwrap_or_else(|e| panic!("{e}: {json}"))
    }

    /// Run a plan to its end; panics on a refusal.
    pub fn fly(&self, json: &str, timeout: Duration) -> JobSnapshot {
        let p = self.plan(json);
        let v = self.agent.validate(&p);
        assert!(v.ok, "plan refused: {:#?}\n{json}", v.refusals);
        let j = self
            .agent
            .run(p, "sitl-test")
            .unwrap_or_else(|v| panic!("refused: {v:?}"));
        self.wait(j.id, timeout)
    }

    pub fn wait(&self, id: u64, timeout: Duration) -> JobSnapshot {
        let until = Instant::now() + timeout;
        loop {
            let j = self.agent.job(id).unwrap();
            if j.status.finished() {
                print_job(&j);
                return j;
            }
            if Instant::now() > until {
                print_job(&j);
                self.agent.abort(id, "test timeout");
                panic!("job {id} did not finish in {timeout:?}");
            }
            self.agent.wait(id, j.version, Duration::from_secs(1));
        }
    }

    /// Run a plan whose first step arms the vehicle, again while the
    /// autopilot's own pre-arm checks (sensors and EKF settling after boot)
    /// still refuse to arm. Any other failure fails the test.
    pub fn fly_arming(&self, json: &str, timeout: Duration) -> JobSnapshot {
        let t0 = Instant::now();
        loop {
            let j = self.fly(json, timeout);
            if j.status == JobStatus::Done {
                return j;
            }
            let prearm = j.events.iter().any(|e| {
                let t = e.text.to_lowercase();
                // Arming, or (a rover just armed) Guided, refused while
                // the sensors and EKF settle after boot.
                e.code == "command_failed"
                    && (t.contains("arm") || t.contains("mode change failed") || t.contains("ekf"))
            });
            assert!(
                prearm,
                "failed for a reason other than pre-arm checks: {:#?}",
                j.events
            );
            assert!(
                t0.elapsed() < Duration::from_secs(300),
                "the autopilot never allowed arming"
            );
            if self.fv().armed && !self.fv().airborne {
                let _ = self.fly(
                    r#"{"vehicles":[1],"steps":[{"do":{"intent":"disarm"}}]}"#,
                    Duration::from_secs(30),
                );
            }
            sleep(Duration::from_secs(5));
        }
    }

    /// Take off through the agent (retrying while pre-arm checks refuse).
    pub fn takeoff(&self, alt: f32) -> JobSnapshot {
        self.fly_arming(
            &format!(r#"{{"vehicles":[1],"purpose":"take off","steps":[{{"do":{{"intent":"takeoff","alt_m":{alt}}}}}]}}"#),
            Duration::from_secs(240),
        )
    }
}

pub fn print_job(j: &JobSnapshot) {
    eprintln!(
        "job {} {:?}: {}",
        j.id,
        j.status,
        j.result.clone().unwrap_or_default()
    );
    for e in &j.events {
        eprintln!(
            "  {:>7} ms {:>4} {:<14} {}",
            e.t_ms,
            e.sysid.map(|s| s.to_string()).unwrap_or_default(),
            e.code,
            e.text
        );
    }
}

pub fn north(v: &VehicleView, m: f64) -> (f64, f64) {
    mavcraft_core::geo::offset(v.home_lat, v.home_lon, 0.0, m)
}

pub fn east(v: &VehicleView, m: f64) -> (f64, f64) {
    mavcraft_core::geo::offset(v.home_lat, v.home_lon, 90.0, m)
}
