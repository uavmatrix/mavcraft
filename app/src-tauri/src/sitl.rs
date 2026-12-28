//! Simulator: ArduPilot or PX4 SITL started from the app (Mission Planner's
//! Simulation tab). The firmware crate downloads and starts the instances;
//! the UI connects to them like to any TCP link (PX4 through a bridge).

use std::path::PathBuf;
use std::sync::Mutex;

use mavcraft_firmware::manifest::Channel;
use mavcraft_firmware::sitl::{
    self, Host, LaunchOptions, Program, SimFrame, SimProgram, SitlProcess,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{io_err, CmdResult};

/// Most instances at once (ports 5760..6070).
pub const MAX_INSTANCES: u8 = 32;

#[derive(Default)]
pub struct SitlState {
    running: Mutex<Vec<Running>>,
    /// A start is in progress (download or launch).
    starting: Mutex<bool>,
    /// Simulators being restarted: out of `running` meanwhile, but their
    /// instance, ports and system id stay taken. Lock after `running`.
    restarts: Mutex<Restarts>,
}

/// Simulators being restarted (instance, system id, stopped meanwhile).
#[derive(Default)]
struct Restarts(Vec<(u8, u8, bool)>);

impl Restarts {
    fn begin(&mut self, instance: u8, sysid: u8) {
        self.0.push((instance, sysid, false));
    }

    /// Instances and system ids a new simulator must not take.
    fn taken(&self) -> impl Iterator<Item = (u8, u8)> + '_ {
        self.0.iter().map(|&(i, id, _)| (i, id))
    }

    /// Stop pressed for this one (`None`: all of them) while it restarts.
    fn stop(&mut self, instance: Option<u8>) {
        for r in self
            .0
            .iter_mut()
            .filter(|r| instance.is_none_or(|i| r.0 == i))
        {
            r.2 = true;
        }
    }

    /// The restart is over. True when it was stopped meanwhile: the new
    /// process must not stay.
    fn finish(&mut self, instance: u8) -> bool {
        match self.0.iter().position(|r| r.0 == instance) {
            Some(i) => self.0.remove(i).2,
            None => false,
        }
    }
}

struct Running {
    proc: SitlProcess,
    version: Option<String>,
    channel: Option<Channel>,
    /// How it was started, so Restart brings back the same vehicle.
    program: Program,
    opts: LaunchOptions,
}

/// What the picker needs to know about this computer.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SitlInfo {
    host: Host,
    /// Programs with a prebuilt download here.
    programs: &'static [SimProgram],
    frames: &'static [SimFrame],
    max_instances: u8,
    /// The PX4 release the PX4 frames run.
    px4_version: &'static str,
}

#[tauri::command]
pub fn sitl_info() -> SitlInfo {
    let host = Host::current();
    SitlInfo {
        host,
        programs: host.programs(),
        frames: sitl::FRAMES,
        max_instances: MAX_INSTANCES,
        px4_version: mavcraft_firmware::px4_sitl::VERSION,
    }
}

/// One running simulator, as the UI lists it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SitlInstance {
    instance: u8,
    sysid: u8,
    url: String,
    model: String,
    /// "ardupilot" or "px4".
    autopilot: &'static str,
    version: Option<String>,
    channel: Option<Channel>,
    alive: bool,
    pid: u32,
}

fn list(state: &SitlState) -> Vec<SitlInstance> {
    let mut run = state.running.lock().unwrap();
    run.iter_mut()
        .map(|r| SitlInstance {
            instance: r.proc.instance,
            sysid: r.proc.sysid,
            url: r.proc.url(),
            model: r.proc.model.clone(),
            autopilot: match r.program {
                Program::ArduPilot(_) => "ardupilot",
                Program::Px4(_) | Program::Px4Wsl(_) => "px4",
            },
            version: r.version.clone(),
            channel: r.channel,
            alive: r.proc.alive(),
            pid: r.proc.pid(),
        })
        .collect()
}

#[tauri::command]
pub fn sitl_list(state: State<'_, SitlState>) -> Vec<SitlInstance> {
    list(&state)
}

/// The last lines a simulator printed.
#[tauri::command]
pub fn sitl_output(state: State<'_, SitlState>, instance: u8) -> Vec<String> {
    let run = state.running.lock().unwrap();
    run.iter()
        .find(|r| r.proc.instance == instance)
        .map(|r| r.proc.output())
        .unwrap_or_default()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SitlProgress {
    /// "manifest", "sitl", a DLL name, or "launch".
    stage: String,
    done: u64,
    total: u64,
    /// While launching: which vehicle of how many.
    vehicle: u8,
    of: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    #[serde(flatten)]
    opts: LaunchOptions,
    channel: Channel,
    /// A SITL binary the user built, instead of the download.
    binary: Option<String>,
    /// System ids of real vehicles the app knows (heard, remembered, named):
    /// no simulator gets one of them.
    #[serde(default)]
    avoid_sysids: Vec<u8>,
}

fn dirs(app: &AppHandle) -> (PathBuf, PathBuf) {
    let p = app.path();
    let cache = p.app_cache_dir().unwrap_or_else(|_| std::env::temp_dir());
    let data = p
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("mavcraft"))
        .join("sitl");
    (cache, data)
}

/// Download if needed and start `count` instances. Returns the new ones; the
/// UI connects to their `url`.
#[tauri::command]
pub async fn sitl_start(
    app: AppHandle,
    state: State<'_, SitlState>,
    req: StartRequest,
) -> CmdResult<Vec<SitlInstance>> {
    {
        let mut s = state.starting.lock().unwrap();
        if *s {
            return Err(io_err("a simulator is already starting"));
        }
        *s = true;
    }
    let app2 = app.clone();
    let r = tauri::async_runtime::spawn_blocking(move || start_blocking(&app2, req))
        .await
        .map_err(io_err);
    *state.starting.lock().unwrap() = false;
    let started = r??;
    let new: Vec<u8> = started.iter().map(|r| r.proc.instance).collect();
    state.running.lock().unwrap().extend(started);
    Ok(list(&state)
        .into_iter()
        .filter(|i| new.contains(&i.instance))
        .collect())
}

fn start_blocking(app: &AppHandle, req: StartRequest) -> CmdResult<Vec<Running>> {
    let state = app.state::<SitlState>();
    let opts = req.opts;
    if !(-90.0..=90.0).contains(&opts.lat) || !(-180.0..=180.0).contains(&opts.lon) {
        return Err(io_err("home is not a valid position"));
    }
    let count = opts.count.clamp(1, MAX_INSTANCES);
    let emit = |stage: &str, done: u64, total: u64, vehicle: u8| {
        let _ = app.emit(
            "sitl-progress",
            SitlProgress {
                stage: stage.to_string(),
                done,
                total,
                vehicle,
                of: count,
            },
        );
    };
    let (cache, data) = dirs(app);
    let own = req
        .binary
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty())
        .map(PathBuf::from);
    let px4 = sitl::frame(&opts.model).is_some_and(|f| f.program == SimProgram::Px4);
    if px4 && own.is_some() && cfg!(windows) {
        return Err(io_err(
            "on Windows PX4 runs in WSL from the download; your own build can't be used",
        ));
    }
    let (program, version) = sitl::ensure_program(
        &cache,
        &opts.model,
        req.channel,
        own.as_deref(),
        &|stage, n, t| emit(stage, n, t, 0),
    )
    .map_err(fw_err)?;
    let channel = (own.is_none() && !px4).then_some(req.channel);
    // Free instance numbers: each one has its own ports and system id.
    let (used, mut avoid): (Vec<u8>, Vec<u8>) = {
        let mut run = state.running.lock().unwrap();
        // Forget simulators that have exited.
        run.retain_mut(|r| r.proc.alive());
        let restarting = state.restarts.lock().unwrap();
        run.iter()
            .map(|r| (r.proc.instance, r.proc.sysid))
            .chain(restarting.taken())
            .unzip()
    };
    avoid.extend(req.avoid_sysids.iter().copied());
    if px4 {
        avoid.extend(sitl::px4_ids_in_use());
    }
    let free = sitl::free_instances(MAX_INSTANCES, &used, count as usize);
    if free.len() < count as usize {
        return Err(io_err(
            if used.len() + count as usize > MAX_INSTANCES as usize {
                format!("at most {MAX_INSTANCES} simulators can run at once")
            } else {
                format!(
                    "other programs use the simulator ports (TCP {} to {})",
                    sitl::tcp_port(0),
                    sitl::tcp_port(MAX_INSTANCES - 1)
                )
            },
        ));
    }
    let sysids = sitl::pick_sysids(&free, &avoid);
    if sysids.len() < free.len() {
        return Err(io_err("no free system id left for a simulator"));
    }
    let mut out = Vec::new();
    for (n, (instance, sysid)) in free.into_iter().zip(sysids).enumerate() {
        emit("launch", 0, 0, n as u8 + 1);
        // One folder per frame, instance and system id: parameters stay
        // between runs. A saved MAV_SYSID would win over the defaults file,
        // so a simulator given another id (a real drone has its usual one)
        // gets a folder of its own and always talks with the id it was given.
        let folder = if sysid == instance + 1 {
            format!("{}-{}", safe(&opts.model), instance)
        } else {
            format!("{}-{}-id{}", safe(&opts.model), instance, sysid)
        };
        let work = data.join(folder);
        // Spaced by instance number, so a second batch doesn't land on the first.
        let proc =
            sitl::start(&program, &opts, instance, instance, sysid, &work).map_err(fw_err)?;
        out.push(Running {
            proc,
            version: version.clone(),
            channel,
            program: program.clone(),
            opts: opts.clone(),
        });
    }
    Ok(out)
}

/// Stop one simulator and start it again: same program, frame, home,
/// instance, system id and folder (its parameters are kept). The UI closes
/// its link first and opens it again after.
#[tauri::command]
pub async fn sitl_restart(state: State<'_, SitlState>, instance: u8) -> CmdResult<SitlInstance> {
    let old = {
        let mut run = state.running.lock().unwrap();
        let i = run
            .iter()
            .position(|r| r.proc.instance == instance)
            .ok_or_else(|| io_err("that simulator is not running"))?;
        let old = run.remove(i);
        state
            .restarts
            .lock()
            .unwrap()
            .begin(instance, old.proc.sysid);
        old
    };
    let Running {
        mut proc,
        version,
        channel,
        program,
        mut opts,
    } = old;
    let (sysid, work) = (proc.sysid, proc.dir.clone());
    proc.stop();
    drop(proc);
    opts.wipe = false;
    let r = tauri::async_runtime::spawn_blocking(move || {
        sitl::start(&program, &opts, instance, instance, sysid, &work).map(|proc| Running {
            proc,
            version,
            channel,
            program,
            opts,
        })
    })
    .await
    .map_err(io_err)
    .and_then(|r| r.map_err(fw_err));
    {
        let mut run = state.running.lock().unwrap();
        let stopped = state.restarts.lock().unwrap().finish(instance);
        if stopped {
            // Stop (or Stop all) was pressed meanwhile: dropping kills a
            // relaunched one, and a failed relaunch no longer matters.
            drop(r);
            return Err(crate::CmdError {
                code: "sitl_stopped".into(),
                detail: None,
            });
        }
        run.push(r?);
    }
    list(&state)
        .into_iter()
        .find(|i| i.instance == instance)
        .ok_or_else(|| io_err("the simulator stopped"))
}

fn safe(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn fw_err(e: mavcraft_firmware::Error) -> crate::CmdError {
    let code = match &e {
        mavcraft_firmware::Error::Unsupported(_) => "sitl_unsupported",
        mavcraft_firmware::Error::Download(_) => "sitl_download",
        mavcraft_firmware::Error::Wsl(_) => "sitl_wsl",
        _ => "sitl",
    };
    crate::CmdError {
        code: code.into(),
        detail: Some(e.to_string()),
    }
}

/// Stop one simulator, or all of them. The UI removes their links first.
#[tauri::command]
pub fn sitl_stop(state: State<'_, SitlState>, instance: Option<u8>) {
    let stopped: Vec<Running> = {
        let mut run = state.running.lock().unwrap();
        let (gone, keep) = std::mem::take(&mut *run)
            .into_iter()
            .partition(|r| instance.is_none_or(|i| r.proc.instance == i));
        *run = keep;
        state.restarts.lock().unwrap().stop(instance);
        gone
    };
    // Dropping kills them.
    drop(stopped);
}

/// The app is closing: no simulator outlives it.
pub fn shutdown(app: &AppHandle) {
    if let Some(s) = app.try_state::<SitlState>() {
        s.running.lock().unwrap().clear();
    }
}

/// Pick a SITL the user built (`build/sitl/bin/arducopter`).
#[tauri::command]
pub async fn sitl_pick_binary() -> Option<String> {
    crate::dialog::AsyncFileDialog::new()
        .pick_file()
        .await
        .map(|f| f.path().display().to_string())
}

/// The sysid and link of a simulator this app started and that still runs.
fn running_sim(state: &SitlState, instance: u8) -> CmdResult<(u8, String)> {
    let mut run = state.running.lock().unwrap();
    run.iter_mut()
        .find(|r| r.proc.instance == instance)
        .and_then(|r| r.proc.alive().then(|| (r.proc.sysid, r.proc.url())))
        .ok_or_else(|| io_err(format!("simulator {instance} is not running")))
}

/// Read simulator (`SIM_*`) parameters of a running instance: failures and
/// wind. Only ever a SITL this app started, on its own pinned link.
#[tauri::command]
pub async fn sitl_params_read(
    state: State<'_, SitlState>,
    app_state: State<'_, crate::AppState>,
    instance: u8,
    names: Vec<String>,
) -> CmdResult<Vec<mavcraft_core::fleet::SimParam>> {
    let (sysid, url) = running_sim(&state, instance)?;
    crate::blocking(&app_state.gcs, move |g| {
        g.sim_params_read(sysid, &url, &names)
    })
    .await
}

/// Write simulator (`SIM_*`) parameters of a running instance (inject a
/// failure, set the wind). Refused for anything but a SITL this app started.
#[tauri::command]
pub async fn sitl_params_write(
    state: State<'_, SitlState>,
    app_state: State<'_, crate::AppState>,
    instance: u8,
    values: Vec<(String, f64)>,
) -> CmdResult<Vec<mavcraft_core::fleet::SimParam>> {
    let (sysid, url) = running_sim(&state, instance)?;
    crate::blocking(&app_state.gcs, move |g| {
        g.sim_params_write(sysid, &url, &values)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::Restarts;

    #[test]
    fn a_restarting_simulator_keeps_its_instance_and_id() {
        let mut r = Restarts::default();
        r.begin(1, 3);
        assert_eq!(r.taken().collect::<Vec<_>>(), vec![(1, 3)]);
        assert!(!r.finish(1));
        assert_eq!(r.taken().count(), 0);
    }

    #[test]
    fn stop_during_a_restart_is_not_undone() {
        let mut r = Restarts::default();
        r.begin(0, 2);
        r.begin(1, 3);
        r.stop(Some(1));
        assert!(!r.finish(0));
        assert!(r.finish(1));

        r.begin(0, 2);
        r.stop(None);
        assert!(r.finish(0));
        // Not restarting: nothing to undo.
        assert!(!r.finish(4));
    }
}
