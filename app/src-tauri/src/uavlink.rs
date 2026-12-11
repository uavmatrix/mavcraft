//! UAVcast direct link: this computer's Connect ID, the state of every drone
//! link, and the drone's web dashboard in a window of its own.

use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::{io_err, CmdResult};
use mavcraft_core::uavlink::{self, UavlinkInfo};

/// Keep this computer's link identity with the app's data, so a drone's owner
/// approves it once.
pub fn init(app: &AppHandle) {
    if let Ok(dir) = app.path().app_data_dir() {
        uavlink::set_key_path(dir.join("link").join("client.key"));
    }
    // A dashboard window outlives nothing: once its drone link is closed, the
    // window goes too, so it never shows whatever later listens on that port.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let open: Vec<String> = uavlink::links().into_iter().map(|l| l.id).collect();
            for (label, w) in app.webview_windows() {
                let Some(prefix) = label.strip_prefix(WINDOW_PREFIX) else {
                    continue;
                };
                if !open.iter().any(|id| id.starts_with(prefix)) {
                    let _ = w.close();
                }
            }
        }
    });
}

const WINDOW_PREFIX: &str = "uavcast-";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    links: Vec<UavlinkInfo>,
}

/// The open drone links. Cheap: polled by the Connections drawer and top bar.
#[tauri::command]
pub fn uavlink_info() -> Info {
    Info {
        links: uavlink::links(),
    }
}

/// This computer's Connect ID. Creates the identity on first use, so it is
/// only asked for when the user opens the direct link section.
#[tauri::command]
pub async fn uavlink_my_id() -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(uavlink::my_id)
        .await
        .map_err(io_err)?
        .map_err(Into::into)
}

/// Open drone `id`'s UAVcast web dashboard, while the drone shares it with
/// this computer. Only the link's own loopback address can be opened.
///
/// Async: creating a window from a sync command deadlocks on Windows.
#[tauri::command]
pub async fn uavlink_open_dashboard(
    app: AppHandle,
    id: String,
    title: Option<String>,
) -> CmdResult<()> {
    let Some(url) = uavlink::links()
        .into_iter()
        .find(|l| l.id == id)
        .and_then(|l| l.dashboard_url)
    else {
        return Err(io_err(
            "the drone does not share its dashboard with this computer",
        ));
    };
    let url: url::Url = url.parse().map_err(io_err)?;
    let label = format!("{WINDOW_PREFIX}{}", &id[..id.len().min(16)]);
    if let Some(w) = app.get_webview_window(&label) {
        // A link opened again listens on a new port: leave the old, closed
        // tunnel. Otherwise keep the page the user is on.
        if w.url().map_or(true, |u| u.origin() != url.origin()) {
            w.navigate(url).map_err(io_err)?;
        }
        #[cfg(desktop)]
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    let builder = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(url))
        .title(title.unwrap_or_else(|| "UAVcast".into()))
        .inner_size(1280.0, 800.0)
        .min_inner_size(640.0, 480.0);
    isolated(&app, builder, &id)?.build().map_err(io_err)?;
    Ok(())
}

/// Give each drone's dashboard its own cookies and storage, so one drone's
/// page is never sent another drone's UAVcast session. Every tunnel is its own
/// origin already, but on macOS they all live on 127.0.0.1, and browsers share
/// cookies across ports of one host.
fn isolated<'a>(
    app: &AppHandle,
    builder: WebviewWindowBuilder<'a, tauri::Wry, AppHandle>,
    id: &str,
) -> CmdResult<WebviewWindowBuilder<'a, tauri::Wry, AppHandle>> {
    if cfg!(target_os = "macos") {
        // A non-persistent store of its own per window (works on every macOS
        // version; the per-profile store needs macOS 14). The UAVcast login
        // lasts while the window is open.
        Ok(builder.incognito(true))
    } else if cfg!(windows) {
        // A WebView2 profile per drone: the login is kept, apart per drone.
        Ok(builder.profile_identifier(profile_id(id)))
    } else {
        // WebKitGTK: a data directory per drone is a context of its own.
        let dir = app
            .path()
            .app_data_dir()
            .map_err(io_err)?
            .join("uavcast-dashboards")
            .join(&id[..id.len().min(32)]);
        Ok(builder.data_directory(dir))
    }
}

/// 16 bytes from a drone's Connect ID (64 hex characters).
fn profile_id(id: &str) -> [u8; 16] {
    let mut out = [0u8; 16];
    for (i, b) in out.iter_mut().enumerate() {
        *b = id
            .get(i * 2..i * 2 + 2)
            .and_then(|h| u8::from_str_radix(h, 16).ok())
            .unwrap_or(0);
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn profile_ids_differ_per_drone() {
        let a = super::profile_id(&"ab".repeat(32));
        assert_eq!(a, [0xab; 16]);
        assert_ne!(a, super::profile_id(&"cd".repeat(32)));
    }
}
