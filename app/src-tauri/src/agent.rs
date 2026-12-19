//! Agent control: lets an outside AI agent (Claude Code, Claude Desktop, any
//! MCP client) read the fleet and fly simulated vehicles through
//! `mavcraft-agent`'s gate and supervisor, over a local MCP server.
//!
//! Off by default. When on, the server listens on 127.0.0.1 only, with a
//! random token kept in `agent-mcp.json` in the app data folder (readable by
//! this user only). `mavcraft --mcp-stdio` is a bridge for clients that start
//! MCP servers as a process: it reads that file and forwards to the running
//! app. This is separate from the in-app AI assistant, which can never
//! command a vehicle (`ai.rs`).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use mavcraft_agent::agent::JobSnapshot;
use mavcraft_agent::audit::Audit;
use mavcraft_agent::core_io::CoreIo;
use mavcraft_agent::{Agent, AgentConfig, AgentEvent, LeaseBoard, Level, Limits, Policy};
use mavcraft_core::{CoreEvent, Gcs};
use mavcraft_mcp::{HttpServer, McpServer, ServerInfo};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::{io_err, CmdResult};

/// The app's data folder, as Tauri names it, without Tauri (for the stdio
/// bridge, which runs before any of the app starts).
pub fn data_dir() -> Option<PathBuf> {
    let base = if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    };
    base.map(|b| b.join("com.uavmatrix.oxide"))
}

pub const INFO_FILE: &str = "agent-mcp.json";

/// `mavcraft --mcp-stdio`: run the bridge and exit. Called before the app
/// starts (and before the single-instance plugin, which would hand the
/// arguments to a running app and quit).
pub fn stdio_bridge_if_asked() {
    if !std::env::args().any(|a| a == "--mcp-stdio") {
        return;
    }
    let path = data_dir()
        .map(|d| d.join(INFO_FILE))
        .unwrap_or_else(|| PathBuf::from(INFO_FILE));
    let code = match mavcraft_mcp::stdio::run(&path) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("mavcraft --mcp-stdio: {e}");
            1
        }
    };
    std::process::exit(code);
}

/// What the settings send.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    pub enabled: bool,
    pub port: u16,
    pub default_level: Level,
    /// "sysid@link" -> level.
    #[serde(default)]
    pub levels: BTreeMap<String, Level>,
    pub limits: Limits,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub error: Option<String>,
    /// The token, for the HTTP client configuration the settings show.
    pub token: Option<String>,
    /// This program, for the stdio client configuration.
    pub exe: Option<String>,
    pub real_vehicles_allowed: bool,
}

struct Host {
    agent: Agent,
    server: Mutex<Option<HttpServer>>,
    error: Mutex<Option<String>>,
    info_path: Option<PathBuf>,
}

static HOST: OnceLock<Arc<Host>> = OnceLock::new();

/// Start the agent layer (not the server) with the app's core. Its job
/// changes go to the UI as `agent` events.
pub fn init(app: &AppHandle, gcs: Gcs) {
    let log_dir = app.path().app_log_dir().ok();
    let audit = log_dir
        .as_ref()
        .map(|d| Audit::new(d.join("agent-audit.jsonl")));
    // One view of the fleet and one lease board for the Agent MCP and every
    // flying plugin: a vehicle is never in two jobs at once.
    let io = Arc::new(CoreIo::new(gcs));
    let leases = LeaseBoard::new();
    let agent = Agent::with_leases(io.clone(), AgentConfig::default(), audit, leases.clone());
    crate::plugin_flight::init(app, io, leases);
    let info_path = app.path().app_data_dir().ok().map(|d| d.join(INFO_FILE));
    // A file left by a crash would point clients at a dead port; the token
    // in it is kept (below) so a client configured once keeps working.
    let host = Arc::new(Host {
        agent: agent.clone(),
        server: Mutex::new(None),
        error: Mutex::new(None),
        info_path,
    });
    if HOST.set(host).is_err() {
        return;
    }
    let rx = agent.subscribe();
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("agent-events".into())
        .spawn(move || {
            while let Ok(AgentEvent::Job { job }) = rx.recv() {
                let _ = app.emit("agent", &job);
            }
        });
}

/// Feed the core's fleet command progress to the supervisor. Call from the
/// core's event sink.
pub fn on_core(e: &CoreEvent) {
    if let CoreEvent::FleetJob(j) = e {
        if let Some(h) = HOST.get() {
            h.agent.on_fleet_job(j);
        }
        crate::plugin_flight::on_fleet_job(j);
    }
}

fn host() -> CmdResult<&'static Arc<Host>> {
    HOST.get()
        .ok_or_else(|| io_err("agent control is not ready"))
}

/// The token from the info file, or a new one.
fn token(h: &Host) -> CmdResult<String> {
    if let Some(p) = &h.info_path {
        if let Ok(text) = std::fs::read_to_string(p) {
            if let Ok(info) = serde_json::from_str::<ServerInfo>(&text) {
                if info.token.len() == 64 && info.token.chars().all(|c| c.is_ascii_hexdigit()) {
                    return Ok(info.token);
                }
            }
        }
    }
    mavcraft_mcp::new_token().map_err(io_err)
}

fn write_info(h: &Host, info: &ServerInfo) -> CmdResult<()> {
    let Some(p) = &h.info_path else { return Ok(()) };
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d).map_err(io_err)?;
    }
    let text = serde_json::to_string_pretty(info).map_err(io_err)?;
    let tmp = p.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&tmp).map_err(io_err)?;
        f.write_all(text.as_bytes()).map_err(io_err)?;
    }
    std::fs::rename(&tmp, p).map_err(io_err)
}

fn stop_server(h: &Host) {
    if let Some(mut s) = h.server.lock().unwrap().take() {
        s.stop();
    }
}

fn status_of(h: &Host) -> AgentStatus {
    let port = h.server.lock().unwrap().as_ref().map(|s| s.port());
    AgentStatus {
        running: port.is_some(),
        port,
        error: h.error.lock().unwrap().clone(),
        token: port.and_then(|_| token(h).ok()),
        exe: std::env::current_exe()
            .ok()
            .map(|p| p.display().to_string()),
        real_vehicles_allowed: mavcraft_agent::policy::REAL_VEHICLES_ALLOWED,
    }
}

/// Apply the settings: the policy at once (turning off stops every job),
/// and start, move or stop the server.
#[tauri::command]
pub async fn agent_configure(settings: AgentSettings) -> CmdResult<AgentStatus> {
    let h = host()?;
    // The operator's limits hold for flying plugins too.
    crate::plugin_flight::set_limits(settings.limits.clamped());
    h.agent.set_policy(Policy {
        enabled: settings.enabled,
        default_level: settings.default_level,
        levels: settings.levels,
        limits: settings.limits.clamped(),
        simulators_only: false,
    });
    *h.error.lock().unwrap() = None;
    // The server runs only while the Agent MCP plugin is installed and on.
    let want = settings.enabled && cfg!(desktop) && crate::plugins::runs(crate::plugins::MCP_ID);
    let current = h.server.lock().unwrap().as_ref().map(|s| s.port());
    match (want, current) {
        (false, _) => stop_server(h),
        (true, Some(p)) if p == settings.port => {}
        (true, _) => {
            stop_server(h);
            let tok = token(h)?;
            match HttpServer::start(McpServer::new(h.agent.clone()), settings.port, tok.clone()) {
                Ok(s) => {
                    let info = ServerInfo {
                        port: s.port(),
                        token: tok,
                    };
                    *h.server.lock().unwrap() = Some(s);
                    if let Err(e) = write_info(h, &info) {
                        log::warn!(
                            "agent: can't write {INFO_FILE}: {}",
                            e.detail.clone().unwrap_or_default()
                        );
                    }
                    log::info!("agent: MCP server on 127.0.0.1:{}", info.port);
                }
                Err(e) => {
                    log::warn!("agent: can't listen on 127.0.0.1:{}: {e}", settings.port);
                    *h.error.lock().unwrap() = Some(e.to_string());
                }
            }
        }
    }
    Ok(status_of(h))
}

/// The Agent MCP plugin was switched off, removed, blocked or "All plugins
/// off" was pressed: stop the server and every job (their vehicles hold).
pub fn plugin_stopped() {
    let Some(h) = HOST.get() else { return };
    stop_server(h);
    for id in h.agent.running_jobs() {
        h.agent.abort(id, "the Agent MCP plugin was turned off");
    }
}

#[tauri::command]
pub async fn agent_status() -> CmdResult<AgentStatus> {
    Ok(status_of(host()?))
}

/// A new token: every configured client must be updated (stdio clients
/// read it again by themselves).
#[tauri::command]
pub async fn agent_new_token() -> CmdResult<AgentStatus> {
    let h = host()?;
    let tok = mavcraft_mcp::new_token().map_err(io_err)?;
    let port = h.server.lock().unwrap().as_ref().map(|s| s.port());
    if let Some(port) = port {
        stop_server(h);
        let s = HttpServer::start(McpServer::new(h.agent.clone()), port, tok.clone())
            .map_err(io_err)?;
        *h.server.lock().unwrap() = Some(s);
    }
    write_info(
        h,
        &ServerInfo {
            port: port.unwrap_or(0),
            token: tok,
        },
    )?;
    Ok(status_of(h))
}

#[tauri::command]
pub async fn agent_jobs() -> CmdResult<Vec<JobSnapshot>> {
    Ok(host()?.agent.jobs())
}

/// The operator's answer to a job waiting for approval.
#[tauri::command]
pub async fn agent_approve(id: u64, ok: bool) -> CmdResult<bool> {
    Ok(host()?.agent.approve(id, ok))
}

/// Stop a job (its vehicles hold). `id` none: every running job.
#[tauri::command]
pub async fn agent_abort(id: Option<u64>) -> CmdResult<usize> {
    let a = &host()?.agent;
    let ids = match id {
        Some(i) => vec![i],
        None => a.running_jobs(),
    };
    Ok(ids
        .into_iter()
        .filter(|i| a.abort(*i, "stopped by the operator"))
        .count())
}

/// The operator's vehicle names ("sysid@link" -> name), so agents can say
/// "Egeland".
#[tauri::command]
pub async fn agent_set_names(names: HashMap<String, String>) -> CmdResult<()> {
    let names = names
        .into_iter()
        .filter(|(k, v)| k.len() <= 300 && !v.trim().is_empty())
        .map(|(k, v)| (k, v.chars().take(64).collect()))
        .collect::<HashMap<String, String>>();
    crate::plugin_flight::set_names(names.clone());
    host()?.agent.set_names(names);
    Ok(())
}

/// Stop the server and every job when the app quits.
pub fn shutdown() {
    if let Some(h) = HOST.get() {
        stop_server(h);
        // Every job stops and its vehicles' holds go out before the app
        // exits, or a simulator would fly on with its last command.
        if !h
            .agent
            .stop_all_and_wait("MavCraft is closing", std::time::Duration::from_secs(3))
        {
            log::warn!("agent jobs still stopping when MavCraft closed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_dir_matches_the_app_identifier() {
        let d = data_dir().unwrap();
        assert!(d.ends_with("com.uavmatrix.oxide"), "{}", d.display());
    }

    #[test]
    fn settings_parse_as_the_ui_sends_them() {
        let s: AgentSettings = serde_json::from_str(
            r#"{"enabled":true,"port":8778,"defaultLevel":"supervised","levels":{"1@tcp:x":"off"},"limits":{"maxAltM":60,"maxRadiusM":300,"maxSpeedMS":10,"minBatteryPct":30,"maxTiltDeg":45,"maxJobS":900}}"#,
        )
        .unwrap();
        assert_eq!(s.default_level, Level::Supervised);
        assert_eq!(s.limits.max_alt_m, 60.0);
        assert_eq!(s.levels.get("1@tcp:x"), Some(&Level::Off));
    }
}
