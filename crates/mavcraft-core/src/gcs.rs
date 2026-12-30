//! The GCS handle: owns the link, the reader and heartbeat threads, the vehicle
//! state, and runs the request/response protocols (commands, parameters, missions).

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavHeader, Message as _};
use num_traits::FromPrimitive;
use serde::Serialize;

use crate::autopilot::{self, same_vehicle, Firmware, Kind, Land, Takeoff, VehicleClass};
use crate::fleet::{Fleet, FleetJobEvent, LinkHealth};
use crate::link::{Connection, LinkConfig};
use crate::mission::{MissionItem, MissionType};
use crate::params::{self, Param, ParamStore};
use crate::state::{StatusText, Telemetry, VehicleState};
use crate::statustext::Heard;
use crate::Error;

mod comp_metadata;
mod dronecan;
mod eventlog;
mod events;
mod flight;
mod follow;
mod formation;
mod high_latency;
pub(crate) mod logbook;
mod logs;
mod msp;
mod param_edits;
mod rtk;
mod serial_ports;
mod terrain;
mod tracker;
pub mod vehicle_lock;

pub use comp_metadata::VehicleParamMeta;
pub use dronecan::{CanBusView, CanState};
pub use events::{HealthStatus, MetaSource};
pub use high_latency::HighLatencyLink;
pub use logbook::LogbookView;
pub use logs::Replay;
pub use param_edits::{ParamEdit, ParamEditsView};

/// Our own MAVLink identity: system 255, component 190 (ground station).
/// `GCS_SYSID` is the default; the configured system ID may differ (see `set_identity`).
pub const GCS_SYSID: u8 = 255;
pub const GCS_COMPID: u8 = 190;

/// The system ID we send with. Process-wide, so a change applies to every link at once.
static OUR_SYSID: AtomicU8 = AtomicU8::new(GCS_SYSID);
/// Whether the GCS heartbeat is sent.
static EMIT_HEARTBEAT: AtomicBool = AtomicBool::new(true);

/// The system ID we send with now.
pub fn our_sysid() -> u8 {
    OUR_SYSID.load(Ordering::Relaxed)
}

/// The ground station a vehicle takes control from instead of `ours`: `id` is
/// its SYSID_MYGCS and `hi` its MAV_GCS_SYSID_HI, the end of the range from
/// `id` (below it: no range).
fn controlled_by(firmware: Firmware, id: f64, hi: f64, ours: u8) -> Option<u32> {
    let (id, ours) = (id.round(), f64::from(ours));
    (firmware == Firmware::ArduPilot && id != ours && !(id..=hi.round()).contains(&ours))
        .then_some(id as u32)
}

/// Events pushed to the UI. Every user-facing text is a code plus data; the UI translates.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum CoreEvent {
    LinkOpened {
        url: String,
    },
    LinkClosed {
        url: String,
        reason: Option<String>,
    },
    /// The first link failed (USB unplugged, TCP dropped). The vehicle,
    /// parameters and mission are kept while it is reopened with backoff.
    LinkReconnecting {
        url: String,
        reason: String,
        attempt: u32,
    },
    /// A link that was reconnecting is open again.
    LinkRestored {
        url: String,
    },
    /// An additional link opened next to the first one (multi-vehicle).
    LinkAdded {
        url: String,
    },
    /// An additional link closed; the vehicles only heard on it left the fleet.
    LinkRemoved {
        url: String,
        reason: Option<String>,
    },
    /// A vehicle joined the fleet (any system id, active or not).
    FleetJoined {
        sysid: u8,
        firmware: Firmware,
        class: VehicleClass,
        link: String,
    },
    /// A vehicle was paired (`remember`: store it in the app's settings).
    FleetPaired {
        sysid: u8,
        firmware: Firmware,
        class: VehicleClass,
        link: String,
        remember: bool,
    },
    /// A vehicle was unpaired.
    FleetUnpaired {
        sysid: u8,
    },
    /// The Pair window opened or closed, or the unpaired vehicles changed; read `pairing`.
    PairingChanged,
    /// A fleet vehicle is also heard on a second link (the drone sends to both,
    /// such as a UAVcast direct link plus a UDP destination). Not an id clash:
    /// `used` stays its link and the copy on `ignored` is left out.
    SameVehicleTwoLinks {
        sysid: u8,
        used: String,
        ignored: String,
    },
    /// A vehicle left the fleet (its link closed, or the user disconnected it).
    FleetLeft {
        sysid: u8,
    },
    /// A fleet member's link health changed (ok, stale after 2 s, lost after 5 s).
    FleetLink {
        sysid: u8,
        health: LinkHealth,
        age_ms: u64,
    },
    /// A warning or error status text from a vehicle that is not the active one.
    FleetStatusText {
        sysid: u8,
        severity: u8,
        text: String,
    },
    /// The active vehicle changed: the HUD, setup, parameters and missions follow it.
    ActiveVehicle {
        sysid: u8,
        compid: u8,
        firmware: Firmware,
        class: VehicleClass,
    },
    /// Progress of one vehicle in a fleet command.
    FleetJob(FleetJobEvent),
    /// Follow-me stopped by itself (mode change, lost position...); read `follow_status`.
    FollowStopped {
        sysid: u8,
    },
    /// Formation flight stopped by itself, or a wingman left it; read `formation_status`.
    FormationChanged,
    /// An antenna tracker was heard for the first time.
    TrackerFound {
        sysid: u8,
    },
    /// An antenna tracker's link closed, or it went quiet for a minute.
    TrackerLost {
        sysid: u8,
    },
    VehicleFound {
        sysid: u8,
        compid: u8,
        firmware: Firmware,
        class: VehicleClass,
    },
    VehicleLost {
        sysid: u8,
        /// The vehicle left the fleet on purpose (its link was closed, it was
        /// forgotten or unpaired, or it took another id) and no other vehicle
        /// took its place: nothing was lost, there is just no vehicle now.
        gone: bool,
    },
    StatusText(StatusText),
    /// A message already sent was replaced by a fuller copy of the same news
    /// (PX4's event after its STATUSTEXT); `message` keeps the first one's `t_ms`.
    StatusTextUpdated {
        old_text: String,
        message: StatusText,
    },
    ParamProgress {
        received: usize,
        total: usize,
    },
    /// The parameters of `sysid` are all here (downloaded, or from the
    /// cache when it became active again); read them with `params`.
    ParamsLoaded {
        sysid: u8,
        count: usize,
    },
    /// The vehicle behind `sysid` started since it was last heard, or it is
    /// another one with the same id: nothing waits for a reboot on it.
    VehicleRestarted {
        sysid: u8,
    },
    /// Firmware defaults became known; read them with `param_defaults`.
    ParamDefaults,
    ParamChanged {
        name: String,
        value: f64,
    },
    /// The parameters changed from here on the active vehicle (`param_edits`)
    /// are others now: one was written, or it is another vehicle.
    ParamEdits,
    MissionProgress {
        /// "mission", "fence" or "rally".
        kind: &'static str,
        op: &'static str,
        done: usize,
        total: usize,
    },
    /// The telemetry log started a new file.
    LogStarted {
        path: String,
    },
    /// An entry was added to the operator log (or a bookmark to a replayed log).
    OpLogged(crate::logging::OpEntry),
    /// A flight was logged or the logbook was edited.
    LogbookChanged,
    /// Replay position, about 10 times a second while playing and on every change.
    Replay(crate::logging::ReplayState),
    /// Replay jumped: the vehicle state was rebuilt, so re-read messages and params.
    ReplaySeeked {
        pos_us: u64,
    },
    /// Accelerometer calibration: the vehicle asks for a position (1 level,
    /// 2 left side down, 3 right side down, 4 nose down, 5 nose up, 6 on its
    /// back), or reports the end (see `calibration::ACCEL_SUCCESS`/`ACCEL_FAILED`).
    AccelCalPos {
        pos: u32,
    },
    /// Onboard compass calibration progress, one per compass.
    MagCalProgress(crate::calibration::MagProgress),
    /// Onboard compass calibration result, one per compass.
    MagCalReport(crate::calibration::MagReport),
    /// Compass-motor calibration status, about twice a second while it runs.
    CompassMot(crate::calibration::CompassMotStatus),
    /// One step of a PX4 calibration, parsed from its `[cal]` status texts.
    Px4Cal(crate::px4::CalStep),
    /// An ADS-B target's proximity threat went up.
    TrafficAlert(crate::adsb::TrafficAlert),
    /// The active vehicle's flight reached a new stage (launch, burst or
    /// apogee, float, landing); read `flight` for the rest.
    FlightEvent {
        sysid: u8,
        event: crate::flight::Event,
    },
    /// The active vehicle's health and arming report changed (PX4 events), or
    /// its events metadata finished loading.
    HealthChecks(HealthStatus),
}

pub type EventSink = Arc<dyn Fn(CoreEvent) + Send + Sync>;

pub(crate) struct ActiveLink {
    pub(crate) id: u32,
    /// `link_gen` when it opened: a link from before a connect or
    /// disconnect is never reopened.
    gen: u64,
    /// `None` while replaying a log.
    pub(crate) conn: Option<Arc<Connection>>,
    stop: Arc<AtomicBool>,
    pub(crate) url: String,
    threads: Vec<JoinHandle<()>>,
    /// Unblocks the reader when the link closes.
    waker: Option<crate::link::Waker>,
    /// Keeps a UAVcast direct link's tunnel up for as long as this link.
    pub(crate) _guard: Option<crate::link::LinkGuard>,
}

impl ActiveLink {
    /// Tell the link's threads to stop, and get its reader out of its read.
    fn halt(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(w) = &self.waker {
            w.wake();
        }
    }
}

/// Join a link's threads, but give up on one that hasn't stopped after 3 s
/// (it is left to finish on its own): closing a link must never hang.
fn join_bounded(threads: Vec<JoinHandle<()>>) {
    let until = Instant::now() + Duration::from_secs(3);
    for t in threads {
        while !t.is_finished() && Instant::now() < until {
            thread::sleep(Duration::from_millis(10));
        }
        if t.is_finished() {
            let _ = t.join();
        } else {
            log::warn!(target: "mavcraft::link", "a link thread didn't stop; left running");
        }
    }
}

/// Where a message came from: the link's id, URL and connection.
#[derive(Clone)]
pub(crate) struct LinkRef {
    pub(crate) id: u32,
    pub(crate) url: String,
    pub(crate) conn: Arc<Connection>,
}

/// A telemetry radio's report on one link.
#[derive(Debug, Clone, Serialize)]
pub struct RadioStatus {
    pub url: String,
    #[serde(flatten)]
    pub report: crate::sik::LinkReport,
}

pub(crate) struct Inner {
    pub(crate) sink: EventSink,
    /// ArduPilot allows one MAVFTP session: keeps this GCS's own FTP
    /// operations from overlapping (see `ftp.rs`).
    pub(crate) ftp_lock: Mutex<()>,
    /// View only (see `view_only.rs`): nothing that changes the vehicle is sent.
    pub(crate) view_only: AtomicBool,
    /// The first link (or the replay). Extra links for more vehicles are in `extra_links`.
    pub(crate) link: Mutex<Option<ActiveLink>>,
    pub(crate) extra_links: Mutex<Vec<ActiveLink>>,
    pub(crate) link_seq: AtomicU32,
    /// Bumped by connect and disconnect; a reconnect loop stops when it changes.
    link_gen: AtomicU64,
    /// Held while every link is closed and what belonged to them is reset, so
    /// a connect that is still doing that can't touch what the next one opened.
    closing: Mutex<()>,
    /// How many `SerialPause` there are.
    serial_pauses: Mutex<u32>,
    /// URL of the first link while it is being reopened.
    /// With the failed link's id, for its vehicles.
    reconnecting: Mutex<Option<(String, u32)>>,
    /// Extra links being reopened after they failed, by URL, each with the
    /// token of its reconnect loop (a loop stops when its entry goes).
    reconnecting_extra: Mutex<BTreeMap<String, u64>>,
    reconnect_seq: AtomicU64,
    /// Every vehicle heard on any link, by system id.
    pub(crate) fleet: Mutex<Fleet>,
    /// Subscriptions to messages from every vehicle, with the sender's system id.
    pub(crate) fleet_subs: Mutex<Vec<Sender<(u8, u32, MavMessage)>>>,
    pub(crate) job_seq: AtomicU64,
    /// The active vehicle's link is lost (reported once until it comes back).
    pub(crate) active_lost: AtomicBool,
    /// Bumped when the active vehicle changes, so long transactions give up.
    pub(crate) active_gen: AtomicU32,
    /// The active vehicle can't change while held (a calibration or motor
    /// test runs on it); see `gcs/vehicle_lock.rs`.
    pub(crate) active_lock: Mutex<HashMap<String, vehicle_lock::ActiveLock>>,
    pub(crate) state: Mutex<VehicleState>,
    /// Texts given as the reason for a refused command, so pressing again
    /// shows the same reason rather than counting it as chatter.
    refusals: Mutex<Vec<String>>,
    pub(crate) params: Mutex<ParamStore>,
    pub(crate) subs: Mutex<Vec<Sender<MavMessage>>>,
    pub(crate) target_sys: AtomicU8,
    pub(crate) target_comp: AtomicU8,
    /// Serialises long transactions (params, mission) so they don't interleave.
    pub(crate) tx_lock: Mutex<()>,
    /// One per vehicle: a fleet mission upload holds its vehicle's, so two
    /// fleet uploads to the same vehicle never interleave.
    pub(crate) upload_locks: Mutex<HashMap<u8, Arc<Mutex<()>>>>,
    /// ATTITUDE messages since the stream watchdog last looked.
    pub(crate) attitude_count: AtomicU32,
    /// The active vehicle's boot clock, to notice when it restarts (`rebooted`).
    boot: Mutex<BootTrack>,
    /// Telemetry log, operator log and replay.
    logs: logs::Logs,
    /// ADS-B traffic from the vehicle and the SBS server.
    traffic: Arc<Mutex<crate::adsb::Traffic>>,
    /// Latest RADIO_STATUS per link, from any system (SiK radios send it
    /// with their own system id).
    radio: Mutex<HashMap<String, (Instant, crate::sik::LinkReport)>>,
    /// Gimbals and cameras found on the active vehicle (see `payload.rs`).
    pub(crate) payload: Mutex<crate::payload::Store>,
    /// The active vehicle's ADS-B transponder (see `transponder.rs`).
    pub(crate) transponder: Mutex<crate::transponder::Store>,
    /// WiFi telemetry modules (MavESP8266, DroneBridge) by vehicle (see `wifi_bridge.rs`).
    pub(crate) wifi_bridges: Mutex<crate::wifi_bridge::Store>,
    pub(crate) remote_log: Mutex<crate::remote_log::Store>,
    /// Proximity sensors around the active vehicle (see `proximity.rs`).
    pub(crate) proximity: Mutex<crate::proximity::Store>,
    /// Every battery of the active vehicle (see `battery.rs`).
    pub(crate) battery: Mutex<crate::battery::Store>,
    /// Remote ID: the operator's setup and what transmitters report (see `remote_id.rs`).
    pub(crate) remote_id: Mutex<crate::remote_id::Store>,
    sbs: Mutex<Option<crate::adsb::SbsClient>>,
    sbs_status: Arc<Mutex<crate::adsb::SbsStatus>>,
    demo: Mutex<Option<crate::adsb::DemoFeed>>,
    /// The internet traffic source, where it polls, and its state.
    net: Mutex<Option<crate::adsb_net::NetFeed>>,
    net_centre: crate::adsb_net::Centre,
    /// The map centre, used when the vehicle has no position.
    net_fallback: Mutex<Option<(f64, f64)>>,
    net_status: Arc<Mutex<crate::adsb_net::NetStatus>>,
    /// Glider traffic from the Open Glider Network (shares the centre above).
    ogn: Mutex<Option<crate::ogn::Feed>>,
    /// Serialises OGN start/stop so the feed slot's lock is never held while a thread is joined.
    ogn_switch: Mutex<()>,
    ogn_status: Arc<Mutex<crate::ogn::Status>>,
    /// The RTK correction source and its counters.
    rtk: Mutex<Option<crate::rtk::Runner>>,
    rtk_live: crate::rtk::Shared,
    /// The ground station's own position source and its latest fix.
    ground: Mutex<Option<crate::ground::Runner>>,
    pub(crate) ground_live: crate::ground::Shared,
    /// Follow-me: the running loop, its status and live settings.
    follow_run: Mutex<Option<follow::FollowRun>>,
    follow: follow::FollowShared,
    /// Formation flight: one entry per leader (running or recently stopped).
    formations: Mutex<std::collections::BTreeMap<u8, formation::Formation>>,
    /// Antenna trackers heard on the links.
    pub(crate) trackers: Mutex<crate::tracker::Store>,
    /// One servo test at a time: an ACK can't tell which axis it answers.
    pub(crate) tracker_servo_test: Mutex<()>,
    /// The rover or boat motor test started here, if one may still run
    /// (see `calibration.rs`). Held while a start or stop is on the wire,
    /// so a stop waits for the start before it and then ends it.
    pub(crate) ugv_motor_test: Mutex<crate::calibration::UgvTestRun>,
    pub(crate) vtol_motor_tests: Mutex<crate::calibration::VtolTestRuns>,
    /// DroneCAN through the autopilot (see `gcs/dronecan.rs`).
    can: Mutex<Option<dronecan::CanRunner>>,
    /// Balloon and rocket flight tracking of the active vehicle.
    flight: Mutex<crate::flight::Tracker>,
    /// Answers the vehicles' terrain requests (see `terrain.rs`).
    pub(crate) terrain: crate::terrain::Server,
    /// Ground heights for points found from the video (see `video_point.rs`).
    pub(crate) elevation: Mutex<Option<crate::terrain::Source>>,
    /// Copies traffic both ways to the MAVLink inspector while it is open.
    pub(crate) tap: Arc<crate::inspector::Tap>,
    /// Last time the supervisor asked the vehicle for the item it is flying
    /// (see `nav_command_tick`), and which seq.
    pub(crate) nav_ask: Mutex<Option<(u8, u16, Instant)>>,
    /// Message ids the tuning graph asked a faster rate for, put back when it closes.
    /// The rate is kept so a stream re-request doesn't undo it.
    scope_ids: Mutex<(Vec<u32>, f32)>,
    /// ArduSub buttons pressed from the screen (see `sub.rs`).
    pub(crate) sub_buttons: crate::sub::Buttons,
    /// The events protocol with the active vehicle (see `gcs/events.rs`).
    pub(crate) events: Mutex<events::EventsState>,
    /// High latency (satellite) links and their counters.
    pub(crate) hl: Mutex<high_latency::HlLinks>,
    /// The flight logbook and the flights in progress.
    pub(crate) logbook: Mutex<logbook::LogbookState>,
    /// The parameters changed from here, per drone.
    param_edits: Mutex<param_edits::ParamEditsState>,
}

/// Cheap to clone; all clones share the links and the fleet. Most calls act on
/// the active vehicle; the fleet calls (`fleet_*`) address vehicles by system id.
#[derive(Clone)]
pub struct Gcs {
    pub(crate) inner: Arc<Inner>,
    /// Bound to one vehicle (`for_vehicle`): everything sent through this
    /// handle must be for that system id, or it is refused before the wire.
    pub(crate) expect: Option<u8>,
}

/// A subscription to every incoming message from the target vehicle.
pub(crate) struct Sub(pub(crate) Receiver<MavMessage>);

/// How long to wait for a mission written a moment ago to show in the
/// vehicle's own word (MISSION_CURRENT, about one a second).
pub(crate) const MISSION_SEEN: Duration = Duration::from_secs(3);

/// ArduPlane's TAKEOFF mode target height (m above home).
pub(crate) const PLANE_TAKEOFF_ALT: &str = "TKOFF_ALT";

/// The TKOFF_ALT value for a takeoff to `alt` m: whole metres (the parameter
/// is an integer), refused when not a real height of at least 1 m.
pub(crate) fn plane_takeoff_alt(alt: f32) -> Result<f64, Error> {
    let m = (alt as f64).round();
    if !m.is_finite() || !(1.0..=10_000.0).contains(&m) {
        return Err(Error::Rejected(format!("takeoff altitude {alt} m")));
    }
    Ok(m)
}

impl Gcs {
    pub fn new(sink: EventSink) -> Self {
        let g = Self {
            inner: Arc::new(Inner {
                ftp_lock: Mutex::new(()),
                view_only: AtomicBool::new(false),
                sink,
                link: Mutex::new(None),
                extra_links: Mutex::new(Vec::new()),
                link_seq: AtomicU32::new(1),
                link_gen: AtomicU64::new(0),
                closing: Mutex::new(()),
                serial_pauses: Mutex::new(0),
                reconnecting: Mutex::new(None),
                reconnecting_extra: Mutex::new(BTreeMap::new()),
                reconnect_seq: AtomicU64::new(1),
                fleet: Mutex::new(Fleet::default()),
                fleet_subs: Mutex::new(Vec::new()),
                job_seq: AtomicU64::new(1),
                active_lost: AtomicBool::new(false),
                active_gen: AtomicU32::new(0),
                active_lock: Mutex::new(HashMap::new()),
                state: Mutex::new(VehicleState::new()),
                refusals: Mutex::new(Vec::new()),
                params: Mutex::new(ParamStore::default()),
                subs: Mutex::new(Vec::new()),
                target_sys: AtomicU8::new(0),
                target_comp: AtomicU8::new(0),
                tx_lock: Mutex::new(()),
                upload_locks: Mutex::new(HashMap::new()),
                attitude_count: AtomicU32::new(0),
                boot: Mutex::new(BootTrack::default()),
                logs: Default::default(),
                traffic: Default::default(),
                radio: Default::default(),
                payload: Default::default(),
                transponder: Default::default(),
                wifi_bridges: Default::default(),
                remote_log: Default::default(),
                proximity: Default::default(),
                battery: Default::default(),
                remote_id: Default::default(),
                sbs: Mutex::new(None),
                sbs_status: Default::default(),
                demo: Mutex::new(None),
                net: Mutex::new(None),
                net_centre: Default::default(),
                net_fallback: Mutex::new(None),
                net_status: Default::default(),
                ogn: Mutex::new(None),
                ogn_switch: Mutex::new(()),
                ogn_status: Default::default(),
                rtk: Mutex::new(None),
                rtk_live: Default::default(),
                ground: Mutex::new(None),
                ground_live: Default::default(),
                follow_run: Mutex::new(None),
                follow: Default::default(),
                formations: Default::default(),
                trackers: Default::default(),
                tracker_servo_test: Mutex::new(()),
                ugv_motor_test: Default::default(),
                vtol_motor_tests: Default::default(),
                can: Mutex::new(None),
                flight: Default::default(),
                terrain: Default::default(),
                elevation: Default::default(),
                tap: Default::default(),
                nav_ask: Mutex::new(None),
                scope_ids: Mutex::new((Vec::new(), 0.0)),
                sub_buttons: Default::default(),
                events: Mutex::new(Default::default()),
                hl: Default::default(),
                logbook: Default::default(),
                param_edits: Default::default(),
            }),
            expect: None,
        };
        // One supervisor for all links: stream watchdog and fleet link health.
        let weak = Arc::downgrade(&g.inner);
        let _ = thread::Builder::new()
            .name("mav-supervisor".into())
            .spawn(move || supervisor_loop(weak));
        g
    }

    pub(crate) fn emit(&self, e: CoreEvent) {
        if self.events_muted() {
            return;
        }
        self.log_event(&e);
        (self.inner.sink)(e)
    }

    // ---------------------------------------------------------------- link

    /// Set our MAVLink system ID (1 to 255) and whether to emit the GCS heartbeat.
    /// Applies at once, on every link. Out-of-range IDs are clamped to 1..=255.
    /// MAVLink signing for links opened from now on (see `crate::signing`).
    pub fn set_signing(&self, s: &crate::signing::SigningSettings) -> Result<(), Error> {
        crate::signing::set(s)
    }

    /// Install a signing key on the active vehicle (SETUP_SIGNING), or remove
    /// it with `None`. Not while armed: a mismatch would cut the link.
    pub fn send_signing_key(&self, key: Option<[u8; 32]>) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        if self.telemetry().armed {
            return Err(Error::Armed);
        }
        let msg = MavMessage::SETUP_SIGNING(SETUP_SIGNING_DATA {
            // ArduPilot turns signing off only when the key AND the timestamp
            // are zero; a zero key with a timestamp leaves it signing with
            // an all-zero key, ignoring unsigned ground stations.
            initial_timestamp: if key.is_some() {
                crate::signing::timestamp_now()
            } else {
                0
            },
            target_system: sys,
            target_component: comp,
            secret_key: key.unwrap_or([0; 32]),
        });
        // ArduPilot doesn't acknowledge it; send twice in case one is lost.
        self.send(&msg)?;
        thread::sleep(Duration::from_millis(100));
        self.send(&msg)
    }

    pub fn set_identity(&self, sysid: u8, heartbeat: bool) {
        OUR_SYSID.store(sysid.clamp(1, 255), Ordering::Relaxed);
        EMIT_HEARTBEAT.store(heartbeat, Ordering::Relaxed);
    }

    pub fn is_connected(&self) -> bool {
        self.inner.link.lock().unwrap().is_some()
    }

    pub fn link_url(&self) -> Option<String> {
        self.inner
            .link
            .lock()
            .unwrap()
            .as_ref()
            .map(|l| l.url.clone())
    }

    /// The link the vehicle in use is heard on (none when that one is
    /// closed), or the first one while no vehicle is in use: with several
    /// open, the first can be another vehicle's.
    pub fn vehicle_link(&self) -> Option<String> {
        let sys = self.target().0;
        match self.fleet().into_iter().find(|v| v.sysid == sys) {
            Some(v) => Some(v.link).filter(|l| self.link_urls().contains(l)),
            None => self.link_url(),
        }
    }

    /// The latest RADIO_STATUS heard on each open link in the last 5 s
    /// (telemetry radios such as SiK report their RSSI with it).
    pub fn radio_status(&self) -> Vec<RadioStatus> {
        let open = self.link_urls();
        let mut m = self.inner.radio.lock().unwrap();
        m.retain(|url, (t, _)| {
            t.elapsed() < Duration::from_secs(5) && (url.is_empty() || open.contains(url))
        });
        m.iter()
            .map(|(url, (_, report))| RadioStatus {
                url: url.clone(),
                report: *report,
            })
            .collect()
    }

    /// Every link: the first one, then the extra ones, then links that
    /// failed and are being reopened (they are still the user's links).
    pub fn link_urls(&self) -> Vec<String> {
        let mut v: Vec<String> = self.link_url().into_iter().collect();
        v.extend(
            self.inner
                .extra_links
                .lock()
                .unwrap()
                .iter()
                .map(|l| l.url.clone()),
        );
        if let Some((url, _)) = self.inner.reconnecting.lock().unwrap().as_ref() {
            if !v.contains(url) {
                v.push(url.clone());
            }
        }
        for url in self.inner.reconnecting_extra.lock().unwrap().keys() {
            if !v.contains(url) {
                v.push(url.clone());
            }
        }
        v
    }

    /// The user has links: open, or being reopened after they failed.
    pub fn has_links(&self) -> bool {
        !self.link_urls().is_empty()
    }

    /// This link is open now, not waiting to be reopened after it failed
    /// (a USB autopilot that was unplugged holds no port).
    pub fn link_is_open(&self, url: &str) -> bool {
        self.open_links().iter().any(|l| l.url == url)
    }

    /// Until the returned value is dropped, serial links that wait for their
    /// cable don't open their port. For who needs the port of the device that
    /// is plugged in next (a board's bootloader): the link could take it first.
    /// Waits for a port that is being opened right now, so check for an open
    /// link afterwards.
    pub fn pause_serial_reopening(&self) -> SerialPause {
        *self.inner.serial_pauses.lock().unwrap() += 1;
        SerialPause(self.clone())
    }

    /// Someone holds a [`SerialPause`].
    pub fn serial_paused(&self) -> bool {
        *self.inner.serial_pauses.lock().unwrap() > 0
    }

    /// `open_link` for a link that is being reopened.
    fn reopen_link(&self, cfg: &LinkConfig) -> Option<ActiveLink> {
        // Held while the port opens: no pause can start in between.
        let pauses = matches!(cfg, LinkConfig::Serial { .. })
            .then(|| self.inner.serial_pauses.lock().unwrap());
        if pauses.as_ref().is_some_and(|n| **n > 0) {
            return None;
        }
        self.open_link(cfg).ok()
    }

    /// How to put a link back as it was after closing it for a moment
    /// (Link Doctor's test): its pin and simulator mark, which
    /// `remove_link` takes away.
    pub fn link_hold(&self, url: &str) -> LinkHold {
        LinkHold {
            url: url.to_string(),
            pin: self.link_pin(url),
            sim: self.is_sim_link(url),
        }
    }

    /// The serial link to close to reach the bootloader of a board on USB, and
    /// who to restart: the vehicle in use, when it is on a serial link. Else a
    /// serial link without a vehicle in the fleet (a board without working
    /// firmware). Never another vehicle's link: with several open, the first
    /// may be anyone's. `closed` is the link closed for an earlier try: as long
    /// as it isn't back the board is known, and whoever is in use since then
    /// has nothing to do with it.
    pub fn usb_board(&self, closed: Option<&LinkHold>) -> Option<UsbBoard> {
        if closed.is_some_and(|c| !self.link_urls().contains(&c.url)) {
            return None;
        }
        let serial = |url: &str| {
            matches!(LinkConfig::parse(url), Ok(LinkConfig::Serial { .. }))
                && self.link_is_open(url)
        };
        let (fleet, waiting) = (self.fleet(), self.pairing().candidates);
        let armed = |url: &str| {
            fleet.iter().any(|v| v.link == url && v.armed)
                || waiting.iter().any(|c| c.link == url && c.armed)
        };
        let own = fleet.iter().find(|v| v.sysid == self.target().0);
        let (url, restart) = match own.filter(|v| serial(&v.link)) {
            Some(v) => (v.link.clone(), Some(v.sysid)),
            None => {
                let taken = |url: &str| fleet.iter().any(|v| v.link == url) || armed(url);
                let mut urls = self.link_urls().into_iter();
                (urls.find(|u| serial(u) && !taken(u))?, None)
            }
        };
        Some(UsbBoard {
            armed: armed(&url),
            hold: self.link_hold(&url),
            restart,
        })
    }

    /// Open a link again that was closed for a moment, with the pin and
    /// simulator mark it had (`link_hold`). Next to the other links, or as
    /// the first one when nothing else is open.
    pub fn reopen_held(&self, cfg: &LinkConfig, hold: &LinkHold) -> Result<(), Error> {
        let url = cfg.to_url();
        if self.link_urls().contains(&url) {
            return Ok(());
        }
        if hold.sim {
            self.mark_sim_link(&url);
        }
        let r = if self.has_links() {
            self.pin_link(&url, hold.pin);
            self.add_link(cfg)
        } else {
            self.connect_pinned(cfg, hold.pin)
        };
        if r.is_err() {
            self.pin_link(&url, None);
            self.unmark_sim_link(&url);
        }
        r
    }

    /// Every open link's URL and connection.
    pub(crate) fn open_links(&self) -> Vec<LinkRef> {
        let first = self.inner.link.lock().unwrap();
        let extra = self.inner.extra_links.lock().unwrap();
        first
            .iter()
            .chain(extra.iter())
            .filter_map(|l| {
                l.conn.as_ref().map(|c| LinkRef {
                    id: l.id,
                    url: l.url.clone(),
                    conn: c.clone(),
                })
            })
            .collect()
    }

    fn open_link(&self, cfg: &LinkConfig) -> Result<ActiveLink, Error> {
        self.open_link_after(cfg, None)
    }

    /// `open_link`, reading nothing from it until `told`'s sender is dropped.
    /// A vehicle that is already sending is heard at once: without the wait it
    /// could be found before anyone was told that its link opened, and the UI,
    /// which starts over on `LinkOpened`, forgot it while it was connected.
    fn open_link_after(
        &self,
        cfg: &LinkConfig,
        told: Option<Receiver<()>>,
    ) -> Result<ActiveLink, Error> {
        let (conn, guard, waker) = cfg.open_waking()?;
        let conn = Arc::new(conn);
        let stop = Arc::new(AtomicBool::new(false));
        let url = cfg.to_url();
        let id = self.inner.link_seq.fetch_add(1, Ordering::SeqCst);
        let src = LinkRef {
            id,
            url: url.clone(),
            conn: conn.clone(),
        };
        self.hl_link_opened(&conn, &url);
        let reader = {
            let me = self.clone();
            let stop = stop.clone();
            thread::Builder::new()
                .name("mav-reader".into())
                .spawn(move || {
                    if let Some(told) = told {
                        let _ = told.recv();
                    }
                    me.reader_loop(src, stop)
                })
                .unwrap()
        };
        let beat = {
            let me = self.clone();
            let conn = conn.clone();
            let stop = stop.clone();
            thread::Builder::new()
                .name("mav-heartbeat".into())
                .spawn(move || me.heartbeat_loop(conn, stop))
                .unwrap()
        };
        Ok(ActiveLink {
            id,
            gen: self.inner.link_gen.load(Ordering::SeqCst),
            conn: Some(conn),
            stop,
            url,
            threads: vec![reader, beat],
            waker: Some(waker),
            _guard: guard,
        })
    }

    /// Open another link next to the existing ones, for more vehicles (one UDP
    /// port per drone, a second radio...). With no other link this is `connect`.
    pub fn add_link(&self, cfg: &LinkConfig) -> Result<(), Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        let gen = self.inner.link_gen.load(Ordering::SeqCst);
        if !self.has_links() {
            return self.connect(cfg);
        }
        let url = cfg.to_url();
        if self.link_urls().contains(&url) {
            return Ok(());
        }
        self.fleet_hear_all_on(&url);
        let (tell, told) = channel::<()>();
        let link = self.open_link_after(cfg, Some(told)).inspect_err(|e| {
            log::warn!(target: "mavcraft::link", "could not open {url}: {e}");
        })?;
        {
            let mut first = self.inner.link.lock().unwrap();
            self.still_wanted(&link, gen)?;
            // Every other link is being reopened: this is the first one now,
            // and they join it.
            if first.is_none() {
                *first = Some(link);
            } else {
                self.inner.extra_links.lock().unwrap().push(link);
            }
        }
        self.op_link(&url, true);
        self.emit(CoreEvent::LinkAdded { url });
        drop(tell);
        Ok(())
    }

    /// Close one link by URL. Vehicles only heard on it leave the fleet; if the
    /// active vehicle was one of them, another vehicle becomes active.
    pub fn remove_link(&self, url: &str) -> Result<(), Error> {
        let r = self.remove_link_and_vehicles(url);
        // After its vehicles left the fleet: see `disconnect`.
        self.pin_link(url, None);
        self.unmark_sim_link(url);
        r
    }

    fn remove_link_and_vehicles(&self, url: &str) -> Result<(), Error> {
        // The only link: that is closing every link.
        if self.link_urls() == [url] {
            self.disconnect();
            return Ok(());
        }
        // An extra link being reopened: stop that and drop its vehicles.
        if let Some(old_id) = self.cancel_extra_reconnect(url) {
            self.fleet_drop_link(old_id, true);
            self.emit(CoreEvent::LinkRemoved {
                url: url.into(),
                reason: None,
            });
            return Ok(());
        }
        // The same for the first link.
        let waiting = {
            let r = self.inner.reconnecting.lock().unwrap();
            r.as_ref().filter(|(u, _)| u == url).map(|(_, id)| *id)
        };
        if let Some(old_id) = waiting {
            let mut r = self.inner.reconnecting.lock().unwrap();
            if r.as_ref().is_some_and(|(u, _)| u == url) {
                r.take();
                drop(r);
                self.fleet_drop_link(old_id, true);
                self.emit(CoreEvent::LinkRemoved {
                    url: url.into(),
                    reason: None,
                });
            }
            return Ok(());
        }
        let primary = self.link_url().as_deref() == Some(url);
        if primary {
            if let Some(old) = self.take_first_link() {
                self.close_link(old, None, false);
            }
            // Only links being reopened are left: their log starts when one is back.
            if !self.is_connected() {
                self.end_log(false);
            }
        } else {
            let link = {
                let mut extra = self.inner.extra_links.lock().unwrap();
                let i = extra
                    .iter()
                    .position(|l| l.url == url)
                    .ok_or_else(|| Error::BadAddress(url.into()))?;
                extra.remove(i)
            };
            self.close_link(link, None, false);
        }
        Ok(())
    }

    /// Take the first link out of the link list. The next open one takes its
    /// place; with none, the first that is reopened does.
    fn take_first_link(&self) -> Option<ActiveLink> {
        let mut first = self.inner.link.lock().unwrap();
        let mut extra = self.inner.extra_links.lock().unwrap();
        let next = (!extra.is_empty()).then(|| extra.remove(0));
        std::mem::replace(&mut *first, next)
    }

    /// Stop a link that was already taken out of the link list and drop its vehicles.
    fn close_link(&self, link: ActiveLink, reason: Option<String>, from_reader: bool) {
        link.halt();
        if !from_reader {
            join_bounded(link.threads);
        }
        self.op_link(&link.url, false);
        self.forget_logged_link(link.id);
        self.fleet_drop_link(link.id, !from_reader);
        self.emit(CoreEvent::LinkRemoved {
            url: link.url,
            reason,
        });
    }

    /// Open a link and start listening. Replaces any existing link.
    pub fn connect(&self, cfg: &LinkConfig) -> Result<(), Error> {
        self.connect_pinned(cfg, None)
    }

    /// Opening a link can take a while (a drone that is off, or far away). If
    /// the user connected elsewhere or disconnected since `gen`, it came too
    /// late: it is closed and must not take over. Call this, and install the
    /// link, under the first link's lock: `disconnect` counts `link_gen` up
    /// before it takes that lock, and takes every link out under it.
    fn still_wanted(&self, link: &ActiveLink, gen: u64) -> Result<(), Error> {
        if self.inner.link_gen.load(Ordering::SeqCst) == gen {
            return Ok(());
        }
        log::info!(target: "mavcraft::link", "{} opened too late: closed again", link.url);
        link.halt();
        Err(Error::Cancelled)
    }

    /// `connect`, with the link pinned to one vehicle (`pin_link`): a
    /// built-in simulator's `sysid`, or `None` for any link. The old links'
    /// pins go with them. `Error::Cancelled` when another connect or a
    /// disconnect came while this one was opening: that one counts.
    pub fn connect_pinned(&self, cfg: &LinkConfig, sysid: Option<u8>) -> Result<(), Error> {
        self.connect_after(cfg, sysid, Duration::ZERO)
    }

    /// `connect_pinned`, for a port that is only free after `wait`. The old
    /// links close before the wait, so a link picked or a disconnect during
    /// it counts, not this one.
    pub fn connect_after(
        &self,
        cfg: &LinkConfig,
        sysid: Option<u8>,
        wait: Duration,
    ) -> Result<(), Error> {
        // A simulator link marked for the logbook just before (`mark_sim_link`)
        // stays marked, also when it reopens at the old link's address.
        let sim = self.is_sim_link(&cfg.to_url());
        let closing = self.inner.closing.lock().unwrap();
        self.close_all();
        // This connect's own: the next one counts up under the same lock.
        let gen = self.inner.link_gen.load(Ordering::SeqCst);
        if sim {
            self.mark_sim_link(&cfg.to_url());
        }
        self.pin_link(&cfg.to_url(), sysid);
        *self.inner.state.lock().unwrap() = VehicleState::new();
        *self.inner.params.lock().unwrap() = ParamStore::default();
        self.inner.target_sys.store(0, Ordering::SeqCst);
        self.inner.active_lost.store(false, Ordering::SeqCst);
        self.inner.fleet.lock().unwrap().reset();
        self.events_reset();
        drop(closing);
        if !wait.is_zero() {
            std::thread::sleep(wait);
            if self.inner.link_gen.load(Ordering::SeqCst) != gen {
                return Err(Error::Cancelled);
            }
        }
        let (tell, told) = channel::<()>();
        let link = match self.open_link_after(cfg, Some(told)) {
            Ok(link) => link,
            Err(e) => {
                log::warn!(target: "mavcraft::link", "could not open {}: {e}", cfg.to_url());
                let late = self.inner.link_gen.load(Ordering::SeqCst) != gen;
                return Err(if late { Error::Cancelled } else { e });
            }
        };
        let url = link.url.clone();
        {
            let mut first = self.inner.link.lock().unwrap();
            self.still_wanted(&link, gen)?;
            *first = Some(link);
        }
        self.op_link(&url, true);
        self.emit(CoreEvent::LinkOpened { url });
        drop(tell);
        Ok(())
    }

    pub fn disconnect(&self) {
        let _closing = self.inner.closing.lock().unwrap();
        self.close_all();
    }

    /// `disconnect`, with `closing` held by the caller.
    fn close_all(&self) {
        // A log stream belongs to this link's vehicle: end it (and its file)
        // first, so a vehicle with the same id on the next link can't
        // continue it.
        self.remote_log_stop();
        // Stops every reconnect loop; the UI still needs to hear the link
        // closed. Extra links waiting to be reopened go with the rest.
        let mut closed = self.stop_extra_reconnects();
        self.events_reset();
        self.wifi_bridge_forget_all();
        let mut told = false;
        if let Some((url, _)) = self.inner.reconnecting.lock().unwrap().take() {
            self.emit(CoreEvent::LinkClosed { url, reason: None });
            told = true;
        }
        // Both at once: a link that opens now is either in here, or is told
        // that it came too late (`still_wanted`).
        let (link, extra) = {
            let mut first = self.inner.link.lock().unwrap();
            let mut extra = self.inner.extra_links.lock().unwrap();
            (first.take(), std::mem::take(&mut *extra))
        };
        for l in extra {
            l.halt();
            join_bounded(l.threads);
            self.op_link(&l.url, false);
            closed.push(l.url);
        }
        if let Some(link) = link {
            closed.push(link.url.clone());
            link.halt();
            self.stop_replay();
            // Wake any running transaction so it gives up the link.
            self.inner.subs.lock().unwrap().clear();
            // The reader may block in a read for up to its timeout.
            join_bounded(link.threads);
            self.close_log(&link.url, true);
            self.emit(CoreEvent::LinkClosed {
                url: link.url,
                reason: None,
            });
            told = true;
        }
        // The first link was closed before, while the others were being reopened.
        if let (false, Some(url)) = (told, closed.first()) {
            self.emit(CoreEvent::LinkClosed {
                url: url.clone(),
                reason: None,
            });
        }
        self.inner.target_sys.store(0, Ordering::SeqCst);
        self.inner.fleet.lock().unwrap().reset();
        // A closed simulator link keeps no pin: a later link at the same
        // address may be anything. Only now that its vehicles are gone, or
        // they would be listed as real ones while the link closes.
        for url in closed {
            self.pin_link(&url, None);
            self.unmark_sim_link(&url);
        }
        // Also when no link was installed (closed while reconnecting): the
        // next vehicle may reuse these ids.
        self.forget_logged_vehicles();
        // No vehicle any more: telemetry goes back to empty, or the UI keeps
        // drawing the last one (its HUD, map icon) after a Disconnect or a
        // stopped simulator.
        self.inner.active_gen.fetch_add(1, Ordering::SeqCst);
        *self.inner.state.lock().unwrap() = VehicleState::new();
        // The next vehicle may reuse this one's system id: forget its packs.
        *self.inner.battery.lock().unwrap() = Default::default();
    }

    /// The link to the active vehicle (the one it was heard on), else the first link.
    fn conn(&self) -> Result<Arc<Connection>, Error> {
        let sys = self.inner.target_sys.load(Ordering::SeqCst);
        if sys != 0 {
            if let Some(c) = self.inner.fleet.lock().unwrap().conn_of(sys) {
                return Ok(c);
            }
        }
        self.inner
            .link
            .lock()
            .unwrap()
            .as_ref()
            .map(|l| l.conn.clone().ok_or(Error::Replaying))
            .unwrap_or(Err(Error::NotConnected))
    }

    fn reader_loop(&self, src: LinkRef, stop: Arc<AtomicBool>) {
        let mut errors = 0u32;
        let conn = src.conn.clone();
        while !stop.load(Ordering::SeqCst) {
            let got = conn.recv_raw();
            // Closed while the read waited (see `link::Waker`): drop what
            // came in, so a closed link can't bring its vehicle back.
            if stop.load(Ordering::SeqCst) {
                break;
            }
            for raw in conn.take_unread() {
                self.forward_rx(&raw, &src);
                self.log_unread(&raw, &src);
                self.on_unread(&raw, &src);
            }
            match got {
                Ok(raw) => {
                    errors = 0;
                    self.hl_count_rx(&src, logs::raw_bytes(&raw).len());
                    self.forward_rx(&raw, &src);
                    self.transponder_on_raw(&raw);
                    self.remote_id_on_raw(&raw);
                    self.remote_log_on_raw(&raw);
                    if let Some((hdr, msg)) = self.log_rx(&raw, &src) {
                        let describes =
                            Self::describes_vehicle(raw.message_id()).then(|| msg.clone());
                        self.on_message(hdr, msg, Some(&src));
                        if let Some(msg) = describes {
                            self.log_remember(&raw, &msg, &src);
                        }
                    } else {
                        self.on_unread(&raw, &src);
                    }
                }
                Err(e) => {
                    use mavlink::error::MessageReadError;
                    let timeout_like = match &e {
                        MessageReadError::Io(io) => matches!(
                            io.kind(),
                            std::io::ErrorKind::WouldBlock
                                | std::io::ErrorKind::TimedOut
                                | std::io::ErrorKind::Interrupted
                        ),
                        _ => true, // parse errors: skip the frame
                    };
                    if !timeout_like {
                        errors += 1;
                        if errors > 50 {
                            log::warn!(target: "mavcraft::link", "{} read failing: {e}", src.url);
                            self.hl_link_closed(&conn);
                            conn.reader_ended();
                            self.reader_failed(src.id, e.to_string());
                            return;
                        }
                        thread::sleep(Duration::from_millis(20));
                    }
                }
            }
        }
        self.hl_link_closed(&conn);
        conn.reader_ended();
    }

    /// A reader gave up on its link: drop the link without joining ourselves.
    /// A link that can be reopened (TCP, serial) is, in the background, with
    /// its vehicles kept (they show as lost meanwhile): a drone rebooting
    /// closes its TCP or USB link, and must come back on it, also when it is
    /// not the first or only link.
    fn reader_failed(&self, id: u32, reason: String) {
        self.link_failed(id, reason, LinkConfig::can_reconnect);
    }

    /// `reader_failed`, reopening the link only if `reopens` says so.
    fn link_failed(&self, id: u32, reason: String, reopens: fn(&LinkConfig) -> bool) {
        let primary = self.inner.link.lock().unwrap().as_ref().map(|l| l.id) == Some(id);
        if primary {
            let Some(l) = self.take_first_link() else {
                return;
            };
            if self.is_connected() {
                // Other links stay up: the next one is the first link now.
                self.extra_failed(l, reason, reopens);
                return;
            }
            let cfg = LinkConfig::parse(&l.url).ok().filter(reopens);
            if let Some(cfg) = cfg {
                // Keep the vehicle, parameters and mission: only the
                // transport went away. Reopen it in the background.
                l.halt();
                self.close_log(&l.url, false);
                if self.is_reconnecting() {
                    // The one that was first before it is still being reopened.
                    self.start_extra_reconnect(cfg, &l, reason);
                } else {
                    self.start_reconnect(cfg, l.id, l.url.clone(), reason);
                }
            } else if self.has_links() {
                // The links being reopened stay, with their vehicles.
                self.close_link(l, Some(reason), true);
                self.end_log(false);
            } else {
                l.halt();
                self.close_log(&l.url, true);
                self.inner.fleet.lock().unwrap().reset();
                self.inner.target_sys.store(0, Ordering::SeqCst);
                self.emit(CoreEvent::LinkClosed {
                    url: l.url,
                    reason: Some(reason),
                });
            }
        } else {
            let link = {
                let mut extra = self.inner.extra_links.lock().unwrap();
                extra
                    .iter()
                    .position(|l| l.id == id)
                    .map(|i| extra.remove(i))
            };
            if let Some(l) = link {
                self.extra_failed(l, reason, reopens);
            }
        }
    }

    /// The app was frozen in the background for a while (iPhone and iPad) and
    /// its sockets were taken away, which a link only notices late or, when it
    /// just listens, never. Reopen every link that can be, vehicles kept.
    pub fn resumed(&self) {
        let ids: Vec<u32> = {
            let first = self.inner.link.lock().unwrap();
            let extra = self.inner.extra_links.lock().unwrap();
            first
                .iter()
                .chain(extra.iter())
                .filter(|l| l.conn.is_some())
                .filter(|l| LinkConfig::parse(&l.url).is_ok_and(|c| c.reopens_after_freeze()))
                .map(|l| l.id)
                .collect()
        };
        crate::uavlink::network_changed();
        for id in ids {
            self.link_failed(
                id,
                "the app was in the background".into(),
                LinkConfig::reopens_after_freeze,
            );
        }
    }

    /// A link that is not (or no longer) the first one failed: reopen it in
    /// the background as an extra link if it can be, else close it.
    fn extra_failed(&self, link: ActiveLink, reason: String, reopens: fn(&LinkConfig) -> bool) {
        let cfg = LinkConfig::parse(&link.url).ok().filter(reopens);
        let Some(cfg) = cfg else {
            self.close_link(link, Some(reason), true);
            return;
        };
        link.halt();
        self.op_link(&link.url, false);
        self.start_extra_reconnect(cfg, &link, reason);
    }

    /// Bump `link_gen` (every reconnect loop stops) and forget the extra
    /// links waiting to be reopened. Returns them: their pins and simulator
    /// marks go once their vehicles have left.
    /// Done under the waiting list's lock, so a reader failing at the same
    /// moment can't register a reopen after it (`start_extra_reconnect`).
    #[must_use]
    fn stop_extra_reconnects(&self) -> Vec<String> {
        let mut waiting = self.inner.reconnecting_extra.lock().unwrap();
        self.inner.link_gen.fetch_add(1, Ordering::SeqCst);
        std::mem::take(&mut *waiting).into_keys().collect()
    }

    /// Ask every vehicle heard on a reopened link for its telemetry again
    /// (a restarted autopilot is back to its default rates): full rates for
    /// the active vehicle, the fleet set for the others.
    fn request_streams_after_reopen(&self, link_id: u32) -> usize {
        let active = self.inner.target_sys.load(Ordering::SeqCst);
        let on_link: Vec<(u8, u8, Arc<Connection>)> = self
            .inner
            .fleet
            .lock()
            .unwrap()
            .vehicles
            .iter()
            .filter(|(_, e)| e.link_id == link_id)
            .map(|(s, e)| (*s, e.compid, e.conn.clone()))
            .collect();
        for (sys, comp, conn) in &on_link {
            self.request_streams_on(conn, *sys, *comp, *sys == active);
        }
        on_link.len()
    }

    /// Stop reopening an extra link. The failed link's id, if it was being reopened.
    fn cancel_extra_reconnect(&self, url: &str) -> Option<u32> {
        let token = self.inner.reconnecting_extra.lock().unwrap().remove(url)?;
        // The token's low 32 bits are the failed link's id.
        Some(token as u32)
    }

    /// Reopen a failed extra link with backoff (0.5 s growing to 3 s) until it
    /// opens, the user removes it, or every link is closed.
    fn start_extra_reconnect(&self, cfg: LinkConfig, link: &ActiveLink, reason: String) {
        let (old_id, url, gen) = (link.id, link.url.clone(), link.gen);
        let token = (self.inner.reconnect_seq.fetch_add(1, Ordering::SeqCst) << 32) | old_id as u64;
        {
            // A connect or disconnect since this link opened: it is not
            // the user's link any more, don't bring it back.
            let mut waiting = self.inner.reconnecting_extra.lock().unwrap();
            if self.inner.link_gen.load(Ordering::SeqCst) != gen {
                return;
            }
            waiting.insert(url.clone(), token);
        }
        let me = self.clone();
        let spawned = thread::Builder::new()
            .name("link-reconnect".into())
            .spawn(move || {
                let still = |me: &Gcs| {
                    me.inner.link_gen.load(Ordering::SeqCst) == gen
                        && me.inner.reconnecting_extra.lock().unwrap().get(&url) == Some(&token)
                };
                let mut delay = Duration::from_millis(500);
                for attempt in 1u32.. {
                    if !still(&me) {
                        return;
                    }
                    me.emit(CoreEvent::LinkReconnecting {
                        url: url.clone(),
                        reason: reason.clone(),
                        attempt,
                    });
                    thread::sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(3));
                    if !still(&me) {
                        return;
                    }
                    let Some(link) = me.reopen_link(&cfg) else {
                        continue;
                    };
                    // Install it unless the user removed it or closed every
                    // link while it opened (checked under the lists' locks).
                    let mut first = me.inner.link.lock().unwrap();
                    let mut extra = me.inner.extra_links.lock().unwrap();
                    let mut waiting = me.inner.reconnecting_extra.lock().unwrap();
                    if me.inner.link_gen.load(Ordering::SeqCst) != gen
                        || waiting.get(&url) != Some(&token)
                    {
                        drop((waiting, extra, first));
                        link.halt();
                        return;
                    }
                    waiting.remove(&url);
                    drop(waiting);
                    let id = link.id;
                    if let Some(conn) = &link.conn {
                        me.inner.fleet.lock().unwrap().rebind_link(old_id, id, conn);
                    }
                    // Every link failed and this one is back first: it is
                    // the first link now (one still being reopened joins
                    // it as an extra link, see `start_reconnect`).
                    if first.is_none() {
                        *first = Some(link);
                    } else {
                        extra.push(link);
                    }
                    drop((extra, first));
                    me.op_link(&url, true);
                    me.emit(CoreEvent::LinkRestored { url: url.clone() });
                    me.request_streams_after_reopen(id);
                    return;
                }
            });
        if let Err(e) = spawned {
            log::error!("could not start the reconnect thread: {e}");
        }
    }

    /// Reopen the first link with backoff (0.5 s growing to 3 s) until it
    /// opens or the user connects elsewhere or disconnects.
    fn start_reconnect(&self, cfg: LinkConfig, old_id: u32, url: String, reason: String) {
        let gen = self.inner.link_gen.load(Ordering::SeqCst);
        *self.inner.reconnecting.lock().unwrap() = Some((url.clone(), old_id));
        let me = self.clone();
        let spawned = thread::Builder::new()
            .name("link-reconnect".into())
            .spawn(move || {
                // Stops on a connect or disconnect, or once the user removed it.
                let still = |me: &Gcs| {
                    me.inner.link_gen.load(Ordering::SeqCst) == gen
                        && me.inner.reconnecting.lock().unwrap().as_ref().map(|r| &r.0)
                            == Some(&url)
                };
                let mut delay = Duration::from_millis(500);
                for attempt in 1u32.. {
                    if !still(&me) {
                        return;
                    }
                    me.emit(CoreEvent::LinkReconnecting {
                        url: url.clone(),
                        reason: reason.clone(),
                        attempt,
                    });
                    thread::sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(3));
                    if !still(&me) {
                        return;
                    }
                    let Some(link) = me.reopen_link(&cfg) else {
                        continue;
                    };
                    // Install it unless the user moved on while it opened.
                    let mut slot = me.inner.link.lock().unwrap();
                    {
                        let mut r = me.inner.reconnecting.lock().unwrap();
                        if me.inner.link_gen.load(Ordering::SeqCst) != gen
                            || r.as_ref().map(|r| &r.0) != Some(&url)
                        {
                            drop((r, slot));
                            link.halt();
                            return;
                        }
                        r.take();
                    }
                    let id = link.id;
                    if let Some(conn) = &link.conn {
                        me.inner.fleet.lock().unwrap().rebind_link(old_id, id, conn);
                    }
                    // An extra link that came back first took the first
                    // place (`start_extra_reconnect`): this one joins it.
                    if slot.is_some() {
                        me.inner.extra_links.lock().unwrap().push(link);
                    } else {
                        *slot = Some(link);
                    }
                    drop(slot);
                    me.op_link(&url, true);
                    me.emit(CoreEvent::LinkRestored { url: url.clone() });
                    // Streams were requested on the old link; ask again.
                    if me.request_streams_after_reopen(id) == 0 {
                        me.request_streams();
                    }
                    return;
                }
            });
        if let Err(e) = spawned {
            log::error!("could not start the reconnect thread: {e}");
        }
    }

    /// The first link is being reopened after it failed.
    pub fn is_reconnecting(&self) -> bool {
        self.inner.reconnecting.lock().unwrap().is_some()
    }

    /// A frame arrived that can't be decoded: a message we don't have, or a
    /// value in it we don't know. It has a sequence number all the same, and
    /// without it the frame would count as a lost packet.
    fn on_unread(&self, raw: &mavlink::MAVLinkMessageRaw, src: &LinkRef) {
        let (sysid, compid) = (raw.system_id() as u8, raw.component_id());
        self.fleet_on_unread(sysid, compid, raw.sequence(), src);
        if self.inner.fleet.lock().unwrap().heard_on(sysid, src.id) {
            let mut state = self.inner.state.lock().unwrap();
            if self.inner.target_sys.load(Ordering::SeqCst) == sysid
                && state.telemetry.compid == compid
            {
                state.count_unread(raw.sequence());
            }
        }
    }

    pub(crate) fn on_message(&self, hdr: MavHeader, msg: MavMessage, src: Option<&LinkRef>) {
        let sysid = hdr.system_id as u8;
        self.inner.tap.rx(
            src.map(|s| (&*s.conn, s.url.as_str())),
            sysid,
            hdr.component_id,
            &msg,
        );
        // On a high latency link it stands in for the heartbeat and telemetry.
        if let (MavMessage::HIGH_LATENCY2(h), Some(src)) = (&msg, src) {
            if self.high_latency_on_message(&hdr, h, src) {
                return;
            }
        }
        // ADS-B traffic counts from any system and component: the autopilot,
        // or a receiver with its own MAVLink id (e.g. a uAvionix ping).
        match &msg {
            MavMessage::ADSB_VEHICLE(a) => {
                self.inner
                    .traffic
                    .lock()
                    .unwrap()
                    .apply_mavlink(a, Instant::now());
            }
            MavMessage::COLLISION(c) => {
                self.inner
                    .traffic
                    .lock()
                    .unwrap()
                    .apply_collision(c, Instant::now());
            }
            MavMessage::RADIO_STATUS(r) => {
                let url = src.map(|s| s.url.clone()).unwrap_or_default();
                let report = crate::sik::LinkReport {
                    rssi: r.rssi,
                    remrssi: r.remrssi,
                    noise: r.noise,
                    remnoise: r.remnoise,
                    packets: 0,
                    rxerrors: r.rxerrors as u32,
                    fixed: r.fixed as u32,
                    txbuf: Some(r.txbuf),
                    temperature: None,
                };
                self.inner
                    .radio
                    .lock()
                    .unwrap()
                    .insert(url, (Instant::now(), report));
                // The active vehicle's link: show it with its telemetry too.
                let target = self.inner.target_sys.load(Ordering::SeqCst);
                let on_active_link = match src {
                    Some(src) => {
                        let own = self.inner.fleet.lock().unwrap().link_of(target);
                        target != 0 && own.is_none_or(|id| id == src.id)
                    }
                    None => target != 0,
                };
                if on_active_link {
                    let mut st = self.inner.state.lock().unwrap();
                    st.telemetry.rssi = r.rssi;
                    st.telemetry.remrssi = r.remrssi;
                }
            }
            _ => {}
        }
        if let Some(src) = src {
            self.terrain_on_message(&hdr, &msg, src);
            self.fleet_on_message(&hdr, &msg, src);
            self.tracker_on_message(&hdr, &msg, src);
        }
        let target = self.inner.target_sys.load(Ordering::SeqCst);
        if target == 0 {
            if let MavMessage::HEARTBEAT(h) = &msg {
                let is_vehicle = autopilot::is_vehicle_heartbeat(h.autopilot, h.mavtype)
                    && sysid != our_sysid()
                    // Live links: only paired vehicles become active.
                    && (src.is_none() || self.inner.fleet.lock().unwrap().is_tracked(sysid));
                // One reader per link: only the first to claim the empty
                // slot sets the vehicle up.
                if is_vehicle
                    && self
                        .inner
                        .target_sys
                        .compare_exchange(0, sysid, Ordering::SeqCst, Ordering::SeqCst)
                        .is_ok()
                {
                    self.inner
                        .target_comp
                        .store(hdr.component_id, Ordering::SeqCst);
                    let fw = Firmware::from_autopilot(h.autopilot);
                    let class = VehicleClass::from_mav_type(h.mavtype);
                    self.inner.params.lock().unwrap().firmware = fw;
                    self.emit(CoreEvent::VehicleFound {
                        sysid,
                        compid: hdr.component_id,
                        firmware: fw,
                        class,
                    });
                    if !self.is_replaying() {
                        // Bound to this vehicle: after a switch to another one
                        // its setup must not run on that one (a second full
                        // parameter download right after the first).
                        let me = self.for_vehicle(Some(sysid));
                        thread::spawn(move || me.on_vehicle_found());
                    }
                }
            }
            // Another reader may have claimed it for another vehicle.
            if self.inner.target_sys.load(Ordering::SeqCst) != sysid {
                return;
            }
        } else if sysid != target {
            return;
        }
        // The same id heard on another link is a different (unpaired)
        // vehicle, unless it is the vehicle's high latency link taking over.
        if let Some(src) = src {
            if !self.inner.fleet.lock().unwrap().heard_on(sysid, src.id) {
                return;
            }
        }
        // Gimbals and cameras: from any component of the vehicle.
        self.payload_on_message(&hdr, &msg);
        // Proximity: from the autopilot or a companion computer.
        self.proximity_on_message(&hdr, &msg);
        // Batteries: from the autopilot or a smart battery of its own.
        self.battery_on_message(&hdr, &msg);
        // WiFi modules: their own component.
        self.wifi_bridge_on_message(&hdr, &msg);
        // Only the autopilot component drives the state (ignore cameras, gimbals...).
        if hdr.component_id != self.inner.target_comp.load(Ordering::SeqCst) {
            match msg {
                MavMessage::STATUSTEXT(_) => {}
                // A gimbal reporting from its own component: the sub's
                // camera tilt (HUD arc, Dive card) comes from it.
                MavMessage::GIMBAL_DEVICE_ATTITUDE_STATUS(_) | MavMessage::MOUNT_STATUS(_) => {
                    let mut state = self.inner.state.lock().unwrap();
                    if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
                        state.apply_gimbal(&msg);
                    }
                    return;
                }
                // A companion computer's named values: kept with the
                // vehicle's, without touching its state or link health.
                MavMessage::NAMED_VALUE_FLOAT(_) | MavMessage::NAMED_VALUE_INT(_) => {
                    if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
                        self.inner.state.lock().unwrap().latest.insert(&msg);
                    }
                    return;
                }
                // Camera components announce their streams, and answer the
                // commands sent to them; pass these to waiters only.
                // Their file servers answer too (camera definition files).
                MavMessage::VIDEO_STREAM_INFORMATION(_)
                | MavMessage::COMMAND_ACK(_)
                | MavMessage::FILE_TRANSFER_PROTOCOL(_) => {
                    let mut subs = self.inner.subs.lock().unwrap();
                    if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
                        subs.retain(|s| s.send(msg.clone()).is_ok());
                    }
                    return;
                }
                _ => return,
            }
        }
        // Another kind of vehicle behind the same id: a copter swapped for a
        // plane on the same radio (both at the default SYSID 1), or a board
        // reflashed with other firmware. Its parameters are not the old
        // ones: drop them and set the vehicle up again, as for a new one.
        if let MavMessage::HEARTBEAT(h) = &msg {
            if !self.is_replaying() && self.reset_if_vehicle_changed(sysid, h) {
                self.forget_logged_vehicle(sysid);
                let fw = Firmware::from_autopilot(h.autopilot);
                let class = VehicleClass::from_mav_type(h.mavtype);
                log::info!("vehicle {sysid} is now {fw:?} {class:?}: reloading its parameters");
                self.inner.active_lost.store(false, Ordering::SeqCst);
                self.emit(CoreEvent::ParamsLoaded { sysid, count: 0 });
                self.emit(CoreEvent::VehicleFound {
                    sysid,
                    compid: hdr.component_id,
                    firmware: fw,
                    class,
                });
                let me = self.for_vehicle(Some(sysid));
                thread::spawn(move || me.on_vehicle_found());
            }
        }
        if self.inner.active_lost.swap(false, Ordering::SeqCst) {
            let fw = self.inner.params.lock().unwrap().firmware;
            let class = self
                .inner
                .state
                .lock()
                .unwrap()
                .telemetry
                .class
                .unwrap_or(VehicleClass::Other);
            self.emit(CoreEvent::VehicleFound {
                sysid,
                compid: hdr.component_id,
                firmware: fw,
                class,
            });
            // The link went while its parameters were loading: nothing else
            // would load them once that download gave up.
            if !self.is_replaying() && !self.firmware().is_msp() && self.params_incomplete(sysid) {
                let me = self.for_vehicle(Some(sysid));
                thread::spawn(move || me.load_missing_params(sysid));
            }
        }
        if matches!(msg, MavMessage::ATTITUDE(_)) {
            self.inner.attitude_count.fetch_add(1, Ordering::Relaxed);
        }
        // Restarted faster than the link-lost timeout (a reboot from Setup
        // takes ArduPilot SITL about a second): it is never lost, so nothing
        // else would notice. Parameters a feature adds only after a reboot
        // (BATT2_* once BATT2_MONITOR is set) would never show, and the
        // cached ones may be stale: set it up again as when it was found.
        let boot = match self.is_replaying() {
            true => BootSeen::Same,
            false => self.boot_seen(sysid, &msg),
        };
        if boot != BootSeen::Same {
            log::info!("vehicle {sysid} restarted: reloading its parameters");
            self.emit(CoreEvent::VehicleRestarted { sysid });
            // What was under way with it (a parameter download, a takeoff
            // sequence) was for the vehicle before the restart: cancel it, and
            // start the list afresh rather than join a download whose names
            // and indices are the old boot's.
            {
                let mut store = self.inner.params.lock().unwrap();
                if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
                    self.inner.active_gen.fetch_add(1, Ordering::SeqCst);
                    let fw = store.firmware;
                    *store = ParamStore::default();
                    store.firmware = fw;
                }
            }
            self.inner.payload.lock().unwrap().restarted(sysid);
            // Bound to this vehicle: a switch to another one meanwhile stops it.
            let me = self.for_vehicle(Some(sysid));
            thread::spawn(move || me.on_vehicle_found());
        }
        // set_active swaps the state, parameters and target while holding
        // these locks, so checking the target under each lock keeps a
        // message from the old vehicle out of the new vehicle's stores.
        let (cut, status, before, armed, firmware) = {
            let mut state = self.inner.state.lock().unwrap();
            if self.inner.target_sys.load(Ordering::SeqCst) != sysid {
                return;
            }
            let before = matches!(msg, MavMessage::HEARTBEAT(_))
                .then(|| (state.telemetry.mode.clone(), state.telemetry.armed));
            state.telemetry.sysid = sysid;
            state.telemetry.compid = self.inner.target_comp.load(Ordering::SeqCst);
            let cut = state.take_cut_texts();
            // A companion computer's text: its packets are numbered on their own.
            let own = hdr.component_id == state.telemetry.compid;
            (
                cut,
                if own {
                    state.apply(hdr.sequence, &msg)
                } else {
                    state.apply_uncounted(&msg)
                },
                before,
                state.telemetry.armed,
                state.telemetry.firmware,
            )
        };
        self.flight_on_message(sysid, &msg, firmware);
        if let Some(before) = before {
            self.op_mode_change(before);
            self.log_armed(sysid, armed);
        }
        for st in cut.into_iter().chain(status) {
            self.emit(CoreEvent::StatusText(st));
        }
        self.calibration_event(&msg);
        self.events_on_message(&hdr, &msg);
        self.px4_cal_event(&msg);
        if let MavMessage::PARAM_VALUE(p) = &msg {
            // Unsolicited changes (another GCS, RC tuning) keep the cache fresh.
            let mut store = self.inner.params.lock().unwrap();
            if self.inner.target_sys.load(Ordering::SeqCst) != sysid {
                return;
            }
            if let Some((name, value)) = store.apply(p) {
                if !store.downloading {
                    drop(store);
                    self.emit(CoreEvent::ParamChanged { name, value });
                }
            }
        }
        let mut subs = self.inner.subs.lock().unwrap();
        if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
            subs.retain(|s| s.send(msg.clone()).is_ok());
        }
    }

    fn heartbeat_loop(&self, conn: Arc<Connection>, stop: Arc<AtomicBool>) {
        let hb = MavMessage::HEARTBEAT(HEARTBEAT_DATA {
            custom_mode: 0,
            mavtype: MavType::MAV_TYPE_GCS,
            autopilot: MavAutopilot::MAV_AUTOPILOT_INVALID,
            base_mode: MavModeFlag::empty(),
            system_status: MavState::MAV_STATE_ACTIVE,
            mavlink_version: 3,
        });
        let mut tick = 0u32;
        while !stop.load(Ordering::SeqCst) {
            if tick % 10 == 0 && EMIT_HEARTBEAT.load(Ordering::Relaxed) {
                let _ = self.tx(&conn, &hb);
            }
            tick += 1;
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// A long message whose last part is lost, and nothing after it: show what came.
    fn show_cut_texts(&self) {
        // A log has its own clock: there, the next message shows it.
        if self.is_replaying() {
            return;
        }
        let cut = self.inner.state.lock().unwrap().take_cut_texts();
        for st in cut {
            self.emit(CoreEvent::StatusText(st));
        }
    }

    /// Stream watchdog for the active vehicle: the HUD needs attitude at
    /// display-ish rates. If the vehicle sends less than 10 Hz (request lost,
    /// vehicle rebooted, another GCS lowered the rates), ask again. Backs off.
    fn stream_watchdog(&self, tick: u32, retries: &mut u32) {
        if tick % 30 != 29 || self.is_replaying() || !self.is_connected() {
            return;
        }
        let n = self.inner.attitude_count.swap(0, Ordering::Relaxed);
        // The user chose the vehicle's own rates, or slow ones: don't fight them.
        let r = crate::rates::current();
        let want = match r.mode {
            crate::rates::RateMode::Vehicle => return,
            crate::rates::RateMode::Auto => 30,
            crate::rates::RateMode::Custom => (r.attitude * 3.0 * 0.6) as u32,
        };
        let found = self.inner.target_sys.load(Ordering::SeqCst) != 0;
        let every = if *retries < 10 { 30 } else { 300 };
        if found && want > 0 && n < want && tick % every == 29 {
            *retries += 1;
            log::info!(
                "attitude at {:.1} Hz, re-requesting streams",
                n as f32 / 3.0
            );
            self.request_streams();
        } else if n >= want {
            *retries = 0;
        }
    }

    /// True when the active vehicle's clock (`time_boot_ms` of ATTITUDE or
    /// SYSTEM_TIME) went back: it restarted (see `BootTrack::step`).
    pub(crate) fn boot_seen(&self, sysid: u8, msg: &MavMessage) -> BootSeen {
        let ms = match msg {
            MavMessage::ATTITUDE(a) => a.time_boot_ms,
            MavMessage::SYSTEM_TIME(t) => t.time_boot_ms,
            _ => return BootSeen::Same,
        };
        self.inner
            .boot
            .lock()
            .unwrap()
            .step(sysid, ms, Instant::now())
    }

    /// The active vehicle's link is lost: tell the UI once until it is heard again.
    pub(crate) fn report_active_lost(&self) {
        let sys = self.inner.target_sys.load(Ordering::SeqCst);
        if sys != 0 && !self.inner.active_lost.swap(true, Ordering::SeqCst) {
            self.emit(CoreEvent::VehicleLost {
                sysid: sys,
                gone: false,
            });
        }
    }

    /// True when the active vehicle's HEARTBEAT names another vehicle type
    /// (class) or autopilot than the one its state and parameters are for,
    /// and then drops its parameters (the store keeps the new firmware),
    /// messages and telemetry.
    /// Checked and reset under the parameter and state locks, in that
    /// order, as `set_active` swaps them: a switch to another vehicle in
    /// between is seen here (target changed) and its store left alone.
    /// Unknown before its first HEARTBEAT; MSP boards (generic autopilot)
    /// and non-ArduPilot/PX4 autopilots are left alone.
    fn reset_if_vehicle_changed(
        &self,
        sysid: u8,
        h: &mavlink::dialects::ardupilotmega::HEARTBEAT_DATA,
    ) -> bool {
        let mut p = self.inner.params.lock().unwrap();
        let mut state = self.inner.state.lock().unwrap();
        if self.inner.target_sys.load(Ordering::SeqCst) != sysid {
            return false;
        }
        let Some(was) = state.telemetry.class else {
            return false;
        };
        let class = VehicleClass::from_mav_type(h.mavtype);
        let fw = Firmware::from_autopilot(h.autopilot);
        let known = |f: Firmware| matches!(f, Firmware::ArduPilot | Firmware::Px4);
        let changed = (class != was && class != VehicleClass::Other && was != VehicleClass::Other)
            || (known(fw) && known(p.firmware) && fw != p.firmware);
        if changed {
            *p = ParamStore::default();
            p.firmware = fw;
            // Its messages and telemetry are the old vehicle's too.
            state.forget_vehicle();
        }
        drop(state);
        drop(p);
        if changed {
            // And so are PX4's health report and event metadata.
            self.events_reset();
        }
        changed
    }

    /// Whether this is the active vehicle and it has parameters that didn't
    /// arrive (yet).
    fn params_incomplete(&self, sysid: u8) -> bool {
        let store = self.inner.params.lock().unwrap();
        self.inner.target_sys.load(Ordering::SeqCst) == sysid
            && (store.total == 0 || store.len() < store.total)
    }

    /// The vehicle is back: a download still running may go on, or give up
    /// although the link works again. Load the list if it did.
    fn load_missing_params(&self, sysid: u8) {
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let _ = self.wait_param_download(gen);
        if self.inner.active_gen.load(Ordering::SeqCst) == gen && self.params_incomplete(sysid) {
            log::info!("vehicle {sysid} is back: loading its parameters");
            self.on_vehicle_found();
        }
    }

    pub(crate) fn on_vehicle_found(&self) {
        // Over a satellite link: no streams or downloads (see `high_latency`).
        if self.on_high_latency() {
            return;
        }
        self.request_streams();
        let _ = self.command_long(
            MavCmd::MAV_CMD_REQUEST_MESSAGE,
            [242.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
        self.wifi_bridge_probe();
        if let Err(e) = self.fetch_params() {
            log::warn!("parameter download failed: {e}");
            return;
        }
        // Firmware defaults for "reset to default"; optional, so failures are quiet.
        if self.firmware() == Firmware::ArduPilot {
            if let Err(e) = self.fetch_param_defaults() {
                log::info!("no parameter defaults over MAVFTP: {e}");
            }
        }
    }

    /// Set the telemetry rates for the active vehicle and ask for them now.
    pub fn set_stream_rates(&self, r: crate::rates::StreamRates) {
        crate::rates::set(r);
        if self.is_connected()
            && self.inner.target_sys.load(Ordering::SeqCst) != 0
            && !self.is_replaying()
        {
            self.request_streams();
        }
    }

    /// Ask for the telemetry the UI needs at sensible rates.
    pub(crate) fn request_streams(&self) {
        let (sys, comp) = self.target();
        let Ok(conn) = self.conn() else { return };
        self.request_streams_on(&conn, sys, comp, true);
    }

    /// Every message the tuning graph shows (plus ATTITUDE and PID_TUNING)
    /// at `hz` while it is open, so the trace is smooth; `None` puts the
    /// normal rates back. ArduPilot only sends PID_TUNING for the axes in
    /// GCS_PID_MASK. Each answer is logged, so a vehicle that ignores the
    /// request shows up in the app log.
    pub fn scope_rates(&self, keys: &[String], hz: Option<f32>) {
        // Forget the last request first, so a graph closed while the link
        // is down isn't re-applied on the next link.
        let (previous, _) = std::mem::take(&mut *self.inner.scope_ids.lock().unwrap());
        if self.is_replaying() {
            return;
        }
        let (sys, comp) = self.target();
        let Ok(conn) = self.conn() else { return };
        if sys == 0 {
            return;
        }
        let interval = move |id: u32, us: f32| {
            MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: id as f32,
                param2: us,
                param3: 0.0,
                param4: 0.0,
                param5: 0.0,
                param6: 0.0,
                param7: 0.0,
                command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                target_system: sys,
                target_component: comp,
                confirmation: 0,
            })
        };
        match hz.filter(|h| *h > 0.0) {
            Some(hz) => {
                let hz = hz.min(200.0);
                let ids = scope_message_ids(keys);
                // A message no longer graphed goes back to its own rate.
                for &id in previous.iter().filter(|id| !ids.contains(id)) {
                    let _ = self.tx(&conn, &interval(id, 0.0));
                }
                *self.inner.scope_ids.lock().unwrap() = (ids.clone(), hz);
                // Ask one message at a time off this thread, each after the
                // last one's answer, so every logged answer is its own.
                let gcs = self.clone();
                std::thread::spawn(move || {
                    // Let answers to the resets above arrive first.
                    std::thread::sleep(Duration::from_millis(300));
                    for id in ids {
                        let sub = gcs.subscribe();
                        let _ = gcs.tx(&conn, &interval(id, 1_000_000.0 / hz));
                        log_interval_ack(&sub, id, hz);
                    }
                });
            }
            None => {
                // 0 is the vehicle's own default rate; the normal plan below
                // then sets the ones it manages (ATTITUDE, VIBRATION...).
                for id in previous {
                    let _ = self.tx(&conn, &interval(id, 0.0));
                }
                let _ = self.tx(&conn, &interval(194, 0.0));
                self.request_streams_on(&conn, sys, comp, true);
            }
        }
    }

    /// Full rates for the active vehicle; low rates (position a few times a
    /// second, status once a second) for the rest of the fleet, which keeps
    /// 4G links and the UI light.
    pub(crate) fn request_streams_on(&self, conn: &Connection, sys: u8, comp: u8, full: bool) {
        let plan = crate::rates::plan(full, &crate::rates::current());
        let rates = &plan.intervals;
        // Legacy streams first (ArduPilot honours these; PX4 ignores them).
        // ArduPilot resets every message of a stream to the stream's rate when
        // a REQUEST_DATA_STREAM arrives, so sent after the per-message
        // intervals they undid them (GLOBAL_POSITION_INT fell from 20 to 10 Hz,
        // servo outputs from 5 to 2 Hz). The intervals below now win.
        let legacy = plan.legacy;
        for (stream, rate) in legacy {
            let _ = self.tx(
                conn,
                &MavMessage::REQUEST_DATA_STREAM(REQUEST_DATA_STREAM_DATA {
                    req_message_rate: rate,
                    target_system: sys,
                    target_component: comp,
                    req_stream_id: stream,
                    start_stop: (rate > 0) as u8,
                }),
            );
        }
        // Then per-message intervals (PX4 and ArduPilot 4.x). Fire and forget: the
        // watchdog asks again if the rates don't arrive. -1 turns a message off.
        for &(id, hz) in rates {
            let _ = self.tx(
                conn,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: id as f32,
                    param2: if hz > 0.0 { 1_000_000.0 / hz } else { -1.0 },
                    param3: 0.0,
                    param4: 0.0,
                    param5: 0.0,
                    param6: 0.0,
                    param7: 0.0,
                    command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                    target_system: sys,
                    target_component: comp,
                    confirmation: 0,
                }),
            );
        }
        // Relay states, for the relay buttons and the Outputs drawer. ArduPilot
        // sends them only when asked, whatever its own stream rates are.
        // The parameter store knows the firmware from the very first heartbeat,
        // before the telemetry does.
        let ardupilot = self.inner.params.lock().unwrap().firmware == Firmware::ArduPilot
            || self.firmware() == Firmware::ArduPilot;
        if full && ardupilot {
            let _ = self.tx(
                conn,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: crate::servo::RELAY_STATUS as f32,
                    param2: 1_000_000.0 / crate::servo::RELAY_STATUS_HZ,
                    command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                    target_system: sys,
                    target_component: comp,
                    ..Default::default()
                }),
            );
        }
        // While the tuning graph is open its messages keep the graph's rate,
        // also when the watchdog asks for the normal streams again.
        if full && sys == self.inner.target_sys.load(Ordering::SeqCst) {
            let (ids, hz) = self.inner.scope_ids.lock().unwrap().clone();
            for id in ids.into_iter().filter(|_| hz > 0.0) {
                let _ = self.tx(
                    conn,
                    &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                        param1: id as f32,
                        param2: 1_000_000.0 / hz,
                        param3: 0.0,
                        param4: 0.0,
                        param5: 0.0,
                        param6: 0.0,
                        param7: 0.0,
                        command: MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL,
                        target_system: sys,
                        target_component: comp,
                        confirmation: 0,
                    }),
                );
            }
        }
    }

    pub fn target(&self) -> (u8, u8) {
        (
            self.inner.target_sys.load(Ordering::SeqCst),
            self.inner.target_comp.load(Ordering::SeqCst),
        )
    }

    pub(crate) fn require_vehicle(&self) -> Result<(u8, u8), Error> {
        if self.is_replaying() {
            return Err(Error::Replaying);
        }
        self.check_expect()?;
        let t = self.target();
        if t.0 == 0 {
            Err(Error::NoVehicle)
        } else {
            Ok(t)
        }
    }

    pub(crate) fn subscribe(&self) -> Sub {
        let (tx, rx) = channel();
        self.inner.subs.lock().unwrap().push(tx);
        Sub(rx)
    }

    /// Send to the active vehicle. A message addressed to a vehicle that is
    /// no longer active (a transaction that outlived a switch) is refused,
    /// so it never goes out on the next vehicle's link.
    pub fn send(&self, msg: &MavMessage) -> Result<(), Error> {
        if self.view_only() && !crate::view_only::allows(msg) {
            return Err(Error::ViewOnly);
        }
        self.check_expect()?;
        let conn = self.conn()?;
        if let Some(t) = msg.target_system_id().filter(|&t| t != 0) {
            if t != self.inner.target_sys.load(Ordering::SeqCst) {
                return Err(Error::Cancelled);
            }
        }
        if !self.expect_allows(msg) {
            return Err(Error::WrongVehicle(self.expect.unwrap_or(0)));
        }
        let held = self.hl_holds(&conn, msg);
        self.tx(&conn, msg).map_err(crate::view_only::io_err)?;
        if held {
            // Kept off a high latency link: not sent.
            return Err(Error::HighLatency);
        }
        Ok(())
    }

    /// View only: from now on nothing that changes a vehicle leaves this GCS.
    pub fn set_view_only(&self, on: bool) {
        self.inner.view_only.store(on, Ordering::SeqCst);
        // Terrain answers go out on their own thread, past `tx`.
        self.inner.terrain.set_view_only(on);
    }

    pub fn view_only(&self) -> bool {
        self.inner.view_only.load(Ordering::SeqCst)
    }

    // ---------------------------------------------------------------- state

    pub(crate) fn with_latest<R>(
        &self,
        f: impl FnOnce(&crate::livefields::LatestMessages) -> R,
    ) -> R {
        f(&self.inner.state.lock().unwrap().latest)
    }

    pub fn telemetry(&self) -> Telemetry {
        let mut t = self.inner.state.lock().unwrap().snapshot();
        t.high_latency = self.on_high_latency();
        t.wifi_bridge = self.wifi_bridge_kind(t.sysid);
        self.patch_replay_telemetry(&mut t);
        t
    }

    /// Stream URIs the vehicle's cameras announce (MAVLink camera protocol).
    /// Asks every component for VIDEO_STREAM_INFORMATION and collects answers
    /// for `wait`.
    pub fn video_stream_uris(&self, wait: Duration) -> Vec<String> {
        let (sys, _) = self.target();
        if sys == 0 {
            return Vec::new();
        }
        let sub = self.subscribe();
        let Ok(conn) = self.conn() else {
            return Vec::new();
        };
        // target_component 0 = all components; 100 = the first camera.
        for comp in [0u8, 100] {
            let _ = self.tx(
                &conn,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: 269.0, // VIDEO_STREAM_INFORMATION
                    param2: 0.0,   // all streams
                    param3: 0.0,
                    param4: 0.0,
                    param5: 0.0,
                    param6: 0.0,
                    param7: 0.0,
                    command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
                    target_system: sys,
                    target_component: comp,
                    confirmation: 0,
                }),
            );
        }
        let end = Instant::now() + wait;
        let mut out = Vec::new();
        while let Some(left) = end.checked_duration_since(Instant::now()) {
            match sub.0.recv_timeout(left) {
                Ok(MavMessage::VIDEO_STREAM_INFORMATION(v)) => {
                    let uri = String::from_utf8_lossy(v.uri.as_ref())
                        .trim_end_matches('\0')
                        .trim()
                        .to_string();
                    if !uri.is_empty() && !out.contains(&uri) {
                        out.push(uri);
                    }
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        out
    }

    pub fn status_messages(&self) -> Vec<StatusText> {
        self.inner
            .state
            .lock()
            .unwrap()
            .messages
            .iter()
            .cloned()
            .collect()
    }

    /// `status_messages` with the age of each, for a window that shows them
    /// some time after they came.
    pub fn past_texts(&self) -> Vec<crate::state::PastText> {
        self.inner.state.lock().unwrap().past_texts()
    }

    // ---------------------------------------------------------------- ADS-B

    /// Connect to an SBS-1 (BaseStation) server such as dump1090 on port 30003,
    /// reconnecting on its own; `None` disconnects. Replaces any running client.
    pub fn adsb_sbs(&self, server: Option<(String, u16)>) {
        let mut slot = self.inner.sbs.lock().unwrap();
        // Stop the old client first (joins its thread) so it can't overwrite the status.
        slot.take();
        *self.inner.sbs_status.lock().unwrap() = Default::default();
        if let Some((host, port)) = server {
            *slot = Some(crate::adsb::SbsClient::start(
                host,
                port,
                self.inner.traffic.clone(),
                self.inner.sbs_status.clone(),
            ));
        }
    }

    /// Show made-up demo traffic around our vehicle, or around `fallback`
    /// (lat, lon, alt m MSL: e.g. the map centre) when the vehicle has no
    /// position. Refused while armed; `None` stops it and removes the demo
    /// aircraft. Demo aircraft are marked as such and never merge with real ones.
    pub fn adsb_demo(&self, fallback: Option<(f64, f64, f32)>) -> Result<(), Error> {
        let mut slot = self.inner.demo.lock().unwrap();
        slot.take();
        let Some(fallback) = fallback else {
            return Ok(());
        };
        let (armed, pos) = {
            let t = &self.inner.state.lock().unwrap().telemetry;
            (t.armed, t.has_position.then_some((t.lat, t.lon, t.alt_msl)))
        };
        if armed {
            return Err(Error::Rejected("demo traffic is off while armed".into()));
        }
        let (lat, lon, alt) = pos.unwrap_or(fallback);
        *slot = Some(crate::adsb::DemoFeed::start(
            lat,
            lon,
            alt,
            self.inner.traffic.clone(),
        ));
        Ok(())
    }

    pub fn adsb_demo_active(&self) -> bool {
        self.inner.demo.lock().unwrap().is_some()
    }

    pub fn adsb_status(&self) -> crate::adsb::SbsStatus {
        self.inner.sbs_status.lock().unwrap().clone()
    }

    /// Poll an internet aggregator for traffic around the vehicle (or the
    /// point from [`adsb_net_centre`](Self::adsb_net_centre) without a vehicle
    /// position); `None` stops it and removes its aircraft. Replaces any
    /// running source. `user_agent` identifies the app to the provider.
    /// `api_key` goes to providers that take one (airplanes.live).
    pub fn adsb_net(
        &self,
        cfg: Option<crate::adsb_net::NetConfig>,
        user_agent: &str,
        api_key: Option<String>,
    ) {
        let mut slot = self.inner.net.lock().unwrap();
        // Stop the old feed first (joins its thread) so it can't overwrite the status.
        slot.take();
        *self.inner.net_status.lock().unwrap() = Default::default();
        self.inner
            .traffic
            .lock()
            .unwrap()
            .clear_source(crate::adsb::Source::Internet);
        if let Some(cfg) = cfg {
            self.update_net_centre();
            *slot = Some(crate::adsb_net::NetFeed::start(
                cfg,
                user_agent.to_string(),
                api_key,
                self.inner.net_centre.clone(),
                self.inner.traffic.clone(),
                self.inner.net_status.clone(),
            ));
        }
    }

    /// Where the internet source polls while the vehicle has no position
    /// (the app sends the map centre).
    pub fn adsb_net_centre(&self, lat: f64, lon: f64) {
        if lat.is_finite() && lon.is_finite() && lat.abs() <= 90.0 && lon.abs() <= 180.0 {
            *self.inner.net_fallback.lock().unwrap() = Some((lat, lon));
            self.update_net_centre();
        }
    }

    fn update_net_centre(&self) {
        let pos = {
            let t = &self.inner.state.lock().unwrap().telemetry;
            t.has_position.then_some((t.lat, t.lon))
        };
        let c = pos.or(*self.inner.net_fallback.lock().unwrap());
        *self.inner.net_centre.lock().unwrap() = c;
    }

    /// Show glider traffic from the Open Glider Network around the vehicle
    /// (or the map centre); `None` stops it and removes its aircraft.
    pub fn ogn(&self, cfg: Option<crate::ogn::Config>, env: crate::ogn::FeedEnv) {
        let _switch = self.inner.ogn_switch.lock().unwrap();
        // Join the old feed (it may be inside a 60 s download) without
        // holding the slot that traffic() polls.
        let old = self.inner.ogn.lock().unwrap().take();
        drop(old);
        *self.inner.ogn_status.lock().unwrap() = Default::default();
        self.inner
            .traffic
            .lock()
            .unwrap()
            .clear_source(crate::adsb::Source::Ogn);
        if let Some(cfg) = cfg {
            self.update_net_centre();
            *self.inner.ogn.lock().unwrap() = Some(crate::ogn::Feed::start(
                cfg,
                env,
                self.inner.net_centre.clone(),
                self.inner.traffic.clone(),
                self.inner.ogn_status.clone(),
            ));
        }
    }

    pub fn ogn_status(&self) -> crate::ogn::Status {
        self.inner.ogn_status.lock().unwrap().clone()
    }

    pub fn adsb_net_status(&self) -> crate::adsb_net::NetStatus {
        self.inner.net_status.lock().unwrap().clone()
    }

    pub fn set_proximity(&self, p: crate::adsb::Proximity) {
        self.inner.traffic.lock().unwrap().proximity = p;
    }

    /// Every ADS-B target with its distance and threat against our vehicle.
    /// Call this regularly (the app does twice a second): it also emits a
    /// `TrafficAlert` for each target whose threat went up since the last call.
    pub fn traffic(&self) -> Vec<crate::adsb::TargetView> {
        // Demo traffic never runs while the vehicle is armed.
        if self.inner.state.lock().unwrap().telemetry.armed {
            if let Some(d) = self.inner.demo.lock().unwrap().take() {
                log::info!("ADS-B demo stopped: vehicle armed");
                drop(d);
            }
        }
        let own = {
            let t = &self.inner.state.lock().unwrap().telemetry;
            t.has_position.then(|| {
                let (s, c) = t.heading.to_radians().sin_cos();
                crate::adsb::Own {
                    lat: t.lat,
                    lon: t.lon,
                    alt: t.alt_msl,
                    vn: t.groundspeed * c,
                    ve: t.groundspeed * s,
                }
            })
        };
        if self.inner.net.lock().unwrap().is_some() || self.inner.ogn.lock().unwrap().is_some() {
            self.update_net_centre();
        }
        let (targets, alerts) = {
            let mut tr = self.inner.traffic.lock().unwrap();
            if tr.is_empty() {
                return Vec::new();
            }
            tr.snapshot(own, Instant::now())
        };
        for a in alerts {
            self.emit(CoreEvent::TrafficAlert(a));
        }
        targets
    }

    pub fn firmware(&self) -> Firmware {
        self.inner
            .state
            .lock()
            .unwrap()
            .telemetry
            .firmware
            .unwrap_or(Firmware::Generic)
    }

    pub fn vehicle_class(&self) -> VehicleClass {
        self.inner
            .state
            .lock()
            .unwrap()
            .telemetry
            .class
            .unwrap_or(VehicleClass::Other)
    }

    // ---------------------------------------------------------------- commands

    /// Send COMMAND_LONG and wait for COMMAND_ACK, retrying up to 3 times.
    /// `to`: a component other than the autopilot (a camera, a gimbal).
    pub(crate) fn command_long_inner(
        &self,
        to: Option<u8>,
        cmd: MavCmd,
        p: [f32; 7],
    ) -> Result<(), Error> {
        self.command_long_maybe_unknown(to, cmd, p, false)
    }

    /// `command_long_inner`, but with `any_kind` it goes to vehicles of no
    /// commandable kind too (a balloon's cutdown on a generic tracker).
    pub(crate) fn command_long_maybe_unknown(
        &self,
        to: Option<u8>,
        cmd: MavCmd,
        p: [f32; 7],
        any_kind: bool,
    ) -> Result<(), Error> {
        let (sys, autopilot) = self.require_vehicle()?;
        let comp = to.unwrap_or(autopilot);
        if !any_kind && !autopilot::safe_without_kind(cmd, p[0]) {
            self.require_kind()?;
        }
        // Over a high latency link the answer takes seconds; ask less often.
        let (attempts, wait) = if self.on_high_latency() {
            (2u8, crate::high_latency::ACK_TIMEOUT)
        } else {
            (3u8, Duration::from_millis(1500))
        };
        let sub = self.subscribe();
        // What the vehicle said lately: repeating chatter is not the reason.
        let recent = self.recent_texts(Duration::from_secs(60));
        let mut heard = Heard::default();
        for attempt in 0..attempts {
            self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: p[0],
                param2: p[1],
                param3: p[2],
                param4: p[3],
                param5: p[4],
                param6: p[5],
                param7: p[6],
                command: cmd,
                target_system: sys,
                target_component: comp,
                confirmation: attempt,
            }))?;
            let ack = wait_for(&sub, wait, |m| match m {
                MavMessage::COMMAND_ACK(a) if a.command == cmd => Some(a.result),
                m => {
                    heard.hear(m);
                    None
                }
            });
            let result = match ack {
                Some(MavResult::MAV_RESULT_ACCEPTED) => return Ok(()),
                Some(MavResult::MAV_RESULT_IN_PROGRESS) => {
                    // Wait a bit longer for the final result.
                    let fin = wait_for(&sub, Duration::from_secs(5), |m| match m {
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
                    });
                    match fin {
                        Some(MavResult::MAV_RESULT_ACCEPTED) | None => return Ok(()),
                        Some(r) => r,
                    }
                }
                Some(r) => r,
                None => continue,
            };
            return Err(self.refused(&sub, &mut heard, &recent, result));
        }
        Err(Error::Timeout("command"))
    }

    /// What to report for a refused command: the reason the vehicle gave,
    /// else its bare answer. `recent` is `recent_texts` from before it was sent.
    pub(crate) fn refused(
        &self,
        sub: &Sub,
        heard: &mut Heard,
        recent: &[String],
        result: MavResult,
    ) -> Error {
        // The autopilot often says why just before or after the ACK.
        if refusal_reason(&heard.said, recent).is_none() {
            wait_for(sub, Duration::from_millis(500), |m| {
                heard.hear(m);
                refusal_reason(&heard.said, recent).map(|_| ())
            });
            heard.finish();
        }
        let why = refusal_reason(&heard.said, recent);
        if let Some(w) = &why {
            let mut r = self.inner.refusals.lock().unwrap();
            if !r.contains(w) {
                if r.len() >= 20 {
                    r.remove(0);
                }
                r.push(w.clone());
            }
        }
        Error::Rejected(why.unwrap_or_else(|| format!("{result:?}")))
    }

    /// Texts the active vehicle sent within `within`, other than reasons it
    /// gave for refusing a command (those come again when asked again).
    pub(crate) fn recent_texts(&self, within: Duration) -> Vec<String> {
        let refusals = self.inner.refusals.lock().unwrap().clone();
        let state = self.inner.state.lock().unwrap();
        let since = state.elapsed_ms().saturating_sub(within.as_millis() as u64);
        state
            .messages
            .iter()
            .filter(|m| m.t_ms >= since && !refusals.contains(&m.text))
            .map(|m| m.text.clone())
            .collect()
    }

    pub fn arm(&self, arm: bool, force: bool) -> Result<(), Error> {
        if arm {
            self.reenter_plane_takeoff()?;
        }
        let magic = if force { 21196.0 } else { 0.0 };
        let r = self.command_long(
            MavCmd::MAV_CMD_COMPONENT_ARM_DISARM,
            [arm as u8 as f32, magic, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
        // PX4 only says "resolve system health failures": name them, from its
        // health and arming report for the mode it is in.
        match r {
            Err(Error::Rejected(why)) if arm => {
                let fails = self.failing_checks_now();
                if fails.is_empty() || fails.iter().any(|f| why.contains(f.as_str())) {
                    Err(Error::Rejected(why))
                } else {
                    Err(Error::Rejected(format!("{why}: {}", fails.join(", "))))
                }
            }
            r => r,
        }
    }

    /// Before arming an ArduPlane that still stands in TAKEOFF from its last
    /// flight: leave the mode and enter it again, so that the takeoff that
    /// starts with the arm is a new one (see
    /// [`autopilot::mode_before_plane_takeoff`]). Nothing is armed when the
    /// plane can't be put back in TAKEOFF.
    fn reenter_plane_takeoff(&self) -> Result<(), Error> {
        let kind = self.vehicle_kind();
        if kind.firmware != Firmware::ArduPilot || kind.class != VehicleClass::Plane {
            return Ok(());
        }
        let t = self.telemetry();
        if let Some(m) = autopilot::mode_before_plane_takeoff(t.armed, &t.mode) {
            self.set_mode_on(kind, m)?;
            self.set_mode_on(kind, "TAKEOFF")?;
        }
        Ok(())
    }

    /// The active vehicle's kind (firmware, class, VTOL), read from one
    /// heartbeat so the parts always belong together.
    pub fn vehicle_kind(&self) -> Kind {
        let (fw, class, mav_type, flavor) = {
            let st = self.inner.state.lock().unwrap();
            let t = &st.telemetry;
            match (t.firmware, t.class) {
                (Some(fw), Some(class)) => (fw, class, t.mav_type, t.flavor),
                _ => return Kind::UNKNOWN,
            }
        };
        Kind::new(fw, class, mav_type, self.param("Q_ENABLE")).with_flavor(flavor)
    }

    /// The active vehicle's kind, asking a fixed-wing ArduPlane whether it is
    /// a QuadPlane when its parameters haven't loaded (Land and Takeoff
    /// differ completely between the two).
    fn vehicle_kind_vtol(&self) -> Result<Kind, Error> {
        let mut k = self.require_kind()?;
        if k.vtol == autopilot::Vtol::Unknown {
            let sys = self.inner.target_sys.load(Ordering::SeqCst);
            if let Some(q) = self.ask_q_enable(sys) {
                k.vtol = if q.round() as i64 != 0 {
                    autopilot::Vtol::Yes
                } else {
                    autopilot::Vtol::No
                };
            }
        }
        Ok(k)
    }

    /// The active vehicle's kind, or an error when it can't be commanded.
    pub(crate) fn require_kind(&self) -> Result<Kind, Error> {
        let k = self.vehicle_kind();
        if k.supported() {
            Ok(k)
        } else {
            Err(Error::UnsupportedVehicle)
        }
    }

    /// The active vehicle's kind, modes and what each generic command does
    /// on it (for the UI).
    pub fn vehicle_profile(&self) -> autopilot::Profile {
        self.vehicle_kind().profile()
    }

    pub fn available_modes(&self) -> Vec<autopilot::FlightMode> {
        self.vehicle_kind().modes()
    }

    pub fn set_mode(&self, name: &str) -> Result<(), Error> {
        let kind = self.require_kind()?;
        self.set_mode_on(kind, name)
    }

    fn set_mode_on(&self, kind: Kind, name: &str) -> Result<(), Error> {
        let mode = kind
            .mode(name)
            .ok_or_else(|| Error::UnknownMode(name.into()))?;
        let (p1, p2, p3) = autopilot::set_mode_params(kind.firmware, mode.custom_mode);
        // The number only means `name` on this kind of vehicle: check it is
        // still the same vehicle right before sending.
        if !same_vehicle(self.vehicle_kind(), kind) {
            return Err(Error::VehicleChanged);
        }
        self.command_long(
            MavCmd::MAV_CMD_DO_SET_MODE,
            [p1, p2, p3, 0.0, 0.0, 0.0, 0.0],
        )?;
        // Confirm via heartbeat (over a high latency link, the next HIGH_LATENCY2).
        let deadline = Instant::now()
            + if self.on_high_latency() {
                crate::high_latency::CONFIRM_TIMEOUT
            } else {
                Duration::from_secs(3)
            };
        while Instant::now() < deadline {
            if self.telemetry().mode.eq_ignore_ascii_case(mode.name) {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(50));
        }
        Err(Error::Timeout("mode change"))
    }

    /// Take off to `alt` metres above home, the way this vehicle does it
    /// (see [`autopilot::takeoff_method`]). Refused on vehicles that don't
    /// take off on command (rovers, boats, subs).
    pub fn takeoff(&self, alt: f32) -> Result<(), Error> {
        let kind = self.vehicle_kind_vtol()?;
        match autopilot::takeoff_method(kind) {
            Some(Takeoff::Px4NavTakeoff) => {
                // PX4 accepts NAV_TAKEOFF while disarmed and then just sits in
                // TAKEOFF on the ground: refuse instead of failing silently.
                let target = self.target();
                self.wait_armed()?;
                // Another vehicle made active meanwhile: send it nothing.
                if self.target() != target {
                    return Err(Error::VehicleChanged);
                }
                let t = self.telemetry();
                self.command_long(
                    MavCmd::MAV_CMD_NAV_TAKEOFF,
                    [
                        f32::NAN,
                        0.0,
                        0.0,
                        f32::NAN,
                        f32::NAN,
                        f32::NAN,
                        t.alt_msl - t.alt_rel + alt,
                    ],
                )
            }
            Some(Takeoff::GuidedNavTakeoff) => {
                // ArduPilot refuses NAV_TAKEOFF while disarmed and says nothing
                // about why; tell the user to arm first instead.
                self.wait_armed()?;
                if !self.telemetry().mode.eq_ignore_ascii_case("GUIDED") {
                    self.set_mode_on(kind, "GUIDED")?;
                }
                self.command_long(
                    MavCmd::MAV_CMD_NAV_TAKEOFF,
                    [0.0, 0.0, 0.0, f32::NAN, 0.0, 0.0, alt],
                )
            }
            Some(Takeoff::PlaneTakeoffMode) => {
                // TKOFF_ALT is whole metres; nothing is sent for a height under 1 m.
                let alt = plane_takeoff_alt(alt)?;
                // Same rule as the copter: arm first. TAKEOFF mode on an armed
                // plane starts the run (or waits for the hand launch) at once.
                let target = self.target();
                self.wait_armed()?;
                // Another vehicle made active meanwhile: send it nothing.
                if self.target() != target {
                    return Err(Error::VehicleChanged);
                }
                // TAKEOFF mode climbs to TKOFF_ALT (metres above home). Until the
                // parameters have loaded the height can't be set: refuse rather
                // than climb to whatever the plane has.
                let have = self
                    .param(PLANE_TAKEOFF_ALT)
                    .ok_or_else(|| Error::UnknownParam(PLANE_TAKEOFF_ALT.into()))?;
                if (have - alt).abs() >= 0.5 {
                    self.set_param(PLANE_TAKEOFF_ALT, alt)?;
                }
                if self.target() != target {
                    return Err(Error::VehicleChanged);
                }
                self.set_mode_on(kind, "TAKEOFF")
            }
            None => Err(Error::NotForVehicle("takeoff".into())),
        }
    }

    /// Armed, or [`Error::NotArmed`]. Right after an arm command the
    /// heartbeat may not show it yet: give it a moment.
    fn wait_armed(&self) -> Result<(), Error> {
        // Over a satellite link the next report can take much longer.
        let wait = if self.on_high_latency() {
            crate::high_latency::CONFIRM_TIMEOUT
        } else {
            Duration::from_millis(2500)
        };
        let t0 = Instant::now();
        while !self.telemetry().armed {
            if t0.elapsed() > wait {
                return Err(Error::NotArmed);
            }
            thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }

    /// Arm (if needed), then take off to `alt`: the one confirmed action for
    /// a disarmed vehicle, so Takeoff never "does nothing". A vehicle that
    /// can't take off on command is never armed by it. A copter (or
    /// QuadPlane) is put in GUIDED before arming, since it takes off from
    /// there; if the arm is refused the vehicle's reason comes back
    /// ("PreArm: …"), and nothing else is sent.
    pub fn arm_and_takeoff(&self, alt: f32) -> Result<(), Error> {
        let kind = self.vehicle_kind_vtol()?;
        let method = autopilot::takeoff_method(kind)
            .ok_or_else(|| Error::NotForVehicle("takeoff".into()))?;
        // Everything below is for this vehicle: a switch to another one
        // between steps cancels the rest before anything more is sent.
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let target = self.require_vehicle()?;
        let still = || {
            if self.inner.active_gen.load(Ordering::SeqCst) != gen || self.target() != target {
                Err(Error::VehicleChanged)
            } else {
                Ok(())
            }
        };
        match method {
            Takeoff::PlaneTakeoffMode => {
                // The height is written (and confirmed) before arming: a plane
                // is never armed by a takeoff whose height couldn't be set.
                let alt = plane_takeoff_alt(alt)?;
                let have = self
                    .param(PLANE_TAKEOFF_ALT)
                    .ok_or_else(|| Error::UnknownParam(PLANE_TAKEOFF_ALT.into()))?;
                if (have - alt).abs() >= 0.5 {
                    self.set_param(PLANE_TAKEOFF_ALT, alt)?;
                }
                // Still in TAKEOFF from its last flight: leave the mode, so
                // that the takeoff below enters it again with this height.
                let t = self.telemetry();
                if let Some(m) = autopilot::mode_before_plane_takeoff(t.armed, &t.mode) {
                    still()?;
                    self.set_mode_on(kind, m)?;
                }
            }
            Takeoff::GuidedNavTakeoff => {
                if !self.telemetry().mode.eq_ignore_ascii_case("GUIDED") {
                    self.set_mode_on(kind, "GUIDED")?;
                }
            }
            Takeoff::Px4NavTakeoff => {}
        }
        still()?;
        if !self.telemetry().armed {
            self.arm(true, false)?;
        }
        still()?;
        self.takeoff(alt)
    }

    /// Arm (if needed), then start the mission: AUTO (PX4 MISSION) on a
    /// disarmed vehicle otherwise waits on the ground for someone to arm it.
    /// A vehicle still in RTL, or a copter in AUTO, from its last flight is
    /// first put in a mode it arms in.
    pub fn arm_and_start_mission(&self) -> Result<(), Error> {
        let kind = self.require_kind()?;
        let auto = autopilot::auto_mode(kind.firmware, kind.class)
            .ok_or_else(|| Error::NotForVehicle("mission".into()))?;
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let target = self.require_vehicle()?;
        let still = || {
            if self.inner.active_gen.load(Ordering::SeqCst) != gen || self.target() != target {
                Err(Error::VehicleChanged)
            } else {
                Ok(())
            }
        };
        let t = self.telemetry();
        let arming = !t.armed;
        if arming {
            // What the vehicle would refuse only after arming, refused here
            // first: it isn't left armed on the ground for nothing.
            let blocker = |t: &Telemetry| {
                autopilot::mission_start_blocker(
                    kind,
                    t.mission_state,
                    t.has_ekf,
                    t.ekf_flags,
                    t.has_position,
                )
            };
            // A mission written a moment ago shows in the vehicle's next
            // MISSION_CURRENT (about one a second).
            let until = Instant::now() + MISSION_SEEN;
            let mut why = blocker(&t);
            while matches!(why, Some(Error::NoMission)) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(50));
                still()?;
                why = blocker(&self.telemetry());
            }
            if let Some(e) = why {
                return Err(e);
            }
            if let Some(m) = autopilot::mode_to_arm_in(self.vehicle_kind_vtol()?, &t.mode) {
                self.set_mode_on(kind, m)?;
                still()?;
            }
            self.arm(true, false)?;
            self.wait_armed()?;
        }
        still()?;
        match self.start_mission() {
            // Armed here a moment ago and the vehicle refused AUTO outright
            // (it said why), so it is still in its ground mode: disarm again
            // rather than leave it armed, waiting to time out. Any other
            // error (timeout, lost ACK, MISSION_START refused after AUTO was
            // taken) leaves the outcome uncertain: never disarm then.
            Err(e @ Error::Rejected(_))
                if arming
                    && still().is_ok()
                    && self.telemetry().armed
                    && !self.telemetry().mode.eq_ignore_ascii_case(auto) =>
            {
                let _ = self.arm(false, false);
                Err(e)
            }
            r => r,
        }
    }

    pub fn return_to_launch(&self) -> Result<(), Error> {
        let kind = self.require_kind()?;
        let m = autopilot::rtl_mode(kind.firmware, kind.class)
            .ok_or_else(|| Error::NotForVehicle("rtl".into()))?;
        self.set_mode_on(kind, m)
    }

    pub fn land(&self) -> Result<(), Error> {
        let kind = self.vehicle_kind_vtol()?;
        match autopilot::land_action(kind) {
            Some(Land::Mode(m)) => self.set_mode_on(kind, m),
            Some(Land::LandStart) => self.command_long(MavCmd::MAV_CMD_DO_LAND_START, [0.0; 7]),
            None => Err(Error::NotForVehicle("land".into())),
        }
    }

    /// Abort landing: MAV_CMD_DO_GO_AROUND. ArduPlane in AUTO on a landing
    /// item climbs out and flies the landing again (a QuadPlane's VTOL
    /// descent climbs back up first). `climb_to_m` above home, 0 = the
    /// landing's own abort altitude (NAV_LAND param1, else 30 m). The vehicle
    /// refuses it anywhere else.
    pub fn go_around(&self, climb_to_m: f32) -> Result<(), Error> {
        let kind = self.require_kind()?;
        if !autopilot::go_around(kind) {
            return Err(Error::NotForVehicle("go_around".into()));
        }
        self.command_long(
            MavCmd::MAV_CMD_DO_GO_AROUND,
            [climb_to_m.max(0.0), 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
    }

    /// Learn (or confirm) which command the vehicle is flying: an ArduPilot
    /// vehicle in AUTO is asked for that one item (MISSION_REQUEST_INT,
    /// answered outside a transfer) when it is unknown, on each new item and
    /// every 10 s, since another link may have replaced the plan with one of
    /// the same length. At most every 2 s, never during our own transfer.
    fn nav_command_tick(&self) {
        let (sys, comp) = self.target();
        if sys == 0 || self.is_replaying() {
            return;
        }
        let t = {
            let st = self.inner.state.lock().unwrap();
            if !st.nav_command_needs_check() {
                return;
            }
            st.telemetry.clone()
        };
        if t.firmware != Some(Firmware::ArduPilot) || t.mode != "AUTO" || t.wp_current == 0 {
            return;
        }
        {
            let mut ask = self.inner.nav_ask.lock().unwrap();
            if let Some((s, seq, at)) = *ask {
                if s == sys && seq == t.wp_current && at.elapsed() < Duration::from_secs(2) {
                    return;
                }
            }
            *ask = Some((sys, t.wp_current, Instant::now()));
        }
        let Ok(_tx) = self.inner.tx_lock.try_lock() else {
            return;
        };
        let _ = self.send(&MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
            seq: t.wp_current,
            target_system: sys,
            target_component: comp,
            mission_type: MavMissionType::MAV_MISSION_TYPE_MISSION,
        }));
    }

    pub fn start_mission(&self) -> Result<(), Error> {
        let kind = self.require_kind()?;
        let m = autopilot::auto_mode(kind.firmware, kind.class)
            .ok_or_else(|| Error::NotForVehicle("mission".into()))?;
        // The vehicle this start is for: a switch to another one while the
        // mode change waits must not send MISSION_START to that one.
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let target = self.require_vehicle()?;
        self.set_mode_on(kind, m)?;
        if self.inner.active_gen.load(Ordering::SeqCst) != gen
            || self.target() != target
            || self.vehicle_kind() != kind
        {
            return Err(Error::VehicleChanged);
        }
        // An armed ArduCopter sits on the ground in AUTO until the throttle
        // is raised; MISSION_START takes off. ArduCopter ignores it while
        // its mission is already running, so a flying copter is unaffected.
        if autopilot::needs_mission_start(kind) && self.telemetry().armed {
            self.command_long(
                MavCmd::MAV_CMD_MISSION_START,
                [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            )?;
        }
        Ok(())
    }

    /// Refuse commands that must never reach an armed vehicle (reboot, tests,
    /// calibration). The autopilot checks too; this is the GCS-side guard.
    pub(crate) fn require_disarmed(&self) -> Result<(), Error> {
        if self.telemetry().armed {
            Err(Error::Armed)
        } else {
            Ok(())
        }
    }

    /// Reboot the autopilot. Refused while armed.
    pub fn reboot(&self) -> Result<(), Error> {
        self.require_disarmed()?;
        // INAV and Betaflight take it over MSP, not as a MAVLink command.
        if self.firmware().is_msp() {
            return self.msp_reboot();
        }
        self.command_long(
            MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
            [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        )
    }

    // ---------------------------------------------------------------- parameters

    /// Download every parameter. Emits progress events; returns the number loaded.
    ///
    /// A call while a download is already running is ignored and returns the
    /// count received so far, so repeated refreshes never queue up full downloads.
    pub fn fetch_params(&self) -> Result<usize, Error> {
        // The download belongs to the vehicle active now; a switch (which
        // bumps the generation first) cancels it.
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let (sys, comp) = self.require_vehicle()?;
        // iNav and Betaflight (MSP) have no MAVLink parameters. The MSP
        // bridge sends its AUTOPILOT_VERSION right after the heartbeat that
        // found the vehicle, so the firmware is known by the time the
        // automatic download gets here (after the home request's answer).
        if self.firmware().is_msp() {
            self.inner.params.lock().unwrap().clear();
            self.emit(CoreEvent::ParamsLoaded {
                sysid: sys,
                count: 0,
            });
            return Ok(0);
        }
        self.require_fast_link()?;
        {
            // Check and claim under one lock, before waiting on the transaction lock.
            let mut store = self.inner.params.lock().unwrap();
            if self.inner.active_gen.load(Ordering::SeqCst) != gen {
                return Err(Error::Cancelled);
            }
            if store.downloading {
                // One download at a time: wait for the one running (usually
                // the automatic one when the vehicle was found), so callers
                // get the whole list and not the part that has arrived so far.
                drop(store);
                return self.wait_param_download(gen);
            }
            store.begin_download();
        }
        let mut tx = Some(self.inner.tx_lock.lock().unwrap());
        // set_active swaps the vehicle under the transaction lock: if it ran
        // while this waited, the claimed store and target are gone.
        {
            let store = self.inner.params.lock().unwrap();
            if self.inner.active_gen.load(Ordering::SeqCst) != gen
                || self.target() != (sys, comp)
                || !store.downloading
            {
                return Err(Error::Cancelled);
            }
        }
        let sub = self.subscribe();
        let res = (|| {
            self.send(&MavMessage::PARAM_REQUEST_LIST(PARAM_REQUEST_LIST_DATA {
                target_system: sys,
                target_component: comp,
            }))?;
            let started = Instant::now();
            let mut last_progress = 0usize;
            let mut progress = Progress::new(started);
            let mut idle_since = Instant::now();
            let mut retries = 0;
            let mut received_at_retry = 0usize;
            loop {
                let got = sub.0.recv_timeout(Duration::from_millis(250));
                if self.inner.active_gen.load(Ordering::SeqCst) != gen {
                    // Another vehicle became active; its parameters load instead.
                    return Err(Error::Cancelled);
                }
                match got {
                    Ok(MavMessage::PARAM_VALUE(_)) => idle_since = Instant::now(),
                    Ok(_) => {}
                    Err(RecvTimeoutError::Disconnected) => return Err(Error::NotConnected),
                    Err(RecvTimeoutError::Timeout) => {}
                }
                let Some((received, total, missing)) = self.param_progress(gen) else {
                    return Err(Error::Cancelled);
                };
                if received >= last_progress + 25
                    || (total > 0 && received == total && last_progress != received)
                {
                    last_progress = received;
                    self.emit(CoreEvent::ParamProgress { received, total });
                }
                if total > 0 && received >= total {
                    return Ok(received);
                }
                if idle_since.elapsed() > Duration::from_millis(1000) {
                    // Big lists (PX4 has thousands) need many rounds; only
                    // rounds that bring nothing count towards giving up.
                    if received > received_at_retry {
                        retries = 0;
                    }
                    received_at_retry = received;
                    if retries >= 10 {
                        return Err(Error::Timeout("parameter download"));
                    }
                    retries += 1;
                    idle_since = Instant::now();
                    if total == 0 {
                        self.send(&MavMessage::PARAM_REQUEST_LIST(PARAM_REQUEST_LIST_DATA {
                            target_system: sys,
                            target_component: comp,
                        }))?;
                    } else {
                        for idx in missing {
                            self.send(&MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                                param_index: idx as i16,
                                target_system: sys,
                                target_component: comp,
                                param_id: "".into(),
                            }))?;
                        }
                    }
                }
                if progress.stalled(received, Instant::now()) {
                    return Err(Error::Timeout("parameter download"));
                }
                if started.elapsed() > PARAM_HOLD {
                    // Don't keep a mission waiting for all that time.
                    tx = None;
                }
            }
        })();
        drop(tx);
        let changed = {
            // After a switch the store is the next vehicle's: leave its flag alone.
            let mut store = self.inner.params.lock().unwrap();
            if self.inner.active_gen.load(Ordering::SeqCst) == gen {
                store.end_download(res.is_ok())
            } else {
                Vec::new()
            }
        };
        for (name, value) in changed {
            self.emit(CoreEvent::ParamChanged { name, value });
        }
        if let Ok(n) = res {
            self.emit(CoreEvent::ParamsLoaded {
                sysid: sys,
                count: n,
            });
        }
        res
    }

    /// How far the download of generation `gen` is: parameters held, the
    /// total, and some of the missing ones. `None` once another vehicle is
    /// active. A switch bumps the generation before it swaps the parameters,
    /// so checked under their lock, they are still this vehicle's.
    fn param_progress(&self, gen: u32) -> Option<(usize, usize, Vec<u16>)> {
        let s = self.inner.params.lock().unwrap();
        (self.inner.active_gen.load(Ordering::SeqCst) == gen)
            .then(|| (s.len(), s.total, s.missing(50)))
    }

    /// Wait for the parameter download already running for this vehicle.
    fn wait_param_download(&self, gen: u32) -> Result<usize, Error> {
        loop {
            if self.inner.active_gen.load(Ordering::SeqCst) != gen {
                return Err(Error::Cancelled);
            }
            {
                // The download gives up by itself when nothing new comes.
                let store = self.inner.params.lock().unwrap();
                if !store.downloading {
                    return if store.total > 0 && store.len() >= store.total {
                        Ok(store.len())
                    } else {
                        Err(Error::Timeout("parameter download"))
                    };
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn params(&self) -> Vec<Param> {
        self.inner.params.lock().unwrap().list()
    }

    /// The parameters as the pages show them: the whole list, also while it
    /// is read again and [`Self::params`] only has what has arrived so far.
    /// A parameter file is saved from this.
    pub fn params_held(&self) -> Vec<Param> {
        self.inner.params.lock().unwrap().held()
    }

    /// The vehicle whose whole parameter list is held now (none while it
    /// downloads, or before any vehicle): what a window opened later shows.
    pub fn params_owner(&self) -> Option<u8> {
        let s = self.inner.params.lock().unwrap();
        let sys = self.inner.target_sys.load(Ordering::SeqCst);
        (sys != 0 && !s.downloading && s.total > 0 && s.len() >= s.total).then_some(sys)
    }

    /// Read a few parameters by name, such as the ones a feature adds once it
    /// is switched on (`CHUTE_*` after `CHUTE_ENABLED`): far quicker than
    /// downloading the whole list again. Returns the ones the vehicle has;
    /// names it doesn't know are left out after two tries.
    pub fn read_params(&self, names: &[String]) -> Result<Vec<Param>, Error> {
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let (sys, comp) = self.require_vehicle()?;
        self.require_fast_link()?;
        let have = |s: &ParamStore| -> Vec<Param> {
            names.iter().filter_map(|n| s.get(n).cloned()).collect()
        };
        let sub = self.subscribe();
        // Values held from before are read again too: they may have changed.
        let mut got: std::collections::BTreeSet<&str> = Default::default();
        for _ in 0..2 {
            let wanted: Vec<&String> = names.iter().filter(|n| !got.contains(n.as_str())).collect();
            if wanted.is_empty() {
                break;
            }
            for n in &wanted {
                self.send(&MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                    param_index: -1,
                    target_system: sys,
                    target_component: comp,
                    param_id: n.as_str().into(),
                }))?;
            }
            let until = Instant::now() + Duration::from_millis(1200);
            while got.len() < names.len() {
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                match sub.0.recv_timeout(left.min(Duration::from_millis(250))) {
                    Ok(MavMessage::PARAM_VALUE(p)) => {
                        let id = params::id_str(&p.param_id);
                        if let Some(n) = names.iter().find(|n| **n == id) {
                            got.insert(n.as_str());
                        }
                    }
                    Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return Err(Error::NotConnected),
                }
                if self.inner.active_gen.load(Ordering::SeqCst) != gen {
                    return Err(Error::Cancelled);
                }
            }
        }
        // Stored by the message handler as they arrived.
        let s = self.inner.params.lock().unwrap();
        if self.inner.active_gen.load(Ordering::SeqCst) != gen {
            return Err(Error::Cancelled);
        }
        Ok(have(&s)
            .into_iter()
            .filter(|p| got.contains(p.name.as_str()))
            .collect())
    }

    /// Firmware default values, where known (empty when the vehicle can't tell).
    pub fn param_defaults(&self) -> std::collections::BTreeMap<String, f64> {
        self.inner.params.lock().unwrap().defaults.clone()
    }

    /// Record firmware defaults, e.g. from `@PARAM/param.pck?withdefaults=1`.
    pub fn set_param_defaults(&self, defaults: impl IntoIterator<Item = (String, f64)>) {
        self.inner.params.lock().unwrap().defaults.extend(defaults);
        self.emit(CoreEvent::ParamDefaults);
    }

    /// A parameter's value in the unit of `name`. Either ArduPilot release's
    /// name works (`RTL_ALT` in cm or `RTL_ALT_M` in m), whichever the vehicle
    /// uses; see [`crate::param_names`].
    pub fn param(&self, name: &str) -> Option<f64> {
        self.inner.params.lock().unwrap().value(name)
    }

    /// The ground station an ArduPilot vehicle takes RC override and
    /// MANUAL_CONTROL from, when that isn't this one: it drops ours without a
    /// word. `None` when it takes ours, or its parameters aren't here yet.
    pub fn controlled_by(&self) -> Option<u32> {
        // MAV_GCS_SYSID from 4.7, which can also take a range up to MAV_GCS_SYSID_HI.
        let id = self.param("SYSID_MYGCS")?;
        let hi = self.param("MAV_GCS_SYSID_HI").unwrap_or(0.0);
        controlled_by(self.firmware(), id, hi, our_sysid())
    }

    /// Write a parameter and wait for the vehicle to echo it back. Returns the
    /// stored value, in the unit of `name` (which may be the other ArduPilot
    /// release's name for the one the vehicle has, like [`Gcs::param`]).
    /// `calibration`: a calibration's result, not a value the user picked.
    fn set_param_inner(&self, asked: &str, value: f64, calibration: bool) -> Result<f64, Error> {
        let (sys, comp) = self.require_vehicle()?;
        self.require_fast_link()?;
        let (name, ptype, fw, alias, before) = {
            let s = self.inner.params.lock().unwrap();
            let (p, alias) = s
                .resolve(asked)
                .ok_or_else(|| Error::UnknownParam(asked.into()))?;
            (p.name.clone(), p.ptype, s.firmware, alias, p.value)
        };
        let name = name.as_str();
        let value = match alias {
            Some(a) => crate::fleet::round_for(ptype, a.to_partner.apply(value)),
            None => value,
        };
        // ACFLY stores whatever bytes arrive and echoes the sent value, so
        // check the value first and read it back afterwards.
        let acfly = self.vehicle_kind().flavor == autopilot::Flavor::Acfly;
        if acfly {
            crate::acfly::check_write(name, value).map_err(Error::BadParamValue)?;
        }
        // ArduPilot cuts the decimals off a whole-number parameter: send the
        // nearest one. One that doesn't fit would be stored as another value.
        let value = crate::fleet::round_for(ptype, value);
        if let Some((min, max)) = params::int_range(ptype) {
            if !(min..=max).contains(&value) {
                let why = format!("{name} must be {min} to {max}");
                return Err(Error::BadParamValue(why));
            }
        }
        let ptype_enum =
            MavParamType::from_u8(ptype).unwrap_or(MavParamType::MAV_PARAM_TYPE_REAL32);
        let sub = self.subscribe();
        let set = || {
            self.send(&MavMessage::PARAM_SET(PARAM_SET_DATA {
                param_value: params::encode(fw, ptype, value),
                target_system: sys,
                target_component: comp,
                param_id: name.into(),
                param_type: ptype_enum,
            }))
        };
        let answer = |timeout| {
            wait_for(&sub, timeout, |m| match m {
                MavMessage::PARAM_VALUE(p) if params::id_str(&p.param_id) == name => {
                    Some(params::decode(fw, p.param_type as u8, p.param_value))
                }
                _ => None,
            })
        };
        let stored = if acfly {
            let mut stored = Err(Error::Timeout("parameter write"));
            for attempt in 0..3usize {
                set()?;
                if answer(PARAM_ANSWER).is_some() {
                    // Each earlier attempt may still echo the written value.
                    stored = self.read_back(sys, comp, name, fw, ptype, value, &sub, attempt);
                    break;
                }
            }
            stored
        } else {
            let read = || {
                self.send(&MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                    param_index: -1,
                    target_system: sys,
                    target_component: comp,
                    param_id: name.into(),
                }))
            };
            let same = |v| params::same_on_wire(fw, ptype, value, v);
            write_param(name, &same, &set, &read, &answer)
        };
        // Also when refused: show the value the vehicle kept.
        if let Ok(v) | Err(Error::ParamNotStored(_, v)) = &stored {
            self.note_param_edit(sys, name, before, *v, calibration);
            self.emit(CoreEvent::ParamChanged {
                name: name.into(),
                value: *v,
            });
        }
        stored.map(|v| alias.map_or(v, |a| a.from_partner.apply(v)))
    }

    /// Ask for `name` again after a write and check it holds `wrote`. The
    /// echo of a PARAM_SET proves nothing on ACFLY: it repeats the request.
    /// `strays` echoes of earlier PARAM_SET attempts may still be on their
    /// way and look exactly like a good answer, so that many answers equal to
    /// `wrote` are skipped. Any other value fails at once, whatever the order.
    /// If an expected stray never comes, the real answer was skipped in its
    /// place: the request is sent again and the next answer decides.
    #[allow(clippy::too_many_arguments)]
    fn read_back(
        &self,
        sys: u8,
        comp: u8,
        name: &str,
        fw: autopilot::Firmware,
        ptype: u8,
        wrote: f64,
        sub: &Sub,
        mut strays: usize,
    ) -> Result<f64, Error> {
        for _ in 0..3 {
            self.send(&MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                param_index: -1,
                target_system: sys,
                target_component: comp,
                param_id: name.into(),
            }))?;
            let deadline = Instant::now() + Duration::from_millis(2000);
            while let Some(left) = deadline.checked_duration_since(Instant::now()) {
                let Some(read) = wait_for(sub, left, |m| match m {
                    MavMessage::PARAM_VALUE(p) if params::id_str(&p.param_id) == name => {
                        Some(params::decode(fw, p.param_type as u8, p.param_value))
                    }
                    _ => None,
                }) else {
                    break;
                };
                if !params::same_on_wire(fw, ptype, wrote, read) {
                    return Err(Error::ParamNotStored(name.into(), read));
                }
                if strays == 0 {
                    return Ok(read);
                }
                strays -= 1;
            }
            strays = 0;
        }
        Err(Error::Timeout("parameter read-back"))
    }

    // ---------------------------------------------------------------- missions

    pub fn mission_download(&self) -> Result<Vec<MissionItem>, Error> {
        self.mission_download_of(MissionType::Mission)
    }

    /// Whether the vehicle holds this kind of list. iNav keeps waypoint
    /// missions (its MSP bridge speaks the MAVLink mission protocol for them)
    /// but no geofence or rally lists; Betaflight has none. Refuse at once
    /// instead of waiting out the retries.
    fn require_mission_protocol(&self, kind: MissionType) -> Result<(), Error> {
        match self.firmware() {
            Firmware::Inav if kind == MissionType::Mission => Ok(()),
            Firmware::Inav => Err(Error::NotForVehicle(kind.as_str().into())),
            f if f.is_msp() => Err(Error::NotForVehicle("missions".into())),
            _ => Ok(()),
        }
    }

    /// Download the flight plan, the geofence or the rally points.
    pub fn mission_download_of(&self, kind: MissionType) -> Result<Vec<MissionItem>, Error> {
        let mt = mav_mission_type(kind);
        let (sys, comp) = self.require_vehicle()?;
        self.require_mission_protocol(kind)?;
        self.require_fast_link()?;
        let _tx = self.inner.tx_lock.lock().unwrap();
        let sub = self.subscribe();
        // An iNav board's bridge reads every waypoint over MSP before it can
        // say how many plan items there are: up to ~2 replies per waypoint,
        // which takes seconds on a slow serial link.
        let count_wait = if self.firmware() == Firmware::Inav {
            Duration::from_secs(30)
        } else {
            Duration::from_millis(1500)
        };
        let (items, _) = download_exchange(
            mt,
            sys,
            comp,
            3,
            count_wait,
            &|m| self.send(m),
            &mut |wait| match sub.0.recv_timeout(wait) {
                Ok(m) => Ok(Some(m)),
                Err(RecvTimeoutError::Timeout) => Ok(None),
                Err(RecvTimeoutError::Disconnected) => Err(Error::NotConnected),
            },
            &|done, total| {
                self.emit(CoreEvent::MissionProgress {
                    kind: kind.as_str(),
                    op: "download",
                    done,
                    total,
                })
            },
        )
        .inspect_err(|_| self.mission_progress_over(kind, "download"))?;
        let items: Vec<MissionItem> = items.iter().map(from_item_int).collect();
        if kind == MissionType::Mission && self.firmware() == Firmware::Px4 {
            let t = self.telemetry();
            return Ok(crate::mission::px4_incoming(
                items,
                (t.home_lat, t.home_lon, t.home_alt as f64),
            ));
        }
        Ok(items)
    }

    /// Resume an interrupted mission on the ground (after an RTL, a battery
    /// swap or a landing part way): download the vehicle's mission, rebuild it
    /// to start again at item `from` (home, takeoff, the last speed/camera
    /// settings, then `from` on; see `mission_resume`), upload it and read it
    /// back. `expect` is the `mission_resume::fingerprint` of the mission the
    /// offer was made for: a different mission on the vehicle (replaced,
    /// already rebuilt, another vehicle on the same id) is refused, so a cut is
    /// never applied twice or to the wrong plan.
    ///
    /// Refused while armed, checked again right before the upload; a flying
    /// vehicle resumes with `mission_continue_at` instead. Stops if the active
    /// vehicle changes during the download.
    pub fn mission_resume(
        &self,
        from: u16,
        expect: Option<&str>,
    ) -> Result<crate::mission_resume::Resumed, Error> {
        use crate::mission_resume as mr;
        self.require_disarmed()?;
        let kind = self.require_kind()?;
        autopilot::auto_mode(kind.firmware, kind.class)
            .ok_or_else(|| Error::NotForVehicle("mission".into()))?;
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let target = self.require_vehicle()?;
        let items = self.mission_download()?;
        if let Some(fp) = expect {
            if mr::fingerprint(&items) != fp {
                return Err(Error::Rejected(
                    "the mission on the vehicle changed since it stopped".into(),
                ));
            }
        }
        let mut r = mr::rebuild(&items, from).map_err(|e| Error::Rejected(e.to_string()))?;
        // PX4 flies a copter to its takeoff's place after the climb. That was
        // the last launch: take off from where it stands now.
        if kind.firmware == Firmware::Px4 && kind.class == VehicleClass::Copter {
            for it in r.items.iter_mut().filter(|i| mr::is_takeoff(i.command)) {
                (it.x, it.y) = (0.0, 0.0);
            }
        }
        // Still the same vehicle, still on the ground.
        if self.inner.active_gen.load(Ordering::SeqCst) != gen || self.target() != target {
            return Err(Error::VehicleChanged);
        }
        if self.vehicle_kind() != kind {
            return Err(Error::VehicleChanged);
        }
        self.require_disarmed()?;
        self.mission_upload(&r.items)?;
        // The vehicle accepted the mission (MISSION_ACK); reading it back is
        // a check, and a failed read doesn't undo the upload.
        r.verified = match self.mission_download() {
            Ok(back) if back.len() == r.items.len() => {
                r.fingerprint = mr::fingerprint(&back);
                true
            }
            Ok(back) => {
                return Err(Error::Rejected(format!(
                    "the vehicle kept {} items, not {}",
                    back.len(),
                    r.items.len()
                )))
            }
            Err(_) => false,
        };
        Ok(r)
    }

    /// Start the mission now, also from the ground (see `start_mission`).
    pub fn mission_start_now(&self) -> Result<(), Error> {
        self.start_mission()
    }

    /// Continue the mission at item `seq` (UI numbering, home = 0) in the
    /// air: make it the current item, then switch to the mission mode.
    pub fn mission_continue_at(&self, seq: u16) -> Result<(), Error> {
        let kind = self.require_kind()?;
        autopilot::auto_mode(kind.firmware, kind.class)
            .ok_or_else(|| Error::NotForVehicle("mission".into()))?;
        // PX4 missions have no home item: the app's item n is PX4's n - 1.
        let target = if kind.firmware == Firmware::Px4 {
            seq.saturating_sub(1)
        } else {
            seq
        };
        match self.command_long(
            MavCmd::MAV_CMD_DO_SET_MISSION_CURRENT,
            [target as f32, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ) {
            Ok(()) => {}
            Err(Error::Rejected(why)) if why.contains("UNSUPPORTED") => {
                let (sys, comp) = self.require_vehicle()?;
                self.send(&MavMessage::MISSION_SET_CURRENT(MISSION_SET_CURRENT_DATA {
                    seq: target,
                    target_system: sys,
                    target_component: comp,
                }))?;
            }
            Err(e) => return Err(e),
        }
        self.start_mission()
    }

    /// A transfer failed: nothing left to show progress of.
    fn mission_progress_over(&self, kind: MissionType, op: &'static str) {
        self.emit(CoreEvent::MissionProgress {
            kind: kind.as_str(),
            op,
            done: 0,
            total: 0,
        });
    }

    /// Upload a mission. For ArduPilot, item 0 is home and is overwritten by the vehicle.
    pub(crate) fn mission_upload_inner(
        &self,
        items: &[MissionItem],
        kind: MissionType,
    ) -> Result<u32, Error> {
        self.require_mission_protocol(kind)?;
        let mt = mav_mission_type(kind);
        let px4_items;
        let items = if kind == MissionType::Mission && self.firmware() == Firmware::Px4 {
            let start = crate::mission::Px4Start::of(&self.telemetry(), self.vehicle_kind());
            px4_items = crate::mission::px4_outgoing(items, &start);
            &px4_items[..]
        } else {
            items
        };
        let (sys, comp) = self.require_vehicle()?;
        self.require_fast_link()?;
        let _tx = self.inner.tx_lock.lock().unwrap();
        let sub = self.subscribe();
        let total = items.len();
        let px4 = kind == MissionType::Mission && self.firmware() == Firmware::Px4;
        let recv = |wait| match sub.0.recv_timeout(wait) {
            Ok(m) => Ok(Some(m)),
            Err(RecvTimeoutError::Timeout) => Ok(None),
            Err(RecvTimeoutError::Disconnected) => Err(Error::NotConnected),
        };
        let write = || {
            upload_exchange(
                items,
                px4,
                self.firmware() != Firmware::Inav,
                mt,
                sys,
                comp,
                &|m| self.send(m),
                &mut |wait| recv(wait),
                &|done| {
                    self.emit(CoreEvent::MissionProgress {
                        kind: kind.as_str(),
                        op: "upload",
                        done,
                        total,
                    })
                },
            )
        };
        let erasable = kind == MissionType::Fence
            && self.firmware() == Firmware::ArduPilot
            && fence_may_be_erased(items);
        let kept = || {
            fence_kept(FENCE_WATCH, sys, comp, &|m| self.send(m), &mut |wait| {
                recv(wait)
            })
        };
        let id = write()
            .and_then(|id| {
                if !erasable || kept()? {
                    return Ok(id);
                }
                log::warn!(target: "mavcraft::mission", "vehicle {sys} erased its new fence, writing it again");
                let id = write()?;
                if !kept()? {
                    return Err(Error::Rejected("the vehicle erased the fence".into()));
                }
                Ok(id)
            })
        .inspect_err(|_| self.mission_progress_over(kind, "upload"))
        .map_err(|e| match e {
            // PX4's items count from the first real one; the plan keeps home in row 0.
            Error::MissionRejected(r, Some(i), why) if px4 => {
                Error::MissionRejected(r, Some(i + 1), why)
            }
            e => e,
        })?;
        if kind == MissionType::Mission && self.firmware() != Firmware::Px4 {
            let cmds: Vec<u16> = items.iter().map(|i| i.command).collect();
            if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&sys) {
                e.state.set_mission_commands(cmds.clone());
            }
            self.inner.state.lock().unwrap().set_mission_commands(cmds);
        }
        Ok(id)
    }

    pub(crate) fn mission_clear_inner(&self, kind: MissionType) -> Result<(), Error> {
        let mt = mav_mission_type(kind);
        // Not during an upload, whose ACK looks the same, nor across a switch
        // of the active vehicle.
        let _tx = self.inner.tx_lock.lock().unwrap();
        let (sys, comp) = self.require_vehicle()?;
        self.require_mission_protocol(kind)?;
        // iNav has no MSP message that empties its waypoint list.
        if self.firmware() == Firmware::Inav {
            return Err(Error::NotForVehicle("clearing the mission".into()));
        }
        self.require_fast_link()?;
        let sub = self.subscribe();
        for _ in 0..3 {
            // ArduPilot refuses to erase the plan it is flying, PX4 doesn't.
            if kind == MissionType::Mission {
                self.require_disarmed()?;
            }
            self.send(&MavMessage::MISSION_CLEAR_ALL(MISSION_CLEAR_ALL_DATA {
                target_system: sys,
                target_component: comp,
                mission_type: mt,
            }))?;
            if let Some(r) = wait_for(&sub, Duration::from_millis(1500), |m| match m {
                MavMessage::MISSION_ACK(a) if a.mission_type == mt => Some(a.mavtype),
                _ => None,
            }) {
                if r != MavMissionResult::MAV_MISSION_ACCEPTED {
                    return Err(Error::Rejected(format!("{r:?}")));
                }
                if kind == MissionType::Mission {
                    if let Some(e) = self.inner.fleet.lock().unwrap().vehicles.get_mut(&sys) {
                        e.state.set_mission_commands(Vec::new());
                    }
                    self.inner
                        .state
                        .lock()
                        .unwrap()
                        .set_mission_commands(Vec::new());
                }
                return Ok(());
            }
        }
        Err(Error::Timeout("mission clear"))
    }
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(l) = self.link.get_mut().ok().and_then(|l| l.take()) {
            l.halt();
        }
    }
}

/// Watchdogs shared by all links. Holds only a weak reference, so it ends
/// when the last `Gcs` clone is dropped.
fn supervisor_loop(weak: Weak<Inner>) {
    let mut tick = 0u32;
    let mut retries = 0u32;
    loop {
        thread::sleep(Duration::from_millis(100));
        let Some(inner) = weak.upgrade() else { return };
        let g = Gcs {
            inner,
            expect: None,
        };
        g.stream_watchdog(tick, &mut retries);
        if tick % 2 == 0 {
            g.fleet_watchdog();
        }
        if tick % 10 == 5 {
            g.tracker_tick();
        }
        if tick % 10 == 8 {
            g.remote_id_tick();
        }
        if tick % 10 == 3 {
            g.nav_command_tick();
        }
        if tick % 10 == 6 {
            g.high_latency_tick();
        }
        if tick % 5 == 1 {
            g.logbook_tick();
            g.param_edits_tick();
            g.show_cut_texts();
        }
        tick = tick.wrapping_add(1);
    }
}

pub(crate) fn header() -> MavHeader {
    MavHeader {
        system_id: our_sysid() as u32,
        component_id: GCS_COMPID,
        sequence: 0,
    }
}

/// Why the vehicle refused a command, from what it said while answering:
/// the first warning or worse (severity 0..=4) that reads like a refusal
/// ("Mode change to RTL failed: requires position", "PreArm: Need Position
/// Estimate", "Arm: Throttle too high") and that it had not already been
/// repeating (`recent`). Other news that happens to arrive then is not a reason.
pub(crate) fn refusal_reason(said: &[(u8, String)], recent: &[String]) -> Option<String> {
    const WORDS: [&str; 19] = [
        "fail",
        "refus",
        "denied",
        "reject",
        "requires",
        "require ",
        "need",
        "not ",
        "unable",
        "cannot",
        "can't",
        "prearm",
        "arm:",
        "invalid",
        "missing",
        // ArduPilot's motor and compass/motor tests name only what is in the way:
        // "Motor Test: Safety switch", "Arm motors before testing motors.", "Check compass".
        "motor test",
        "testing motors",
        "check compass",
        "compass disabled",
    ];
    said.iter()
        .find(|(sev, text)| {
            let low = text.to_ascii_lowercase();
            *sev <= 4
                && !text.is_empty()
                && !recent.contains(text)
                && WORDS.iter().any(|w| low.contains(w))
        })
        .map(|(_, text)| text.clone())
}

/// What a vehicle's boot clock says about it since the message before.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BootSeen {
    Same,
    /// The clock went back: it restarted.
    Restarted,
    /// The clock is not where the time since then puts it: it restarted while
    /// it was out of reach, or another vehicle with the same id took its place.
    OtherBoot,
}

/// The active vehicle's boot clock as last seen, to tell a restart from
/// messages that arrive out of order.
#[derive(Default)]
pub(crate) struct BootTrack {
    sysid: u8,
    /// `time_boot_ms` last seen and when; `None` before any.
    last: Option<(u32, Instant)>,
    /// The first of a run of messages whose clock doesn't fit `last`. One
    /// alone may be a frame that a stalled link delivers late.
    odd: Option<(u32, Instant)>,
    /// After a restart: the old boot's clock and when the restart was seen.
    /// For a while, frames of the old boot still in flight (at or above the
    /// old clock less a second) are ignored, so they don't count as yet
    /// another restart when the new boot's next frame comes.
    old: Option<(u32, Instant)>,
}

/// A boot clock this far from where it should be is another boot's. The delay
/// of a slow link, and clock drift over a long gap, stay below it.
const OTHER_BOOT: Duration = Duration::from_secs(30);

/// ...once it has run on from there for this long: a link that stalled
/// delivers old frames first and then catches up.
const OTHER_BOOT_FOR: Duration = Duration::from_secs(3);

/// How long after a restart late frames of the old boot are ignored.
const OLD_BOOT_FRAMES: Duration = Duration::from_secs(10);

/// A parameter download gives up after this long without a new parameter.
const PARAM_STALL: Duration = Duration::from_secs(60);

/// A slow parameter download lets missions and other transfers in after this.
const PARAM_HOLD: Duration = Duration::from_secs(120);

/// Whether a parameter download still gets anywhere. A slow radio needs many
/// minutes for the whole list, and that is fine as long as new parameters
/// come. Values that keep coming but bring nothing new (another ground station
/// reading its own) don't count.
struct Progress {
    received: usize,
    since: Instant,
}

impl Progress {
    fn new(now: Instant) -> Self {
        Self {
            received: 0,
            since: now,
        }
    }

    fn stalled(&mut self, received: usize, now: Instant) -> bool {
        if received > self.received {
            self.received = received;
            self.since = now;
        }
        now.duration_since(self.since) > PARAM_STALL
    }
}

impl BootTrack {
    /// One `time_boot_ms` from `sysid`, seen `now`. The clock going back by
    /// more than a second is a restart. A few hundred ms back is a message
    /// reordered on the link; another sysid's clock starts over; 49 days of
    /// `time_boot_ms` wrapping around is ignored.
    pub(crate) fn step(&mut self, sysid: u8, ms: u32, now: Instant) -> BootSeen {
        if self.sysid != sysid {
            *self = BootTrack {
                sysid,
                last: Some((ms, now)),
                ..BootTrack::default()
            };
            return BootSeen::Same;
        }
        if let Some((old, at)) = self.old {
            if now.duration_since(at) > OLD_BOOT_FRAMES {
                self.old = None;
            } else if ms >= old.saturating_sub(1000) {
                return BootSeen::Same;
            }
        }
        let Some((was, at)) = self.last else {
            self.last = Some((ms, now));
            return BootSeen::Same;
        };
        if was < u32::MAX - 60_000 {
            if ms < was && was - ms > 1000 {
                self.old = Some((was, now));
                (self.last, self.odd) = (Some((ms, now)), None);
                return BootSeen::Restarted;
            }
            // How far the clock is from where it would be if it ran on from `then`.
            let off = |(then, at): (u32, Instant)| {
                let due = u128::from(then) + now.duration_since(at).as_millis();
                u128::from(ms).abs_diff(due)
            };
            if off((was, at)) > OTHER_BOOT.as_millis() {
                match self.odd {
                    Some(o) if off(o) <= OTHER_BOOT_FOR.as_millis() => {
                        if now.duration_since(o.1) < OTHER_BOOT_FOR {
                            return BootSeen::Same;
                        }
                        (self.last, self.odd) = (Some((ms, now)), None);
                        return BootSeen::OtherBoot;
                    }
                    _ => {
                        self.odd = Some((ms, now));
                        return BootSeen::Same;
                    }
                }
            }
        }
        (self.last, self.odd) = (Some((ms, now)), None);
        BootSeen::Same
    }
}

#[cfg(test)]
mod progress_tests {
    use super::{Gcs, Progress, PARAM_STALL};
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    #[test]
    fn a_slow_download_goes_on_while_it_brings_something() {
        let t0 = Instant::now();
        let mut p = Progress::new(t0);
        // One parameter every 20 s for an hour.
        for n in 1..=180u32 {
            assert!(!p.stalled(n as usize, t0 + Duration::from_secs(20) * n));
        }
        // The same count from here on: nothing new comes.
        let end = t0 + Duration::from_secs(3600);
        assert!(!p.stalled(180, end + PARAM_STALL));
        assert!(p.stalled(180, end + PARAM_STALL + Duration::from_secs(1)));
    }

    /// A long download no longer keeps a switch waiting: it may not take the
    /// next vehicle's parameters, complete already, for its own.
    #[test]
    fn a_switch_ends_the_download() {
        let gcs = Gcs::new(Arc::new(|_| {}));
        let gen = gcs.inner.active_gen.load(Ordering::SeqCst);
        assert!(gcs.param_progress(gen).is_some());
        gcs.inner.active_gen.fetch_add(1, Ordering::SeqCst);
        assert!(gcs.param_progress(gen).is_none());
    }

    #[test]
    fn nothing_at_all_is_stalled() {
        let t0 = Instant::now();
        let mut p = Progress::new(t0);
        assert!(p.stalled(0, t0 + PARAM_STALL + Duration::from_secs(1)));
    }
}

#[cfg(test)]
mod restart_tests {
    use super::{BootSeen, BootTrack};
    use std::time::{Duration, Instant};

    /// Restarts seen for a sequence of (sysid, time_boot_ms), 100 ms apart.
    fn restarts(seq: &[(u8, u32)]) -> Vec<usize> {
        let mut b = BootTrack::default();
        let t0 = Instant::now();
        seq.iter()
            .enumerate()
            .filter(|(i, (id, ms))| {
                b.step(*id, *ms, t0 + Duration::from_millis(*i as u64 * 100)) == BootSeen::Restarted
            })
            .map(|(i, _)| i)
            .collect()
    }

    #[test]
    fn a_clock_going_back_is_a_restart() {
        // Up for a minute, then a reboot: its first attitude ~3 s after boot.
        assert_eq!(
            restarts(&[(1, 60_000), (1, 60_100), (1, 3_000), (1, 3_100)]),
            [2]
        );
        assert_eq!(restarts(&[(1, 9_000), (1, 0)]), [1]);
    }

    #[test]
    fn late_frames_of_the_old_boot_dont_count_twice() {
        assert_eq!(
            restarts(&[(1, 60_000), (1, 3_000), (1, 59_980), (1, 3_020), (1, 3_120)]),
            [1]
        );
    }

    #[test]
    fn running_on_reordered_or_another_vehicle_is_not() {
        assert!(restarts(&[(1, 60_000), (1, 60_020)]).is_empty());
        // A message reordered on the link.
        assert!(restarts(&[(1, 60_000), (1, 59_700), (1, 60_100)]).is_empty());
        // Another vehicle's clock starts over.
        assert!(restarts(&[(2, 60_000), (1, 3_000)]).is_empty());
        // time_boot_ms wrapping after 49.7 days.
        assert!(restarts(&[(1, u32::MAX - 10), (1, 50)]).is_empty());
    }

    #[test]
    fn a_second_restart_later_is_seen() {
        let mut b = BootTrack::default();
        let t0 = Instant::now();
        let at = |ms| t0 + Duration::from_millis(ms);
        assert_eq!(b.step(1, 60_000, t0), BootSeen::Same);
        assert_eq!(b.step(1, 3_000, at(100)), BootSeen::Restarted);
        // Up for a minute and a half, rebooted again.
        assert_eq!(b.step(1, 90_000, at(87_100)), BootSeen::Same);
        assert_eq!(b.step(1, 2_500, at(88_000)), BootSeen::Restarted);
    }

    #[test]
    fn a_clock_that_runs_on_elsewhere_after_a_gap_is_another_boot() {
        // Last heard at 60 s, then five messages a second apart from `ms` on.
        let seen = |ms: u32, after_s: u64| -> Vec<BootSeen> {
            let mut b = BootTrack::default();
            let t0 = Instant::now();
            b.step(1, 60_000, t0);
            (0..5)
                .map(|i| {
                    b.step(
                        1,
                        ms + i * 1000,
                        t0 + Duration::from_secs(after_s + u64::from(i)),
                    )
                })
                .collect()
        };
        let same = vec![BootSeen::Same; 5];
        let mut other = same.clone();
        other[3] = BootSeen::OtherBoot;
        // Out of reach for five minutes: still running, or a little off.
        assert_eq!(seen(360_000, 300), same);
        assert_eq!(seen(340_000, 300), same);
        // Its battery was swapped meanwhile.
        assert_eq!(seen(200_000, 300), other);
        // Another one with the same id, up for an hour.
        assert_eq!(seen(3_600_000, 5), other);
    }

    #[test]
    fn a_stalled_link_catching_up_is_not_another_boot() {
        let mut b = BootTrack::default();
        let t0 = Instant::now();
        b.step(1, 60_000, t0);
        // A minute of frames held back comes all at once, then live ones.
        for i in 1..=60 {
            let now = t0 + Duration::from_millis(60_000 + u64::from(i) * 20);
            assert_eq!(b.step(1, 60_000 + i * 1000, now), BootSeen::Same);
        }
        for i in 2..20 {
            let now = t0 + Duration::from_secs(60 + u64::from(i));
            assert_eq!(b.step(1, 120_000 + i * 1000, now), BootSeen::Same);
        }
    }
}

#[cfg(test)]
mod refusal_tests {
    use super::refusal_reason;

    fn said(list: &[(u8, &str)]) -> Vec<(u8, String)> {
        list.iter().map(|(s, t)| (*s, t.to_string())).collect()
    }

    #[test]
    fn picks_the_reason() {
        let s = said(&[
            (3, "Yaw Imbalance 40%"),
            (4, "Mode change to RTL failed: requires position"),
        ]);
        assert_eq!(
            refusal_reason(&s, &[]).as_deref(),
            Some("Mode change to RTL failed: requires position")
        );
        let s = said(&[(2, "PreArm: Need Position Estimate")]);
        assert_eq!(
            refusal_reason(&s, &[]).as_deref(),
            Some("PreArm: Need Position Estimate")
        );
    }

    #[test]
    fn names_what_is_missing() {
        // ArduCopter says why AUTO failed just before the generic line.
        let s = said(&[
            (2, "Auto: Missing Takeoff Cmd"),
            (4, "Mode change to Auto failed: init failed"),
        ]);
        assert_eq!(
            refusal_reason(&s, &[]).as_deref(),
            Some("Auto: Missing Takeoff Cmd")
        );
    }

    #[test]
    fn knows_what_stops_a_motor_test() {
        // ArduCopter, Rover and Sub: the text names the cause without any "failed" or "not".
        for why in [
            "Motor Test: Safety switch",
            "Motor Test: Motor Emergency Stopped",
            "Motor Test: Check frame class and type",
            "Arm motors before testing motors.",
            "10 second cooldown required after motor test",
            "Check compass",
            "Compass disabled",
        ] {
            let s = said(&[(6, "starting motor test"), (2, why)]);
            assert_eq!(refusal_reason(&s, &[]).as_deref(), Some(why));
        }
    }

    #[test]
    fn skips_chatter_and_info() {
        // Said every few seconds already: not why this command failed.
        let nag = "Failed to create log directory /APM/LOGS : ENOSPC".to_string();
        let s = said(&[(4, &nag), (6, "Mode change to RTL failed: info only")]);
        assert_eq!(refusal_reason(&s, std::slice::from_ref(&nag)), None);
        assert_eq!(refusal_reason(&said(&[(4, "Battery 12.3 V")]), &[]), None);
    }
}

/// Message ids behind tuning graph keys (`MESSAGE.field`, `MESSAGE#n.field`),
/// always with ATTITUDE (30) and PID_TUNING (194). Never HEARTBEAT.
pub(crate) fn scope_message_ids(keys: &[String]) -> Vec<u32> {
    let mut ids = vec![30, 194];
    for k in keys {
        let name = k.split(['#', '.']).next().unwrap_or_default();
        if let Some(id) = <MavMessage as mavlink::Message>::message_id_from_name(name) {
            if id != 0 && !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    ids
}

/// Log the vehicle's answer to one SET_MESSAGE_INTERVAL the graph sent.
fn log_interval_ack(sub: &Sub, id: u32, hz: f32) {
    let ack = wait_for(sub, Duration::from_secs(1), |m| match m {
        MavMessage::COMMAND_ACK(a) if a.command == MavCmd::MAV_CMD_SET_MESSAGE_INTERVAL => {
            Some(a.result)
        }
        _ => None,
    });
    match ack {
        Some(result) => log::info!("tuning graph: {} at {hz} Hz: {result:?}", msg_name(id)),
        None => log::info!("tuning graph: {} at {hz} Hz: no answer", msg_name(id)),
    }
}

fn msg_name(id: u32) -> String {
    <MavMessage as mavlink::Message>::default_message_from_id(id)
        .map(|m| mavlink::Message::message_name(&m).to_string())
        .unwrap_or_else(|| id.to_string())
}

/// How long to wait for the answer to a parameter write or read.
const PARAM_ANSWER: Duration = Duration::from_millis(1500);

/// Write a parameter with `set` and wait for an `answer` that is the `same`
/// value. An answer with another value is no refusal yet: a download or an
/// earlier read can have sent the old value just before the write arrived.
/// So `read` it again, and call it refused when only other values come.
fn write_param(
    name: &str,
    same: &dyn Fn(f64) -> bool,
    set: &dyn Fn() -> Result<(), Error>,
    read: &dyn Fn() -> Result<(), Error>,
    answer: &dyn Fn(Duration) -> Option<f64>,
) -> Result<f64, Error> {
    for _ in 0..3 {
        set()?;
        let Some(v) = answer(PARAM_ANSWER) else {
            continue;
        };
        if same(v) {
            return Ok(v);
        }
        read()?;
        let mut kept = None;
        let deadline = Instant::now() + PARAM_ANSWER;
        while let Some(v) = deadline
            .checked_duration_since(Instant::now())
            .and_then(answer)
        {
            if same(v) {
                return Ok(v);
            }
            kept = Some(v);
        }
        if let Some(kept) = kept {
            return Err(Error::ParamNotStored(name.into(), kept));
        }
    }
    Err(Error::Timeout("parameter write"))
}

pub(crate) fn wait_for<T>(
    sub: &Sub,
    timeout: Duration,
    mut f: impl FnMut(&MavMessage) -> Option<T>,
) -> Option<T> {
    let deadline = Instant::now() + timeout;
    loop {
        let left = deadline.checked_duration_since(Instant::now())?;
        match sub.0.recv_timeout(left) {
            Ok(m) => {
                if let Some(v) = f(&m) {
                    return Some(v);
                }
            }
            Err(_) => return None,
        }
    }
}

pub(crate) fn mav_mission_type(kind: MissionType) -> MavMissionType {
    match kind {
        MissionType::Mission => MavMissionType::MAV_MISSION_TYPE_MISSION,
        MissionType::Fence => MavMissionType::MAV_MISSION_TYPE_FENCE,
        MissionType::Rally => MavMissionType::MAV_MISSION_TYPE_RALLY,
    }
}

/// The MISSION_COUNT, MISSION_REQUEST(_INT), MISSION_ITEM_INT, MISSION_ACK
/// exchange of an upload, over any channel. `send` puts a message out;
/// `recv` waits up to the given time for the next message from the vehicle
/// (`None` when nothing came). `progress` gets the number of items sent so
/// far, and the total once the vehicle accepted.
///
/// `lossy`: messages can get lost on the way, so an unanswered one is sent
/// again. Not for an iNav board: its bridge is in this process and may be busy
/// on the serial port for a while, and would do repeated work twice.
#[allow(clippy::too_many_arguments)]
pub(crate) fn upload_exchange(
    items: &[MissionItem],
    px4: bool,
    lossy: bool,
    mt: MavMissionType,
    sys: u8,
    comp: u8,
    send: &dyn Fn(&MavMessage) -> Result<(), Error>,
    recv: &mut dyn FnMut(Duration) -> Result<Option<MavMessage>, Error>,
    progress: &dyn Fn(usize),
) -> Result<u32, Error> {
    upload_exchange_within(
        (UPLOAD_STALL, UPLOAD_CHECK),
        items,
        px4,
        lossy,
        mt,
        sys,
        comp,
        send,
        recv,
        progress,
    )
}

/// The next message `f` wants, or `None` after `timeout`.
fn wait_message(
    recv: &mut dyn FnMut(Duration) -> Result<Option<MavMessage>, Error>,
    timeout: Duration,
    f: impl Fn(&MavMessage) -> bool,
) -> Result<Option<MavMessage>, Error> {
    let end = Instant::now() + timeout;
    while let Some(left) = end.checked_duration_since(Instant::now()) {
        match recv(left)? {
            Some(m) if f(&m) => return Ok(Some(m)),
            _ => {}
        }
    }
    Ok(None)
}

/// Ask how long a mission, fence or rally list is, up to `tries` times: its
/// length and id, or `None` without an answer.
fn ask_count(
    mt: MavMissionType,
    sys: u8,
    comp: u8,
    tries: usize,
    wait: Duration,
    send: &dyn Fn(&MavMessage) -> Result<(), Error>,
    recv: &mut dyn FnMut(Duration) -> Result<Option<MavMessage>, Error>,
) -> Result<Option<(u16, u32)>, Error> {
    for _ in 0..tries {
        send(&MavMessage::MISSION_REQUEST_LIST(
            MISSION_REQUEST_LIST_DATA {
                target_system: sys,
                target_component: comp,
                mission_type: mt,
            },
        ))?;
        if let Some(MavMessage::MISSION_COUNT(c)) = wait_message(
            recv,
            wait,
            |m| matches!(m, MavMessage::MISSION_COUNT(c) if c.mission_type == mt),
        )? {
            return Ok(Some((c.count, c.opaque_id)));
        }
    }
    Ok(None)
}

/// Whether ArduPilot (seen in 4.6 and 4.7) may erase this fence right after
/// storing it. It keeps the number of corners and circles in FENCE_TOTAL, as 0
/// when there are fewer than three, and takes a change to 0 for an old ground
/// station's way to delete the fence. So one or two circles are gone when the
/// fence before had more. Written again they stay, as the 0 no longer changes.
fn fence_may_be_erased(items: &[MissionItem]) -> bool {
    // 5000, the return point, is not counted.
    !items.is_empty() && items.iter().filter(|i| i.command != 5000).count() < 3
}

/// ArduPilot looks at FENCE_TOTAL several times a second.
const FENCE_WATCH: Duration = Duration::from_millis(1500);

/// Whether the vehicle still has a fence `watch` after it took one.
fn fence_kept(
    watch: Duration,
    sys: u8,
    comp: u8,
    send: &dyn Fn(&MavMessage) -> Result<(), Error>,
    recv: &mut dyn FnMut(Duration) -> Result<Option<MavMessage>, Error>,
) -> Result<bool, Error> {
    let mt = MavMissionType::MAV_MISSION_TYPE_FENCE;
    let until = Instant::now() + watch;
    loop {
        let last = Instant::now() >= until;
        let (n, _) = ask_count(mt, sys, comp, 5, Duration::from_millis(1500), send, recv)?
            .ok_or(Error::Timeout("mission count"))?;
        if n == 0 || last {
            return Ok(n > 0);
        }
        wait_message(recv, Duration::from_millis(250), |_| false)?;
    }
}

/// Read a mission, fence or rally list: its items as the vehicle sends them,
/// and the list's id (0 when the vehicle gives none). The vehicle is asked for
/// the length up to `tries` times, `count_wait` each. `send` and `recv` as for
/// `upload_exchange`; `progress` gets the items read and their total.
#[allow(clippy::too_many_arguments)]
fn download_exchange(
    mt: MavMissionType,
    sys: u8,
    comp: u8,
    tries: usize,
    count_wait: Duration,
    send: &dyn Fn(&MavMessage) -> Result<(), Error>,
    recv: &mut dyn FnMut(Duration) -> Result<Option<MavMessage>, Error>,
    progress: &dyn Fn(usize, usize),
) -> Result<(Vec<MISSION_ITEM_INT_DATA>, u32), Error> {
    let count = ask_count(mt, sys, comp, tries, count_wait, send, recv)?;
    let (count, id) = count.ok_or(Error::Timeout("mission count"))?;
    let mut items = Vec::with_capacity(count as usize);
    for seq in 0..count {
        let mut got = None;
        for _ in 0..5 {
            send(&MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
                seq,
                target_system: sys,
                target_component: comp,
                mission_type: mt,
            }))?;
            if let Some(MavMessage::MISSION_ITEM_INT(it)) = wait_message(
                recv,
                Duration::from_millis(1000),
                |m| matches!(m, MavMessage::MISSION_ITEM_INT(it) if it.seq == seq && it.mission_type == mt),
            )? {
                got = Some(it);
                break;
            }
        }
        items.push(got.ok_or(Error::Timeout("mission item"))?);
        progress(items.len(), count as usize);
    }
    send(&MavMessage::MISSION_ACK(MISSION_ACK_DATA {
        target_system: sys,
        target_component: comp,
        mavtype: MavMissionResult::MAV_MISSION_ACCEPTED,
        mission_type: mt,
        ..Default::default()
    }))?;
    Ok((items, id))
}

/// Whether the vehicle holds the item that was sent. Vehicles store less than
/// they are sent (heights in cm, whole numbers, 0 for a field the command
/// doesn't use), so small differences and a 0 don't count.
fn same_item(sent: &MISSION_ITEM_INT_DATA, held: &MISSION_ITEM_INT_DATA) -> bool {
    let command = crate::newcmd::command_of(sent);
    if command != crate::newcmd::command_of(held) {
        return false;
    }
    let params = [
        (sent.param1, held.param1),
        (sent.param2, held.param2),
        (sent.param3, held.param3),
    ];
    if params
        .iter()
        .any(|(s, h)| h.is_finite() && *h != 0.0 && (s - h).abs() >= 1.0)
    {
        return false;
    }
    // Fence corners and rally points come back in the frame the vehicle keeps
    // them in; a mission item's height is measured from what was asked for.
    let mission = sent.mission_type == MavMissionType::MAV_MISSION_TYPE_MISSION;
    !crate::mission::has_place(command)
        || (sent.x.abs_diff(held.x) <= 10
            && sent.y.abs_diff(held.y) <= 10
            && (sent.z - held.z).abs() < 0.1
            && (!mission || height_from(sent.frame) == height_from(held.frame)))
}

/// What a frame's height is measured from: the sea, home or the ground.
fn height_from(f: MavFrame) -> MavFrame {
    match f {
        MavFrame::MAV_FRAME_GLOBAL_INT => MavFrame::MAV_FRAME_GLOBAL,
        MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT_INT => MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT,
        MavFrame::MAV_FRAME_GLOBAL_TERRAIN_ALT_INT => MavFrame::MAV_FRAME_GLOBAL_TERRAIN_ALT,
        f => f,
    }
}

/// How long the vehicle may be silent after the last item before the upload
/// reads the plan back. The vehicle asks again within a second for an item it
/// didn't get.
const UPLOAD_CHECK: Duration = Duration::from_millis(2500);

/// How long an upload goes on without the vehicle asking for a further item.
/// The vehicle asks again for one it didn't get, and gives up itself sooner
/// than this (ArduPilot after 8 s, PX4 after 5 s). There is no limit on the
/// whole upload: a long plan over a slow link takes as long as it takes.
const UPLOAD_STALL: Duration = Duration::from_secs(15);

#[allow(clippy::too_many_arguments)]
fn upload_exchange_within(
    (stall, check): (Duration, Duration),
    items: &[MissionItem],
    px4: bool,
    lossy: bool,
    mt: MavMissionType,
    sys: u8,
    comp: u8,
    send: &dyn Fn(&MavMessage) -> Result<(), Error>,
    recv: &mut dyn FnMut(Duration) -> Result<Option<MavMessage>, Error>,
    progress: &dyn Fn(usize),
) -> Result<u32, Error> {
    let total = items.len();
    // What the vehicle said meanwhile: ArduPilot often explains a refusal in a
    // status text next to its MISSION_ACK.
    let mut heard = Heard::default();
    // The item the vehicle asked for last: the one a refusal is about.
    let mut last: Option<u16> = None;
    let send_count = || {
        send(&MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
            count: total as u16,
            target_system: sys,
            target_component: comp,
            mission_type: mt,
            ..Default::default()
        }))
    };
    send_count()?;
    let mut last_progress = Instant::now();
    let mut last_activity = Instant::now();
    let mut count_resends = 0;
    let mut highest = 0usize;
    // A message about this upload that came while the plan was read back.
    let mut held = None;
    // The last thing the vehicle said was that an item came out of turn.
    let mut out_of_turn = false;
    loop {
        if last_progress.elapsed() > stall {
            return Err(if out_of_turn {
                let code = MavMissionResult::MAV_MISSION_INVALID_SEQUENCE;
                Error::MissionRejected(format!("{code:?}"), last, None)
            } else {
                Error::Timeout("mission upload")
            });
        }
        // Telemetry keeps coming whatever happens to the upload, so these
        // don't wait for the link to be quiet.
        if lossy && highest == 0 && last_activity.elapsed() > Duration::from_millis(1500) {
            if count_resends >= 4 {
                return Err(Error::Timeout("mission upload"));
            }
            count_resends += 1;
            last_activity = Instant::now();
            send_count()?;
        }
        if lossy && total > 0 && highest == total && last_activity.elapsed() > check {
            // Everything was sent and the vehicle asks for nothing: it has the
            // plan, and its MISSION_ACK got lost. It sends that only once.
            let mut stopped = false;
            let back = download_exchange(
                mt,
                sys,
                comp,
                3,
                Duration::from_millis(1500),
                send,
                &mut |wait| {
                    let m = recv(wait)?;
                    let still_going = match &m {
                        Some(MavMessage::MISSION_REQUEST_INT(r)) => r.mission_type == mt,
                        Some(MavMessage::MISSION_REQUEST(r)) => r.mission_type == mt,
                        Some(MavMessage::MISSION_ACK(a)) if a.mission_type == mt => {
                            // ArduPilot refuses to be read during an upload.
                            if a.mavtype == MavMissionResult::MAV_MISSION_DENIED {
                                stopped = true;
                                return Err(Error::Cancelled);
                            }
                            true
                        }
                        _ => false,
                    };
                    if still_going {
                        stopped = true;
                        held = m;
                        return Err(Error::Cancelled);
                    }
                    Ok(m)
                },
                &|_, _| {},
            );
            match back {
                Ok((back, id)) => {
                    // ArduPilot puts its own home in row 0.
                    let own = usize::from(!px4 && mt == MavMissionType::MAV_MISSION_TYPE_MISSION);
                    let same = back.len() == total
                        && items.iter().zip(&back).skip(own).all(|(it, b)| {
                            to_item_int(it, px4, sys, comp).is_ok_and(|mut a| {
                                a.mission_type = mt;
                                same_item(&a, b)
                            })
                        });
                    if !same {
                        return Err(Error::Timeout("mission upload"));
                    }
                    progress(total);
                    return Ok(id);
                }
                Err(Error::Timeout(_)) => last_activity = Instant::now(),
                Err(Error::Cancelled) if stopped => last_activity = Instant::now(),
                Err(e) => return Err(e),
            }
        }
        let msg = match held.take() {
            Some(m) => m,
            None => match recv(Duration::from_millis(200))? {
                Some(m) => m,
                None => continue,
            },
        };
        let seq = match &msg {
            MavMessage::MISSION_REQUEST_INT(r) if r.mission_type == mt => Some(r.seq),
            MavMessage::MISSION_REQUEST(r) if r.mission_type == mt => Some(r.seq),
            m @ MavMessage::STATUSTEXT(_) => {
                heard.hear(m);
                None
            }
            // On a slow link the vehicle asks again before the answer is there,
            // and ArduPilot says this about the second copy of an item it has.
            // It goes on with the upload, so this does too. From an INAV board
            // it is a refusal: a jump that INAV can't make.
            MavMessage::MISSION_ACK(a)
                if lossy
                    && a.mission_type == mt
                    && a.mavtype == MavMissionResult::MAV_MISSION_INVALID_SEQUENCE =>
            {
                out_of_turn = true;
                None
            }
            MavMessage::MISSION_ACK(a) if a.mission_type == mt => {
                return match a.mavtype {
                    MavMissionResult::MAV_MISSION_ACCEPTED => {
                        progress(total);
                        Ok(a.opaque_id)
                    }
                    r => {
                        // The reason, when given, comes within a moment of the ACK.
                        let until = Instant::now() + Duration::from_millis(400);
                        while refusal_reason(&heard.said, &[]).is_none() && Instant::now() < until {
                            match recv(until.saturating_duration_since(Instant::now())) {
                                Ok(Some(m)) => heard.hear(&m),
                                Ok(None) => {}
                                Err(_) => break,
                            }
                        }
                        if refusal_reason(&heard.said, &[]).is_none() {
                            heard.finish();
                        }
                        // `last` is None when it refused before asking for any item:
                        // about the whole plan (too many items, busy, denied).
                        Err(Error::MissionRejected(
                            format!("{r:?}"),
                            last,
                            refusal_reason(&heard.said, &[]),
                        ))
                    }
                };
            }
            _ => None,
        };
        if let Some(seq) = seq {
            last = Some(seq);
            out_of_turn = false;
            last_activity = Instant::now();
            let it = items
                .get(seq as usize)
                .ok_or_else(|| Error::Rejected(format!("vehicle asked for item {seq}")))?;
            let mut out = to_item_int(it, px4, sys, comp)?;
            out.mission_type = mt;
            send(&MavMessage::MISSION_ITEM_INT(out))?;
            if seq as usize + 1 > highest {
                highest = seq as usize + 1;
                last_progress = Instant::now();
                progress(highest);
            }
        }
    }
}

pub(crate) fn from_item_int(it: &MISSION_ITEM_INT_DATA) -> MissionItem {
    let (current, autocontinue) = crate::newcmd::flags_of(it);
    let command = crate::newcmd::command_of(it);
    MissionItem {
        seq: it.seq,
        frame: it.frame as u8,
        command,
        current: current != 0,
        autocontinue: autocontinue != 0,
        param1: it.param1,
        param2: it.param2,
        param3: it.param3,
        param4: it.param4,
        x: crate::mission::xy_from_wire(command, it.x),
        y: crate::mission::xy_from_wire(command, it.y),
        z: it.z,
    }
}

/// A parameter value the autopilot accepts. NaN means "unchanged" or "use the
/// default" only where the command defines it (yaw, param 4, and VTOL land's
/// approach altitude). ArduPilot rejects a NaN anywhere else
/// (MAV_MISSION_INVALID_PARAMn), so it is sent as 0.
fn mission_param(command: u16, px4: bool, index: usize, v: f32) -> f32 {
    use crate::mission::{has_yaw, px4_yaw};
    const NAV_VTOL_LAND: u16 = 85;
    let nan_ok = match index {
        2 => command == NAV_VTOL_LAND,
        3 => has_yaw(command) || (px4 && px4_yaw(command)),
        _ => false,
    };
    if v.is_nan() && !nan_ok {
        0.0
    } else {
        v
    }
}

pub(crate) fn to_item_int(
    it: &MissionItem,
    px4: bool,
    sys: u8,
    comp: u8,
) -> Result<MISSION_ITEM_INT_DATA, Error> {
    let p = |i: usize, v: f32| mission_param(it.command, px4, i, v);
    let mut out = MISSION_ITEM_INT_DATA {
        param1: p(0, it.param1),
        param2: p(1, it.param2),
        param3: p(2, it.param3),
        param4: p(3, it.param4),
        x: crate::mission::xy_to_wire(it.command, it.x),
        y: crate::mission::xy_to_wire(it.command, it.y),
        z: it.z,
        seq: it.seq,
        target_system: sys,
        target_component: comp,
        frame: MavFrame::from_u8(it.frame).unwrap_or(MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT),
        current: it.current as u8,
        autocontinue: it.autocontinue as u8,
        ..Default::default()
    };
    if !crate::newcmd::set_command(&mut out, it.command) {
        return Err(Error::Rejected(format!("unknown command {}", it.command)));
    }
    Ok(out)
}

/// Map of the vehicle's parameters grouped by prefix, for the parameter tree.
pub fn group_params(params: &[Param]) -> BTreeMap<String, Vec<Param>> {
    let mut groups: BTreeMap<String, Vec<Param>> = BTreeMap::new();
    for p in params {
        groups
            .entry(params::group_of(&p.name).to_string())
            .or_default()
            .push(p.clone());
    }
    groups
}

#[cfg(test)]
mod param_write_tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;

    /// Writes 5 with these answers (None: nothing comes); the result, and how
    /// often it was written and read.
    fn write(answers: &[Option<f64>]) -> (Result<f64, Error>, usize, usize) {
        let left: RefCell<VecDeque<_>> = RefCell::new(answers.iter().copied().collect());
        let (sets, reads) = (Cell::new(0), Cell::new(0));
        let r = write_param(
            "P",
            &|v| v == 5.0,
            &|| {
                sets.set(sets.get() + 1);
                Ok(())
            },
            &|| {
                reads.set(reads.get() + 1);
                Ok(())
            },
            &|_| left.borrow_mut().pop_front().flatten(),
        );
        (r, sets.get(), reads.get())
    }

    #[test]
    fn old_values_on_their_way_are_no_refusal() {
        assert!(matches!(write(&[Some(5.0)]), (Ok(_), 1, 0)));
        // A download and a read both sent the old value before the write came.
        let r = write(&[Some(3.0), Some(3.0), Some(5.0)]);
        assert!(matches!(r, (Ok(_), 1, 1)));
    }

    #[test]
    fn only_other_values_are_a_refusal() {
        let (r, sets, reads) = write(&[Some(3.0), Some(3.0), None]);
        assert!(matches!(r, Err(Error::ParamNotStored(_, v)) if v == 3.0));
        assert_eq!((sets, reads), (1, 1));
    }

    #[test]
    fn a_lost_write_is_sent_again() {
        // Nothing comes back; then an old value and nothing after the read.
        let r = write(&[None, Some(3.0), None, Some(5.0)]);
        assert!(matches!(r, (Ok(_), 3, 1)));
        assert!(matches!(write(&[]), (Err(Error::Timeout(_)), 3, 0)));
    }
}

#[cfg(test)]
mod mission_param_tests {
    use super::*;
    use crate::mission::cmd;

    #[test]
    fn nan_only_where_the_command_allows_it() {
        // Waypoint yaw NaN means "keep heading": sent as is.
        let wp = MissionItem::waypoint(1, 1.0, 2.0, 10.0);
        assert!(to_item_int(&wp, false, 1, 1).unwrap().param4.is_nan());
        // RTL has no yaw: ArduPilot rejects NaN there, so it goes out as 0.
        let rtl = MissionItem {
            command: cmd::NAV_RETURN_TO_LAUNCH,
            param1: f32::NAN,
            ..MissionItem::waypoint(2, 0.0, 0.0, 0.0)
        };
        let out = to_item_int(&rtl, false, 1, 1).unwrap();
        assert_eq!(out.param1, 0.0);
        assert_eq!(out.param4, 0.0);
        // A timed loiter has one on PX4 only.
        let loiter = MissionItem {
            command: cmd::NAV_LOITER_TIME,
            ..wp
        };
        assert_eq!(to_item_int(&loiter, false, 1, 1).unwrap().param4, 0.0);
        assert!(to_item_int(&loiter, true, 1, 1).unwrap().param4.is_nan());
    }

    #[test]
    fn parameters_5_and_6_are_scaled_only_for_a_place() {
        let item = |command, x, y| MissionItem {
            command,
            ..MissionItem::waypoint(1, x, y, 0.0)
        };
        // Mission Planner's camera row: shutter (parameter 5) 1, in a file as 1.0.
        let shot = to_item_int(&item(203, 1.0, 0.0), false, 1, 1).unwrap();
        assert_eq!((shot.x, shot.y), (1, 0));
        let back = from_item_int(&shot);
        assert_eq!((back.x, back.y), (1.0, 0.0));
        assert!(!back.has_position());
        // A script's arguments may be negative.
        let script = to_item_int(&item(42702, -3.0, 200.0), false, 1, 1).unwrap();
        assert_eq!((script.x, script.y), (-3, 200));
        // Saved by an older version, which divided it by 1e7.
        assert_eq!(
            to_item_int(&item(203, 0.0000001, 0.0), false, 1, 1)
                .unwrap()
                .x,
            1
        );
        // A place is still degrees × 1e7, for a waypoint, a camera target and
        // a command newer than the library (ArduPilot 4.8's fence around home).
        for command in [16, 195, 189, 5001, 5005, 5100] {
            let it = item(command, -35.3632621, 149.1652374);
            let out = to_item_int(&it, false, 1, 1).unwrap();
            assert_eq!((out.x, out.y), (-353_632_621, 1_491_652_374), "{command}");
            assert_eq!((from_item_int(&out).x, from_item_int(&out).y), (it.x, it.y));
        }
    }
}

#[cfg(test)]
mod upload_exchange_tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;

    fn request(seq: u16) -> MavMessage {
        MavMessage::MISSION_REQUEST_INT(MISSION_REQUEST_INT_DATA {
            seq,
            ..Default::default()
        })
    }

    fn ack(r: MavMissionResult, opaque_id: u32) -> MavMessage {
        MavMessage::MISSION_ACK(MISSION_ACK_DATA {
            mavtype: r,
            opaque_id,
            ..Default::default()
        })
    }

    fn text(sev: MavSeverity, s: &str) -> MavMessage {
        MavMessage::STATUSTEXT(STATUSTEXT_DATA {
            severity: sev,
            text: s.into(),
            ..Default::default()
        })
    }

    /// Run the exchange against a vehicle that answers with `script`, in order.
    fn exchange(script: Vec<MavMessage>) -> (Result<u32, Error>, Vec<usize>) {
        let items: Vec<MissionItem> = (0..3)
            .map(|i| MissionItem::waypoint(i, 1.0, 2.0, 10.0))
            .collect();
        let mut q: VecDeque<MavMessage> = script.into();
        let seen = RefCell::new(Vec::new());
        let r = upload_exchange(
            &items,
            false,
            true,
            MavMissionType::MAV_MISSION_TYPE_MISSION,
            1,
            1,
            &|_| Ok(()),
            &mut |_| Ok(q.pop_front()),
            &|n| seen.borrow_mut().push(n),
        );
        (r, seen.into_inner())
    }

    #[test]
    fn accepted_gives_the_plan_id_and_full_progress() {
        let (r, seen) = exchange(vec![
            request(0),
            request(1),
            request(2),
            ack(MavMissionResult::MAV_MISSION_ACCEPTED, 0xBEEF),
        ]);
        assert_eq!(r.unwrap(), 0xBEEF);
        assert_eq!(seen, vec![1, 2, 3, 3]);
    }

    /// Upload `n` items to a vehicle that asks for `asks(k)` in its k-th
    /// request, each 10 ms after the last, with a stall limit of 500 ms.
    fn slowly(n: u16, asks: impl Fn(u16) -> Option<u16>) -> Result<u32, Error> {
        let items: Vec<MissionItem> = (0..n)
            .map(|i| MissionItem::waypoint(i, 1.0, 2.0, 10.0))
            .collect();
        let mut k = 0;
        upload_exchange_within(
            (Duration::from_millis(500), Duration::from_secs(9)),
            &items,
            false,
            true,
            MavMissionType::MAV_MISSION_TYPE_MISSION,
            1,
            1,
            &|_| Ok(()),
            &mut |_| {
                std::thread::sleep(Duration::from_millis(10));
                k += 1;
                Ok(Some(match asks(k - 1) {
                    Some(seq) => request(seq),
                    None => ack(MavMissionResult::MAV_MISSION_ACCEPTED, 7),
                }))
            },
            &|_| {},
        )
    }

    #[test]
    fn a_slow_link_takes_as_long_as_it_takes() {
        // Every item asked for twice: well past the limit in all.
        let r = slowly(40, |k| (k < 80).then_some(k / 2));
        assert_eq!(r.unwrap(), 7);
    }

    #[test]
    fn gives_up_when_the_vehicle_gets_no_further() {
        let r = slowly(20, |_| Some(3));
        assert!(matches!(r, Err(Error::Timeout(_))), "{r:?}");
        // Going back and forth is no further either.
        let r = slowly(20, |k| Some(k % 2));
        assert!(matches!(r, Err(Error::Timeout(_))), "{r:?}");
    }

    /// A vehicle whose telemetry never pauses. It loses the first `lose_count`
    /// MISSION_COUNTs, and its MISSION_ACK never arrives. `holds` turns a sent
    /// item into the one it stored.
    fn lossy_vehicle(
        lose_count: usize,
        lossy: bool,
        holds: impl Fn(MISSION_ITEM_INT_DATA) -> MISSION_ITEM_INT_DATA,
    ) -> (Result<u32, Error>, usize) {
        let items: Vec<MissionItem> = (0..3)
            .map(|i| MissionItem::waypoint(i, 1.0, 2.0, 10.0))
            .collect();
        let out = RefCell::new(VecDeque::new());
        let stored = RefCell::new(Vec::new());
        let counts = std::cell::Cell::new(0);
        let r = upload_exchange_within(
            (Duration::from_secs(4), Duration::from_millis(100)),
            &items,
            false,
            lossy,
            MavMissionType::MAV_MISSION_TYPE_MISSION,
            1,
            1,
            &|m| {
                let mut out = out.borrow_mut();
                let mut stored = stored.borrow_mut();
                match m {
                    MavMessage::MISSION_COUNT(_) => {
                        counts.set(counts.get() + 1);
                        if counts.get() > lose_count {
                            out.push_back(request(0));
                        }
                    }
                    MavMessage::MISSION_ITEM_INT(it) => {
                        stored.push(holds(it.clone()));
                        if it.seq < 2 {
                            out.push_back(request(it.seq + 1));
                        }
                    }
                    MavMessage::MISSION_REQUEST_LIST(_) => {
                        out.push_back(MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
                            count: stored.len() as u16,
                            opaque_id: 9,
                            ..Default::default()
                        }))
                    }
                    MavMessage::MISSION_REQUEST_INT(r) => {
                        out.push_back(MavMessage::MISSION_ITEM_INT(stored[r.seq as usize].clone()))
                    }
                    _ => {}
                }
                Ok(())
            },
            &mut |_| {
                std::thread::sleep(Duration::from_millis(5));
                Ok(Some(out.borrow_mut().pop_front().unwrap_or_else(|| {
                    text(MavSeverity::MAV_SEVERITY_INFO, "telemetry")
                })))
            },
            &|_| {},
        );
        (r, counts.get())
    }

    #[test]
    fn a_lost_count_is_sent_again_while_telemetry_comes_in() {
        let (r, counts) = lossy_vehicle(1, true, |it| it);
        assert_eq!(r.unwrap(), 9);
        assert_eq!(counts, 2);
    }

    #[test]
    fn a_lost_ack_is_made_up_for_by_reading_the_plan_back() {
        // Stored in its own way: home replaced, the height in cm.
        let (r, _) = lossy_vehicle(0, true, |mut it| {
            if it.seq == 0 {
                it.x += 5000;
            }
            it.z += 0.004;
            it.param4 = 0.0;
            it
        });
        assert_eq!(r.unwrap(), 9);
        // An older plan of the same length is not the one that was sent.
        let (r, _) = lossy_vehicle(0, true, |mut it| {
            it.y += i32::from(it.seq == 1) * 5000;
            it
        });
        assert!(matches!(r, Err(Error::Timeout(_))), "{r:?}");
        // iNav's bridge is never asked twice.
        let (r, counts) = lossy_vehicle(1, false, |it| it);
        assert!(matches!(r, Err(Error::Timeout(_))), "{r:?}");
        assert_eq!(counts, 1);
    }

    #[test]
    fn an_item_with_other_settings_is_not_the_same() {
        let item = |command, param1, frame| {
            let it = MissionItem {
                command,
                param1,
                frame,
                ..MissionItem::waypoint(1, 59.9, 10.7, 30.0)
            };
            to_item_int(&it, false, 1, 1).unwrap()
        };
        // 5003: a fence circle, param1 its radius.
        assert!(same_item(&item(5003, 100.4, 0), &item(5003, 100.0, 0)));
        assert!(!same_item(&item(5003, 100.0, 0), &item(5003, 500.0, 0)));
        // A waypoint 30 m above home, and 30 m above the sea.
        assert!(same_item(&item(16, 0.0, 3), &item(16, 0.0, 6)));
        assert!(!same_item(&item(16, 0.0, 3), &item(16, 0.0, 0)));
        // The vehicle keeps no value for this field.
        assert!(same_item(&item(16, 5.0, 3), &item(16, 0.0, 3)));
        // A jump to another row.
        assert!(!same_item(&item(177, 2.0, 2), &item(177, 3.0, 2)));
    }

    #[test]
    fn a_fence_the_vehicle_erases_is_noticed() {
        let fence = |commands: &[u16]| -> Vec<MissionItem> {
            let item = |&command| MissionItem {
                command,
                ..MissionItem::waypoint(0, 1.0, 2.0, 0.0)
            };
            commands.iter().map(item).collect()
        };
        assert!(fence_may_be_erased(&fence(&[5003])));
        assert!(fence_may_be_erased(&fence(&[5000, 5003, 5004])));
        assert!(!fence_may_be_erased(&fence(&[5001, 5001, 5001])));
        assert!(!fence_may_be_erased(&fence(&[])));

        // Asked again and again: the fence goes only after a moment.
        let kept = |counts: &[u16]| {
            let left = RefCell::new(counts.iter().copied().collect::<VecDeque<_>>());
            let out = RefCell::new(VecDeque::new());
            fence_kept(
                Duration::from_millis(600),
                1,
                1,
                &|_| {
                    let count = left.borrow_mut().pop_front().unwrap_or(2);
                    out.borrow_mut()
                        .push_back(MavMessage::MISSION_COUNT(MISSION_COUNT_DATA {
                            count,
                            mission_type: MavMissionType::MAV_MISSION_TYPE_FENCE,
                            ..Default::default()
                        }));
                    Ok(())
                },
                &mut |_| {
                    std::thread::sleep(Duration::from_millis(5));
                    Ok(out.borrow_mut().pop_front())
                },
            )
            .unwrap()
        };
        assert!(kept(&[2, 2]));
        assert!(!kept(&[0]));
        assert!(!kept(&[2, 0]));
    }

    #[test]
    fn a_second_copy_of_an_item_does_not_end_the_upload() {
        let twice = ack(MavMissionResult::MAV_MISSION_INVALID_SEQUENCE, 0);
        let (r, _) = exchange(vec![
            request(0),
            request(0),
            request(1),
            twice.clone(),
            request(2),
            ack(MavMissionResult::MAV_MISSION_ACCEPTED, 5),
        ]);
        assert_eq!(r.unwrap(), 5);
        // It is the reason when the vehicle gets no further after it.
        let items = [MissionItem::waypoint(0, 1.0, 2.0, 10.0)];
        let mut q = VecDeque::from([request(0), twice]);
        let r = upload_exchange_within(
            (Duration::from_millis(100), Duration::from_secs(9)),
            &items,
            false,
            true,
            MavMissionType::MAV_MISSION_TYPE_MISSION,
            1,
            1,
            &|_| Ok(()),
            &mut |_| {
                std::thread::sleep(Duration::from_millis(5));
                Ok(q.pop_front())
            },
            &|_| {},
        );
        assert!(
            matches!(&r, Err(Error::MissionRejected(c, Some(0), None)) if c == "MAV_MISSION_INVALID_SEQUENCE"),
            "{r:?}"
        );
    }

    /// INAV boards (not `lossy`) refuse a jump they can't make this way.
    #[test]
    fn an_inav_board_refusing_a_jump_ends_the_upload_with_the_reason() {
        let items = [MissionItem::waypoint(0, 1.0, 2.0, 10.0)];
        let why = "Mission refused: INAV can't jump next to itself";
        let mut q = VecDeque::from([
            request(0),
            text(MavSeverity::MAV_SEVERITY_WARNING, why),
            ack(MavMissionResult::MAV_MISSION_INVALID_SEQUENCE, 0),
        ]);
        let r = upload_exchange(
            &items,
            false,
            false,
            MavMissionType::MAV_MISSION_TYPE_MISSION,
            1,
            1,
            &|_| Ok(()),
            &mut |_| Ok(q.pop_front()),
            &|_| {},
        );
        assert!(
            matches!(&r, Err(Error::MissionRejected(_, Some(0), Some(w))) if w.contains("next to itself")),
            "{r:?}"
        );
    }

    #[test]
    fn refusal_names_the_item_and_the_vehicles_reason() {
        let (r, _) = exchange(vec![
            request(0),
            request(1),
            ack(MavMissionResult::MAV_MISSION_INVALID_PARAM5_X, 0),
            text(
                MavSeverity::MAV_SEVERITY_WARNING,
                "Mission: item 1 invalid latitude",
            ),
        ]);
        match r {
            Err(Error::MissionRejected(code, item, why)) => {
                assert_eq!(code, "MAV_MISSION_INVALID_PARAM5_X");
                assert_eq!(item, Some(1));
                assert_eq!(why.as_deref(), Some("Mission: item 1 invalid latitude"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn refusal_of_the_whole_plan_has_no_item() {
        let (r, _) = exchange(vec![ack(MavMissionResult::MAV_MISSION_NO_SPACE, 0)]);
        match r {
            Err(Error::MissionRejected(code, None, None)) => {
                assert_eq!(code, "MAV_MISSION_NO_SPACE")
            }
            other => panic!("{other:?}"),
        }
    }
}

#[cfg(test)]
mod scope_rate_tests {
    use super::*;

    #[test]
    fn graph_keys_name_their_messages() {
        let keys: Vec<String> = [
            "VIBRATION.vibration_x",
            "VIBRATION.vibration_y",
            "PID_TUNING#1.desired",
            "NAMED_VALUE_FLOAT#rpm.main.value",
            "HEARTBEAT.custom_mode",
            "NOT_A_MESSAGE.x",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(scope_message_ids(&keys), vec![30, 194, 241, 251]);
        assert_eq!(msg_name(241), "VIBRATION");
    }
}

/// Serial links are not reopened while this exists
/// (`Gcs::pause_serial_reopening`).
#[must_use]
pub struct SerialPause(Gcs);

impl Drop for SerialPause {
    fn drop(&mut self) {
        *self.0.inner.serial_pauses.lock().unwrap() -= 1;
    }
}

/// What to do to reach the bootloader of a board on USB (`Gcs::usb_board`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsbBoard {
    /// The link that has its port.
    pub hold: LinkHold,
    /// The vehicle to restart into the bootloader, when its firmware runs.
    pub restart: Option<u8>,
    /// A vehicle on that link is armed: leave it alone. A telemetry radio is a
    /// serial port too, and can carry several.
    pub armed: bool,
}

/// A link's pin and simulator mark, kept while it is closed for a moment
/// (`Gcs::link_hold`, `Gcs::reopen_held`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkHold {
    pub url: String,
    pub pin: Option<u8>,
    pub sim: bool,
}

#[cfg(test)]
mod controlled_by_tests {
    use super::{controlled_by, Firmware};

    #[test]
    fn ardupilot_takes_control_from_its_station_or_its_range() {
        let ap = Firmware::ArduPilot;
        assert_eq!(controlled_by(ap, 255.0, 0.0, 255), None);
        assert_eq!(controlled_by(ap, 245.0, 0.0, 255), Some(245));
        // 4.7's range, its ends included.
        for ours in [240, 245, 250] {
            assert_eq!(controlled_by(ap, 240.0, 250.0, ours), None, "{ours}");
        }
        assert_eq!(controlled_by(ap, 240.0, 250.0, 239), Some(240));
        assert_eq!(controlled_by(ap, 240.0, 250.0, 251), Some(240));
        // An end below the ID is no range.
        assert_eq!(controlled_by(ap, 240.0, 230.0, 235), Some(240));
        assert_eq!(controlled_by(ap, 240.0, 230.0, 240), None);
        // Others have no such parameter.
        assert_eq!(controlled_by(Firmware::Px4, 245.0, 0.0, 255), None);
    }
}
