//! Multi-vehicle support: every vehicle heard on any link, keyed by MAVLink
//! system id, plus fleet commands that address vehicles one by one and report
//! each vehicle's progress (sent, retrying, accepted, confirmed, failed).
//!
//! The rest of the core still acts on one *active* vehicle; the fleet keeps a
//! full state for every vehicle so the active one can be switched instantly.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::Ordering;
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Weak};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;
use num_traits::FromPrimitive;
use serde::{Deserialize, Serialize};

use crate::autopilot::{
    self, same_vehicle, Commands, Firmware, FlightMode, Kind, Land, Orbit, OrbitMethod, Takeoff,
    VehicleClass, Vtol,
};
use crate::gcs::logbook::FcSerial;
use crate::gcs::{refusal_reason, CoreEvent, Gcs, LinkRef, GCS_SYSID};
use crate::link::Connection;
use crate::logging::OpKind;
use crate::mission::{MissionItem, MissionType};
use crate::param_names::{self, Convert};
use crate::params::{self, ParamStore};
use crate::state::{haversine_m, Telemetry, VehicleState};
use crate::statustext::Heard;
use crate::Error;

/// After this long without a message a vehicle's link is stale, then lost.
pub const STALE_AFTER: Duration = Duration::from_secs(2);
pub const LOST_AFTER: Duration = Duration::from_secs(5);
/// A component heard on the vehicle's own link this recently sends copies on
/// the other links. Longer than between two messages of a quiet one.
const COPY_AFTER: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkHealth {
    Ok,
    Stale,
    Lost,
}

/// Which vehicle a fleet entry is, as far as the ground station can tell:
/// changes when it leaves and joins again, goes quiet and comes back, or
/// says another serial. See [`Gcs::fleet_identity`].
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FleetIdentity {
    pub generation: u64,
    pub gaps: u64,
    pub serial: Option<String>,
}

/// Silence after which a vehicle heard again may be another one.
const QUIET_GAP: Duration = Duration::from_millis(2500);

pub(crate) struct Entry {
    pub(crate) compid: u8,
    pub(crate) firmware: Firmware,
    pub(crate) class: VehicleClass,
    pub(crate) link_id: u32,
    pub(crate) link_url: String,
    pub(crate) conn: Arc<Connection>,
    pub(crate) state: VehicleState,
    pub(crate) last_seen: Instant,
    pub(crate) health: LinkHealth,
    /// Parameters downloaded while this vehicle was active, kept for the next switch.
    pub(crate) params: Option<ParamStore>,
    /// What an ArduPilot plane said about itself, for while its parameters
    /// aren't here: it has never been the active vehicle, or just became it.
    pub(crate) plane: PlaneFacts,
    /// Latest warning or error text (severity <= 4) and when it came.
    pub(crate) warning: Option<(Instant, String)>,
    /// Paused by our Pause while flying a mission: how, and the mode it shows
    /// while paused. Forgotten once the mode changes (see [`Entry::paused_now`]).
    pub(crate) paused: Option<(PauseHow, String)>,
    /// An ArduPlane flew an orbit in the Guided session it is still in:
    /// Guided keeps the orbit's radius and direction for the points after it.
    pub(crate) guided_radius: bool,
    /// Its own link is a high latency (satellite) link: slower health limits.
    pub(crate) hl_primary: bool,
    /// A high latency link that also reaches it, taken over when its own
    /// link is lost.
    pub(crate) hl: Option<HlRoute>,
    /// The ordinary link it had before that link closed and it moved to
    /// the high latency one: heard there again, it moves back.
    pub(crate) left_url: Option<String>,
    /// Its flight controller's serial number, for the logbook.
    pub(crate) fc: FcSerial,
    /// When it started, to tell a second link to it from another vehicle
    /// (see [`Who::is_same`]).
    pub(crate) started: Option<Started>,
    /// It joined on one of the app's own simulators' links. Kept with the
    /// vehicle: the link's mark goes when the link starts closing, while the
    /// vehicle is still in the fleet and its flight not yet logged.
    pub(crate) simulated: bool,
}

/// The two parameters that decide how an ArduPilot plane takes off: whether
/// it is a QuadPlane, and the height its TAKEOFF mode climbs to. A plane is
/// asked for them when it joins, and every PARAM_VALUE it sends keeps them
/// current, so the fleet list has them for a plane that isn't the active
/// vehicle: without them the app could only offer ArduPlane's default height,
/// and a takeoff would write that over the plane's own.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct PlaneFacts {
    pub(crate) q_enable: Option<f64>,
    pub(crate) takeoff_alt: Option<f64>,
}

impl PlaneFacts {
    fn apply(&mut self, fw: Firmware, p: &PARAM_VALUE_DATA) {
        let value = || params::decode(fw, p.param_type as u8, p.param_value);
        match params::id_str(&p.param_id).as_str() {
            "Q_ENABLE" => self.q_enable = Some(value()),
            crate::gcs::PLANE_TAKEOFF_ALT => self.takeoff_alt = Some(value()),
            _ => {}
        }
    }
}

impl Entry {
    /// Whether [`PlaneFacts`] are kept for it.
    fn is_ardupilot_plane(&self) -> bool {
        self.firmware == Firmware::ArduPilot && self.class == VehicleClass::Plane
    }

    /// How the vehicle was paused, while it is still paused: in the same
    /// mode as right after the pause, and armed. Anything else (the pilot or
    /// a failsafe changed mode) forgets it, so Continue never restarts a
    /// mission someone else stopped.
    fn paused_now(&mut self, t: &Telemetry) -> Option<PauseHow> {
        match &self.paused {
            Some((how, mode)) if t.armed && t.mode.eq_ignore_ascii_case(mode) => Some(*how),
            Some(_) => {
                self.paused = None;
                None
            }
            None => None,
        }
    }
}

/// The backup high latency link of a vehicle.
pub(crate) struct HlRoute {
    pub(crate) link_id: u32,
    pub(crate) url: String,
    pub(crate) conn: Arc<Connection>,
    /// Last message from the vehicle over it.
    pub(crate) last_seen: Instant,
}

impl Entry {
    /// Heard over its high latency link now: its own link is a high latency
    /// one, or its own link is lost and the backup is not.
    pub(crate) fn on_hl(&self) -> bool {
        self.hl_primary || self.hl_takeover()
    }

    /// Its own link is lost and the backup high latency link is heard.
    pub(crate) fn hl_takeover(&self) -> bool {
        self.hl.as_ref().is_some_and(|r| {
            self.last_seen.elapsed() > LOST_AFTER
                && r.last_seen.elapsed() < crate::high_latency::LOST_AFTER
        })
    }

    /// Whether a message from `link_id` is this vehicle on a link it is
    /// using now (its own, or the backup during a takeover).
    pub(crate) fn heard_on(&self, link_id: u32) -> bool {
        self.link_id == link_id
            || (self.hl_takeover() && self.hl.as_ref().is_some_and(|r| r.link_id == link_id))
    }

    /// Time since the vehicle was last heard on the link it is using.
    fn route_age(&self) -> Duration {
        match &self.hl {
            Some(r) if self.hl_takeover() => r.last_seen.elapsed(),
            _ => self.last_seen.elapsed(),
        }
    }

    /// The link id commands and their answers use.
    fn route_link_id(&self) -> u32 {
        match &self.hl {
            Some(r) if self.hl_takeover() => r.link_id,
            _ => self.link_id,
        }
    }

    /// The connection commands go out on.
    fn route_conn(&self) -> Arc<Connection> {
        match &self.hl {
            Some(r) if self.hl_takeover() => r.conn.clone(),
            _ => self.conn.clone(),
        }
    }
}

/// A vehicle heard that is not paired (or a paired id heard on another link).
pub(crate) struct Candidate {
    /// Its autopilot's component id: usually 1, but settable (PX4's
    /// MAV_COMP_ID).
    compid: u8,
    firmware: Firmware,
    class: VehicleClass,
    link_url: String,
    conn: Arc<Connection>,
    last_seen: Instant,
    /// Armed, by its last HEARTBEAT: its system id is never changed then.
    armed: bool,
    /// First heard. A clash is shown only after [`CLASH_CHECK`]: by then a
    /// second link to the same vehicle has been told apart from a clash.
    first_seen: Instant,
    /// The UI was told about this clash after its check.
    announced: bool,
    /// With a fleet vehicle's id: is it that vehicle?
    who: Who,
}

/// Whether a vehicle with a fleet vehicle's id is the fleet's own vehicle,
/// heard on a second link.
#[derive(Default)]
struct Who {
    fc: FcSerial,
    started: Option<Started>,
    /// How often it was asked for those, and when last.
    asks: u8,
    asked: Option<Instant>,
    /// It is the fleet's own vehicle.
    same: bool,
    /// The stays (`FcSerial::visit`) of the two for which that was found.
    checked: Option<(u64, u64)>,
}

impl Who {
    /// The same flight controller serial as the fleet's vehicle, started at
    /// the same moment. A vehicle sends each of its own ports (USB and a
    /// telemetry radio) messages of their own, so [`crate::mirror`] finds
    /// nothing in common there. The serial alone isn't enough: simulators can
    /// share it.
    fn is_same(&self, own: &FcSerial, started: Option<Started>) -> bool {
        let serial = self.fc.sure_serial();
        serial.is_some_and(|s| s != PX4_SIM_SERIAL)
            && serial == own.sure_serial()
            && matches!((self.started, started), (Some(a), Some(b)) if a.same_as(b))
    }

    /// Compare with the fleet vehicle that has its id, on each heartbeat.
    /// Returns whether to ask who it is (again). Once found the same, it
    /// stays so until one of the two went quiet, and then until the new
    /// answers are in: the vehicle may just have restarted.
    fn compare(&mut self, own: &FcSerial, started: Option<Started>, now: Instant) -> bool {
        let visits = Some((self.fc.visit(), own.visit()));
        if self.same && self.checked == visits {
            return false;
        }
        if self.is_same(own, started) {
            self.same = true;
            self.checked = visits;
            self.asks = 0;
            self.asked = None;
            return false;
        }
        if self.asked.is_some_and(|t| now - t < WHO_RETRY) {
            return false;
        }
        if self.asks >= WHO_TRIES {
            self.same = false;
            return false;
        }
        self.asks += 1;
        self.asked = Some(now);
        true
    }

    /// Quiet for a while: someone may have switched on another vehicle there.
    fn back_after_gap(&mut self) {
        self.fc.back_after_gap();
        self.asks = 0;
        self.asked = None;
    }
}

/// Every PX4 simulator has this serial.
const PX4_SIM_SERIAL: &str = "4954414c44494e4f";

/// Asks for who a vehicle with a fleet vehicle's id is, and the time between.
const WHO_TRIES: u8 = 4;
const WHO_RETRY: Duration = Duration::from_secs(3);

/// When a vehicle started, by its boot clock: seconds since the app's own
/// first look at the clock (negative: before it).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Started(f64);

impl Started {
    fn from_message(msg: &MavMessage) -> Option<Self> {
        static EPOCH: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
        let MavMessage::SYSTEM_TIME(t) = msg else {
            return None;
        };
        let now = EPOCH.get_or_init(Instant::now).elapsed().as_secs_f64();
        Some(Started(now - t.time_boot_ms as f64 / 1000.0))
    }

    /// The same start, give or take what a slow radio delays a message.
    fn same_as(self, o: Self) -> bool {
        (self.0 - o.0).abs() < 3.0
    }
}

/// A vehicle `pair_add` put in the fleet.
struct Added {
    compid: u8,
    firmware: Firmware,
    class: VehicleClass,
    url: String,
    conn: Arc<Connection>,
}

/// How long a new id clash waits before it is shown: time to find out that
/// it is the same vehicle on a second link (see [`crate::mirror`]).
/// Set EKF origin refused because the vehicle keeps the one it has.
const ORIGIN_ALREADY_SET: &str = "ORIGIN_ALREADY_SET";
const MSG_HOME_POSITION: u32 = 242;
const MSG_GPS_GLOBAL_ORIGIN: u32 = 49;
const MSG_AUTOPILOT_VERSION: u32 = 148;
const MSG_SYSTEM_TIME: u32 = 2;

const CLASH_CHECK: Duration = Duration::from_secs(3);

/// A second link to a vehicle this long without its heartbeat isn't one now.
const SECOND_LINK_QUIET: Duration = Duration::from_secs(10);

/// A UAVcast direct link reaches exactly one drone, chosen by its Connect ID
/// and approved on that drone, so a vehicle heard there joins the fleet
/// by itself (unless its id is taken, or it was unpaired).
fn is_direct_link(url: &str) -> bool {
    url.starts_with(crate::uavlink::PREFIX)
}

/// A steering command sent to a vehicle (see `Fleet::last_steer`).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct LastCommand {
    pub job: u64,
    pub kind: &'static str,
    pub steers: bool,
}

#[derive(Default)]
pub(crate) struct Fleet {
    /// Paired vehicles that are being heard, by system id.
    pub(crate) vehicles: BTreeMap<u8, Entry>,
    /// System ids the user paired (remembered by the UI across sessions).
    paired: BTreeSet<u8>,
    /// Ids trusted for this session only (the built-in simulators). They are
    /// never remembered and are replaced by the next `pair_trusted`.
    trusted: BTreeSet<u8>,
    /// Links the user just added for a vehicle (Add vehicle, Connect), by
    /// URL, until when: the first vehicle heard there joins by itself. Any
    /// later new vehicle on that link waits for the user to add it.
    adopt: BTreeMap<String, Instant>,
    /// Links that carry one known vehicle only (the built-in simulators), by
    /// URL: that system id joins there by itself, and no other vehicle heard
    /// on the link ever joins or is offered, even one with a remembered id.
    pinned: BTreeMap<String, u8>,
    /// A vehicle (a simulator too) has joined since this connection opened:
    /// the "first vehicle heard joins" rule is used up, even after it left.
    joined_once: bool,
    /// Vehicles unpaired by the user, with the link they were on: a direct
    /// link does not add them back by itself.
    unpaired_on: BTreeSet<(u8, u32)>,
    /// Unpaired vehicles heard recently, by (system id, link id).
    candidates: BTreeMap<(u8, u32), Candidate>,
    /// Second links to a fleet vehicle, by (system id, link address): when the
    /// vehicle was last heard there.
    second_links: BTreeMap<(u8, String), Instant>,
    /// When each component of a fleet vehicle was last heard on the link the
    /// vehicle is using, by (system id, component id), with that link.
    on_own_link: BTreeMap<(u8, u8), (u32, Instant)>,
    /// Vehicles the user disconnected on a link they share with others, by
    /// link address: ignored there until the user opens that link again, also
    /// when a dropped connection comes back. Heard on another link, they join
    /// as usual.
    ignored: BTreeMap<String, BTreeSet<u8>>,
    /// The newest fleet command for each vehicle; older ones stop at the next step.
    /// Only commands that steer (`FleetAction::steers`), formation and
    /// follow-me set it, so a camera trigger never cancels a Return that is
    /// still being sent, nor takes a wingman out of its formation.
    pub(crate) current_job: BTreeMap<u8, u64>,
    /// The newest camera aim of each vehicle (see `Gcs::aim_begin`).
    aims: BTreeMap<u8, u64>,
    /// Fleet jobs that aim a camera: the job, and the aim it stands for. A
    /// newer aim, from a stick or a tap on the video, ends them.
    aim_jobs: BTreeMap<u8, (u64, u64)>,
    /// The newest command that doesn't steer (camera, gimbal, home, mission
    /// upload...), per vehicle. It runs beside `current_job`: a newer one
    /// supersedes it, and so does a newer steering command.
    pub(crate) side_job: BTreeMap<u8, u64>,
    /// The newest steering command for each vehicle: formation flight names
    /// it when a wingman leaves ("Left: you sent it Fly to").
    pub(crate) last_steer: BTreeMap<u8, LastCommand>,
    /// Vehicles heard on more than one link (the same vehicle, not a clash).
    mirrors: crate::mirror::Mirrors,
    /// Links of simulators that aren't pinned (demo mode): their flights are
    /// logged as simulated.
    pub(crate) sim_links: BTreeSet<String>,
}

impl Fleet {
    /// A link was reopened under a new id: its vehicles now talk over it.
    pub(crate) fn rebind_link(&mut self, old: u32, new: u32, conn: &Arc<Connection>) {
        for e in self.vehicles.values_mut().filter(|e| e.link_id == old) {
            e.link_id = new;
            e.conn = conn.clone();
        }
    }

    pub(crate) fn link_of(&self, sysid: u8) -> Option<u32> {
        self.vehicles.get(&sysid).map(|e| e.link_id)
    }

    pub(crate) fn is_tracked(&self, sysid: u8) -> bool {
        self.vehicles.contains_key(&sysid)
    }

    fn is_paired(&self, sysid: u8) -> bool {
        self.paired.contains(&sysid) || self.trusted.contains(&sysid)
    }

    /// A vehicle can't be given this id: this ground station (default or set
    /// in Advanced link settings), one in the fleet (heard or not, as a
    /// remembered pairing comes back with it), or one heard anywhere, uses it.
    fn sysid_taken(&self, sysid: u8) -> bool {
        sysid == 0
            || sysid == GCS_SYSID
            || sysid == crate::gcs::our_sysid()
            || self.is_paired(sysid)
            || self.vehicles.contains_key(&sysid)
            || self.candidates.keys().any(|(s, _)| *s == sysid)
    }

    /// The lowest id `sysid_taken` allows (1-250), or 0 when every one is taken.
    pub(crate) fn free_sysid(&self) -> u8 {
        (1..=250).find(|&s| !self.sysid_taken(s)).unwrap_or(0)
    }

    /// The user added this link for a vehicle and it is still waiting for one.
    fn adopting(&self, url: &str) -> bool {
        self.adopt.get(url).is_some_and(|t| Instant::now() < *t)
    }

    /// Reset for a new connection; pairings (and links just added) stay.
    pub(crate) fn reset(&mut self) {
        let paired = std::mem::take(&mut self.paired);
        let trusted = std::mem::take(&mut self.trusted);
        let adopt = std::mem::take(&mut self.adopt);
        let pinned = std::mem::take(&mut self.pinned);
        let sim_links = std::mem::take(&mut self.sim_links);
        *self = Fleet {
            paired,
            trusted,
            adopt,
            pinned,
            sim_links,
            ..Default::default()
        };
    }

    /// A simulator's link: pinned to its vehicle, or marked by the demo.
    pub(crate) fn is_sim_link(&self, url: &str) -> bool {
        self.pinned.contains_key(url) || self.sim_links.contains(url)
    }

    /// Who a fleet vehicle is, for the logbook.
    pub(crate) fn logbook_who(&self, sysid: u8, e: &Entry) -> crate::logbook::Who {
        let simulated = e.simulated || self.is_sim_link(&e.link_url);
        let firmware = enum_name(&e.firmware);
        let class = enum_name(&e.class);
        let fc_serial = e.fc.serial.clone().flatten();
        // (None until it answers: the key is then by system id.)
        crate::logbook::Who {
            key: crate::logbook::aircraft_key(
                fc_serial.as_deref(),
                &firmware,
                &class,
                sysid,
                simulated,
            ),
            sysid,
            firmware,
            class,
            mav_type: e.state.telemetry.mav_type,
            fc_serial,
            simulated,
        }
    }

    /// The connection to reach a vehicle on: its own link, or its high
    /// latency link while that has taken over.
    pub(crate) fn conn_of(&self, sysid: u8) -> Option<Arc<Connection>> {
        self.vehicles.get(&sysid).map(Entry::route_conn)
    }

    /// The vehicle is heard over a high latency link now.
    pub(crate) fn on_hl(&self, sysid: u8) -> bool {
        self.vehicles.get(&sysid).is_some_and(Entry::on_hl)
    }

    /// A message from `sysid` on `link_id` comes over a link the vehicle is
    /// using (unknown vehicles: any link).
    pub(crate) fn heard_on(&self, sysid: u8, link_id: u32) -> bool {
        self.vehicles
            .get(&sysid)
            .is_none_or(|e| e.heard_on(link_id))
    }

    /// Whether what component `compid` of `sysid` sends on `link_id` goes into
    /// the log and on to another ground station. A vehicle on two links sends
    /// everything twice: a log with both copies has each message and photo
    /// twice, and where one link is slower, mode changes that never happened.
    /// Each link numbers its messages, so another ground station takes the mix
    /// for a link that loses most of them. Its second link counts once its own
    /// is quiet, and for a component heard only there (a camera).
    pub(crate) fn taken_from(&mut self, sysid: u8, compid: u8, link_id: u32) -> bool {
        let Some(e) = self.vehicles.get(&sysid) else {
            return true;
        };
        if e.heard_on(link_id) {
            self.on_own_link
                .insert((sysid, compid), (link_id, Instant::now()));
            return true;
        }
        e.on_hl()
            || e.route_age() > STALE_AFTER
            || self
                .on_own_link
                .get(&(sysid, compid))
                .is_none_or(|(l, t)| *l != e.route_link_id() || t.elapsed() > COPY_AFTER)
    }
}

/// One vehicle as the fleet list and map show it.
#[derive(Debug, Clone, Serialize)]
pub struct FleetVehicle {
    pub sysid: u8,
    pub compid: u8,
    pub firmware: Firmware,
    /// ACFLY when its heartbeat says PX4 but it is ACFLY.
    pub flavor: autopilot::Flavor,
    pub class: VehicleClass,
    /// Whether a plane hovers (QuadPlane): decides Land and Takeoff.
    pub vtol: Vtol,
    /// HEARTBEAT type (MAV_TYPE): tells a hexa from a quad or a heli on the map.
    pub mav_type: u32,
    /// What Return, Land, Hold, Mission and Takeoff do on this vehicle, as
    /// the core will send them. The UI previews from this, never its own guess.
    pub commands: Commands,
    /// ArduPlane's own takeoff height (`TKOFF_ALT`, m), when it is known: the
    /// vehicle is active, or its parameters were loaded while it was.
    pub takeoff_alt: Option<f32>,
    pub active: bool,
    /// The link it is heard on (URL).
    pub link: String,
    /// A built-in simulator: its link is pinned to it (`Gcs::pin_link`).
    pub sim: bool,
    /// Heard on one of the app's own simulator links: a pinned one, or
    /// one the demo marked (`Gcs::mark_sim_link`). What decides whether
    /// an unverified plugin may run (no real drone connected).
    pub on_sim_link: bool,
    pub health: LinkHealth,
    /// Heard only over a high latency (satellite) link now.
    pub high_latency: bool,
    /// ms since the last message.
    pub age_ms: u64,
    pub mode: String,
    pub armed: bool,
    /// Armed and moving or above 1 m: treated as flying.
    pub airborne: bool,
    pub lat: f64,
    pub lon: f64,
    pub has_position: bool,
    /// The GPS receiver's own position, fix or not (see `Telemetry::gps_lat`).
    pub gps_lat: f64,
    pub gps_lon: f64,
    pub has_gps_pos: bool,
    pub alt_rel: f32,
    /// Altitude above mean sea level (m).
    pub alt_msl: f32,
    pub heading: f32,
    pub groundspeed: f32,
    /// Airspeed (VFR_HUD), m/s.
    pub airspeed: f32,
    pub climb: f32,
    /// -1 when unknown.
    pub battery_remaining: i8,
    pub battery_voltage: f32,
    pub gps_fix: u8,
    pub gps_sats: u8,
    pub home_lat: f64,
    pub home_lon: f64,
    /// Home's height above sea level, metres.
    pub home_alt: f32,
    pub has_home: bool,
    pub dist_to_home: f32,
    /// EKF origin (GPS_GLOBAL_ORIGIN), above sea level for the altitude.
    pub origin_lat: f64,
    pub origin_lon: f64,
    pub origin_alt: f32,
    pub has_origin: bool,
    pub wp_current: u16,
    /// MISSION_CURRENT.mission_state (5 = flown to the end; 0 unknown).
    pub mission_state: u8,
    /// How a VTOL flies now (`Telemetry::vtol_state`), 0 otherwise.
    pub vtol_state: u8,
    pub wp_dist: f32,
    /// Map direction lines: desired heading and bearing to the waypoint
    /// (NAV_CONTROLLER_OUTPUT), and GPS course over ground.
    pub nav_bearing: f32,
    pub target_bearing: f32,
    pub has_nav: bool,
    pub cog: f32,
    pub has_cog: bool,
    /// Bank angle, radians (turn radius on the map).
    pub roll: f32,
    /// Pitch, radians (the shared view's HUD).
    pub pitch: f32,
    pub link_loss_pct: f32,
    /// Latest warning text from the vehicle, for 30 s.
    pub warning: Option<String>,
    /// Paused in its mission by Pause (and still paused): Continue resumes it.
    pub paused: Option<PauseHow>,
    /// Values its Lua scripts (or a companion computer) send by name
    /// (NAMED_VALUE_FLOAT/INT), heard in the last few seconds.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub named: Vec<crate::livefields::NamedValue>,
}

/// A serde unit variant's name ("ardupilot", "copter").
fn enum_name<T: Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|j| j.as_str().map(str::to_string))
        .unwrap_or_default()
}

/// A "PreArm: ..." refusal shown for a vehicle that has armed since: it no
/// longer holds (the fleet row would say "PreArm: GPS 1: Bad fix" on a
/// vehicle flying its mission for up to 30 s).
fn stale_prearm(text: &str, armed: bool) -> bool {
    armed && text.starts_with("PreArm")
}

/// Armed and above 1 m or moving: flying (or driving). Used to refuse a
/// disarm in the air and to skip takeoffs of vehicles already up.
pub fn airborne(t: &Telemetry) -> bool {
    t.armed && (t.alt_rel > 1.0 || t.groundspeed > 1.0)
}

/// Whether "home at the vehicle" has to keep home's height, as the vehicle
/// is off the ground. The height above home alone doesn't tell: that home
/// may have been set too high or too low. ArduCopter and ArduPlane report
/// STANDBY while armed on the ground; PX4 is ACTIVE from arming on, so there
/// the height decides. A rover or boat is always on the ground, and the home
/// ArduRover starts with can be at sea level (584 m too low in SITL).
fn home_keeps_height(class: VehicleClass, t: &Telemetry) -> bool {
    if matches!(class, VehicleClass::Rover | VehicleClass::Boat) {
        return false;
    }
    let standing = t.system_status == MavState::MAV_STATE_STANDBY as u8 && t.groundspeed <= 1.0;
    t.has_home && t.armed && !standing && (airborne(t) || t.alt_rel < -1.0)
}

/// Longest gap between vehicles in a spaced fleet command, seconds.
pub const MAX_START_GAP_S: f32 = 120.0;

/// Smallest and largest orbit radius, metres (below 5 m a circle is mostly a
/// spin on the spot).
pub const MIN_ORBIT_RADIUS: f32 = 5.0;
pub const MAX_ORBIT_RADIUS: f32 = 2000.0;

/// One vehicle's orbit, as `FleetAction::Orbit` asks for it.
struct OrbitRequest {
    lat: f64,
    lon: f64,
    radius: f32,
    clockwise: bool,
    /// m/s; 0 = the vehicle's own default.
    speed: f32,
    /// Metres above home; none keeps the current altitude.
    alt: Option<f32>,
    adjust: bool,
}

/// A command for one or more vehicles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FleetAction {
    Arm,
    Disarm,
    /// Arm if needed and climb to `alt` m (or the vehicle's entry in `alts`).
    Takeoff {
        alt: f32,
        #[serde(default)]
        alts: Vec<(u8, f32)>,
    },
    Mode {
        mode: String,
    },
    /// Return home. `alts` sets each vehicle's return altitude first (m), so
    /// vehicles fly home at different heights.
    Rtl {
        #[serde(default)]
        alts: Vec<(u8, f32)>,
    },
    Land,
    StartMission,
    /// Stop and hold position: Brake or Loiter (copter), Loiter (plane), Hold (rover, PX4).
    Hold,
    /// Pause: in a mission, MAV_CMD_DO_PAUSE_CONTINUE where the autopilot
    /// does it (ArduPilot), else the hold mode; Continue resumes the mission.
    /// Outside a mission it is Hold.
    Pause,
    /// Resume a mission paused by Pause.
    Continue,
    /// Climb or descend to `alt` m above home and hold there: Guided (or
    /// PX4 Hold) at the vehicle's own position, as Fly To does.
    ChangeAlt {
        alt: f32,
    },
    /// Fly to a point and hold there (Guided). `alt` is metres above home;
    /// `points` gives a vehicle its own point (sysid, lat, lon, alt), so a
    /// group keeps its formation instead of meeting at one spot.
    FlyTo {
        lat: f64,
        lon: f64,
        alt: f32,
        #[serde(default)]
        points: Vec<(u8, f64, f64, f32)>,
    },
    /// Circle a point: `radius` m, clockwise or not, at `speed` m/s (0: the
    /// vehicle's own default) and `alt` m above home (none keeps the current
    /// altitude). How depends on the vehicle (`autopilot::orbit_method`).
    /// `adjust`: the vehicle already circles this centre and only the radius
    /// changed (dragged on the map).
    Orbit {
        lat: f64,
        lon: f64,
        radius: f32,
        clockwise: bool,
        #[serde(default)]
        speed: f32,
        #[serde(default)]
        alt: Option<f32>,
        #[serde(default)]
        adjust: bool,
    },
    /// Point the vehicle (and gimbal) at a location, `alt` m above home (or
    /// the vehicle's entry in `alts`: each has its own home to count from).
    Roi {
        lat: f64,
        lon: f64,
        alt: f32,
        #[serde(default)]
        alts: Vec<(u8, f32)>,
        /// The aim (from [`Gcs::aim_begin`]) this answers, per vehicle: one
        /// whose camera was aimed again since is left alone.
        #[serde(default)]
        aims: Vec<(u8, u64)>,
    },
    /// Stop pointing at a location.
    RoiNone,
    /// Take one picture now.
    TriggerCamera,
    /// Move home to a point. `alt` is metres above mean sea level; none keeps
    /// each vehicle's own home altitude.
    SetHome {
        lat: f64,
        lon: f64,
        #[serde(default)]
        alt: Option<f32>,
    },
    /// Move home to where the vehicle is now (MAV_CMD_DO_SET_HOME param1 = 1).
    SetHomeCurrent,
    /// Set the EKF origin (for flying without GPS). `alt` is AMSL; none =
    /// home's altitude, else 0. ArduPilot takes it only while it has none.
    SetOrigin {
        lat: f64,
        lon: f64,
        #[serde(default)]
        alt: Option<f32>,
    },
    /// Aim the gimbal: pitch and yaw in degrees (yaw relative to the vehicle).
    Gimbal {
        pitch: f32,
        yaw: f32,
    },
    /// Continue the mission from this item (the app's numbering: 0 is home).
    MissionCurrent {
        seq: u16,
    },
    /// Continue the mission from a JUMP_TAG item.
    JumpTag {
        tag: u32,
    },
    /// Set the radius a fixed-wing circles at when it loiters, metres;
    /// negative circles anticlockwise where the vehicle supports it.
    /// `exact` writes the value as given, outside the range offered (putting
    /// back the vehicle's own earlier value, which may be 0 or larger).
    LoiterRadius {
        radius: f32,
        #[serde(default)]
        exact: bool,
    },
    /// Change the cruise speed now, m/s: ground speed or airspeed, whichever
    /// this vehicle cruises at (`Commands::speed`). Throttle is left alone.
    ChangeSpeed {
        speed: f32,
    },
    /// Switch a PX4 VTOL in the air to forward flight, or back to hover.
    VtolTransition {
        forward: bool,
    },
    /// Write a flight plan to each vehicle: its own entry in `missions`
    /// (sysid, items, home first as in the app). A vehicle without an entry
    /// is skipped. Every vehicle gets its own MISSION_COUNT exchange on its
    /// own link, so the uploads run side by side.
    UploadMission {
        missions: Vec<(u8, Vec<MissionItem>)>,
    },
    /// Fly the mission on the vehicle: a vehicle on the ground that can take
    /// off by command climbs to `alt` (or its entry in `alts`) first, then
    /// every vehicle switches to its mission mode. ArduPilot on the ground
    /// (rover, plane) also gets MISSION_START, which a landed copter or plane
    /// in AUTO needs before it moves.
    FlyMission {
        alt: f32,
        #[serde(default)]
        alts: Vec<(u8, f32)>,
    },
}

impl FleetAction {
    /// The command's kind as the app names it (its serde tag, "flyTo").
    pub fn kind(&self) -> &'static str {
        match self {
            FleetAction::Arm => "arm",
            FleetAction::Disarm => "disarm",
            FleetAction::Takeoff { .. } => "takeoff",
            FleetAction::Mode { .. } => "mode",
            FleetAction::Rtl { .. } => "rtl",
            FleetAction::Land => "land",
            FleetAction::StartMission => "startMission",
            FleetAction::Hold => "hold",
            FleetAction::Pause => "pause",
            FleetAction::Continue => "continue",
            FleetAction::ChangeAlt { .. } => "changeAlt",
            FleetAction::FlyTo { .. } => "flyTo",
            FleetAction::Orbit { .. } => "orbit",
            FleetAction::Roi { .. } => "roi",
            FleetAction::RoiNone => "roiNone",
            FleetAction::TriggerCamera => "triggerCamera",
            FleetAction::SetHome { .. } => "setHome",
            FleetAction::SetHomeCurrent => "setHomeCurrent",
            FleetAction::SetOrigin { .. } => "setOrigin",
            FleetAction::Gimbal { .. } => "gimbal",
            FleetAction::MissionCurrent { .. } => "missionCurrent",
            FleetAction::JumpTag { .. } => "jumpTag",
            FleetAction::LoiterRadius { .. } => "loiterRadius",
            FleetAction::ChangeSpeed { .. } => "changeSpeed",
            FleetAction::VtolTransition { forward: true } => "vtolForward",
            FleetAction::VtolTransition { forward: false } => "vtolHover",
            FleetAction::UploadMission { .. } => "uploadMission",
            FleetAction::FlyMission { .. } => "flyMission",
        }
    }

    /// The command takes over where the vehicle goes (a new mode, a point to
    /// fly to, disarm). A wingman sent one leaves its formation. Camera,
    /// gimbal, home, mission edits, loiter radius and speed don't: the
    /// formation keeps flying it (and keeps setting a plane's speed).
    pub fn steers(&self) -> bool {
        !matches!(
            self,
            FleetAction::Arm
                | FleetAction::Roi { .. }
                | FleetAction::RoiNone
                | FleetAction::TriggerCamera
                | FleetAction::SetHome { .. }
                | FleetAction::SetHomeCurrent
                | FleetAction::SetOrigin { .. }
                | FleetAction::Gimbal { .. }
                | FleetAction::MissionCurrent { .. }
                | FleetAction::JumpTag { .. }
                | FleetAction::LoiterRadius { .. }
                | FleetAction::ChangeSpeed { .. }
                | FleetAction::UploadMission { .. }
        )
    }

    fn name(&self) -> String {
        match self {
            FleetAction::Arm => "ARM".into(),
            FleetAction::Disarm => "DISARM".into(),
            FleetAction::Takeoff { .. } => "TAKEOFF".into(),
            FleetAction::Mode { mode } => format!("MODE {mode}"),
            FleetAction::Rtl { .. } => "RTL".into(),
            FleetAction::Land => "LAND".into(),
            FleetAction::StartMission => "START_MISSION".into(),
            FleetAction::Hold => "HOLD".into(),
            FleetAction::Pause => "PAUSE".into(),
            FleetAction::Continue => "CONTINUE".into(),
            FleetAction::ChangeAlt { alt } => format!("CHANGE_ALT {alt}"),
            FleetAction::FlyTo { .. } => "FLY_TO".into(),
            FleetAction::Orbit { radius, .. } => format!("ORBIT {radius:.0} m"),
            FleetAction::Roi { .. } => "ROI".into(),
            FleetAction::RoiNone => "ROI_NONE".into(),
            FleetAction::TriggerCamera => "TRIGGER_CAMERA".into(),
            FleetAction::SetHome { .. } => "SET_HOME".into(),
            FleetAction::SetHomeCurrent => "SET_HOME_CURRENT".into(),
            FleetAction::SetOrigin { .. } => "SET_ORIGIN".into(),
            FleetAction::Gimbal { .. } => "GIMBAL".into(),
            FleetAction::MissionCurrent { seq } => format!("MISSION_CURRENT {seq}"),
            FleetAction::JumpTag { tag } => format!("JUMP_TAG {tag}"),
            FleetAction::LoiterRadius { radius, .. } => format!("LOITER_RADIUS {radius}"),
            FleetAction::ChangeSpeed { speed } => format!("CHANGE_SPEED {speed}"),
            FleetAction::VtolTransition { forward: true } => "VTOL_FORWARD".into(),
            FleetAction::VtolTransition { forward: false } => "VTOL_HOVER".into(),
            FleetAction::UploadMission { .. } => "UPLOAD_MISSION".into(),
            FleetAction::FlyMission { .. } => "FLY_MISSION".into(),
        }
    }
}

/// Progress of one vehicle in a fleet command.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetJobEvent {
    pub job: u64,
    pub sysid: u8,
    #[serde(flatten)]
    pub step: FleetStep,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "step", rename_all = "camelCase")]
pub enum FleetStep {
    /// The vehicle's part of the job started.
    Started,
    /// Sending `what` ("mode", "arm", "disarm", "takeoff", "param"); attempt 1-3.
    Sending {
        what: String,
        attempt: u8,
    },
    /// The vehicle accepted; waiting until it shows the change ("mode", "armed", "climb", ...).
    Waiting {
        what: String,
    },
    /// A parameter was changed on the way (e.g. the return altitude), in metres.
    Param {
        name: String,
        from: Option<f64>,
        to: f64,
    },
    /// Something the operator should know but that didn't stop the command.
    Note {
        code: String,
    },
    Done,
    /// Nothing to do: "alreadyArmed", "alreadyDisarmed", "airborne", "alreadyInMode", "disarmed".
    Skipped {
        reason: String,
    },
    /// "rejected", "timeout", "superseded", "unknownMode", "gone", "error";
    /// `detail` is the vehicle's own reason when it sent one.
    Failed {
        reason: String,
        detail: Option<String>,
    },
}

/// What disconnecting one vehicle did.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ForgetOutcome {
    /// The vehicle had its own link; it was closed.
    ClosedLink { url: String },
    /// The link is shared with other vehicles: the GCS stops listening to this
    /// one until the link is reconnected.
    Muted,
}

/// The parameters an autopilot keeps its own system id in, its own name first.
/// ArduPilot's SYSID_THISMAV is found as MAV_SYSID on 4.7 through its alias.
/// PX4 autopilots: PX4 itself, then ACFLY (which says PX4 in its HEARTBEAT and
/// reads Lk_SysId at boot).
pub(crate) fn sysid_param_names(fw: Firmware) -> &'static [&'static str] {
    match fw {
        Firmware::ArduPilot => &["SYSID_THISMAV"],
        Firmware::Px4 => &["MAV_SYS_ID", ACFLY_SYSID],
        _ => &["SYSID_THISMAV", "MAV_SYS_ID", ACFLY_SYSID],
    }
}

/// ACFLY's system id setting.
pub(crate) const ACFLY_SYSID: &str = "Lk_SysId";

/// After a restart for a new id, the old id heard again from this long on
/// means the new one didn't stick (a restart takes a few seconds; until then
/// the last messages from before it may still arrive).
const OLD_ID_BACK_AFTER: Duration = Duration::from_secs(12);

/// A vehicle given a new id by hand counts as moved once its old id has
/// been quiet this long on its link.
const MOVED_QUIET: Duration = Duration::from_secs(3);

/// How long a link the user added waits for its vehicle to join by itself.
pub const ADOPT_FOR: Duration = Duration::from_secs(600);

/// New vehicles heard that are not in the fleet: each one waits for the user
/// to add it (or give it a free system id first, on a clash).
#[derive(Debug, Clone, Serialize)]
pub struct PairingState {
    pub candidates: Vec<PairCandidate>,
    /// The lowest system id a vehicle can be given to fix a clash: no vehicle
    /// in the fleet, remembered pairing or vehicle heard uses it. 0 when none
    /// is free.
    pub free_sysid: u8,
    /// Every id a vehicle can't be given now (see `free_sysid`), for checking
    /// an id the user types.
    pub taken_sysids: Vec<u8>,
    /// Links on which a fleet vehicle is heard as well, beside its own.
    pub second_links: Vec<SecondLink>,
}

/// A link beside a fleet vehicle's own on which that vehicle is heard too.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SecondLink {
    pub sysid: u8,
    pub link: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PairCandidate {
    pub sysid: u8,
    pub firmware: Firmware,
    pub class: VehicleClass,
    pub link: String,
    pub age_ms: u64,
    /// It can be added as it is (its system id is free in the fleet).
    pub can_add: bool,
    /// A paired vehicle with the same system id is flying on another link.
    pub clash: bool,
    /// Armed: its system id can't be changed now.
    pub armed: bool,
    /// Heard on a UAVcast direct link: the link reaches only this drone.
    pub direct: bool,
}

/// The vehicle-side facts a fleet command needs.
#[derive(Clone)]
pub(crate) struct Target {
    pub(crate) sys: u8,
    pub(crate) comp: u8,
    pub(crate) link_id: u32,
    pub(crate) fw: Firmware,
    pub(crate) class: VehicleClass,
    pub(crate) kind: Kind,
    /// Weak, so a running command never keeps a closed link's socket open.
    conn: Weak<Connection>,
    /// Reached over a high latency (satellite) link now: slow answers.
    pub(crate) slow: bool,
}

impl Target {
    pub(crate) fn conn(&self) -> Result<Arc<Connection>, Error> {
        self.conn.upgrade().ok_or(Error::NotConnected)
    }

    /// How long to wait for a command's ACK.
    fn ack_wait(&self) -> Duration {
        if self.slow {
            crate::high_latency::ACK_TIMEOUT
        } else {
            Duration::from_millis(1500)
        }
    }

    /// How long to wait for a change to show in the vehicle's telemetry.
    fn confirm_wait(&self) -> Duration {
        if self.slow {
            crate::high_latency::CONFIRM_TIMEOUT
        } else {
            Duration::from_secs(3)
        }
    }

    /// Tries per command: fewer over a slow link.
    fn attempts(&self) -> u8 {
        if self.slow {
            2
        } else {
            3
        }
    }
}

struct FleetSub(Receiver<(u8, u32, MavMessage)>);

enum Outcome {
    Done,
    Skipped(&'static str),
}

/// Mode used to stop and hold position (`None`: no such mode on this vehicle).
pub use autopilot::hold_mode;

/// How Pause stopped a vehicle in its mission, which decides how Continue
/// resumes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PauseHow {
    /// MAV_CMD_DO_PAUSE_CONTINUE: still in its mission mode, stopped.
    Command,
    /// Switched to its hold mode; Continue switches back to the mission mode.
    Mode,
}

/// A parameter as a fleet member holds it, found by [`Gcs::find_param_on`].
struct FoundParam {
    /// The name the vehicle uses.
    name: String,
    ptype: u8,
    /// In the unit of the name asked for.
    value: f64,
    to: Convert,
    from: Convert,
}

impl FoundParam {
    /// A value in the asked name's unit, as the vehicle stores it.
    fn to_vehicle(&self, v: f64) -> f64 {
        round_for(self.ptype, self.to.apply(v))
    }
    /// A value the vehicle reported, in the asked name's unit.
    fn in_asked_unit(&self, v: f64) -> f64 {
        self.from.apply(v)
    }
}

/// Integer parameters take the nearest whole number, not a truncated one.
pub(crate) fn round_for(ptype: u8, v: f64) -> f64 {
    if ptype != params::REAL32 && ptype != 10 {
        v.round()
    } else {
        v
    }
}

/// Return-altitude parameters to try, with the factor from metres to the parameter's unit.
fn rtl_alt_params(fw: Firmware, class: VehicleClass) -> &'static [(&'static str, f64)] {
    match (fw, class) {
        (Firmware::Px4, _) => &[("RTL_RETURN_ALT", 1.0)],
        (Firmware::ArduPilot, VehicleClass::Copter) => &[("RTL_ALT", 100.0)],
        (Firmware::ArduPilot, VehicleClass::Plane) => {
            &[("RTL_ALTITUDE", 1.0), ("ALT_HOLD_RTL", 100.0)]
        }
        _ => &[],
    }
}

impl Gcs {
    // ------------------------------------------------------------ tracking

    /// Count a frame that can't be decoded with the vehicle's link quality.
    pub(crate) fn fleet_on_unread(&self, sysid: u8, compid: u8, seq: u8, src: &LinkRef) {
        let mut f = self.inner.fleet.lock().unwrap();
        if f.ignored.get(&src.url).is_some_and(|s| s.contains(&sysid)) {
            return;
        }
        if let Some(e) = f.vehicles.get_mut(&sysid) {
            if e.compid == compid && e.heard_on(src.id) {
                e.state.count_unread(seq);
            }
        }
    }

    /// Track every vehicle heard on any link (called for each live message).
    pub(crate) fn fleet_on_message(&self, hdr: &MavHeader, msg: &MavMessage, src: &LinkRef) {
        let sysid = hdr.system_id as u8;
        if sysid == GCS_SYSID || sysid == 0 {
            return;
        }
        let mut joined = None;
        let mut text = None;
        let mut recovered = None;
        let mut back_from_lost = false;
        let mut paired_now = false;
        let mut sim_joined = false;
        let mut new_candidate = false;
        let mut armed = None;
        // The same vehicle found on a second link: (link used, link ignored).
        let mut two_links: Option<(String, String)> = None;
        // A vehicle with a fleet vehicle's id: ask it who it is.
        let mut ask_who = None;
        // Not on a satellite link, where every byte costs.
        let may_ask = !self.is_hl_link(&src.url);
        {
            let mut f = self.inner.fleet.lock().unwrap();
            let f = &mut *f;
            if f.ignored.get(&src.url).is_some_and(|s| s.contains(&sysid)) {
                return;
            }
            // Back on the ordinary link it had before moving to the high
            // latency one (the same address, the same autopilot): move back
            // and keep the high latency link as its backup.
            if let (MavMessage::HEARTBEAT(h), Some(e)) = (msg, f.vehicles.get_mut(&sysid)) {
                if e.hl_primary
                    && e.link_id != src.id
                    && e.left_url.as_deref() == Some(src.url.as_str())
                    && hdr.component_id == e.compid
                    && e.firmware == Firmware::from_heartbeat(h.autopilot, e.firmware)
                    && e.class == VehicleClass::from_mav_type(h.mavtype)
                {
                    log::info!(target: "mavcraft::link",
                        "vehicle {sysid}: back on {}", src.url);
                    let sat = HlRoute {
                        link_id: e.link_id,
                        url: std::mem::take(&mut e.link_url),
                        conn: e.conn.clone(),
                        last_seen: e.last_seen,
                    };
                    e.link_id = src.id;
                    e.link_url = src.url.clone();
                    e.conn = src.conn.clone();
                    e.last_seen = Instant::now();
                    e.hl_primary = false;
                    e.left_url = None;
                    e.fc.back_after_gap();
                    e.hl = Some(sat);
                    f.candidates.remove(&(sysid, src.id));
                }
            }
            // The same vehicle on a second link (UAVcast sending it both over
            // its direct link and to a UDP destination here): not a clash.
            if let MavMessage::ATTITUDE(a) = msg {
                let own = f.vehicles.get(&sysid).map(|e| e.link_id);
                let found =
                    f.mirrors
                        .on_attitude(sysid, hdr.component_id, src.id, a, Instant::now());
                for other in found {
                    let gone = if own == Some(other) {
                        Some(src.id)
                    } else if own == Some(src.id) {
                        Some(other)
                    } else {
                        None
                    };
                    if let Some(gone) = gone {
                        log::info!(target: "mavcraft::link",
                            "vehicle {sysid}: the same vehicle on two links, not an id clash");
                        let ignored = if gone == src.id {
                            Some(src.url.clone())
                        } else {
                            f.candidates.get(&(sysid, gone)).map(|c| c.link_url.clone())
                        };
                        if let (Some(e), Some(ignored)) = (f.vehicles.get(&sysid), ignored) {
                            two_links = Some((e.link_url.clone(), ignored));
                        }
                        if f.candidates.remove(&(sysid, gone)).is_some() {
                            new_candidate = true;
                        }
                    }
                }
            }
            // A paired id heard on a different link than its own is not trusted:
            // it may be another vehicle with the same id. It shows as a candidate.
            let foreign = f.vehicles.get(&sysid).is_some_and(|e| {
                e.link_id != src.id
                    && !e.hl.as_ref().is_some_and(|r| r.link_id == src.id)
                    && !f.mirrors.same(sysid, e.link_id, src.id)
            });
            // Heard here as a second link to the fleet's own vehicle.
            let mut same_here = !foreign
                && f.vehicles.get(&sysid).is_some_and(|e| {
                    e.link_id != src.id
                        && e.compid == hdr.component_id
                        && !e.hl.as_ref().is_some_and(|r| r.link_id == src.id)
                });
            if let MavMessage::AUTOPILOT_VERSION(v) = msg {
                let fw = Firmware::from_msp_variant(&v.middleware_custom_version);
                if let (Some(fw), Some(c)) = (fw, f.candidates.get_mut(&(sysid, src.id))) {
                    if c.firmware == Firmware::Generic {
                        c.firmware = fw;
                    }
                }
            }
            if foreign {
                if let Some(c) = f
                    .candidates
                    .get_mut(&(sysid, src.id))
                    .filter(|c| c.compid == hdr.component_id)
                {
                    if let MavMessage::AUTOPILOT_VERSION(v) = msg {
                        c.who.fc.on_version(v);
                    }
                    c.who.started = Started::from_message(msg).or(c.who.started);
                }
            }
            if !f.vehicles.contains_key(&sysid) || foreign {
                if let MavMessage::HEARTBEAT(h) = msg {
                    // A link pinned to one vehicle (a simulator) never brings
                    // in another: anything else heard there is ignored.
                    let pin = f.pinned.get(&src.url).copied();
                    let is_vehicle = autopilot::is_vehicle_heartbeat(h.autopilot, h.mavtype)
                        && pin.is_none_or(|p| p == sysid);
                    // With nothing paired yet, the first vehicle pairs itself
                    // (single-vehicle use works as before). After that a new
                    // vehicle joins by itself only as the first one on a link
                    // the user just added for it (Add vehicle, Connect) or on
                    // a UAVcast direct link; any other new id waits for the
                    // user to add it.
                    let auto = f.paired.is_empty()
                        && f.trusted.is_empty()
                        && f.vehicles.is_empty()
                        && !f.joined_once;
                    // A running simulator's id heard on another link is
                    // another vehicle: it never joins by itself, and waits
                    // for the user like any new one.
                    let sim_elsewhere = !f.paired.contains(&sysid)
                        && f.pinned.iter().any(|(u, p)| *p == sysid && *u != src.url);
                    let free = !foreign && !f.vehicles.contains_key(&sysid);
                    let direct = is_direct_link(&src.url)
                        && free
                        && !f.unpaired_on.contains(&(sysid, src.id));
                    let adopted = free && f.adopting(&src.url);
                    if is_vehicle && pin == Some(sysid) && free {
                        // A simulator: trusted for this session only. Its id
                        // is never remembered, so a real vehicle that has it
                        // later doesn't join by itself.
                        f.trusted.insert(sysid);
                        sim_joined = true;
                    } else if is_vehicle && !sim_elsewhere && (auto || direct || adopted) {
                        f.paired.insert(sysid);
                        paired_now = true;
                    }
                    if is_vehicle && (foreign || !f.is_paired(sysid) || sim_elsewhere) {
                        let fresh = !f.candidates.contains_key(&(sysid, src.id));
                        let c = f.candidates.entry((sysid, src.id)).or_insert(Candidate {
                            compid: hdr.component_id,
                            firmware: Firmware::from_autopilot(h.autopilot),
                            class: VehicleClass::from_mav_type(h.mavtype),
                            link_url: src.url.clone(),
                            conn: src.conn.clone(),
                            last_seen: Instant::now(),
                            armed: false,
                            first_seen: Instant::now(),
                            announced: false,
                            who: Who::default(),
                        });
                        if fresh || c.last_seen.elapsed() > Duration::from_secs(30) {
                            new_candidate = true;
                        }
                        if c.last_seen.elapsed() > QUIET_GAP {
                            c.who.back_after_gap();
                        }
                        // A clash after its check: show it now.
                        if !c.announced && c.first_seen.elapsed() >= CLASH_CHECK {
                            c.announced = true;
                            new_candidate = true;
                        }
                        c.last_seen = Instant::now();
                        // It may come back set to another component id.
                        c.compid = hdr.component_id;
                        if let Some(e) = f.vehicles.get(&sysid).filter(|_| foreign && may_ask) {
                            let was = c.who.same;
                            if c.who.compare(&e.fc, e.started, c.last_seen) {
                                let no_serial = e.fc.sure_serial().is_none();
                                let own = (e.conn.clone(), e.link_url.clone(), e.compid);
                                ask_who = Some((src.conn.clone(), c.compid, own, no_serial));
                            }
                            if c.who.same != was {
                                new_candidate = true;
                            }
                            if c.who.same && !was {
                                log::info!(target: "mavcraft::link",
                                    "vehicle {sysid}: the same flight controller on two links, not an id clash");
                                two_links = Some((e.link_url.clone(), src.url.clone()));
                            }
                        }
                        same_here = c.who.same;
                        c.armed = h
                            .base_mode
                            .contains(MavModeFlag::MAV_MODE_FLAG_SAFETY_ARMED);
                        let fw = Firmware::from_heartbeat(h.autopilot, c.firmware);
                        if c.firmware != fw {
                            c.firmware = fw;
                            c.class = VehicleClass::from_mav_type(h.mavtype);
                        }
                    } else if is_vehicle {
                        let fw = Firmware::from_autopilot(h.autopilot);
                        let class = VehicleClass::from_mav_type(h.mavtype);
                        let simulated = f.is_sim_link(&src.url);
                        f.vehicles.insert(
                            sysid,
                            Entry {
                                compid: hdr.component_id,
                                firmware: fw,
                                class,
                                link_id: src.id,
                                link_url: src.url.clone(),
                                conn: src.conn.clone(),
                                state: VehicleState::new(),
                                last_seen: Instant::now(),
                                health: LinkHealth::Ok,
                                params: None,
                                plane: PlaneFacts::default(),
                                warning: None,
                                paused: None,
                                guided_radius: false,
                                hl_primary: self.is_hl_link(&src.url),
                                hl: None,
                                left_url: None,
                                fc: Default::default(),
                                started: None,
                                simulated,
                            },
                        );
                        joined = Some((fw, class, src.url.clone(), src.conn.clone()));
                        f.joined_once = true;
                        // The link has its vehicle: later new ones there wait
                        // for the user.
                        f.adopt.remove(&src.url);
                        f.candidates.remove(&(sysid, src.id));
                    }
                }
            }
            if matches!(msg, MavMessage::HEARTBEAT(_)) {
                let key = (sysid, src.url.clone());
                let had = if same_here {
                    f.second_links.insert(key, Instant::now()).is_some()
                } else if (f.vehicles.get(&sysid)).is_some_and(|e| e.compid == hdr.component_id) {
                    f.second_links.remove(&key).is_some()
                } else {
                    false
                };
                new_candidate |= had != same_here;
            }
            if let Some(e) = f.vehicles.get_mut(&sysid) {
                if hdr.component_id == e.compid && e.link_id != src.id {
                    // Its backup high latency link: keeps that route alive;
                    // the state follows it only while it has taken over.
                    if let Some(r) = e.hl.as_mut().filter(|r| r.link_id == src.id) {
                        r.last_seen = Instant::now();
                    }
                }
                if hdr.component_id == e.compid && e.heard_on(src.id) {
                    let now = Instant::now();
                    if e.link_id == src.id {
                        // Quiet for a while and back: count it, so answers
                        // cached about the vehicle can be asked again.
                        if !e.hl_primary && now.duration_since(e.last_seen) > QUIET_GAP {
                            e.fc.back_after_gap();
                        }
                        e.last_seen = now;
                    }
                    // Keep the type current: the same id can come back as
                    // another vehicle (a swapped airframe on the same radio).
                    if let MavMessage::HEARTBEAT(h) = msg {
                        let fw = Firmware::from_heartbeat(h.autopilot, e.firmware);
                        let class = VehicleClass::from_mav_type(h.mavtype);
                        // Parameters kept from when it was active belong to
                        // the old vehicle: never hand them to the new one.
                        if fw != e.firmware || class != e.class {
                            e.params = None;
                            e.plane = PlaneFacts::default();
                            // Nor its messages, warning and telemetry.
                            e.state.forget_vehicle();
                            e.warning = None;
                        }
                        e.firmware = fw;
                        e.class = class;
                    }
                    // iNav and Betaflight (MSP bridge) name themselves here.
                    if let MavMessage::AUTOPILOT_VERSION(v) = msg {
                        if let Some(fw) = Firmware::from_msp_variant(&v.middleware_custom_version) {
                            if e.firmware == Firmware::Generic {
                                e.firmware = fw;
                            }
                        }
                    }
                    if e.health != LinkHealth::Ok {
                        back_from_lost = e.health == LinkHealth::Lost;
                        e.health = LinkHealth::Ok;
                        recovered = Some(());
                    }
                    // Its kept parameters stay current while another vehicle
                    // is active (a fleet-wide write, another GCS, RC tuning),
                    // so switching back shows what it has now.
                    if let (MavMessage::PARAM_VALUE(p), Some(ps)) = (msg, e.params.as_mut()) {
                        ps.apply(p);
                    }
                    // What a plane is without its parameters here: whoever asked.
                    if let MavMessage::PARAM_VALUE(p) = msg {
                        if e.is_ardupilot_plane() {
                            e.plane.apply(e.firmware, p);
                        }
                    }
                    if let MavMessage::AUTOPILOT_VERSION(v) = msg {
                        e.fc.on_version(v);
                    }
                    e.started = Started::from_message(msg).or(e.started);
                    let cut = e.state.take_cut_texts();
                    let whole = e.state.apply(hdr.sequence, msg);
                    for st in cut.into_iter().chain(whole) {
                        if st.severity <= 4 {
                            e.warning = Some((now, st.text.clone()));
                            text = Some(st);
                        }
                    }
                    // A pause ends with the first heartbeat in another mode
                    // (or disarmed), even if the mode comes back before the
                    // fleet is read: Continue must not restart a mission the
                    // pilot or a failsafe took over.
                    if e.paused.is_some() && matches!(msg, MavMessage::HEARTBEAT(_)) {
                        let t = e.state.snapshot();
                        e.paused_now(&t);
                    }
                    if e.guided_radius && matches!(msg, MavMessage::HEARTBEAT(_)) {
                        e.guided_radius = e.state.telemetry.mode == "GUIDED";
                    }
                    if matches!(msg, MavMessage::HEARTBEAT(_)) {
                        armed = Some(e.state.telemetry.armed);
                    }
                } else if e.link_id == src.id
                    && matches!(
                        msg,
                        MavMessage::NAMED_VALUE_FLOAT(_) | MavMessage::NAMED_VALUE_INT(_)
                    )
                {
                    // A companion computer's named values belong to the
                    // vehicle too; its state and link health stay the
                    // autopilot's.
                    e.state.latest.insert(msg);
                }
            }
        }
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        // The active vehicle's is noted once its operator log entry is
        // written (`on_message`): a disarm can end the log.
        if let Some(armed) = armed.filter(|_| sysid != active) {
            self.log_armed(sysid, armed);
        }
        if new_candidate {
            self.emit(CoreEvent::PairingChanged);
        }
        if let Some((conn, comp, (own_conn, _, own_comp), no_serial)) =
            ask_who.filter(|(_, _, (_, own_url, _), _)| !self.is_hl_link(own_url))
        {
            self.ask_message(&conn, sysid, comp, MSG_AUTOPILOT_VERSION);
            self.ask_message(&conn, sysid, comp, MSG_SYSTEM_TIME);
            // The logbook asks for it too, but gives up after a few tries.
            if no_serial {
                self.ask_message(&own_conn, sysid, own_comp, MSG_AUTOPILOT_VERSION);
            }
            self.ask_message(&own_conn, sysid, own_comp, MSG_SYSTEM_TIME);
        }
        if let Some((used, ignored)) = two_links {
            self.emit(CoreEvent::SameVehicleTwoLinks {
                sysid,
                used,
                ignored,
            });
        }
        if let Some((firmware, class, link, conn)) = joined {
            if paired_now || sim_joined {
                self.emit(CoreEvent::FleetPaired {
                    sysid,
                    firmware,
                    class,
                    link: link.clone(),
                    remember: paired_now,
                });
            }
            self.emit(CoreEvent::FleetJoined {
                sysid,
                firmware,
                class,
                link,
            });
            // Low telemetry rates for everyone but the active vehicle. Wait a
            // moment: the first vehicle heard becomes the active one.
            let me = self.clone();
            let comp = hdr.component_id;
            // Weak: a disconnect right after must be able to close the socket.
            let conn = Arc::downgrade(&conn);
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(400));
                if me.inner.target_sys.load(Ordering::SeqCst) != sysid {
                    if let Some(conn) = conn.upgrade() {
                        me.request_streams_on(&conn, sysid, comp, false);
                    }
                }
                // Home and the EKF origin for the map: a vehicle sends them
                // when they change, so one that set them before we listened
                // is asked once (the origin is answered only once it is set).
                if let Ok(v) = me.fleet_target(sysid) {
                    me.request_message_from(&v, MSG_HOME_POSITION);
                    me.request_message_from(&v, MSG_GPS_GLOBAL_ORIGIN);
                    me.ask_plane(&v);
                }
            });
        }
        if recovered.is_some() {
            self.emit(CoreEvent::FleetLink {
                sysid,
                health: LinkHealth::Ok,
                age_ms: 0,
            });
        }
        // Lost and back: it may have been restarted with other settings.
        if back_from_lost {
            if let Ok(v) = self.fleet_target(sysid) {
                let me = self.clone();
                thread::spawn(move || me.ask_plane(&v));
            }
        }
        if let Some(st) = text {
            if sysid != active {
                self.emit(CoreEvent::FleetStatusText {
                    sysid,
                    severity: st.severity,
                    text: st.text,
                });
            }
        }
        if matches!(
            msg,
            MavMessage::COMMAND_ACK(_)
                | MavMessage::PARAM_VALUE(_)
                | MavMessage::HEARTBEAT(_)
                | MavMessage::MISSION_REQUEST_INT(_)
                | MavMessage::MISSION_REQUEST(_)
                | MavMessage::MISSION_ACK(_)
                | MavMessage::MISSION_CURRENT(_)
                | MavMessage::STATUSTEXT(_)
                | MavMessage::HOME_POSITION(_)
                | MavMessage::GPS_GLOBAL_ORIGIN(_)
        ) {
            let mut subs = self.inner.fleet_subs.lock().unwrap();
            if !subs.is_empty() {
                subs.retain(|s| s.send((sysid, src.id, msg.clone())).is_ok());
            }
        }
    }

    /// Link health per vehicle; runs a few times a second.
    pub(crate) fn fleet_watchdog(&self) {
        if self.is_replaying() {
            return;
        }
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        let mut events = Vec::new();
        let mut active_lost = false;
        {
            let mut f = self.inner.fleet.lock().unwrap();
            for (sys, e) in f.vehicles.iter_mut() {
                let age = e.route_age();
                let (stale, lost) = if e.on_hl() {
                    (
                        crate::high_latency::STALE_AFTER,
                        crate::high_latency::LOST_AFTER,
                    )
                } else {
                    (STALE_AFTER, LOST_AFTER)
                };
                let h = if age > lost {
                    LinkHealth::Lost
                } else if age > stale {
                    LinkHealth::Stale
                } else {
                    LinkHealth::Ok
                };
                if h != e.health {
                    e.health = h;
                    events.push(CoreEvent::FleetLink {
                        sysid: *sys,
                        health: h,
                        age_ms: age.as_millis() as u64,
                    });
                }
                if *sys == active && h == LinkHealth::Lost {
                    active_lost = true;
                }
            }
        }
        let pairing_changed = {
            let mut f = self.inner.fleet.lock().unwrap();
            let before = f.candidates.len();
            f.candidates
                .retain(|_, c| c.last_seen.elapsed() < Duration::from_secs(30));
            f.adopt.retain(|_, t| Instant::now() < *t);
            let second = f.second_links.len();
            f.second_links
                .retain(|_, heard| heard.elapsed() < SECOND_LINK_QUIET);
            f.candidates.len() != before || f.second_links.len() != second
        };
        if pairing_changed {
            events.push(CoreEvent::PairingChanged);
        }
        for e in events {
            self.emit(e);
        }
        if active_lost {
            self.report_active_lost();
        }
    }

    /// A link closed: its vehicles leave the fleet. `on_purpose` is false
    /// when the link failed (unplugged, read error): its vehicle is then lost,
    /// not gone, so the lost-link alarm and its last position stay.
    pub(crate) fn fleet_drop_link(&self, link_id: u32, on_purpose: bool) {
        let gone: Vec<u8> = {
            let mut f = self.inner.fleet.lock().unwrap();
            let mut gone = Vec::new();
            for (s, e) in f.vehicles.iter_mut() {
                // A backup route over the closed link is gone too.
                if e.hl.as_ref().is_some_and(|r| r.link_id == link_id) {
                    e.hl = None;
                }
                if e.link_id != link_id {
                    continue;
                }
                // Still heard over a high latency link: keep the vehicle and
                // move it there, until its own link is heard again.
                match e.hl.take() {
                    Some(r) if r.last_seen.elapsed() < crate::high_latency::LOST_AFTER => {
                        log::info!(target: "mavcraft::link",
                            "vehicle {s}: link closed, staying on {}", r.url);
                        e.left_url = Some(std::mem::take(&mut e.link_url));
                        e.link_id = r.link_id;
                        e.link_url = r.url;
                        e.conn = r.conn;
                        e.last_seen = r.last_seen;
                        e.hl_primary = true;
                    }
                    _ => gone.push(*s),
                }
            }
            for s in &gone {
                f.vehicles.remove(s);
            }
            gone
        };
        // A WiFi module heard on a vehicle that left belongs to that link.
        self.wifi_bridge_forget(&gone);
        for s in &gone {
            self.emit(CoreEvent::FleetLeft { sysid: *s });
        }
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        if gone.contains(&active) {
            self.activate_next(active, on_purpose);
        }
    }

    /// The active vehicle left: make the next one active, or none. `on_purpose`
    /// says it was closed, forgotten or unpaired rather than lost.
    fn activate_next(&self, old: u8, on_purpose: bool) {
        // It was locked (a calibration or motor test ran on it): no other
        // vehicle takes its place, so nothing meant for it reaches another.
        let locked = self.drop_lock_of(old);
        let next = if locked {
            None
        } else {
            let f = self.inner.fleet.lock().unwrap();
            f.vehicles.keys().copied().find(|s| *s != old)
        };
        match next {
            Some(n) => {
                if let Err(e) = self.set_active(n) {
                    log::warn!("could not switch to vehicle {n}: {e}");
                }
            }
            None => {
                self.inner.active_gen.fetch_add(1, Ordering::SeqCst);
                self.inner.target_sys.store(0, Ordering::SeqCst);
                *self.inner.state.lock().unwrap() = VehicleState::new();
                *self.inner.params.lock().unwrap() = ParamStore::default();
                self.inner.subs.lock().unwrap().clear();
                self.emit(CoreEvent::VehicleLost {
                    sysid: old,
                    gone: on_purpose,
                });
            }
        }
    }

    // ------------------------------------------------------------ queries

    /// Every vehicle, for the fleet list and the map.
    pub fn fleet(&self) -> Vec<FleetVehicle> {
        // `resolve`: also while the parameters are being read again.
        let takeoff_alt = |p: &ParamStore| {
            let (p, _) = p.resolve(crate::gcs::PLANE_TAKEOFF_ALT)?;
            Some(p.value as f32)
        };
        // Read together: `set_active` swaps the store and the target under this lock.
        let (active, active_takeoff_alt) = {
            let p = self.inner.params.lock().unwrap();
            (
                self.inner.target_sys.load(Ordering::SeqCst),
                takeoff_alt(&p),
            )
        };
        let named_age = self.latest_max_age();
        let mut f = self.inner.fleet.lock().unwrap();
        let pinned = f.pinned.clone();
        let sim_links = f.sim_links.clone();
        f.vehicles
            .iter_mut()
            .map(|(sys, e)| {
                let t = e.state.snapshot();
                let kind = entry_kind(e, t.mav_type);
                let paused = e.paused_now(&t);
                FleetVehicle {
                    sysid: *sys,
                    compid: e.compid,
                    firmware: e.firmware,
                    flavor: kind.flavor,
                    class: e.class,
                    vtol: kind.vtol,
                    mav_type: t.mav_type,
                    commands: Commands {
                        orbit: autopilot::orbit_method_now(kind, t.vtol_state),
                        ..kind.commands()
                    },
                    // What the plane said itself, until its parameters are here.
                    takeoff_alt: if *sys == active {
                        active_takeoff_alt
                    } else {
                        e.params.as_ref().and_then(takeoff_alt)
                    }
                    .or(e
                        .plane
                        .takeoff_alt
                        .filter(|_| e.is_ardupilot_plane())
                        .map(|alt| alt as f32)),
                    active: *sys == active,
                    link: e.link_url.clone(),
                    sim: pinned.get(&e.link_url) == Some(sys),
                    on_sim_link: pinned.contains_key(&e.link_url)
                        || sim_links.contains(&e.link_url),
                    health: e.health,
                    age_ms: e.route_age().as_millis() as u64,
                    high_latency: e.on_hl(),
                    airborne: airborne(&t),
                    mode: t.mode,
                    armed: t.armed,
                    lat: t.lat,
                    lon: t.lon,
                    has_position: t.has_position,
                    gps_lat: t.gps_lat,
                    gps_lon: t.gps_lon,
                    has_gps_pos: t.has_gps_pos,
                    alt_rel: t.alt_rel,
                    alt_msl: t.alt_msl,
                    heading: t.heading,
                    groundspeed: t.groundspeed,
                    airspeed: t.airspeed,
                    climb: t.climb,
                    battery_remaining: t.battery_remaining,
                    battery_voltage: t.battery_voltage,
                    gps_fix: t.gps_fix,
                    gps_sats: t.gps_sats,
                    home_lat: t.home_lat,
                    home_lon: t.home_lon,
                    home_alt: t.home_alt,
                    has_home: t.has_home,
                    dist_to_home: t.dist_to_home,
                    origin_lat: t.origin_lat,
                    origin_lon: t.origin_lon,
                    origin_alt: t.origin_alt,
                    has_origin: t.has_origin,
                    wp_current: t.wp_current,
                    mission_state: t.mission_state,
                    vtol_state: t.vtol_state,
                    wp_dist: t.wp_dist,
                    nav_bearing: t.nav_bearing,
                    target_bearing: t.target_bearing,
                    has_nav: t.has_nav,
                    cog: t.cog,
                    has_cog: t.has_cog,
                    roll: t.roll,
                    pitch: t.pitch,
                    link_loss_pct: t.link_loss_pct,
                    paused,
                    warning: e
                        .warning
                        .as_ref()
                        .filter(|w| w.0.elapsed() < Duration::from_secs(30))
                        .filter(|w| !stale_prearm(&w.1, t.armed))
                        .map(|w| w.1.clone()),
                    named: e.state.latest.named_values(named_age),
                }
            })
            .collect()
    }

    /// The flight modes a fleet member offers.
    pub fn fleet_modes(&self, sysid: u8) -> Result<Vec<FlightMode>, Error> {
        let f = self.inner.fleet.lock().unwrap();
        let e = f.vehicles.get(&sysid).ok_or(Error::UnknownVehicle(sysid))?;
        Ok(entry_kind(e, e.state.telemetry.mav_type).modes())
    }

    // ------------------------------------------------------------ active vehicle

    /// Make another vehicle the active one: the HUD, setup, parameters and
    /// missions follow it. Its parameters load if they weren't loaded before.
    pub fn set_active(&self, sysid: u8) -> Result<(), Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        let old = self.inner.target_sys.load(Ordering::SeqCst);
        if old == sysid {
            return Ok(());
        }
        if !self
            .inner
            .fleet
            .lock()
            .unwrap()
            .vehicles
            .contains_key(&sysid)
        {
            return Err(Error::UnknownVehicle(sysid));
        }
        // A calibration or motor test runs on the active vehicle: stay on it.
        self.check_switch(sysid)?;
        // The log stream follows the active vehicle; switching ends it
        // (before tx_lock below: stopping sends STOP to the old vehicle).
        self.remote_log_stop();
        // Running parameter downloads for the old vehicle give up within 250 ms.
        self.inner.active_gen.fetch_add(1, Ordering::SeqCst);
        let tx = self.inner.tx_lock.lock().unwrap();
        // Checked again under tx_lock, where `lock_active` checks the target.
        self.check_switch(sysid)?;
        // Its health report and events metadata are the old vehicle's.
        self.events_reset();
        let (compid, fw, class, need_params, lost, old_comp) = {
            let mut f = self.inner.fleet.lock().unwrap();
            let old_comp = self.inner.target_comp.load(Ordering::SeqCst);
            // Park the old vehicle's parameters if they are complete.
            // Only while they are still that vehicle's: its entry follows
            // its HEARTBEAT, so a vehicle of another kind now behind the
            // same id (a swapped airframe) must not get the old store back.
            let old_params = std::mem::take(&mut *self.inner.params.lock().unwrap());
            let old_class = self.inner.state.lock().unwrap().telemetry.class;
            if let Some(e) = f.vehicles.get_mut(&old) {
                if old_params.total > 0
                    && old_params.len() >= old_params.total
                    && old_params.firmware == e.firmware
                    && old_class == Some(e.class)
                {
                    e.params = Some(old_params);
                }
            }
            let e = f
                .vehicles
                .get_mut(&sysid)
                .ok_or(Error::UnknownVehicle(sysid))?;
            // Kept only while complete: a feature switched on meanwhile (by
            // another GCS) adds parameters it doesn't have, so download again.
            let params = e
                .params
                .take()
                .filter(|p| p.total > 0 && p.len() >= p.total);
            let need = params.is_none();
            let mut p = params.unwrap_or_default();
            p.firmware = e.firmware;
            p.downloading = false;
            // Swap stores and target together: readers check the target
            // under these locks before applying a message.
            {
                let mut store = self.inner.params.lock().unwrap();
                let mut state = self.inner.state.lock().unwrap();
                *store = p;
                *state = e.state.clone();
                // The fleet's copy is kept by the fleet reader, which never
                // names the vehicle (only the active reader does): without
                // this the UI saw id 0 until its next message arrived, and
                // took it for another drone ("Vehicle 0" on texts, alerts).
                state.telemetry.sysid = sysid;
                state.telemetry.compid = e.compid;
                self.inner.target_comp.store(e.compid, Ordering::SeqCst);
                self.inner.target_sys.store(sysid, Ordering::SeqCst);
            }
            // Waiters of the old vehicle's transactions stop hearing replies
            // (the next vehicle's would be taken for them); their next send
            // is refused.
            self.inner.subs.lock().unwrap().clear();
            (
                e.compid,
                e.firmware,
                e.class,
                need,
                e.health == LinkHealth::Lost,
                old_comp,
            )
        };
        self.inner.active_lost.store(lost, Ordering::SeqCst);
        self.inner.attitude_count.store(0, Ordering::Relaxed);
        drop(tx);
        if old != 0 {
            self.payload_let_go(old);
            let conn = self.inner.fleet.lock().unwrap().conn_of(old);
            if let Some(c) = conn {
                self.request_streams_on(&c, old, old_comp, false);
            }
        }
        self.op(OpKind::Command {
            command: "SET_ACTIVE_VEHICLE".into(),
            params: vec![Some(sysid as f32)],
            result: "accepted".into(),
        });
        self.emit(CoreEvent::ActiveVehicle {
            sysid,
            compid,
            firmware: fw,
            class,
        });
        // Kept from the last time it was active: the UI reloads them from
        // the cache at once, not after the home position request below
        // (which waits for its answer, up to 4.5 s on a slow link).
        if !need_params {
            let n = self.inner.params.lock().unwrap().len();
            self.emit(CoreEvent::ParamsLoaded { sysid, count: n });
        }
        let me = self.for_vehicle(Some(sysid));
        thread::spawn(move || {
            if need_params {
                me.on_vehicle_found();
            } else {
                me.request_streams();
                let _ = me.command_long(
                    MavCmd::MAV_CMD_REQUEST_MESSAGE,
                    [242.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                );
            }
        });
        Ok(())
    }

    /// Send to one fleet vehicle on its own link, whether it is the active
    /// vehicle or not (the joystick handing back the vehicle it drove before
    /// the active vehicle changed).
    pub fn send_to_vehicle(&self, sysid: u8, msg: &MavMessage) -> Result<(), Error> {
        let conn = self
            .inner
            .fleet
            .lock()
            .unwrap()
            .conn_of(sysid)
            .ok_or(Error::UnknownVehicle(sysid))?;
        self.tx(&conn, msg).map_err(crate::view_only::io_err)?;
        Ok(())
    }

    /// The firmware version a fleet vehicle reported in AUTOPILOT_VERSION
    /// ("4.6.2") with its release type (255 official, 192 rc, 128 beta, 64
    /// alpha, 0 dev), once it has answered.
    pub fn fleet_firmware_version(&self, sysid: u8) -> Option<(String, u8)> {
        let f = self.inner.fleet.lock().unwrap();
        f.vehicles.get(&sysid).and_then(|e| e.fc.version.clone())
    }

    /// Read one parameter from a fleet vehicle over its own link, whether it
    /// is the active vehicle or not. `None` when it has no such parameter or
    /// doesn't answer (or is only heard over a high latency link).
    ///
    /// A parameter ArduPilot renamed is found by either name, in the unit
    /// of the name asked for (as everywhere else in the fleet).
    pub fn read_vehicle_param(&self, sysid: u8, name: &str) -> Option<f64> {
        let v = self.fleet_target(sysid).ok()?;
        self.find_param_on(&v, name).map(|p| p.value)
    }

    /// The user opens this link (again): listen to every vehicle on it.
    pub(crate) fn fleet_hear_all_on(&self, url: &str) {
        self.inner.fleet.lock().unwrap().ignored.remove(url);
    }

    /// Which fleet entry a vehicle is: a number that changes whenever the
    /// vehicle leaves the fleet and joins again (a new link, a reconnect, a
    /// different vehicle on the same id), and the flight controller's serial
    /// once it has said. Answers cached about a vehicle are bound to this.
    pub fn fleet_identity(&self, sysid: u8) -> Option<FleetIdentity> {
        let f = self.inner.fleet.lock().unwrap();
        f.vehicles.get(&sysid).map(|e| FleetIdentity {
            generation: e.fc.generation(),
            gaps: e.fc.gaps,
            serial: e.fc.serial.clone().flatten(),
        })
    }

    /// Whether fleet command `job` still owns `sysid`: false once another
    /// command (a button, the operator, another job) reached the vehicle.
    pub fn fleet_job_is_current(&self, job: u64, sysid: u8) -> bool {
        self.is_current(job, sysid)
    }

    /// Disconnect one vehicle: close its link if it has one of its own, or
    /// stop listening to it on a shared link.
    pub fn fleet_forget(&self, sysid: u8) -> Result<ForgetOutcome, Error> {
        let (url, shared) = {
            let f = self.inner.fleet.lock().unwrap();
            let e = f.vehicles.get(&sysid).ok_or(Error::UnknownVehicle(sysid))?;
            let shared = f
                .vehicles
                .iter()
                .any(|(s, o)| *s != sysid && o.link_id == e.link_id);
            (e.link_url.clone(), shared)
        };
        if !shared {
            self.remove_link(&url)?;
            return Ok(ForgetOutcome::ClosedLink { url });
        }
        {
            let mut f = self.inner.fleet.lock().unwrap();
            f.vehicles.remove(&sysid);
            f.ignored.entry(url).or_default().insert(sysid);
        }
        self.emit(CoreEvent::FleetLeft { sysid });
        if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
            self.activate_next(sysid, true);
        }
        Ok(ForgetOutcome::Muted)
    }

    // ------------------------------------------------------------ pairing

    /// The system ids the user paired before (from the app's settings).
    pub fn set_paired(&self, sysids: impl IntoIterator<Item = u8>) {
        let mut f = self.inner.fleet.lock().unwrap();
        f.paired = sysids.into_iter().collect();
    }

    pub fn paired(&self) -> Vec<u8> {
        self.inner
            .fleet
            .lock()
            .unwrap()
            .paired
            .iter()
            .copied()
            .collect()
    }

    /// The user is adding a vehicle on this link (Add vehicle, Connect): the
    /// first vehicle heard there in the next 10 minutes joins the fleet by
    /// itself, like the first vehicle ever. Call it before opening the link.
    pub fn expect_vehicle_on(&self, url: &str) {
        let mut f = self.inner.fleet.lock().unwrap();
        f.adopt.insert(url.to_string(), Instant::now() + ADOPT_FOR);
    }

    /// This link carries one vehicle only, `sysid` (a built-in simulator on
    /// loopback): it joins by itself, and nothing else heard on the link
    /// joins or shows up to be added. `None` takes the pin away. Call it
    /// before opening the link.
    pub fn pin_link(&self, url: &str, sysid: Option<u8>) {
        let mut f = self.inner.fleet.lock().unwrap();
        match sysid {
            Some(s) => {
                f.pinned.insert(url.to_string(), s);
            }
            None => {
                // Its simulator's trust ends with it (unless another link
                // is pinned to the same id).
                if let Some(s) = f.pinned.remove(url) {
                    if !f.pinned.values().any(|p| *p == s) {
                        f.trusted.remove(&s);
                    }
                }
            }
        }
    }

    /// The one vehicle a link is pinned to (`pin_link`), if any.
    pub fn link_pin(&self, url: &str) -> Option<u8> {
        self.inner.fleet.lock().unwrap().pinned.get(url).copied()
    }

    pub fn pairing(&self) -> PairingState {
        let f = self.inner.fleet.lock().unwrap();
        PairingState {
            free_sysid: f.free_sysid(),
            taken_sysids: (1..=250).filter(|&s| f.sysid_taken(s)).collect(),
            second_links: f
                .second_links
                .iter()
                .filter(|((sysid, link), _)| {
                    f.vehicles.get(sysid).is_some_and(|e| e.link_url != *link)
                })
                .map(|((sysid, link), _)| SecondLink {
                    sysid: *sysid,
                    link: link.clone(),
                })
                .collect(),
            candidates: f
                .candidates
                .iter()
                .filter(|((sysid, link_id), c)| {
                    // A clash still being checked (maybe the same vehicle on a
                    // second link) isn't shown yet.
                    let own = f.vehicles.get(sysid).map(|e| e.link_id);
                    let clash = own.is_some_and(|l| l != *link_id);
                    // The same vehicle as the one in the fleet: not a clash.
                    let same = clash
                        && (c.who.same || own.is_some_and(|l| f.mirrors.same(*sysid, l, *link_id)));
                    !same && (!clash || c.first_seen.elapsed() >= CLASH_CHECK)
                })
                .map(|((sysid, link_id), c)| {
                    let clash = f.vehicles.get(sysid).is_some_and(|e| e.link_id != *link_id);
                    PairCandidate {
                        sysid: *sysid,
                        firmware: c.firmware,
                        class: c.class,
                        link: c.link_url.clone(),
                        age_ms: c.last_seen.elapsed().as_millis() as u64,
                        can_add: !clash,
                        armed: c.armed,
                        direct: is_direct_link(&c.link_url),
                        clash,
                    }
                })
                .collect(),
        }
    }

    /// Add a new vehicle that was heard (the user said yes to it) to the fleet.
    /// Only a vehicle still being heard can be added.
    pub fn pair_add(&self, sysid: u8, link: &str) -> Result<(), Error> {
        let added = {
            let mut f = self.inner.fleet.lock().unwrap();
            self.pair_add_locked(&mut f, sysid, link)?
        };
        self.announce_added(sysid, &added);
        if self.inner.target_sys.load(Ordering::SeqCst) == 0 {
            let _ = self.set_active(sysid);
        } else {
            self.request_streams_on(&added.conn, sysid, added.compid, false);
        }
        Ok(())
    }

    /// The fleet part of `pair_add`: the candidate heard on `link` becomes
    /// the fleet's vehicle `sysid`. Nothing is announced yet.
    fn pair_add_locked(&self, f: &mut Fleet, sysid: u8, link: &str) -> Result<Added, Error> {
        let key = f
            .candidates
            .iter()
            .find(|((s, _), c)| *s == sysid && c.link_url == link)
            .map(|(k, _)| *k)
            .ok_or(Error::UnknownVehicle(sysid))?;
        if f.vehicles.contains_key(&sysid) {
            return Err(Error::SysidClash(sysid));
        }
        if f.candidates[&key].last_seen.elapsed() > LOST_AFTER {
            return Err(Error::UnknownVehicle(sysid));
        }
        let c = f.candidates.remove(&key).unwrap();
        f.adopt.remove(&c.link_url);
        f.paired.insert(sysid);
        f.unpaired_on.remove(&key);
        f.joined_once = true;
        let simulated = f.is_sim_link(&c.link_url);
        f.vehicles.insert(
            sysid,
            Entry {
                compid: c.compid,
                firmware: c.firmware,
                class: c.class,
                link_id: key.1,
                link_url: c.link_url.clone(),
                conn: c.conn.clone(),
                state: VehicleState::new(),
                last_seen: c.last_seen,
                health: LinkHealth::Ok,
                params: None,
                plane: PlaneFacts::default(),
                warning: None,
                paused: None,
                guided_radius: false,
                hl_primary: self.is_hl_link(&c.link_url),
                hl: None,
                left_url: None,
                fc: Default::default(),
                started: None,
                simulated,
            },
        );
        Ok(Added {
            compid: c.compid,
            firmware: c.firmware,
            class: c.class,
            url: c.link_url,
            conn: c.conn,
        })
    }

    fn announce_added(&self, sysid: u8, added: &Added) {
        let (firmware, class, url) = (added.firmware, added.class, &added.url);
        self.op(OpKind::Command {
            command: format!("PAIR #{sysid}"),
            params: Vec::new(),
            result: "accepted".into(),
        });
        self.emit(CoreEvent::FleetPaired {
            sysid,
            firmware,
            class,
            link: url.clone(),
            remember: true,
        });
        self.emit(CoreEvent::FleetJoined {
            sysid,
            firmware,
            class,
            link: url.clone(),
        });
        self.emit(CoreEvent::PairingChanged);
        // Home and the EKF origin for the map, as for a vehicle that joins
        // by itself.
        if let Ok(v) = self.fleet_target(sysid) {
            self.request_message_from(&v, MSG_HOME_POSITION);
            self.request_message_from(&v, MSG_GPS_GLOBAL_ORIGIN);
            // Waits for the answers: not on the caller's thread.
            let me = self.clone();
            thread::spawn(move || me.ask_plane(&v));
        }
    }

    /// Pair vehicles without the window, for this session only (the
    /// built-in simulators). Replaces the ids trusted before.
    pub fn pair_trusted(&self, sysids: &[u8]) {
        let mut f = self.inner.fleet.lock().unwrap();
        f.trusted = sysids.iter().copied().collect();
    }

    /// End the trust given by `pair_trusted` (a real link is next).
    pub fn clear_trusted(&self) {
        self.inner.fleet.lock().unwrap().trusted.clear();
    }

    /// Remove a vehicle from the fleet. It is no longer tracked or commanded;
    /// it shows as an unpaired vehicle while it is still heard.
    pub fn unpair(&self, sysid: u8) -> Result<(), Error> {
        let was = {
            let mut f = self.inner.fleet.lock().unwrap();
            let was = f.paired.remove(&sysid) | f.trusted.remove(&sysid);
            if let Some(e) = f.vehicles.remove(&sysid) {
                f.unpaired_on.insert((sysid, e.link_id));
            }
            f.current_job.remove(&sysid);
            f.side_job.remove(&sysid);
            was
        };
        if !was {
            return Err(Error::UnknownVehicle(sysid));
        }
        self.op(OpKind::Command {
            command: format!("UNPAIR #{sysid}"),
            params: Vec::new(),
            result: "accepted".into(),
        });
        self.emit(CoreEvent::FleetUnpaired { sysid });
        self.emit(CoreEvent::FleetLeft { sysid });
        if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
            self.activate_next(sysid, true);
        }
        Ok(())
    }

    /// Give an unpaired vehicle a new system id (to fix a clash): write
    /// SYSID_THISMAV / MAV_SYS_ID on its own link, reboot it (unless it
    /// already speaks with the new id, as ArduPilot 4.7 does) and wait until
    /// it is heard with the new id. Never while it is armed. Progress arrives
    /// as `FleetJob` events for the old id.
    pub fn pair_reassign(&self, sysid: u8, link: &str, new_sysid: u8) -> Result<u64, Error> {
        self.reassign(sysid, link, new_sysid)
    }

    /// Fix a clash on a UAVcast direct link: the drone there has the same
    /// system id as a vehicle already in the fleet. Like `pair_reassign`, for
    /// direct links only (the link reaches only that one drone: the user
    /// picked it by Connect ID and it approved this computer). Refused while
    /// that drone is armed.
    pub fn link_reassign(&self, sysid: u8, link: &str, new_sysid: u8) -> Result<u64, Error> {
        if !is_direct_link(link) {
            return Err(Error::Rejected(format!("{link} is not a direct link")));
        }
        self.reassign(sysid, link, new_sysid)
    }

    fn reassign(&self, sysid: u8, link: &str, new_sysid: u8) -> Result<u64, Error> {
        if new_sysid == 0 || new_sysid == GCS_SYSID || new_sysid == crate::gcs::our_sysid() {
            return Err(Error::Rejected(format!("system id {new_sysid}")));
        }
        // The vehicle in the fleet with this id may be the one to change
        // (either of two clashing drones can get the new id).
        let in_fleet = self
            .fleet()
            .into_iter()
            .find(|v| v.sysid == sysid && v.link == link);
        let (target, link_id) = {
            let f = self.inner.fleet.lock().unwrap();
            if f.sysid_taken(new_sysid) {
                return Err(Error::SysidClash(new_sysid));
            }
            let found = f
                .candidates
                .iter()
                .find(|((s, _), c)| *s == sysid && c.link_url == link)
                .map(|((_, l), c)| {
                    (
                        *l,
                        c.compid,
                        c.firmware,
                        c.class,
                        c.armed,
                        Arc::downgrade(&c.conn),
                    )
                })
                .or_else(|| {
                    let e = f.vehicles.get(&sysid).filter(|e| e.link_url == link)?;
                    let armed = in_fleet.as_ref().is_some_and(|v| v.armed);
                    Some((
                        e.link_id,
                        e.compid,
                        e.firmware,
                        e.class,
                        armed,
                        Arc::downgrade(&e.conn),
                    ))
                });
            let (link_id, comp, fw, class, armed, conn) =
                found.ok_or(Error::UnknownVehicle(sysid))?;
            // Never reboot a vehicle that may be flying.
            if armed {
                return Err(Error::Armed);
            }
            (
                Target {
                    sys: sysid,
                    comp,
                    link_id,
                    fw,
                    class,
                    // Only parameters are written here, never a mode or a command.
                    kind: Kind::new(fw, class, 0, None),
                    conn,
                    slow: false,
                },
                link_id,
            )
        };
        let job = self.inner.job_seq.fetch_add(1, Ordering::SeqCst);
        let me = self.clone();
        let link = link.to_owned();
        thread::spawn(move || {
            me.step(job, sysid, FleetStep::Started);
            let mut unnoted = None;
            let r = me.reassign_inner(job, &target, new_sysid, link_id, &link, &mut unnoted);
            match &r {
                Ok(()) => {
                    me.after_reassign(sysid, &link, new_sysid);
                    if let Some((name, was)) = unnoted {
                        // Its link may have been opened again since.
                        let now_on = me.inner.fleet.lock().unwrap().link_of(new_sysid);
                        let on = now_on.unwrap_or(link_id);
                        me.note_new_sysid(new_sysid, on, &name, was, new_sysid.into(), true);
                    }
                    me.step(job, sysid, FleetStep::Done)
                }
                Err(e) => me.step(
                    job,
                    sysid,
                    FleetStep::Failed {
                        reason: match e {
                            Error::Timeout(_) => "timeout",
                            Error::Rejected(_) => "rejected",
                            _ => "error",
                        }
                        .into(),
                        detail: Some(e.to_string()),
                    },
                ),
            }
            me.op(OpKind::Command {
                command: format!("SET_SYSID #{sysid} -> #{new_sysid}"),
                params: Vec::new(),
                result: match r {
                    Ok(()) => "accepted".into(),
                    Err(e) => e.to_string(),
                },
            });
        });
        Ok(job)
    }

    /// A vehicle now speaks with `new_sysid` on `link` instead of `sysid`.
    /// Drop the old id there (from the fleet too, if it was the fleet's
    /// vehicle), add the vehicle under its new id, and let the drone that
    /// clashed with it, if any, take the old id in the fleet. By the link's
    /// address: a USB or TCP link closes when the vehicle restarts, and has
    /// another number once it is open again.
    fn after_reassign(&self, sysid: u8, link: &str, new_sysid: u8) {
        let (was_fleet, new_heard, other_url) = {
            let mut f = self.inner.fleet.lock().unwrap();
            f.candidates
                .retain(|(s, _), c| *s != sysid || c.link_url != link);
            let was_fleet = f.vehicles.get(&sysid).is_some_and(|e| e.link_url == link);
            if was_fleet {
                // Nothing still queued for the old id may reach the drone
                // that takes it next.
                f.current_job.remove(&sysid);
                f.side_job.remove(&sysid);
                f.vehicles.remove(&sysid);
            }
            let new_heard = f
                .candidates
                .iter()
                .any(|((s, _), c)| *s == new_sysid && c.link_url == link);
            let other_url = if was_fleet {
                f.candidates
                    .iter()
                    .find(|((s, _), _)| *s == sysid)
                    .map(|(_, c)| c.link_url.clone())
            } else {
                None
            };
            (was_fleet, new_heard, other_url)
        };
        if was_fleet {
            self.emit(CoreEvent::FleetLeft { sysid });
            if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
                self.activate_next(sysid, true);
            }
        }
        // Errors here only mean it joined by itself already.
        if new_heard {
            let _ = self.pair_add(new_sysid, link);
        }
        if let Some(url) = other_url {
            let _ = self.pair_add(sysid, &url);
        }
        self.emit(CoreEvent::PairingChanged);
    }

    /// Put the drone heard with `sysid` on `link` in the fleet in place of
    /// the vehicle that has that id now (two drones with one id: the user
    /// wants to work on the other one, e.g. to change its id by hand). The
    /// vehicle it replaces stays heard as a clash. Refused while either is
    /// armed.
    pub fn pair_swap(&self, sysid: u8, link: &str) -> Result<(), Error> {
        if self.fleet().iter().any(|v| v.sysid == sysid && v.armed) {
            return Err(Error::Armed);
        }
        {
            // Check before touching anything: the drone is heard now, disarmed.
            let f = self.inner.fleet.lock().unwrap();
            let c = f
                .candidates
                .iter()
                .find(|((s, _), c)| *s == sysid && c.link_url == link)
                .map(|(_, c)| c)
                .ok_or(Error::UnknownVehicle(sysid))?;
            if c.armed {
                return Err(Error::Armed);
            }
            if c.last_seen.elapsed() > LOST_AFTER {
                return Err(Error::UnknownVehicle(sysid));
            }
        }
        // The active vehicle's state and parameters are the old drone's: let
        // go of them first so nothing is parked on the new drone's entry.
        let was_active = self.inner.target_sys.load(Ordering::SeqCst) == sysid;
        if was_active {
            self.release_active(sysid);
        }
        // Replace under one lock; on failure the old vehicle stays.
        let added = {
            let mut f = self.inner.fleet.lock().unwrap();
            let old = f.vehicles.remove(&sysid);
            match self.pair_add_locked(&mut f, sysid, link) {
                Ok(a) => {
                    f.current_job.remove(&sysid);
                    f.side_job.remove(&sysid);
                    f.side_job.remove(&sysid);
                    Ok(a)
                }
                Err(e) => {
                    if let Some(old) = old {
                        f.vehicles.insert(sysid, old);
                    }
                    Err(e)
                }
            }
        };
        match added {
            Ok(a) => {
                self.emit(CoreEvent::FleetLeft { sysid });
                self.announce_added(sysid, &a);
                if was_active || self.inner.target_sys.load(Ordering::SeqCst) == 0 {
                    let _ = self.set_active(sysid);
                } else {
                    self.request_streams_on(&a.conn, sysid, a.compid, false);
                }
                Ok(())
            }
            Err(e) => {
                if was_active {
                    let _ = self.set_active(sysid);
                }
                Err(e)
            }
        }
    }

    /// No active vehicle for now (its drone is being replaced in the fleet).
    fn release_active(&self, old: u8) {
        self.inner.active_gen.fetch_add(1, Ordering::SeqCst);
        self.inner.target_sys.store(0, Ordering::SeqCst);
        *self.inner.state.lock().unwrap() = VehicleState::new();
        *self.inner.params.lock().unwrap() = ParamStore::default();
        self.inner.subs.lock().unwrap().clear();
        self.emit(CoreEvent::VehicleLost {
            sysid: old,
            gone: false,
        });
    }

    /// The fleet's vehicle `sysid` on `link` was given `new_sysid` by hand
    /// (Parameters, then a restart): once it is heard there with the new id
    /// and the old id has gone quiet, move it over as an automatic change
    /// would, so a drone that clashed with it can take the old id.
    pub fn pair_moved(&self, sysid: u8, link: &str, new_sysid: u8) -> Result<(), Error> {
        {
            let f = self.inner.fleet.lock().unwrap();
            let e = f
                .vehicles
                .get(&sysid)
                .filter(|e| e.link_url == link)
                .ok_or(Error::UnknownVehicle(sysid))?;
            if e.last_seen.elapsed() < MOVED_QUIET {
                return Err(Error::Rejected(format!("system id {sysid} is still heard")));
            }
            let heard = f.candidates.iter().any(|((s, _), c)| {
                *s == new_sysid && c.link_url == link && c.last_seen.elapsed() < LOST_AFTER
            });
            if !heard {
                return Err(Error::UnknownVehicle(new_sysid));
            }
        }
        self.after_reassign(sysid, link, new_sysid);
        Ok(())
    }

    fn reassign_inner(
        &self,
        job: u64,
        v: &Target,
        new_sysid: u8,
        link_id: u32,
        link: &str,
        // The parameter and its old value, when the change is still to be
        // noted once the vehicle is in the fleet with the new id.
        unnoted: &mut Option<(String, f64)>,
    ) -> Result<(), Error> {
        self.step(
            job,
            v.sys,
            FleetStep::Sending {
                what: "param".into(),
                attempt: 1,
            },
        );
        // Each autopilot names its id setting differently (SYSID_THISMAV is
        // MAV_SYSID from ArduPilot 4.7, found through its alias): ask for each
        // name this firmware may use, its own first, and write the one it has.
        let found = sysid_param_names(v.fw)
            .iter()
            .find_map(|n| self.find_param_on(v, n))
            .ok_or(Error::Timeout("parameter read"))?;
        let (name, ptype, current) = (found.name.as_str(), found.ptype, found.value);
        let sub = self.fleet_subscribe();
        let ptype_enum = MavParamType::from_u8(ptype).unwrap_or(MavParamType::MAV_PARAM_TYPE_INT16);
        // ArduPilot 4.7 uses a new MAV_SYSID at once, without a reboot: its
        // answer to the write already comes from the new id, and the old id
        // never answers again. 4.6 and PX4 answer from the old id and take the
        // new one at the reboot. So listen for both ids, on this link only.
        let mut live = false;
        let mut ok = false;
        let mut attempts = 0u8;
        for attempt in 0..3u8 {
            attempts = attempt + 1;
            if attempt > 0 {
                self.step(
                    job,
                    v.sys,
                    FleetStep::Sending {
                        what: "param".into(),
                        attempt: attempt + 1,
                    },
                );
            }
            self.tx(
                &*v.conn()?,
                &MavMessage::PARAM_SET(PARAM_SET_DATA {
                    param_value: params::encode(v.fw, ptype, new_sysid as f64),
                    target_system: v.sys,
                    target_component: v.comp,
                    param_id: name.into(),
                    param_type: ptype_enum,
                }),
            )
            .map_err(crate::view_only::io_err)?;
            let got = wait_ids(
                &sub,
                &[v.sys, new_sysid],
                link_id,
                Duration::from_millis(1500),
                |s, m| match m {
                    MavMessage::PARAM_VALUE(p) if params::id_str(&p.param_id) == name => {
                        Some((s, params::decode(v.fw, p.param_type as u8, p.param_value)))
                    }
                    // A missed answer: the vehicle already speaks with the new id.
                    MavMessage::HEARTBEAT(_) if s == new_sysid => Some((s, new_sysid as f64)),
                    _ => None,
                },
            );
            if let Some((from, val)) = got {
                if (val - new_sysid as f64).abs() > 0.5 {
                    return Err(Error::Rejected(format!("{name} stayed {val}")));
                }
                live = from == new_sysid;
                ok = true;
                break;
            }
        }
        if !ok {
            return Err(Error::Timeout("parameter write"));
        }
        // Some autopilots (ACFLY) echo what was sent whether it was kept or
        // not: read it back before restarting, unless the new id is live.
        if !live {
            // A late echo of a resent write would pass for the answer: let
            // echoes still on the way arrive before asking.
            thread::sleep(Duration::from_millis(if attempts > 1 { 2000 } else { 300 }));
            // No answer: don't restart a drone whose id may not have changed.
            let back = self
                .find_param_on(v, name)
                .ok_or(Error::Timeout("parameter read-back"))?;
            if (back.value - new_sysid as f64).abs() > 0.5 {
                return Err(Error::Rejected(format!("{name} stayed {}", back.value)));
            }
        }
        let was = found.to_vehicle(current);
        if !self.note_new_sysid(v.sys, link_id, name, was, new_sysid.into(), false) {
            *unnoted = Some((name.into(), was));
        }
        self.step(
            job,
            v.sys,
            FleetStep::Param {
                name: name.into(),
                from: Some(current),
                to: new_sysid as f64,
            },
        );
        if !live {
            // Reboot so the new id takes effect. Some autopilots answer before
            // rebooting, some don't; either way we wait for the new id.
            self.step(
                job,
                v.sys,
                FleetStep::Sending {
                    what: "reboot".into(),
                    attempt: 1,
                },
            );
            let _ = self.tx(
                &*v.conn()?,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: 1.0,
                    param2: 0.0,
                    param3: 0.0,
                    param4: 0.0,
                    param5: 0.0,
                    param6: 0.0,
                    param7: 0.0,
                    command: MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
                    target_system: v.sys,
                    target_component: v.comp,
                    confirmation: 0,
                }),
            );
        }
        self.step(
            job,
            v.sys,
            FleetStep::Waiting {
                what: "newId".into(),
            },
        );
        let rebooted = Instant::now();
        let end = rebooted + Duration::from_secs(60);
        while Instant::now() < end {
            {
                let f = self.inner.fleet.lock().unwrap();
                // By the link's address: a USB or TCP link closes when the
                // vehicle restarts, and has another number once it is open
                // again.
                let heard = |id: u8, within: Duration| {
                    f.candidates.iter().any(|((s, _), c)| {
                        *s == id && c.link_url == link && c.last_seen.elapsed() < within
                    })
                };
                let in_fleet = |id: u8| f.vehicles.get(&id).filter(|e| e.link_url == link);
                // Back after the restart with the old id: the setting didn't
                // stick. Say so instead of waiting out the minute.
                let old_back = !live
                    && rebooted.elapsed() > OLD_ID_BACK_AFTER
                    && (heard(v.sys, Duration::from_secs(1))
                        || in_fleet(v.sys)
                            .is_some_and(|e| e.last_seen.elapsed() < Duration::from_secs(1)))
                    && !heard(new_sysid, Duration::MAX);
                if old_back {
                    return Err(Error::Rejected(format!(
                        "it restarted and still uses id {}; set {name} to {new_sysid} on it and restart it",
                        v.sys
                    )));
                }
                if in_fleet(new_sysid).is_some() || heard(new_sysid, STALE_AFTER) {
                    return Ok(());
                }
            }
            thread::sleep(Duration::from_millis(200));
        }
        Err(Error::Timeout("vehicle with the new id"))
    }

    // ------------------------------------------------------------ fleet commands

    /// Run a command on several vehicles at once. Returns a job id right away;
    /// each vehicle's progress arrives as `CoreEvent::FleetJob`. Every vehicle
    /// is addressed by its own system id and must acknowledge on its own:
    /// nothing is broadcast.
    pub fn fleet_run(&self, action: FleetAction, targets: Vec<u8>) -> Result<u64, Error> {
        self.fleet_run_spaced(action, targets, 0.0)
    }

    /// Like [`Gcs::fleet_run`], but the vehicles start one after another:
    /// the n-th target (in the given order) waits `gap_s` × n seconds first,
    /// so a swarm takes off or starts its missions with room between them.
    /// A vehicle still waiting its turn shows `Waiting { what: "turn" }` and
    /// drops out ("superseded") if another command reaches it meanwhile.
    pub fn fleet_run_spaced(
        &self,
        action: FleetAction,
        targets: Vec<u8>,
        gap_s: f32,
    ) -> Result<u64, Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        if targets.is_empty() {
            return Err(Error::NoVehicle);
        }
        let job = self.inner.job_seq.fetch_add(1, Ordering::SeqCst);
        {
            let mut f = self.inner.fleet.lock().unwrap();
            let last = LastCommand {
                job,
                kind: action.kind(),
                steers: action.steers(),
            };
            for s in &targets {
                match &action {
                    FleetAction::Roi { aims, .. }
                        if aims
                            .iter()
                            .any(|(v, aim)| v == s && f.aims.get(v) != Some(aim)) =>
                    {
                        // Not registered: this vehicle's part ends as superseded.
                        continue;
                    }
                    FleetAction::Roi { .. } | FleetAction::Gimbal { .. } => {
                        let aim = self.new_aim(&mut f, *s);
                        f.aim_jobs.insert(*s, (job, aim));
                    }
                    // Its retries go on: it also gives back the yaw, which
                    // turning the gimbal doesn't.
                    FleetAction::RoiNone => {
                        self.new_aim(&mut f, *s);
                    }
                    _ => {}
                }
                if last.steers {
                    f.current_job.insert(*s, job);
                    f.side_job.remove(s);
                    f.last_steer.insert(*s, last.clone());
                } else {
                    f.side_job.insert(*s, job);
                }
            }
        }
        let gap = if gap_s.is_finite() {
            gap_s.clamp(0.0, MAX_START_GAP_S)
        } else {
            0.0
        };
        for (i, sys) in targets.into_iter().enumerate() {
            let me = self.clone();
            let action = action.clone();
            let delay = Duration::from_secs_f32(gap * i as f32);
            thread::Builder::new()
                .name(format!("fleet-{job}-{sys}"))
                .spawn(move || me.fleet_exec(job, sys, &action, delay))
                .map_err(crate::view_only::io_err)?;
        }
        Ok(job)
    }

    /// The cameras of `targets` are being aimed at a place that still needs a
    /// lookup (the ground height there). Returns each vehicle's aim, for
    /// [`FleetAction::Roi`]: if the pilot aims elsewhere or stops pointing
    /// before the answer is in, the late aim is dropped. Every window, the
    /// joystick and the gimbal controls count.
    pub fn aim_begin(&self, targets: &[u8]) -> Vec<u64> {
        let mut f = self.inner.fleet.lock().unwrap();
        targets.iter().map(|&s| self.new_aim(&mut f, s)).collect()
    }

    /// The newest aim of each vehicle's camera (0: none yet).
    pub fn latest_aims(&self, targets: &[u8]) -> Vec<u64> {
        let f = self.inner.fleet.lock().unwrap();
        targets
            .iter()
            .map(|s| f.aims.get(s).copied().unwrap_or(0))
            .collect()
    }

    /// The active vehicle's camera is being aimed now. Returns a handle that
    /// only reaches that vehicle, so the command can't go to another one if
    /// the active vehicle changes on the way.
    pub fn aiming(&self) -> Gcs {
        let sys = self.expect.unwrap_or_else(|| self.target().0);
        self.new_aim(&mut self.inner.fleet.lock().unwrap(), sys);
        self.for_vehicle(Some(sys))
    }

    /// Numbered like the jobs, which never start over: an aim from before a
    /// reconnect can't match a new one.
    fn new_aim(&self, f: &mut Fleet, sys: u8) -> u64 {
        let aim = self.inner.job_seq.fetch_add(1, Ordering::SeqCst);
        f.aims.insert(sys, aim);
        aim
    }

    /// Wait `delay` before this vehicle's part of a spaced command, giving up
    /// as soon as another command takes the vehicle over.
    fn wait_turn(&self, job: u64, sys: u8, delay: Duration) -> Result<(), Error> {
        if delay.is_zero() {
            return Ok(());
        }
        self.step(
            job,
            sys,
            FleetStep::Waiting {
                what: "turn".into(),
            },
        );
        let until = Instant::now() + delay;
        loop {
            if !self.is_current(job, sys) {
                return Err(Error::Cancelled);
            }
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(());
            }
            thread::sleep(left.min(Duration::from_millis(100)));
        }
    }

    fn step(&self, job: u64, sysid: u8, step: FleetStep) {
        self.emit(CoreEvent::FleetJob(FleetJobEvent { job, sysid, step }));
    }

    /// Which command took `sys` over from steering job `job`.
    pub(crate) fn last_steer(&self, sys: u8, job: u64) -> Option<String> {
        let f = self.inner.fleet.lock().unwrap();
        let last = f.last_steer.get(&sys).filter(|c| c.job > job)?;
        Some(last.kind.to_string())
    }

    pub(crate) fn is_current(&self, job: u64, sys: u8) -> bool {
        let f = self.inner.fleet.lock().unwrap();
        if f.aim_jobs
            .get(&sys)
            .is_some_and(|(j, aim)| *j == job && f.aims.get(&sys) != Some(aim))
        {
            return false;
        }
        f.current_job.get(&sys) == Some(&job) || f.side_job.get(&sys) == Some(&job)
    }

    pub(crate) fn fleet_target(&self, sys: u8) -> Result<Target, Error> {
        let f = self.inner.fleet.lock().unwrap();
        let e = f.vehicles.get(&sys).ok_or(Error::UnknownVehicle(sys))?;
        let kind = entry_kind(e, e.state.telemetry.mav_type);
        // During a satellite takeover, commands and their answers go over the backup.
        Ok(Target {
            sys,
            comp: e.compid,
            link_id: e.route_link_id(),
            fw: kind.firmware,
            class: kind.class,
            kind,
            conn: Arc::downgrade(&e.route_conn()),
            slow: e.on_hl(),
        })
    }

    pub(crate) fn fleet_tel(&self, sys: u8) -> Option<Telemetry> {
        self.inner
            .fleet
            .lock()
            .unwrap()
            .vehicles
            .get_mut(&sys)
            .map(|e| e.state.snapshot())
    }

    /// The vehicle's latest warning, if it came after `since` (e.g. "PreArm: ...").
    fn warning_since(&self, sys: u8, since: Instant) -> Option<String> {
        let f = self.inner.fleet.lock().unwrap();
        f.vehicles
            .get(&sys)
            .and_then(|e| e.warning.as_ref())
            .filter(|w| w.0 >= since)
            .map(|w| w.1.clone())
    }

    fn fleet_exec(&self, job: u64, sys: u8, action: &FleetAction, delay: Duration) {
        self.step(job, sys, FleetStep::Started);
        let mut started = Instant::now();
        let r = self.wait_turn(job, sys, delay).and_then(|_| {
            started = Instant::now();
            self.fleet_exec_inner(job, sys, action)
        });
        let result = match &r {
            Ok(Outcome::Done) => {
                self.step(job, sys, FleetStep::Done);
                "accepted".to_string()
            }
            Ok(Outcome::Skipped(why)) => {
                self.step(
                    job,
                    sys,
                    FleetStep::Skipped {
                        reason: (*why).into(),
                    },
                );
                format!("skipped: {why}")
            }
            Err(e) => {
                // The vehicle's own explanation often comes as a status text
                // right after the rejection.
                if matches!(
                    e,
                    Error::Rejected(_) | Error::MissionRejected(..) | Error::Timeout(_)
                ) {
                    thread::sleep(Duration::from_millis(300));
                }
                let (reason, detail) = match e {
                    Error::Rejected(r) if r == ORIGIN_ALREADY_SET => ("originSet", None),
                    Error::Rejected(r) => (
                        "rejected",
                        self.warning_since(sys, started).or_else(|| {
                            // The vehicle's own words as it said them; a bare
                            // result code as a short word ("denied").
                            Some(match r.strip_prefix("MAV_RESULT_") {
                                Some(code) => code.to_ascii_lowercase(),
                                None => r.clone(),
                            })
                        }),
                    ),
                    Error::MissionRejected(r, _, why) => (
                        "rejected",
                        why.clone()
                            .or_else(|| self.warning_since(sys, started))
                            .or_else(|| {
                                Some(r.trim_start_matches("MAV_MISSION_").to_ascii_lowercase())
                            }),
                    ),
                    Error::Timeout(_) => ("timeout", self.warning_since(sys, started)),
                    Error::Cancelled => ("superseded", None),
                    Error::UnknownMode(m) => ("unknownMode", Some(m.clone())),
                    Error::UnsupportedVehicle => ("unsupported", None),
                    Error::NotForVehicle(what) => ("notForVehicle", Some(what.clone())),
                    Error::VehicleChanged => ("vehicleChanged", None),
                    Error::UnknownVehicle(_) => ("gone", None),
                    other => ("error", Some(other.to_string())),
                };
                self.step(
                    job,
                    sys,
                    FleetStep::Failed {
                        reason: reason.into(),
                        detail: detail.clone(),
                    },
                );
                match detail {
                    Some(d) => format!("{reason}: {d}"),
                    None => reason.to_string(),
                }
            }
        };
        self.op(OpKind::Command {
            command: format!("FLEET {} #{sys}", action.name()),
            params: Vec::new(),
            result,
        });
    }

    fn fleet_exec_inner(&self, job: u64, sys: u8, action: &FleetAction) -> Result<Outcome, Error> {
        let mut v = self.fleet_target(sys)?;
        let tel = self.fleet_tel(sys).ok_or(Error::UnknownVehicle(sys))?;
        // Never guess what a command means: an unknown kind of vehicle gets
        // nothing but disarm.
        if !v.kind.supported() && !matches!(action, FleetAction::Disarm) {
            return Err(Error::UnsupportedVehicle);
        }
        // A fixed-wing ArduPlane may be a QuadPlane: ask it before choosing
        // between a vertical and a runway landing or takeoff.
        if v.kind.vtol == Vtol::Unknown
            && matches!(action, FleetAction::Land | FleetAction::Takeoff { .. })
        {
            if let Some((_, q)) = self.read_param_from(&v, "Q_ENABLE") {
                v.kind.vtol = if q.round() as i64 != 0 {
                    Vtol::Yes
                } else {
                    Vtol::No
                };
            }
        }
        match action {
            FleetAction::Arm => {
                if tel.armed {
                    return Ok(Outcome::Skipped("alreadyArmed"));
                }
                self.arm_to(job, &v, true)?;
            }
            FleetAction::Disarm => {
                if !tel.armed {
                    return Ok(Outcome::Skipped("alreadyDisarmed"));
                }
                // A rover or boat has no height to come down from (its relative
                // altitude drifts with the EKF): only moving counts there.
                let ground = matches!(v.kind.class, VehicleClass::Rover | VehicleClass::Boat);
                if if ground {
                    tel.groundspeed > 1.0
                } else {
                    airborne(&tel)
                } {
                    return Ok(Outcome::Skipped("airborne"));
                }
                self.arm_to(job, &v, false)?;
            }
            FleetAction::Takeoff { alt, alts } => {
                if airborne(&tel) {
                    return Ok(Outcome::Skipped("airborne"));
                }
                let alt = alt_for(alts, sys).unwrap_or(*alt);
                self.takeoff_to(job, &v, &tel, alt)?;
            }
            FleetAction::UploadMission { missions } => {
                let Some((_, items)) = missions.iter().find(|(s, _)| *s == sys) else {
                    return Ok(Outcome::Skipped("noMission"));
                };
                self.upload_mission_to(job, &v, items)?;
            }
            FleetAction::FlyMission { alt, alts } => {
                let m = autopilot::auto_mode(v.fw, v.class)
                    .ok_or_else(|| Error::NotForVehicle("mission".into()))?;
                let flying = airborne(&tel);
                if flying && tel.mode.eq_ignore_ascii_case(m) {
                    return Ok(Outcome::Skipped("alreadyInMode"));
                }
                // Nothing to fly: it would arm and take off, then refuse the
                // mission and hang there. A mission written a moment ago shows
                // in the next MISSION_CURRENT (about one a second).
                let holds = |t: &Telemetry| t.mission_state != autopilot::MISSION_STATE_NO_MISSION;
                if !holds(&tel) && !self.wait_tel(sys, crate::gcs::MISSION_SEEN, holds) {
                    return Ok(Outcome::Skipped("noMission"));
                }
                // A fixed-wing plane takes off with its mission's own takeoff item.
                let lift = !flying
                    && autopilot::takeoff_method(v.kind)
                        .is_some_and(|m| m != Takeoff::PlaneTakeoffMode);
                if lift {
                    let alt = alt_for(alts, sys).unwrap_or(*alt);
                    self.takeoff_to(job, &v, &tel, alt)?;
                }
                self.mode_to(job, &v, m)?;
                if !lift && !flying {
                    if !self.fleet_tel(sys).is_some_and(|t| t.armed) {
                        self.arm_to(job, &v, true)?;
                    }
                    if v.fw == Firmware::ArduPilot {
                        self.command_to(job, &v, MavCmd::MAV_CMD_MISSION_START, [0.0; 7], "start")?;
                    }
                }
            }
            FleetAction::Mode { mode } => {
                if v.kind.mode(mode).is_none() {
                    return Err(Error::UnknownMode(mode.clone()));
                }
                if tel.mode.eq_ignore_ascii_case(mode) {
                    return Ok(Outcome::Skipped("alreadyInMode"));
                }
                self.mode_to(job, &v, mode)?;
                // TAKEOFF or AUTO on a disarmed vehicle: accepted, but nothing
                // happens until it is armed. Say so rather than look done.
                if let Some(what) = autopilot::waits_for_arming(v.kind, mode) {
                    if !self.fleet_tel(sys).is_some_and(|t| t.armed) {
                        self.step(
                            job,
                            sys,
                            FleetStep::Note {
                                code: format!("waitsForArming.{what}"),
                            },
                        );
                    }
                }
            }
            FleetAction::Rtl { alts } => {
                let m = autopilot::rtl_mode(v.fw, v.class)
                    .ok_or_else(|| Error::NotForVehicle("rtl".into()))?;
                if let Some(alt) = alt_for(alts, sys) {
                    self.set_rtl_alt(job, &v, alt)?;
                }
                if tel.mode.eq_ignore_ascii_case(m) {
                    return Ok(Outcome::Skipped("alreadyInMode"));
                }
                self.mode_to(job, &v, m)?;
            }
            FleetAction::Land => match autopilot::land_action(v.kind) {
                Some(Land::Mode(m)) => {
                    if tel.mode.eq_ignore_ascii_case(m) {
                        return Ok(Outcome::Skipped("alreadyInMode"));
                    }
                    self.mode_to(job, &v, m)?;
                }
                Some(Land::LandStart) => {
                    self.command_to(job, &v, MavCmd::MAV_CMD_DO_LAND_START, [0.0; 7], "land")?;
                }
                None => return Err(Error::NotForVehicle("land".into())),
            },
            FleetAction::StartMission => {
                let m = autopilot::auto_mode(v.fw, v.class)
                    .ok_or_else(|| Error::NotForVehicle("mission".into()))?;
                let start =
                    v.fw == Firmware::ArduPilot && v.class == VehicleClass::Copter && tel.armed;
                if tel.mode.eq_ignore_ascii_case(m) && !start {
                    return Ok(Outcome::Skipped("alreadyInMode"));
                }
                if !tel.mode.eq_ignore_ascii_case(m) {
                    self.mode_to(job, &v, m)?;
                }
                // An armed ArduCopter on the ground waits in AUTO for the
                // throttle; MISSION_START takes off (ignored while it runs).
                if start {
                    self.command_to(
                        job,
                        &v,
                        MavCmd::MAV_CMD_MISSION_START,
                        [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                        "mission",
                    )?;
                }
            }
            FleetAction::Hold => {
                if !tel.armed {
                    return Ok(Outcome::Skipped("disarmed"));
                }
                let m =
                    hold_mode(v.fw, v.class).ok_or_else(|| Error::NotForVehicle("hold".into()))?;
                if tel.mode.eq_ignore_ascii_case(m) {
                    if !under_way_in_hold(v.kind, &tel) {
                        return Ok(Outcome::Skipped("alreadyInMode"));
                    }
                    self.stop_here(job, &v)?;
                } else {
                    self.mode_to(job, &v, m)?;
                }
            }
            FleetAction::Pause => {
                if !tel.armed {
                    return Ok(Outcome::Skipped("disarmed"));
                }
                let hold =
                    hold_mode(v.fw, v.class).ok_or_else(|| Error::NotForVehicle("hold".into()))?;
                let mut pause = autopilot::pause_method(v.kind, &tel.mode)
                    .ok_or_else(|| Error::NotForVehicle("pause".into()))?;
                if self.fleet_paused(sys).is_some() {
                    return Ok(Outcome::Skipped("alreadyPaused"));
                }
                // A finished mission has nothing to resume: going back to the
                // mission mode would start it again from item 1, so Pause
                // only holds and Continue isn't offered.
                let finished = tel.mission_state == autopilot::MISSION_STATE_COMPLETE;
                // Nothing left to pause in place either: just hold.
                if finished
                    && autopilot::auto_mode(v.fw, v.class)
                        .is_some_and(|m| tel.mode.eq_ignore_ascii_case(m))
                {
                    pause = autopilot::Pause::HoldMode { resumable: false };
                }
                let how = match pause {
                    autopilot::Pause::Command => {
                        match self.command_to(
                            job,
                            &v,
                            MavCmd::MAV_CMD_DO_PAUSE_CONTINUE,
                            [0.0; 7],
                            "pause",
                        ) {
                            Ok(()) => Some(PauseHow::Command),
                            // This firmware or this mission item can't pause
                            // in place: hold instead, as Continue can undo.
                            Err(Error::Rejected(_)) => {
                                self.mode_to(job, &v, hold)?;
                                // Continue can only go back to the mission:
                                // a Guided target isn't kept.
                                let auto = autopilot::auto_mode(v.fw, v.class);
                                (!finished
                                    && auto.is_some_and(|m| tel.mode.eq_ignore_ascii_case(m)))
                                .then_some(PauseHow::Mode)
                            }
                            Err(e) => return Err(e),
                        }
                    }
                    autopilot::Pause::HoldMode { resumable } => {
                        if tel.mode.eq_ignore_ascii_case(hold) {
                            if !under_way_in_hold(v.kind, &tel) {
                                return Ok(Outcome::Skipped("alreadyInMode"));
                            }
                            self.stop_here(job, &v)?;
                        } else {
                            self.mode_to(job, &v, hold)?;
                        }
                        (resumable && !finished).then_some(PauseHow::Mode)
                    }
                };
                if let Some(how) = how {
                    let shows = match how {
                        PauseHow::Command => tel.mode.clone(),
                        PauseHow::Mode => hold.to_string(),
                    };
                    if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&sys) {
                        e.paused = Some((how, shows));
                    }
                }
            }
            FleetAction::Continue => {
                let Some(how) = self.fleet_paused(sys) else {
                    return Ok(Outcome::Skipped("notPaused"));
                };
                match how {
                    PauseHow::Command => self.command_to(
                        job,
                        &v,
                        MavCmd::MAV_CMD_DO_PAUSE_CONTINUE,
                        [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                        "continue",
                    )?,
                    PauseHow::Mode => {
                        let m = autopilot::auto_mode(v.fw, v.class)
                            .ok_or_else(|| Error::NotForVehicle("mission".into()))?;
                        self.mode_to(job, &v, m)?;
                    }
                }
                if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&sys) {
                    e.paused = None;
                }
            }
            FleetAction::LoiterRadius { radius, exact } => {
                let lr = autopilot::loiter_radius(v.kind)
                    .ok_or_else(|| Error::NotForVehicle("loiterRadius".into()))?;
                let want = if *exact {
                    radius.round()
                } else {
                    loiter_radius_value(&lr, *radius)
                };
                match self.set_fleet_param(job, &v, lr.param, want as f64, 1.0)? {
                    None => return Err(Error::NotForVehicle("loiterRadius".into())),
                    Some(got) if (got - want as f64).abs() >= 0.5 => {
                        return Err(Error::Rejected(format!("{} stayed at {got}", lr.param)));
                    }
                    Some(_) => {}
                }
            }
            FleetAction::ChangeAlt { alt } => {
                if !tel.armed {
                    return Ok(Outcome::Skipped("disarmed"));
                }
                if !autopilot::changes_altitude(v.kind) {
                    return Err(Error::NotForVehicle("changeAlt".into()));
                }
                if !airborne(&tel) {
                    return Ok(Outcome::Skipped("notFlying"));
                }
                if !tel.has_position {
                    return Ok(Outcome::Skipped("noPosition"));
                }
                let paused = self.fleet_paused(sys);
                self.fly_to(job, &v, &tel, tel.lat, tel.lon, *alt)?;
                self.resume_after_new_target(job, &v, paused)?;
            }
            FleetAction::FlyTo {
                lat,
                lon,
                alt,
                points,
            } => {
                if !tel.armed {
                    return Ok(Outcome::Skipped("disarmed"));
                }
                let (lat, lon, alt) = points
                    .iter()
                    .find(|p| p.0 == sys)
                    .map(|p| (p.1, p.2, p.3))
                    .unwrap_or((*lat, *lon, *alt));
                let paused = self.fleet_paused(sys);
                self.fly_to(job, &v, &tel, lat, lon, alt)?;
                self.resume_after_new_target(job, &v, paused)?;
            }
            FleetAction::Orbit {
                lat,
                lon,
                radius,
                clockwise,
                speed,
                alt,
                adjust,
            } => {
                if !tel.armed {
                    return Ok(Outcome::Skipped("disarmed"));
                }
                let o = autopilot::orbit_method_now(v.kind, tel.vtol_state)
                    .ok_or_else(|| Error::NotForVehicle("orbit".into()))?;
                if !airborne(&tel) {
                    return Ok(Outcome::Skipped("notFlying"));
                }
                if !radius.is_finite() || *radius < MIN_ORBIT_RADIUS || *radius > MAX_ORBIT_RADIUS {
                    return Err(Error::Rejected(format!("radius {radius} m")));
                }
                let req = OrbitRequest {
                    lat: *lat,
                    lon: *lon,
                    radius: *radius,
                    clockwise: *clockwise,
                    speed: if speed.is_finite() && *speed > 0.0 {
                        *speed
                    } else {
                        0.0
                    },
                    alt: alt.filter(|a| a.is_finite()),
                    adjust: *adjust,
                };
                self.orbit(job, &v, &tel, o, &req)?;
            }
            FleetAction::Roi {
                lat,
                lon,
                alt,
                alts,
                ..
            } => {
                let alt = alt_for(alts, sys).unwrap_or(*alt);
                // PX4 ignores the frame and always reads the height as above
                // sea level.
                let (frame, z) = if v.fw == Firmware::Px4 {
                    (
                        MavFrame::MAV_FRAME_GLOBAL_INT,
                        tel.alt_msl - tel.alt_rel + alt,
                    )
                } else {
                    (MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, alt)
                };
                self.command_int_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_SET_ROI_LOCATION,
                    frame,
                    [0.0; 4],
                    (*lat, *lon, z),
                    "roi",
                )?;
            }
            FleetAction::RoiNone => {
                self.command_to(job, &v, MavCmd::MAV_CMD_DO_SET_ROI_NONE, [0.0; 7], "roi")?;
            }
            FleetAction::TriggerCamera => {
                if v.fw == Firmware::Px4 {
                    // One image, no interval.
                    self.command_to(
                        job,
                        &v,
                        MavCmd::MAV_CMD_IMAGE_START_CAPTURE,
                        [0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0],
                        "camera",
                    )?;
                } else {
                    // DIGICAM_CONTROL param5 = 1: shoot.
                    self.command_to(
                        job,
                        &v,
                        MavCmd::MAV_CMD_DO_DIGICAM_CONTROL,
                        [0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                        "camera",
                    )?;
                }
            }
            FleetAction::SetHome { lat, lon, alt } => {
                let alt = if let Some(a) = alt {
                    *a
                } else if tel.has_home {
                    tel.home_alt
                } else {
                    tel.alt_msl - tel.alt_rel
                };
                let sub = self.fleet_subscribe();
                self.command_int_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_SET_HOME,
                    MavFrame::MAV_FRAME_GLOBAL_INT,
                    [0.0; 4],
                    (*lat, *lon, alt),
                    "home",
                )?;
                // The map's H and the distance to home follow the vehicle's
                // own HOME_POSITION, so the job ends when that comes back
                // (Mission Planner issue 2389: a home set from the map that
                // the map never showed).
                self.confirm_home(job, &v, &sub, (*lat, *lon), Some(alt), 1.0)?;
            }
            FleetAction::SetHomeCurrent => {
                if !tel.has_position {
                    return Err(Error::Rejected("no position estimate".into()));
                }
                let sub = self.fleet_subscribe();
                // In the air only home's place moves: its height is what
                // every relative height counts from, and the vehicle's own
                // would make 30 m up the new zero.
                if home_keeps_height(v.kind.class, &tel) {
                    let at = (tel.lat, tel.lon);
                    self.command_int_to(
                        job,
                        &v,
                        MavCmd::MAV_CMD_DO_SET_HOME,
                        MavFrame::MAV_FRAME_GLOBAL_INT,
                        [0.0; 4],
                        (at.0, at.1, tel.home_alt),
                        "home",
                    )?;
                    self.confirm_home(job, &v, &sub, at, Some(tel.home_alt), 1.0)?;
                    return Ok(Outcome::Done);
                }
                // param1 = 1: where the vehicle is now (its own estimate).
                self.command_int_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_SET_HOME,
                    MavFrame::MAV_FRAME_GLOBAL_INT,
                    [1.0, 0.0, 0.0, 0.0],
                    (0.0, 0.0, 0.0),
                    "home",
                )?;
                // A report near where the vehicle is: an older home (sent
                // while the command was on its way) doesn't confirm it.
                let now = self.fleet_tel(sys).unwrap_or(tel.clone());
                self.confirm_home(job, &v, &sub, (now.lat, now.lon), None, 5.0)?;
            }
            FleetAction::SetOrigin { lat, lon, alt } => {
                // No altitude given: home's, else sea level. The UI sends the
                // ground height at the point when it knows it.
                let alt = alt.unwrap_or(if tel.has_home { tel.home_alt } else { 0.0 });
                let msg = MavMessage::SET_GPS_GLOBAL_ORIGIN(SET_GPS_GLOBAL_ORIGIN_DATA {
                    latitude: (*lat * 1e7).round() as i32,
                    longitude: (*lon * 1e7).round() as i32,
                    altitude: (alt * 1000.0).round() as i32,
                    target_system: v.sys,
                    time_usec: std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_micros() as u64)
                        .unwrap_or(0),
                });
                let at = |m: &MavMessage| match m {
                    MavMessage::GPS_GLOBAL_ORIGIN(o) => Some(
                        haversine_m(
                            o.latitude as f64 / 1e7,
                            o.longitude as f64 / 1e7,
                            *lat,
                            *lon,
                        ) < 1.0
                            && (o.altitude as f32 / 1000.0 - alt).abs() < 0.5,
                    ),
                    _ => None,
                };
                // There is no acknowledgement for this message. A vehicle that
                // takes the origin answers with GPS_GLOBAL_ORIGIN (ArduPilot
                // and PX4 both do); asking for it covers one that doesn't.
                let sub = self.fleet_subscribe();
                let mut heard_other = false;
                let mut took = false;
                for attempt in 0..v.attempts() {
                    if !self.is_current(job, sys) {
                        return Err(Error::Cancelled);
                    }
                    self.step(
                        job,
                        sys,
                        FleetStep::Sending {
                            what: "origin".into(),
                            attempt: attempt + 1,
                        },
                    );
                    self.tx(&*v.conn()?, &msg)
                        .map_err(crate::view_only::io_err)?;
                    thread::sleep(Duration::from_millis(200));
                    self.request_message_from(&v, MSG_GPS_GLOBAL_ORIGIN);
                    match wait_fleet(&sub, sys, Some(v.link_id), v.ack_wait(), |m| {
                        at(m).and_then(|same| {
                            if same {
                                Some(true)
                            } else {
                                heard_other = true;
                                None
                            }
                        })
                    }) {
                        Some(_) => {
                            took = true;
                            break;
                        }
                        None if heard_other => break,
                        None => {}
                    }
                }
                if !took {
                    // The vehicle reports another origin: it kept the one it
                    // had (ArduPilot never moves it until reboot).
                    if heard_other {
                        return Err(Error::Rejected(ORIGIN_ALREADY_SET.into()));
                    }
                    // Nothing reported at all: not confirmed.
                    return Err(Error::Timeout("origin"));
                }
            }
            FleetAction::Gimbal { pitch, yaw } => {
                let r = self.command_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_GIMBAL_MANAGER_PITCHYAW,
                    [*pitch, *yaw, f32::NAN, f32::NAN, 0.0, 0.0, 0.0],
                    "gimbal",
                );
                if let Err(Error::Rejected(why)) = &r {
                    if !why.contains("UNSUPPORTED") {
                        return Err(Error::Rejected(why.clone()));
                    }
                    // Older firmware: the mount protocol, MAVLink targeting.
                    self.command_to(
                        job,
                        &v,
                        MavCmd::MAV_CMD_DO_MOUNT_CONTROL,
                        [*pitch, 0.0, *yaw, 0.0, 0.0, 0.0, 2.0],
                        "gimbal",
                    )?;
                } else {
                    r?;
                }
            }
            FleetAction::MissionCurrent { seq } => {
                // PX4 missions have no home item: the app's item n is PX4's n - 1.
                let target = if v.fw == Firmware::Px4 {
                    seq.saturating_sub(1)
                } else {
                    *seq
                };
                let r = self.command_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_SET_MISSION_CURRENT,
                    [target as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                    "missionItem",
                );
                let accepted = r.is_ok();
                match r {
                    Ok(()) => {}
                    Err(Error::Rejected(why)) if why.contains("UNSUPPORTED") => {
                        // Older firmware: the mission protocol's own message.
                        self.tx(
                            &*v.conn()?,
                            &MavMessage::MISSION_SET_CURRENT(MISSION_SET_CURRENT_DATA {
                                seq: target,
                                target_system: v.sys,
                                target_component: v.comp,
                            }),
                        )
                        .map_err(crate::view_only::io_err)?;
                    }
                    Err(e) => return Err(e),
                }
                self.step(
                    job,
                    sys,
                    FleetStep::Waiting {
                        what: "missionItem".into(),
                    },
                );
                let done = if accepted && v.fw == Firmware::ArduPilot {
                    let sub = self.fleet_subscribe();
                    let cmds = self.fleet_mission_commands(sys);
                    // A report from before the jump may be past `seq` already:
                    // only one that comes after it counts for a later item.
                    self.fleet_tel(sys).is_some_and(|t| t.wp_current == *seq)
                        || wait_fleet(&sub, sys, None, v.confirm_wait(), |m| match m {
                            MavMessage::MISSION_CURRENT(c) => {
                                jump_reached(&cmds, *seq, c.seq).then_some(())
                            }
                            _ => None,
                        })
                        .is_some()
                } else {
                    self.wait_tel(sys, v.confirm_wait(), |t| t.wp_current == *seq)
                };
                if !done {
                    return Err(Error::Timeout("mission item"));
                }
            }
            FleetAction::JumpTag { tag } => {
                self.command_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_JUMP_TAG,
                    [*tag as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                    "jumpTag",
                )?;
            }
            FleetAction::ChangeSpeed { speed } => {
                let ty = autopilot::speed_type(v.kind)
                    .ok_or_else(|| Error::NotForVehicle("speed".into()))?;
                if !(speed.is_finite() && *speed > 0.0 && *speed <= autopilot::MAX_CHANGE_SPEED) {
                    return Err(Error::Rejected(format!("speed {speed} m/s")));
                }
                // param3 -1: leave the throttle as it is.
                self.command_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_CHANGE_SPEED,
                    [ty.param(), *speed, -1.0, 0.0, 0.0, 0.0, 0.0],
                    "speed",
                )?;
            }
            FleetAction::VtolTransition { forward } => {
                if !autopilot::vtol_transition(v.kind) {
                    return Err(Error::NotForVehicle("vtolTransition".into()));
                }
                if !tel.armed {
                    return Ok(Outcome::Skipped("disarmed"));
                }
                if !airborne(&tel) {
                    return Ok(Outcome::Skipped("notFlying"));
                }
                let (to, already) = if *forward {
                    (autopilot::VTOL_FORWARD, "alreadyForward")
                } else {
                    (autopilot::VTOL_HOVER, "alreadyHovering")
                };
                if tel.vtol_state == to {
                    return Ok(Outcome::Skipped(already));
                }
                // param2 0: a normal transition, not an immediate one.
                self.command_to(
                    job,
                    &v,
                    MavCmd::MAV_CMD_DO_VTOL_TRANSITION,
                    [f32::from(to), 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                    "transition",
                )?;
                self.step(
                    job,
                    sys,
                    FleetStep::Waiting {
                        what: "transition".into(),
                    },
                );
                // PX4 gives up a transition to forward flight after
                // VT_TRANS_TIMEOUT (15 s) and hovers again.
                if !self.wait_tel(sys, Duration::from_secs(25), |t| t.vtol_state == to) {
                    return Err(Error::Timeout("transition"));
                }
            }
        }
        Ok(Outcome::Done)
    }

    /// Stop a PX4 vehicle that flies to a point in its Hold mode. Asking for
    /// Hold again changes nothing there. PX4 reads a DO_REPOSITION without a
    /// position as "stop": a multicopter brakes, a plane circles here.
    fn stop_here(&self, job: u64, v: &Target) -> Result<(), Error> {
        const NONE: f32 = f32::NAN;
        self.command_to(
            job,
            v,
            MavCmd::MAV_CMD_DO_REPOSITION,
            [-1.0, 1.0, 0.0, NONE, NONE, NONE, NONE],
            "hold",
        )
    }

    /// Guided flight to a point, `alt` metres above home.
    fn fly_to(
        &self,
        job: u64,
        v: &Target,
        tel: &Telemetry,
        lat: f64,
        lon: f64,
        alt: f32,
    ) -> Result<(), Error> {
        // DO_REPOSITION param2 bit 0: switch to Guided (ArduPilot) or Hold
        // (PX4) by itself. Set Guided first anyway, so a refusal is clear.
        if v.fw != Firmware::Px4 && !tel.mode.eq_ignore_ascii_case("GUIDED") {
            self.mode_to(job, v, "GUIDED")?;
        }
        let (frame, z) = if v.fw == Firmware::Px4 {
            // PX4 takes the altitude above mean sea level.
            (
                MavFrame::MAV_FRAME_GLOBAL_INT,
                tel.alt_msl - tel.alt_rel + alt,
            )
        } else {
            (MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT, alt)
        };
        // After an orbit, circle the new point at the plane's own loiter
        // radius again, not the orbit's.
        let orbited = {
            let f = self.inner.fleet.lock().unwrap();
            f.vehicles.get(&v.sys).is_some_and(|e| e.guided_radius)
        };
        let (radius, ccw) = orbited
            .then(|| autopilot::loiter_radius(v.kind))
            .flatten()
            .and_then(|lr| self.find_param_on(v, lr.param))
            .map_or((0.0, f32::NAN), |p| own_loiter(p.value));
        self.command_int_to(
            job,
            v,
            MavCmd::MAV_CMD_DO_REPOSITION,
            frame,
            [-1.0, 1.0, radius, ccw],
            (lat, lon, z),
            "flyTo",
        )
    }

    /// Circle a point, the way this vehicle can (see [`OrbitMethod`]).
    fn orbit(
        &self,
        job: u64,
        v: &Target,
        tel: &Telemetry,
        o: Orbit,
        r: &OrbitRequest,
    ) -> Result<(), Error> {
        // A radius change for an orbit the pilot (or a failsafe) has ended
        // must not start a new one.
        if r.adjust && !tel.mode.eq_ignore_ascii_case(o.mode) {
            return Err(Error::Rejected(format!(
                "no longer orbiting ({})",
                tel.mode
            )));
        }
        match o.method {
            OrbitMethod::DoOrbit => {
                // PX4: radius negative for counter-clockwise; NaN speed and
                // altitude keep the vehicle's default and current height.
                let radius = if r.clockwise { r.radius } else { -r.radius };
                let speed = if r.speed > 0.0 { r.speed } else { f32::NAN };
                let z = r
                    .alt
                    .map(|a| tel.alt_msl - tel.alt_rel + a)
                    .unwrap_or(f32::NAN);
                // param3 yaw behaviour 0: nose to the centre; param4 0: no end.
                self.command_int_to(
                    job,
                    v,
                    MavCmd::MAV_CMD_DO_ORBIT,
                    MavFrame::MAV_FRAME_GLOBAL_INT,
                    [radius, speed, 0.0, 0.0],
                    (r.lat, r.lon, z),
                    "orbit",
                )?;
                self.step(
                    job,
                    v.sys,
                    FleetStep::Waiting {
                        what: "mode".into(),
                    },
                );
                if !self.wait_tel(v.sys, Duration::from_secs(3), |t| {
                    t.mode.eq_ignore_ascii_case(o.mode)
                }) {
                    return Err(Error::Timeout("orbit mode"));
                }
                Ok(())
            }
            OrbitMethod::Reposition => {
                // ArduPlane: a Guided loiter with its own radius and direction.
                if !tel.mode.eq_ignore_ascii_case("GUIDED") {
                    self.mode_to(job, v, "GUIDED")?;
                }
                let z = r.alt.unwrap_or(tel.alt_rel);
                let ccw = if r.clockwise { 0.0 } else { 1.0 };
                if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&v.sys) {
                    e.guided_radius = true;
                }
                self.command_int_to(
                    job,
                    v,
                    MavCmd::MAV_CMD_DO_REPOSITION,
                    MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT,
                    [-1.0, 1.0, r.radius, ccw],
                    (r.lat, r.lon, z),
                    "orbit",
                )
            }
        }
    }

    /// Put a parameter this job changed for a moment back to `original`,
    /// whether or not the job was cancelled since: only if the vehicle on
    /// this id is still the same kind and still holds our `temp` value (so a
    /// newer edit by someone else stays). Bounded: a few attempts.
    pub(crate) fn restore_param(
        &self,
        v: &Target,
        name: &str,
        temp: f64,
        original: f64,
    ) -> Result<(), Error> {
        match self.fleet_target(v.sys) {
            Ok(now) if same_vehicle(now.kind, v.kind) => {}
            Ok(_) => return Err(Error::VehicleChanged),
            Err(e) => return Err(e),
        }
        let Some(found) = self.find_param_on(v, name) else {
            return Err(Error::Timeout("parameter read"));
        };
        if (found.value - temp).abs() > 0.5 {
            // Never applied, or changed again since: leave it.
            return Ok(());
        }
        let name = found.name.clone();
        let sub = self.fleet_subscribe();
        let ptype =
            MavParamType::from_u8(found.ptype).unwrap_or(MavParamType::MAV_PARAM_TYPE_REAL32);
        for _ in 0..3 {
            self.tx(
                &*v.conn()?,
                &MavMessage::PARAM_SET(PARAM_SET_DATA {
                    param_value: params::encode(v.fw, found.ptype, found.to_vehicle(original)),
                    target_system: v.sys,
                    target_component: v.comp,
                    param_id: name.as_str().into(),
                    param_type: ptype,
                }),
            )
            .map_err(crate::view_only::io_err)?;
            let got = wait_fleet(
                &sub,
                v.sys,
                Some(v.link_id),
                Duration::from_millis(1500),
                |m| match m {
                    MavMessage::PARAM_VALUE(p) if params::id_str(&p.param_id) == name => {
                        Some(found.in_asked_unit(params::decode(
                            v.fw,
                            p.param_type as u8,
                            p.param_value,
                        )))
                    }
                    _ => None,
                },
            );
            if let Some(val) = got {
                let (was, is) = (found.to_vehicle(temp), found.to_vehicle(val));
                self.note_param_edit(v.sys, &name, was, is, false);
                self.op(OpKind::Param {
                    name: format!("#{}:{name}", v.sys),
                    old: Some(temp),
                    new: val,
                    ok: (val - original).abs() < 0.5,
                });
                return if (val - original).abs() < 0.5 {
                    Ok(())
                } else {
                    Err(Error::Rejected(format!("{name} stayed {val}")))
                };
            }
        }
        Err(Error::Timeout("parameter write"))
    }

    /// COMMAND_INT to one fleet member (a position at full precision), with up
    /// to 3 attempts; reports each attempt.
    #[allow(clippy::too_many_arguments)]
    fn command_int_to(
        &self,
        job: u64,
        v: &Target,
        cmd: MavCmd,
        frame: MavFrame,
        p: [f32; 4],
        (lat, lon, alt): (f64, f64, f32),
        what: &str,
    ) -> Result<(), Error> {
        let sub = self.fleet_subscribe();
        for attempt in 0..v.attempts() {
            if !self.is_current(job, v.sys) {
                return Err(Error::Cancelled);
            }
            self.step(
                job,
                v.sys,
                FleetStep::Sending {
                    what: what.into(),
                    attempt: attempt + 1,
                },
            );
            self.tx(
                &*v.conn()?,
                &MavMessage::COMMAND_INT(COMMAND_INT_DATA {
                    param1: p[0],
                    param2: p[1],
                    param3: p[2],
                    param4: p[3],
                    x: (lat * 1e7).round() as i32,
                    y: (lon * 1e7).round() as i32,
                    z: alt,
                    command: cmd,
                    target_system: v.sys,
                    target_component: v.comp,
                    frame,
                    current: 0,
                    autocontinue: 0,
                }),
            )
            .map_err(crate::view_only::io_err)?;
            let ack = wait_fleet(&sub, v.sys, Some(v.link_id), v.ack_wait(), |m| match m {
                MavMessage::COMMAND_ACK(a) if a.command == cmd => Some(a.result),
                _ => None,
            });
            match ack {
                Some(MavResult::MAV_RESULT_ACCEPTED) | Some(MavResult::MAV_RESULT_IN_PROGRESS) => {
                    return Ok(())
                }
                Some(r) => return Err(Error::Rejected(format!("{r:?}"))),
                None => continue,
            }
        }
        Err(Error::Timeout("command"))
    }

    fn fleet_subscribe(&self) -> FleetSub {
        let (tx, rx) = channel();
        self.inner.fleet_subs.lock().unwrap().push(tx);
        FleetSub(rx)
    }

    /// COMMAND_LONG to one fleet member, with up to 3 attempts; reports each attempt.
    fn command_to(
        &self,
        job: u64,
        v: &Target,
        cmd: MavCmd,
        p: [f32; 7],
        what: &str,
    ) -> Result<(), Error> {
        self.command_to_inner(Some(job), v, cmd, p, what)
    }

    /// COMMAND_LONG to one vehicle by id, outside any fleet job: it reaches
    /// that vehicle whichever one is active meanwhile.
    pub(crate) fn command_on(&self, v: &Target, cmd: MavCmd, p: [f32; 7]) -> Result<(), Error> {
        self.command_to_inner(None, v, cmd, p, "")
    }

    fn command_to_inner(
        &self,
        job: Option<u64>,
        v: &Target,
        cmd: MavCmd,
        p: [f32; 7],
        what: &str,
    ) -> Result<(), Error> {
        let sub = self.fleet_subscribe();
        // What the vehicle says while answering: a refusal usually comes with
        // its reason ("PreArm: …", "Mode change to AUTO failed: …").
        let mut heard = Heard::default();
        for attempt in 0..v.attempts() {
            if let Some(job) = job {
                if !self.is_current(job, v.sys) {
                    return Err(Error::Cancelled);
                }
                self.step(
                    job,
                    v.sys,
                    FleetStep::Sending {
                        what: what.into(),
                        attempt: attempt + 1,
                    },
                );
            }
            self.tx(
                &*v.conn()?,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: p[0],
                    param2: p[1],
                    param3: p[2],
                    param4: p[3],
                    param5: p[4],
                    param6: p[5],
                    param7: p[6],
                    command: cmd,
                    target_system: v.sys,
                    target_component: v.comp,
                    confirmation: attempt,
                }),
            )
            .map_err(crate::view_only::io_err)?;
            let ack = wait_fleet(&sub, v.sys, Some(v.link_id), v.ack_wait(), |m| match m {
                MavMessage::COMMAND_ACK(a) if a.command == cmd => Some(a.result),
                m => {
                    heard.hear(m);
                    None
                }
            });
            let result =
                match ack {
                    Some(MavResult::MAV_RESULT_ACCEPTED) => return Ok(()),
                    Some(MavResult::MAV_RESULT_IN_PROGRESS) => {
                        let fin =
                            wait_fleet(&sub, v.sys, Some(v.link_id), Duration::from_secs(5), |m| {
                                match m {
                                    MavMessage::COMMAND_ACK(a)
                                        if a.command == cmd
                                            && a.result != MavResult::MAV_RESULT_IN_PROGRESS =>
                                    {
                                        Some(a.result)
                                    }
                                    m => {
                                        heard.hear(m);
                                        None
                                    }
                                }
                            });
                        match fin {
                            Some(MavResult::MAV_RESULT_ACCEPTED) | None => return Ok(()),
                            Some(r) => r,
                        }
                    }
                    Some(r) => r,
                    None => continue,
                };
            // The reason often comes just after the ACK.
            if refusal_reason(&heard.said, &[]).is_none() {
                wait_fleet(
                    &sub,
                    v.sys,
                    Some(v.link_id),
                    Duration::from_millis(500),
                    |m| {
                        heard.hear(m);
                        refusal_reason(&heard.said, &[]).map(|_| ())
                    },
                );
                heard.finish();
            }
            return Err(Error::Rejected(
                refusal_reason(&heard.said, &[]).unwrap_or_else(|| format!("{result:?}")),
            ));
        }
        Err(Error::Timeout("command"))
    }

    /// Ask one fleet vehicle for a message now (MAV_CMD_REQUEST_MESSAGE),
    /// without waiting for its acknowledgement.
    fn request_message_from(&self, v: &Target, id: u32) {
        if let Ok(conn) = v.conn() {
            self.ask_message(&conn, v.sys, v.comp, id);
        }
    }

    fn ask_message(&self, conn: &Connection, sys: u8, comp: u8, id: u32) {
        let _ = self.tx(
            conn,
            &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: id as f32,
                command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
                target_system: sys,
                target_component: comp,
                ..Default::default()
            }),
        );
    }

    /// After the vehicle accepted a new home: wait until it reports it
    /// (HOME_POSITION within `tol` m of `at`, and at `alt` m AMSL when
    /// given), asking for it if it doesn't send it by itself. No such report
    /// is a timeout: the map would still show the old home.
    fn confirm_home(
        &self,
        job: u64,
        v: &Target,
        sub: &FleetSub,
        (lat, lon): (f64, f64),
        alt: Option<f32>,
        tol: f64,
    ) -> Result<(), Error> {
        let matches = |m: &MavMessage| match m {
            MavMessage::HOME_POSITION(h) => {
                (haversine_m(h.latitude as f64 / 1e7, h.longitude as f64 / 1e7, lat, lon) < tol
                    && alt.is_none_or(|a| (h.altitude as f32 / 1000.0 - a).abs() < 0.5))
                .then_some(())
            }
            _ => None,
        };
        self.step(
            job,
            v.sys,
            FleetStep::Waiting {
                what: "home".into(),
            },
        );
        for _ in 0..3 {
            if wait_fleet(
                sub,
                v.sys,
                Some(v.link_id),
                Duration::from_millis(700),
                matches,
            )
            .is_some()
            {
                return Ok(());
            }
            self.request_message_from(v, MSG_HOME_POSITION);
        }
        match wait_fleet(
            sub,
            v.sys,
            Some(v.link_id),
            Duration::from_millis(700),
            matches,
        ) {
            Some(()) => Ok(()),
            None => Err(Error::Timeout("home")),
        }
    }

    pub(crate) fn wait_tel(
        &self,
        sys: u8,
        timeout: Duration,
        ok: impl Fn(&Telemetry) -> bool,
    ) -> bool {
        let end = Instant::now() + timeout;
        while Instant::now() < end {
            match self.fleet_tel(sys) {
                Some(t) if ok(&t) => return true,
                None => return false,
                _ => {}
            }
            thread::sleep(Duration::from_millis(50));
        }
        false
    }

    /// Arm if needed and climb to `alt` m above home, waiting until the
    /// vehicle is off the ground.
    fn takeoff_to(&self, job: u64, v: &Target, tel: &Telemetry, alt: f32) -> Result<(), Error> {
        let sys = v.sys;
        // Checked before arming: a rover or fixed-wing plane must never be
        // armed by a takeoff it can't do.
        let method = autopilot::takeoff_method(v.kind)
            .ok_or_else(|| Error::NotForVehicle("takeoff".into()))?;
        if method == Takeoff::GuidedNavTakeoff && !tel.mode.eq_ignore_ascii_case("GUIDED") {
            self.mode_to(job, v, "GUIDED")?;
        }
        if method == Takeoff::PlaneTakeoffMode {
            // Height first, then arm and TAKEOFF mode: the run starts at once.
            // Never armed unless the height is set.
            let m = crate::gcs::plane_takeoff_alt(alt)?;
            if !self.write_param_on(job, v, crate::gcs::PLANE_TAKEOFF_ALT, 1.0, m)? {
                return Err(Error::UnknownParam(crate::gcs::PLANE_TAKEOFF_ALT.into()));
            }
            // Still in TAKEOFF from its last flight: leave the mode, so that
            // it is entered again below with this height.
            if let Some(m) = autopilot::mode_before_plane_takeoff(tel.armed, &tel.mode) {
                self.mode_to(job, v, m)?;
            }
            if !tel.armed {
                self.arm_to(job, v, true)?;
            }
            self.mode_to(job, v, "TAKEOFF")?;
            self.step(
                job,
                sys,
                FleetStep::Waiting {
                    what: "climb".into(),
                },
            );
            // A runway run or a hand launch takes longer than a vertical lift.
            if !self.wait_tel(sys, Duration::from_secs(45), |t| t.alt_rel > 3.0) {
                return Err(Error::Timeout("climb"));
            }
            return Ok(());
        }
        if !tel.armed {
            self.arm_to(job, v, true)?;
        }
        let p = match method {
            Takeoff::Px4NavTakeoff => {
                let t = self.fleet_tel(sys).unwrap_or_else(|| tel.clone());
                let amsl = t.alt_msl - t.alt_rel + alt;
                [f32::NAN, 0.0, 0.0, f32::NAN, f32::NAN, f32::NAN, amsl]
            }
            Takeoff::GuidedNavTakeoff => [0.0, 0.0, 0.0, f32::NAN, 0.0, 0.0, alt],
            Takeoff::PlaneTakeoffMode => unreachable!("handled above"),
        };
        self.command_to(job, v, MavCmd::MAV_CMD_NAV_TAKEOFF, p, "takeoff")?;
        self.step(
            job,
            sys,
            FleetStep::Waiting {
                what: "climb".into(),
            },
        );
        if !self.wait_tel(sys, Duration::from_secs(10), |t| t.alt_rel > 1.0) {
            return Err(Error::Timeout("climb"));
        }
        Ok(())
    }

    /// Write `items` (home first) to one fleet member over its own link.
    fn upload_mission_to(&self, job: u64, v: &Target, items: &[MissionItem]) -> Result<(), Error> {
        if items.len() < 2 {
            return Err(Error::Rejected("empty mission".into()));
        }
        let px4;
        let items = if v.fw == Firmware::Px4 {
            let t = self.fleet_tel(v.sys).unwrap_or_default();
            px4 = crate::mission::px4_outgoing(items, &crate::mission::Px4Start::of(&t, v.kind));
            &px4[..]
        } else {
            items
        };
        self.step(
            job,
            v.sys,
            FleetStep::Sending {
                what: "upload".into(),
                attempt: 1,
            },
        );
        // No other transfer with this vehicle meanwhile: another fleet upload
        // waits for this vehicle's lock, and the active vehicle's own
        // transfers (Write, Read, parameters) for the transaction lock.
        let lock = self
            .inner
            .upload_locks
            .lock()
            .unwrap()
            .entry(v.sys)
            .or_default()
            .clone();
        let _own = lock.lock().unwrap_or_else(|e| e.into_inner());
        let _tx = (self.target().0 == v.sys)
            .then(|| self.inner.tx_lock.lock().unwrap_or_else(|e| e.into_inner()));
        if !self.is_current(job, v.sys) {
            return Err(Error::Cancelled);
        }
        let conn = v.conn()?;
        let sub = self.fleet_subscribe();
        let mt = crate::gcs::mav_mission_type(MissionType::Mission);
        crate::gcs::upload_exchange(
            items,
            v.fw == Firmware::Px4,
            v.fw != Firmware::Inav,
            mt,
            v.sys,
            v.comp,
            &|m| {
                self.tx(&conn, m)
                    .map(|_| ())
                    .map_err(crate::view_only::io_err)
            },
            &mut |wait| {
                if !self.is_current(job, v.sys) {
                    return Err(Error::Cancelled);
                }
                let end = Instant::now() + wait;
                loop {
                    let left = end.saturating_duration_since(Instant::now());
                    match sub.0.recv_timeout(left) {
                        Ok((s, l, m)) if s == v.sys && l == v.link_id => return Ok(Some(m)),
                        Ok(_) => {}
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => return Ok(None),
                        Err(_) => return Err(Error::NotConnected),
                    }
                }
            },
            &|_| {},
        )?;
        if v.fw != Firmware::Px4 {
            let cmds: Vec<u16> = items.iter().map(|i| i.command).collect();
            if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&v.sys) {
                e.state.set_mission_commands(cmds.clone());
            }
            if self.target().0 == v.sys {
                self.inner.state.lock().unwrap().set_mission_commands(cmds);
            }
        }
        Ok(())
    }

    /// A new Guided target was sent to a vehicle Pause stopped in place:
    /// ArduCopter keeps holding in Guided until told to resume (entering
    /// Guided from another mode clears it by itself), so resume it now that
    /// the new target is set. The pause is over either way.
    fn resume_after_new_target(
        &self,
        job: u64,
        v: &Target,
        paused: Option<PauseHow>,
    ) -> Result<(), Error> {
        if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&v.sys) {
            e.paused = None;
        }
        if paused == Some(PauseHow::Command) {
            self.command_to(
                job,
                v,
                MavCmd::MAV_CMD_DO_PAUSE_CONTINUE,
                [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                "continue",
            )?;
        }
        Ok(())
    }

    /// The active vehicle left its mission for `hold` (Abort drop): remember
    /// it as paused like Pause does, so Continue takes it back to the mission.
    pub(crate) fn mark_paused_by_mode(&self, hold: &str) {
        let sys = self.inner.target_sys.load(Ordering::SeqCst);
        if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&sys) {
            e.paused = Some((PauseHow::Mode, hold.to_string()));
        }
    }

    /// A fleet member's mission as commands by item (0: not known).
    fn fleet_mission_commands(&self, sys: u8) -> Vec<u16> {
        let f = self.inner.fleet.lock().unwrap();
        f.vehicles
            .get(&sys)
            .map(|e| e.state.mission_commands().to_vec())
            .unwrap_or_default()
    }

    /// How a fleet member was paused, if it still is.
    fn fleet_paused(&self, sys: u8) -> Option<PauseHow> {
        let mut f = self.inner.fleet.lock().unwrap();
        let e = f.vehicles.get_mut(&sys)?;
        let t = e.state.snapshot();
        e.paused_now(&t)
    }

    fn mode_to(&self, job: u64, v: &Target, name: &str) -> Result<(), Error> {
        let mode = v
            .kind
            .mode(name)
            .ok_or_else(|| Error::UnknownMode(name.into()))?;
        let (p1, p2, p3) = autopilot::set_mode_params(v.fw, mode.custom_mode);
        // The number only means `name` on this kind of vehicle: make sure the
        // id still belongs to the same kind right before it goes out.
        match self.fleet_target(v.sys) {
            Ok(now) if same_vehicle(now.kind, v.kind) => {}
            Ok(_) => return Err(Error::VehicleChanged),
            Err(e) => return Err(e),
        }
        self.command_to(
            job,
            v,
            MavCmd::MAV_CMD_DO_SET_MODE,
            [p1, p2, p3, 0.0, 0.0, 0.0, 0.0],
            "mode",
        )?;
        self.step(
            job,
            v.sys,
            FleetStep::Waiting {
                what: "mode".into(),
            },
        );
        if self.wait_tel(v.sys, v.confirm_wait(), |t| {
            t.mode.eq_ignore_ascii_case(mode.name)
        }) {
            Ok(())
        } else {
            Err(Error::Timeout("mode change"))
        }
    }

    fn arm_to(&self, job: u64, v: &Target, arm: bool) -> Result<(), Error> {
        // An ArduPlane still in TAKEOFF from its last flight enters the mode
        // again first: the takeoff that starts with the arm is a new one.
        if arm && v.fw == Firmware::ArduPilot && v.class == VehicleClass::Plane {
            let stale = self
                .fleet_tel(v.sys)
                .and_then(|t| autopilot::mode_before_plane_takeoff(t.armed, &t.mode));
            if let Some(m) = stale {
                self.mode_to(job, v, m)?;
                self.mode_to(job, v, "TAKEOFF")?;
            }
        }
        self.command_to(
            job,
            v,
            MavCmd::MAV_CMD_COMPONENT_ARM_DISARM,
            [arm as u8 as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            if arm { "arm" } else { "disarm" },
        )?;
        self.step(
            job,
            v.sys,
            FleetStep::Waiting {
                what: if arm { "armed" } else { "disarmed" }.into(),
            },
        );
        if self.wait_tel(v.sys, v.confirm_wait(), |t| t.armed == arm) {
            Ok(())
        } else {
            Err(Error::Timeout("arming"))
        }
    }

    /// Ask vehicle `sys` for Q_ENABLE (is this ArduPlane a QuadPlane?).
    /// Ask an ArduPilot plane that joined for its [`PlaneFacts`]. The answers
    /// are kept as they come in, like any PARAM_VALUE of its.
    fn ask_plane(&self, v: &Target) {
        if v.fw != Firmware::ArduPilot || v.class != VehicleClass::Plane {
            return;
        }
        for name in ["Q_ENABLE", crate::gcs::PLANE_TAKEOFF_ALT] {
            let _ = self.read_param_from(v, name);
        }
    }

    pub(crate) fn ask_q_enable(&self, sys: u8) -> Option<f64> {
        let v = self.fleet_target(sys).ok()?;
        self.read_param_from(&v, "Q_ENABLE").map(|(_, q)| q)
    }

    /// Read `name` from a fleet member, or its partner from another ArduPilot
    /// release (`RTL_ALT` / `RTL_ALT_M`), asking for both at once. The value is
    /// in the unit of `name`; see [`crate::param_names`].
    fn find_param_on(&self, v: &Target, name: &str) -> Option<FoundParam> {
        // Parameters don't go over a satellite link.
        if v.slow {
            return None;
        }
        let alias = if v.fw == Firmware::Px4 {
            None
        } else {
            param_names::alias(name)
        };
        let names: Vec<&str> = std::iter::once(name).chain(alias.map(|a| a.name)).collect();
        let sub = self.fleet_subscribe();
        for _ in 0..2 {
            for n in &names {
                let _ = self.tx(
                    &*v.conn().ok()?,
                    &MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                        param_index: -1,
                        target_system: v.sys,
                        target_component: v.comp,
                        param_id: (*n).into(),
                    }),
                );
            }
            let got = wait_fleet(
                &sub,
                v.sys,
                Some(v.link_id),
                Duration::from_millis(1200),
                |m| match m {
                    MavMessage::PARAM_VALUE(p) => {
                        let id = params::id_str(&p.param_id);
                        let raw = params::decode(v.fw, p.param_type as u8, p.param_value);
                        let (to, from) = if id == name {
                            (Convert::Scale(1.0), Convert::Scale(1.0))
                        } else {
                            let a = alias.filter(|a| a.name == id)?;
                            (a.to_partner, a.from_partner)
                        };
                        Some(FoundParam {
                            ptype: p.param_type as u8,
                            value: from.apply(raw),
                            name: id,
                            to,
                            from,
                        })
                    }
                    _ => None,
                },
            );
            if got.is_some() {
                return got;
            }
        }
        None
    }

    /// Read a parameter by name from a fleet member: (type, raw value decoded).
    pub(crate) fn read_param_from(&self, v: &Target, name: &str) -> Option<(u8, f64)> {
        if v.slow {
            return None;
        }
        let sub = self.fleet_subscribe();
        for _ in 0..2 {
            let _ = self.tx(
                &*v.conn().ok()?,
                &MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                    param_index: -1,
                    target_system: v.sys,
                    target_component: v.comp,
                    param_id: name.into(),
                }),
            );
            let got = wait_fleet(
                &sub,
                v.sys,
                Some(v.link_id),
                Duration::from_millis(1200),
                |m| match m {
                    MavMessage::PARAM_VALUE(p) if params::id_str(&p.param_id) == name => Some((
                        p.param_type as u8,
                        params::decode(v.fw, p.param_type as u8, p.param_value),
                    )),
                    _ => None,
                },
            );
            if got.is_some() {
                return got;
            }
        }
        None
    }

    /// Write `value` (in `name`'s unit times `1/scale`, e.g. metres for a
    /// parameter in cm with scale 100) to a fleet member. Ok(false) when the
    /// vehicle has no such parameter; Rejected when it echoes another value
    /// (out of range, read-only).
    fn write_param_on(
        &self,
        job: u64,
        v: &Target,
        name: &str,
        scale: f64,
        value: f64,
    ) -> Result<bool, Error> {
        let Some(got) = self.set_fleet_param(job, v, name, value, scale)? else {
            return Ok(false);
        };
        // Compared in the vehicle's unit; integers round by up to 0.5.
        if (got - value).abs() * scale >= 0.5 {
            return Err(Error::Rejected(format!("{name} = {got}")));
        }
        Ok(true)
    }

    /// Set the vehicle's return altitude (m) before RTL, so the fleet flies
    /// home at different heights.
    fn set_rtl_alt(&self, job: u64, v: &Target, alt_m: f32) -> Result<(), Error> {
        for &(name, scale) in rtl_alt_params(v.fw, v.class) {
            // `scale` turns metres into the unit of `name` (RTL_ALT: cm); the
            // vehicle may hold it under its 4.7 name (RTL_ALT_M, metres).
            if self
                .set_fleet_param(job, v, name, alt_m as f64, scale)?
                .is_some()
            {
                return Ok(());
            }
        }
        // No return-altitude parameter (rover, sub...): RTL uses the vehicle's own setting.
        self.step(
            job,
            v.sys,
            FleetStep::Note {
                code: "noAltParam".into(),
            },
        );
        Ok(())
    }

    /// Write `name` on a fleet member: `value` in the job's unit (metres),
    /// `scale` from that unit to the unit of `name`. Reports a `Param` step
    /// with the old and new value, and returns the value the vehicle now
    /// holds, in the job's unit. `Ok(None)` when the vehicle has no such
    /// parameter (under either ArduPilot name).
    fn set_fleet_param(
        &self,
        job: u64,
        v: &Target,
        name: &str,
        value: f64,
        scale: f64,
    ) -> Result<Option<f64>, Error> {
        self.step(
            job,
            v.sys,
            FleetStep::Sending {
                what: "param".into(),
                attempt: 1,
            },
        );
        let Some(found) = self.find_param_on(v, name) else {
            return Ok(None);
        };
        let (ptype, current) = (found.ptype, found.value);
        let name = found.name.as_str();
        // Whole numbers for integer parameters; floats (CIRCLE_RATE) keep
        // their fraction.
        let real = ptype == MavParamType::MAV_PARAM_TYPE_REAL32 as u8;
        let want = if real {
            (value * scale * 1000.0).round() / 1000.0
        } else {
            (value * scale).round()
        };
        let tol = if real { 0.01 } else { 0.5 };
        if (current - want).abs() < tol {
            self.step(
                job,
                v.sys,
                FleetStep::Param {
                    name: name.into(),
                    from: Some(current / scale),
                    to: value,
                },
            );
            return Ok(Some(current / scale));
        }
        let sub = self.fleet_subscribe();
        let ptype_enum =
            MavParamType::from_u8(ptype).unwrap_or(MavParamType::MAV_PARAM_TYPE_REAL32);
        for attempt in 0..3u8 {
            if !self.is_current(job, v.sys) {
                return Err(Error::Cancelled);
            }
            if attempt > 0 {
                self.step(
                    job,
                    v.sys,
                    FleetStep::Sending {
                        what: "param".into(),
                        attempt: attempt + 1,
                    },
                );
            }
            self.tx(
                &*v.conn()?,
                &MavMessage::PARAM_SET(PARAM_SET_DATA {
                    param_value: params::encode(v.fw, ptype, found.to_vehicle(want)),
                    target_system: v.sys,
                    target_component: v.comp,
                    param_id: name.into(),
                    param_type: ptype_enum,
                }),
            )
            .map_err(crate::view_only::io_err)?;
            let got = wait_fleet(
                &sub,
                v.sys,
                Some(v.link_id),
                Duration::from_millis(1500),
                |m| match m {
                    MavMessage::PARAM_VALUE(p) if params::id_str(&p.param_id) == name => {
                        Some(found.in_asked_unit(params::decode(
                            v.fw,
                            p.param_type as u8,
                            p.param_value,
                        )))
                    }
                    _ => None,
                },
            );
            if let Some(val) = got {
                let (was, is) = (found.to_vehicle(current), found.to_vehicle(val));
                self.note_param_edit(v.sys, name, was, is, false);
                self.op(OpKind::Param {
                    name: format!("#{}:{name}", v.sys),
                    old: Some(current),
                    new: val,
                    ok: (val - want).abs() < tol,
                });
                self.step(
                    job,
                    v.sys,
                    FleetStep::Param {
                        name: name.into(),
                        from: Some(current / scale),
                        to: val / scale,
                    },
                );
                return Ok(Some(val / scale));
            }
        }
        Err(Error::Timeout("parameter write"))
    }
}

/// A simulator parameter (`SIM_*`) as read or written by
/// [`Gcs::sim_params_read`] / [`Gcs::sim_params_write`]. `value` is `None`
/// when this SITL build has no such parameter (names differ between
/// ArduPilot releases, e.g. `SIM_GPS_DISABLE` vs `SIM_GPS1_ENABLE`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SimParam {
    pub name: String,
    pub value: Option<f64>,
}

/// Only the simulator's own parameters can be written this way: never a
/// flight parameter, and nothing a real autopilot has.
pub fn sim_param_name_ok(name: &str) -> bool {
    name.len() > 4
        && name.len() <= 16
        && name.starts_with("SIM_")
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

impl Gcs {
    /// Vehicle `sys` when it is the ArduPilot simulator pinned to `url`
    /// (a SITL this app started); refused for anything else, so failure and
    /// wind injection can never reach a real drone.
    fn sim_target(&self, sys: u8, url: &str) -> Result<Target, Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        {
            let f = self.inner.fleet.lock().unwrap();
            let e = f.vehicles.get(&sys).ok_or(Error::UnknownVehicle(sys))?;
            if f.pinned.get(url) != Some(&sys) || e.link_url != url || e.on_hl() {
                return Err(Error::Rejected(format!(
                    "vehicle {sys} is not the simulator on {url}"
                )));
            }
        }
        let v = self.fleet_target(sys)?;
        if v.fw != Firmware::ArduPilot {
            return Err(Error::Rejected(format!(
                "vehicle {sys} is not an ArduPilot simulator"
            )));
        }
        Ok(v)
    }

    /// Read simulator parameters from the SITL vehicle `sys` on `url`.
    pub fn sim_params_read(
        &self,
        sys: u8,
        url: &str,
        names: &[String],
    ) -> Result<Vec<SimParam>, Error> {
        if let Some(bad) = names.iter().find(|n| !sim_param_name_ok(n)) {
            return Err(Error::Rejected(format!("{bad}: not a simulator parameter")));
        }
        let v = self.sim_target(sys, url)?;
        Ok(names
            .iter()
            .map(|n| SimParam {
                name: n.clone(),
                value: self
                    .find_param_on(&v, n)
                    .filter(|p| p.name == *n)
                    .map(|p| p.value),
            })
            .collect())
    }

    /// Write simulator parameters (failures, wind) to the SITL vehicle `sys`
    /// on `url`, waiting for each echo. Returns what the simulator now holds;
    /// `None` for a name this build doesn't have (nothing is sent for it).
    pub fn sim_params_write(
        &self,
        sys: u8,
        url: &str,
        values: &[(String, f64)],
    ) -> Result<Vec<SimParam>, Error> {
        if let Some((bad, _)) = values.iter().find(|(n, _)| !sim_param_name_ok(n)) {
            return Err(Error::Rejected(format!("{bad}: not a simulator parameter")));
        }
        if let Some((n, v)) = values.iter().find(|(_, v)| !v.is_finite()) {
            return Err(Error::Rejected(format!("{n} = {v}")));
        }
        let v = self.sim_target(sys, url)?;
        let mut out = Vec::with_capacity(values.len());
        for (name, value) in values {
            let Some(found) = self.find_param_on(&v, name).filter(|p| p.name == *name) else {
                out.push(SimParam {
                    name: name.clone(),
                    value: None,
                });
                continue;
            };
            let want = round_for(found.ptype, *value);
            // Compared as sent on the wire (a float32): a 10 m GPS glitch is
            // 0.00009°, far below any fixed tolerance.
            let wire = |x: f64| params::encode(v.fw, found.ptype, x);
            if wire(found.value) == wire(want) {
                out.push(SimParam {
                    name: name.clone(),
                    value: Some(found.value),
                });
                continue;
            }
            let sub = self.fleet_subscribe();
            let ptype_enum =
                MavParamType::from_u8(found.ptype).unwrap_or(MavParamType::MAV_PARAM_TYPE_REAL32);
            let mut got = None;
            for _ in 0..3 {
                self.tx(
                    &*v.conn()?,
                    &MavMessage::PARAM_SET(PARAM_SET_DATA {
                        param_value: params::encode(v.fw, found.ptype, want),
                        target_system: v.sys,
                        target_component: v.comp,
                        param_id: name.as_str().into(),
                        param_type: ptype_enum,
                    }),
                )
                .map_err(crate::view_only::io_err)?;
                got = wait_fleet(
                    &sub,
                    v.sys,
                    Some(v.link_id),
                    Duration::from_millis(1500),
                    |m| match m {
                        MavMessage::PARAM_VALUE(p) if params::id_str(&p.param_id) == *name => {
                            Some(params::decode(v.fw, p.param_type as u8, p.param_value))
                        }
                        _ => None,
                    },
                );
                if got.is_some() {
                    break;
                }
            }
            let val = got.ok_or(Error::Timeout("parameter write"))?;
            self.op(OpKind::Param {
                name: format!("#{}:{name}", v.sys),
                old: Some(found.value),
                new: val,
                ok: wire(val) == wire(want),
            });
            out.push(SimParam {
                name: name.clone(),
                value: Some(val),
            });
        }
        Ok(out)
    }
}

/// A fleet member's kind from its latest heartbeat (and `Q_ENABLE` when its
/// parameters were loaded, or it said so itself: see [`PlaneFacts`]).
fn entry_kind(e: &Entry, mav_type: u32) -> Kind {
    let q = e
        .params
        .as_ref()
        .and_then(|p| p.get("Q_ENABLE"))
        .map(|p| p.value)
        .or(e.plane.q_enable.filter(|_| e.is_ardupilot_plane()));
    Kind::new(e.firmware, e.class, mav_type, q).with_flavor(e.state.telemetry.flavor)
}

/// Whether the first MISSION_CURRENT after an ArduPilot vehicle accepted a jump
/// to item `seq` says it made the jump. The vehicle goes on from `seq` to the
/// first item it can navigate to: a jump tag or a speed change is never the
/// current item, nor is home. A DO_JUMP on the way takes it anywhere. `cmds` is
/// its mission, as far as it is known.
fn jump_reached(cmds: &[u16], seq: u16, reported: u16) -> bool {
    use crate::mission_resume::{is_nav, rc};
    reported >= seq
        || cmds
            .iter()
            .skip(usize::from(seq))
            .take_while(|c| !is_nav(**c))
            .any(|c| *c == rc::DO_JUMP)
}

/// Whether a vehicle in its hold mode may still be on its way somewhere (see
/// [`autopilot::moves_in_hold_mode`]). On the ground a flying vehicle isn't.
fn under_way_in_hold(k: Kind, t: &Telemetry) -> bool {
    autopilot::moves_in_hold_mode(k) && (airborne(t) || !autopilot::changes_altitude(k))
}

/// ArduPlane's WP_LOITER_RAD (negative: anticlockwise) as DO_REPOSITION's
/// radius (param3) and direction (param4: 0 clockwise, 1 anticlockwise).
fn own_loiter(param: f64) -> (f32, f32) {
    (param.abs() as f32, if param < 0.0 { 1.0 } else { 0.0 })
}

/// The value to write for a loiter radius of `radius` m (negative:
/// anticlockwise): rounded, kept within the parameter's range, and positive
/// where the parameter has no direction.
fn loiter_radius_value(lr: &autopilot::LoiterRadius, radius: f32) -> f32 {
    let r = radius.abs().round().clamp(lr.min as f32, lr.max as f32);
    if lr.direction && radius < 0.0 {
        -r
    } else {
        r
    }
}

fn alt_for(alts: &[(u8, f32)], sys: u8) -> Option<f32> {
    alts.iter().find(|(s, _)| *s == sys).map(|(_, a)| *a)
}

/// Like `wait_fleet`, for messages from any of `ids` on one link; `f` gets
/// the sender's id too.
fn wait_ids<T>(
    sub: &FleetSub,
    ids: &[u8],
    link: u32,
    timeout: Duration,
    mut f: impl FnMut(u8, &MavMessage) -> Option<T>,
) -> Option<T> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        match sub.0.recv_timeout(left) {
            Ok((s, l, m)) if l == link && ids.contains(&s) => {
                if let Some(v) = f(s, &m) {
                    return Some(v);
                }
            }
            Ok(_) => {}
            Err(_) => return None,
        }
    }
}

fn wait_fleet<T>(
    sub: &FleetSub,
    sys: u8,
    link: Option<u32>,
    timeout: Duration,
    mut f: impl FnMut(&MavMessage) -> Option<T>,
) -> Option<T> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        match sub.0.recv_timeout(left) {
            Ok((s, l, m)) if s == sys && link.is_none_or(|id| id == l) => {
                if let Some(v) = f(&m) {
                    return Some(v);
                }
            }
            Ok(_) => {}
            Err(_) => return None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fc(uid: u64) -> FcSerial {
        let mut fc = FcSerial::default();
        answer(&mut fc, uid);
        fc
    }

    fn answer(fc: &mut FcSerial, uid: u64) {
        fc.on_version(&mavlink::dialects::ardupilotmega::AUTOPILOT_VERSION_DATA {
            uid,
            ..Default::default()
        });
    }

    #[test]
    fn who_is_the_same_needs_the_serial_and_the_start() {
        let t = Instant::now();
        let same = |uid, start, own_uid, own_start: Option<f64>| {
            let mut w = Who {
                fc: fc(uid),
                started: Some(Started(start)),
                ..Default::default()
            };
            w.compare(&fc(own_uid), own_start.map(Started), t);
            w.same
        };
        assert!(same(7, -100.0, 7, Some(-100.0)));
        assert!(same(7, -100.0, 7, Some(-102.9)));
        assert!(!same(7, -100.0, 7, Some(-103.1)), "another start");
        assert!(!same(7, -100.0, 8, Some(-100.0)), "another board");
        assert!(!same(7, -100.0, 7, None), "no answer");
        assert!(!same(0, -100.0, 0, Some(-100.0)), "no serial");
        let px4_sim = u64::from_str_radix(PX4_SIM_SERIAL, 16).unwrap();
        assert!(
            !same(px4_sim, 0.0, px4_sim, Some(0.0)),
            "two PX4 simulators"
        );
    }

    #[test]
    fn who_is_asked_a_few_times() {
        let t = Instant::now();
        let mut w = Who::default();
        let own = fc(7);
        let asked: Vec<u64> = (0..60)
            .filter(|s| w.compare(&own, None, t + Duration::from_secs(*s)))
            .collect();
        assert_eq!(asked, [0, 3, 6, 9]);
        assert!(!w.same);
    }

    #[test]
    fn who_is_checked_again_after_a_gap() {
        let t = Instant::now();
        let start = Some(Started(0.0));
        let (mut w, mut own) = (Who::default(), fc(7));
        w.fc = fc(7);
        w.started = start;
        assert!(!w.compare(&own, start, t) && w.same);
        // The own link was quiet: asked again, and still the same meanwhile.
        own.back_after_gap();
        assert!(w.compare(&own, start, t) && w.same);
        answer(&mut own, 7);
        assert!(!w.compare(&own, start, t) && w.same);
        // The second link was quiet, and another board answers there.
        w.back_after_gap();
        assert!(w.compare(&own, start, t) && w.same);
        answer(&mut w.fc, 8);
        for s in 0..20 {
            w.compare(&own, start, t + Duration::from_secs(s));
        }
        assert!(!w.same, "a clash after all");
    }

    #[test]
    fn home_keeps_its_height_only_off_the_ground() {
        let at = |alt_rel, state: MavState| Telemetry {
            armed: true,
            has_home: true,
            alt_rel,
            system_status: state as u8,
            ..Default::default()
        };
        let keeps = |t: &Telemetry| home_keeps_height(VehicleClass::Copter, t);
        assert!(keeps(&at(30.0, MavState::MAV_STATE_ACTIVE)));
        let rover = at(584.0, MavState::MAV_STATE_ACTIVE);
        assert!(!home_keeps_height(VehicleClass::Rover, &rover));
        // A home set too high, and a vehicle in the air below it.
        assert!(keeps(&at(-5.0, MavState::MAV_STATE_ACTIVE)));
        // Armed on the ground under or over a home set wrong.
        assert!(!keeps(&at(-5.0, MavState::MAV_STATE_STANDBY)));
        assert!(!keeps(&at(5.0, MavState::MAV_STATE_STANDBY)));
        // A failsafe replaces the state: the height decides.
        assert!(keeps(&at(30.0, MavState::MAV_STATE_CRITICAL)));
        assert!(!keeps(&at(0.1, MavState::MAV_STATE_CRITICAL)));
        // Never armed: on the ground.
        let mut parked = at(30.0, MavState::MAV_STATE_STANDBY);
        parked.armed = false;
        assert!(!keeps(&parked));
    }

    #[test]
    fn prearm_warning_goes_once_armed() {
        assert!(stale_prearm("PreArm: GPS 1: Bad fix", true));
        assert!(!stale_prearm("PreArm: GPS 1: Bad fix", false));
        assert!(!stale_prearm("Battery 1 is low", true));
    }

    #[test]
    fn a_jump_ends_at_the_next_item_to_fly() {
        // Home, takeoff, speed, tag, waypoint, waypoint, jump, waypoint.
        let m = [16, 22, 178, 600, 16, 16, 177, 16];
        for (seq, at) in [(0, 1), (1, 1), (2, 4), (3, 4), (4, 4), (5, 5)] {
            assert!(jump_reached(&m, seq, at), "{seq} -> {at}");
            assert!(jump_reached(&[], seq, at), "{seq} -> {at}");
        }
        // Forwards, but still on the item before.
        assert!(!jump_reached(&m, 5, 4));
        assert!(!jump_reached(&[], 5, 4));
        // The DO_JUMP goes back to 4.
        assert!(jump_reached(&m, 6, 4));
    }

    #[test]
    fn own_loiter_radius_and_direction() {
        assert_eq!(own_loiter(80.0), (80.0, 0.0));
        assert_eq!(own_loiter(-120.0), (120.0, 1.0));
    }

    #[test]
    fn loiter_radius_values() {
        let kind = |fw, vtol| Kind {
            firmware: fw,
            class: VehicleClass::Plane,
            vtol,
            flavor: autopilot::Flavor::Stock,
            heli: false,
        };
        let ap = autopilot::loiter_radius(kind(Firmware::ArduPilot, Vtol::No)).unwrap();
        assert_eq!(loiter_radius_value(&ap, 150.4), 150.0);
        assert_eq!(loiter_radius_value(&ap, -150.0), -150.0);
        assert_eq!(loiter_radius_value(&ap, 2.0), 10.0);
        assert_eq!(loiter_radius_value(&ap, -9000.0), -5000.0);
        // PX4 has no direction in NAV_LOITER_RAD and a 25 m floor.
        let px4 = autopilot::loiter_radius(kind(Firmware::Px4, Vtol::No)).unwrap();
        assert_eq!(loiter_radius_value(&px4, -150.0), 150.0);
        assert_eq!(loiter_radius_value(&px4, 10.0), 25.0);
    }

    #[test]
    fn hold_modes() {
        assert_eq!(
            hold_mode(Firmware::ArduPilot, VehicleClass::Copter),
            Some("BRAKE")
        );
        assert_eq!(
            hold_mode(Firmware::ArduPilot, VehicleClass::Plane),
            Some("LOITER")
        );
        assert_eq!(
            hold_mode(Firmware::ArduPilot, VehicleClass::Rover),
            Some("HOLD")
        );
        assert_eq!(hold_mode(Firmware::Px4, VehicleClass::Copter), Some("HOLD"));
        assert_eq!(hold_mode(Firmware::ArduPilot, VehicleClass::Other), None);
        assert_eq!(hold_mode(Firmware::Generic, VehicleClass::Copter), None);
        for (fw, class) in [
            (Firmware::ArduPilot, VehicleClass::Copter),
            (Firmware::ArduPilot, VehicleClass::Plane),
            (Firmware::ArduPilot, VehicleClass::Rover),
            (Firmware::ArduPilot, VehicleClass::Sub),
            (Firmware::Px4, VehicleClass::Copter),
        ] {
            assert!(autopilot::mode_by_name(fw, class, hold_mode(fw, class).unwrap()).is_some());
        }
    }

    #[test]
    fn action_json() {
        let a: FleetAction =
            serde_json::from_str(r#"{"kind":"rtl","alts":[[11,40],[12,45]]}"#).unwrap();
        match a {
            FleetAction::Rtl { alts } => assert_eq!(alt_for(&alts, 12), Some(45.0)),
            _ => panic!(),
        }
        let a: FleetAction = serde_json::from_str(r#"{"kind":"mode","mode":"LOITER"}"#).unwrap();
        assert!(matches!(a, FleetAction::Mode { .. }));
        let a: FleetAction = serde_json::from_str(r#"{"kind":"changeSpeed","speed":7.5}"#).unwrap();
        assert!(matches!(a, FleetAction::ChangeSpeed { speed } if speed == 7.5));
        let e = CoreEvent::FleetJob(FleetJobEvent {
            job: 3,
            sysid: 12,
            step: FleetStep::Sending {
                what: "mode".into(),
                attempt: 2,
            },
        });
        let v = serde_json::to_value(e).unwrap();
        assert_eq!(v["type"], "fleetJob");
        assert_eq!(v["step"], "sending");
        assert_eq!(v["attempt"], 2);
        assert_eq!(v["sysid"], 12);
    }
}
