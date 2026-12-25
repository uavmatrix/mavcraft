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

/// The smallest window the tablet layout works in, in points.
const MIN_WINDOW: objc2_core_foundation::CGSize = objc2_core_foundation::CGSize {
    width: 800.0,
    height: 600.0,
};

/// Gives the page the whole screen, from the first moment. By itself iOS keeps
/// the strips of `safe_area` out of the page until it has read the page's
/// `viewport-fit=cover`, and before iOS 26 a phone held upright at the start
/// could lose a quarter of the height for good. On an iPad with iPadOS 27 the
/// app can be in a window; it asks for one that is no smaller than its layout.
pub fn fill_screen(app: &tauri::AppHandle) {
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2_ui_kit::{UIScrollView, UIScrollViewContentInsetAdjustmentBehavior, UIView};
    use tauri::Manager;
    let Some(main) = app.get_webview_window("main") else {
        return log::warn!("fill screen: no window yet");
    };
    let done = main.with_webview(|w| {
        // SAFETY: Tauri hands over its own WKWebView, a UIView, on the main
        // thread, and `scrollView` is a WKWebView's documented property.
        let scroll: Retained<UIScrollView> =
            unsafe { msg_send![&*w.inner().cast::<UIView>(), scrollView] };
        scroll.setContentInsetAdjustmentBehavior(UIScrollViewContentInsetAdjustmentBehavior::Never);
        // None on an iPhone.
        let window = unsafe { &*w.inner().cast::<UIView>() }.window();
        if let Some(limits) = window
            .and_then(|w| w.windowScene())
            .and_then(|s| s.sizeRestrictions())
        {
            limits.setMinimumSize(MIN_WINDOW);
        }
    });
    if let Err(e) = done {
        log::warn!("fill screen: {e}");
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
