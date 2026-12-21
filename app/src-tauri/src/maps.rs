//! Map tiles for the UI: the `mvxtile://` protocol the map loads its tiles
//! from, cache limits, offline tile sets, packs and ground elevation lookups.
//!
//! Tiles go through Rust (not the webview's HTTP cache) so the app controls
//! the disk and memory budget, keeps tiles for offline flying, and identifies
//! itself to tile servers as their usage policies ask.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_tiles::{
    CacheStats, Coverage, LayerUrl, Progress, SetInfo, SetSpec, TileId, TileStore,
};
use serde::Serialize;
use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::{io_err, CmdResult};

pub struct Maps {
    store: Arc<TileStore>,
    /// Ground heights from the same store, for terrain sent to the vehicle.
    pub elevation: Arc<mavcraft_tiles::elevation::Elevation>,
    downloads: Mutex<HashMap<i64, Arc<AtomicBool>>>,
}

pub fn setup(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let dir = app.path().app_data_dir()?;
    let cfg = app.config();
    let ua = format!(
        "{}/{} (+https://uavmatrix.com)",
        cfg.product_name
            .as_deref()
            .unwrap_or("app")
            .replace(' ', ""),
        cfg.version.as_deref().unwrap_or("0")
    );
    let store = Arc::new(TileStore::open(&dir.join("maps").join("tiles.db"), &ua)?);
    app.manage(Maps {
        elevation: Arc::new(mavcraft_tiles::elevation::Elevation::new(store.clone())),
        store,
        downloads: Default::default(),
    });
    Ok(())
}

/// Serve `/<layer>/<z>/<x>/<y>` from the tile store.
pub fn protocol<R: Runtime>(
    app: &AppHandle<R>,
    req: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let Some(maps) = app.try_state::<Maps>() else {
        responder.respond(empty(StatusCode::SERVICE_UNAVAILABLE));
        return;
    };
    let store = maps.store.clone();
    let path = req.uri().path().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let resp = match parse(&path) {
            Some(id) => match store.tile(&id) {
                Some(t) => Response::builder()
                    .status(StatusCode::OK)
                    .header("Content-Type", &*t.ctype)
                    .header("Access-Control-Allow-Origin", "*")
                    // The store is the cache; don't let the webview keep a second copy on disk.
                    .header("Cache-Control", "no-store")
                    .body(t.data.to_vec())
                    .unwrap_or_else(|_| empty(StatusCode::INTERNAL_SERVER_ERROR)),
                None => empty(StatusCode::NOT_FOUND),
            },
            None => empty(StatusCode::BAD_REQUEST),
        };
        responder.respond(resp);
    });
}

fn empty(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .body(Vec::new())
        .unwrap()
}

fn parse(path: &str) -> Option<TileId> {
    let mut p = path.trim_start_matches('/').split('/');
    let layer = p.next()?.to_string();
    let z = p.next()?.parse().ok()?;
    let x = p.next()?.parse().ok()?;
    let y = p.next()?.split('.').next()?.parse().ok()?;
    if layer.is_empty() || z > 24 {
        return None;
    }
    Some(TileId { layer, z, x, y })
}

fn store(m: &State<'_, Maps>) -> Arc<TileStore> {
    m.store.clone()
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, mavcraft_tiles::Error> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(io_err)?
        .map_err(io_err)
}

#[tauri::command]
pub fn tiles_configure(maps: State<'_, Maps>, disk_mb: u64, mem_mb: u64) {
    let s = store(&maps);
    std::thread::spawn(move || s.set_limits(disk_mb, mem_mb));
}

#[tauri::command]
pub fn tiles_register(maps: State<'_, Maps>, layers: Vec<LayerUrl>) {
    maps.store.register(layers);
}

#[tauri::command]
pub async fn tiles_stats(maps: State<'_, Maps>) -> CmdResult<CacheStats> {
    let s = store(&maps);
    blocking(move || s.stats()).await
}

#[tauri::command]
pub async fn tiles_clear_cache(maps: State<'_, Maps>) -> CmdResult<()> {
    let s = store(&maps);
    blocking(move || s.clear_cache()).await
}

#[derive(Serialize)]
pub struct SetRow {
    #[serde(flatten)]
    info: SetInfo,
    downloading: bool,
}

#[tauri::command]
pub async fn tiles_sets(maps: State<'_, Maps>) -> CmdResult<Vec<SetRow>> {
    let s = store(&maps);
    let busy: Vec<i64> = maps.downloads.lock().unwrap().keys().copied().collect();
    let sets = blocking(move || s.sets()).await?;
    Ok(sets
        .into_iter()
        .map(|info| SetRow {
            downloading: busy.contains(&info.id),
            info,
        })
        .collect())
}

#[tauri::command]
pub fn tiles_count(spec: SetSpec) -> u64 {
    mavcraft_tiles::count(&spec)
}

/// How much of an area and zoom range the store already holds.
#[tauri::command]
pub async fn tiles_coverage(maps: State<'_, Maps>, spec: SetSpec) -> CmdResult<Coverage> {
    let s = store(&maps);
    blocking(move || s.coverage(&spec)).await
}

/// The tiles of one layer and zoom in a range that the store holds, as [x, y].
#[tauri::command]
pub async fn tiles_stored(
    maps: State<'_, Maps>,
    layer: String,
    z: u8,
    x0: u32,
    x1: u32,
    y0: u32,
    y1: u32,
) -> CmdResult<Vec<(u32, u32)>> {
    let s = store(&maps);
    blocking(move || s.stored_in(&layer, z, (x0, x1), (y0, y1))).await
}

/// Fetch tiles the store lacks in the background, at low priority (the
/// area around vehicles the map isn't showing, so jumping there is instant).
/// At most 400 tiles per call.
#[tauri::command]
pub fn tiles_warm(maps: State<'_, Maps>, tiles: Vec<TileId>) {
    maps.store.warm(tiles.into_iter().take(400).collect());
}

#[derive(Serialize)]
pub struct TilesStatus {
    /// Whether tile servers answer: false right after one could not be
    /// reached, null before any request.
    online: Option<bool>,
    /// Changes whenever tiles are stored or removed.
    rev: u64,
}

#[tauri::command]
pub fn tiles_status(maps: State<'_, Maps>) -> TilesStatus {
    TilesStatus {
        online: maps.store.network(),
        rev: maps.store.revision(),
    }
}

/// Create a set and start downloading it.
#[tauri::command]
pub async fn tiles_set_create(
    app: AppHandle,
    maps: State<'_, Maps>,
    spec: SetSpec,
) -> CmdResult<i64> {
    let s = store(&maps);
    let id = blocking(move || s.create_set(&spec)).await?;
    start_download(&app, &maps, id);
    Ok(id)
}

/// Rename a set or change its area or zoom range, then fetch what it lacks.
#[tauri::command]
pub async fn tiles_set_update(
    app: AppHandle,
    maps: State<'_, Maps>,
    id: i64,
    spec: SetSpec,
    download: bool,
) -> CmdResult<()> {
    let s = store(&maps);
    blocking(move || s.update_set(id, &spec)).await?;
    if download {
        start_download(&app, &maps, id);
    }
    Ok(())
}

/// Fetch the tiles a set is still missing.
#[tauri::command]
pub fn tiles_set_download(app: AppHandle, maps: State<'_, Maps>, id: i64) {
    start_download(&app, &maps, id);
}

#[tauri::command]
pub fn tiles_set_cancel(maps: State<'_, Maps>, id: i64) {
    if let Some(c) = maps.downloads.lock().unwrap().get(&id) {
        c.store(true, Ordering::Relaxed);
    }
}

#[tauri::command]
pub async fn tiles_set_delete(maps: State<'_, Maps>, id: i64) -> CmdResult<()> {
    tiles_set_cancel(maps.clone(), id);
    let s = store(&maps);
    blocking(move || s.delete_set(id)).await
}

fn start_download(app: &AppHandle, maps: &State<'_, Maps>, id: i64) {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut d = maps.downloads.lock().unwrap();
        if d.contains_key(&id) {
            return;
        }
        d.insert(id, cancel.clone());
    }
    let s = store(maps);
    let app = app.clone();
    std::thread::spawn(move || {
        let emit = |p: Progress| {
            let _ = app.emit("tiles-progress", p);
        };
        if let Err(e) = s.download_set(id, &cancel, &emit) {
            log::warn!("tile set {id}: {e}");
            emit(Progress {
                set_id: id,
                finished: true,
                ..Default::default()
            });
        }
        if let Some(m) = app.try_state::<Maps>() {
            m.downloads.lock().unwrap().remove(&id);
        }
    });
}

/// Export sets to a `.mvxtiles` pack. Returns the file written, or None if cancelled.
#[tauri::command]
pub async fn tiles_export(maps: State<'_, Maps>, ids: Vec<i64>) -> CmdResult<Option<String>> {
    let Some(f) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Tile pack", &["mvxtiles"])
        .set_file_name("map-tiles.mvxtiles")
        .save_file()
        .await
    else {
        return Ok(None);
    };
    let path: PathBuf = f.path().to_path_buf();
    let s = store(&maps);
    let p = path.clone();
    blocking(move || s.export(&ids, &p)).await?;
    Ok(Some(path.display().to_string()))
}

/// Import a `.mvxtiles` pack or an `.mbtiles` file. Returns the new set ids.
#[tauri::command]
pub async fn tiles_import(maps: State<'_, Maps>) -> CmdResult<Vec<i64>> {
    let Some(f) = crate::dialog::AsyncFileDialog::new()
        .add_filter("Map tiles", &["mvxtiles", "mbtiles"])
        .pick_file()
        .await
    else {
        return Ok(vec![]);
    };
    let path = f.path().to_path_buf();
    let s = store(&maps);
    blocking(move || s.import(&path)).await
}

/// Ground height from Kartverket's terrain model (Norway, about 1 m). None
/// where the model has no height (outside Norway, open sea); an error when the
/// service didn't answer, so the caller can ask again later.
#[tauri::command]
pub async fn elevation_kartverket(lat: f64, lon: f64) -> Result<Option<f64>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(5)))
            .build()
            .into();
        let url = format!(
            "https://ws.geonorge.no/hoydedata/v1/punkt?nord={lat}&ost={lon}&koordsys=4258&geojson=false"
        );
        let body = match agent.get(&url).call() {
            Ok(mut r) => r.body_mut().read_to_string().map_err(|e| e.to_string())?,
            // The service refuses the point itself; asking again won't help.
            Err(ureq::Error::StatusCode(400 | 404 | 422)) => return Ok(None),
            Err(e) => return Err(e.to_string()),
        };
        point_height(&body)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The height in a Kartverket answer for one point.
fn point_height(body: &str) -> Result<Option<f64>, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
    let points = v
        .get("punkter")
        .and_then(|p| p.as_array())
        .ok_or("no points in the answer")?;
    Ok(points.first().and_then(|p| p.get("z")?.as_f64()))
}

#[cfg(test)]
mod tests {
    use super::{parse, point_height};

    #[test]
    fn tells_no_height_from_no_answer() {
        assert_eq!(point_height(r#"{"punkter":[{"z":12.5}]}"#), Ok(Some(12.5)));
        assert_eq!(point_height(r#"{"punkter":[{"z":null}]}"#), Ok(None));
        // A login page of a captive portal, or an error message.
        assert!(point_height("<html></html>").is_err());
        assert!(point_height(r#"{"detail":"try later"}"#).is_err());
    }

    #[test]
    fn parses_tile_paths() {
        let t = parse("/osm/3/4/5").unwrap();
        assert_eq!((t.layer.as_str(), t.z, t.x, t.y), ("osm", 3, 4, 5));
        assert!(parse("/osm/3/4").is_none());
        assert!(parse("/osm/30/4/5").is_none());
    }
}
