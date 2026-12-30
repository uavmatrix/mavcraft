#![allow(deprecated)] // REQUEST_DATA_STREAM etc. are still what ArduPilot honours
//! mavcraft-core: everything protocol-related for the ground station.
//! No UI code lives here, so it can be tested headless against SITL or the
//! built-in simulator.

pub mod acfly;
pub mod adsb;
pub mod adsb_net;
pub mod airspace;
pub mod autopilot;
pub mod aux_functions;
pub mod battery;
pub mod calibration;
pub mod camera_def;
pub mod camera_settings;
pub mod camera_track;
pub mod comp_metadata;
pub mod cot;
pub mod delivery;
pub mod detect;
pub mod dronecan;
pub mod events;
pub mod file_changes;
pub mod fleet;
pub mod flight;
pub mod follow;
pub mod forecast;
pub mod formation;
mod frame_reader;
pub mod ftp;
pub mod gcs;
pub mod geo;
pub mod geofile;
pub mod ground;
pub mod high_latency;
pub mod inspector;
pub mod link;
pub mod link_doctor;
pub mod livefields;
pub mod logbook;
pub mod logging;
pub mod logs;
mod mirror;
pub mod mission;
pub mod mission_library;
pub mod mission_resume;
pub mod msp;
mod net_link;
pub mod newcmd;
pub mod nmea;
pub mod ogn;
pub mod parachute;
pub mod param_docs;
pub mod param_names;
pub mod params;
pub mod payload;
pub mod plan_file;
pub mod proximity;
pub mod px4;
pub mod px4_params;
pub mod rates;
pub mod remote_id;
pub mod remote_log;
pub mod review;
pub mod rtk;
pub mod scripting;
mod serial_link;
pub mod serial_ports;
pub mod servo;
pub mod shell;
pub mod shell_tcp;
pub mod signing;
pub mod sik;
pub mod state;
mod statustext;
pub mod sub;
pub mod terrain;
pub mod tls;
pub mod tracker;
pub mod transponder;
pub mod uavlink;
pub mod udp_hub;
pub mod video_point;
pub mod view_only;
pub mod weather;
pub mod wifi_bridge;

pub use gcs::vehicle_lock::ActiveLockInfo;
pub use gcs::{CoreEvent, EventSink, Gcs, LinkHold, UsbBoard};
pub use link::LinkConfig;
pub use mavlink;

#[derive(Debug, thiserror::Error, serde::Serialize)]
#[serde(tag = "code", content = "detail", rename_all = "snake_case")]
pub enum Error {
    #[error("bad link address: {0}")]
    BadAddress(String),
    #[error("could not open {0}: {1}")]
    Open(String, String),
    /// Parameters, missions and other downloads don't go over a high
    /// latency (satellite) link.
    #[error("not over the high latency link")]
    HighLatency,
    #[error("not connected")]
    NotConnected,
    #[error("no vehicle on the link yet")]
    NoVehicle,
    #[error("timed out: {0}")]
    Timeout(&'static str),
    #[error("vehicle rejected the request: {0}")]
    Rejected(String),
    /// The vehicle refused a mission, fence or rally upload: its MISSION_ACK
    /// result (`MAV_MISSION_INVALID_PARAM5_X`...), the plan row it was about
    /// (home is row 0) when it had asked for items, and what it said, if anything.
    #[error("vehicle refused the plan: {0}")]
    MissionRejected(String, Option<u16>, Option<String>),
    #[error("unknown flight mode {0}")]
    UnknownMode(String),
    /// The vehicle's type isn't known yet (or isn't one MavCraft knows how to
    /// command): every command but disarm is refused rather than guessed.
    #[error("the vehicle type is not known, so commands are blocked")]
    UnsupportedVehicle,
    /// The command has no meaning on this kind of vehicle (takeoff on a rover...).
    #[error("{0} does not apply to this vehicle")]
    NotForVehicle(String),
    /// The vehicle on this system id changed type while a command was running.
    #[error("the vehicle changed type; command stopped")]
    VehicleChanged,
    #[error("unknown parameter {0}")]
    UnknownParam(String),
    /// The value is outside what the autopilot accepts for this parameter
    /// (ACFLY checks nothing itself, so the ground station does).
    #[error("bad parameter value: {0}")]
    BadParamValue(String),
    /// After a write the vehicle reads back another value: (name, read).
    #[error("{0} reads back as {1}: the write did not take")]
    ParamNotStored(String, f64),
    #[error("bad file: {0}")]
    BadFile(String),
    #[error("i/o: {0}")]
    Io(String),
    #[error("not available while replaying a log")]
    Replaying,
    #[error("no vehicle with system id {0}")]
    UnknownVehicle(u8),
    /// Meant for vehicle {0}, but another vehicle is active now: nothing was sent.
    #[error("meant for vehicle {0}, which is not the active vehicle now")]
    WrongVehicle(u8),
    /// The active vehicle (sysid, what holds it) can't change while a
    /// calibration or motor test runs on it.
    #[error("vehicle {0} is busy ({1}): finish or cancel it first")]
    ActiveLocked(u8, String),
    #[error("cancelled")]
    Cancelled,
    #[error("system id {0} is already in the fleet")]
    SysidClash(u8),
    #[error("not while the vehicle is armed")]
    Armed,
    /// Takeoff on ArduPilot needs the vehicle armed first.
    #[error("the vehicle is not armed")]
    NotArmed,
    /// A serial passthrough on a port that carries MAVLink: the autopilot
    /// would stop MAVLink there, cutting the link that runs over it.
    #[error("the port carries MAVLink")]
    MavlinkPort,
    #[error("the signing key must be 64 hex digits and not all zero")]
    BadKey,
    /// Follow-me needs the vehicle armed and flying (ground vehicles: armed).
    #[error("the vehicle is not flying")]
    NotFlying,
    #[error("the vehicle has no position")]
    NoPosition,
    /// The mission mode needs a position the vehicle doesn't have yet
    /// (ArduPilot's EKF isn't using GPS): it would refuse AUTO after arming.
    #[error("the vehicle has no GPS position yet")]
    WaitingForPosition,
    /// The vehicle holds no mission (MISSION_CURRENT says so).
    #[error("the vehicle has no mission")]
    NoMission,
    /// No fresh ground station position (follow-me).
    #[error("no position for the ground station")]
    NoGroundPosition,
    /// The vehicle is this many metres from where follow-me would send it.
    #[error("the vehicle is {0} m away")]
    TooFar(u32),
    /// This ground station is set to view only: it does not change the vehicle.
    #[error("view only: this ground station does not change the vehicle")]
    ViewOnly,
    /// The drone's owner gave this computer view-only access over the
    /// UAVcast direct link: the drone drops anything that would change it.
    #[error("view only: the drone's owner allows watching, not control")]
    DroneViewOnly,
}
