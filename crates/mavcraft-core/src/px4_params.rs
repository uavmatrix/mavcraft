//! PX4 parameter metadata from the vehicle itself. PX4 serves the
//! `parameters.json` of its own build over MAVFTP (component metadata type 1,
//! see [`crate::comp_metadata`]), so its enum values, ranges and units match
//! the firmware on board instead of the release the app bundles. This module
//! turns that file into the compact per-parameter shape the UI uses (the one
//! `scripts/px4-metadata.py` writes into `app/src/lib/px4/params.json`). Pure:
//! the link side lives in `gcs/comp_metadata.rs`.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::Value as Json;

use crate::Error;

/// Longest long description kept (as the bundled file does).
const LONG_MAX: usize = 600;

/// One parameter's metadata, in the UI's compact shape (`ParamMeta` in
/// `app/src/lib/px4.ts`).
#[derive(Debug, Clone, PartialEq, Serialize, Default)]
pub struct ParamMeta {
    /// Group, e.g. "Commander".
    pub g: String,
    /// i int32, f float, b boolean, e enum, m bitmask.
    pub t: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub s: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub l: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub d: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inc: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dec: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub u: Option<String>,
    /// Reboot required.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r: Option<u8>,
    /// Developer / advanced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adv: Option<u8>,
    /// Changed by the vehicle itself (learned values, counters, calibration).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vol: Option<u8>,
    /// Enum values: value → label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub v: Option<BTreeMap<String, String>>,
    /// Bitmask bits: bit index → label.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub b: Option<BTreeMap<String, String>>,
}

fn bad(why: impl Into<String>) -> Error {
    Error::BadFile(format!("parameter metadata: {}", why.into()))
}

fn text(v: &Json, key: &str) -> Option<String> {
    let s = v.get(key)?.as_str()?.trim();
    (!s.is_empty()).then(|| s.to_string())
}

/// A value as the key of an enum entry: whole numbers without a fraction.
fn key_of(v: &Json) -> Option<String> {
    if let Some(i) = v.as_i64() {
        return Some(i.to_string());
    }
    let f = v.as_f64()?;
    Some(if f.fract() == 0.0 && f.abs() < 1e15 {
        (f as i64).to_string()
    } else {
        f.to_string()
    })
}

fn labels(list: Option<&Json>, key: &str) -> Option<BTreeMap<String, String>> {
    let out: BTreeMap<String, String> = list?
        .as_array()?
        .iter()
        .filter_map(|e| Some((key_of(e.get(key)?)?, text(e, "description")?)))
        .collect();
    (!out.is_empty()).then_some(out)
}

fn cut(s: String, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((i, _)) => s[..i].to_string(),
        None => s,
    }
}

/// Convert one entry of PX4's `parameters` list. None when it has no name.
fn entry(p: &Json) -> Option<(String, ParamMeta)> {
    let name = text(p, "name")?;
    let float = p.get("type").and_then(Json::as_str) == Some("Float");
    let v = labels(p.get("values"), "value");
    let b = labels(p.get("bitmask"), "index");
    // PX4 writes booleans as Int32 with exactly Disabled / Enabled.
    let boolean = !float
        && v.as_ref().is_some_and(|v| {
            v.len() == 2
                && v.get("0").map(String::as_str) == Some("Disabled")
                && v.get("1").map(String::as_str) == Some("Enabled")
        });
    let t = if boolean {
        "b"
    } else if b.is_some() {
        "m"
    } else if float {
        "f"
    } else if v.is_some() {
        "e"
    } else {
        "i"
    };
    let s = text(p, "shortDesc");
    let l = text(p, "longDesc")
        .filter(|l| Some(l) != s.as_ref())
        .map(|l| cut(l, LONG_MAX));
    let num = |k: &str| p.get(k).and_then(Json::as_f64);
    let meta = ParamMeta {
        g: text(p, "group").unwrap_or_else(|| "Miscellaneous".into()),
        t,
        s,
        l,
        d: num("default"),
        min: num("min"),
        max: num("max"),
        inc: num("increment"),
        dec: p
            .get("decimalPlaces")
            .and_then(Json::as_u64)
            .map(|d| d as u32),
        u: text(p, "units"),
        r: p.get("rebootRequired")
            .and_then(Json::as_bool)
            .unwrap_or(false)
            .then_some(1),
        adv: (p.get("category").and_then(Json::as_str) == Some("Developer")).then_some(1),
        vol: p
            .get("volatile")
            .and_then(Json::as_bool)
            .unwrap_or(false)
            .then_some(1),
        v: if boolean { None } else { v },
        b,
    };
    Some((name, meta))
}

/// Convert PX4's `parameters.json` (schema version 1) into the compact
/// per-parameter map.
pub fn convert(json: &str) -> Result<BTreeMap<String, ParamMeta>, Error> {
    let root: Json = serde_json::from_str(json).map_err(|e| bad(e.to_string()))?;
    let list = root
        .get("parameters")
        .and_then(Json::as_array)
        .ok_or_else(|| bad("no parameters list"))?;
    let out: BTreeMap<String, ParamMeta> = list.iter().filter_map(entry).collect();
    if out.is_empty() {
        return Err(bad("no parameters"));
    }
    Ok(out)
}

/// Convert the file as the vehicle served it (xz, gzip or plain) into the
/// UI's JSON: an object of parameter name → metadata.
pub fn load(bytes: &[u8]) -> Result<String, Error> {
    let text = crate::camera_def::decode_file(bytes)?;
    let map = convert(&text)?;
    serde_json::to_string(&map).map_err(|e| bad(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A few parameters cut from a PX4 v1.16 SITL build's parameters.json.
    const SAMPLE: &str = include_str!("px4_params/px4-1.16-sample.json");

    #[test]
    fn converts_px4_parameters_json() {
        let m = convert(SAMPLE).unwrap();
        // 1.16's mode slots: no Altitude Cruise (16), which 1.18 added.
        let fm = &m["COM_FLTMODE1"];
        assert_eq!(fm.t, "e");
        assert_eq!(fm.g, "Commander");
        assert_eq!(fm.d, Some(-1.0));
        let v = fm.v.as_ref().unwrap();
        assert_eq!(v["-1"], "Unassigned");
        assert_eq!(v["9"], "Position Slow");
        assert_eq!(v["107"], "External Mode 8");
        assert!(!v.contains_key("16"));
        // 1.16's meaning of COM_LOW_BAT_ACT 3, not 1.18's.
        let bat = m["COM_LOW_BAT_ACT"].v.as_ref().unwrap();
        assert_eq!(
            bat["3"],
            "Return at critical level, land at emergency level"
        );
        assert_eq!(bat.len(), 3);

        let thr = &m["BAT_LOW_THR"];
        assert_eq!(thr.t, "f");
        assert_eq!(thr.u.as_deref(), Some("norm"));
        assert_eq!((thr.min, thr.max), (Some(0.12), Some(0.5)));
        assert_eq!((thr.inc, thr.dec), (Some(0.01), Some(2)));
        assert_eq!(thr.s.as_deref(), Some("Low threshold"));
        assert!(thr.l.as_deref().unwrap().starts_with("Sets the threshold"));

        let ex = &m["COM_RCL_EXCEPT"];
        assert_eq!(ex.t, "m");
        assert_eq!(ex.b.as_ref().unwrap()["2"], "Offboard");
        assert_eq!(ex.v, None);

        let ekf = &m["EKF2_EN"];
        assert_eq!(ekf.t, "b");
        assert_eq!(ekf.v, None);
        assert_eq!(ekf.d, Some(1.0));

        assert_eq!(m["CBRK_IO_SAFETY"].adv, Some(1));
        assert_eq!(m["CBRK_IO_SAFETY"].t, "i");
        assert_eq!(m["SENS_BOARD_ROT"].r, Some(1));
        assert_eq!(m["SENS_BOARD_ROT"].adv, None);
        // Learned by the vehicle: never copied from another one by default.
        assert_eq!(m["EKF2_MAG_DECL"].vol, Some(1));
        assert_eq!(m["SENS_BOARD_ROT"].vol, None);
        // A float with listed values keeps its float type and its labels.
        let rev = &m["RC1_REV"];
        assert_eq!(rev.t, "f");
        assert_eq!(rev.v.as_ref().unwrap()["-1"], "Reverse");
    }

    #[test]
    fn writes_the_ui_shape() {
        let xz = {
            let mut out = Vec::new();
            lzma_rs::xz_compress(&mut SAMPLE.as_bytes(), &mut out).unwrap();
            out
        };
        let json: Json = serde_json::from_str(&load(&xz).unwrap()).unwrap();
        let bat = &json["COM_LOW_BAT_ACT"];
        assert_eq!(bat["t"], "e");
        assert_eq!(bat["d"], 0.0);
        assert_eq!(bat["v"]["2"], "Land mode");
        // Absent fields are left out, not null.
        assert!(bat.get("u").is_none() && bat.get("b").is_none());
        assert_eq!(json["EKF2_EN"]["t"], "b");
    }

    #[test]
    fn refuses_what_is_not_a_parameter_file() {
        assert!(convert("{}").is_err());
        assert!(convert(r#"{"parameters": []}"#).is_err());
        assert!(convert("nope").is_err());
        let long = format!(
            r#"{{"parameters":[{{"name":"X","type":"Int32","group":"G","shortDesc":"s","longDesc":"{}"}}]}}"#,
            "é".repeat(900)
        );
        assert_eq!(
            convert(&long).unwrap()["X"]
                .l
                .as_ref()
                .unwrap()
                .chars()
                .count(),
            LONG_MAX
        );
    }
}
