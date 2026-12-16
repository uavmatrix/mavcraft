//! Ground heights from Terrain Tiles (terrarium PNGs) through the tile store,
//! so they share the browsing cache and the offline sets the map uses. The
//! UI reads the same layer key, zoom and encoding (`app/src/lib/maps.ts`).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::{LayerUrl, TileId, TileStore};

/// Cache key and source of the elevation layer.
pub const LAYER: &str = "elev-terrarium";
pub const URL: &str = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
/// About 30 m per pixel at the equator; the zoom offline sets download.
pub const ZOOM: u8 = 12;

/// Decoded tiles kept (256 x 256 floats each, 256 KB).
const KEEP: usize = 32;
/// After a tile could not be had, wait this long before trying it again.
const RETRY: Duration = Duration::from_secs(20);

/// Height in metres from a terrarium pixel.
pub fn terrarium(r: u8, g: u8, b: u8) -> f32 {
    r as f32 * 256.0 + g as f32 + b as f32 / 256.0 - 32768.0
}

/// Heights of a terrarium PNG, row by row, and its width.
pub fn decode(png_bytes: &[u8]) -> Option<(Vec<f32>, usize)> {
    let mut dec = png::Decoder::new(std::io::Cursor::new(png_bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    let (w, h) = (info.width as usize, info.height as usize);
    let step = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        _ => return None,
    };
    if w == 0 || w != h || buf.len() < w * h * step {
        return None;
    }
    let px = buf[..w * h * step]
        .chunks_exact(step)
        .map(|p| terrarium(p[0], p[1], p[2]))
        .collect();
    Some((px, w))
}

type Tile = Option<Arc<(Vec<f32>, usize)>>;

#[derive(Default)]
struct Cache {
    tiles: HashMap<(u32, u32), (Instant, Tile)>,
    order: VecDeque<(u32, u32)>,
}

/// Ground heights for anything that needs them off the UI thread (terrain
/// for the vehicle). Lookups may download a tile and block.
pub struct Elevation {
    store: Arc<TileStore>,
    cache: Mutex<Cache>,
}

impl Elevation {
    pub fn new(store: Arc<TileStore>) -> Self {
        store.register(vec![LayerUrl {
            key: LAYER.into(),
            url: Some(URL.into()),
        }]);
        Elevation {
            store,
            cache: Default::default(),
        }
    }

    fn tile(&self, x: u32, y: u32) -> Tile {
        if let Some((t, d)) = self.cache.lock().unwrap().tiles.get(&(x, y)) {
            if d.is_some() || t.elapsed() < RETRY {
                return d.clone();
            }
        }
        let id = TileId {
            layer: LAYER.into(),
            z: ZOOM,
            x,
            y,
        };
        let d = self
            .store
            .tile(&id)
            .and_then(|t| decode(&t.data))
            .map(Arc::new);
        let mut c = self.cache.lock().unwrap();
        if c.tiles
            .insert((x, y), (Instant::now(), d.clone()))
            .is_none()
        {
            c.order.push_back((x, y));
        }
        while c.order.len() > KEEP {
            if let Some(k) = c.order.pop_front() {
                c.tiles.remove(&k);
            }
        }
        d
    }

    /// Ground height in metres above sea level, bilinear between pixels.
    pub fn height(&self, lat: f64, lon: f64) -> Option<f64> {
        let (fx, fy) = tile_xy(lat, lon, ZOOM)?;
        let (tx, ty) = (fx.floor() as u32, fy.floor() as u32);
        let d = self.tile(tx, ty)?;
        Some(sample(&d.0, d.1, fx - tx as f64, fy - ty as f64))
    }
}

/// Fractional tile coordinates (Web Mercator) at zoom `z`.
pub fn tile_xy(lat: f64, lon: f64, z: u8) -> Option<(f64, f64)> {
    let n = (1u64 << z) as f64;
    let r = lat.to_radians();
    let fx = (lon + 180.0) / 360.0 * n;
    let fy = (1.0 - (r.tan() + 1.0 / r.cos()).ln() / std::f64::consts::PI) / 2.0 * n;
    (fy.is_finite() && fy >= 0.0 && fy < n && (0.0..n).contains(&fx)).then_some((fx, fy))
}

/// Bilinear sample at a position within a tile (0..1, 0..1), pixel centres.
pub fn sample(d: &[f32], size: usize, u: f64, v: f64) -> f64 {
    let max = size as f64 - 1.001;
    let px = (u * size as f64 - 0.5).clamp(0.0, max);
    let py = (v * size as f64 - 0.5).clamp(0.0, max);
    let (x0, y0) = (px.floor() as usize, py.floor() as usize);
    let (ax, ay) = (px - x0 as f64, py - y0 as f64);
    let at = |x: usize, y: usize| d[y * size + x] as f64;
    at(x0, y0) * (1.0 - ax) * (1.0 - ay)
        + at(x0 + 1, y0) * ax * (1.0 - ay)
        + at(x0, y0 + 1) * (1.0 - ax) * ay
        + at(x0 + 1, y0 + 1) * ax * ay
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png_of(size: u32, h: impl Fn(u32, u32) -> f32) -> Vec<u8> {
        let mut out = Vec::new();
        let mut e = png::Encoder::new(&mut out, size, size);
        e.set_color(png::ColorType::Rgb);
        e.set_depth(png::BitDepth::Eight);
        let mut w = e.write_header().unwrap();
        let mut px = Vec::new();
        for y in 0..size {
            for x in 0..size {
                let v = h(x, y) + 32768.0;
                px.extend([
                    (v / 256.0).floor() as u8,
                    (v % 256.0).floor() as u8,
                    ((v.fract()) * 256.0) as u8,
                ]);
            }
        }
        w.write_image_data(&px).unwrap();
        drop(w);
        out
    }

    #[test]
    fn decodes_terrarium() {
        assert_eq!(terrarium(128, 0, 0), 0.0);
        assert_eq!(terrarium(130, 72, 128), 584.5);
        let (d, s) = decode(&png_of(4, |x, y| (x * 10 + y) as f32)).unwrap();
        assert_eq!(s, 4);
        assert_eq!(d[0], 0.0);
        assert_eq!(d[4 * 2 + 3], 32.0);
    }

    #[test]
    fn samples_between_pixels() {
        let (d, s) = decode(&png_of(4, |x, _| (x * 10) as f32)).unwrap();
        // Pixel centres at 0.125, 0.375...: halfway between columns 1 and 2.
        assert!((sample(&d, s, 0.5, 0.5) - 15.0).abs() < 1e-6);
        assert!((sample(&d, s, 0.0, 0.0) - 0.0).abs() < 1e-6);
    }

    #[test]
    fn tile_coordinates() {
        let (fx, fy) = tile_xy(0.0, 0.0, 1).unwrap();
        assert!((fx - 1.0).abs() < 1e-9 && (fy - 1.0).abs() < 1e-9);
        assert!(tile_xy(89.9, 0.0, 12).is_none());
        // Canberra at zoom 12.
        let (fx, fy) = tile_xy(-35.363261, 149.165230, 12).unwrap();
        assert_eq!((fx as u32, fy as u32), (3745, 2478));
    }

    /// Downloads a real tile: `cargo test -p mavcraft-tiles -- --ignored live`.
    #[test]
    #[ignore]
    fn live_terrain_tiles() {
        let dir = std::env::temp_dir().join(format!("mavcraft-elev-{}", std::process::id()));
        let store = Arc::new(TileStore::open(&dir.join("t.db"), "mavcraft-test").unwrap());
        let e = Elevation::new(store);
        // ArduPilot's SITL home field near Canberra is at about 584 m.
        let h = e.height(-35.363261, 149.165230).unwrap();
        assert!((h - 584.0).abs() < 15.0, "{h}");
        // Open sea: a depth below 0.
        assert!(e.height(-36.0, 152.0).unwrap() < 0.0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
