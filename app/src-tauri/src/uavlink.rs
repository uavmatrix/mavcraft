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
}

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
#[tauri::command]
pub fn uavlink_open_dashboard(app: AppHandle, id: String, title: Option<String>) -> CmdResult<()> {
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
    let label = format!("uavcast-{}", &id[..id.len().min(16)]);
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    WebviewWindowBuilder::new(&app, label, WebviewUrl::External(url))
        .title(title.unwrap_or_else(|| "UAVcast".into()))
        .inner_size(1280.0, 800.0)
        .min_inner_size(640.0, 480.0)
        .build()
        .map_err(io_err)?;
    Ok(())
}
