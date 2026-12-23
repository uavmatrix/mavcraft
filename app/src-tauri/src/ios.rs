//! What the iPhone and iPad app does by itself: screen on, the edges to keep
//! clear, and picking up again after iOS froze it in the background.

use std::time::{Duration, SystemTime};

/// A ground station must not dim or lock while it is open. iOS only heeds
/// this while the app is in front.
pub fn keep_awake() {
    match objc2::MainThreadMarker::new() {
        Some(mtm) => objc2_ui_kit::UIApplication::sharedApplication(mtm).setIdleTimerDisabled(true),
        None => log::warn!("keep awake: not on the main thread"),
    }
}

/// The strips to keep clear at the top, right, bottom and left of the screen,
/// in points, as iOS has them now (lib/safeArea.ts).
#[tauri::command]
pub async fn safe_area(window: tauri::WebviewWindow) -> Result<[f64; 4], String> {
    use objc2_ui_kit::UIView;
    static LAST: std::sync::Mutex<Option<[f64; 6]>> = std::sync::Mutex::new(None);
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .with_webview(move |w| {
            // SAFETY: Tauri hands over its own WKWebView, a UIView, on the main thread.
            let view = unsafe { &*w.inner().cast::<UIView>() };
            let Some(window) = view.window() else { return };
            let (i, size) = (window.safeAreaInsets(), window.bounds().size);
            let _ = tx.send([i.top, i.right, i.bottom, i.left, size.width, size.height]);
        })
        .map_err(|e| e.to_string())?;
    let now = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(2)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "no window on the screen yet".to_string())?;
    if LAST.lock().unwrap().replace(now) != Some(now) {
        let [top, right, bottom, left, w, h] = now;
        log::info!("safe area: {top} {right} {bottom} {left} of {w} x {h}");
    }
    Ok([now[0], now[1], now[2], now[3]])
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
