//! Real answers from MET Norway and Open-Meteo (Oslo, 18 Dec 2026, trimmed),
//! parsed the way the briefing and the map's wind field use them.

use mavcraft_core::weather::{grid_from, parse_metno, parse_open_meteo, parse_time};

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
