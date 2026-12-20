//! A window whose web content process dies (a crash in the web engine, for
//! example in its video decoding, or the system killing it for memory) is
//! left blank and frozen: nothing in the page runs any more. This loads the
//! page again, so the window comes back by itself, as it does on macOS
//! (Tauri reloads there already).
//!
//! A page that dies again and again right after loading is not reloaded
//! forever: at most [`MAX_RELOADS`] in [`RELOAD_WINDOW`] per window.

#[cfg(any(target_os = "linux", windows, test))]
use std::time::{Duration, Instant};

/// Most reloads of one window within [`RELOAD_WINDOW`].
#[cfg(any(target_os = "linux", windows, test))]
pub const MAX_RELOADS: usize = 3;
#[cfg(any(target_os = "linux", windows, test))]
pub const RELOAD_WINDOW: Duration = Duration::from_secs(60);

/// The times a window was reloaded after its web process died.
/// (Only where [`watch`] does something: macOS reloads by itself.)
#[cfg(any(target_os = "linux", windows, test))]
#[derive(Default)]
pub struct Reloads(Vec<Instant>);

#[cfg(any(target_os = "linux", windows, test))]
impl Reloads {
    /// Whether to reload now; notes the reload if so.
    pub fn allow(&mut self, now: Instant) -> bool {
        self.0.retain(|t| now.duration_since(*t) < RELOAD_WINDOW);
        if self.0.len() >= MAX_RELOADS {
            return false;
        }
        self.0.push(now);
        true
    }
}

/// The plugin that watches every window's web process.
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("web-process-recovery")
        .on_webview_ready(|webview| watch(webview))
        .build()
}

#[cfg(target_os = "linux")]
fn watch<R: tauri::Runtime>(webview: tauri::Webview<R>) {
    let label = webview.label().to_string();
    let app = tauri::Manager::app_handle(&webview).clone();
    let _ = webview.with_webview(move |w| {
        use std::sync::Mutex;
        use webkit2gtk::{WebProcessTerminationReason, WebViewExt};
        let reloads = Mutex::new(Reloads::default());
        w.inner().connect_web_process_terminated(move |wv, reason| {
            if reason == WebProcessTerminationReason::TerminatedByApi {
                return;
            }
            // Its streams and recordings had only this page: stop them, reloaded or not.
            crate::page_gone(&app, &label);
            if reloads.lock().unwrap().allow(Instant::now()) {
                log::error!(
                    "window {label}: web process ended ({reason:?}), loading the page again"
                );
                wv.reload();
            } else {
                log::error!(
                    "window {label}: web process ended again ({reason:?}), not reloading any more"
                );
            }
        });
    });
}

#[cfg(windows)]
fn watch<R: tauri::Runtime>(webview: tauri::Webview<R>) {
    let label = webview.label().to_string();
    let app = tauri::Manager::app_handle(&webview).clone();
    let _ = webview.with_webview(move |w| {
        use std::sync::Mutex;
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2ProcessFailedEventArgs, COREWEBVIEW2_PROCESS_FAILED_KIND,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        };
        use webview2_com::ProcessFailedEventHandler;
        let reloads = Mutex::new(Reloads::default());
        unsafe {
            let Ok(core) = w.controller().CoreWebView2() else {
                return;
            };
            let handler = ProcessFailedEventHandler::create(Box::new(
                move |sender, args: Option<ICoreWebView2ProcessFailedEventArgs>| {
                    let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                    if let Some(a) = args {
                        a.ProcessFailedKind(&mut kind)?;
                    }
                    // Only the page's own process: the browser process ending
                    // needs a new webview, and a hang has the HUD window guard.
                    if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                        log::error!("window {label}: web process failed ({})", kind.0);
                        return Ok(());
                    }
                    // Its streams and recordings had only this page: stop them, reloaded or not.
                    crate::page_gone(&app, &label);
                    if reloads.lock().unwrap().allow(Instant::now()) {
                        log::error!("window {label}: web process ended, loading the page again");
                        if let Some(s) = sender {
                            s.Reload()?;
                        }
                    } else {
                        log::error!(
                            "window {label}: web process ended again, not reloading any more"
                        );
                    }
                    Ok(())
                },
            ));
            let mut token = Default::default();
            let _ = core.add_ProcessFailed(&handler, &mut token);
        }
    });
}

#[cfg(not(any(target_os = "linux", windows)))]
fn watch<R: tauri::Runtime>(_webview: tauri::Webview<R>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reloads_at_most_three_a_minute() {
        let t0 = Instant::now();
        let mut r = Reloads::default();
        assert!(r.allow(t0));
        assert!(r.allow(t0 + Duration::from_secs(1)));
        assert!(r.allow(t0 + Duration::from_secs(2)));
        assert!(!r.allow(t0 + Duration::from_secs(3)));
        // A minute after the first, one more.
        assert!(r.allow(t0 + RELOAD_WINDOW + Duration::from_millis(1)));
    }
}
