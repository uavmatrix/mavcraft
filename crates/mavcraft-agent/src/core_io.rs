//! The real vehicles: [`FleetIo`] over the core's `Gcs`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use mavcraft_core::autopilot::{Firmware, Kind, VehicleClass, Vtol};
use mavcraft_core::fleet::{FleetAction, FleetVehicle};
use mavcraft_core::Gcs;

use crate::model::{Fingerprint, VehicleView};
use crate::supervisor::FleetIo;

/// How long a simulator or VTOL answer is trusted before it is asked again.
const PROBE_TTL: Duration = Duration::from_secs(30);

#[derive(Clone, Default)]
struct Probe {
    simulator: Option<bool>,
    vtol: Option<bool>,
    at: Option<Instant>,
    running: bool,
}

pub struct CoreIo {
    gcs: Gcs,
    probes: Arc<Mutex<HashMap<String, Probe>>>,
}

impl CoreIo {
    pub fn new(gcs: Gcs) -> CoreIo {
        CoreIo {
            gcs,
            probes: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Whether the vehicle is a simulator and whether a plane hovers, asked
    /// in the background (parameters over its own link) and cached per
    /// vehicle, link and type, so a different vehicle on the same id is asked
    /// again.
    fn probe(&self, v: &FleetVehicle) -> Probe {
        let key = format!("{}@{}#{:?}{:?}", v.sysid, v.link, v.firmware, v.class);
        let mut map = self.probes.lock().unwrap();
        let p = map.entry(key.clone()).or_default();
        let stale = p.at.is_none_or(|t| t.elapsed() > PROBE_TTL);
        if stale && !p.running {
            p.running = true;
            let gcs = self.gcs.clone();
            let probes = self.probes.clone();
            let sysid = v.sysid;
            let fw = v.firmware;
            let plane = v.class == VehicleClass::Plane && fw == Firmware::ArduPilot;
            let _ = std::thread::Builder::new()
                .name(format!("agent-probe-{sysid}"))
                .spawn(move || {
                    let names: &[&str] = match fw {
                        Firmware::ArduPilot => &["SIM_SPEEDUP"],
                        Firmware::Px4 => &["SIM_BAT_DRAIN", "SIH_VEHICLE_TYPE"],
                        _ => &[],
                    };
                    let mut sim = if names.is_empty() { Some(false) } else { None };
                    for n in names {
                        if gcs.read_vehicle_param(sysid, n).is_some() {
                            sim = Some(true);
                            break;
                        }
                    }
                    // Asked and not found: not a simulator. Silent vehicles
                    // stay unknown (and so are refused).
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
                    let p = map.entry(key).or_default();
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
                    simulator: if v.sim { Some(true) } else { p.simulator },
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
                    warning: v.warning,
                }
            })
            .collect()
    }

    fn run(&self, action: FleetAction, sysid: u8) -> Result<u64, String> {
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
