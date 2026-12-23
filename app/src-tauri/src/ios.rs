//! What the iPhone and iPad app does by itself: screen on, and picking up
//! again after iOS froze it in the background.

use std::time::{Duration, SystemTime};

/// A ground station must not dim or lock while it is open. iOS only heeds
/// this while the app is in front.
pub fn keep_awake() {
    match objc2::MainThreadMarker::new() {
        Some(mtm) => objc2_ui_kit::UIApplication::sharedApplication(mtm).setIdleTimerDisabled(true),
        None => log::warn!("keep awake: not on the main thread"),
    }
}

/// iOS freezes an app a few seconds after it leaves the screen and may take
/// its sockets away. A second that took much longer means we were frozen:
/// reopen the links and have the UI start its videos again. (`Instant` stands
/// still while the device sleeps, so this reads the wall clock.)
pub fn watch_resume(app: tauri::AppHandle, gcs: mavcraft_core::Gcs) {
    use tauri::Emitter;
    const TICK: Duration = Duration::from_secs(1);
    const FROZEN: Duration = Duration::from_secs(5);
    crate::diag::supervised("resume-watch", move || loop {
        let before = SystemTime::now();
        std::thread::sleep(TICK);
        let away = before.elapsed().unwrap_or_default();
        if away > TICK + FROZEN {
            log::info!("back after {} s in the background", away.as_secs());
            gcs.resumed();
            let _ = app.emit("app-resumed", ());
        }
    });
}
