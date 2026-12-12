//! On-disk airport and airspace data, and the map's area queries.
//!
//! Layout under the store's folder:
//! - `airports.json`: the OurAirports list, as parsed.
//! - `openaip/<country>.json`: openAIP airspace for one country ("NO.json"),
//!   with when it was fetched. Countries are fetched as the map shows them
//!   (worked out from the airports in view, see [`AirspaceDb::countries_for`])
//!   and kept for offline use; older than [`MAX_AGE_S`] they are fetched
//!   again when online. openAIP no longer answers area queries, so the map's
//!   area is matched here. Files from the old 2°×2° cells are removed.
//! - `openair/<name>.json`: an imported OpenAir file, as parsed.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};

use super::openaip::FetchError;
use super::{bbox_overlap, openaip, openair, ourairports, Airport, Airspace};

/// One AIRAC cycle: airspace changes every 28 days.
pub const MAX_AGE_S: u64 = 28 * 24 * 3600;
/// Pages fetched for one country at most (1000 items each; the US has the most).
const MAX_PAGES: u32 = 60;
/// Degrees around the view whose airports still count, so airspace from the
/// country next door shows up before its border is in view.
const MARGIN_DEG: f64 = 0.5;
/// How far (degrees) a vehicle or an empty view looks for an airport to
/// tell its country, over sea or wilderness.
const NEAR_DEG: f64 = 3.0;

#[derive(Serialize, Deserialize)]
struct Country {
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
    /// openAIP countries kept, and the airspace in them.
    pub countries: usize,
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
    countries: HashMap<String, Country>,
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

/// Squared distance in degrees, with longitude shrunk by latitude.
fn dist2(lat: f64, lon: f64, a: &Airport) -> f64 {
    let k = lat.to_radians().cos().max(0.05);
    let mut dlon = (a.lon - lon).abs();
    if dlon > 180.0 {
        dlon = 360.0 - dlon;
    }
    let dlat = a.lat - lat;
    dlat * dlat + (dlon * k) * (dlon * k)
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
                let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("");
                if !openaip::is_country(stem) {
                    // A 2°x2° cell from before openAIP stopped area queries.
                    let _ = fs::remove_file(&p);
                    continue;
                }
                if let Some(c) = read_json::<Country>(&p) {
                    inner.countries.insert(stem.to_string(), c);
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
            countries: g.countries.len(),
            openaip_airspace: g.countries.values().map(|c| c.items.len()).sum(),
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

    /// Forget every openAIP country (they are fetched again when shown).
    pub fn clear_openaip(&self) {
        let _ = fs::remove_dir_all(self.dir.join("openaip"));
        self.inner.write().unwrap().countries.clear();
    }

    /// The countries whose airspace the map needs: every country with an
    /// airport in the view (or just around it), plus the country under each
    /// of `points` (the vehicles), nearest the middle of the view first, at
    /// most `max`. Over open sea the nearest airport's country counts. Empty
    /// until the airport list is downloaded.
    pub fn countries_for(&self, bbox: &[f64; 4], points: &[[f64; 2]], max: usize) -> Vec<String> {
        let g = self.inner.read().unwrap();
        let (clat, clon) = ((bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0);
        let wide = [
            bbox[0] - MARGIN_DEG,
            bbox[1] - MARGIN_DEG,
            bbox[2] + MARGIN_DEG,
            bbox[3] + MARGIN_DEG,
        ];
        let mut ranked: Vec<(String, f64)> = Vec::new();
        let put = |ranked: &mut Vec<(String, f64)>, cc: &str, d: f64| {
            if !openaip::is_country(cc) {
                return;
            }
            match ranked.iter_mut().find(|(c, _)| c == cc) {
                Some(r) => r.1 = r.1.min(d),
                None => ranked.push((cc.to_string(), d)),
            }
        };
        let nearest = |lat: f64, lon: f64| {
            g.airports
                .iter()
                .map(|a| (dist2(lat, lon, a), a))
                .filter(|(d, _)| *d <= NEAR_DEG * NEAR_DEG)
                .min_by(|x, y| x.0.total_cmp(&y.0))
                .map(|(_, a)| a)
        };
        // Vehicles first: their airspace matters most.
        for p in points {
            if let Some(a) = nearest(p[0], p[1]) {
                put(&mut ranked, &a.country, -1.0);
            }
        }
        for a in &g.airports {
            if bbox_overlap(&[a.lat, a.lon, a.lat, a.lon], &wide) {
                put(&mut ranked, &a.country, dist2(clat, clon, a));
            }
        }
        if ranked.iter().all(|r| r.1 < 0.0) {
            if let Some(a) = nearest(clat, clon) {
                put(&mut ranked, &a.country, dist2(clat, clon, a));
            }
        }
        ranked.sort_by(|x, y| x.1.total_cmp(&y.1));
        ranked.into_iter().take(max).map(|(c, _)| c).collect()
    }

    /// Of `countries`, those missing or older than [`MAX_AGE_S`].
    pub fn stale_countries(&self, countries: &[String], now: u64) -> Vec<String> {
        let g = self.inner.read().unwrap();
        countries
            .iter()
            .filter(|c| {
                g.countries
                    .get(c.as_str())
                    .is_none_or(|c| now.saturating_sub(c.fetched) > MAX_AGE_S)
            })
            .cloned()
            .collect()
    }

    /// Fetch one country from openAIP with `get(url)` (which adds the API
    /// key) and keep it. Returns the airspace count. On failure what was
    /// kept before stays.
    pub fn fetch_country(
        &self,
        country: &str,
        now: u64,
        get: &mut dyn FnMut(&str) -> Result<Vec<u8>, FetchError>,
    ) -> Result<usize, FetchError> {
        if !openaip::is_country(country) {
            return Err(FetchError::new(
                "other",
                format!("bad country code {country:?}"),
            ));
        }
        let mut items = Vec::new();
        let mut page = 1;
        loop {
            let (mut got, pages) = openaip::parse_page(&get(&openaip::url(country, page))?)?;
            items.append(&mut got);
            if page >= pages.min(MAX_PAGES) {
                break;
            }
            page += 1;
        }
        let n = items.len();
        let rec = Country {
            fetched: now,
            items,
        };
        let p = self.dir.join("openaip").join(format!("{country}.json"));
        write_json(&p, &rec).map_err(|e| FetchError::new("other", format!("saving: {e}")))?;
        self.inner
            .write()
            .unwrap()
            .countries
            .insert(country.to_string(), rec);
        Ok(n)
    }

    /// Airspace touching `bbox`, from openAIP cells and imported files, each once.
    pub fn airspace_in(&self, bbox: &[f64; 4]) -> Vec<Airspace> {
        let g = self.inner.read().unwrap();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        let mut keys: Vec<_> = g.countries.keys().collect();
        keys.sort();
        for k in keys {
            for a in &g.countries[k].items {
                if a.touches(bbox) && seen.insert(a.id.as_str()) {
                    out.push(a.clone());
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

    const AIRPORTS: &str = "\"ident\",\"type\",\"name\",\"latitude_deg\",\"longitude_deg\",\"elevation_ft\",\"iso_country\",\"iata_code\"
\"ENGM\",\"large_airport\",\"Gardermoen\",60.19,11.10,681,\"NO\",\"OSL\"
\"ENKJ\",\"small_airport\",\"Kjeller\",59.97,11.03,354,\"NO\",\"\"
\"ESKM\",\"small_airport\",\"Mora\",60.96,14.51,634,\"SE\",\"\"
\"EKCH\",\"large_airport\",\"Kastrup\",55.62,12.65,17,\"DK\",\"CPH\"
";

    #[test]
    fn countries_come_from_airports_in_view_and_vehicles() {
        let dir = tmp("countries");
        let db = AirspaceDb::open(&dir);
        let oslo = [59.8, 10.5, 60.3, 11.3];
        assert!(
            db.countries_for(&oslo, &[], 4).is_empty(),
            "no airports yet"
        );
        db.set_airports_csv(AIRPORTS, 1).unwrap();
        assert_eq!(db.countries_for(&oslo, &[], 4), vec!["NO"]);
        // Wide enough to reach Mora: Norway (nearer the middle) first.
        assert_eq!(
            db.countries_for(&[59.5, 10.0, 61.0, 14.6], &[], 4),
            vec!["NO", "SE"]
        );
        // A vehicle in Denmark adds Denmark, ahead of the view.
        assert_eq!(
            db.countries_for(&oslo, &[[55.7, 12.5]], 4),
            vec!["DK", "NO"]
        );
        assert_eq!(db.countries_for(&oslo, &[[55.7, 12.5]], 1), vec!["DK"]);
        // Over the sea, the nearest airport's country.
        assert_eq!(
            db.countries_for(&[56.4, 11.4, 56.6, 11.6], &[], 4),
            vec!["DK"]
        );
        // Mid-Atlantic: nothing near.
        assert!(db
            .countries_for(&[40.0, -40.0, 40.1, -39.9], &[], 4)
            .is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn fetches_keeps_and_reloads_countries() {
        let dir = tmp("keep");
        // A cell file from the old area fetches is cleaned up.
        fs::create_dir_all(dir.join("openaip")).unwrap();
        fs::write(dir.join("openaip").join("29_5.json"), "{}").unwrap();
        let db = AirspaceDb::open(&dir);
        assert!(!dir.join("openaip").join("29_5.json").exists());
        let view = [59.8, 10.5, 60.1, 11.0];
        let now = 1_000_000_000;
        let want = vec!["NO".to_string(), "SE".to_string()];
        assert_eq!(db.stale_countries(&want, now), want);
        let mut urls = Vec::new();
        let mut get = |u: &str| {
            urls.push(u.to_string());
            Ok(OPENAIP.as_bytes().to_vec())
        };
        for c in &want {
            db.fetch_country(c, now, &mut get).unwrap();
        }
        assert!(urls[0].contains("country=NO") && urls[1].contains("country=SE"));
        // The same airspace from two countries is listed once.
        assert_eq!(db.airspace_in(&view).len(), 1);
        assert!(db.airspace_in(&[0.0, 0.0, 1.0, 1.0]).is_empty());
        assert!(db.stale_countries(&want, now + 60).is_empty());
        assert_eq!(db.stale_countries(&want, now + MAX_AGE_S + 1).len(), 2);

        let again = AirspaceDb::open(&dir);
        assert_eq!(again.status().countries, 2);
        assert_eq!(again.airspace_in(&view).len(), 1);
        again.clear_openaip();
        assert!(again.airspace_in(&view).is_empty());
        assert_eq!(AirspaceDb::open(&dir).status().countries, 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_failed_page_keeps_what_was_there() {
        let dir = tmp("fail");
        let db = AirspaceDb::open(&dir);
        let mut ok = |_: &str| Ok(OPENAIP.as_bytes().to_vec());
        db.fetch_country("NO", 1, &mut ok).unwrap();
        let mut get = |_: &str| Err(FetchError::new("rate", "HTTP 429"));
        assert_eq!(
            db.fetch_country("NO", 2, &mut get).unwrap_err().kind,
            "rate"
        );
        assert_eq!(db.status().openaip_airspace, 1, "cached data stays");
        assert!(db.fetch_country("../x", 1, &mut ok).is_err());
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
