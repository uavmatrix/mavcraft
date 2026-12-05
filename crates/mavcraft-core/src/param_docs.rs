//! ArduPilot parameter documentation: descriptions, units, ranges, value
//! names, bitmask bits and the reboot-required flag, per vehicle and release.
//!
//! The source is ArduPilot's generated `apm.pdef.json`, published per
//! vehicle and major.minor release in the ParameterRepository. It is fetched
//! for the connected vehicle's release, converted to a compact form and
//! cached. Offline, the cache is used, else a small bundled copy of the
//! latest stable release of each vehicle (gzip, about 150 kB each). A bundled
//! copy can be one release off (4.6 docs on a 4.7 vehicle); the UI looks
//! renamed parameters up by their other name through the 4.7 alias table.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::autopilot::VehicleClass;

/// Where ArduPilot publishes `<Vehicle>-<major>.<minor>/apm.pdef.json`.
pub const REPOSITORY: &str = "https://raw.githubusercontent.com/ArduPilot/ParameterRepository/main";

/// How long a downloaded copy is used before it is fetched again.
pub const FRESH_FOR: Duration = Duration::from_secs(7 * 24 * 3600);

/// The copies that ship with the app: the latest stable release of each vehicle.
pub const BUNDLED: &[(&str, &[u8])] = &[
    (
        "Copter-4.7",
        include_bytes!("param_docs/Copter-4.7.json.gz"),
    ),
    ("Plane-4.6", include_bytes!("param_docs/Plane-4.6.json.gz")),
    ("Rover-4.6", include_bytes!("param_docs/Rover-4.6.json.gz")),
    ("Sub-4.5", include_bytes!("param_docs/Sub-4.5.json.gz")),
];

/// Which documentation a vehicle needs: ArduPilot's vehicle name as used in
/// the repository ("Copter", "Plane", "Rover", "Sub", "Tracker", "Blimp")
/// and its release, when known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocsFor {
    pub vehicle: &'static str,
    pub version: Option<(u32, u32)>,
}

impl DocsFor {
    /// "Copter-4.6", or the vehicle's bundled release when its own is unknown.
    pub fn key(&self) -> String {
        match self.version {
            Some((a, b)) => format!("{}-{a}.{b}", self.vehicle),
            None => bundled_key(self.vehicle).unwrap_or_else(|| format!("{}-latest", self.vehicle)),
        }
    }
}

/// The vehicle and release from ArduPilot's banner, e.g.
/// "ArduCopter V4.6.3 (3fc7011a)" or "ArduPlane V4.5.7 (...)".
pub fn from_banner(text: &str) -> Option<DocsFor> {
    let mut words = text.split_whitespace();
    let first = words.next()?;
    let vehicle = match first {
        "ArduCopter" | "APM:Copter" => "Copter",
        "ArduPlane" | "APM:Plane" => "Plane",
        "ArduRover" | "APMrover2" | "APM:Rover" => "Rover",
        "ArduSub" => "Sub",
        "AntennaTracker" => "Tracker",
        "Blimp" => "Blimp",
        _ => return None,
    };
    let version = words.next().and_then(|v| {
        let v = v.strip_prefix('V').or_else(|| v.strip_prefix('v'))?;
        let mut it = v.split(['.', '-']);
        let a = it.next()?.parse().ok()?;
        let b = it.next()?.parse().ok()?;
        Some((a, b))
    });
    Some(DocsFor { vehicle, version })
}

/// The documentation's vehicle for a vehicle class from the HEARTBEAT.
pub fn vehicle_for_class(class: VehicleClass) -> Option<&'static str> {
    Some(match class {
        VehicleClass::Copter => "Copter",
        VehicleClass::Plane => "Plane",
        VehicleClass::Rover | VehicleClass::Boat => "Rover",
        VehicleClass::Sub => "Sub",
        VehicleClass::Other => return None,
    })
}

impl crate::Gcs {
    /// Which ArduPilot docs the active vehicle needs: from its banner, else
    /// AUTOPILOT_VERSION and the HEARTBEAT class. None for PX4 and unknown vehicles.
    pub fn param_docs_for(&self) -> Option<DocsFor> {
        if self.firmware() != crate::autopilot::Firmware::ArduPilot {
            return None;
        }
        let banner = self
            .status_messages()
            .iter()
            .rev()
            .find_map(|m| from_banner(&m.text));
        if let Some(
            d @ DocsFor {
                version: Some(_), ..
            },
        ) = banner
        {
            return Some(d);
        }
        let vehicle = banner
            .map(|d| d.vehicle)
            .or_else(|| vehicle_for_class(self.vehicle_class()))?;
        let version = self
            .board_info()
            .ok()
            .and_then(|b| parse_version(&b.version));
        Some(DocsFor { vehicle, version })
    }
}

/// "major.minor" from AUTOPILOT_VERSION's "4.6.3".
pub fn parse_version(v: &str) -> Option<(u32, u32)> {
    let mut it = v.split('.');
    let a: u32 = it.next()?.parse().ok()?;
    let b: u32 = it.next()?.parse().ok()?;
    (a > 0).then_some((a, b))
}

fn bundled_key(vehicle: &str) -> Option<String> {
    BUNDLED
        .iter()
        .map(|(k, _)| *k)
        .find(|k| k.split('-').next() == Some(vehicle))
        .map(str::to_string)
}

/// Where the docs came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// Downloaded just now.
    Online,
    /// A copy downloaded earlier.
    Cache,
    /// The copy that ships with the app.
    Bundled,
}

/// Compact documentation, ready for the UI.
#[derive(Debug, Clone, Serialize)]
pub struct ParamDocs {
    /// The release the docs describe, e.g. "Copter-4.6".
    pub key: String,
    pub source: Source,
    /// `{"NAME": {s, l, u, min, max, inc, v, b, r, ro, cal, vol, adv}}` as JSON text.
    pub params: String,
}

// ---------------------------------------------------------------- converting

fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|x: &f64| x.is_finite())
}

fn json_num(x: f64) -> Value {
    if x.fract() == 0.0 && x.abs() < 1e15 {
        Value::from(x as i64)
    } else {
        Value::from(x)
    }
}

fn is_true(v: Option<&Value>) -> bool {
    match v {
        Some(Value::String(s)) => s.eq_ignore_ascii_case("true") || s.trim() == "1",
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() == Some(1.0),
        _ => false,
    }
}

/// Value names or bitmask bits, keyed by number, without empty labels or
/// keys that aren't numbers. (The UI sorts them.)
fn labels(v: Option<&Value>) -> Option<Value> {
    let obj = v?.as_object()?;
    let mut out = Map::new();
    for (k, l) in obj {
        let (k, Some(l)) = (k.trim(), l.as_str().map(str::trim)) else {
            continue;
        };
        if !l.is_empty() && k.parse::<f64>().is_ok() {
            out.insert(k.to_string(), Value::from(l));
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

/// One parameter of `apm.pdef.json` in the compact form.
fn compact(p: &Map<String, Value>) -> Value {
    let mut o = Map::new();
    let text = |k: &str| {
        p.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let short = text("DisplayName");
    if let Some(s) = short {
        o.insert("s".into(), s.into());
    }
    if let Some(l) = text("Description").filter(|l| Some(*l) != short) {
        o.insert("l".into(), l.into());
    }
    if let Some(u) = text("Units") {
        o.insert("u".into(), u.into());
    }
    if let Some(r) = p.get("Range").and_then(Value::as_object) {
        if let Some(lo) = r.get("low").and_then(num) {
            o.insert("min".into(), json_num(lo));
        }
        if let Some(hi) = r.get("high").and_then(num) {
            o.insert("max".into(), json_num(hi));
        }
    }
    if let Some(inc) = p.get("Increment").and_then(num).filter(|x| *x > 0.0) {
        o.insert("inc".into(), json_num(inc));
    }
    if let Some(v) = labels(p.get("Values")) {
        o.insert("v".into(), v);
    }
    if let Some(b) = labels(p.get("Bitmask")) {
        o.insert("b".into(), b);
    }
    for (src, dst) in [
        ("RebootRequired", "r"),
        ("ReadOnly", "ro"),
        ("Calibration", "cal"),
        ("Volatile", "vol"),
    ] {
        if is_true(p.get(src)) {
            o.insert(dst.into(), 1.into());
        }
    }
    if text("User") == Some("Advanced") {
        o.insert("adv".into(), 1.into());
    }
    Value::Object(o)
}

/// ArduPilot's `apm.pdef.json` (groups of parameters) to the compact form, as JSON text.
pub fn convert(raw: &[u8]) -> Result<String, String> {
    let doc: Value = serde_json::from_slice(raw).map_err(|e| e.to_string())?;
    let groups = doc.as_object().ok_or("not a parameter document")?;
    let mut out = Map::new();
    for group in groups.values() {
        let Some(params) = group.as_object() else {
            continue;
        };
        for (name, p) in params {
            if let Some(p) = p.as_object() {
                out.insert(name.clone(), compact(p));
            }
        }
    }
    if out.is_empty() {
        return Err("no parameters in the document".into());
    }
    serde_json::to_string(&out).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- loading

fn gunzip(gz: &[u8]) -> Option<String> {
    let mut s = String::new();
    flate2::read::GzDecoder::new(gz)
        .read_to_string(&mut s)
        .ok()?;
    Some(s)
}

/// The bundled copy for a vehicle.
pub fn bundled(vehicle: &str) -> Option<ParamDocs> {
    let (key, gz) = BUNDLED
        .iter()
        .find(|(k, _)| k.split('-').next() == Some(vehicle))?;
    Some(ParamDocs {
        key: key.to_string(),
        source: Source::Bundled,
        params: gunzip(gz)?,
    })
}

/// What a download attempt found.
pub enum Fetched {
    Ok(Vec<u8>),
    /// The repository has no such release.
    Missing,
    /// No answer (offline, timeout, server error).
    Failed,
}

/// Fetch one release's `apm.pdef.json` from the repository.
pub fn fetch_online(key: &str) -> Fetched {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(30)))
        .http_status_as_error(false)
        .build()
        .into();
    let Ok(mut resp) = agent
        .get(&format!("{REPOSITORY}/{key}/apm.pdef.json"))
        .call()
    else {
        return Fetched::Failed;
    };
    match resp.status().as_u16() {
        200 => match resp
            .body_mut()
            .with_config()
            .limit(32 * 1024 * 1024)
            .read_to_vec()
        {
            Ok(b) => Fetched::Ok(b),
            Err(_) => Fetched::Failed,
        },
        404 => Fetched::Missing,
        _ => Fetched::Failed,
    }
}

/// Releases to try for `want`, newest first: its own, then older minors of the
/// same major (a dev build ahead of the repository gets the newest one there).
fn candidates(want: &DocsFor) -> Vec<String> {
    match want.version {
        Some((a, b)) => (b.saturating_sub(4)..=b)
            .rev()
            .map(|m| format!("{}-{a}.{m}", want.vehicle))
            .collect(),
        None => vec![want.key()],
    }
}

fn cache_path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("{key}.json"))
}

/// A cached copy: `(key it describes, params JSON)`; first line is the key.
fn read_cache(path: &Path) -> Option<(String, String, bool)> {
    let text = std::fs::read_to_string(path).ok()?;
    let (key, params) = text.split_once('\n')?;
    let fresh = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age < FRESH_FOR);
    Some((key.to_string(), params.to_string(), fresh))
}

fn write_cache(dir: &Path, asked: &str, key: &str, params: &str) {
    if std::fs::create_dir_all(dir).is_ok() {
        let tmp = dir.join(format!("{asked}.json.tmp"));
        if std::fs::write(&tmp, format!("{key}\n{params}")).is_ok() {
            let _ = std::fs::rename(&tmp, cache_path(dir, asked));
        }
    }
}

/// The docs for `want`: a fresh cached copy, else a download (cached under the
/// asked release, also when an older release had to stand in), else a stale
/// cached copy, else the bundled copy. `fetch` is the downloader (swapped in tests).
pub fn load_with(
    cache_dir: &Path,
    want: &DocsFor,
    fetch: &dyn Fn(&str) -> Fetched,
) -> Option<ParamDocs> {
    let asked = want.key();
    let cached = read_cache(&cache_path(cache_dir, &asked));
    if let Some((key, params, true)) = &cached {
        return Some(ParamDocs {
            key: key.clone(),
            source: Source::Cache,
            params: params.clone(),
        });
    }
    for key in candidates(want) {
        match fetch(&key) {
            Fetched::Ok(raw) => {
                if let Ok(params) = convert(&raw) {
                    write_cache(cache_dir, &asked, &key, &params);
                    return Some(ParamDocs {
                        key,
                        source: Source::Online,
                        params,
                    });
                }
                break;
            }
            Fetched::Missing => continue,
            Fetched::Failed => break,
        }
    }
    if let Some((key, params, _)) = cached {
        return Some(ParamDocs {
            key,
            source: Source::Cache,
            params,
        });
    }
    bundled(want.vehicle)
}

/// [`load_with`] downloading from the ArduPilot repository.
pub fn load(cache_dir: &Path, want: &DocsFor) -> Option<ParamDocs> {
    load_with(cache_dir, want, &fetch_online)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const PDEF: &str = r#"{"json":{"version":0},
      "RTL_":{"RTL_ALT":{"Description":"The minimum alt above home.","DisplayName":"RTL Altitude","Increment":"1","Range":{"high":"300000","low":"30"},"Units":"cm","User":"Standard"}},
      "ARMING_":{"ARMING_CHECK":{"Bitmask":{"0":"All","1":"Barometer","2":"Compass","10":"Logging"},"DisplayName":"Arm Checks","Description":"Checks prior to arming","User":"Standard"}},
      "":{"FRAME_CLASS":{"DisplayName":"Frame Class","Description":"Frame Class","Values":{"-1":"Undefined","0":"Undefined","1":"Quad","10":"Single","2":"Hexa"},"RebootRequired":"True","User":"Standard"},
          "STAT_RUNTIME":{"DisplayName":"Total RunTime","Description":"Total time autopilot has run","ReadOnly":"True","Units":"s","User":"Standard"},
          "INS_ACCOFFS_X":{"DisplayName":"Accel offsets X","Description":"X","Calibration":"1","User":"Advanced","Range":{"low":"-3.5","high":"3.5"}}}}"#;

    fn docs() -> Value {
        serde_json::from_str(&convert(PDEF.as_bytes()).unwrap()).unwrap()
    }

    #[test]
    fn converts_to_compact_form() {
        let d = docs();
        assert_eq!(d["RTL_ALT"]["s"], "RTL Altitude");
        assert_eq!(d["RTL_ALT"]["u"], "cm");
        assert_eq!(d["RTL_ALT"]["min"], 30);
        assert_eq!(d["RTL_ALT"]["max"], 300000);
        assert_eq!(d["RTL_ALT"]["inc"], 1);
        assert!(d["RTL_ALT"].get("adv").is_none());
        assert_eq!(d["ARMING_CHECK"]["b"]["10"], "Logging");
        assert_eq!(d["FRAME_CLASS"]["r"], 1);
        assert_eq!(d["FRAME_CLASS"]["v"]["-1"], "Undefined");
        // Description equal to the display name is dropped.
        assert!(d["FRAME_CLASS"].get("l").is_none());
        assert_eq!(d["STAT_RUNTIME"]["ro"], 1);
        assert_eq!(d["INS_ACCOFFS_X"]["cal"], 1);
        assert_eq!(d["INS_ACCOFFS_X"]["adv"], 1);
        assert_eq!(d["INS_ACCOFFS_X"]["min"], -3.5);
        assert!(d.get("json").is_none());
    }

    #[test]
    fn banner() {
        assert_eq!(
            from_banner("ArduCopter V4.6.3 (3fc7011a)"),
            Some(DocsFor {
                vehicle: "Copter",
                version: Some((4, 6))
            })
        );
        assert_eq!(
            from_banner("ArduPlane V4.7.0-dev (abc)"),
            Some(DocsFor {
                vehicle: "Plane",
                version: Some((4, 7))
            })
        );
        assert_eq!(
            from_banner("ArduRover V4.5.7 (x)").unwrap().vehicle,
            "Rover"
        );
        assert_eq!(from_banner("ArduSub V4.5.3 (x)").unwrap().vehicle, "Sub");
        assert_eq!(from_banner("CubeBlack 003A0030 3436510D 31373232"), None);
        assert_eq!(parse_version("4.6.3"), Some((4, 6)));
        assert_eq!(parse_version("0.0.0"), None);
    }

    #[test]
    fn bundled_copies_load() {
        for (key, _) in BUNDLED {
            let vehicle = key.split('-').next().unwrap();
            let d = bundled(vehicle).unwrap();
            let v: Value = serde_json::from_str(&d.params).unwrap();
            assert!(v.as_object().unwrap().len() > 500, "{key}");
            assert_eq!(&d.key, key);
        }
        let copter: Value = serde_json::from_str(&bundled("Copter").unwrap().params).unwrap();
        assert!(copter["FRAME_CLASS"]["v"]["1"]
            .as_str()
            .unwrap()
            .contains("Quad"));
    }

    fn tmp(name: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("mavcraft-param-docs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn downloads_then_uses_the_cache() {
        let dir = tmp("cache");
        let want = DocsFor {
            vehicle: "Copter",
            version: Some((4, 6)),
        };
        let asked = RefCell::new(vec![]);
        let fetch = |k: &str| {
            asked.borrow_mut().push(k.to_string());
            Fetched::Ok(PDEF.as_bytes().to_vec())
        };
        let d = load_with(&dir, &want, &fetch).unwrap();
        assert_eq!((d.key.as_str(), d.source), ("Copter-4.6", Source::Online));
        let d = load_with(&dir, &want, &fetch).unwrap();
        assert_eq!((d.key.as_str(), d.source), ("Copter-4.6", Source::Cache));
        assert_eq!(asked.borrow().len(), 1);
    }

    #[test]
    fn falls_back_to_an_older_release() {
        let dir = tmp("older");
        let want = DocsFor {
            vehicle: "Copter",
            version: Some((4, 9)),
        };
        let fetch = |k: &str| {
            if k == "Copter-4.8" {
                Fetched::Ok(PDEF.as_bytes().to_vec())
            } else {
                Fetched::Missing
            }
        };
        let d = load_with(&dir, &want, &fetch).unwrap();
        assert_eq!(d.key, "Copter-4.8");
        // Cached under the asked release, still naming what it describes.
        let d = load_with(&dir, &want, &|_| Fetched::Failed).unwrap();
        assert_eq!((d.key.as_str(), d.source), ("Copter-4.8", Source::Cache));
    }

    #[test]
    fn offline_uses_the_bundled_copy() {
        let dir = tmp("offline");
        let want = DocsFor {
            vehicle: "Plane",
            version: Some((4, 5)),
        };
        let d = load_with(&dir, &want, &|_| Fetched::Failed).unwrap();
        assert_eq!((d.key.as_str(), d.source), ("Plane-4.6", Source::Bundled));
        assert!(load_with(
            &dir,
            &DocsFor {
                vehicle: "Blimp",
                version: None
            },
            &|_| Fetched::Failed
        )
        .is_none());
    }
}
