//! The sun's elevation at a place and time, to tell day from night in the
//! flight log.
//!
//! Two rules, picked in the logbook settings:
//!
//! - [`NightRule::Civil`]: night is the time between the end of evening
//!   civil twilight and the beginning of morning civil twilight, which ends
//!   and begins when the geometric centre of the sun is 6° below the horizon
//!   (EASA, Part-FCL FCL.010; the same wording in SERA, Regulation (EU) No
//!   923/2012, and in 14 CFR 1.1 with the Air Almanac).
//! - [`NightRule::Part107`]: for Part 107 outside Alaska, 14 CFR 107.29(c)
//!   makes civil twilight the 30 minutes before official sunrise and after
//!   official sunset, so night starts 30 minutes after sunset and ends 30
//!   minutes before sunrise. Official sunrise and sunset are when the sun's
//!   upper edge meets the horizon with standard refraction: the centre at
//!   0.833° below it (as the US Naval Observatory and NOAA compute them).
//!   In Alaska Part 107 uses the Air Almanac's civil twilight: the civil rule.
//!
//! The position follows NOAA's solar calculator equations (from Meeus,
//! Astronomical Algorithms), good to well under a degree for years near 2000,
//! which is far finer than a 6° threshold needs. Refraction is not added:
//! the twilight definition uses the geometric centre of the sun.

use serde::{Deserialize, Serialize};

/// Below this sun elevation civil twilight is over, degrees.
pub const CIVIL_TWILIGHT_DEG: f64 = -6.0;

/// The sun's centre at official sunrise and sunset, degrees.
pub const SUNRISE_DEG: f64 = -0.833;

/// How night is told from day.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NightRule {
    /// Sun 6° or more below the horizon (EASA, ICAO, US in Alaska).
    #[default]
    Civil,
    /// From 30 minutes after official sunset to 30 minutes before official
    /// sunrise (14 CFR 107.29(c), outside Alaska).
    Part107,
}

/// The sun's elevation above the horizon, degrees, at `lat`/`lon` (degrees,
/// east positive) and `unix_ms` (UTC).
pub fn elevation_deg(lat: f64, lon: f64, unix_ms: i64) -> f64 {
    // Julian day and Julian century from J2000.0.
    let jd = unix_ms as f64 / 86_400_000.0 + 2_440_587.5;
    let t = (jd - 2_451_545.0) / 36_525.0;

    let l0 = (280.466_46 + t * (36_000.769_83 + t * 0.000_303_2)).rem_euclid(360.0);
    let m = 357.529_11 + t * (35_999.050_29 - 0.000_153_7 * t);
    let e = 0.016_708_634 - t * (0.000_042_037 + 0.000_000_126_7 * t);
    let mr = m.to_radians();
    let c = mr.sin() * (1.914_602 - t * (0.004_817 + 0.000_014 * t))
        + (2.0 * mr).sin() * (0.019_993 - 0.000_101 * t)
        + (3.0 * mr).sin() * 0.000_289;
    let true_long = l0 + c;
    let omega = 125.04 - 1_934.136 * t;
    let app_long = true_long - 0.005_69 - 0.004_78 * omega.to_radians().sin();
    let mean_obliq =
        23.0 + (26.0 + (21.448 - t * (46.815 + t * (0.000_59 - t * 0.001_813))) / 60.0) / 60.0;
    let obliq = mean_obliq + 0.002_56 * omega.to_radians().cos();
    let decl = (obliq.to_radians().sin() * app_long.to_radians().sin()).asin();

    // Equation of time, minutes.
    let y = (obliq.to_radians() / 2.0).tan().powi(2);
    let l0r = l0.to_radians();
    let eot = 4.0
        * (y * (2.0 * l0r).sin() - 2.0 * e * mr.sin() + 4.0 * e * y * mr.sin() * (2.0 * l0r).cos()
            - 0.5 * y * y * (4.0 * l0r).sin()
            - 1.25 * e * e * (2.0 * mr).sin())
        .to_degrees();

    // True solar time, minutes past UTC midnight, then the hour angle.
    let utc_min = (unix_ms.rem_euclid(86_400_000)) as f64 / 60_000.0;
    let tst = (utc_min + eot + 4.0 * lon).rem_euclid(1440.0);
    let ha = (tst / 4.0 - 180.0).to_radians();

    let latr = lat.to_radians();
    let cos_zen = latr.sin() * decl.sin() + latr.cos() * decl.cos() * ha.cos();
    90.0 - cos_zen.clamp(-1.0, 1.0).acos().to_degrees()
}

/// Night at that place and time, by `rule`.
pub fn is_night(rule: NightRule, lat: f64, lon: f64, unix_ms: i64) -> bool {
    match rule {
        NightRule::Civil => elevation_deg(lat, lon, unix_ms) < CIVIL_TWILIGHT_DEG,
        NightRule::Part107 => {
            // Below the horizon now, 30 minutes ago and 30 minutes on: the
            // last sunset is more than 30 minutes back and the next sunrise
            // more than 30 minutes away.
            const HALF_HOUR_MS: i64 = 30 * 60_000;
            [unix_ms - HALF_HOUR_MS, unix_ms, unix_ms + HALF_HOUR_MS]
                .iter()
                .all(|t| elevation_deg(lat, lon, *t) < SUNRISE_DEG)
        }
    }
}

/// Day, night or both, for a flight from `start_ms` to `end_ms` at one place
/// (checked every minute: twilight moves far slower than that matters).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Light {
    Day,
    Night,
    /// Part by day, part by night.
    Mixed,
}

pub fn light(rule: NightRule, lat: f64, lon: f64, start_ms: i64, end_ms: i64) -> Light {
    let end = end_ms.max(start_ms);
    let (mut day, mut night) = (false, false);
    let mut t = start_ms;
    loop {
        if is_night(rule, lat, lon, t) {
            night = true;
        } else {
            day = true;
        }
        if t >= end || (day && night) {
            break;
        }
        t = (t + 60_000).min(end);
    }
    match (day, night) {
        (true, true) => Light::Mixed,
        (false, true) => Light::Night,
        _ => Light::Day,
    }
}

/// The share of `start_ms..end_ms` (0 to 1) that is night under `rule`,
/// sampled at the middle of each minute. Night flight time for the logbook is
/// a flight's air time times this share, so a flight that crosses dusk counts
/// only its night part.
pub fn night_share(rule: NightRule, lat: f64, lon: f64, start_ms: i64, end_ms: i64) -> f64 {
    if end_ms <= start_ms {
        return if is_night(rule, lat, lon, start_ms) {
            1.0
        } else {
            0.0
        };
    }
    let (mut night, mut t) = (0i64, start_ms);
    while t < end_ms {
        let step = (end_ms - t).min(60_000);
        if is_night(rule, lat, lon, t + step / 2) {
            night += step;
        }
        t += step;
    }
    night as f64 / (end_ms - start_ms) as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    // Reference elevations from the `astral` Python package
    // (astral.sun.elevation(observer, t, with_refraction=False)), which
    // implements the same NOAA equations independently.
    const REFERENCE: [(f64, f64, i64, f64); 6] = [
        (59.91, 10.75, 1797249600000, 6.2754),
        (59.91, 10.75, 1797262200000, -8.2494),
        (-35.363261, 149.16523, 1782027900000, -9.4734),
        (40.0, -105.0, 1742433000000, -0.5610),
        (69.65, 18.96, 1782082800000, 3.1206),
        (0.0, 0.0, 946728000000, 66.9535),
    ];

    #[test]
    fn elevations_match_reference() {
        for (lat, lon, ms, want) in REFERENCE {
            let got = elevation_deg(lat, lon, ms);
            assert!(
                (got - want).abs() < 0.05,
                "lat {lat} lon {lon} t {ms}: {got} vs {want}"
            );
        }
    }

    // Oslo, 14 Dec 2026, from `astral` (time_at_elevation, no refraction
    // model): sunset (centre at -0.833°) 14:11:01 UTC, end of civil twilight
    // (-6°) 15:08:00 UTC.
    const OSLO: (f64, f64) = (59.91, 10.75);
    const SUNSET_MS: i64 = 1_797_257_461_041;
    const DUSK_MS: i64 = 1_797_260_880_495;

    #[test]
    fn civil_night_starts_when_the_sun_is_6_degrees_down() {
        let (lat, lon) = OSLO;
        assert!(!is_night(NightRule::Civil, lat, lon, 1_797_249_600_000)); // 12:00 UTC
        assert!(is_night(NightRule::Civil, lat, lon, 1_797_206_400_000)); // 00:00 UTC
        assert!(!is_night(NightRule::Civil, lat, lon, DUSK_MS - 60_000));
        assert!(is_night(NightRule::Civil, lat, lon, DUSK_MS + 60_000));
    }

    #[test]
    fn part107_night_starts_30_minutes_after_sunset() {
        let (lat, lon) = OSLO;
        let after = SUNSET_MS + 30 * 60_000;
        assert!(!is_night(NightRule::Part107, lat, lon, after - 60_000));
        assert!(is_night(NightRule::Part107, lat, lon, after + 60_000));
        // Sunset to sunset + 30 min is twilight, not night.
        assert!(!is_night(
            NightRule::Part107,
            lat,
            lon,
            SUNSET_MS + 10 * 60_000
        ));
    }

    #[test]
    fn a_flight_through_dusk_is_mixed() {
        let (lat, lon) = OSLO;
        let r = NightRule::Civil;
        assert_eq!(
            light(r, lat, lon, DUSK_MS - 600_000, DUSK_MS - 60_000),
            Light::Day
        );
        assert_eq!(
            light(r, lat, lon, DUSK_MS + 60_000, DUSK_MS + 600_000),
            Light::Night
        );
        assert_eq!(
            light(r, lat, lon, DUSK_MS - 300_000, DUSK_MS + 300_000),
            Light::Mixed
        );
    }

    #[test]
    fn only_the_night_part_of_a_flight_counts_as_night() {
        let (lat, lon) = OSLO;
        let r = NightRule::Civil;
        let day = night_share(r, lat, lon, DUSK_MS - 1_200_000, DUSK_MS - 120_000);
        assert_eq!(day, 0.0);
        let night = night_share(r, lat, lon, DUSK_MS + 120_000, DUSK_MS + 1_200_000);
        assert_eq!(night, 1.0);
        // 10 minutes before dusk to 20 minutes after: two thirds at night.
        let both = night_share(r, lat, lon, DUSK_MS - 600_000, DUSK_MS + 1_200_000);
        assert!((both - 2.0 / 3.0).abs() < 0.04, "{both}");
    }
}
