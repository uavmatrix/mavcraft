//! Web Mercator tile math and tile URL templates.

use serde::{Deserialize, Serialize};

/// A lat/lon box in degrees.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Bounds {
    pub north: f64,
    pub south: f64,
    pub east: f64,
    pub west: f64,
}

const MAX_LAT: f64 = 85.051_128_779_806_59;

pub fn lon_to_x(lon: f64, z: u8) -> u32 {
    let n = 1u64 << z;
    let x = ((lon + 180.0) / 360.0 * n as f64).floor();
    x.clamp(0.0, (n - 1) as f64) as u32
}

pub fn lat_to_y(lat: f64, z: u8) -> u32 {
    let n = 1u64 << z;
    let lat = lat.clamp(-MAX_LAT, MAX_LAT).to_radians();
    let y = ((1.0 - (lat.tan() + 1.0 / lat.cos()).ln() / std::f64::consts::PI) / 2.0 * n as f64)
        .floor();
    y.clamp(0.0, (n - 1) as f64) as u32
}

/// The inclusive tile range (x0, x1, y0, y1) that covers `b` at zoom `z`.
pub fn tile_range(b: &Bounds, z: u8) -> (u32, u32, u32, u32) {
    let (x0, x1) = (lon_to_x(b.west, z), lon_to_x(b.east, z));
    let (y0, y1) = (lat_to_y(b.north, z), lat_to_y(b.south, z));
    (x0.min(x1), x0.max(x1), y0.min(y1), y0.max(y1))
}

pub fn tiles_at(b: &Bounds, z: u8) -> u64 {
    let (x0, x1, y0, y1) = tile_range(b, z);
    (x1 - x0 + 1) as u64 * (y1 - y0 + 1) as u64
}

/// Bing-style quadkey, for templates that use `{q}`.
pub fn quadkey(z: u8, x: u32, y: u32) -> String {
    let mut s = String::with_capacity(z as usize);
    for i in (1..=z).rev() {
        let mask = 1 << (i - 1);
        let mut d = b'0';
        if x & mask != 0 {
            d += 1;
        }
        if y & mask != 0 {
            d += 2;
        }
        s.push(d as char);
    }
    s
}

/// Fill a tile URL template. Supports `{z}` or `{zoom}`, `{x}`, `{y}`, `{-y}`
/// (TMS row), `{q}` (quadkey) and `{s}` (subdomain a, b or c).
pub fn fill_template(t: &str, z: u8, x: u32, y: u32) -> String {
    let tms = (1u32 << z) - 1 - y;
    let sub = ["a", "b", "c"][((x + y) % 3) as usize];
    let mut out = t
        .replace("{zoom}", &z.to_string())
        .replace("{z}", &z.to_string())
        .replace("{x}", &x.to_string())
        .replace("{-y}", &tms.to_string())
        .replace("{y}", &y.to_string())
        .replace("{s}", sub);
    if out.contains("{q}") {
        out = out.replace("{q}", &quadkey(z, x, y));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oslo_tiles() {
        // Oslo at z10 is tile 542/297 on the OSM grid.
        assert_eq!(lon_to_x(10.75, 10), 542);
        assert_eq!(lat_to_y(59.91, 10), 297);
    }

    #[test]
    fn counts() {
        let b = Bounds {
            north: 59.92,
            south: 59.90,
            east: 10.76,
            west: 10.74,
        };
        assert_eq!(tiles_at(&b, 0), 1);
        assert!(tiles_at(&b, 16) >= 4);
        let world = Bounds {
            north: 85.0,
            south: -85.0,
            east: 179.99,
            west: -180.0,
        };
        assert_eq!(tiles_at(&world, 2), 16);
    }

    #[test]
    fn templates() {
        assert_eq!(
            fill_template("https://t/{z}/{x}/{y}.png", 3, 1, 2),
            "https://t/3/1/2.png"
        );
        assert_eq!(
            fill_template("https://t/{zoom}/{y}/{x}", 3, 1, 2),
            "https://t/3/2/1"
        );
        assert_eq!(fill_template("{-y}", 3, 1, 2), "5");
        assert_eq!(fill_template("{q}", 3, 3, 5), "213");
        assert_eq!(fill_template("{s}", 1, 0, 0), "a");
    }
}
