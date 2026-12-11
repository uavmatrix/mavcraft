//! On-disk airport and airspace data, and the map's area queries.
//!
//! Layout under the store's folder:
//! - `airports.json`: the OurAirports list, as parsed.
//! - `openaip/<lat>_<lon>.json`: openAIP airspace for one 2°×2° cell, with
//!   when it was fetched. Cells are fetched as the map shows them and are
//!   kept for offline use; older than [`MAX_AGE_S`] they are fetched again
//!   when online.
//! - `openair/<name>.json`: an imported OpenAir file, as parsed.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};

use super::{bbox_overlap, openaip, openair, ourairports, Airport, Airspace};

/// Cell size in degrees.
pub const CELL: f64 = 2.0;
/// One AIRAC cycle: airspace changes every 28 days.
pub const MAX_AGE_S: u64 = 28 * 24 * 3600;
/// Pages fetched for one cell at most (1000 items each).
const MAX_PAGES: u32 = 20;

pub type CellKey = (i32, i32);

#[derive(Serialize, Deserialize)]
struct Cell {
    fetched: u64,
    items: Vec<Airspace>,
}

#[derive(Serialize, Deserialize)]
struct Airports {
    updated: u64,
    airports: Vec<Airport>,
}

#[derive(Serialize, Deserialize)]
struct Imported {
    name: String,
    items: Vec<Airspace>,
}

/// What the store holds, for the settings drawer.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Status {
    pub airports: usize,
    /// Unix seconds of the last airport download.
    pub airports_updated: Option<u64>,
    /// openAIP cells kept, and the airspace in them.
    pub cells: usize,
    pub openaip_airspace: usize,
    pub imported: Vec<ImportedInfo>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ImportedInfo {
    pub name: String,
    pub count: usize,
}

#[derive(Default)]
struct Inner {
    airports: Vec<Airport>,
    airports_updated: Option<u64>,
    cells: HashMap<CellKey, Cell>,
    imported: Vec<Imported>,
}

pub struct AirspaceDb {
    dir: PathBuf,
    inner: RwLock<Inner>,
}

fn read_json<T: for<'de> Deserialize<'de>>(p: &Path) -> Option<T> {
    serde_json::from_slice(&fs::read(p).ok()?).ok()
}

fn write_json<T: Serialize>(p: &Path, v: &T) -> std::io::Result<()> {
    if let Some(d) = p.parent() {
        fs::create_dir_all(d)?;
    }
    let tmp = p.with_extension("tmp");
    fs::write(&tmp, serde_json::to_vec(v)?)?;
    fs::rename(tmp, p)
}

/// A file name that is safe on every OS, from what the user's file was called.
fn safe_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || "-_. ".contains(c) {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect();
    let s = s.trim().trim_matches('.').to_string();
    if s.is_empty() {
        "airspace".into()
    } else {
        s
    }
}

pub fn cell_of(lat: f64, lon: f64) -> CellKey {
    ((lat / CELL).floor() as i32, (lon / CELL).floor() as i32)
}

pub fn cell_bbox(k: CellKey) -> [f64; 4] {
    let (s, w) = (k.0 as f64 * CELL, k.1 as f64 * CELL);
    [s, w, s + CELL, w + CELL]
}

/// The cells under `[s, w, n, e]`, nearest the middle first, at most `max`.
pub fn cells_for(b: &[f64; 4], max: usize) -> Vec<CellKey> {
    let s = b[0].clamp(-89.999, 89.999);
    let n = b[2].clamp(-89.999, 89.999);
    let w = b[1].clamp(-179.999, 179.999);
    let e = b[3].clamp(-179.999, 179.999);
    let (a, z) = (cell_of(s, w), cell_of(n, e));
    let mid = cell_of((s + n) / 2.0, (w + e) / 2.0);
    let mut out = Vec::new();
    for la in a.0..=z.0 {
        for lo in a.1..=z.1 {
            out.push((la, lo));
        }
    }
    out.sort_by_key(|k| (k.0 - mid.0).abs().max((k.1 - mid.1).abs()));
    out.truncate(max);
    out
}

impl AirspaceDb {
    /// Open the store in `dir`, loading what is saved there.
    pub fn open(dir: &Path) -> Self {
        let mut inner = Inner::default();
        if let Some(a) = read_json::<Airports>(&dir.join("airports.json")) {
            inner.airports = a.airports;
            inner.airports_updated = Some(a.updated);
        }
        if let Ok(rd) = fs::read_dir(dir.join("openaip")) {
            for e in rd.flatten() {
                let p = e.path();
                let Some(stem) = p.file_stem().and_then(|s| s.to_str()) else {
                    continue;
                };
                let Some((la, lo)) = stem.split_once('_') else {
                    continue;
                };
                let (Ok(la), Ok(lo)) = (la.parse(), lo.parse()) else {
                    continue;
                };
                if let Some(c) = read_json::<Cell>(&p) {
                    inner.cells.insert((la, lo), c);
                }
            }
        }
        if let Ok(rd) = fs::read_dir(dir.join("openair")) {
            let mut files: Vec<_> = rd.flatten().map(|e| e.path()).collect();
            files.sort();
            for p in files {
                if let Some(i) = read_json::<Imported>(&p) {
                    inner.imported.push(i);
                }
            }
        }
        AirspaceDb {
            dir: dir.to_path_buf(),
            inner: RwLock::new(inner),
        }
    }

    pub fn status(&self) -> Status {
        let g = self.inner.read().unwrap();
        Status {
            airports: g.airports.len(),
            airports_updated: g.airports_updated,
            cells: g.cells.len(),
            openaip_airspace: g.cells.values().map(|c| c.items.len()).sum(),
            imported: g
                .imported
                .iter()
                .map(|i| ImportedInfo {
                    name: i.name.clone(),
                    count: i.items.len(),
                })
                .collect(),
        }
    }

    /// Replace the airport list from an OurAirports CSV. Returns how many.
    pub fn set_airports_csv(&self, csv: &str, now: u64) -> Result<usize, String> {
        let airports = ourairports::parse(csv)?;
        let n = airports.len();
        let file = Airports {
            updated: now,
            airports,
        };
        write_json(&self.dir.join("airports.json"), &file).map_err(|e| e.to_string())?;
        let mut g = self.inner.write().unwrap();
        g.airports = file.airports;
        g.airports_updated = Some(now);
        Ok(n)
    }

    /// Import an OpenAir file, replacing one of the same name. Returns the
    /// airspace read and the records skipped.
    pub fn import_openair(&self, name: &str, text: &str) -> Result<(usize, usize), String> {
        let name = safe_name(name);
        let (items, skipped) = openair::parse(text, &name);
        if items.is_empty() {
            return Err("no airspace in the file".into());
        }
        let n = items.len();
        let rec = Imported { name, items };
        write_json(
            &self.dir.join("openair").join(format!("{}.json", rec.name)),
            &rec,
        )
        .map_err(|e| e.to_string())?;
        let mut g = self.inner.write().unwrap();
        g.imported.retain(|i| i.name != rec.name);
        g.imported.push(rec);
        Ok((n, skipped))
    }

    pub fn remove_import(&self, name: &str) {
        let name = safe_name(name);
        let _ = fs::remove_file(self.dir.join("openair").join(format!("{name}.json")));
        self.inner
            .write()
            .unwrap()
            .imported
            .retain(|i| i.name != name);
    }

    /// Forget every openAIP cell (they are fetched again when shown).
    pub fn clear_openaip(&self) {
        let _ = fs::remove_dir_all(self.dir.join("openaip"));
        self.inner.write().unwrap().cells.clear();
    }

    /// Cells under `bbox` that are missing or older than [`MAX_AGE_S`].
    pub fn stale_cells(&self, bbox: &[f64; 4], now: u64, max: usize) -> Vec<CellKey> {
        let g = self.inner.read().unwrap();
        cells_for(bbox, max)
            .into_iter()
            .filter(|k| {
                g.cells
                    .get(k)
                    .is_none_or(|c| now.saturating_sub(c.fetched) > MAX_AGE_S)
            })
            .collect()
    }

    /// Fetch one cell from openAIP with `get(url)` (which adds the API key)
    /// and keep it. Returns the airspace count.
    pub fn fetch_cell(
        &self,
        key: CellKey,
        now: u64,
        get: &mut dyn FnMut(&str) -> Result<Vec<u8>, String>,
    ) -> Result<usize, String> {
        let bbox = cell_bbox(key);
        let mut items = Vec::new();
        let mut page = 1;
        loop {
            let (mut got, pages) = openaip::parse_page(&get(&openaip::url(&bbox, page))?)?;
            items.append(&mut got);
            if page >= pages.min(MAX_PAGES) {
                break;
            }
            page += 1;
        }
        let n = items.len();
        let cell = Cell {
            fetched: now,
            items,
        };
        let p = self
            .dir
            .join("openaip")
            .join(format!("{}_{}.json", key.0, key.1));
        write_json(&p, &cell).map_err(|e| e.to_string())?;
        self.inner.write().unwrap().cells.insert(key, cell);
        Ok(n)
    }

    /// Airspace touching `bbox`, from openAIP cells and imported files, each once.
    pub fn airspace_in(&self, bbox: &[f64; 4]) -> Vec<Airspace> {
        let g = self.inner.read().unwrap();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        // Only cells that are kept can hold anything, so walk those rather
        // than every cell under a (possibly huge) box.
        let (a, z) = (cell_of(bbox[0], bbox[1]), cell_of(bbox[2], bbox[3]));
        let mut keys: Vec<_> = g
            .cells
            .keys()
            .filter(|k| (a.0..=z.0).contains(&k.0) && (a.1..=z.1).contains(&k.1))
            .collect();
        keys.sort();
        for k in keys {
            if let Some(c) = g.cells.get(k) {
                for a in &c.items {
                    if a.touches(bbox) && seen.insert(a.id.as_str()) {
                        out.push(a.clone());
                    }
                }
            }
        }
        for f in &g.imported {
            for a in &f.items {
                if a.touches(bbox) && seen.insert(a.id.as_str()) {
                    out.push(a.clone());
                }
            }
        }
        out
    }

    /// Airports inside `bbox` ranked at least `min_rank`, biggest first, at most `max`.
    pub fn airports_in(&self, bbox: &[f64; 4], min_rank: u8, max: usize) -> Vec<Airport> {
        let g = self.inner.read().unwrap();
        let mut out: Vec<&Airport> = g
            .airports
            .iter()
            .filter(|a| a.rank() >= min_rank && bbox_overlap(&[a.lat, a.lon, a.lat, a.lon], bbox))
            .collect();
        out.sort_by_key(|a| std::cmp::Reverse(a.rank()));
        out.into_iter().take(max).cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("mavcraft-airspace-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d
    }

    const OPENAIP: &str = r#"{"totalPages":1,"items":[{"_id":"r1","name":"R1","type":1,"icaoClass":8,
      "lowerLimit":{"value":0,"unit":1,"referenceDatum":0},"upperLimit":{"value":95,"unit":6,"referenceDatum":2},
      "geometry":{"type":"Polygon","coordinates":[[[10.7,59.9],[10.8,59.9],[10.8,60.0],[10.7,59.9]]]}}]}"#;

    #[test]
    fn cells_cover_the_box_middle_first() {
        assert_eq!(cell_of(59.9, 10.7), (29, 5));
        assert_eq!(cell_of(-0.5, -0.5), (-1, -1));
        let c = cells_for(&[59.0, 9.0, 61.0, 13.0], 99);
        assert_eq!(c.len(), 2 * 3);
        assert_eq!(c[0], cell_of(60.0, 11.0));
        assert_eq!(cells_for(&[50.0, 0.0, 70.0, 30.0], 4).len(), 4);
        assert_eq!(cell_bbox((29, 5)), [58.0, 10.0, 60.0, 12.0]);
    }

    #[test]
    fn fetches_keeps_and_reloads_cells() {
        let dir = tmp("cells");
        let db = AirspaceDb::open(&dir);
        let view = [59.8, 10.5, 60.1, 11.0];
        let now = 1_000_000_000;
        let stale = db.stale_cells(&view, now, 16);
        assert_eq!(stale, vec![(29, 5), (30, 5)]);
        let mut urls = Vec::new();
        let mut get = |u: &str| {
            urls.push(u.to_string());
            Ok(OPENAIP.as_bytes().to_vec())
        };
        for k in stale {
            db.fetch_cell(k, now, &mut get).unwrap();
        }
        assert_eq!(urls.len(), 2);
        // The same airspace from two cells is listed once.
        let a = db.airspace_in(&view);
        assert_eq!(a.len(), 1);
        assert!(db.stale_cells(&view, now + 60, 16).is_empty());
        assert_eq!(db.stale_cells(&view, now + MAX_AGE_S + 1, 16).len(), 2);

        let again = AirspaceDb::open(&dir);
        assert_eq!(again.status().cells, 2);
        assert_eq!(again.airspace_in(&view).len(), 1);
        again.clear_openaip();
        assert!(again.airspace_in(&view).is_empty());
        assert_eq!(AirspaceDb::open(&dir).status().cells, 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_failed_page_keeps_nothing() {
        let dir = tmp("fail");
        let db = AirspaceDb::open(&dir);
        let mut get = |_: &str| Err::<Vec<u8>, _>("HTTP 401".to_string());
        assert_eq!(db.fetch_cell((29, 5), 1, &mut get).unwrap_err(), "HTTP 401");
        assert_eq!(db.status().cells, 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn imports_and_airports() {
        let dir = tmp("import");
        let db = AirspaceDb::open(&dir);
        let txt = "AC P\nAN P1\nAL GND\nAH 1000ft\nDP 59:54:00 N 010:42:00 E\nDP 59:54:00 N 010:48:00 E\nDP 60:00:00 N 010:48:00 E\n";
        assert_eq!(db.import_openair("../my file?.txt", txt).unwrap(), (1, 0));
        assert!(db.import_openair("empty.txt", "nothing").is_err());
        assert_eq!(db.status().imported[0].name, "_my file_.txt");
        let csv = "\"ident\",\"type\",\"name\",\"latitude_deg\",\"longitude_deg\",\"elevation_ft\",\"iso_country\",\"iata_code\"\n\"ENGM\",\"large_airport\",\"Gardermoen\",60.19,11.10,681,\"NO\",\"OSL\"\n\"ENKJ\",\"small_airport\",\"Kjeller\",59.97,11.03,354,\"NO\",\"\"\n";
        assert_eq!(db.set_airports_csv(csv, 5).unwrap(), 2);

        let again = AirspaceDb::open(&dir);
        let s = again.status();
        assert_eq!(
            (s.airports, s.airports_updated, s.imported.len()),
            (2, Some(5), 1)
        );
        assert_eq!(again.airspace_in(&[59.9, 10.7, 60.0, 10.8]).len(), 1);
        let ap = again.airports_in(&[59.0, 10.0, 61.0, 12.0], 0, 10);
        assert_eq!(ap[0].ident, "ENGM", "biggest first");
        assert_eq!(again.airports_in(&[59.0, 10.0, 61.0, 12.0], 2, 10).len(), 1);
        again.remove_import("../my file?.txt");
        assert!(AirspaceDb::open(&dir).status().imported.is_empty());
        let _ = fs::remove_dir_all(dir);
    }
}
