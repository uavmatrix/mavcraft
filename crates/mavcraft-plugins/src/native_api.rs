//! The host API for full-access (native) plugins, version 1: what MavCraft
//! and a plugin's helper program say to each other over the program's
//! stdin and stdout.
//!
//! # Framing
//!
//! Newline-delimited JSON-RPC 2.0: one JSON object per line, UTF-8, `\n` at
//! the end, no line breaks inside (serde_json writes none). The program
//! reads requests' answers and MavCraft's notifications from **stdin** and
//! writes its requests to **stdout**. **stderr** is the program's log: each
//! line goes to the plugin's page (cut at [`MAX_LOG_LINE`]).
//!
//! - The program calls MavCraft: `{"jsonrpc":"2.0","id":1,"method":"hello"}`
//!   and gets `{"jsonrpc":"2.0","id":1,"result":{...}}` or an `error`
//!   (`code`, `message`; see [`code`]). Answers may come out of order.
//! - MavCraft sends notifications (no `id`): `telemetry`, `job`,
//!   `settings` and `shutdown` ([`event`]). After `shutdown` the program has a second to
//!   exit before MavCraft ends its whole process group.
//!
//! The first call should be `hello` ([`Hello`]): the API version and the
//! host's [`REVISION`] (which additions it has), the app's version, the
//! plugin's id and granted permissions, and its data folder.
//!
//! # Methods
//!
//! See [`method`]; each needs the permission [`permission_for`] names,
//! granted by the pilot. Flight commands (`flight.*`) go through MavCraft's
//! command gate and supervisor exactly as a UI plugin's do: per-vehicle
//! grants by the pilot, simulators only for unverified plugins, Revoke and
//! All plugins off stop them. A full-access program could open a serial
//! port itself; that is why it carries the biggest label and needs a
//! maintainer's review to be listed.
//!
//! # Limits
//!
//! A request line at most [`MAX_REQUEST_BYTES`], at most
//! [`MAX_REQUESTS_PER_S`] a second and [`MAX_IN_FLIGHT`] unanswered at once;
//! more is answered with [`code::RATE_LIMITED`] or [`code::TOO_LARGE`].
//! Pop-ups: [`NOTIFY_PER_MIN`] a minute. Telemetry comes every
//! [`TELEMETRY_MS`] ms while subscribed.
//!
//! [`Client`] is a small blocking client for the program's side.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::perms::Permission;

/// The host API version spoken here (the same as [`crate::API`]).
pub const API: u32 = crate::API;

/// Additions within [`API`] version 1, newest last. A program reads the
/// host's in `hello` (`revision`, 1 when absent) before it relies on one:
///
/// 1. The first set: hello, vehicles, telemetry, notify, storage, params
///    and mission proposals, flight.vehicles/run/job/abort.
/// 2. `settings.get` and the `settings` notification (`[[settings]]` in
///    plugin.toml), `status.set`, `flight.validate`, `flight.state`,
///    `flight.params`, `flight.jobs`, `flight.recipes`, a `reason` for
///    `flight.abort`, and the plugin's own data folder (`hello.data_dir`,
///    [`DATA_ENV`]).
/// 3. `logs.list`, `logs.read` (`logs.read`), and `files.list`, `files.read`,
///    `files.propose`, `files.proposal` (`vehicle.files`).
pub const REVISION: u32 = 3;

/// The environment variable that names the plugin's own data folder: kept
/// across updates, removed with the plugin, readable by this user only
/// (Unix). Revision 2.
pub const DATA_ENV: &str = "MAVCRAFT_PLUGIN_DATA";

/// `status.set`: at most this many lines, each at most [`STATUS_LINE`]
/// characters.
pub const STATUS_LINES: usize = 12;
pub const STATUS_LINE: usize = 200;
/// `status.set`: at most this many copy buttons, each text at most
/// [`STATUS_COPY_BYTES`].
pub const STATUS_COPIES: usize = 4;
pub const STATUS_COPY_BYTES: usize = 4096;

/// `files.read`: the largest file it answers with.
pub const MAX_FILE_BYTES: u64 = 512 << 10;

/// Longest line the program may send (a request).
pub const MAX_REQUEST_BYTES: usize = 256 << 10;
/// Longest line MavCraft sends (an answer or notification).
pub const MAX_REPLY_BYTES: usize = 1 << 20;
/// Requests a second; more are refused with [`code::RATE_LIMITED`].
pub const MAX_REQUESTS_PER_S: u32 = 50;
/// Requests waiting for their answer at once.
pub const MAX_IN_FLIGHT: usize = 8;
/// Pop-ups (`notify`) a minute.
pub const NOTIFY_PER_MIN: usize = 6;
/// How often `telemetry` comes while subscribed.
pub const TELEMETRY_MS: u64 = 250;
/// A log line (stderr) is cut here.
pub const MAX_LOG_LINE: usize = 500;
/// The longest method name and string id accepted.
const MAX_NAME: usize = 64;

/// Methods the program can call.
pub mod method {
    /// `{}` -> [`super::Hello`]. Any time; no permission.
    pub const HELLO: &str = "hello";
    /// `{}` -> `[`[`super::Vehicle`]`]`: every connected vehicle. `telemetry.read`.
    pub const VEHICLES: &str = "vehicles";
    /// [`super::Subscribe`] -> `{ fields }` (the fields kept). Then a
    /// `telemetry` notification every [`super::TELEMETRY_MS`] ms. `telemetry.read`.
    pub const TELEMETRY_SUBSCRIBE: &str = "telemetry.subscribe";
    /// `{}` -> null. Stops the `telemetry` notifications.
    pub const TELEMETRY_UNSUBSCRIBE: &str = "telemetry.unsubscribe";
    /// [`super::Notify`] -> null. A pop-up with the plugin's name. `notify`.
    pub const NOTIFY: &str = "notify";
    /// `{}` -> the plugin's stored JSON (`{}` when empty). `storage`.
    pub const STORAGE_GET: &str = "storage.get";
    /// `{ value }` -> null. Replaces it; at most 256 KB. `storage`.
    pub const STORAGE_SET: &str = "storage.set";
    /// `{ names: [..] }` -> `{ NAME: number | null }` of the shown vehicle. `params.propose`.
    pub const PARAMS_GET: &str = "params.get";
    /// `{ values: { NAME: number }, note? }` -> `{ id, changes }`: a card in
    /// the main window; Review stages the values in Parameters, only the
    /// pilot's Write sends them. `params.propose`.
    pub const PARAMS_PROPOSE: &str = "params.propose";
    /// `{}` -> the plan's items. `mission.propose`.
    pub const MISSION_GET: &str = "mission.get";
    /// `{ items: [{ command, lat, lon, alt, frame?, params? }], note? }` ->
    /// `{ id, items }`: a card; Review puts it into Plan, unsent. `mission.propose`.
    pub const MISSION_PROPOSE: &str = "mission.propose";
    /// `{}` -> the vehicles with this plugin's level on each. `flight.command`.
    pub const FLIGHT_VEHICLES: &str = "flight.vehicles";
    /// `{ plan }` -> `{ ok, job? , refused? }`: a typed plan through the
    /// command gate and supervisor (the same plan JSON as a UI plugin's). `flight.command`.
    pub const FLIGHT_RUN: &str = "flight.run";
    /// `{ id }` -> one of its own jobs or null. `flight.command`.
    pub const FLIGHT_JOB: &str = "flight.job";
    /// `{ id, reason? }` -> bool: stops one of its own jobs; its vehicles
    /// hold. `reason` (revision 2) goes to the job's events and the audit
    /// log. `flight.command`.
    pub const FLIGHT_ABORT: &str = "flight.abort";
    /// Revision 2. `{ plan }` -> `{ ok, refusals, needs_approval }`: what
    /// `flight.run` would say now, without running it. `flight.command`.
    pub const FLIGHT_VALIDATE: &str = "flight.validate";
    /// Revision 2. `{ vehicle }` (sysid or the pilot's name for it) -> one
    /// vehicle's state now (mode, armed, position, speeds, battery, GPS,
    /// home, link). Read only. `flight.command`.
    pub const FLIGHT_STATE: &str = "flight.state";
    /// Revision 2. `{ vehicle, names: [..] }` (at most 20) -> `{ NAME:
    /// number | null }` from that vehicle. Read only. `flight.command`.
    pub const FLIGHT_PARAMS: &str = "flight.params";
    /// Revision 2. `{}` -> its own recent jobs, newest first. `flight.command`.
    pub const FLIGHT_JOBS: &str = "flight.jobs";
    /// Revision 2. `{}` -> `[{ id, firmware, class, vtol, versions, intents }]`:
    /// the intents proven in simulation per firmware, frame and version
    /// (the gate offers an intent only where one covers it). `flight.command`.
    pub const FLIGHT_RECIPES: &str = "flight.recipes";
    /// Revision 2. `{}` -> `{ id: value }`: its `[[settings]]` as the pilot
    /// set them (defaults otherwise). No permission.
    pub const SETTINGS_GET: &str = "settings.get";
    /// Revision 2. [`super::StatusInfo`] -> null: a small read-only block on
    /// its page (lines of text and copy buttons), until it is set again or
    /// the program stops. `{}` clears it. No permission.
    pub const STATUS_SET: &str = "status.set";
    /// Revision 3. `{ query?, kind?, limit? }` (kind: any, tlog, bin, ulg) ->
    /// `{ total, logs: [{ name, path, type, started, lengthS, ... }] }`: the
    /// flight logs on this computer, newest first. `logs.read`.
    pub const LOGS_LIST: &str = "logs.list";
    /// Revision 3. `{ log, what, ... }` -> one look at a log: `log` is
    /// "latest", "open" (in Log review), a name or a path from `logs.list`.
    /// `what` is "summary", "moment" (`t`, `before?`, `after?`), "values"
    /// (`message`, `field`, `from?`, `to?`, `armed_only?`, `points?`),
    /// "fields" (`query`), "events" (`from?`, `to?`, `query?`) or "params"
    /// (`query`). No positions. A big log takes a while: wait up to
    /// two minutes. `logs.read`.
    pub const LOGS_READ: &str = "logs.read";
    /// Revision 3. `{ vehicle, path }` -> `{ entries: [{ name, dir, size }] }`:
    /// a folder on the shown vehicle (`vehicle` is its sysid; another one is
    /// refused, and so is an armed one). `vehicle.files`.
    pub const FILES_LIST: &str = "files.list";
    /// Revision 3. `{ vehicle, path }` -> `{ path, size, text }` or `{ path,
    /// size, base64 }` for one that isn't text; at most
    /// [`super::MAX_FILE_BYTES`]. `vehicle.files`.
    pub const FILES_READ: &str = "files.read";
    /// Revision 3. `{ vehicle, changes: [..], note? }` -> `{ id, changes }`:
    /// a card in the main window; the pilot sees every file and only their
    /// button makes the changes, in order. A change is `{ op: "write", path,
    /// text | base64 }`, `{ op: "delete", path }`, `{ op: "mkdir", path }` or
    /// `{ op: "rename", from, to }`; at most 50, never in "@" folders.
    /// `vehicle.files`.
    pub const FILES_PROPOSE: &str = "files.propose";
    /// Revision 3. `{ id }` -> `{ state, done, error? }`: how one of its own
    /// file proposals went: "waiting", "working", "done", "failed" (`done`
    /// changes were made before `error`) or "dismissed". `vehicle.files`.
    pub const FILES_PROPOSAL: &str = "files.proposal";

    pub const ALL: [&str; 28] = [
        HELLO,
        VEHICLES,
        TELEMETRY_SUBSCRIBE,
        TELEMETRY_UNSUBSCRIBE,
        NOTIFY,
        STORAGE_GET,
        STORAGE_SET,
        PARAMS_GET,
        PARAMS_PROPOSE,
        MISSION_GET,
        MISSION_PROPOSE,
        FLIGHT_VEHICLES,
        FLIGHT_RUN,
        FLIGHT_JOB,
        FLIGHT_ABORT,
        FLIGHT_VALIDATE,
        FLIGHT_STATE,
        FLIGHT_PARAMS,
        FLIGHT_JOBS,
        FLIGHT_RECIPES,
        SETTINGS_GET,
        STATUS_SET,
        LOGS_LIST,
        LOGS_READ,
        FILES_LIST,
        FILES_READ,
        FILES_PROPOSE,
        FILES_PROPOSAL,
    ];
}

/// Notifications MavCraft sends the program.
pub mod event {
    /// [`super::TelemetryFrame`], while subscribed.
    pub const TELEMETRY: &str = "telemetry";
    /// A job snapshot of one of its own flight jobs, when it changes.
    pub const JOB: &str = "job";
    /// `{ reason }`: exit now; the process group is ended a second later.
    pub const SHUTDOWN: &str = "shutdown";
    /// Revision 2. `{ id: value }`: every setting, after the pilot changed one.
    pub const SETTINGS: &str = "settings";
}

/// JSON-RPC error codes.
pub mod code {
    pub const PARSE: i64 = -32700;
    pub const INVALID_REQUEST: i64 = -32600;
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const INVALID_PARAMS: i64 = -32602;
    pub const INTERNAL: i64 = -32603;
    /// The plugin lacks the permission, or the pilot hasn't agreed to it.
    pub const NOT_PERMITTED: i64 = -32001;
    /// Too many requests (a second, at once) or pop-ups (a minute).
    pub const RATE_LIMITED: i64 = -32002;
    /// The request line or a value in it is too large.
    pub const TOO_LARGE: i64 = -32003;
    /// MavCraft refused it (no vehicle, a bad value, the gate said no).
    pub const REFUSED: i64 = -32004;
    /// Not available now (no main window to show a proposal in, stopping).
    pub const UNAVAILABLE: i64 = -32005;
}

/// The permission a method needs: `Some(None)` none, `None` an unknown method.
pub fn permission_for(m: &str) -> Option<Option<Permission>> {
    use method::*;
    Some(match m {
        HELLO | TELEMETRY_UNSUBSCRIBE | SETTINGS_GET | STATUS_SET => None,
        VEHICLES | TELEMETRY_SUBSCRIBE => Some(Permission::TelemetryRead),
        NOTIFY => Some(Permission::Notify),
        STORAGE_GET | STORAGE_SET => Some(Permission::Storage),
        PARAMS_GET | PARAMS_PROPOSE => Some(Permission::ParamsPropose),
        MISSION_GET | MISSION_PROPOSE => Some(Permission::MissionPropose),
        FLIGHT_VEHICLES | FLIGHT_RUN | FLIGHT_JOB | FLIGHT_ABORT | FLIGHT_VALIDATE
        | FLIGHT_STATE | FLIGHT_PARAMS | FLIGHT_JOBS | FLIGHT_RECIPES => {
            Some(Permission::FlightCommand)
        }
        LOGS_LIST | LOGS_READ => Some(Permission::LogsRead),
        FILES_LIST | FILES_READ | FILES_PROPOSE | FILES_PROPOSAL => Some(Permission::VehicleFiles),
        _ => return None,
    })
}

/// Telemetry fields a program may subscribe to (per vehicle).
pub const TELEMETRY_FIELDS: &[&str] = &[
    "lat",
    "lon",
    "alt_rel",
    "alt_msl",
    "has_position",
    "heading",
    "groundspeed",
    "airspeed",
    "climb",
    "armed",
    "mode",
    "battery_voltage",
    "battery_remaining",
    "gps_fix",
    "gps_sats",
];

/// A request (with `id`) or a notification (without) from the program.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> RpcError {
        RpcError {
            code,
            message: message.into(),
            data: None,
        }
    }
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

impl std::error::Error for RpcError {}

/// An answer to a request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    pub fn ok(id: Value, result: Value) -> Response {
        Response {
            jsonrpc: "2.0".into(),
            id,
            result: Some(result),
            error: None,
        }
    }
    pub fn err(id: Value, e: RpcError) -> Response {
        Response {
            jsonrpc: "2.0".into(),
            id,
            result: None,
            error: Some(e),
        }
    }
}

/// A notification line (`telemetry`, `job`, `shutdown`).
pub fn notification(method: &str, params: Value) -> String {
    json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string()
}

/// A request line, as the program sends it.
pub fn request(id: u64, method: &str, params: Value) -> String {
    let mut v = json!({ "jsonrpc": "2.0", "id": id, "method": method });
    if !params.is_null() {
        v["params"] = params;
    }
    v.to_string()
}

/// Read one line the program sent: the request, or the error to answer
/// with (and the id to answer to, when it could be read).
pub fn parse_request(line: &str) -> Result<Request, (Value, RpcError)> {
    if line.len() > MAX_REQUEST_BYTES {
        return Err((
            Value::Null,
            RpcError::new(code::TOO_LARGE, "request line too large"),
        ));
    }
    let v: Value = serde_json::from_str(line)
        .map_err(|e| (Value::Null, RpcError::new(code::PARSE, e.to_string())))?;
    let id = v.get("id").cloned().unwrap_or(Value::Null);
    let id_ok = match &id {
        Value::Null => v.get("id").is_none(),
        Value::Number(n) => n.is_u64() || n.is_i64(),
        Value::String(s) => s.len() <= MAX_NAME,
        _ => false,
    };
    if !id_ok {
        return Err((
            Value::Null,
            RpcError::new(
                code::INVALID_REQUEST,
                "id must be a number or a short string",
            ),
        ));
    }
    let bad = |m: &str| Err((id.clone(), RpcError::new(code::INVALID_REQUEST, m)));
    if v.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return bad("jsonrpc must be \"2.0\"");
    }
    let Some(method) = v.get("method").and_then(Value::as_str) else {
        return bad("no method");
    };
    if method.is_empty() || method.len() > MAX_NAME {
        return bad("bad method name");
    }
    let params = v.get("params").cloned().unwrap_or(Value::Null);
    if !matches!(params, Value::Null | Value::Object(_) | Value::Array(_)) {
        return bad("params must be an object or an array");
    }
    Ok(Request {
        jsonrpc: "2.0".into(),
        id: v.get("id").cloned(),
        method: method.to_string(),
        params,
    })
}

/// `hello`'s answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Hello {
    /// The host API version ([`API`]).
    pub api: u32,
    /// The app's version.
    pub app_version: String,
    pub plugin: PluginInfo,
    /// The permissions it asks for that the pilot agreed to.
    pub permissions: Vec<String>,
    pub limits: Limits,
    /// Which additions this host has ([`REVISION`]); 1 when absent.
    #[serde(default = "first_revision")]
    pub revision: u32,
    /// The plugin's own data folder (revision 2), as in [`DATA_ENV`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_dir: Option<String>,
}

fn first_revision() -> u32 {
    1
}

/// `status.set`'s params: what the plugin's page shows under its program.
/// Lines are shown as they are (plain text); a copy button shows only its
/// label and puts `text` on the clipboard (a client configuration, which
/// may hold a token: it is never shown or logged).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatusInfo {
    #[serde(default)]
    pub lines: Vec<String>,
    #[serde(default)]
    pub copy: Vec<CopyItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CopyItem {
    /// The button's label, at most 40 characters.
    pub label: String,
    pub text: String,
}

impl StatusInfo {
    /// Checked against the limits; control characters in lines and labels
    /// are refused.
    pub fn check(&self) -> std::result::Result<(), String> {
        if self.lines.len() > STATUS_LINES {
            return Err(format!("at most {STATUS_LINES} lines"));
        }
        if self
            .lines
            .iter()
            .any(|l| l.chars().count() > STATUS_LINE || l.chars().any(char::is_control))
        {
            return Err(format!(
                "each line one line of at most {STATUS_LINE} characters"
            ));
        }
        if self.copy.len() > STATUS_COPIES {
            return Err(format!("at most {STATUS_COPIES} copy buttons"));
        }
        for c in &self.copy {
            let n = c.label.chars().count();
            if n == 0 || n > 40 || c.label.chars().any(char::is_control) {
                return Err("a copy label is 1 to 40 characters on one line".into());
            }
            if c.text.len() > STATUS_COPY_BYTES {
                return Err(format!("a copy text is at most {STATUS_COPY_BYTES} bytes"));
            }
        }
        Ok(())
    }

    pub fn is_empty(&self) -> bool {
        self.lines.is_empty() && self.copy.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Limits {
    pub max_request_bytes: usize,
    pub max_requests_per_s: u32,
    pub max_in_flight: usize,
    pub notify_per_min: usize,
    pub telemetry_ms: u64,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits {
            max_request_bytes: MAX_REQUEST_BYTES,
            max_requests_per_s: MAX_REQUESTS_PER_S,
            max_in_flight: MAX_IN_FLIGHT,
            notify_per_min: NOTIFY_PER_MIN,
            telemetry_ms: TELEMETRY_MS,
        }
    }
}

/// `telemetry.subscribe`'s params: the fields wanted ([`TELEMETRY_FIELDS`];
/// others are dropped).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Subscribe {
    #[serde(default)]
    pub fields: Vec<String>,
}

/// One vehicle in `vehicles`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Vehicle {
    pub sysid: u8,
    /// copter, plane, rover, boat, sub... (MavCraft's vehicle class).
    pub class: String,
    pub firmware: String,
    pub armed: bool,
    /// A simulator (MavCraft's own, or on a simulator link).
    pub sim: bool,
    /// The vehicle shown in MavCraft.
    pub active: bool,
    pub mode: String,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
}

/// A `telemetry` notification: the subscribed fields of every vehicle.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryFrame {
    pub vehicles: Vec<VehicleValues>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VehicleValues {
    pub sysid: u8,
    pub active: bool,
    pub sim: bool,
    pub values: BTreeMap<String, Value>,
}

/// `notify`'s params.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Notify {
    pub text: String,
    /// info, ok, warn or error (default info).
    #[serde(default)]
    pub level: Option<String>,
}

// ------------------------------------------------------------------ client

/// Why a call failed on the program's side.
#[derive(Debug)]
pub enum ClientError {
    /// MavCraft answered with an error.
    Rpc(RpcError),
    /// MavCraft closed the pipe (it is stopping the program).
    Closed,
    /// No answer in time.
    Timeout,
    Io(std::io::Error),
}

impl std::fmt::Display for ClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClientError::Rpc(e) => write!(f, "{e}"),
            ClientError::Closed => write!(f, "the host closed the connection"),
            ClientError::Timeout => write!(f, "no answer in time"),
            ClientError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for ClientError {}

/// A notification MavCraft sent ([`event`]).
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub method: String,
    pub params: Value,
}

type Pending = Arc<Mutex<HashMap<u64, Sender<Response>>>>;

/// A blocking client for a helper program: calls MavCraft and receives its
/// notifications. [`Client::stdio`] for a real program; [`Client::new`]
/// with any reader and writer (tests). Safe to share between threads.
///
/// ```no_run
/// use mavcraft_plugins::native_api::{event, method, Client};
/// let (client, events) = Client::stdio();
/// let hello = client.hello().unwrap();
/// eprintln!("hello from {}", hello.plugin.id);
/// client.call(method::TELEMETRY_SUBSCRIBE, serde_json::json!({ "fields": ["alt_rel"] })).unwrap();
/// for ev in events {
///     if ev.method == event::SHUTDOWN { break; }
/// }
/// ```
pub struct Client {
    out: Mutex<Box<dyn Write + Send>>,
    pending: Pending,
    next: AtomicU64,
    timeout: Duration,
}

impl Client {
    /// Over this process's stdin and stdout. The receiver gets every
    /// notification; it ends when MavCraft closes stdin.
    pub fn stdio() -> (Arc<Client>, Receiver<Event>) {
        let stdin = std::io::BufReader::new(std::io::stdin());
        Client::new(stdin, std::io::stdout())
    }

    pub fn new(
        input: impl BufRead + Send + 'static,
        output: impl Write + Send + 'static,
    ) -> (Arc<Client>, Receiver<Event>) {
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (tx, rx) = mpsc::channel();
        let p = pending.clone();
        let _ = std::thread::Builder::new()
            .name("mavcraft-host-reader".into())
            .spawn(move || read_loop(input, p, tx));
        (
            Arc::new(Client {
                out: Mutex::new(Box::new(output)),
                pending,
                next: AtomicU64::new(1),
                timeout: Duration::from_secs(30),
            }),
            rx,
        )
    }

    /// Call a method and wait for its answer (at most 30 s).
    pub fn call(&self, method: &str, params: Value) -> Result<Value, ClientError> {
        self.call_within(method, params, self.timeout)
    }

    /// [`Client::call`], waiting at most `timeout` for the answer.
    pub fn call_within(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, ClientError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let line = request(id, method, params);
        let sent = {
            let mut o = self.out.lock().unwrap();
            o.write_all(line.as_bytes())
                .and_then(|_| o.write_all(b"\n"))
                .and_then(|_| o.flush())
        };
        if let Err(e) = sent {
            self.pending.lock().unwrap().remove(&id);
            return Err(ClientError::Io(e));
        }
        let r = rx.recv_timeout(timeout);
        self.pending.lock().unwrap().remove(&id);
        match r {
            Ok(Response { error: Some(e), .. }) => Err(ClientError::Rpc(e)),
            Ok(r) => Ok(r.result.unwrap_or(Value::Null)),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(ClientError::Timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(ClientError::Closed),
        }
    }

    pub fn hello(&self) -> Result<Hello, ClientError> {
        let v = self.call(method::HELLO, json!({}))?;
        serde_json::from_value(v)
            .map_err(|e| ClientError::Rpc(RpcError::new(code::INTERNAL, e.to_string())))
    }

    pub fn notify(&self, level: &str, text: &str) -> Result<(), ClientError> {
        self.call(method::NOTIFY, json!({ "level": level, "text": text }))
            .map(|_| ())
    }

    /// Its `[[settings]]` values (revision 2).
    pub fn settings(&self) -> Result<serde_json::Map<String, Value>, ClientError> {
        match self.call(method::SETTINGS_GET, json!({}))? {
            Value::Object(m) => Ok(m),
            _ => Ok(Default::default()),
        }
    }

    /// The block on its page (revision 2).
    pub fn set_status(&self, info: &StatusInfo) -> Result<(), ClientError> {
        let v = serde_json::to_value(info)
            .map_err(|e| ClientError::Rpc(RpcError::new(code::INTERNAL, e.to_string())))?;
        self.call(method::STATUS_SET, v).map(|_| ())
    }
}

fn read_loop(mut input: impl BufRead, pending: Pending, events: Sender<Event>) {
    let mut line = String::new();
    loop {
        line.clear();
        match input.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let Ok(v) = serde_json::from_str::<Value>(line.trim_end()) else {
            continue;
        };
        if v.get("method").is_some() && v.get("id").is_none() {
            let _ = events.send(Event {
                method: v["method"].as_str().unwrap_or("").to_string(),
                params: v.get("params").cloned().unwrap_or(Value::Null),
            });
        } else if let Ok(r) = serde_json::from_value::<Response>(v) {
            if let Some(id) = r.id.as_u64() {
                if let Some(tx) = pending.lock().unwrap().remove(&id) {
                    let _ = tx.send(r);
                }
            }
        }
    }
    // Every waiting call ends with Closed.
    pending.lock().unwrap().clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_method_has_a_rule_and_unknown_ones_none() {
        for m in method::ALL {
            assert!(permission_for(m).is_some(), "{m}");
        }
        assert_eq!(permission_for("mavlink.send"), None);
        assert_eq!(
            permission_for(method::FLIGHT_RUN),
            Some(Some(Permission::FlightCommand))
        );
        assert_eq!(permission_for(method::HELLO), Some(None));
    }

    #[test]
    fn status_blocks_are_small_and_plain() {
        let ok: StatusInfo = serde_json::from_value(json!({
            "lines": ["Listening on 127.0.0.1:8749"],
            "copy": [{ "label": "HTTP client", "text": "{\"url\":\"x\"}" }]
        }))
        .unwrap();
        assert!(ok.check().is_ok());
        assert!(StatusInfo::default().is_empty());
        let many = StatusInfo {
            lines: vec!["a".into(); STATUS_LINES + 1],
            copy: vec![],
        };
        assert!(many.check().is_err());
        let two = StatusInfo {
            lines: vec!["a\nb".into()],
            copy: vec![],
        };
        assert!(two.check().is_err());
        let big = StatusInfo {
            lines: vec![],
            copy: vec![CopyItem {
                label: "x".into(),
                text: "y".repeat(STATUS_COPY_BYTES + 1),
            }],
        };
        assert!(big.check().is_err());
        assert!(serde_json::from_value::<StatusInfo>(json!({ "html": "<b>" })).is_err());
        // A host of revision 1 says nothing of it.
        let h: Hello = serde_json::from_value(json!({
            "api": 1, "app_version": "0.1.0",
            "plugin": { "id": "a.b", "name": "A", "version": "1.0.0" },
            "permissions": [], "limits": Limits::default()
        }))
        .unwrap();
        assert_eq!((h.revision, h.data_dir), (1, None));
    }

    #[test]
    fn requests_are_checked() {
        let r = parse_request(r#"{"jsonrpc":"2.0","id":7,"method":"hello"}"#).unwrap();
        assert_eq!(r.id, Some(json!(7)));
        assert_eq!(r.method, "hello");
        let n = parse_request(r#"{"jsonrpc":"2.0","method":"x","params":[1]}"#).unwrap();
        assert_eq!(n.id, None);
        for (line, want) in [
            ("not json", code::PARSE),
            (r#"{"id":1,"method":"hello"}"#, code::INVALID_REQUEST),
            (r#"{"jsonrpc":"2.0","id":1}"#, code::INVALID_REQUEST),
            (
                r#"{"jsonrpc":"2.0","id":{},"method":"a"}"#,
                code::INVALID_REQUEST,
            ),
            (
                r#"{"jsonrpc":"2.0","id":1,"method":"a","params":3}"#,
                code::INVALID_REQUEST,
            ),
            (
                r#"{"jsonrpc":"2.0","id":1,"method":""}"#,
                code::INVALID_REQUEST,
            ),
        ] {
            assert_eq!(parse_request(line).unwrap_err().1.code, want, "{line}");
        }
        let big = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"a","params":["{}"]}}"#,
            "x".repeat(MAX_REQUEST_BYTES)
        );
        assert_eq!(parse_request(&big).unwrap_err().1.code, code::TOO_LARGE);
        // The id comes back with the error when it could be read.
        assert_eq!(
            parse_request(r#"{"jsonrpc":"1.0","id":"a","method":"x"}"#)
                .unwrap_err()
                .0,
            json!("a")
        );
    }

    #[test]
    fn client_calls_and_gets_notifications() {
        // A fake host: answers each request with its own method name, after
        // a notification.
        let (to_host_w, to_host_r) = pipe();
        let (to_plugin_w, to_plugin_r) = pipe();
        std::thread::spawn(move || {
            let mut out = to_plugin_w;
            for line in std::io::BufRead::lines(std::io::BufReader::new(to_host_r)) {
                let Ok(line) = line else { break };
                let r = parse_request(&line).unwrap();
                writeln!(
                    out,
                    "{}",
                    notification(event::TELEMETRY, json!({"vehicles": []}))
                )
                .unwrap();
                let reply = if r.method == "bad" {
                    Response::err(r.id.unwrap(), RpcError::new(code::METHOD_NOT_FOUND, "no"))
                } else {
                    Response::ok(r.id.unwrap(), json!(r.method))
                };
                writeln!(out, "{}", serde_json::to_string(&reply).unwrap()).unwrap();
            }
        });
        let (c, events) = Client::new(std::io::BufReader::new(to_plugin_r), to_host_w);
        assert_eq!(c.call("vehicles", json!({})).unwrap(), json!("vehicles"));
        match c.call("bad", Value::Null) {
            Err(ClientError::Rpc(e)) => assert_eq!(e.code, code::METHOD_NOT_FOUND),
            other => panic!("{other:?}"),
        }
        let ev = events.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(ev.method, event::TELEMETRY);
    }

    /// An in-memory pipe for the test.
    fn pipe() -> (PipeW, PipeR) {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        (PipeW(tx), PipeR(rx, Vec::new()))
    }
    struct PipeW(Sender<Vec<u8>>);
    impl Write for PipeW {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            self.0
                .send(b.to_vec())
                .map_err(|_| std::io::Error::other("closed"))?;
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    struct PipeR(Receiver<Vec<u8>>, Vec<u8>);
    impl std::io::Read for PipeR {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.1.is_empty() {
                match self.0.recv() {
                    Ok(b) => self.1 = b,
                    Err(_) => return Ok(0),
                }
            }
            let n = buf.len().min(self.1.len());
            buf[..n].copy_from_slice(&self.1[..n]);
            self.1.drain(..n);
            Ok(n)
        }
    }
}
