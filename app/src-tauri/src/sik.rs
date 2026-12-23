//! SiK telemetry radio setup: open a command-mode session on a serial port
//! (pausing the MAVLink link on that port while it is open), read and write
//! both radios, live link reports and firmware update. The radio logic is
//! in `mavcraft_core::sik`; these commands hold the session and the port.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use mavcraft_core::gcs::RadioStatus;
use mavcraft_core::sik::at::Session;
use mavcraft_core::sik::flash::{self, FlashProgress, Image};
use mavcraft_core::sik::serial::SerialIo;
use mavcraft_core::sik::sim::SimPair;
use mavcraft_core::sik::write::{Changes, Step};
use mavcraft_core::sik::{band_limits_khz, LinkReport, Port, RadioInfo, Side, SikError, Spec};
use mavcraft_core::{Gcs, LinkConfig};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::{io_err, AppState, CmdError, CmdResult};

/// The pretend port that opens the simulated radio pair.
pub const DEMO_PORT: &str = "demo";

type Sess = Session<Box<dyn Port>>;

struct Open {
    session: Sess,
    port: String,
    /// The MAVLink link closed to free the port, reopened on close.
    paused: Option<String>,
}

#[derive(Default)]
pub struct SikState {
    open: Arc<Mutex<Option<Open>>>,
    cancel: Arc<Mutex<Option<Arc<AtomicBool>>>>,
    /// Kept so the demo radios remember their settings between opens.
    demo: Mutex<Option<SimPair>>,
}

impl From<SikError> for CmdError {
    fn from(e: SikError) -> Self {
        let v = serde_json::to_value(&e).unwrap_or_default();
        CmdError {
            code: format!(
                "sik.{}",
                v.get("code").and_then(|c| c.as_str()).unwrap_or("io")
            ),
            detail: v.get("detail").and_then(|d| d.as_str()).map(str::to_string),
        }
    }
}

/// What the page shows after opening or writing.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Radios {
    port: String,
    baud: u32,
    local: RadioInfo,
    remote: Option<RadioInfo>,
    /// A MAVLink link was paused to free the port.
    paused: Option<String>,
    /// What each register means, for the ones the core knows.
    specs: BTreeMap<String, Spec>,
    local_limits: Limits,
    remote_limits: Option<Limits>,
}

/// Board limits for the editors (the core checks them again on write).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    max_tx_power: i64,
    /// Allowed frequency range in kHz for the radio's band.
    freq_khz: Option<(i64, i64)>,
}

fn limits(i: &RadioInfo) -> Limits {
    Limits {
        max_tx_power: i.max_tx_power(),
        freq_khz: i.band_mhz().and_then(band_limits_khz),
    }
}

impl Radios {
    fn new(
        port: String,
        baud: u32,
        local: RadioInfo,
        remote: Option<RadioInfo>,
        paused: Option<String>,
    ) -> Self {
        // Where both have a register, the ground radio's.
        let specs = remote
            .iter()
            .chain([&local])
            .flat_map(|i| i.registers.iter().map(move |r| (i, &r.name)))
            .filter_map(|(i, n)| i.spec(n).map(|s| (n.clone(), s)))
            .collect();
        Radios {
            port,
            baud,
            local_limits: limits(&local),
            remote_limits: remote.as_ref().map(limits),
            local,
            remote,
            paused,
            specs,
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SikEvent {
    Step { step: Step },
    Flash { progress: FlashProgress },
}

fn emit(app: &AppHandle, e: SikEvent) {
    let _ = app.emit("sik", e);
}

fn read_both(o: &mut Open) -> Result<Radios, SikError> {
    let local = o.session.info(Side::Local)?;
    let remote = if o.session.remote_present() {
        Some(o.session.info(Side::Remote)?)
    } else {
        None
    };
    Ok(Radios::new(
        o.port.clone(),
        o.session.port().baud(),
        local,
        remote,
        o.paused.clone(),
    ))
}

/// Reopen a paused MAVLink link next to any others.
fn resume(g: &Gcs, url: Option<String>) {
    let Some(url) = url else { return };
    let Ok(cfg) = LinkConfig::parse(&url) else {
        return;
    };
    // The radio may still be rebooting; try for a few seconds.
    for _ in 0..10 {
        if g.link_urls().contains(&url) || g.add_link(&cfg).is_ok() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    log::warn!("could not reopen {url} after radio setup");
}

/// Open the radio on `port` (or the demo radios). A MAVLink link on that
/// port is closed first and reopened by `sik_close`.
#[tauri::command]
pub async fn sik_open(
    app_state: State<'_, AppState>,
    state: State<'_, SikState>,
    port: String,
    baud: u32,
) -> CmdResult<Radios> {
    let g = app_state.gcs.clone();
    let slot = state.open.clone();
    let demo = (port == DEMO_PORT).then(|| {
        state
            .demo
            .lock()
            .unwrap()
            .get_or_insert_with(SimPair::new)
            .clone()
    });
    let cancel = state.cancel.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<Radios> {
        // Close a session left open.
        if let Some(mut old) = slot.lock().unwrap().take() {
            let _ = old.session.exit();
            resume(&g, old.paused.take());
        }
        let paused = if demo.is_some() {
            None
        } else {
            let prefix = format!("serial:{port}:");
            let url = g.link_urls().into_iter().find(|u| u.starts_with(&prefix));
            if let Some(u) = &url {
                g.remove_link(u)?;
                // Let the OS release the port.
                std::thread::sleep(std::time::Duration::from_millis(300));
            }
            url
        };
        let io: Box<dyn Port> = match &demo {
            Some(pair) => Box::new(pair.port(baud)),
            None => match SerialIo::open(&port, baud) {
                Ok(p) => Box::new(p),
                Err(e) => {
                    resume(&g, paused);
                    return Err(io_err(e));
                }
            },
        };
        let mut session = Session::new(io);
        *cancel.lock().unwrap() = Some(session.cancel_flag());
        if let Err(e) = session.enter_any_baud() {
            drop(session);
            resume(&g, paused);
            return Err(e.into());
        }
        let mut open = Open {
            session,
            port,
            paused,
        };
        let radios = read_both(&mut open);
        match radios {
            Ok(r) => {
                *slot.lock().unwrap() = Some(open);
                Ok(r)
            }
            Err(e) => {
                let _ = open.session.exit();
                drop(open.session);
                resume(&g, open.paused);
                Err(e.into())
            }
        }
    })
    .await
    .map_err(io_err)?
}

/// Read both radios again.
#[tauri::command]
pub async fn sik_read(state: State<'_, SikState>) -> CmdResult<Radios> {
    let slot = state.open.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut g = slot.lock().unwrap();
        let o = g.as_mut().ok_or(SikError::NoRadio)?;
        if !o.session.in_command_mode() {
            o.session.enter()?;
        }
        Ok(read_both(o)?)
    })
    .await
    .map_err(io_err)?
}

/// `ATI7` while the session is idle; `None` while it is busy writing.
#[tauri::command]
pub async fn sik_report(state: State<'_, SikState>) -> CmdResult<Option<LinkReport>> {
    let slot = state.open.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(mut g) = slot.try_lock() else {
            return Ok(None);
        };
        let Some(o) = g.as_mut() else { return Ok(None) };
        if !o.session.in_command_mode() {
            return Ok(None);
        }
        Ok(o.session.link_report()?)
    })
    .await
    .map_err(io_err)?
}

/// Write to both radios safely (see `mavcraft_core::sik::write`).
#[tauri::command]
pub async fn sik_write(
    app: AppHandle,
    state: State<'_, SikState>,
    changes: Changes,
) -> CmdResult<Radios> {
    let slot = state.open.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut g = slot.lock().unwrap();
        let o = g.as_mut().ok_or(SikError::NoRadio)?;
        o.session.cancel_flag().store(false, Ordering::SeqCst);
        if !o.session.in_command_mode() {
            o.session.enter()?;
        }
        let out = o
            .session
            .write(&changes, |step| emit(&app, SikEvent::Step { step }))?;
        Ok(Radios::new(
            o.port.clone(),
            o.session.port().baud(),
            out.local,
            out.remote,
            o.paused.clone(),
        ))
    })
    .await
    .map_err(io_err)?
}

/// Update the ground radio's firmware: from `file` (.ihx), or the stable
/// release for its board. Returns the radios read afterwards.
#[tauri::command]
pub async fn sik_flash(
    app: AppHandle,
    state: State<'_, SikState>,
    file: Option<String>,
) -> CmdResult<Radios> {
    let slot = state.open.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut g = slot.lock().unwrap();
        let o = g.as_mut().ok_or(SikError::NoRadio)?;
        o.session.cancel_flag().store(false, Ordering::SeqCst);
        if !o.session.in_command_mode() {
            o.session.enter()?;
        }
        let img = match &file {
            Some(f) => {
                let text = std::fs::read_to_string(f).map_err(io_err)?;
                Image::parse_ihx(&text)?
            }
            None if o.port == DEMO_PORT => demo_image(),
            None => {
                let board = o.session.info(Side::Local)?.board;
                let url = board
                    .and_then(flash::firmware_url)
                    .ok_or_else(|| SikError::Firmware("unsupported board".into()))?;
                flash::download(&url)?
            }
        };
        o.session
            .flash(&img, |progress| emit(&app, SikEvent::Flash { progress }))?;
        o.session.enter()?;
        Ok(read_both(o)?)
    })
    .await
    .map_err(io_err)?
}

/// A small image for the demo radios (they don't run code).
fn demo_image() -> Image {
    let mut img = Image::default();
    img.runs
        .insert(0x400, (0..4096u32).map(|i| (i * 31 % 251) as u8).collect());
    img
}

/// Pick a local .ihx file.
#[tauri::command]
pub async fn sik_pick_file() -> CmdResult<Option<String>> {
    let f = crate::dialog::AsyncFileDialog::new()
        .add_filter("SiK firmware", &["ihx", "hex"])
        .pick_file()
        .await;
    Ok(f.map(|f| f.path().to_string_lossy().to_string()))
}

/// Stop a write before the radios reboot, or a firmware update before erasing.
#[tauri::command]
pub fn sik_cancel(state: State<'_, SikState>) {
    if let Some(c) = state.cancel.lock().unwrap().as_ref() {
        c.store(true, Ordering::SeqCst);
    }
}

/// Leave command mode, free the port and reopen the paused MAVLink link.
#[tauri::command]
pub async fn sik_close(
    app_state: State<'_, AppState>,
    state: State<'_, SikState>,
) -> CmdResult<()> {
    let g = app_state.gcs.clone();
    let slot = state.open.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let open = slot.lock().unwrap().take();
        if let Some(mut o) = open {
            let _ = o.session.exit();
            drop(o.session);
            resume(&g, o.paused);
        }
    })
    .await
    .map_err(io_err)
}

/// RADIO_STATUS per link, for the live view while flying.
#[tauri::command]
pub fn radio_status(app_state: State<'_, AppState>) -> Vec<RadioStatus> {
    app_state.gcs.radio_status()
}
