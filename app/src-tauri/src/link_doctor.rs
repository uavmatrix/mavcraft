//! Tools › Link Doctor: run `mavcraft_core::link_doctor` on a port or address,
//! with progress events (`link-doctor`) and Cancel. A port MavCraft holds is
//! only tested when asked to (`pause`): that link is closed for the test and
//! reopened after it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::link_doctor::{self, Options, Report, Target};
use mavcraft_core::{Gcs, LinkConfig, LinkHold};
use tauri::{AppHandle, Emitter, State};

use crate::{io_err, AppState, CmdResult};

#[derive(Default)]
pub struct DoctorState {
    cancel: Mutex<Option<Arc<AtomicBool>>>,
    /// Held for a whole check, link closed and reopened included, so two
    /// windows never probe at once: a new check cancels the old one and
    /// waits for it to give the port back.
    busy: Arc<Mutex<()>>,
}

/// Reopen a link closed for the test, next to any others, pinned and
/// marked as before (a built-in simulator's link).
fn reopen(g: &Gcs, hold: &LinkHold) {
    let url = &hold.url;
    let Ok(cfg) = LinkConfig::parse(url) else {
        return;
    };
    for _ in 0..6 {
        if g.reopen_held(&cfg, hold).is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    log::warn!(target: "mavcraft::link", "link doctor could not reopen {url}");
}

#[tauri::command]
pub async fn doctor_run(
    app: AppHandle,
    app_state: State<'_, AppState>,
    state: State<'_, DoctorState>,
    target: Target,
    pause: bool,
) -> CmdResult<Report> {
    let g = app_state.gcs.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(old) = state.cancel.lock().unwrap().replace(cancel.clone()) {
        old.store(true, Ordering::Relaxed);
    }
    let busy = state.busy.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _turn = busy.lock().unwrap_or_else(|e| e.into_inner());
        if cancel.load(Ordering::Relaxed) {
            // A newer check started while this one waited.
            return Report {
                cancelled: true,
                ..Report::new(&target)
            };
        }
        // A link waiting to be reopened (a USB autopilot unplugged) holds no
        // port: test next to it and leave it reopening. Closing it would
        // stop the reopening for good if the test can't give it back.
        let held = g
            .link_urls()
            .into_iter()
            .find(|u| target.held_by(u) && g.link_is_open(u));
        if let (Some(url), false) = (&held, pause) {
            return Report::held(&target, url);
        }
        let held = held.map(|u| g.link_hold(&u));
        if let Some(h) = &held {
            log::info!(target: "mavcraft::link", "link doctor closes {} for its test", h.url);
            let _ = g.remove_link(&h.url);
            // Let the OS release the port.
            std::thread::sleep(Duration::from_millis(300));
        }
        let opt = Options {
            cancel,
            ..Default::default()
        };
        let report = link_doctor::run(&target, &opt, &mut |p| {
            let _ = app.emit("link-doctor", p);
        });
        log::info!(
            target: "mavcraft::link",
            "link doctor {:?}: {}",
            target,
            report
                .findings
                .iter()
                .map(|f| f.code.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        );
        if let Some(h) = held {
            reopen(&g, &h);
        }
        report
    })
    .await
    .map_err(io_err)
}

#[tauri::command]
pub fn doctor_cancel(state: State<'_, DoctorState>) {
    if let Some(c) = state.cancel.lock().unwrap().as_ref() {
        c.store(true, Ordering::Relaxed);
    }
}
