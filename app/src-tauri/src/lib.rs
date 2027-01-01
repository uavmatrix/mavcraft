//! Tauri shell: exposes mavcraft-core to the UI as commands, events and channels.
//! No protocol logic lives here.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::autopilot::FlightMode;
use mavcraft_core::calibration::{AccelCal, RcChannelCal};
use mavcraft_core::camera_def::Value as CameraValue;
use mavcraft_core::camera_settings::CameraSettingsView;
use mavcraft_core::link::{list_serial_ports, SerialPortInfo};
use mavcraft_core::mission::{self, MissionItem, MissionType};
use mavcraft_core::params::Param;
use mavcraft_core::payload::{CameraModeName, Focus, GimbalMode, PartRef, PayloadView, Zoom};
use mavcraft_core::proximity::ProximityView;
use mavcraft_core::remote_id::{RemoteIdView, Settings as RemoteIdSettings};
use mavcraft_core::state::{PastText, Telemetry};
use mavcraft_core::sub::SubButton;
use mavcraft_core::transponder::{Control as TransponderControl, TransponderView};
use mavcraft_core::{Gcs, LinkConfig};
use mavcraft_video::VideoEvent;
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(desktop)]
use tauri_plugin_window_state::StateFlags;

mod ai;
mod ai_logs;
mod airspace;
mod cot;
mod demo;
mod diag;
mod dialog;
mod dronecan;
mod fleet;
mod flight;
mod follow;
mod golive;
mod hudout;
#[cfg(target_os = "ios")]
mod ios;
mod joystick;
mod link_doctor;
mod logbook;
mod logs;
mod map3d;
mod maps;
mod missions;
mod msp;
mod notch;
mod open_files;
mod plugin_drivers;
mod plugin_flight;
mod plugin_native;
mod plugins;
mod quit;
mod review;
mod rtk;
mod share;
mod shell;
mod sik;
mod sitl;
mod terrain;
mod tools;
mod uavlink;
#[cfg(desktop)]
mod updates;
#[cfg(mobile)]
#[path = "updates_mobile.rs"]
mod updates;
mod voice;
mod weather;
mod web_crash;

/// Error returned to the UI as `{ code, detail }`; the UI translates `code`.
#[derive(Debug, Serialize)]
pub struct CmdError {
    code: String,
    detail: Option<String>,
}

impl From<mavcraft_core::Error> for CmdError {
    fn from(e: mavcraft_core::Error) -> Self {
        let v = serde_json::to_value(&e).unwrap_or_default();
        CmdError {
            code: v
                .get("code")
                .and_then(|c| c.as_str())
                .unwrap_or("io")
                .to_string(),
            detail: v.get("detail").map(|d| match d {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            }),
        }
    }
}

pub(crate) fn io_err(e: impl std::fmt::Display) -> CmdError {
    CmdError {
        code: "io".into(),
        detail: Some(e.to_string()),
    }
}

pub(crate) type CmdResult<T> = Result<T, CmdError>;

/// How the app names itself to servers (NTRIP casters, the weather and
/// airspace services): the product name without spaces, a slash and the
/// version. The version comes from the package: the Tauri config has none,
/// so reading it there always gave `/0`.
pub(crate) fn app_agent(app: &AppHandle) -> String {
    agent_name(
        app.config().product_name.as_deref(),
        &app.package_info().version.to_string(),
    )
}

fn agent_name(product: Option<&str>, version: &str) -> String {
    format!("{}/{version}", product.unwrap_or("app").replace(' ', ""))
}

/// Telemetry channels by window label.
type TelemetryChannels = Arc<Mutex<std::collections::HashMap<String, Channel<Telemetry>>>>;
/// ADS-B traffic channels by window label.
type TrafficChannels = Arc<Mutex<std::collections::HashMap<String, Channel<TrafficFrame>>>>;

/// What the map gets twice a second: every target and the SBS client's state.
#[derive(Serialize, Clone)]
struct TrafficFrame {
    targets: Vec<mavcraft_core::adsb::TargetView>,
    sbs: mavcraft_core::adsb::SbsStatus,
    /// The internet traffic source.
    net: mavcraft_core::adsb_net::NetStatus,
    /// The Open Glider Network feed.
    ogn: mavcraft_core::ogn::Status,
    /// Demo traffic is running.
    demo: bool,
}

/// Fleet channels by window label.
pub(crate) type FleetChannels =
    Arc<Mutex<std::collections::HashMap<String, Channel<Vec<mavcraft_core::fleet::FleetVehicle>>>>>;

pub(crate) struct AppState {
    gcs: Gcs,
    telemetry_channel: TelemetryChannels,
    traffic_channel: TrafficChannels,
    fleet_channel: FleetChannels,
    sim: Mutex<Option<mavcraft_sim::Sim>>,
    /// The simulated fleet (Demo fleet), one simulator per vehicle.
    fleet_sims: Mutex<Vec<mavcraft_sim::Sim>>,
    /// Running video streams by id, so a late stop can't kill a newer stream.
    video: Mutex<std::collections::HashMap<u64, Stream>>,
    video_seq: std::sync::atomic::AtomicU64,
    /// The vehicle's network address, when a probe saw it (for RTSP on the vehicle).
    vehicle_ip: Mutex<Option<(String, std::net::IpAddr)>>,
    /// Counts demo-mode starts and ends, so a stale watcher knows to stop.
    demo_gen: std::sync::atomic::AtomicU64,
    /// Closes when demo mode's watcher has let go of its port.
    demo_watch: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
}

/// Run a blocking core call off the async runtime.
pub(crate) async fn blocking<T: Send + 'static>(
    gcs: &Gcs,
    f: impl FnOnce(Gcs) -> Result<T, mavcraft_core::Error> + Send + 'static,
) -> CmdResult<T> {
    let g = gcs.clone();
    tauri::async_runtime::spawn_blocking(move || f(g))
        .await
        .map_err(io_err)?
        .map_err(CmdError::from)
}

/// `blocking` for a command meant for one vehicle (Setup, Parameters, Tools):
/// the window says which (`expect`), and the core refuses it, sending
/// nothing, when another vehicle is active by the time it goes out.
pub(crate) async fn blocking_for<T: Send + 'static>(
    gcs: &Gcs,
    expect: Option<u8>,
    f: impl FnOnce(Gcs) -> Result<T, mavcraft_core::Error> + Send + 'static,
) -> CmdResult<T> {
    blocking(&gcs.for_vehicle(expect), f).await
}

// ------------------------------------------------------------------ link

/// Not on the main thread: the Start screen asks every few seconds, and
/// Windows can take a while to list its ports.
#[tauri::command]
async fn serial_ports() -> CmdResult<Vec<SerialPortInfo>> {
    tauri::async_runtime::spawn_blocking(list_serial_ports)
        .await
        .map_err(io_err)
}

/// Telemetry rates for the active vehicle (auto, custom per group, or the vehicle's own). Live.
#[tauri::command]
fn gcs_set_stream_rates(state: State<'_, AppState>, rates: mavcraft_core::rates::StreamRates) {
    state.gcs.set_stream_rates(rates);
}

/// MAVLink signing for links opened from now on.
#[tauri::command]
fn signing_set(
    state: State<'_, AppState>,
    settings: mavcraft_core::signing::SigningSettings,
) -> CmdResult<()> {
    state.gcs.set_signing(&settings)?;
    Ok(())
}

/// Install a signing key (64 hex digits) on the active vehicle; `None` removes it.
#[tauri::command]
async fn signing_send_key(state: State<'_, AppState>, key: Option<String>) -> CmdResult<()> {
    let key = match key {
        Some(k) => Some(mavcraft_core::signing::parse_key(&k).ok_or(mavcraft_core::Error::BadKey)?),
        None => None,
    };
    let gcs = state.gcs.clone();
    tauri::async_runtime::spawn_blocking(move || gcs.send_signing_key(key))
        .await
        .map_err(io_err)??;
    Ok(())
}

/// Our MAVLink system ID (1 to 255) and whether to send the GCS heartbeat. Live.
#[tauri::command]
fn gcs_set_identity(state: State<'_, AppState>, sysid: u8, heartbeat: bool) {
    state.gcs.set_identity(sysid, heartbeat);
}

/// Stop forwarding the vehicle traffic. The number returned is for
/// `gcs_set_forward`. On the main thread, so the numbers follow the order the
/// window asked in.
#[tauri::command]
fn gcs_stop_forward(state: State<'_, AppState>) -> u64 {
    state.gcs.stop_forward()
}

/// Forward all vehicle traffic over UDP to `host:port`, unless forwarding was
/// changed again since `asked`. Not on the main thread: looking up a name can
/// take many seconds, and the whole window waited for it.
#[tauri::command]
async fn gcs_set_forward(state: State<'_, AppState>, target: String, asked: u64) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.set_forward(&target, asked)).await
}

#[tauri::command]
async fn connect(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    adopt: Option<bool>,
    only_sysid: Option<u8>,
) -> CmdResult<()> {
    let cfg = LinkConfig::parse(&url)?;
    // The user picked this link for a vehicle: the first one heard joins by itself.
    if adopt.unwrap_or(false) {
        state.gcs.expect_vehicle_on(&cfg.to_url());
    }
    demo::end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    state.gcs.clear_trusted();
    let mut wait = std::time::Duration::ZERO;
    if cfg.serial_port().is_some() {
        // The firmware tools may hold the port (bootloader search or a board
        // waiting in its bootloader): free it first.
        let rebooted = app
            .try_state::<tools::ToolsState>()
            .is_some_and(|t| tools::release_serial(&t));
        wait = std::time::Duration::from_millis(if rebooted { 3000 } else { 400 });
    }
    // A simulator's link: only its own vehicle may ever join there.
    blocking(&state.gcs, move |g| g.connect_after(&cfg, only_sysid, wait)).await
}

#[derive(Serialize)]
struct AutoConnect {
    url: String,
    /// A vehicle answered during detection (otherwise we are listening on the fallback).
    found: bool,
    /// The user started the demo or opened a link during the search: nothing was opened here.
    superseded: bool,
}

/// Look for a vehicle on the usual links (UDP 14550, TCP 5760, USB autopilots and
/// radios) and connect to the first that answers. If none does, open `fallback`
/// (the last link used, or UDP 14550) and wait there.
#[tauri::command]
async fn auto_connect(
    state: State<'_, AppState>,
    fallback: Option<String>,
) -> CmdResult<AutoConnect> {
    if let Some(url) = state.gcs.link_url() {
        return Ok(AutoConnect {
            found: state.gcs.target().0 != 0,
            // Demo was pressed before the search began.
            superseded: state.gcs.is_sim_link(&url),
            url,
        });
    }
    demo::end(&state);
    let gen = state.demo_gen.load(std::sync::atomic::Ordering::SeqCst);
    let found = tauri::async_runtime::spawn_blocking(|| {
        mavcraft_core::detect::autodetect(Duration::from_millis(2500))
    })
    .await
    .map_err(io_err)?;
    // Whatever starts a demo, a simulator or a link counts `demo_gen` up. It
    // came later than this search, so it stays: opening a link now would leave
    // the demo without its vehicles.
    if state.demo_gen.load(std::sync::atomic::Ordering::SeqCst) != gen {
        return Ok(AutoConnect {
            url: state.gcs.link_url().unwrap_or_default(),
            found: false,
            superseded: true,
        });
    }
    if let Some(d) = &found {
        *state.vehicle_ip.lock().unwrap() = d.peer.map(|ip| (d.link.to_url(), ip));
    }
    let (cfg, hit) = match found.map(|d| d.link) {
        Some(c) => (c, true),
        None => (
            fallback
                .and_then(|u| LinkConfig::parse(&u).ok())
                .unwrap_or_default(),
            false,
        ),
    };
    let url = cfg.to_url();
    let opened = blocking(&state.gcs, move |g| g.connect(&cfg)).await;
    if opened.as_ref().is_err_and(|e| e.code == "cancelled") {
        // The user connected elsewhere while this link was opening.
        return Ok(AutoConnect {
            url: state.gcs.link_url().unwrap_or_default(),
            found: false,
            superseded: true,
        });
    }
    if hit {
        opened?;
    } else if let Err(e) = opened {
        // A stale fallback (unplugged radio) must not leave us with no link at all.
        log::warn!("fallback {url} failed ({}); listening on UDP 14550", e.code);
        let d = LinkConfig::default();
        let u = d.to_url();
        blocking(&state.gcs, move |g| g.connect(&d)).await?;
        return Ok(AutoConnect {
            url: u,
            found: false,
            superseded: false,
        });
    }
    Ok(AutoConnect {
        url,
        found: hit,
        superseded: false,
    })
}

#[derive(Serialize)]
struct AppVersion {
    version: &'static str,
    git: &'static str,
}

/// The app version (from Cargo.toml, the single source) and the build's git hash.
#[tauri::command]
fn app_version() -> AppVersion {
    AppVersion {
        version: env!("CARGO_PKG_VERSION"),
        git: env!("MAVCRAFT_GIT_HASH"),
    }
}

/// Open an https or mailto link in the system browser or mail client (Help page).
#[tauri::command]
fn open_url(_app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|e| e.to_string())?;
    // Plain http only to a device on the local network (a WiFi module's
    // own web page, such as DroneBridge's at 192.168.2.1).
    let local_http = parsed.scheme() == "http"
        && matches!(parsed.host(), Some(url::Host::Ipv4(ip)) if ip.is_private() || ip.is_link_local());
    if !matches!(parsed.scheme(), "https" | "mailto") && !local_http {
        return Err("only https and mailto links can be opened".into());
    }
    #[cfg(mobile)]
    {
        use tauri_plugin_opener::OpenerExt;
        _app.opener()
            .open_url(parsed.as_str(), None::<&str>)
            .map_err(|e| e.to_string())
    }
    #[cfg(desktop)]
    open_with_system(&parsed)
}

#[cfg(desktop)]
fn open_with_system(parsed: &url::Url) -> Result<(), String> {
    let mut cmd = if cfg!(target_os = "windows") {
        // Not explorer.exe: given a URL with a query string ("?template=...")
        // it opens File Explorer instead of the browser. The URL protocol
        // handler passes the whole link to the default browser.
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open")
    } else {
        std::process::Command::new("xdg-open")
    };
    cmd.arg(parsed.as_str())
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Serialize)]
struct VideoSource {
    url: String,
    /// "mavlink", "udp" or "rtsp".
    kind: &'static str,
    from: Option<String>,
}

/// The address of a link's host, which can be a name ("drone.local"). One is
/// enough: the same camera at two addresses would be two sources.
async fn vehicle_ip(host: &str) -> Option<std::net::IpAddr> {
    let look = tokio::net::lookup_host((host, 0));
    match tokio::time::timeout(Duration::from_secs(2), look).await {
        Ok(Ok(a)) => a.map(|a| a.ip()).min_by_key(|ip| ip.is_ipv6()),
        _ => None,
    }
}

/// Look for video: streams the vehicle's cameras announce over MAVLink, RTP
/// arriving on UDP 5600-5602, and RTSP servers on the vehicle's address.
#[tauri::command]
async fn video_detect(
    state: State<'_, AppState>,
    playing: Option<String>,
) -> CmdResult<Vec<VideoSource>> {
    let g = state.gcs.clone();
    let announced = tauri::async_runtime::spawn_blocking(move || {
        g.video_stream_uris(Duration::from_millis(1200))
    });
    // The link of the vehicle in use, as its cameras are the ones asked above.
    let url = state.gcs.vehicle_link();
    let link = url.as_deref().and_then(|u| LinkConfig::parse(u).ok());
    // Vehicle hosts: the probe's peer on that link, or the host of a TCP / UDP-out link.
    let probed = state.vehicle_ip.lock().unwrap().clone();
    let mut hosts: Vec<std::net::IpAddr> = probed
        .filter(|(on, _)| Some(on) == url.as_ref())
        .map(|(_, ip)| ip)
        .into_iter()
        .collect();
    if let Some(LinkConfig::Tcp { host, .. } | LinkConfig::UdpOut { host, .. }) = &link {
        if let Some(ip) = vehicle_ip(host).await.filter(|ip| !hosts.contains(ip)) {
            hosts.push(ip);
        }
    }
    // Don't steal the port of a stream that is already playing.
    let skip: Vec<u16> = playing
        .and_then(|u| url::Url::parse(&u).ok())
        .filter(|u| u.scheme() == "udp")
        .and_then(|u| u.port())
        .into_iter()
        .collect();
    let probed = mavcraft_video::detect::detect(hosts, skip, Duration::from_millis(1500)).await;
    // Over a UAVcast direct link the drone's cameras arrive through the link
    // (below). The addresses it announces are on its own network, which this
    // computer usually can't reach: offering them only gives a dead stream.
    let over_link = matches!(link, Some(LinkConfig::Uavlink { .. }));
    let mut out: Vec<VideoSource> = announced
        .await
        .map_err(io_err)?
        .into_iter()
        .filter(|_| !over_link)
        .filter(|u| u.starts_with("rtsp") || u.starts_with("udp") || u.starts_with("http"))
        .map(|url| VideoSource {
            url,
            kind: "mavlink",
            from: None,
        })
        .collect();
    // Cameras arriving over a UAVcast direct link.
    for l in mavcraft_core::uavlink::links() {
        for (i, url) in l.video_urls.iter().enumerate() {
            if l.cameras_active.get(i) == Some(&true) {
                out.push(VideoSource {
                    url: url.clone(),
                    kind: "uavcast",
                    from: Some(format!("{}", i + 1)),
                });
            }
        }
    }
    for f in probed {
        if !out.iter().any(|o| o.url == f.url) {
            out.push(VideoSource {
                url: f.url,
                kind: f.kind,
                from: f.from,
            });
        }
    }
    Ok(out)
}

/// Start the built-in simulated vehicle and connect to it.
#[tauri::command]
async fn start_demo(state: State<'_, AppState>) -> CmdResult<()> {
    let port = 14599;
    state.gcs.disconnect();
    demo::end(&state);
    flight::stop_sim();
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    state.gcs.pair_trusted(&[1]);
    let cfg = LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    };
    state.gcs.mark_sim_link(&cfg.to_url());
    blocking(&state.gcs, move |g| g.connect(&cfg)).await?;
    let sim = mavcraft_sim::Sim::start(&format!("udpout:127.0.0.1:{port}")).map_err(io_err)?;
    // A MAVLink camera with settings (definition file), next to the autopilot's.
    sim.add_camera(None);
    *state.sim.lock().unwrap() = Some(sim);
    state.gcs.set_param_defaults(sim_defaults());
    Ok(())
}

/// The simulator's parameter defaults, so the demo can show and reset them.
pub(crate) fn sim_defaults() -> Vec<(String, f64)> {
    mavcraft_sim::params::defaults()
        .into_iter()
        .map(|(n, v, _)| (n, (v as f64 * 1e6).round() / 1e6))
        .collect()
}

#[tauri::command]
async fn disconnect(state: State<'_, AppState>) -> CmdResult<()> {
    let g = state.gcs.clone();
    tauri::async_runtime::spawn_blocking(move || g.disconnect())
        .await
        .map_err(io_err)?;
    state.gcs.clear_trusted();
    demo::end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    Ok(())
}

#[derive(Serialize)]
struct LinkInfo {
    connected: bool,
    url: Option<String>,
    /// Every open link (the first is `url`).
    links: Vec<String>,
    /// The open links that are the app's own simulators: gone after a restart.
    #[serde(rename = "simLinks")]
    sim_links: Vec<String>,
    demo: bool,
    vehicle: bool,
}

#[tauri::command]
fn link_info(state: State<'_, AppState>) -> LinkInfo {
    let links = state.gcs.link_urls();
    let sim_links = links
        .iter()
        .filter(|u| state.gcs.is_sim_link(u))
        .cloned()
        .collect();
    LinkInfo {
        // Also while the only link is being reopened: it is still the user's
        // link, with its vehicle, and removing or closing it must stop that.
        connected: !links.is_empty(),
        url: state.gcs.link_url().or_else(|| links.first().cloned()),
        links,
        sim_links,
        demo: state.sim.lock().unwrap().is_some() || !state.fleet_sims.lock().unwrap().is_empty(),
        vehicle: state.gcs.target().0 != 0,
    }
}

/// The links (by URL) the user marked as high latency (satellite). The
/// whole list each time; links not in it are normal links.
#[tauri::command]
fn set_high_latency_links(state: State<'_, AppState>, urls: Vec<String>) {
    state.gcs.set_high_latency_links(&urls);
}

/// High latency links with their byte counters.
#[tauri::command]
fn high_latency_links(state: State<'_, AppState>) -> Vec<mavcraft_core::gcs::HighLatencyLink> {
    state.gcs.high_latency_links()
}

#[tauri::command]
fn reset_high_latency_counters(state: State<'_, AppState>, url: String) {
    state.gcs.reset_high_latency_counters(&url);
}

// ------------------------------------------------------------------ telemetry

#[tauri::command]
fn subscribe_telemetry(
    window: tauri::Window,
    state: State<'_, AppState>,
    channel: Channel<Telemetry>,
) {
    // One channel per window, so detached video windows get telemetry too.
    state
        .telemetry_channel
        .lock()
        .unwrap()
        .insert(window.label().to_string(), channel);
}

/// Every message type the vehicle sends with its numeric fields (gadget picker).
#[tauri::command]
fn mav_fields(state: State<'_, AppState>) -> Vec<mavcraft_core::livefields::MsgFields> {
    let mut v = state.gcs.field_catalog();
    // Values of driver plugins, as `PLUGIN#<plugin>/<value>`.
    v.extend(plugin_drivers::catalog());
    v
}

/// Capture every value of these `MESSAGE.field` keys for the tuning graph
/// (empty stops), and ask the vehicle for those messages (plus attitude and
/// PID_TUNING) at `hz` while it runs.
#[tauri::command]
fn scope_watch(state: State<'_, AppState>, keys: Vec<String>, hz: Option<f32>) {
    state.gcs.scope_watch(&keys);
    state
        .gcs
        .scope_rates(&keys, if keys.is_empty() { None } else { hz });
}

/// Samples captured since the last call.
#[tauri::command]
fn scope_drain(state: State<'_, AppState>) -> mavcraft_core::livefields::ScopeData {
    state.gcs.scope_drain()
}

/// Current values of `MESSAGE.field` keys, for gadgets (null when missing).
#[tauri::command]
fn mav_values(state: State<'_, AppState>, keys: Vec<String>) -> Vec<Option<f64>> {
    let mut v = state.gcs.field_values(&keys);
    for (k, x) in keys.iter().zip(v.iter_mut()) {
        if k.starts_with(plugin_drivers::KEY_PREFIX) {
            *x = plugin_drivers::value_of(k);
        }
    }
    v
}

#[tauri::command]
fn param_defaults(state: State<'_, AppState>) -> std::collections::BTreeMap<String, f64> {
    state.gcs.param_defaults()
}

/// What was changed from here on the active vehicle, with the old values.
#[tauri::command]
fn param_edits(state: State<'_, AppState>) -> mavcraft_core::gcs::ParamEditsView {
    state.gcs.param_edits()
}

#[tauri::command]
fn status_messages(state: State<'_, AppState>) -> Vec<PastText> {
    state.gcs.past_texts()
}

/// PX4's health and arming check report for the active vehicle.
#[tauri::command]
fn health_status(state: State<'_, AppState>) -> mavcraft_core::gcs::HealthStatus {
    state.gcs.health_status()
}

/// The shown vehicle's own parameter metadata (PX4 serves it over MAVFTP),
/// so Setup offers what its firmware has. Errors when it serves none.
#[tauri::command]
async fn vehicle_param_meta(
    state: State<'_, AppState>,
    expect: Option<u8>,
) -> CmdResult<mavcraft_core::gcs::VehicleParamMeta> {
    blocking_for(&state.gcs, expect, |g| g.vehicle_param_meta()).await
}

/// Ask the vehicle to run its arming checks and report them now.
#[tauri::command]
fn run_prearm_checks(state: State<'_, AppState>) -> CmdResult<()> {
    Ok(state.gcs.run_prearm_checks()?)
}

// ------------------------------------------------------------------ ADS-B

#[tauri::command]
fn subscribe_traffic(
    window: tauri::Window,
    state: State<'_, AppState>,
    channel: Channel<TrafficFrame>,
) {
    state
        .traffic_channel
        .lock()
        .unwrap()
        .insert(window.label().to_string(), channel);
}

/// Connect to an SBS-1 server (`enabled`), or disconnect. Reconnects on its own.
#[tauri::command]
async fn adsb_sbs(
    state: State<'_, AppState>,
    enabled: bool,
    host: String,
    port: u16,
) -> CmdResult<()> {
    let host = host.trim().to_string();
    if enabled && host.is_empty() {
        return Err(mavcraft_core::Error::BadAddress(host).into());
    }
    let g = state.gcs.clone();
    // Stopping a client joins its thread (up to half a second): not on the UI's thread.
    tauri::async_runtime::spawn_blocking(move || g.adsb_sbs(enabled.then_some((host, port))))
        .await
        .map_err(io_err)
}

/// Start demo traffic around the vehicle (or `lat`/`lon`, e.g. the map centre), or stop it.
#[tauri::command]
async fn adsb_demo(state: State<'_, AppState>, on: bool, lat: f64, lon: f64) -> CmdResult<()> {
    blocking(&state.gcs, move |g| {
        g.adsb_demo(on.then_some((lat, lon, 0.0)))
    })
    .await
}

/// Poll an internet ADS-B aggregator (`cfg`), or stop it (`null`).
#[tauri::command]
async fn adsb_net(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    cfg: Option<mavcraft_core::adsb_net::NetConfig>,
) -> CmdResult<()> {
    let ua = format!("{} (+https://uavmatrix.com)", app_agent(&app));
    let g = state.gcs.clone();
    // Stopping a feed joins its thread, and the keychain can block: not on
    // the UI's thread.
    tauri::async_runtime::spawn_blocking(move || {
        let key = cfg
            .filter(|c| c.provider.takes_key())
            .and_then(|_| adsb_key::get());
        g.adsb_net(cfg, &ua, key)
    })
    .await
    .map_err(io_err)
}

/// The airplanes.live API key, kept in the OS keychain (or for this session
/// when there is none).
mod adsb_key {
    use std::sync::Mutex;

    const SERVICE: &str = "com.uavmatrix.oxide.airplaneslive";
    const ACCOUNT: &str = "api-key";
    /// This session's key when the keychain couldn't take the change: a key,
    /// or "" for "removed" (so an older keychain key isn't read back).
    static SESSION: Mutex<Option<String>> = Mutex::new(None);

    fn entry() -> Option<keyring::Entry> {
        keyring::Entry::new(SERVICE, ACCOUNT).ok()
    }

    pub fn get() -> Option<String> {
        if let Some(k) = SESSION.lock().unwrap().clone() {
            return Some(k).filter(|k| !k.is_empty());
        }
        entry()
            .and_then(|e| e.get_password().ok())
            .filter(|k| !k.trim().is_empty())
    }

    /// Store `key` (empty removes it). Returns where the change went: the
    /// keychain, or only this session when the keychain refused it.
    pub fn set(key: &str) -> &'static str {
        let key = key.trim();
        let stored = match entry() {
            Some(e) if key.is_empty() => match e.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
                Err(err) => Err(err),
            },
            Some(e) => e.set_password(key),
            None => Err(keyring::Error::NoStorageAccess(
                "no keychain".to_string().into(),
            )),
        };
        let mut session = SESSION.lock().unwrap();
        match stored {
            Ok(()) => {
                *session = None;
                "keychain"
            }
            Err(err) => {
                log::warn!(
                    "keychain unavailable, keeping the airplanes.live key change for this session: {err}"
                );
                *session = Some(key.to_string());
                "session"
            }
        }
    }
}

/// Whether an airplanes.live API key is set.
#[tauri::command]
async fn adsb_has_key() -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(|| adsb_key::get().is_some())
        .await
        .map_err(io_err)
}

/// Store the airplanes.live API key (empty deletes it). Returns where it went.
/// The UI restarts the feed afterwards.
#[tauri::command]
async fn adsb_set_key(key: String) -> CmdResult<&'static str> {
    tauri::async_runtime::spawn_blocking(move || adsb_key::set(&key))
        .await
        .map_err(io_err)
}

/// Where the internet source looks while the vehicle has no position.
#[tauri::command]
fn adsb_net_centre(state: State<'_, AppState>, lat: f64, lon: f64) {
    state.gcs.adsb_net_centre(lat, lon);
}

#[tauri::command]
fn adsb_proximity(state: State<'_, AppState>, proximity: mavcraft_core::adsb::Proximity) {
    state.gcs.set_proximity(proximity);
}

// ------------------------------------------------------------------ actions

#[tauri::command]
async fn arm(state: State<'_, AppState>, arm: bool, force: bool) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.arm(arm, force)).await
}

#[tauri::command]
fn flight_modes(state: State<'_, AppState>) -> Vec<FlightMode> {
    state.gcs.available_modes()
}

/// The active vehicle's kind, modes, and what Return, Land, Hold, Mission and
/// Takeoff do on it, from one reading.
#[tauri::command]
fn vehicle_profile(state: State<'_, AppState>) -> mavcraft_core::autopilot::Profile {
    state.gcs.vehicle_profile()
}

/// View only: the core sends nothing that changes a vehicle (`view_only.rs`).
#[tauri::command]
fn set_view_only(state: State<'_, AppState>, on: bool) {
    state.gcs.set_view_only(on);
}

#[tauri::command]
async fn set_mode(state: State<'_, AppState>, mode: String) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.set_mode(&mode)).await
}

#[tauri::command]
async fn takeoff(state: State<'_, AppState>, alt: f32) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.takeoff(alt)).await
}

/// Arm (if needed) and take off: one confirmed action for a disarmed vehicle.
#[tauri::command]
async fn arm_and_takeoff(state: State<'_, AppState>, alt: f32) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.arm_and_takeoff(alt)).await
}

/// Arm (if needed) and start the mission.
#[tauri::command]
async fn arm_and_start_mission(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| g.arm_and_start_mission()).await
}

#[tauri::command]
async fn rtl(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| g.return_to_launch()).await
}

#[tauri::command]
async fn land(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| g.land()).await
}

/// Abort landing (go-around); `climb_to` m above home, 0 = the landing's own.
#[tauri::command]
async fn go_around(state: State<'_, AppState>, climb_to: f32) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.go_around(climb_to)).await
}

#[tauri::command]
async fn start_mission(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| g.start_mission()).await
}

#[tauri::command]
async fn reboot(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.reboot()).await
}

// ------------------------------------------------------------------ parameters

#[tauri::command]
fn params(state: State<'_, AppState>) -> Vec<Param> {
    state.gcs.params()
}

/// The vehicle whose complete parameter list the core holds now.
#[tauri::command]
fn params_owner(state: State<'_, AppState>) -> Option<u8> {
    state.gcs.params_owner()
}

/// Read a few parameters by name (the ones a feature adds once switched on).
#[tauri::command]
async fn read_params(state: State<'_, AppState>, names: Vec<String>) -> CmdResult<Vec<Param>> {
    blocking(&state.gcs, move |g| g.read_params(&names)).await
}

/// Read a few parameters of any fleet vehicle by name, over its own link.
/// The ones it doesn't have, or doesn't answer for, are left out.
#[tauri::command]
async fn vehicle_params(
    state: State<'_, AppState>,
    sysid: u8,
    names: Vec<String>,
) -> CmdResult<std::collections::BTreeMap<String, f64>> {
    blocking(&state.gcs, move |g| {
        Ok(names
            .into_iter()
            .filter_map(|n| g.read_vehicle_param(sysid, &n).map(|v| (n, v)))
            .collect())
    })
    .await
}

#[tauri::command]
async fn refresh_params(state: State<'_, AppState>) -> CmdResult<usize> {
    blocking(&state.gcs, |g| g.fetch_params()).await
}

#[tauri::command]
async fn set_param(
    state: State<'_, AppState>,
    expect: Option<u8>,
    name: String,
    value: f64,
) -> CmdResult<f64> {
    blocking_for(&state.gcs, expect, move |g| g.set_param(&name, value)).await
}

/// Save all parameters as a Mission Planner style `.param` file.
#[tauri::command]
async fn save_params(state: State<'_, AppState>, names: Option<Vec<String>>) -> CmdResult<bool> {
    let only: Option<std::collections::HashSet<String>> = names.map(|n| n.into_iter().collect());
    let mut text = String::new();
    // The list on the page, not only what a new read has brought in so far:
    // saved during a refresh the file was empty or half.
    for p in state.gcs.params_held() {
        if only.as_ref().is_some_and(|o| !o.contains(&p.name)) {
            continue;
        }
        text.push_str(&format!(
            "{},{}\n",
            p.name,
            mavcraft_core::params::file_value(p.value)
        ));
    }
    save_text("vehicle.param", "Parameters", "param", text).await
}

/// Pick a parameter file (.param, .parm, .txt) and return its name and text, or None when cancelled.
#[tauri::command]
async fn param_file_open() -> CmdResult<Option<(String, String)>> {
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Parameters", &["param", "parm", "params", "txt"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&file.read().await).into_owned();
    Ok(Some((file.file_name(), text)))
}

/// ArduPilot parameter docs for the active vehicle's type and release
/// (downloaded and cached, or the bundled copy offline). None on PX4.
#[tauri::command]
async fn param_docs(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> CmdResult<Option<mavcraft_core::param_docs::ParamDocs>> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("param-docs");
    blocking(&state.gcs, move |g| {
        Ok(g.param_docs_for()
            .and_then(|want| mavcraft_core::param_docs::load(&dir, &want)))
    })
    .await
}

// ------------------------------------------------------------------ missions

#[tauri::command]
async fn mission_download(
    state: State<'_, AppState>,
    kind: Option<MissionType>,
) -> CmdResult<Vec<MissionItem>> {
    let kind = kind.unwrap_or_default();
    blocking(&state.gcs, move |g| g.mission_download_of(kind)).await
}

#[tauri::command]
async fn mission_upload(
    state: State<'_, AppState>,
    items: Vec<MissionItem>,
    kind: Option<MissionType>,
) -> CmdResult<mission::MissionWritten> {
    let mut items = items;
    mission::renumber(&mut items);
    let kind = kind.unwrap_or_default();
    blocking(&state.gcs, move |g| g.mission_write(&items, kind)).await
}

#[tauri::command]
async fn mission_resume(
    state: State<'_, AppState>,
    from: u16,
    expect: Option<String>,
) -> CmdResult<mavcraft_core::mission_resume::Resumed> {
    blocking(&state.gcs, move |g| {
        g.mission_resume(from, expect.as_deref())
    })
    .await
}

#[tauri::command]
fn mission_fingerprint(items: Vec<MissionItem>) -> String {
    mavcraft_core::mission_resume::fingerprint(&items)
}

#[tauri::command]
async fn mission_start_now(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| g.mission_start_now()).await
}

#[tauri::command]
async fn mission_continue_at(state: State<'_, AppState>, seq: u16) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.mission_continue_at(seq)).await
}

#[tauri::command]
async fn mission_clear(
    state: State<'_, AppState>,
    kind: Option<MissionType>,
    expect: Option<u8>,
) -> CmdResult<()> {
    let kind = kind.unwrap_or_default();
    blocking_for(&state.gcs, expect, move |g| g.mission_clear_of(kind)).await
}

#[tauri::command]
async fn mission_save(items: Vec<MissionItem>, kind: Option<MissionType>) -> CmdResult<bool> {
    let mut items = items;
    mission::renumber(&mut items);
    let name = match kind.unwrap_or_default() {
        MissionType::Mission => "mission.waypoints",
        MissionType::Fence => "fence.waypoints",
        MissionType::Rally => "rally.waypoints",
    };
    save_text(
        name,
        "Waypoints",
        "waypoints",
        mission::to_waypoints_file(&items),
    )
    .await
}

#[tauri::command]
async fn mission_load() -> CmdResult<Option<Vec<MissionItem>>> {
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Waypoints", &["waypoints", "txt"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&file.read().await).into_owned();
    Ok(Some(mission::from_waypoints_file(&text)?))
}

/// What the planner's Open button found in a file.
#[derive(serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Opened {
    /// A mission (`.plan`, `.waypoints` or Mission Planner's `.mission`), with any fence and rally points.
    Mission {
        name: String,
        file: mavcraft_core::plan_file::PlanFile,
    },
    /// Shapes from a GIS file (KML, KMZ, shapefile) for the user to place.
    Shapes {
        name: String,
        features: Vec<mavcraft_core::geofile::Feature>,
    },
}

/// Pick a mission or GIS file and read it.
#[tauri::command]
async fn plan_open() -> CmdResult<Option<Opened>> {
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .add_filter(
            "Missions and shapes",
            &[
                "plan",
                "waypoints",
                "mission",
                "txt",
                "kml",
                "kmz",
                "shp",
                "zip",
            ],
        )
        .add_filter("Missions", &["plan", "waypoints", "mission", "txt"])
        .add_filter("KML, KMZ, shapefile", &["kml", "kmz", "shp", "zip"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let bytes = file.read().await;
    read_plan(file.file_name(), file.path(), &bytes).map(Some)
}

/// Read a mission file opened with the app (Explorer, Finder, "Open with").
#[tauri::command]
async fn plan_open_path(path: String) -> CmdResult<Opened> {
    let path = std::path::PathBuf::from(path);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let bytes = std::fs::read(&path).map_err(|e| io_err(format!("{}: {e}", path.display())))?;
    read_plan(name, &path, &bytes)
}

fn read_plan(name: String, path: &std::path::Path, bytes: &[u8]) -> CmdResult<Opened> {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    Ok(match ext.as_str() {
        "plan" | "mission" => Opened::Mission {
            name,
            file: mavcraft_core::plan_file::from_plan_file(&String::from_utf8_lossy(bytes))?,
        },
        "waypoints" | "txt" => Opened::Mission {
            name,
            file: mavcraft_core::plan_file::PlanFile {
                mission: mission::from_waypoints_file(&String::from_utf8_lossy(bytes))?,
                ..Default::default()
            },
        },
        _ => {
            let path = path.to_path_buf();
            let features = mavcraft_core::geofile::read(&name, bytes, |ext| {
                std::fs::read(path.with_extension(ext)).ok()
            })?;
            Opened::Shapes { name, features }
        }
    })
}

/// Where a file picked in a save dialog goes. Linux dialogs don't add an
/// extension to a name typed without one, and the open dialogs only list files
/// that have it. `known` are the ones to leave alone, the first is added. A
/// file already there is never replaced: the dialog asked about another name.
fn named(path: &std::path::Path, known: &[&str]) -> std::path::PathBuf {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let has = |e: &&str| name.to_ascii_lowercase().ends_with(&format!(".{e}"));
    if known.iter().any(has) {
        return path.to_path_buf();
    }
    let ext = known[0];
    let first = path.with_file_name(format!("{name}.{ext}"));
    if !first.exists() {
        return first;
    }
    (2..)
        .map(|n| path.with_file_name(format!("{name}-{n}.{ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

/// Save the mission as a QGC `.plan` (with fence and rally points) or a Mission Planner `.waypoints`, by the chosen extension.
/// None: cancelled. True: the plan has a fence or rally points, which the `.waypoints` file doesn't.
#[tauri::command]
async fn plan_save(
    items: Vec<MissionItem>,
    fence: Option<mavcraft_core::plan_file::PlanFence>,
    rally: Option<Vec<mavcraft_core::plan_file::RallyPoint>>,
    vehicle: Option<mavcraft_core::plan_file::PlanVehicle>,
) -> CmdResult<Option<bool>> {
    let mut items = items;
    mission::renumber(&mut items);
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .set_file_name("mission.plan")
        .add_filter("QGroundControl plan", &["plan"])
        .add_filter("Mission Planner waypoints", &["waypoints"])
        .save_file()
        .await
    else {
        return Ok(None);
    };
    let path = named(file.path(), &["plan", "waypoints", "txt"]);
    let waypoints = !mavcraft_core::plan_file::is_plan(&path);
    let fence = fence.unwrap_or_default();
    let rally = rally.unwrap_or_default();
    let left_out = mavcraft_core::plan_file::leaves_out(&path, &fence, &rally);
    let text = if waypoints {
        mission::to_waypoints_file(&items)
    } else {
        mavcraft_core::plan_file::to_plan_file(&items, &fence, &rally, vehicle.unwrap_or_default())
    };
    std::fs::write(path, text).map_err(io_err)?;
    Ok(Some(left_out))
}

async fn save_text(default: &str, filter: &str, ext: &str, text: String) -> CmdResult<bool> {
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .set_file_name(default)
        .add_filter(filter, &[ext])
        .save_file()
        .await
    else {
        return Ok(false);
    };
    // What the matching open dialog lists.
    let known: &[&str] = match ext {
        "param" => &["param", "parm", "params", "txt"],
        "waypoints" => &["waypoints", "txt"],
        _ => &[ext],
    };
    std::fs::write(named(file.path(), known), text).map_err(io_err)?;
    Ok(true)
}

/// Save a JSON document the UI made (e.g. a cockpit template) through a save dialog.
#[tauri::command]
async fn json_save(name: String, text: String) -> CmdResult<bool> {
    save_text(&name, "JSON", "json", text).await
}

/// Save text the UI made (a log or message export) through a save dialog that
/// starts in `dir` (the folder used last time). Returns the file written, or
/// None when cancelled.
#[tauri::command]
async fn text_export(name: String, dir: Option<String>, text: String) -> CmdResult<Option<String>> {
    let csv = name.to_ascii_lowercase().ends_with(".csv");
    let mut dlg = crate::dialog::AsyncFileDialog::new().set_file_name(&name);
    dlg = if csv {
        dlg.add_filter("CSV", &["csv"])
    } else {
        dlg.add_filter("Text", &["txt", "log"])
    };
    if let Some(d) = dir.filter(|d| std::path::Path::new(d).is_dir()) {
        dlg = dlg.set_directory(d);
    }
    let Some(file) = dlg.save_file().await else {
        return Ok(None);
    };
    file.write(text.as_bytes()).await.map_err(io_err)?;
    Ok(Some(file.path().display().to_string()))
}

/// Pick a JSON file and return its text, or None when cancelled.
#[tauri::command]
async fn json_open() -> CmdResult<Option<String>> {
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .add_filter("JSON", &["json"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let bytes = file.read().await;
    String::from_utf8(bytes).map(Some).map_err(io_err)
}

/// A fleet file picked through the open dialog: where it is and what it holds.
#[derive(serde::Serialize)]
struct PickedFile {
    path: String,
    text: String,
}

/// Pick a fleet file; returns its path (to save it back later) and its text.
#[tauri::command]
async fn fleet_file_open() -> CmdResult<Option<PickedFile>> {
    let Some(file) = crate::dialog::AsyncFileDialog::new()
        .add_filter("JSON", &["json"])
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    let path = file.path().display().to_string();
    let text = String::from_utf8(file.read().await).map_err(io_err)?;
    Ok(Some(PickedFile { path, text }))
}

/// Save a fleet file through a save dialog. With `path` (where the fleet was
/// opened from or last saved), the dialog starts in that folder with that file
/// name, so picking it again overwrites it after the system's own question.
/// Returns the file written, or None when cancelled.
#[tauri::command]
async fn fleet_file_save_as(
    name: String,
    path: Option<String>,
    text: String,
) -> CmdResult<Option<String>> {
    if !is_fleet_file(&text) {
        return Err(io_err("not a fleet file"));
    }
    let mut dlg = crate::dialog::AsyncFileDialog::new().add_filter("JSON", &["json"]);
    let old = path.as_deref().map(std::path::Path::new);
    match old.and_then(|p| Some((p.parent()?, p.file_name()?))) {
        Some((dir, file)) if dir.is_dir() => {
            dlg = dlg.set_directory(dir).set_file_name(file.to_string_lossy())
        }
        _ => dlg = dlg.set_file_name(&name),
    }
    let Some(file) = dlg.save_file().await else {
        return Ok(None);
    };
    let path = named(file.path(), &["json"]);
    std::fs::write(&path, text).map_err(io_err)?;
    Ok(Some(path.display().to_string()))
}

/// Write a fleet back to the file it was opened from or last saved to, without
/// a dialog. Only ever replaces an existing fleet file with another fleet file,
/// so a wrong path can't touch anything else.
#[tauri::command]
async fn fleet_file_write(path: String, text: String) -> CmdResult<()> {
    let p = std::path::PathBuf::from(&path);
    let json = p
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("json"));
    if !json || !is_fleet_file(&text) {
        return Err(io_err("not a fleet file"));
    }
    let old = std::fs::read_to_string(&p).map_err(io_err)?;
    if !is_fleet_file(&old) {
        return Err(io_err("that file is no longer a fleet file"));
    }
    std::fs::write(&p, text).map_err(io_err)
}

/// A MavCraft fleet file: JSON with `"format": "mavcraft-fleet"`.
fn is_fleet_file(text: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(text)
        .is_ok_and(|v| v.get("format").and_then(|f| f.as_str()) == Some("mavcraft-fleet"))
}

// ------------------------------------------------------------------ setup and calibration

#[tauri::command]
async fn accel_cal_start(
    state: State<'_, AppState>,
    expect: Option<u8>,
    kind: AccelCal,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.accel_cal_start(kind)).await
}

#[tauri::command]
async fn accel_cal_next(state: State<'_, AppState>, expect: Option<u8>, pos: u32) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.accel_cal_next(pos)).await
}

#[tauri::command]
async fn accel_cal_cancel(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.accel_cal_cancel()).await
}

#[tauri::command]
async fn gyro_cal(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.gyro_cal()).await
}

#[tauri::command]
async fn baro_cal(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.baro_cal()).await
}

#[tauri::command]
async fn mag_cal_start(
    state: State<'_, AppState>,
    expect: Option<u8>,
    mask: u8,
    autosave: bool,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.mag_cal_start(mask, autosave)).await
}

#[tauri::command]
async fn mag_cal_cancel(state: State<'_, AppState>, mask: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.mag_cal_cancel(mask)).await
}

#[tauri::command]
async fn compassmot_start(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.compassmot_start()).await
}

#[tauri::command]
async fn compassmot_stop(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| g.compassmot_stop()).await
}

#[tauri::command]
async fn mag_cal_accept(state: State<'_, AppState>, expect: Option<u8>, mask: u8) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.mag_cal_accept(mask)).await
}

#[tauri::command]
async fn mag_cal_fixed_yaw(
    state: State<'_, AppState>,
    expect: Option<u8>,
    yaw: f32,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.mag_cal_fixed_yaw(yaw)).await
}

#[tauri::command]
async fn motor_test(
    state: State<'_, AppState>,
    expect: Option<u8>,
    motor: u8,
    pct: f32,
    seconds: f32,
    count: u8,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.motor_test(motor, pct, seconds, count)
    })
    .await
}

#[tauri::command]
async fn motor_test_stop(state: State<'_, AppState>, motors: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.motor_test_stop(motors)).await
}

#[tauri::command]
async fn ugv_motor_test(
    state: State<'_, AppState>,
    expect: Option<u8>,
    output: u8,
    pct: f32,
    seconds: f32,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.ugv_motor_test(output, pct, seconds)
    })
    .await
}

#[tauri::command]
async fn ugv_motor_test_stop(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.ugv_motor_test_stop()).await
}

#[tauri::command]
async fn rc_cal_save(
    state: State<'_, AppState>,
    expect: Option<u8>,
    channels: Vec<RcChannelCal>,
) -> CmdResult<usize> {
    blocking_for(&state.gcs, expect, move |g| g.rc_cal_save(&channels)).await
}

#[tauri::command]
async fn esc_cal_arm(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.esc_cal_arm()).await
}

#[tauri::command]
async fn set_params(
    state: State<'_, AppState>,
    expect: Option<u8>,
    values: Vec<(String, f64)>,
) -> CmdResult<usize> {
    blocking_for(&state.gcs, expect, move |g| g.set_params(&values)).await
}

/// Ask for MAVLink message `id` at `hz` (0 = the vehicle's default rate).
#[tauri::command]
fn set_message_rate(state: State<'_, AppState>, id: u32, hz: f32) -> CmdResult<()> {
    state.gcs.set_message_rate(id, hz).map_err(CmdError::from)
}

// ------------------------------------------------------------------ PX4 setup

/// Start the built-in simulator as a PX4 quadcopter and connect to it.
#[tauri::command]
async fn start_demo_px4(state: State<'_, AppState>) -> CmdResult<()> {
    let port = 14599;
    state.gcs.disconnect();
    demo::end(&state);
    state.sim.lock().unwrap().take();
    state.fleet_sims.lock().unwrap().clear();
    state.gcs.pair_trusted(&[1]);
    let cfg = LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    };
    state.gcs.mark_sim_link(&cfg.to_url());
    blocking(&state.gcs, move |g| g.connect(&cfg)).await?;
    let sim = mavcraft_sim::Sim::start_px4(&format!("udpout:127.0.0.1:{port}")).map_err(io_err)?;
    *state.sim.lock().unwrap() = Some(sim);
    Ok(())
}

#[tauri::command]
async fn px4_cal_start(
    state: State<'_, AppState>,
    expect: Option<u8>,
    kind: mavcraft_core::px4::Px4Cal,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.px4_cal_start(kind)).await
}

#[tauri::command]
async fn px4_cal_cancel(state: State<'_, AppState>) -> CmdResult<()> {
    blocking(&state.gcs, |g| g.px4_cal_cancel()).await
}

#[tauri::command]
async fn px4_set_airframe(
    state: State<'_, AppState>,
    expect: Option<u8>,
    id: u32,
    reboot: bool,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.px4_set_airframe(id, reboot)).await
}

#[tauri::command]
async fn actuator_test(
    state: State<'_, AppState>,
    expect: Option<u8>,
    function: u8,
    value: f32,
    seconds: f32,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.actuator_test(function, value, seconds)
    })
    .await
}

#[tauri::command]
async fn actuator_test_stop(state: State<'_, AppState>, count: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.actuator_test_stop(count)).await
}

/// End the test on these output functions (servos from 33) at once.
#[tauri::command]
async fn actuator_test_release(state: State<'_, AppState>, functions: Vec<u8>) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.actuator_test_release(&functions)).await
}

// ------------------------------------------------------------------ servo, relay and aux

#[tauri::command]
async fn set_servo(state: State<'_, AppState>, channel: u8, pwm: u16) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.set_servo(channel, pwm)).await
}

/// Switch the parachute on or off for now, or release it (asked for with a
/// slide). `expect`: the vehicle the operator confirmed for.
#[tauri::command]
async fn parachute(
    state: State<'_, AppState>,
    expect: Option<u8>,
    action: mavcraft_core::parachute::ChuteAction,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.parachute(action)).await
}

/// Open or close the gripper. `expect`: the vehicle the operator confirmed for.
#[tauri::command]
async fn gripper(
    state: State<'_, AppState>,
    expect: Option<u8>,
    action: mavcraft_core::delivery::GripperAction,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.gripper(action)).await
}

/// Drive the winch (rate, stop, relax, a length, wind in).
#[tauri::command]
async fn winch(
    state: State<'_, AppState>,
    expect: Option<u8>,
    cmd: mavcraft_core::delivery::WinchCmd,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.winch(cmd)).await
}

/// Abort a drop: stop the mission (hold mode) and wind the winch line in.
#[tauri::command]
async fn abort_delivery(
    state: State<'_, AppState>,
    expect: Option<u8>,
) -> CmdResult<mavcraft_core::delivery::AbortResult> {
    blocking_for(&state.gcs, expect, move |g| g.abort_delivery()).await
}

/// Ground test of the parachute release output, disarmed only.
#[tauri::command]
async fn parachute_test(
    state: State<'_, AppState>,
    expect: Option<u8>,
    hold_ms: u32,
) -> CmdResult<mavcraft_core::parachute::ChuteOutput> {
    blocking_for(&state.gcs, expect, move |g| g.parachute_test(hold_ms)).await
}

#[tauri::command]
async fn set_actuator(state: State<'_, AppState>, index: u8, value: f32) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.set_actuator(index, value)).await
}

#[tauri::command]
async fn set_relay(state: State<'_, AppState>, instance: u8, on: bool) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.set_relay(instance, on)).await
}

#[tauri::command]
async fn aux_function(state: State<'_, AppState>, function: u16, position: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.aux_function(function, position)).await
}

// ------------------------------------------------------------------ ADS-B transponder

/// The active vehicle's ADS-B transponder: driver, status and what we last sent.
#[tauri::command]
async fn transponder_state(state: State<'_, AppState>) -> CmdResult<TransponderView> {
    let g = state.gcs.clone();
    Ok(
        tauri::async_runtime::spawn_blocking(move || g.transponder())
            .await
            .unwrap_or_default(),
    )
}

/// Squawk, mode and emergency (the whole state), and IDENT when asked.
#[tauri::command]
async fn transponder_control(
    state: State<'_, AppState>,
    control: TransponderControl,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.transponder_control(control)).await
}

/// Send the callsign with the transponder's setup; returns it as sent.
#[tauri::command]
async fn transponder_callsign(
    state: State<'_, AppState>,
    expect: Option<u8>,
    callsign: String,
) -> CmdResult<String> {
    blocking_for(&state.gcs, expect, move |g| {
        g.transponder_callsign(&callsign)
    })
    .await
}

// ------------------------------------------------------------------ WiFi module

/// The active vehicle's WiFi telemetry module, as last heard.
#[tauri::command]
fn wifi_bridge_state(state: State<'_, AppState>) -> mavcraft_core::wifi_bridge::WifiBridgeView {
    state.gcs.wifi_bridge()
}

/// Read every setting of the WiFi module.
#[tauri::command]
async fn wifi_bridge_read(
    state: State<'_, AppState>,
) -> CmdResult<mavcraft_core::wifi_bridge::WifiBridgeView> {
    blocking(&state.gcs, |g| g.wifi_bridge_read()).await
}

/// Write the changed settings, save them and restart the module.
#[tauri::command]
async fn wifi_bridge_write(
    state: State<'_, AppState>,
    settings: mavcraft_core::wifi_bridge::WifiSettings,
    expect: Option<u8>,
) -> CmdResult<mavcraft_core::wifi_bridge::WifiWriteResult> {
    blocking_for(&state.gcs, expect, move |g| g.wifi_bridge_write(&settings)).await
}

/// Put the WiFi module back to its firmware's defaults and restart it.
#[tauri::command]
async fn wifi_bridge_reset(state: State<'_, AppState>, expect: Option<u8>) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, |g| g.wifi_bridge_reset()).await
}

// ------------------------------------------------------------------ proximity

/// What the proximity sensors see around the active vehicle, and the
/// avoidance state. Polled while a radar is open.
#[tauri::command]
async fn proximity_state(state: State<'_, AppState>) -> CmdResult<ProximityView> {
    let g = state.gcs.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || g.proximity())
        .await
        .unwrap_or_default())
}

// ------------------------------------------------------------------ batteries

/// Every battery of the active vehicle (cells, temperature, time left and
/// what smart batteries say about themselves). Polled while the battery
/// panel or the battery logbook is open.
#[tauri::command]
async fn batteries(state: State<'_, AppState>) -> CmdResult<mavcraft_core::battery::BatteriesView> {
    let g = state.gcs.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || g.batteries())
        .await
        .unwrap_or_default())
}

// ------------------------------------------------------------------ serial ports

/// The ArduPilot serial ports carrying this link, and the board (for its
/// connector names).
#[tauri::command]
async fn serial_ports_gcs(
    state: State<'_, AppState>,
) -> CmdResult<mavcraft_core::serial_ports::GcsPorts> {
    blocking(&state.gcs, move |g| g.gcs_serial_ports()).await
}

// ------------------------------------------------------------------ Remote ID

/// Remote ID on the active vehicle: transmitter, operator location and ids.
#[tauri::command]
async fn remote_id_state(state: State<'_, AppState>) -> CmdResult<RemoteIdView> {
    let g = state.gcs.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || g.remote_id())
        .await
        .unwrap_or_default())
}

/// The operator's Remote ID setup (sent once a second to vehicles with Remote ID).
#[tauri::command]
fn remote_id_configure(state: State<'_, AppState>, settings: RemoteIdSettings) {
    state.gcs.remote_id_configure(settings);
}

// ------------------------------------------------------------------ ArduSub

/// Press the sub's joystick button for a screen control (lights, gain,
/// camera centre). Returns the button number pressed.
#[tauri::command]
async fn sub_button(state: State<'_, AppState>, button: SubButton) -> CmdResult<u8> {
    blocking(&state.gcs, move |g| g.sub_button(button)).await
}

/// Set the depth Depth hold holds, m (ALT_HOLD only).
#[tauri::command]
async fn sub_set_depth(state: State<'_, AppState>, depth: f32) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.sub_set_depth(depth)).await
}

/// Which screen controls the sub has a joystick button for.
#[tauri::command]
fn sub_button_map(state: State<'_, AppState>) -> Vec<(SubButton, Option<u8>)> {
    state.gcs.sub_button_map()
}

/// Map the screen controls without a button to free buttons.
#[tauri::command]
async fn sub_map_buttons(
    state: State<'_, AppState>,
    expect: Option<u8>,
) -> CmdResult<Vec<(u8, SubButton)>> {
    blocking_for(&state.gcs, expect, |g| g.sub_map_buttons()).await
}

// ------------------------------------------------------------------ gimbal and camera

/// The active vehicle's gimbals and cameras (the first call starts looking).
#[tauri::command]
async fn payload_state(state: State<'_, AppState>) -> CmdResult<PayloadView> {
    let g = state.gcs.clone();
    Ok(tauri::async_runtime::spawn_blocking(move || g.payload())
        .await
        .unwrap_or_default())
}

#[tauri::command]
fn payload_search(state: State<'_, AppState>) {
    state.gcs.payload_search();
}

#[tauri::command]
async fn gimbal_point(
    state: State<'_, AppState>,
    part: PartRef,
    pitch: f32,
    yaw: f32,
    lock: bool,
    wait: bool,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| {
        g.gimbal_point(part, pitch, yaw, lock, wait)
    })
    .await
}

#[tauri::command]
async fn gimbal_aim_image(
    state: State<'_, AppState>,
    part: PartRef,
    x: f32,
    y: f32,
    hfov: f32,
    vfov: f32,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| {
        g.gimbal_aim_image(part, x, y, hfov, vfov)
    })
    .await
}

/// The ground point at a spot in a gimbal camera's picture (may download an elevation tile).
#[tauri::command]
async fn video_point(
    state: State<'_, AppState>,
    expect: Option<u8>,
    part: PartRef,
    x: f32,
    y: f32,
    hfov: f32,
    vfov: f32,
) -> CmdResult<mavcraft_core::video_point::VideoPointAnswer> {
    blocking_for(&state.gcs, expect, move |g| {
        g.video_point(part, x, y, hfov, vfov)
    })
    .await
}

#[tauri::command]
async fn camera_track_point(
    state: State<'_, AppState>,
    expect: Option<u8>,
    part: PartRef,
    x: f32,
    y: f32,
    radius: f32,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.camera_track_point(part, x, y, radius)
    })
    .await
}

#[tauri::command]
async fn camera_track_rect(
    state: State<'_, AppState>,
    expect: Option<u8>,
    part: PartRef,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| {
        g.camera_track_rect(part, x0, y0, x1, y1)
    })
    .await
}

#[tauri::command]
async fn camera_stop_tracking(
    state: State<'_, AppState>,
    expect: Option<u8>,
    part: PartRef,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.camera_stop_tracking(part)).await
}

#[tauri::command]
async fn gimbal_rate(
    state: State<'_, AppState>,
    expect: Option<u8>,
    part: PartRef,
    pitch: f32,
    yaw: f32,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.gimbal_rate(part, pitch, yaw)).await
}

#[tauri::command]
async fn gimbal_mode(state: State<'_, AppState>, part: PartRef, mode: GimbalMode) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.gimbal_mode(part, mode)).await
}

#[tauri::command]
async fn gimbal_take_control(state: State<'_, AppState>, part: PartRef) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.gimbal_take_control(part)).await
}

#[tauri::command]
async fn camera_photo(state: State<'_, AppState>, part: PartRef) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.camera_photo(part)).await
}

#[tauri::command]
async fn camera_video(state: State<'_, AppState>, part: PartRef, start: bool) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.camera_video(part, start)).await
}

#[tauri::command]
async fn camera_zoom(
    state: State<'_, AppState>,
    expect: Option<u8>,
    part: PartRef,
    zoom: Zoom,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.camera_zoom(part, zoom)).await
}

#[tauri::command]
async fn camera_focus(
    state: State<'_, AppState>,
    expect: Option<u8>,
    part: PartRef,
    focus: Focus,
) -> CmdResult<()> {
    blocking_for(&state.gcs, expect, move |g| g.camera_focus(part, focus)).await
}

#[tauri::command]
async fn camera_settings(
    state: State<'_, AppState>,
    part: PartRef,
) -> CmdResult<CameraSettingsView> {
    blocking(&state.gcs, move |g| g.camera_settings(part)).await
}

#[tauri::command]
async fn camera_set(
    state: State<'_, AppState>,
    part: PartRef,
    name: String,
    value: CameraValue,
) -> CmdResult<CameraValue> {
    blocking(&state.gcs, move |g| g.camera_set(part, &name, value)).await
}

#[tauri::command]
async fn camera_reset_settings(state: State<'_, AppState>, part: PartRef) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.camera_reset_settings(part)).await
}

#[tauri::command]
async fn camera_format(state: State<'_, AppState>, part: PartRef, storage: u8) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.camera_format(part, storage)).await
}

#[tauri::command]
async fn camera_mode(
    state: State<'_, AppState>,
    part: PartRef,
    mode: CameraModeName,
) -> CmdResult<()> {
    blocking(&state.gcs, move |g| g.camera_mode(part, mode)).await
}

// ------------------------------------------------------------------ video

/// Most streams running at once in the main window until the UI says
/// otherwise (its "Most streams at once" setting, sent with each start).
/// Pop-out windows have no limit: each holds the streams the user opened there.
const DEFAULT_MAX_STREAMS: usize = 6;
/// The highest limit the UI may set: each stream is its own decoder.
const STREAMS_CEILING: usize = 12;
/// The main window's limit now.
static MAX_STREAMS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(DEFAULT_MAX_STREAMS);

fn max_streams() -> usize {
    MAX_STREAMS.load(std::sync::atomic::Ordering::SeqCst)
}

/// The limit for a value from the UI, kept within 1..=STREAMS_CEILING.
fn clamp_max_streams(n: usize) -> usize {
    n.clamp(1, STREAMS_CEILING)
}

/// One running stream: its task and the state recording needs.
struct Stream {
    handle: tauri::async_runtime::JoinHandle<()>,
    /// The window showing it; closing the window stops the stream.
    window: String,
    ctl: Arc<Mutex<StreamCtl>>,
    /// The sender to show when several send to a UDP port (see `video_source`).
    pick: tokio::sync::watch::Sender<Option<String>>,
    /// Whether the source passes sound on: for the UI, or the live stream.
    audio: tokio::sync::watch::Sender<bool>,
    ui_audio: Arc<UiAudio>,
    /// The source URL, for the HUD output's "video only" tap.
    url: String,
    /// Where its frames go, to tell its view when the stream is stopped for
    /// another one (see `TOO_MANY_GRACE`).
    channel: Channel<InvokeResponseBody>,
}

/// Whether the UI plays a stream's sound (see `video_audio`).
struct UiAudio {
    on: std::sync::atomic::AtomicBool,
    /// Counts the times it was turned on: each time the UI's decoder is new
    /// and needs the config first.
    turn: std::sync::atomic::AtomicU64,
}

impl Stream {
    fn update_audio(&self) {
        let on = self.ui_audio.on.load(std::sync::atomic::Ordering::SeqCst)
            || golive::wants_sound(&self.url);
        self.audio
            .send_if_modified(|v| std::mem::replace(v, on) != on);
    }
}

/// How long more than [`MAX_STREAMS`] may run in the main window before its
/// oldest is stopped. A view that moves (a stream popped out to its own
/// window, a swap) starts the stream in its new place before the old place
/// lets go of it, so for a moment there is one more than the limit. Stopping
/// the oldest at once then froze an unrelated view on its last picture.
const TOO_MANY_GRACE: Duration = Duration::from_secs(3);

/// Counts the starts that went over [`MAX_STREAMS`]: only the latest one's
/// grace timer may stop a stream, so an earlier overlap that already ended
/// can't cut a later one short.
static OVER_LIMIT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Whether streams shown in `window` count towards the limit: only the main
/// window's do. A pop-out never stops another stream, nor is stopped for one.
fn limited_window(window: &str) -> bool {
    window == "main"
}

/// The ids of the main window's streams to stop, oldest first, so that at
/// most `max` are left there. Streams in other windows are never picked.
fn extra_streams<'a>(windows: impl Iterator<Item = (u64, &'a str)>, max: usize) -> Vec<u64> {
    let mut ids: Vec<u64> = windows
        .filter(|(_, w)| limited_window(w))
        .map(|(id, _)| id)
        .collect();
    ids.sort_unstable();
    let over = ids.len().saturating_sub(max);
    ids.truncate(over);
    ids
}

/// Stop the main window's oldest streams while more than [`MAX_STREAMS`] run
/// there, telling each one's view why, so it doesn't sit frozen on its last picture.
fn stop_extra_streams(streams: &mut std::collections::HashMap<u64, Stream>) {
    let max = max_streams();
    let extra = extra_streams(streams.iter().map(|(id, s)| (*id, s.window.as_str())), max);
    for id in extra {
        if let Some(s) = streams.remove(&id) {
            log::info!(
                "video: more than {max} streams in the main window, stopping stream {id} ({})",
                s.url
            );
            s.handle.abort();
            let status = VideoEvent::Status {
                code: "video.tooMany",
                detail: None,
            };
            let _ = s.channel.send(InvokeResponseBody::Raw(status.to_wire()));
        }
    }
}

#[derive(Default)]
struct StreamCtl {
    /// The latest decoder config, so a recording can start mid-stream.
    config: Option<(String, Vec<u8>, u32, u32)>,
    /// The latest [`VideoEvent::AudioConfig`], for who starts to listen later.
    audio_config: Option<VideoEvent>,
    recorder: Option<mavcraft_video::record::Recorder>,
    /// Where the next file goes, while waiting for a config.
    record_to: Option<std::path::PathBuf>,
}

impl StreamCtl {
    /// Open a file for the current config, if recording and none is open.
    fn open_recorder(&mut self) -> Result<(), String> {
        if self.recorder.is_some() {
            return Ok(());
        }
        let (Some(path), Some((codec, desc, w, h))) = (self.record_to.as_ref(), &self.config)
        else {
            return Ok(());
        };
        let r = mavcraft_video::record::Recorder::create(path, codec, desc, *w, *h)
            .map_err(|e| e.to_string())?;
        self.recorder = Some(r);
        Ok(())
    }

    /// The file being written, or the one waiting for a config. Once open it
    /// is the recorder's own path: H.265 always goes to `.mkv`, whatever
    /// format was asked for.
    fn recording_path(&self) -> Option<String> {
        self.recorder
            .as_ref()
            .map(|r| r.path().to_path_buf())
            .or_else(|| self.record_to.clone())
            .map(|p| p.display().to_string())
    }

    /// Close the file. Returns its path when any frame was written.
    fn stop_recording(&mut self) -> Option<String> {
        self.record_to = None;
        let r = self.recorder.take()?;
        match r.finish() {
            Ok((p, n)) if n > 0 => Some(p.display().to_string()),
            Ok((p, _)) => {
                let _ = std::fs::remove_file(p);
                None
            }
            Err(e) => {
                log::warn!("recording: {e}");
                None
            }
        }
    }
}

impl Drop for StreamCtl {
    fn drop(&mut self) {
        self.stop_recording();
    }
}

/// Start a video source. Several can run at once: up to `max` in the main
/// window (the UI's setting, default six), where one more that is still
/// running a few seconds later stops the oldest; pop-out windows have no limit. Frames arrive
/// on `channel` as binary messages: byte 0 = kind (0 config JSON, 1 frame, 2 status JSON,
/// 3 audio config JSON, 4 audio frame). For frames: byte 1 = keyframe flag, bytes 2..10 =
/// timestamp µs (i64 LE), rest = data; audio frames: bytes 1..9 = timestamp µs, rest = data.
/// `audio` turns the stream's sound on from the start (see `video_audio`).
#[tauri::command]
fn video_start(
    window: tauri::Window,
    state: State<'_, AppState>,
    url: String,
    channel: Channel<InvokeResponseBody>,
    source: Option<String>,
    max: Option<usize>,
    audio: Option<bool>,
) -> u64 {
    if let Some(n) = max {
        MAX_STREAMS.store(clamp_max_streams(n), std::sync::atomic::Ordering::SeqCst);
    }
    let id = state
        .video_seq
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    let ctl = Arc::new(Mutex::new(StreamCtl::default()));
    let task_ctl = ctl.clone();
    let (pick, pick_rx) = tokio::sync::watch::channel(source);
    let ui_audio = Arc::new(UiAudio {
        on: audio.unwrap_or(false).into(),
        turn: 0.into(),
    });
    let ui = ui_audio.clone();
    let (audio, audio_rx) =
        tokio::sync::watch::channel(audio.unwrap_or(false) || golive::wants_sound(&url));
    let stream_url = url.clone();
    let view = channel.clone();
    let handle = tauri::async_runtime::spawn(async move {
        // The UI's turn that has its audio config.
        let mut configured = None;
        loop {
            let (tx, mut rx) =
                tokio::sync::mpsc::channel::<VideoEvent>(mavcraft_video::FRAME_QUEUE);
            let u = url.clone();
            let p = pick_rx.clone();
            let a = audio_rx.clone();
            // Abort the source with this task, so its socket is freed at once.
            let mut src = AbortOnDrop(tokio::spawn(async move {
                mavcraft_video::run_audio(&u, tx, p, a).await
            }));
            while let Some(ev) = rx.recv().await {
                record_event(&task_ctl, &ev, &channel);
                let config = || task_ctl.lock().unwrap().config.clone();
                hudout::tap(id, &url, &ev, config);
                golive::tap(id, &url, &ev, config);
                if matches!(
                    ev,
                    VideoEvent::AudioConfig { .. } | VideoEvent::Audio { .. }
                ) {
                    let config = || task_ctl.lock().unwrap().audio_config.clone();
                    golive::sound(id, &url, &ev, config);
                    use std::sync::atomic::Ordering;
                    if !ui.on.load(Ordering::SeqCst) {
                        // Only the live stream wants it.
                        continue;
                    }
                    let turn = Some(ui.turn.load(Ordering::SeqCst));
                    if configured != turn {
                        configured = turn;
                        if let (VideoEvent::Audio { .. }, Some(c)) = (&ev, config()) {
                            let _ = channel.send(InvokeResponseBody::Raw(c.to_wire()));
                        }
                    }
                }
                let bytes = ev.to_wire();
                if channel.send(InvokeResponseBody::Raw(bytes)).is_err() {
                    return;
                }
            }
            let detail = match (&mut src.0).await {
                Ok(Err(e)) => {
                    if let Some(status) = e.final_status() {
                        log::info!("video: stream {id} has no address MavCraft can play");
                        let _ = channel.send(InvokeResponseBody::Raw(status.to_wire()));
                        return;
                    }
                    Some(e.to_string())
                }
                _ => None,
            };
            log::info!(
                "video: stream {id} ended ({}), starting it again",
                detail.as_deref().unwrap_or("source closed")
            );
            let status = VideoEvent::Status {
                code: "video.retrying",
                detail,
            };
            if channel
                .send(InvokeResponseBody::Raw(status.to_wire()))
                .is_err()
            {
                return;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
    let mut streams = state.video.lock().unwrap();
    streams.insert(
        id,
        Stream {
            handle,
            window: window.label().to_string(),
            ctl,
            pick,
            audio,
            ui_audio,
            url: stream_url,
            channel: view,
        },
    );
    // The live stream may have begun to want its sound a moment ago.
    if let Some(s) = streams.get(&id) {
        s.update_audio();
    }
    let in_window = streams
        .values()
        .filter(|s| limited_window(&s.window))
        .count();
    if limited_window(window.label()) && in_window > max_streams() {
        use std::sync::atomic::Ordering;
        let over = OVER_LIMIT.fetch_add(1, Ordering::SeqCst) + 1;
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(TOO_MANY_GRACE).await;
            if OVER_LIMIT.load(Ordering::SeqCst) == over {
                stop_extra_streams(&mut app.state::<AppState>().video.lock().unwrap());
            }
        });
    }
    id
}

/// Show another sender on stream `id`'s UDP port (an address or `ip:port`
/// from its `video.sources` status), or `None` for whichever sends first.
#[tauri::command]
fn video_source(state: State<'_, AppState>, id: u64, source: Option<String>) {
    if let Some(s) = state.video.lock().unwrap().get(&id) {
        s.pick.send_replace(source);
    }
}

/// Turn stream `id`'s sound on or off. Off, no sound reaches the UI; a UDP
/// stream also stops listening on its audio port, unless the live stream sends
/// its sound.
#[tauri::command]
fn video_audio(state: State<'_, AppState>, id: u64, on: bool) {
    if let Some(s) = state.video.lock().unwrap().get(&id) {
        use std::sync::atomic::Ordering;
        s.ui_audio.turn.fetch_add(1, Ordering::SeqCst);
        s.ui_audio.on.store(on, Ordering::SeqCst);
        s.update_audio();
    }
}

/// Feed one event to the stream's recording, if any. A new config while
/// recording starts a new file, since an MP4 track has one config.
fn record_event(ctl: &Mutex<StreamCtl>, ev: &VideoEvent, channel: &Channel<InvokeResponseBody>) {
    let mut c = ctl.lock().unwrap();
    let res = match ev {
        VideoEvent::Config {
            codec,
            description,
            width,
            height,
        } => {
            let new = (codec.clone(), description.clone(), *width, *height);
            if c.config.as_ref() != Some(&new) {
                c.config = Some(new);
                if c.recorder.is_some() {
                    // Same folder, same product prefix, new timestamp.
                    let next = c.record_to.as_ref().and_then(|p| {
                        let product = p.file_name()?.to_str()?.split('-').next()?.to_string();
                        let ext = p.extension()?.to_str()?.to_string();
                        Some(p.parent()?.join(recording_name(&product, &ext)))
                    });
                    c.stop_recording();
                    c.record_to = next;
                }
            }
            c.open_recorder()
        }
        VideoEvent::Frame {
            key,
            timestamp_us,
            data,
        } => match c.recorder.as_mut() {
            Some(r) => r.push(*key, *timestamp_us, data).map_err(|e| e.to_string()),
            None => Ok(()),
        },
        VideoEvent::AudioConfig { .. } => {
            c.audio_config = Some(ev.clone());
            Ok(())
        }
        // Recordings are video only.
        VideoEvent::Status { .. } | VideoEvent::Audio { .. } => Ok(()),
    };
    if let Err(e) = res {
        c.stop_recording();
        let status = VideoEvent::Status {
            code: "video.recordFailed",
            detail: Some(e),
        };
        let _ = channel.send(InvokeResponseBody::Raw(status.to_wire()));
    }
}

/// `<Product>-2026-12-04-153012.<ext>`, in UTC (no time zone database here).
fn recording_name(product: &str, ext: &str) -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{product}-{y:04}-{m:02}-{d:02}-{:02}{:02}{:02}.{ext}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// The files these streams are being recorded to now. Hold the streams' lock
/// until after `prune_recordings`: no recording can start in between.
fn recordings_running(
    streams: &std::collections::HashMap<u64, Stream>,
) -> impl Iterator<Item = std::path::PathBuf> + '_ {
    streams.values().filter_map(|s| {
        let c = s.ctl.lock().unwrap();
        Some(c.recorder.as_ref()?.path().to_path_buf())
    })
}

/// Delete the oldest recordings in `dir` until they use at most `max_bytes`.
/// Only files this app names and writes are touched, and none of `running`:
/// those are still being recorded. Returns how many went.
fn prune_recordings(
    dir: &std::path::Path,
    product: &str,
    max_bytes: u64,
    running: &[std::path::PathBuf],
) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut files: Vec<(std::time::SystemTime, u64, std::path::PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_str()?;
            let ext = p.extension()?.to_str()?.to_ascii_lowercase();
            if !name.starts_with(&format!("{product}-"))
                || !mavcraft_video::record::FORMATS.contains(&ext.as_str())
            {
                return None;
            }
            let m = e.metadata().ok()?;
            m.is_file()
                .then(|| (m.modified().unwrap_or(std::time::UNIX_EPOCH), m.len(), p))
        })
        .collect();
    files.sort_by_key(|f| f.0);
    let mut total: u64 = files.iter().map(|f| f.1).sum();
    let mut removed = 0;
    for (_, len, p) in files {
        if total <= max_bytes {
            break;
        }
        if running.contains(&p) {
            continue;
        }
        if std::fs::remove_file(&p).is_ok() {
            total -= len;
            removed += 1;
        }
    }
    removed
}

/// Start or stop recording stream `id` to the Videos folder. Starting returns
/// the file it will write; stopping returns the finished file, if any.
/// `format` is mp4, mov or mkv; with `max_mb`, the oldest recordings are
/// deleted first so that the folder stays under that size. The ones still
/// being recorded stay.
#[tauri::command]
fn video_record(
    app: AppHandle,
    state: State<'_, AppState>,
    id: u64,
    on: bool,
    format: Option<String>,
    max_mb: Option<u64>,
) -> CmdResult<Option<String>> {
    // The HUD output first and on its own: it looks at the streams while it starts.
    let mut running: Vec<_> = hudout::recording().into_iter().collect();
    let streams = state.video.lock().unwrap();
    running.extend(recordings_running(&streams));
    let s = streams.get(&id).ok_or_else(|| io_err("no such stream"))?;
    let mut c = s.ctl.lock().unwrap();
    if !on {
        return Ok(c.stop_recording());
    }
    if c.record_to.is_some() {
        return Ok(c.recording_path());
    }
    let dir = app
        .path()
        .video_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(io_err)?
        .join(&app.package_info().name);
    let product = app.package_info().name.clone();
    let ext = format
        .filter(|f| mavcraft_video::record::FORMATS.contains(&f.as_str()))
        .unwrap_or_else(|| "mp4".into());
    if let Some(mb) = max_mb.filter(|&m| m > 0) {
        let max = mb.saturating_mul(1024 * 1024);
        let n = prune_recordings(&dir, &product, max, &running);
        if n > 0 {
            log::info!("recording: deleted {n} old recording(s) to stay under {mb} MB");
        }
    }
    // A second file in the same second gets a number when it is opened.
    c.record_to = Some(dir.join(recording_name(&product, &ext)));
    if let Err(e) = c.open_recorder() {
        c.record_to = None;
        return Err(CmdError {
            code: "video.recordFailed".into(),
            detail: Some(e),
        });
    }
    // The file actually written: an H.265 stream's goes to .mkv, and one
    // whose name was taken has a number.
    Ok(c.recording_path())
}

struct AbortOnDrop<T>(tokio::task::JoinHandle<T>);

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Stop the streams shown in the windows `stop` picks, finishing their recordings.
/// Returns how many it stopped.
pub(crate) fn stop_streams(state: &AppState, stop: impl Fn(&str) -> bool) -> usize {
    let mut v = state.video.lock().unwrap();
    let before = v.len();
    v.retain(|_, s| {
        let keep = !stop(&s.window);
        if !keep {
            s.handle.abort();
            // Finish the file now: the task may not get to drop it before exit.
            s.ctl.lock().unwrap().stop_recording();
        }
        keep
    });
    before - v.len()
}

/// A window's page died and is loaded again: what ran for it in the core
/// (its streams and their recordings, and in the main window the HUD output)
/// has no page any more. The new page starts its streams again.
#[cfg(any(target_os = "linux", windows))]
pub(crate) fn page_gone<R: tauri::Runtime>(app: &tauri::AppHandle<R>, label: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        let n = stop_streams(&state, |w| w == label);
        log::info!("window {label}: stopped its {n} video stream(s), its page ended");
    }
    if label == "main" {
        golive::stop();
        hudout::hud_out_stop();
    }
}

/// Stop stream `id`, or all streams. Returns a recording it finished.
#[tauri::command]
fn video_stop(state: State<'_, AppState>, id: Option<u64>) -> Option<String> {
    let mut v = state.video.lock().unwrap();
    let ids: Vec<u64> = match id {
        Some(i) => vec![i],
        None => v.keys().copied().collect(),
    };
    let mut saved = None;
    for i in ids {
        if let Some(s) = v.remove(&i) {
            s.handle.abort();
            saved = saved.or_else(|| s.ctl.lock().unwrap().stop_recording());
        }
    }
    saved
}

// ------------------------------------------------------------------ app

/// True for the app's own pages: `tauri://localhost` (macOS, Linux),
/// `http(s)://tauri.localhost` (Windows), and the dev server in debug builds.
/// Anything else never gets the camera.
fn is_own_page(u: &url::Url) -> bool {
    matches!(
        (u.scheme(), u.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    ) || (cfg!(debug_assertions)
        && u.scheme() == "http"
        && matches!(u.host_str(), Some("localhost" | "127.0.0.1")))
}

/// WebKitGTK has camera access (getUserMedia) off by default: turn it on in
/// every window as it opens. `MAVCRAFT_MOCK_CAPTURE=1` adds WebKit's test
/// cameras, to try capture without hardware. Other platforms need nothing.
fn capture_devices<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("capture-devices")
        .on_webview_ready(|_webview| {
            #[cfg(target_os = "linux")]
            let _ = _webview.with_webview(|w| {
                use webkit2gtk::{SettingsExt, WebViewExt};
                if let Some(s) = w.inner().settings() {
                    s.set_enable_media_stream(true);
                    if std::env::var_os("MAVCRAFT_MOCK_CAPTURE").is_some() {
                        s.set_enable_mock_capture_devices(true);
                    }
                }
            });
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before anything opens an HTTPS connection: post-quantum key exchange
    // for ureq and the updater (mavcraft_core::tls).
    mavcraft_core::tls::install_crypto_provider();
    let builder = tauri::Builder::default();
    // Phone/tablet: scan a drone's QR code to connect.
    #[cfg(mobile)]
    let builder = builder
        .plugin(tauri_plugin_barcode_scanner::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(desktop)]
    let builder = builder
        // A second launch (a log double-clicked while the app runs) hands its
        // files to this instance and quits. Registered first, as the plugin asks.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // A `uavcast-link:` argument (Windows/Linux pass the scheme on the
            // command line) fills the Connect ID in for the user to confirm.
            let link = uavlink::deliver_link_args(app, argv.iter().cloned());
            let files = open_files::files_in_args(&argv, std::path::Path::new(&cwd));
            if files.is_empty() && !link {
                if let Some(main) = app.get_webview_window("main") {
                    let _ = main.unminimize();
                    let _ = main.set_focus();
                }
            }
            open_files::open(app, files);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Every window (main, stream, HUD and map pop-outs) opens where it was
        // closed, on the same monitor, at the same size. A window whose monitor
        // is gone comes up on a connected one. The gadget board sizes itself
        // to its cockpit, so it only keeps its position (gadgetBoard.ts).
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .with_denylist(&["gadgets-1"])
                .build(),
        );
    builder
        // `uavcast-link:` deep links (Fleet Manager's "Open in MavCraft", a
        // shared link, a QR code) reach the app through this plugin, which also
        // registers the scheme with the OS. Delivery to the UI is in uavlink.rs.
        .plugin(tauri_plugin_deep_link::init())
        // USB capture devices (webcams, HDMI/analog grabbers) play through
        // the webview's own camera support: the OS capture stack hands
        // frames straight to a <video>, with nothing decoded here. Only our
        // own pages ask: for video, and for the microphone that belongs to
        // the same device when the user turns its sound on.
        .on_permission_request(|webview, kind| match kind {
            tauri::webview::PermissionKind::Camera | tauri::webview::PermissionKind::Microphone
                if webview.url().is_ok_and(|u| is_own_page(&u)) =>
            {
                tauri::webview::PermissionResponse::Allow
            }
            tauri::webview::PermissionKind::Camera | tauri::webview::PermissionKind::Microphone => {
                tauri::webview::PermissionResponse::Deny
            }
            _ => tauri::webview::PermissionResponse::Default,
        })
        .plugin(capture_devices())
        .plugin(web_crash::plugin())
        .plugin(plugins::boot_script())
        .manage(updates::Updates::default())
        .manage(review::ReviewState::default())
        .manage(open_files::OpenedFiles::default())
        .manage(quit::Quit::default())
        .manage(uavlink::PendingLink::default())
        .manage(notch::NotchState::default())
        .manage(sik::SikState::default())
        .manage(link_doctor::DoctorState::default())
        .manage(sitl::SitlState::default())
        .manage(cot::CotState::default())
        .manage(share::ShareState::default())
        .register_asynchronous_uri_scheme_protocol("mvxtile", |ctx, req, responder| {
            maps::protocol(ctx.app_handle(), req, responder)
        })
        // Each UI plugin's files, for its sandboxed frame (plugins.rs).
        .register_asynchronous_uri_scheme_protocol("mcplugin", |_ctx, req, responder| {
            plugins::protocol(req, responder)
        })
        // Map tiles of plugin map layers, fetched under the plugin's net rules.
        .register_asynchronous_uri_scheme_protocol("mctile", |_ctx, req, responder| {
            plugins::tile_protocol(req, responder)
        })
        .setup(|app| {
            // First: the app log and crash reports, so nothing after this is lost.
            diag::init(app.handle());
            uavlink::init(app.handle());
            dialog::init(app.handle());
            {
                // `uavcast-link:` deep links. A link that launched the app
                // (or arrives while it runs) fills the Connect ID into the
                // Add-vehicle panel for the user to confirm; nothing connects.
                use tauri_plugin_deep_link::DeepLinkExt;
                // Dev and Linux builds aren't installed, so register the
                // scheme for this executable at runtime. A no-op elsewhere.
                #[cfg(any(windows, target_os = "linux"))]
                let _ = app.deep_link().register_all();
                // A link passed on the command line at first launch.
                #[cfg(desktop)]
                uavlink::deliver_link_args(app.handle(), std::env::args());
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    for url in event.urls() {
                        uavlink::deliver_link(&handle, url.as_str());
                    }
                });
                // Android read the link that started the app before anyone listened.
                #[cfg(target_os = "android")]
                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    for url in urls {
                        uavlink::deliver_link(app.handle(), url.as_str());
                    }
                }
            }
            #[cfg(target_os = "ios")]
            {
                ios::keep_awake();
                ios::fill_screen(app.handle());
            }
            // Open maximized, on the monitor the window-state plugin put it on.
            // A window closed in true full screen (F11) stays that way.
            #[cfg(desktop)]
            if let Some(main) = app.get_webview_window("main") {
                if !main.is_fullscreen().unwrap_or(false) {
                    let _ = main.maximize();
                }
            }
            let handle: AppHandle = app.handle().clone();
            let emitter = handle.clone();
            let gcs = Gcs::new(Arc::new(move |e| {
                plugin_flight::on_core(&e);
                let _ = emitter.emit("core", e);
            }));
            #[cfg(target_os = "ios")]
            ios::watch_resume(handle.clone(), gcs.clone());
            plugins::init(app.handle());
            plugin_drivers::init(app.handle());
            plugin_native::init(app.handle());
            plugin_flight::init(app.handle(), gcs.clone());
            let telemetry_channel: TelemetryChannels = Default::default();
            let fleet_channel: FleetChannels = Default::default();
            fleet::start_pump(gcs.clone(), fleet_channel.clone());
            // Push telemetry to the UI at up to 60 Hz, only when something changed.
            {
                let gcs = gcs.clone();
                let ch = telemetry_channel.clone();
                let mut last_seq = u64::MAX;
                let mut last_sent = std::time::Instant::now();
                // Restarted if it ever panics: a dead pump would freeze the HUD.
                diag::supervised("telemetry-pump", move || loop {
                    std::thread::sleep(Duration::from_millis(16));
                    let t = gcs.telemetry();
                    // Resend at 2 Hz even when idle so link age stays fresh.
                    if t.seq == last_seq && last_sent.elapsed() < Duration::from_millis(500) {
                        continue;
                    }
                    last_seq = t.seq;
                    last_sent = std::time::Instant::now();
                    for c in ch.lock().unwrap_or_else(|e| e.into_inner()).values() {
                        let _ = c.send(t.clone());
                    }
                });
            }
            // ADS-B traffic twice a second (also drives the proximity alerts);
            // once every 2 s while there is nothing to show.
            let traffic_channel: TrafficChannels = Default::default();
            {
                let gcs = gcs.clone();
                let ch = traffic_channel.clone();
                std::thread::Builder::new()
                    .name("traffic-pump".into())
                    .spawn(move || {
                        let mut idle = 0u32;
                        let mut was_empty = true;
                        loop {
                            std::thread::sleep(Duration::from_millis(500));
                            let targets = gcs.traffic();
                            let sbs = gcs.adsb_status();
                            let net = gcs.adsb_net_status();
                            let ogn = gcs.ogn_status();
                            let demo = gcs.adsb_demo_active();
                            let empty = targets.is_empty()
                                && !demo
                                && sbs.state == mavcraft_core::adsb::SbsState::Off
                                && net.state == mavcraft_core::adsb_net::NetState::Off
                                && ogn.state == mavcraft_core::ogn::State::Off;
                            idle += 1;
                            if empty && was_empty && idle < 4 {
                                continue;
                            }
                            idle = 0;
                            was_empty = empty;
                            let frame = TrafficFrame {
                                targets,
                                sbs,
                                net,
                                ogn,
                                demo,
                            };
                            for c in ch.lock().unwrap().values() {
                                let _ = c.send(frame.clone());
                            }
                        }
                    })
                    .expect("traffic thread");
            }
            // Command line: `--demo` starts the simulated vehicle, `--connect <url>` opens a link.
            let args: Vec<String> = std::env::args().collect();
            // A log or mission opened with the app (Explorer, "Open with").
            if let Ok(cwd) = std::env::current_dir() {
                open_files::open(app.handle(), open_files::files_in_args(&args, &cwd));
            }
            let mut sim = None;
            let mut fleet_sims = Vec::new();
            if args.iter().any(|a| a == "--demo-mode") {
                // `--demo-mode`: the one-click demo (a simulated swarm that flies on its own).
                match fleet::launch_fleet(&gcs, demo::DEMO_SIZE, true) {
                    Ok(s) => fleet_sims = s,
                    Err(e) => log::warn!("--demo-mode failed: {e}"),
                }
            } else if let Some(i) = args.iter().position(|a| a == "--demo-fleet") {
                // `--demo-fleet [n]`: n simulated copters (default 5).
                let n = args.get(i + 1).and_then(|n| n.parse().ok()).unwrap_or(5);
                match fleet::start_fleet(&gcs, n) {
                    Ok(s) => fleet_sims = s,
                    Err(e) => log::warn!("--demo-fleet failed: {e}"),
                }
            } else if let Some(i) = args
                .iter()
                .position(|a| a == "--demo-balloon" || a == "--demo-rocket")
            {
                // `--demo-balloon [speed]`, `--demo-rocket [speed]`: a simulated
                // flight, `speed` flight seconds per second (default 1).
                let kind = args[i].trim_start_matches("--demo-");
                let speed = args.get(i + 1).and_then(|n| n.parse().ok()).unwrap_or(1.0);
                if let Err(e) = flight::start_sim(&gcs, flight::options(kind, speed)) {
                    log::warn!("{} failed: {e}", args[i]);
                }
            } else if args.iter().any(|a| a == "--demo") {
                gcs.pair_trusted(&[1]);
                let port = 14599;
                let cfg = LinkConfig::Udp {
                    bind: "127.0.0.1".into(),
                    port,
                };
                gcs.mark_sim_link(&cfg.to_url());
                if gcs.connect(&cfg).is_ok() {
                    sim = mavcraft_sim::Sim::start(&format!("udpout:127.0.0.1:{port}")).ok();
                    if let Some(s) = &sim {
                        s.add_camera(None);
                    }
                    gcs.set_param_defaults(sim_defaults());
                }
            } else if let Some(i) = args.iter().position(|a| a == "--connect") {
                if let Some(cfg) = args.get(i + 1).and_then(|u| LinkConfig::parse(u).ok()) {
                    if let Err(e) = gcs.connect(&cfg) {
                        log::warn!("--connect failed: {e}");
                    }
                }
            }
            logs::init(app.handle(), &gcs);
            logbook::init(app.handle(), &gcs);
            match app.path().app_data_dir() {
                Ok(d) => gcs.open_param_edits(d.join("param-edits.json")),
                Err(e) => log::warn!("parameter changes: no app data folder: {e}"),
            }
            tools::setup(app.handle(), gcs.clone());
            app.manage(std::sync::Arc::new(
                mavcraft_core::shell::ShellSlot::default(),
            ));
            app.manage(std::sync::Arc::new(shell::BridgeSlot::default()));
            joystick::setup(app.handle(), gcs.clone());
            if let Err(e) = maps::setup(app.handle()) {
                log::error!("map tile store: {e}");
            }
            airspace::setup(app.handle());
            weather::setup(app.handle());
            terrain::setup(app.handle(), &gcs);
            app.manage(AppState {
                gcs,
                telemetry_channel,
                traffic_channel,
                fleet_channel,
                sim: Mutex::new(sim),
                fleet_sims: Mutex::new(fleet_sims),
                video: Mutex::new(Default::default()),
                video_seq: Default::default(),
                vehicle_ip: Mutex::new(None),
                demo_gen: Default::default(),
                demo_watch: Mutex::new(None),
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" && !quit::may_close(window.app_handle()) {
                    api.prevent_close();
                }
            }
            if let tauri::WindowEvent::Focused(f) = event {
                joystick::on_focus(window.app_handle(), window.label(), *f);
            }
            if let tauri::WindowEvent::Destroyed = event {
                joystick::on_window_closed(window.app_handle(), window.label());
                if let Some(state) = window.try_state::<AppState>() {
                    state
                        .telemetry_channel
                        .lock()
                        .unwrap()
                        .remove(window.label());
                    state.traffic_channel.lock().unwrap().remove(window.label());
                    state.fleet_channel.lock().unwrap().remove(window.label());
                    // Stop the window's streams; this also finishes their recordings.
                    // Closing the main window quits, so stop every stream then.
                    let main = window.label() == "main";
                    let _ = stop_streams(&state, |w| main || w == window.label());
                    // The HUD output is encoded in the main window: finish its file too.
                    if main {
                        golive::stop();
                        hudout::hud_out_stop();
                    }
                }
                // Video windows don't outlive the main window.
                if window.label() == "main" {
                    window.app_handle().exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "ios")]
            ios::safe_area,
            open_url,
            uavlink::uavlink_info,
            uavlink::uavlink_my_id,
            uavlink::uavlink_open_dashboard,
            uavlink::uavlink_take_pending_link,
            diag::diag_status,
            diag::diag_ack_crash,
            diag::diag_ui_error,
            diag::diag_set_verbose,
            diag::diag_recent,
            diag::diag_log,
            diag::diag_save_bundle,
            diag::third_party_notices,
            serial_ports,
            connect,
            start_demo,
            disconnect,
            flight::flight_status,
            flight::flight_settings,
            flight::flight_reset,
            flight::flight_forecast,
            flight::flight_clear_forecast,
            flight::flight_release,
            flight::start_demo_flight,
            fleet::subscribe_fleet,
            fleet::fleet_list,
            fleet::add_link,
            fleet::remove_link,
            fleet::set_active,
            fleet::lock_active,
            fleet::unlock_active,
            fleet::active_lock,
            fleet::fleet_modes,
            fleet::fleet_run,
            fleet::aim_begin,
            fleet::latest_aims,
            fleet::fleet_forget,
            fleet::set_paired,
            fleet::pairing_state,
            fleet::pair_add,
            fleet::pair_reassign,
            fleet::link_reassign,
            fleet::pair_swap,
            fleet::pair_moved,
            fleet::unpair,
            fleet::start_demo_fleet,
            demo::start_demo_mode,
            link_info,
            set_high_latency_links,
            high_latency_links,
            reset_high_latency_counters,
            subscribe_telemetry,
            subscribe_traffic,
            adsb_sbs,
            adsb_demo,
            adsb_net,
            adsb_has_key,
            adsb_set_key,
            adsb_net_centre,
            adsb_proximity,
            auto_connect,
            app_version,
            video_detect,
            status_messages,
            health_status,
            vehicle_param_meta,
            run_prearm_checks,
            param_defaults,
            param_edits,
            mav_fields,
            mav_values,
            scope_watch,
            scope_drain,
            arm,
            flight_modes,
            vehicle_profile,
            set_mode,
            set_view_only,
            takeoff,
            arm_and_takeoff,
            arm_and_start_mission,
            rtl,
            land,
            go_around,
            start_mission,
            reboot,
            params,
            refresh_params,
            read_params,
            vehicle_params,
            params_owner,
            set_param,
            save_params,
            param_file_open,
            param_docs,
            mission_download,
            mission_upload,
            mission_clear,
            mission_resume,
            mission_fingerprint,
            mission_continue_at,
            mission_start_now,
            mission_save,
            mission_load,
            plan_save,
            plan_open,
            json_save,
            text_export,
            diag::diag_export_log,
            json_open,
            fleet_file_open,
            fleet_file_save_as,
            fleet_file_write,
            video_start,
            video_stop,
            video_record,
            video_source,
            video_audio,
            golive::live_secret_set,
            golive::live_secret_has,
            golive::live_start,
            golive::live_retap,
            golive::live_sound,
            golive::live_push,
            golive::live_stop,
            golive::live_status,
            hudout::hud_out_start,
            hudout::hud_out_push,
            hudout::hud_out_stop,
            hudout::hud_out_status,
            hudout::hud_out_addresses,
            logs::logs_status,
            logbook::logbook_get,
            logbook::logbook_apply,
            logbook::logbook_export,
            missions::missions_list,
            missions::missions_save,
            missions::missions_open,
            missions::missions_move,
            missions::missions_delete,
            logs::logs_configure,
            gcs_set_identity,
            signing_set,
            signing_send_key,
            gcs_set_stream_rates,
            gcs_stop_forward,
            gcs_set_forward,
            logs::logs_list,
            logs::logs_library,
            logs::logs_delete,
            logs::logs_undelete,
            logs::logs_keep,
            logs::logs_pick_dir,
            logs::logs_limit_preview,
            logs::logs_open_folder,
            logs::op_log,
            logs::log_bookmark,
            logs::log_checklist,
            logs::replay_open,
            logs::replay_info,
            logs::replay_control,
            logs::log_export,
            logs::log_anonymize,
            logs::replay_video_start,
            logs::replay_video_stop,
            logs::replay_video_offset,
            review::review_pick,
            notch::notch_open,
            notch::notch_estimate,
            notch::notch_close,
            review::review_open,
            review::review_summary,
            review::review_close,
            review::review_series,
            review::review_track,
            review::review_report,
            review::review_params,
            review::review_param_changes,
            review::review_formula,
            review::review_cut,
            review::review_export,
            review::review_measure,
            review::review_csv,
            review::review_picture,
            review::geotag_pick_dir,
            review::geotag_scan,
            review::geotag_preview,
            review::geotag_write,
            review::geotag_thumb,
            accel_cal_start,
            accel_cal_next,
            accel_cal_cancel,
            gyro_cal,
            baro_cal,
            mag_cal_start,
            mag_cal_cancel,
            mag_cal_accept,
            compassmot_start,
            compassmot_stop,
            mag_cal_fixed_yaw,
            motor_test,
            motor_test_stop,
            ugv_motor_test,
            ugv_motor_test_stop,
            rc_cal_save,
            esc_cal_arm,
            set_params,
            set_message_rate,
            start_demo_px4,
            px4_cal_start,
            px4_cal_cancel,
            px4_set_airframe,
            actuator_test,
            actuator_test_stop,
            actuator_test_release,
            set_servo,
            parachute,
            gripper,
            winch,
            abort_delivery,
            parachute_test,
            set_actuator,
            set_relay,
            aux_function,
            payload_state,
            proximity_state,
            batteries,
            payload_search,
            transponder_state,
            wifi_bridge_state,
            wifi_bridge_read,
            wifi_bridge_write,
            wifi_bridge_reset,
            serial_ports_gcs,
            transponder_control,
            transponder_callsign,
            remote_id_state,
            remote_id_configure,
            gimbal_point,
            sub_button,
            sub_button_map,
            sub_set_depth,
            sub_map_buttons,
            gimbal_aim_image,
            video_point,
            camera_track_point,
            camera_track_rect,
            camera_stop_tracking,
            gimbal_rate,
            gimbal_mode,
            gimbal_take_control,
            camera_photo,
            camera_video,
            camera_zoom,
            camera_focus,
            camera_mode,
            camera_settings,
            camera_set,
            camera_reset_settings,
            camera_format,
            follow::follow_overview,
            follow::ground_source,
            follow::ground_push,
            follow::follow_start,
            follow::follow_stop,
            follow::follow_settings,
            follow::formation_list,
            follow::formation_start,
            follow::formation_stop,
            follow::formation_settings,
            follow::formation_remove,
            follow::formation_dismiss,
            follow::tracker_set_target,
            follow::tracker_mode,
            follow::tracker_restart,
            follow::tracker_set_position,
            follow::tracker_read_params,
            follow::tracker_set_param,
            follow::tracker_test_servo,
            dronecan::can_open,
            dronecan::can_close,
            dronecan::can_state,
            dronecan::can_capture,
            dronecan::can_focus,
            dronecan::can_params,
            dronecan::can_set_param,
            dronecan::can_save_params,
            dronecan::can_restart,
            msp::msp_modes,
            msp::msp_set_mode_range,
            msp::msp_save,
            msp::msp_inav_ports,
            msp::msp_apply_inav_ports,
            msp::msp_settings,
            msp::msp_receiver,
            msp::msp_apply_receiver,
            msp::msp_apply_settings,
            msp::msp_tuning,
            msp::msp_select_profile,
            msp::msp_apply_tuning,
            msp::msp_motors,
            msp::msp_motor_test,
            msp::msp_motor_stop,
            msp::msp_mixer,
            msp::msp_apply_mixer,
            msp::msp_servos,
            msp::msp_servo_outputs,
            msp::msp_apply_servos,
            msp::msp_osd,
            msp::msp_apply_osd,
            msp::msp_calibration,
            msp::msp_calibrate,
            msp::msp_board_info,
            msp::msp_reboot_dfu,
            dronecan::can_firmware_pick,
            dronecan::can_firmware,
            dronecan::can_firmware_cancel,
            link_doctor::doctor_run,
            link_doctor::doctor_cancel,
            sik::sik_open,
            sik::sik_read,
            sik::sik_report,
            sik::sik_write,
            sik::sik_flash,
            sik::sik_pick_file,
            sik::sik_cancel,
            sik::sik_close,
            sik::radio_status,
            rtk::rtk_start,
            shell::shell_devices,
            shell::shell_open,
            shell::shell_write,
            shell::shell_close,
            shell::shell_tcp_start,
            shell::shell_tcp_stop,
            shell::shell_tcp_status,
            rtk::rtk_status,
            rtk::rtk_set_password,
            airspace::airspace_status,
            airspace::airspace_set_key,
            weather::weather_brief,
            weather::weather_wind,
            weather::weather_radar,
            voice::voice_decode,
            voice::voice_online_clip,
            weather::weather_has_key,
            weather::weather_set_key,
            weather::ogn_feed,
            airspace::airspace_query,
            airspace::airports_query,
            airspace::airports_update,
            airspace::airspace_import,
            airspace::airspace_remove_import,
            airspace::airspace_clear_cache,
            rtk::rtk_has_password,
            ai::ai_key_saved,
            ai::ai_key_set,
            ai::ai_chat,
            ai::ai_models,
            plugin_flight::plugin_flight_limits,
            plugin_flight::plugin_flight_set_names,
            plugin_flight::plugin_flight_vehicles,
            plugin_flight::plugin_flight_run,
            plugin_flight::plugin_flight_job,
            plugin_flight::plugin_flight_abort,
            plugin_flight::plugin_flight_jobs,
            plugin_flight::plugin_flight_approve,
            plugin_flight::plugin_flight_stop,
            plugin_flight::plugin_flight_grants,
            plugin_flight::plugin_flight_simulators,
            plugin_flight::plugin_flight_grant,
            plugin_flight::plugin_flight_revoke,
            plugins::plugins_state,
            plugins::plugins_index,
            plugins::plugins_install,
            plugins::plugins_set_enabled,
            plugins::plugins_all_off,
            plugins::plugins_allow_unverified,
            plugins::plugins_allow_unverified_native,
            plugin_native::plugin_native_status,
            plugin_native::plugin_native_start,
            plugin_native::plugin_native_stop,
            plugin_native::plugin_native_reply,
            plugins::plugins_remove,
            plugins::plugins_rollback,
            plugins::plugins_sideload,
            plugins::plugin_content,
            plugins::plugin_voice_file,
            plugins::plugin_settings_get,
            plugins::plugin_settings_set,
            plugin_drivers::plugin_drivers_status,
            plugin_drivers::plugin_driver_assign,
            plugin_drivers::plugin_driver_start,
            plugin_drivers::plugin_driver_stop,
            plugins::plugin_fetch,
            plugins::plugin_storage,
            ai_logs::ai_log_digest,
            ai_logs::ai_log_query,
            map3d::map3d_key_get,
            map3d::map3d_key_set,
            rtk::rtk_sourcetable,
            tools::ftp_list,
            tools::ftp_download,
            tools::ftp_upload,
            tools::vehicle_files_check,
            tools::vehicle_files_apply,
            tools::vehicle_file_list,
            tools::vehicle_file_read,
            tools::ftp_remove,
            tools::ftp_mkdir,
            tools::ftp_rename,
            tools::ftp_cancel,
            tools::scripts_list,
            tools::script_read,
            tools::script_save,
            tools::script_upload,
            tools::scripting_restart,
            tools::applets_list,
            tools::applet_install,
            tools::applet_source,
            tools::log_list,
            tools::log_download,
            tools::log_cancel,
            tools::log_erase_all,
            tools::log_settings,
            tools::log_pick_dir,
            tools::reveal,
            tools::inspector_start,
            tools::inspector_snapshot,
            tools::inspector_stop,
            tools::board_info,
            tools::set_safety,
            cot::cot_set,
            cot::cot_status,
            share::share_start,
            share::share_resume,
            share::share_stop,
            share::share_extend,
            share::share_update,
            share::share_status,
            share::share_video_push,
            tools::remote_log_start,
            tools::remote_log_stop,
            tools::remote_log_status,
            tools::force_cal_save,
            tools::flash_bootloader,
            tools::fw_list,
            tools::fw_detect,
            tools::fw_pick_file,
            tools::fw_flash,
            tools::fw_cancel,
            tools::vehicle_firmware,
            tools::dfu_present,
            tools::dfu_find,
            tools::dfu_list,
            tools::dfu_list_inav,
            tools::dfu_pick_file,
            tools::dfu_flash,
            maps::tiles_configure,
            maps::tiles_register,
            maps::tiles_stats,
            maps::tiles_clear_cache,
            maps::tiles_sets,
            maps::tiles_count,
            maps::tiles_coverage,
            maps::tiles_stored,
            maps::tiles_status,
            maps::tiles_warm,
            maps::tiles_set_create,
            maps::tiles_set_update,
            maps::tiles_set_download,
            maps::tiles_set_cancel,
            maps::tiles_set_delete,
            maps::tiles_export,
            maps::tiles_import,
            maps::elevation_kartverket,
            terrain::terrain_serve,
            terrain::terrain_status,
            updates::update_supported,
            updates::update_check,
            updates::update_download,
            updates::update_install_now,
            joystick::joy_subscribe,
            joystick::joy_unsubscribe,
            joystick::joy_status,
            joystick::joy_profile,
            joystick::joy_set_profile,
            joystick::joy_delete_profile,
            joystick::joy_select,
            joystick::joy_enable,
            joystick::joy_take_over,
            joystick::joy_disable,
            joystick::joy_virtual,
            joystick::joy_virtual_enable,
            sitl::sitl_info,
            sitl::sitl_list,
            sitl::sitl_output,
            sitl::sitl_start,
            sitl::sitl_stop,
            sitl::sitl_restart,
            sitl::sitl_pick_binary,
            sitl::sitl_params_read,
            sitl::sitl_params_write,
            open_files::opened_files_take,
            quit::quit_question_shown,
            quit::quit_confirmed,
            open_files::open_default_apps_settings,
            plan_open_path,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app")
        .run(|app, event| match event {
            // A downloaded update installs as the app quits and applies on next launch.
            tauri::RunEvent::Exit => {
                plugin_flight::shutdown();
                // Full-access plugins' programs, with what they started.
                plugin_native::shutdown();
                // Flights still in the air when the app quits are logged as they stand.
                if let Some(state) = app.try_state::<AppState>() {
                    state.gcs.logbook_close();
                    state.gcs.close_param_edits();
                    // A motor test on an INAV/Betaflight board would stay on.
                    state.gcs.msp_shutdown();
                }
                joystick::shutdown(app);
                sitl::shutdown(app);
                // After what must stop at once: a long log's CSV takes a moment.
                if let Some(state) = app.try_state::<AppState>() {
                    state.gcs.finish_log();
                }
                updates::install_on_exit(app);
            }
            // macOS hands files opened in Finder to the running app, not on the command line.
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            tauri::RunEvent::Opened { urls } => {
                // A `uavcast-link:` URL fills the Connect ID in for the user to
                // confirm (the deep-link plugin usually routes these, so this
                // is a backstop); everything else is treated as a file to open.
                for u in &urls {
                    uavlink::deliver_link(app, u.as_str());
                }
                let files = urls
                    .iter()
                    .filter_map(|u| u.to_file_path().ok())
                    .map(|p| p.to_string_lossy().into_owned());
                let cwd = std::path::PathBuf::from("/");
                let files =
                    open_files::files_in_args(std::iter::once(String::new()).chain(files), &cwd);
                open_files::open(app, files);
            }
            _ => {}
        });
}

#[cfg(test)]
mod prune_tests {
    use super::prune_recordings;

    /// A long recording can be over the limit on its own.
    #[test]
    fn a_recording_still_running_is_not_deleted() {
        let dir = std::env::temp_dir().join(format!("mavcraft-prune-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = |name: &str, len: usize, age: u64| {
            let p = dir.join(name);
            std::fs::write(&p, vec![0u8; len]).unwrap();
            let at = std::time::SystemTime::now() - std::time::Duration::from_secs(age);
            std::fs::File::options()
                .append(true)
                .open(&p)
                .and_then(|f| f.set_modified(at))
                .unwrap();
            p
        };
        let running = file("MavCraft-2026-12-30-100000.mp4", 300, 900);
        let old = file("MavCraft-2026-12-30-110000.mp4", 100, 600);
        let newer = file("MavCraft-HUD-2026-12-30-120000.mkv", 100, 300);
        let mine = file("holiday.mp4", 900, 9000);
        let busy = [running.clone()];
        // Room for the running one and the newest of the finished ones.
        assert_eq!(prune_recordings(&dir, "MavCraft", 400, &busy), 1);
        assert!(running.exists() && !old.exists() && newer.exists());
        // Over the limit on its own: the finished ones go, it stays.
        assert_eq!(prune_recordings(&dir, "MavCraft", 200, &busy), 1);
        assert!(running.exists() && !newer.exists());
        // Finished, it counts like the others.
        assert_eq!(prune_recordings(&dir, "MavCraft", 200, &[]), 1);
        assert!(!running.exists() && mine.exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod stream_limit_tests {
    use super::{clamp_max_streams, extra_streams, STREAMS_CEILING};

    #[test]
    fn only_the_main_windows_oldest_streams_are_stopped() {
        let streams = [
            (1, "main"),
            (2, "video-a"),
            (3, "main"),
            (4, "video-b"),
            (5, "main"),
        ];
        assert_eq!(extra_streams(streams.iter().copied(), 2), vec![1]);
        assert_eq!(extra_streams(streams.iter().copied(), 3), Vec::<u64>::new());
    }

    #[test]
    fn pop_outs_have_no_limit() {
        let streams: Vec<(u64, &str)> = (1..=20).map(|i| (i, "video-x")).collect();
        assert!(extra_streams(streams.into_iter(), 1).is_empty());
    }

    #[test]
    fn limit_stays_in_range() {
        assert_eq!(clamp_max_streams(0), 1);
        assert_eq!(clamp_max_streams(99), STREAMS_CEILING);
    }
}

#[cfg(test)]
mod agent_tests {
    use super::agent_name;

    #[test]
    fn names_the_app_and_its_version() {
        assert_eq!(
            agent_name(Some("Acme Ground Station"), "0.1.0"),
            "AcmeGroundStation/0.1.0"
        );
        assert_eq!(agent_name(None, "1.2.3"), "app/1.2.3");
    }
}

#[cfg(test)]
mod save_tests {
    use super::named;

    #[test]
    fn a_name_without_extension_gets_one() {
        let dir = std::env::temp_dir().join(format!("mavcraft-named-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let plan = |name: &str| {
            let to = named(&dir.join(name), &["plan", "waypoints", "txt"]);
            to.file_name().unwrap().to_string_lossy().into_owned()
        };
        assert_eq!(plan("north.plan"), "north.plan");
        assert_eq!(plan("North.PLAN"), "North.PLAN");
        assert_eq!(plan("north.waypoints"), "north.waypoints");
        assert_eq!(plan("north"), "north.plan");
        assert_eq!(plan("site 1.2"), "site 1.2.plan");
        // The dialog only asked about "north": what "north.plan" holds stays.
        std::fs::write(dir.join("north.plan"), "old").unwrap();
        assert_eq!(plan("north"), "north-2.plan");
        assert_eq!(plan("north.plan"), "north.plan");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
