//! Real answers from MET Norway and Open-Meteo (Oslo, 18 Dec 2026, trimmed),
//! parsed the way the briefing and the map's wind field use them.

use mavcraft_core::weather::{fill_gaps, grid_from, parse_metno, parse_open_meteo, parse_time};

#[test]
fn met_norway_hours() {
    let h = parse_metno(include_bytes!("data/weather/metno.json")).unwrap();
    assert_eq!(h.len(), 3);
    assert_eq!(h[0].t, parse_time("2026-12-18T10:00:00Z").unwrap());
    assert_eq!(h[0].wind, Some(0.2));
    assert_eq!(h[0].gust, Some(1.4));
    assert_eq!(h[0].wind_from, Some(347.0));
    assert_eq!(h[0].rain, Some(0.3));
    assert_eq!(h[0].thunder_prob, Some(0.6));
    assert_eq!(h[0].symbol, "lightsleet");
    // A 6-hour step spreads its rain over the hours and has no gust.
    assert_eq!(h[2].gust, None);
    assert_eq!(h[2].rain, Some(0.0));
    assert_eq!(h[2].symbol, "cloudy");
    assert!(parse_metno(b"{}").is_err());
}

/// The same answer as MET Norway gives it outside the Nordic countries
/// (docs.api.met.no, Locationforecast data model): no gusts, no chance of thunder.
#[test]
fn gusts_and_thunder_where_met_norway_has_none() {
    let mut doc: serde_json::Value =
        serde_json::from_slice(include_bytes!("data/weather/metno.json")).unwrap();
    for s in doc["properties"]["timeseries"].as_array_mut().unwrap() {
        let d = &mut s["data"];
        d["instant"]["details"]
            .as_object_mut()
            .unwrap()
            .remove("wind_speed_of_gust");
        if let Some(n) = d.get_mut("next_1_hours") {
            n["details"]
                .as_object_mut()
                .unwrap()
                .remove("probability_of_thunder");
        }
    }
    let levels = ["10m", "80m"];
    let mut a = parse_open_meteo(include_bytes!("data/weather/openmeteo.json"), &levels)
        .unwrap()
        .remove(0);
    let bare = |d: &serde_json::Value| parse_metno(&serde_json::to_vec(d).unwrap()).unwrap();
    let mut h = bare(&doc);
    assert!(h.iter().all(|h| h.gust.is_none() && !h.thunder));
    // Open-Meteo's gust is the highest of the hour before its time.
    fill_gaps(&mut h, &a);
    assert_eq!((h[0].gust, h[0].thunder), (Some(2.9), false));
    a.code = vec![Some(3.0), Some(95.0), Some(3.0)];
    fill_gaps(&mut h, &a);
    assert!(h[0].thunder);
    // MET Norway's own word for it.
    doc["properties"]["timeseries"][0]["data"]["next_1_hours"]["summary"]["symbol_code"] =
        "rainshowersandthunder_day".into();
    assert!(bare(&doc)[0].thunder);
    // Where MET Norway has them, they stay.
    let mut n = parse_metno(include_bytes!("data/weather/metno.json")).unwrap();
    fill_gaps(&mut n, &a);
    assert_eq!((n[0].gust, n[0].thunder), (Some(1.4), false));
}

#[test]
fn open_meteo_winds_aloft_and_grid() {
    let levels = ["10m", "80m", "120m", "180m", "925hPa", "850hPa"];
    let pts = parse_open_meteo(include_bytes!("data/weather/openmeteo.json"), &levels).unwrap();
    assert_eq!(pts.len(), 2);
    let a = &pts[0];
    assert_eq!(a.elevation, Some(9.0));
    assert_eq!(a.times.len(), 3);
    assert_eq!(a.levels.len(), 6);
    let l850 = a.levels.iter().find(|l| l.level == "850hPa").unwrap();
    assert!(!l850.agl);
    assert_eq!(l850.height[0], Some(1365.0));
    assert_eq!(l850.speed[0], Some(13.19));
    let l120 = a.levels.iter().find(|l| l.level == "120m").unwrap();
    assert!(l120.agl);
    assert_eq!(l120.height, vec![Some(120.0); 3]);
    assert_eq!(a.gust[2], Some(5.6));
    let g = grid_from(&pts, [59.9, 10.7, 60.0, 10.9], 2, 1, "850hPa").unwrap();
    assert_eq!(g.u.len(), 3);
    assert_eq!(g.u[0].len(), 2);
    // From 201° (south-south-west): blowing north-north-east.
    assert!(g.u[0][0] > 0.0 && g.v[0][0] > 0.0);
    // The pressure level's height above sea level, from the geopotential.
    assert_eq!(g.msl, Some(1366.0));
    let g = grid_from(&pts, [59.9, 10.7, 60.0, 10.9], 2, 1, "120m").unwrap();
    assert_eq!(g.msl, None);
    assert!(grid_from(&pts, [0.0; 4], 3, 3, "10m").is_err());
}
