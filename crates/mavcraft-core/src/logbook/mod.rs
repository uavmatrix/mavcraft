//! Flight logbook and maintenance records.
//!
//! Every flight of every vehicle in the fleet is logged by itself from arm to
//! disarm ([`tracker`]), against the aircraft (identified by its flight
//! controller's serial number when it reports one) and the pilot set in the
//! logbook. Aircraft keep their parts and service intervals, and a record of
//! the maintenance done on them.
//!
//! What is kept follows what aviation authorities ask operators to record:
//! - EU: Regulation (EU) 2019/947, UAS.SPEC.050(1)(g), asks operators in the
//!   specific category to keep records of their operations (including unusual
//!   technical or operational occurrences), of maintenance and of personnel
//!   qualifications for at least 3 years. The UK CAA's AMC to the same rule
//!   lists the fields: per flight the date, time and place of take-off and
//!   landing, duration, remote pilot, activity (operational authorisation,
//!   VLOS or BVLOS), incidents, defects and rectifications, repairs and
//!   configuration changes; for the pilot's own log also day or night.
//! - US: Part 107 has no logbook format; 14 CFR 107.7 says records must be
//!   shown on request, and AC 107-2A (7.2.1.1, 7.3.5) recommends recording
//!   repairs, modifications, overhauls and replacements with each
//!   component's time in service.
//!
//! The logbook is one JSON file (`logbook.json`), written whole after each
//! change through a temporary file, so a crash never leaves half a file.

pub mod sun;
pub mod tracker;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub use sun::{Light, NightRule};
pub use tracker::{Draft, EndReason, Sample, Tracker};

/// Version of the file format.
pub const VERSION: u32 = 1;

/// One flight.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Flight {
    pub id: String,
    /// [`Aircraft::key`].
    pub aircraft: String,
    /// MAVLink system id it flew with.
    pub sysid: u8,
    pub pilot: String,
    /// ms since 1970, UTC.
    pub arm_ms: i64,
    pub disarm_ms: i64,
    pub takeoff_ms: i64,
    pub landing_ms: i64,
    /// Airborne time, s.
    pub air_s: f64,
    pub takeoff: Option<LatLon>,
    pub landing: Option<LatLon>,
    pub max_alt_m: f64,
    pub max_dist_m: f64,
    pub distance_m: f64,
    pub max_speed: f64,
    /// Time without telemetry while armed, s.
    pub gap_s: f64,
    pub ended: EndReason,
    /// Telemetry log file (full path) that holds the flight.
    pub tlog: Option<String>,
    /// [`Site::name`] of the take-off place, or typed by the user.
    pub site: String,
    /// "VLOS", "EVLOS", "BVLOS" or empty.
    pub vlos: String,
    /// Operational authorisation, waiver or category the flight ran under.
    pub authorisation: String,
    /// What the flight was for.
    pub activity: String,
    pub remarks: String,
    /// An unusual technical or operational occurrence, incident or accident;
    /// empty when there was none.
    pub occurrence: String,
    /// From a simulator (demo, built-in SITL): not counted in totals or exports.
    pub simulated: bool,
    /// Typed in by hand rather than recorded.
    pub manual: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
pub struct LatLon {
    pub lat: f64,
    pub lon: f64,
}

impl From<(f64, f64)> for LatLon {
    fn from((lat, lon): (f64, f64)) -> Self {
        LatLon { lat, lon }
    }
}

/// One aircraft, by the serial number of its flight controller.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Aircraft {
    /// `fc:<hex>` (AUTOPILOT_VERSION uid2, else uid), `sys:<firmware>/<class>/<sysid>`
    /// when the vehicle reports no serial, `sim:…` for simulators.
    pub key: String,
    /// The user's name for it; empty until named.
    pub name: String,
    /// e.g. "ardupilot".
    pub firmware: String,
    /// e.g. "copter".
    pub class: String,
    /// MAV_TYPE.
    pub mav_type: u32,
    /// The flight controller serial (hex), when it reports one.
    pub fc_serial: String,
    /// Typed by the user: manufacturer and model.
    pub model: String,
    /// Typed by the user: the airframe's serial number.
    pub serial: String,
    /// Typed by the user: registration or operator marking.
    pub registration: String,
    /// Flight time and flights from before this logbook, s.
    pub base_air_s: f64,
    pub base_flights: u32,
    pub first_seen_ms: i64,
    pub last_sysid: u8,
    pub retired: bool,
    pub simulated: bool,
    pub parts: Vec<Part>,
}

/// A part or the airframe itself, with when it was last serviced.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Part {
    pub id: String,
    pub name: String,
    /// "airframe", "motor", "propeller", "esc", "battery", "gimbal",
    /// "camera", "sensor", "other".
    pub kind: String,
    /// Serial or batch number of the part.
    pub serial: String,
    /// Service (or replace) after this many flight hours, flights or days
    /// since the last service; none of them: tracked without reminders.
    pub every_hours: Option<f64>,
    pub every_flights: Option<u32>,
    pub every_days: Option<u32>,
    /// When it was last serviced, replaced or fitted, and the aircraft's
    /// totals at that moment. Worked out from `fitted_*` and the latest
    /// service-type record of the part, so deleting a record undoes it.
    pub since_ms: i64,
    pub since_air_s: f64,
    pub since_flights: u32,
    /// When it was fitted (added to the aircraft), with the totals then.
    pub fitted_ms: i64,
    pub fitted_air_s: f64,
    pub fitted_flights: u32,
    /// Taken off the aircraft but kept, because records name it.
    pub removed: bool,
}

/// A maintenance record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Record {
    pub id: String,
    pub aircraft: String,
    /// [`Part::id`], or empty for the aircraft as a whole.
    pub part: String,
    pub ms: i64,
    /// "inspection", "service", "replacement", "repair", "modification",
    /// "defect", "rectification", "configuration".
    pub action: String,
    pub text: String,
    /// Who did the work.
    pub by: String,
    /// The aircraft's totals when the work was done.
    pub air_s: f64,
    pub flights: u32,
}

impl Record {
    /// Work that restarts the part's service interval.
    pub fn resets_interval(&self) -> bool {
        matches!(
            self.action.as_str(),
            "service" | "replacement" | "repair" | "rectification"
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Pilot {
    pub name: String,
    /// Certificate or licence number.
    pub licence: String,
}

/// A named place: flights that take off within `radius_m` get its name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Site {
    pub id: String,
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub radius_m: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub night_rule: NightRule,
    /// Log simulator flights (shown with a "simulated" tag, never in totals).
    pub keep_simulated: bool,
    /// Operator name and number for exports (e.g. the EU operator registration).
    pub operator: String,
    pub operator_id: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            night_rule: NightRule::Civil,
            keep_simulated: true,
            operator: String::new(),
            operator_id: String::new(),
        }
    }
}

/// Everything in `logbook.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Data {
    pub version: u32,
    /// The pilot new flights are logged for.
    pub pilot: String,
    pub pilots: Vec<Pilot>,
    pub aircraft: BTreeMap<String, Aircraft>,
    /// Oldest first.
    pub flights: Vec<Flight>,
    pub records: Vec<Record>,
    pub sites: Vec<Site>,
    pub settings: Settings,
}

impl Default for Data {
    fn default() -> Self {
        Data {
            version: VERSION,
            pilot: String::new(),
            pilots: Vec::new(),
            aircraft: BTreeMap::new(),
            flights: Vec::new(),
            records: Vec::new(),
            sites: Vec::new(),
            settings: Settings::default(),
        }
    }
}

/// Who flew: what the core knows about the vehicle when a flight ends.
#[derive(Debug, Clone, Default)]
pub struct Who {
    pub key: String,
    pub sysid: u8,
    pub firmware: String,
    pub class: String,
    pub mav_type: u32,
    pub fc_serial: Option<String>,
    pub simulated: bool,
}

/// The aircraft key for a vehicle: its flight controller serial when known.
pub fn aircraft_key(
    serial: Option<&str>,
    firmware: &str,
    class: &str,
    sysid: u8,
    simulated: bool,
) -> String {
    match (simulated, serial) {
        // Simulators on one computer share a serial (ArduPilot SITL reads
        // the machine id), so they go by system id.
        (true, _) => format!("sim:{firmware}/{class}/{sysid}"),
        (false, Some(s)) => format!("fc:{s}"),
        (false, None) => format!("sys:{firmware}/{class}/{sysid}"),
    }
}

/// The flight controller serial from AUTOPILOT_VERSION: `uid2` when it isn't
/// all zero (the MAVLink spec: it supersedes `uid`), else `uid`, as hex.
/// ArduPilot sends uid 0 and its MCU's unique id in uid2; PX4 fills both.
pub fn fc_serial(uid: u64, uid2: &[u8; 18]) -> Option<String> {
    if uid2.iter().any(|b| *b != 0) {
        // Trailing zero bytes are padding (an STM32 id is 12 bytes).
        let end = uid2.iter().rposition(|b| *b != 0).map_or(0, |i| i + 1);
        Some(uid2[..end].iter().map(|b| format!("{b:02x}")).collect())
    } else if uid != 0 {
        Some(format!("{uid:016x}"))
    } else {
        None
    }
}

/// A change to the logbook from the UI.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Op {
    SetPilot {
        name: String,
    },
    SavePilots {
        pilots: Vec<Pilot>,
    },
    /// Rename a pilot everywhere: the list, the current pilot, their
    /// flights and the records they signed.
    RenamePilot {
        from: String,
        to: String,
    },
    /// Edit a flight, or add one typed by hand (`manual`, empty id).
    SaveFlight {
        flight: Flight,
    },
    DeleteFlight {
        id: String,
    },
    /// Edit an aircraft (name, numbers, base time, parts), or add one by hand.
    SaveAircraft {
        aircraft: Aircraft,
    },
    /// Remove an aircraft that has no flights.
    DeleteAircraft {
        key: String,
    },
    /// Add or edit a maintenance record. A new service, replacement, repair
    /// or rectification of a part restarts its interval.
    SaveRecord {
        record: Record,
    },
    DeleteRecord {
        id: String,
    },
    SaveSites {
        sites: Vec<Site>,
    },
    SaveSettings {
        settings: Settings,
    },
}

impl Data {
    /// Flights counted for this aircraft (not simulated) and their airborne
    /// time, s, including the time from before the logbook.
    pub fn totals(&self, key: &str) -> (u32, f64) {
        let a = self.aircraft.get(key);
        let (mut n, mut s) = a.map_or((0, 0.0), |a| (a.base_flights, a.base_air_s));
        for f in self
            .flights
            .iter()
            .filter(|f| f.aircraft == key && !f.simulated)
        {
            n += 1;
            s += f.air_s;
        }
        (n, s)
    }

    /// The site a take-off at `p` belongs to: the nearest one within its radius.
    pub fn site_at(&self, p: LatLon) -> Option<&Site> {
        self.sites
            .iter()
            .map(|s| (s, crate::state::haversine_m(s.lat, s.lon, p.lat, p.lon)))
            .filter(|(s, d)| *d <= s.radius_m.max(1.0))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(s, _)| s)
    }

    /// Log a finished flight. Returns its id, or None when it was simulated
    /// and simulated flights aren't kept.
    pub fn add_flight(&mut self, who: &Who, d: Draft) -> Option<String> {
        if who.simulated && !self.settings.keep_simulated {
            return None;
        }
        let a = self
            .aircraft
            .entry(who.key.clone())
            .or_insert_with(|| Aircraft {
                key: who.key.clone(),
                first_seen_ms: d.arm_ms,
                simulated: who.simulated,
                parts: vec![Part {
                    id: "airframe".into(),
                    name: String::new(),
                    kind: "airframe".into(),
                    since_ms: d.arm_ms,
                    fitted_ms: d.arm_ms,
                    ..Default::default()
                }],
                ..Default::default()
            });
        a.firmware = who.firmware.clone();
        a.class = who.class.clone();
        a.mav_type = who.mav_type;
        a.last_sysid = who.sysid;
        if let Some(s) = &who.fc_serial {
            a.fc_serial = s.clone();
        }
        let id = self.new_id("f", d.takeoff_ms);
        let takeoff = d.takeoff.map(LatLon::from);
        let site = takeoff
            .and_then(|p| self.site_at(p))
            .map(|s| s.name.clone())
            .unwrap_or_default();
        let f = Flight {
            id: id.clone(),
            aircraft: who.key.clone(),
            sysid: who.sysid,
            pilot: self.pilot.clone(),
            arm_ms: d.arm_ms,
            disarm_ms: d.disarm_ms,
            takeoff_ms: d.takeoff_ms,
            landing_ms: d.landing_ms,
            air_s: d.air_s,
            takeoff,
            landing: d.landing.map(LatLon::from),
            max_alt_m: d.max_alt_m,
            max_dist_m: d.max_dist_m,
            distance_m: d.distance_m,
            max_speed: d.max_speed,
            gap_s: d.gap_s,
            ended: d.ended,
            tlog: d.tlog,
            site,
            simulated: who.simulated,
            ..Default::default()
        };
        // Keep the list in take-off order (flights of several vehicles end
        // in any order).
        let at = self
            .flights
            .partition_point(|g| g.takeoff_ms <= f.takeoff_ms);
        self.flights.insert(at, f);
        self.recompute_parts(&who.key);
        Some(id)
    }

    /// A fresh id: prefix, time and a counter, unique in the logbook.
    fn new_id(&self, prefix: &str, ms: i64) -> String {
        let taken = |id: &str| {
            self.flights.iter().any(|f| f.id == id)
                || self.records.iter().any(|r| r.id == id)
                || self.sites.iter().any(|s| s.id == id)
                || self
                    .aircraft
                    .values()
                    .any(|a| a.parts.iter().any(|p| p.id == id))
        };
        let mut n = 0u32;
        loop {
            let id = format!("{prefix}-{ms}-{n}");
            if !taken(&id) {
                return id;
            }
            n += 1;
        }
    }

    /// The aircraft's totals at each of its records' time: what it had
    /// before the logbook plus its flights that took off by then. Worked out
    /// again whenever flights or records change, so a flight added or
    /// deleted afterwards (dated back), a record's date edited or the
    /// totals from before the logbook changed don't leave a record (and the
    /// part interval it restarts) at stale totals.
    /// The same for when each part was fitted. The airframe, and a part
    /// without that date, were there from the aircraft's first flight.
    fn restamp(&mut self, key: &str) {
        let (base_n, base_s) = self
            .aircraft
            .get(key)
            .map_or((0, 0.0), |a| (a.base_flights, a.base_air_s));
        let flights: Vec<(i64, f64)> = self
            .flights
            .iter()
            .filter(|f| f.aircraft == key && !f.simulated)
            .map(|f| (f.takeoff_ms, f.air_s))
            .collect();
        let at = |ms: i64| {
            let before = flights.iter().filter(|(t, _)| *t <= ms);
            (
                base_n + before.clone().count() as u32,
                base_s + before.map(|(_, s)| s).sum::<f64>(),
            )
        };
        for r in self.records.iter_mut().filter(|r| r.aircraft == key) {
            (r.flights, r.air_s) = at(r.ms);
        }
        if let Some(a) = self.aircraft.get_mut(key) {
            for p in a.parts.iter_mut() {
                if p.fitted_ms > 0 && p.kind != "airframe" {
                    (p.fitted_flights, p.fitted_air_s) = at(p.fitted_ms);
                }
            }
        }
    }

    /// Restamp records and parts of every aircraft (after flights change).
    fn recompute_all(&mut self) {
        let keys: Vec<String> = self.aircraft.keys().cloned().collect();
        for k in keys {
            self.recompute_parts(&k);
        }
    }

    /// Each part's last service: its latest service, replacement, repair or
    /// rectification record (not before it was fitted), else its fitting.
    fn recompute_parts(&mut self, key: &str) {
        self.restamp(key);
        let Some(a) = self.aircraft.get_mut(key) else {
            return;
        };
        for p in a.parts.iter_mut() {
            let last = self
                .records
                .iter()
                .filter(|r| {
                    r.aircraft == key
                        && r.part == p.id
                        && r.resets_interval()
                        && r.ms >= p.fitted_ms
                })
                .max_by_key(|r| r.ms);
            (p.since_ms, p.since_air_s, p.since_flights) = match last {
                Some(r) => (r.ms, r.air_s, r.flights),
                None => (p.fitted_ms, p.fitted_air_s, p.fitted_flights),
            };
        }
    }

    /// Apply a change from the UI. `now_ms`: the time for new records.
    pub fn apply(&mut self, op: Op, now_ms: i64) -> Result<(), String> {
        match op {
            Op::SetPilot { name } => {
                let name = name.trim().to_string();
                if !name.is_empty() && !self.pilots.iter().any(|p| p.name == name) {
                    self.pilots.push(Pilot {
                        name: name.clone(),
                        licence: String::new(),
                    });
                }
                self.pilot = name;
            }
            Op::SavePilots { pilots } => {
                self.pilots = pilots
                    .into_iter()
                    .filter(|p| !p.name.trim().is_empty())
                    .collect();
            }
            Op::RenamePilot { from, to } => {
                let to = to.trim().to_string();
                if to.is_empty() {
                    return Err("a pilot needs a name".into());
                }
                if to != from && self.pilots.iter().any(|p| p.name == to) {
                    return Err(format!("{to} is already a pilot"));
                }
                let p = self
                    .pilots
                    .iter_mut()
                    .find(|p| p.name == from)
                    .ok_or("no such pilot")?;
                p.name = to.clone();
                if self.pilot == from {
                    self.pilot = to.clone();
                }
                for f in self.flights.iter_mut().filter(|f| f.pilot == from) {
                    f.pilot = to.clone();
                }
                for r in self.records.iter_mut().filter(|r| r.by == from) {
                    r.by = to.clone();
                }
            }
            Op::SaveFlight { mut flight } => {
                if flight.landing_ms < flight.takeoff_ms {
                    return Err("landing is before take-off".into());
                }
                let Some(a) = self.aircraft.get(&flight.aircraft) else {
                    return Err("unknown aircraft".into());
                };
                // A flight typed by hand on a simulator's aircraft is simulated too.
                let simulated = a.simulated;
                if flight.id.is_empty() {
                    flight.simulated = simulated;
                    flight.id = self.new_id("f", flight.takeoff_ms);
                    flight.manual = true;
                    if flight.arm_ms == 0 {
                        flight.arm_ms = flight.takeoff_ms;
                    }
                    if flight.disarm_ms == 0 {
                        flight.disarm_ms = flight.landing_ms;
                    }
                    if flight.air_s <= 0.0 {
                        flight.air_s = (flight.landing_ms - flight.takeoff_ms) as f64 / 1000.0;
                    }
                    let at = self
                        .flights
                        .partition_point(|g| g.takeoff_ms <= flight.takeoff_ms);
                    self.flights.insert(at, flight);
                } else {
                    let f = self
                        .flights
                        .iter_mut()
                        .find(|f| f.id == flight.id)
                        .ok_or("no such flight")?;
                    if f.manual {
                        *f = Flight {
                            manual: true,
                            simulated,
                            ..flight
                        };
                    } else {
                        // A recorded flight keeps what was measured; only
                        // what the user adds about it changes.
                        f.pilot = flight.pilot;
                        f.site = flight.site;
                        f.vlos = flight.vlos;
                        f.authorisation = flight.authorisation;
                        f.activity = flight.activity;
                        f.remarks = flight.remarks;
                        f.occurrence = flight.occurrence;
                    }
                    self.flights.sort_by_key(|f| f.takeoff_ms);
                }
                self.recompute_all();
            }
            Op::DeleteFlight { id } => {
                let before = self.flights.len();
                self.flights.retain(|f| f.id != id);
                if self.flights.len() == before {
                    return Err("no such flight".into());
                }
                self.recompute_all();
            }
            Op::SaveAircraft { mut aircraft } => {
                if aircraft.key.is_empty() {
                    aircraft.key = self.new_id("manual", now_ms);
                    aircraft.first_seen_ms = now_ms;
                }
                let old = self
                    .aircraft
                    .get(&aircraft.key)
                    .map(|a| a.parts.clone())
                    .unwrap_or_default();
                let mut seen = std::collections::BTreeSet::new();
                for p in aircraft.parts.iter_mut() {
                    match old.iter().find(|o| o.id == p.id && !p.id.is_empty()) {
                        // Known part: when it was fitted doesn't change here.
                        Some(o) => {
                            p.fitted_ms = o.fitted_ms;
                            p.fitted_air_s = o.fitted_air_s;
                            p.fitted_flights = o.fitted_flights;
                            p.removed = false;
                        }
                        // New part: fitted when the UI says (now, at the
                        // aircraft's totals now).
                        None => {
                            p.fitted_ms = p.since_ms;
                            p.fitted_air_s = p.since_air_s;
                            p.fitted_flights = p.since_flights;
                        }
                    }
                    if p.id.is_empty() || !seen.insert(p.id.clone()) {
                        p.id = self.new_id("p", now_ms);
                        while !seen.insert(p.id.clone()) {
                            p.id = format!("{}x", p.id);
                        }
                    }
                }
                // A part taken off that records name stays, marked removed,
                // so those records still say which part the work was on.
                for o in old {
                    if !seen.contains(&o.id)
                        && self
                            .records
                            .iter()
                            .any(|r| r.aircraft == aircraft.key && r.part == o.id)
                    {
                        seen.insert(o.id.clone());
                        aircraft.parts.push(Part { removed: true, ..o });
                    }
                }
                let key = aircraft.key.clone();
                self.aircraft.insert(key.clone(), aircraft);
                self.recompute_parts(&key);
            }
            Op::DeleteAircraft { key } => {
                if self.flights.iter().any(|f| f.aircraft == key) {
                    return Err("the aircraft has flights".into());
                }
                self.aircraft.remove(&key).ok_or("no such aircraft")?;
                self.records.retain(|r| r.aircraft != key);
            }
            Op::SaveRecord { mut record } => {
                if !self.aircraft.contains_key(&record.aircraft) {
                    return Err("unknown aircraft".into());
                }
                let new = record.id.is_empty();
                if new {
                    record.id = self.new_id("r", now_ms);
                    if record.ms == 0 {
                        record.ms = now_ms;
                    }
                    let (n, s) = self.totals(&record.aircraft);
                    // The totals at the time of the work (it may be dated back).
                    let later = |f: &&Flight| {
                        f.aircraft == record.aircraft && !f.simulated && f.takeoff_ms > record.ms
                    };
                    let after: Vec<&Flight> = self.flights.iter().filter(later).collect();
                    record.flights = n - after.len() as u32;
                    record.air_s = s - after.iter().map(|f| f.air_s).sum::<f64>();
                }
                if !record.part.is_empty()
                    && !self.aircraft[&record.aircraft]
                        .parts
                        .iter()
                        .any(|p| p.id == record.part)
                {
                    return Err("no such part".into());
                }
                match self.records.iter_mut().find(|r| r.id == record.id) {
                    Some(r) => *r = record,
                    None => self.records.push(record),
                }
                self.records.sort_by_key(|r| r.ms);
                // All aircraft: an edited record may have moved to another one.
                self.recompute_all();
            }
            Op::DeleteRecord { id } => {
                let i = self
                    .records
                    .iter()
                    .position(|r| r.id == id)
                    .ok_or("no such record")?;
                let r = self.records.remove(i);
                self.recompute_parts(&r.aircraft);
            }
            Op::SaveSites { sites } => {
                let mut sites: Vec<Site> = sites
                    .into_iter()
                    .filter(|s| !s.name.trim().is_empty())
                    .collect();
                for (i, site) in sites.iter_mut().enumerate() {
                    if site.id.is_empty() {
                        site.id = format!("s-{now_ms}-{i}");
                    }
                }
                self.sites = sites;
            }
            Op::SaveSettings { settings } => self.settings = settings,
        }
        Ok(())
    }
}

/// The logbook file and what it holds.
#[derive(Debug, Default)]
pub struct Book {
    path: Option<PathBuf>,
    pub data: Data,
    /// Why the file couldn't be read or written, for the UI.
    pub error: Option<String>,
    /// The file is there but couldn't be read or kept aside: never saved over.
    locked: bool,
}

impl Book {
    /// Open `path` (a missing file is an empty logbook). A file that can't be
    /// parsed is moved aside as `logbook.json.bad-<ms>` rather than overwritten.
    pub fn open(path: PathBuf, now_ms: i64) -> Book {
        let mut b = Book {
            path: Some(path.clone()),
            ..Default::default()
        };
        match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<Data>(&bytes) {
                Ok(mut d) => {
                    // Files from before records were restamped on every
                    // change may hold stale totals.
                    d.recompute_all();
                    b.data = d;
                }
                Err(e) => {
                    let aside = path.with_extension(format!("json.bad-{now_ms}"));
                    match std::fs::rename(&path, &aside) {
                        Ok(()) => {
                            b.error = Some(format!(
                                "logbook unreadable ({e}); kept as {}",
                                aside.display()
                            ))
                        }
                        // Couldn't move it aside: never write over it.
                        Err(m) => {
                            b.locked = true;
                            b.error = Some(format!(
                                "logbook unreadable ({e}) and could not be kept aside ({m}); not saving until it is fixed or moved"
                            ));
                        }
                    }
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            // There but unreadable (permissions, locked): never write over it.
            Err(e) => {
                b.locked = true;
                b.error = Some(format!("logbook unreadable: {e}; not saving over it"));
            }
        }
        b
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// Write the file: a temporary file next to it, then renamed over it.
    pub fn save(&mut self) -> Result<(), String> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if self.locked {
            return Err(self
                .error
                .clone()
                .unwrap_or_else(|| "logbook not saved".into()));
        }
        let r = (|| -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension("json.tmp");
            let text = serde_json::to_string_pretty(&self.data).map_err(std::io::Error::other)?;
            {
                use std::io::Write;
                let mut f = std::fs::File::create(&tmp)?;
                f.write_all(text.as_bytes())?;
                f.sync_all()?;
            }
            std::fs::rename(&tmp, path)
        })();
        self.error = r.as_ref().err().map(|e| format!("logbook not saved: {e}"));
        r.map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(takeoff_ms: i64, air_s: f64) -> Draft {
        Draft {
            arm_ms: takeoff_ms - 1000,
            disarm_ms: takeoff_ms + (air_s * 1000.0) as i64 + 1000,
            takeoff_ms,
            landing_ms: takeoff_ms + (air_s * 1000.0) as i64,
            air_s,
            takeoff: Some((60.0, 10.0)),
            landing: Some((60.0, 10.0)),
            max_alt_m: 30.0,
            max_dist_m: 100.0,
            distance_m: 400.0,
            max_speed: 8.0,
            gap_s: 0.0,
            tlog: None,
            ended: EndReason::Disarmed,
        }
    }

    fn who(key: &str) -> Who {
        Who {
            key: key.into(),
            sysid: 1,
            firmware: "ardupilot".into(),
            class: "copter".into(),
            mav_type: 2,
            fc_serial: Some("abc".into()),
            simulated: false,
        }
    }

    #[test]
    fn serial_prefers_uid2_and_drops_padding() {
        let mut uid2 = [0u8; 18];
        uid2[..12].copy_from_slice(&[
            0x30, 0, 0x3a, 0, 0x0d, 0x51, 0x36, 0x34, 0x32, 0x32, 0x37, 0x31,
        ]);
        assert_eq!(
            fc_serial(7, &uid2).as_deref(),
            Some("30003a000d51363432323731")
        );
        assert_eq!(
            fc_serial(0x1234, &[0; 18]).as_deref(),
            Some("0000000000001234")
        );
        assert_eq!(fc_serial(0, &[0; 18]), None);
    }

    #[test]
    fn keys_by_serial_and_simulators_by_sysid() {
        assert_eq!(
            aircraft_key(Some("ab"), "ardupilot", "copter", 3, false),
            "fc:ab"
        );
        assert_eq!(
            aircraft_key(None, "px4", "plane", 3, false),
            "sys:px4/plane/3"
        );
        assert_eq!(
            aircraft_key(Some("ab"), "ardupilot", "copter", 3, true),
            "sim:ardupilot/copter/3"
        );
    }

    #[test]
    fn flights_are_logged_for_the_pilot_and_counted() {
        let mut d = Data::default();
        d.apply(
            Op::SetPilot {
                name: " Kari ".into(),
            },
            0,
        )
        .unwrap();
        d.add_flight(&who("fc:abc"), draft(2_000_000, 600.0))
            .unwrap();
        d.add_flight(&who("fc:abc"), draft(1_000_000, 300.0))
            .unwrap();
        let mut sim = who("sim:x");
        sim.simulated = true;
        d.add_flight(&sim, draft(3_000_000, 60.0)).unwrap();
        assert_eq!(d.flights.len(), 3);
        // In take-off order.
        assert_eq!(d.flights[0].takeoff_ms, 1_000_000);
        assert_eq!(d.flights[0].pilot, "Kari");
        assert_eq!(d.pilots.len(), 1);
        assert_eq!(d.totals("fc:abc"), (2, 900.0));
        // Simulated flights don't count, and can be left out entirely.
        assert_eq!(d.totals("sim:x"), (0, 0.0));
        d.settings.keep_simulated = false;
        assert_eq!(d.add_flight(&sim, draft(4_000_000, 60.0)), None);
        // The aircraft starts with an airframe item.
        assert_eq!(d.aircraft["fc:abc"].parts[0].kind, "airframe");
        assert_eq!(d.aircraft["fc:abc"].fc_serial, "abc");
    }

    #[test]
    fn take_off_inside_a_site_gets_its_name() {
        let mut d = Data::default();
        let near = Site {
            id: String::new(),
            name: "Field".into(),
            lat: 60.0005,
            lon: 10.0,
            radius_m: 200.0,
        };
        let far = Site {
            name: "Far".into(),
            lat: 61.0,
            ..near.clone()
        };
        d.apply(
            Op::SaveSites {
                sites: vec![far, near],
            },
            5,
        )
        .unwrap();
        let id = d.add_flight(&who("fc:abc"), draft(1, 100.0)).unwrap();
        assert_eq!(d.flights.iter().find(|f| f.id == id).unwrap().site, "Field");
        assert!(d.sites.iter().all(|s| !s.id.is_empty()));
    }

    #[test]
    fn recorded_flights_keep_their_measurements() {
        let mut d = Data::default();
        let id = d.add_flight(&who("fc:abc"), draft(1_000, 100.0)).unwrap();
        let mut f = d.flights[0].clone();
        f.air_s = 9999.0;
        f.remarks = "Inspection of mast 4".into();
        f.vlos = "VLOS".into();
        d.apply(Op::SaveFlight { flight: f }, 0).unwrap();
        let g = d.flights.iter().find(|f| f.id == id).unwrap();
        assert_eq!(g.air_s, 100.0);
        assert_eq!(g.remarks, "Inspection of mast 4");
        assert_eq!(g.vlos, "VLOS");
    }

    #[test]
    fn manual_flights_need_a_known_aircraft_and_sane_times() {
        let mut d = Data::default();
        d.add_flight(&who("fc:abc"), draft(1_000, 100.0)).unwrap();
        let f = Flight {
            aircraft: "fc:abc".into(),
            takeoff_ms: 10_000,
            landing_ms: 70_000,
            ..Default::default()
        };
        d.apply(Op::SaveFlight { flight: f.clone() }, 0).unwrap();
        let m = d.flights.iter().find(|f| f.manual).unwrap();
        assert_eq!(m.air_s, 60.0);
        let bad = Flight {
            landing_ms: 5_000,
            ..f.clone()
        };
        assert!(d.apply(Op::SaveFlight { flight: bad }, 0).is_err());
        let nobody = Flight {
            aircraft: "fc:zzz".into(),
            ..f
        };
        assert!(d.apply(Op::SaveFlight { flight: nobody }, 0).is_err());
    }

    #[test]
    fn a_service_restarts_the_part_interval_at_the_totals_then() {
        let mut d = Data::default();
        d.add_flight(&who("fc:abc"), draft(1_000_000, 3600.0))
            .unwrap();
        d.add_flight(&who("fc:abc"), draft(9_000_000, 1800.0))
            .unwrap();
        let mut a = d.aircraft["fc:abc"].clone();
        a.parts.push(Part {
            name: "Front left motor".into(),
            kind: "motor".into(),
            every_hours: Some(50.0),
            ..Default::default()
        });
        d.apply(Op::SaveAircraft { aircraft: a }, 1).unwrap();
        let motor = d.aircraft["fc:abc"].parts[1].id.clone();
        assert!(!motor.is_empty());
        // Replaced between the two flights.
        let r = Record {
            aircraft: "fc:abc".into(),
            part: motor.clone(),
            ms: 5_000_000,
            action: "replacement".into(),
            ..Default::default()
        };
        d.apply(Op::SaveRecord { record: r }, 10_000_000).unwrap();
        let p = &d.aircraft["fc:abc"].parts[1];
        assert_eq!(
            (p.since_ms, p.since_air_s, p.since_flights),
            (5_000_000, 3600.0, 1)
        );
        assert_eq!(d.records[0].air_s, 3600.0);
        // An inspection is recorded but doesn't restart the interval.
        let r = Record {
            aircraft: "fc:abc".into(),
            part: motor,
            ms: 9_500_000,
            action: "inspection".into(),
            ..Default::default()
        };
        d.apply(Op::SaveRecord { record: r }, 10_000_000).unwrap();
        assert_eq!(d.aircraft["fc:abc"].parts[1].since_ms, 5_000_000);

        // Deleting the replacement undoes it: back to when it was fitted.
        let id = d
            .records
            .iter()
            .find(|r| r.action == "replacement")
            .unwrap()
            .id
            .clone();
        d.apply(Op::DeleteRecord { id }, 10_000_000).unwrap();
        let p = &d.aircraft["fc:abc"].parts[1];
        assert_eq!((p.since_ms, p.since_air_s, p.since_flights), (0, 0.0, 0));

        // Taking the motor off keeps it, marked removed, since a record names it.
        let mut a = d.aircraft["fc:abc"].clone();
        a.parts.truncate(1);
        d.apply(Op::SaveAircraft { aircraft: a }, 11_000_000)
            .unwrap();
        let parts = &d.aircraft["fc:abc"].parts;
        assert_eq!(parts.len(), 2);
        assert!(parts[1].removed && parts[1].name == "Front left motor");
    }

    #[test]
    fn a_new_part_is_not_worn_by_hours_added_from_before_it() {
        let mut d = Data::default();
        d.add_flight(&who("fc:abc"), draft(1_000_000, 3600.0))
            .unwrap();
        let mut a = d.aircraft["fc:abc"].clone();
        a.parts.push(Part {
            kind: "propeller".into(),
            every_hours: Some(50.0),
            since_ms: 5_000_000,
            since_air_s: 3600.0,
            since_flights: 1,
            ..Default::default()
        });
        d.apply(Op::SaveAircraft { aircraft: a }, 5_000_000)
            .unwrap();
        let since = |d: &Data, i: usize| {
            let p = &d.aircraft["fc:abc"].parts[i];
            (p.since_flights, p.since_air_s)
        };
        assert_eq!(since(&d, 1), (1, 3600.0));

        // 60 h flown before MavCraft, typed in after the propeller was fitted.
        let mut a = d.aircraft["fc:abc"].clone();
        a.base_flights = 100;
        a.base_air_s = 216_000.0;
        d.apply(Op::SaveAircraft { aircraft: a }, 6_000_000)
            .unwrap();
        assert_eq!(since(&d, 1), (101, 219_600.0));
        // They do count on the airframe.
        assert_eq!(since(&d, 0), (0, 0.0));

        // A flight from before the propeller, typed in later.
        let f = Flight {
            aircraft: "fc:abc".into(),
            takeoff_ms: 2_000_000,
            landing_ms: 2_600_000,
            ..Default::default()
        };
        d.apply(Op::SaveFlight { flight: f }, 7_000_000).unwrap();
        assert_eq!(since(&d, 1), (102, 220_200.0));
        // One after it wears it.
        d.add_flight(&who("fc:abc"), draft(8_000_000, 600.0))
            .unwrap();
        assert_eq!(since(&d, 1), (102, 220_200.0));
    }

    #[test]
    fn records_follow_flights_dated_back_deleted_or_moved() {
        let mut d = Data::default();
        d.add_flight(&who("fc:abc"), draft(1_000_000, 3600.0))
            .unwrap();
        let mut a = d.aircraft["fc:abc"].clone();
        a.parts.push(Part {
            name: "Motor".into(),
            kind: "motor".into(),
            every_hours: Some(50.0),
            ..Default::default()
        });
        d.apply(Op::SaveAircraft { aircraft: a }, 1).unwrap();
        let motor = d.aircraft["fc:abc"].parts[1].id.clone();
        let r = Record {
            aircraft: "fc:abc".into(),
            part: motor,
            ms: 5_000_000,
            action: "service".into(),
            ..Default::default()
        };
        d.apply(Op::SaveRecord { record: r }, 6_000_000).unwrap();
        assert_eq!((d.records[0].flights, d.records[0].air_s), (1, 3600.0));

        // A flight typed in afterwards, before the service: the service
        // happened at 2 flights, so the motor's interval starts there.
        let f = Flight {
            aircraft: "fc:abc".into(),
            takeoff_ms: 2_000_000,
            landing_ms: 2_600_000,
            ..Default::default()
        };
        d.apply(Op::SaveFlight { flight: f }, 7_000_000).unwrap();
        assert_eq!((d.records[0].flights, d.records[0].air_s), (2, 4200.0));
        let p = &d.aircraft["fc:abc"].parts[1];
        assert_eq!((p.since_flights, p.since_air_s), (2, 4200.0));

        // Deleting it again puts the record back.
        let id = d.flights.iter().find(|f| f.manual).unwrap().id.clone();
        d.apply(Op::DeleteFlight { id }, 8_000_000).unwrap();
        assert_eq!((d.records[0].flights, d.records[0].air_s), (1, 3600.0));

        // Hours from before the logbook count at the record too.
        let mut a = d.aircraft["fc:abc"].clone();
        a.base_flights = 10;
        a.base_air_s = 36_000.0;
        d.apply(Op::SaveAircraft { aircraft: a }, 9_000_000)
            .unwrap();
        assert_eq!((d.records[0].flights, d.records[0].air_s), (11, 39_600.0));

        // Moving the record's date before the first flight.
        let mut r = d.records[0].clone();
        r.ms = 500_000;
        d.apply(Op::SaveRecord { record: r }, 9_500_000).unwrap();
        assert_eq!((d.records[0].flights, d.records[0].air_s), (10, 36_000.0));
    }

    #[test]
    fn renaming_a_pilot_follows_their_flights_and_records() {
        let mut d = Data::default();
        d.apply(
            Op::SetPilot {
                name: "Kari".into(),
            },
            0,
        )
        .unwrap();
        d.add_flight(&who("fc:abc"), draft(1_000, 100.0)).unwrap();
        d.records.push(Record {
            aircraft: "fc:abc".into(),
            by: "Kari".into(),
            ..Default::default()
        });
        d.apply(Op::SetPilot { name: "Ola".into() }, 0).unwrap();
        assert!(d
            .apply(
                Op::RenamePilot {
                    from: "Kari".into(),
                    to: "Ola".into()
                },
                0
            )
            .is_err());
        d.apply(
            Op::SetPilot {
                name: "Kari".into(),
            },
            0,
        )
        .unwrap();
        d.apply(
            Op::RenamePilot {
                from: "Kari".into(),
                to: "Kari Hansen".into(),
            },
            0,
        )
        .unwrap();
        assert_eq!(d.pilot, "Kari Hansen");
        assert_eq!(d.flights[0].pilot, "Kari Hansen");
        assert_eq!(d.records[0].by, "Kari Hansen");
        assert!(d.pilots.iter().any(|p| p.name == "Kari Hansen"));
        assert!(!d.pilots.iter().any(|p| p.name == "Kari"));
    }

    #[test]
    fn a_manual_flight_on_a_simulated_aircraft_is_simulated() {
        let mut d = Data::default();
        let mut w = who("sim:ardupilot/copter/2");
        w.simulated = true;
        d.add_flight(&w, draft(1_000, 100.0)).unwrap();
        let f = Flight {
            aircraft: "sim:ardupilot/copter/2".into(),
            takeoff_ms: 10_000,
            landing_ms: 70_000,
            ..Default::default()
        };
        d.apply(Op::SaveFlight { flight: f }, 0).unwrap();
        assert!(d.flights.iter().all(|f| f.simulated));
        // Edited by hand, it stays simulated whatever the UI sends.
        let mut f = d.flights.iter().find(|f| f.manual).unwrap().clone();
        f.simulated = false;
        d.apply(Op::SaveFlight { flight: f }, 0).unwrap();
        assert!(d.flights.iter().all(|f| f.simulated));
    }

    #[test]
    fn aircraft_with_flights_cannot_be_deleted() {
        let mut d = Data::default();
        d.add_flight(&who("fc:abc"), draft(1_000, 100.0)).unwrap();
        assert!(d
            .apply(
                Op::DeleteAircraft {
                    key: "fc:abc".into()
                },
                0
            )
            .is_err());
        let id = d.flights[0].id.clone();
        d.apply(Op::DeleteFlight { id }, 0).unwrap();
        d.apply(
            Op::DeleteAircraft {
                key: "fc:abc".into(),
            },
            0,
        )
        .unwrap();
    }

    #[test]
    fn the_file_round_trips_and_a_bad_file_is_kept_aside() {
        let dir = std::env::temp_dir().join(format!("mavcraft-logbook-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("logbook.json");
        let mut b = Book::open(path.clone(), 1);
        assert!(b.error.is_none());
        b.data.add_flight(&who("fc:abc"), draft(1_000, 100.0));
        b.save().unwrap();
        let again = Book::open(path.clone(), 2);
        assert_eq!(again.data, b.data);
        std::fs::write(&path, "{ not json").unwrap();
        let bad = Book::open(path.clone(), 3);
        assert!(bad.error.is_some());
        assert!(dir.join("logbook.json.bad-3").exists());
        assert!(bad.data.flights.is_empty());
        // Not UTF-8 at all: kept aside the same way.
        std::fs::write(&path, [0xff, 0xfe, 0x00, 0x7b]).unwrap();
        let bad = Book::open(path.clone(), 4);
        assert!(bad.error.is_some());
        assert!(dir.join("logbook.json.bad-4").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_record_moved_to_another_aircraft_updates_both() {
        let mut d = Data::default();
        d.add_flight(&who("fc:abc"), draft(1_000_000, 3600.0))
            .unwrap();
        let mut other = who("fc:def");
        other.fc_serial = Some("def".into());
        d.add_flight(&other, draft(2_000_000, 600.0)).unwrap();
        d.add_flight(&other, draft(3_000_000, 600.0)).unwrap();
        let mut a = d.aircraft["fc:abc"].clone();
        a.parts.push(Part {
            name: "Motor".into(),
            kind: "motor".into(),
            every_hours: Some(50.0),
            ..Default::default()
        });
        d.apply(Op::SaveAircraft { aircraft: a }, 1).unwrap();
        let motor = d.aircraft["fc:abc"].parts[1].id.clone();
        let r = Record {
            aircraft: "fc:abc".into(),
            part: motor,
            ms: 5_000_000,
            action: "service".into(),
            ..Default::default()
        };
        d.apply(Op::SaveRecord { record: r }, 6_000_000).unwrap();
        let p = &d.aircraft["fc:abc"].parts[1];
        assert_eq!((p.since_ms, p.since_flights), (5_000_000, 1));

        // Logged on the wrong aircraft: moved to the other one (no part there).
        let mut r = d.records[0].clone();
        r.aircraft = "fc:def".into();
        r.part = String::new();
        d.apply(Op::SaveRecord { record: r }, 7_000_000).unwrap();
        // The first aircraft's motor counts from its fitting again.
        let p = &d.aircraft["fc:abc"].parts[1];
        assert_eq!((p.since_ms, p.since_air_s, p.since_flights), (0, 0.0, 0));
        // The record holds the other aircraft's totals at its time.
        assert_eq!((d.records[0].flights, d.records[0].air_s), (2, 1200.0));
    }

    #[test]
    fn a_file_with_stale_record_totals_is_put_right_on_open() {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-logbook-stale-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("logbook.json");
        let mut d = Data::default();
        d.add_flight(&who("fc:abc"), draft(1_000, 100.0));
        d.add_flight(&who("fc:abc"), draft(500_000, 50.0));
        d.records.push(Record {
            id: "r-1".into(),
            aircraft: "fc:abc".into(),
            ms: 1_000_000,
            action: "inspection".into(),
            air_s: 100.0,
            flights: 1,
            ..Default::default()
        });
        std::fs::write(&path, serde_json::to_vec(&d).unwrap()).unwrap();
        let b = Book::open(path, 1);
        assert_eq!(
            (b.data.records[0].flights, b.data.records[0].air_s),
            (2, 150.0)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unreadable_file_that_cant_be_kept_aside_is_never_saved_over() {
        let dir =
            std::env::temp_dir().join(format!("mavcraft-logbook-lock-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        // A non-empty folder already holds the aside name, so the bad file
        // can't be renamed out of the way.
        std::fs::create_dir_all(dir.join("logbook.json.bad-5")).unwrap();
        std::fs::create_dir_all(dir.join("logbook.json.bad-5").join("x")).unwrap();
        let path = dir.join("logbook.json");
        std::fs::write(&path, "{ not json").unwrap();
        let mut b = Book::open(path.clone(), 5);
        assert!(b.error.is_some());
        b.data.add_flight(&who("fc:abc"), draft(1_000, 100.0));
        assert!(b.save().is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
