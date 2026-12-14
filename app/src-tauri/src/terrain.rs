//! Terrain for the vehicle: the core answers ArduPilot's terrain requests
//! with ground heights from the map tile store (cached, and offline sets).

use std::sync::Arc;

use mavcraft_core::terrain::{ElevationSource, Status};
use mavcraft_tiles::elevation::Elevation;
use tauri::{AppHandle, Manager, State};

use crate::maps::Maps;
use crate::AppState;

struct Tiles(Arc<Elevation>);

impl ElevationSource for Tiles {
    fn height(&self, lat: f64, lon: f64) -> Option<f64> {
        self.0.height(lat, lon)
    }
}

/// Serve terrain from the start; the UI turns it off if the user did.
/// Ground points from the video always use the tiles too, served or not.
pub fn setup(app: &AppHandle, gcs: &mavcraft_core::Gcs) {
    if let Some(maps) = app.try_state::<Maps>() {
        gcs.set_terrain_source(Some(Arc::new(Tiles(maps.elevation.clone()))));
        gcs.set_elevation_source(Some(Arc::new(Tiles(maps.elevation.clone()))));
    }
}

/// Answer the vehicles' terrain requests, or stop.
#[tauri::command]
pub fn terrain_serve(state: State<'_, AppState>, maps: State<'_, Maps>, on: bool) {
    let src: Option<mavcraft_core::terrain::Source> =
        on.then(|| Arc::new(Tiles(maps.elevation.clone())) as _);
    state.gcs.set_terrain_source(src);
}

#[tauri::command]
pub fn terrain_status(state: State<'_, AppState>) -> Status {
    state.gcs.terrain_status()
}
