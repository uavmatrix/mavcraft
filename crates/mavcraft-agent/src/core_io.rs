//! The real vehicles: [`FleetIo`] over the core's `Gcs`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{Firmware, Kind, VehicleClass, Vtol};
use mavcraft_core::fleet::{FleetAction, FleetVehicle};
use mavcraft_core::Gcs;

use crate::model::{Fingerprint, VehicleView};
use crate::supervisor::FleetIo;

/// How long a simulator or VTOL answer is trusted before it is asked again.
const PROBE_TTL: Duration = Duration::from_secs(30);

/// A vehicle silent this long is not asked anything (and the core starts a
/// new identity for it when it is heard again).
const PROBE_GAP_MS: u64 = 2500;

#[derive(Clone, Default)]
struct Probe {
    simulator: Option<bool>,
    vtol: Option<bool>,
    at: Option<Instant>,
    running: bool,
    /// Which probe this is: an answer from an older (forgotten) one is
    /// dropped.
    epoch: u64,
}

pub struct CoreIo {
    gcs: Gcs,
    probes: Arc<Mutex<HashMap<String, Probe>>>,
    epoch: AtomicU64,
}

/// Whether a vehicle runs in a simulator, from its parameters. ArduPilot
/// has SIM_ parameters only in SITL builds. PX4 has its simulation modules
/// compiled into normal boards too (SIH on fmu-v5, the whole set on Linux
/// boards), so a parameter merely existing proves nothing: the simulation
/// has to be switched on (HITL/SIH, a simulated GPS, the Gazebo bridge).
/// None: no answer.
fn simulated(gcs: &Gcs, sysid: u8, fw: Firmware) -> Option<bool> {
    match fw {
        Firmware::ArduPilot => gcs.read_vehicle_param(sysid, "SIM_SPEEDUP").map(|_| true),
        Firmware::Px4 => {
            let mut answered = false;
            for name in ["SYS_HITL", "SENS_EN_GPSSIM", "SIM_GZ_EN"] {
                if let Some(x) = gcs.read_vehicle_param(sysid, name) {
                    answered = true;
                    if x.round() as i64 != 0 {
                        return Some(true);
                    }
                }
            }
            answered.then_some(false)
        }
        _ => Some(false),
    }
}

impl CoreIo {
    pub fn new(gcs: Gcs) -> CoreIo {
        CoreIo {
            gcs,
            probes: Arc::new(Mutex::new(HashMap::new())),
            epoch: AtomicU64::new(1),
        }
    }

    /// What probe answers are bound to: the fleet entry, how often it went
    /// quiet and came back, its link, type and flight controller serial.
    fn key(&self, v: &FleetVehicle) -> String {
        let id = self.gcs.fleet_identity(v.sysid);
        format!(
            "{}@{}#{:?}{:?}g{}q{}s{}",
            v.sysid,
            v.link,
            v.firmware,
            v.class,
            id.as_ref().map_or(0, |i| i.generation),
            id.as_ref().map_or(0, |i| i.gaps),
            id.as_ref().and_then(|i| i.serial.as_deref()).unwrap_or("?")
        )
    }

    /// Whether the vehicle on `sysid` right now is a proven simulator: the
    /// last check before a command leaves, so a vehicle swapped in after
    /// the gate looked (another entry, a gap, another serial) gets nothing.
    fn proven_simulator(&self, sysid: u8) -> bool {
        let Some(v) = self.gcs.fleet().into_iter().find(|x| x.sysid == sysid) else {
            return false;
        };
        if v.sim {
            return true;
        }
        if self.gcs.is_sim_link(&v.link) {
            return false;
        }
        let key = self.key(&v);
        let map = self.probes.lock().unwrap();
        map.get(&key).is_some_and(|p| p.simulator == Some(true))
    }

    /// Whether the vehicle is a simulator and whether a plane hovers, asked
    /// in the background (parameters over its own link) and cached per
    /// fleet entry (a vehicle that left and joined again, or another one on
    /// the same id, is a new entry), link, type and flight controller
    /// serial. A gap in its messages forgets the answers too (see [`CoreIo::key`]).
    fn probe(&self, v: &FleetVehicle) -> Probe {
        let key = self.key(v);
        let mut map = self.probes.lock().unwrap();
        // Entries of vehicles long gone (old links, old serials).
        map.retain(|_, p| p.running || p.at.is_none_or(|t| t.elapsed() < PROBE_TTL * 10));
        let p = map.entry(key.clone()).or_default();
        let stale = p.at.is_none_or(|t| t.elapsed() > PROBE_TTL);
        // A silent vehicle isn't asked; once heard again after a gap it has
        // a new key (the core counts the gap), so nothing learnt before
        // carries over to what may be another vehicle.
        if stale && !p.running && v.age_ms <= PROBE_GAP_MS {
            p.running = true;
            p.epoch = self.epoch.fetch_add(1, Ordering::Relaxed);
            let epoch = p.epoch;
            let gcs = self.gcs.clone();
            let probes = self.probes.clone();
            let sysid = v.sysid;
            let fw = v.firmware;
            let plane = v.class == VehicleClass::Plane && fw == Firmware::ArduPilot;
            let _ = std::thread::Builder::new()
                .name(format!("agent-probe-{sysid}"))
                .spawn(move || {
                    let mut sim = simulated(&gcs, sysid, fw);
                    // Asked and not answered by a vehicle that is talking:
                    // not a simulator. Silent vehicles stay unknown (and so
                    // are refused).
                    if sim.is_none()
                        && gcs
                            .fleet()
                            .iter()
                            .any(|x| x.sysid == sysid && x.age_ms < 2000)
                    {
                        sim = Some(false);
                    }
                    let vtol = if plane {
                        gcs.read_vehicle_param(sysid, "Q_ENABLE")
                            .map(|q| q.round() as i64 != 0)
                    } else {
                        None
                    };
                    let mut map = probes.lock().unwrap();
                    // Forgotten meanwhile (a gap, a new entry): drop it.
                    let Some(p) = map.get_mut(&key).filter(|p| p.epoch == epoch) else {
                        return;
                    };
                    if sim.is_some() {
                        p.simulator = sim;
                    }
                    if vtol.is_some() {
                        p.vtol = vtol;
                    }
                    p.at = Some(Instant::now());
                    p.running = false;
                });
        }
        p.clone()
    }
}

impl FleetIo for CoreIo {
    fn vehicles(&self) -> Vec<VehicleView> {
        self.gcs
            .fleet()
            .into_iter()
            .map(|v| {
                let p = self.probe(&v);
                let vtol = match (v.vtol, p.vtol) {
                    (Vtol::Unknown, Some(true)) => Vtol::Yes,
                    (Vtol::Unknown, Some(false)) => Vtol::No,
                    (x, _) => x,
                };
                // The command table for the vehicle as now known (a plane
                // that turned out to hover lands vertically).
                let commands = if vtol != v.vtol {
                    let q = Some(if vtol == Vtol::Yes { 1.0 } else { 0.0 });
                    Kind::new(v.firmware, v.class, v.mav_type, q)
                        .with_flavor(v.flavor)
                        .commands()
                } else {
                    v.commands
                };
                let version = self.gcs.fleet_firmware_version(v.sysid);
                let demo = !v.sim && self.gcs.is_sim_link(&v.link);
                VehicleView {
                    sysid: v.sysid,
                    name: None,
                    link: v.link.clone(),
                    fingerprint: Fingerprint {
                        firmware: v.firmware,
                        flavor: v.flavor,
                        class: v.class,
                        vtol,
                        mav_type: v.mav_type,
                        version: version.as_ref().map(|x| x.0.clone()),
                        release: version.map(|x| x.1),
                    },
                    // A demo mode drone (on a link the demo marked, not
                    // pinned) is simulated but never counts as a proven
                    // simulator, whatever its parameters say: plugins and
                    // agents don't fly the demo.
                    simulator: if v.sim {
                        Some(true)
                    } else if demo {
                        Some(false)
                    } else {
                        p.simulator
                    },
                    commands,
                    health: v.health,
                    age_ms: v.age_ms,
                    high_latency: v.high_latency,
                    mode: v.mode,
                    armed: v.armed,
                    airborne: v.airborne,
                    lat: v.lat,
                    lon: v.lon,
                    has_position: v.has_position,
                    alt_rel: v.alt_rel,
                    climb: v.climb,
                    groundspeed: v.groundspeed,
                    airspeed: v.airspeed,
                    roll: v.roll,
                    pitch: v.pitch,
                    battery_remaining: v.battery_remaining,
                    gps_fix: v.gps_fix,
                    gps_sats: v.gps_sats,
                    has_home: v.has_home,
                    home_lat: v.home_lat,
                    home_lon: v.home_lon,
                    dist_to_home: v.dist_to_home,
                    mission_state: v.mission_state,
                    warning: v.warning,
                }
            })
            .collect()
    }

    fn run(&self, action: FleetAction, sysid: u8) -> Result<u64, String> {
        // Agent control is simulator only: checked again here, against the
        // vehicle as it is at the moment of sending.
        if !self.proven_simulator(sysid) {
            return Err(format!(
                "vehicleChanged: vehicle {sysid} is not the simulator that was checked"
            ));
        }
        self.gcs
            .fleet_run(action, vec![sysid])
            .map_err(|e| e.to_string())
    }

    fn job_is_current(&self, job: u64, sysid: u8) -> bool {
        self.gcs.fleet_job_is_current(job, sysid)
    }

    fn replaying(&self) -> bool {
        self.gcs.is_replaying()
    }

    fn view_only(&self) -> bool {
        self.gcs.view_only()
    }

    fn read_param(&self, sysid: u8, name: &str) -> Option<f64> {
        self.gcs.read_vehicle_param(sysid, name)
    }
}
