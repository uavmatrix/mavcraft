//! Where on the ground a spot in the video is: the ray from the camera
//! through that spot, followed until it meets the terrain.
//!
//! The ray's direction comes from the gimbal's reported attitude
//! (GIMBAL_DEVICE_ATTITUDE_STATUS or MOUNT_STATUS: roll and pitch relative to
//! the horizon, yaw relative to the nose or to north) and the camera's field
//! of view, turned the same way tap to aim turns it (`aim_from_image`). The
//! vehicle's position is GLOBAL_POSITION_INT (altitude above mean sea level),
//! the ground heights come from the app's elevation tiles.
//!
//! The march follows ArduPilot's own point-of-interest search
//! (`AP_Mount_Backend::calculate_poi`, sent as CAMERA_FOV_STATUS
//! `lat_image`/`lon_image`): step along the ray until it is below the
//! ground, then interpolate between the last two steps. Like ArduPilot it
//! gives up past 10 km and treats the earth as flat over that distance
//! (under 8 m of drop at 10 km). The step here is smaller (5 m, ArduPilot
//! uses its terrain grid spacing, at least 10 m).
//!
//! Like ArduPilot (AP_Terrain `TERRAIN_OFS_MAX`), the ground heights are
//! shifted so the ground at home is at home's altitude: GPS altitude and
//! elevation data often disagree by several metres, and the vehicle flies
//! in its own altitude frame. ArduPilot uses the arming spot, which is home
//! on Copter and Plane. The shift is clamped to `TERRAIN_OFS_MAX` as
//! ArduPilot clamps it (30 m when the vehicle has no such parameter; 0
//! turns it off), and is 0 without a home.
//!
//! What it can't know: the camera's offset from the vehicle's GPS, lens
//! distortion, and errors in the gimbal's angle. `spread_m` says how far the
//! point moves for a 1° error in the gimbal's pitch or heading, so the app
//! can show how far to trust it.

use serde::Serialize;

use crate::gcs::Gcs;
use crate::payload::{aim_from_image, PartRef, Protocol};
use crate::Error;

/// Step along the ray, metres.
const STEP_M: f64 = 5.0;
/// ArduPilot's AP_MOUNT_POI_DIST_M_MAX.
const MAX_DIST_M: f64 = 10_000.0;
/// Gimbal attitude error the spread is given for, degrees.
const SPREAD_DEG: f32 = 1.0;
/// Largest shift of the ground heights to home's altitude when the vehicle
/// has no TERRAIN_OFS_MAX (ArduPilot's default).
const OFS_MAX_DEFAULT: f64 = 30.0;
/// Earth radius used for the flat offsets (same as `geo`).
const R: f64 = 6_371_000.0;

/// A ground point found from the video.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct VideoPoint {
    pub lat: f64,
    pub lon: f64,
    /// Ground height there, metres above sea level.
    pub ground_amsl: f64,
    /// From the vehicle: along the ground, and in a straight line (metres).
    pub dist_m: f64,
    pub slant_m: f64,
    /// Bearing from the vehicle, degrees 0..360.
    pub bearing: f64,
    /// The ray's pitch, degrees (down negative).
    pub pitch: f64,
    /// How far the point moves for a 1° error in the gimbal's pitch or
    /// heading (the larger), metres. None when one of them misses the ground.
    pub spread_m: Option<f64>,
    /// Added to the elevation data so the ground at home is at home's
    /// altitude, metres (0 without a home).
    pub ground_offset_m: f64,
}

/// Why no point was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NoPoint {
    /// No position from the vehicle (GLOBAL_POSITION_INT).
    NoPosition,
    /// The gimbal doesn't report where it points.
    NoAttitude,
    /// No elevation source, or no height along the ray (tiles missing offline).
    NoTerrain,
    /// The vehicle is below the ground the tiles give: the heights or its
    /// altitude are wrong, so a point would be too.
    BelowGround,
    /// The ray doesn't reach the ground within 10 km (above the horizon).
    NoGround,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum VideoPointAnswer {
    Found(VideoPoint),
    NotFound { why: NoPoint },
}

/// Move `n` metres north and `e` east, flat (as ArduPilot's Location::offset).
fn offset(lat: f64, lon: f64, n: f64, e: f64) -> (f64, f64) {
    let dlat = (n / R).to_degrees();
    let dlon = (e / (R * lat.to_radians().cos().max(0.01))).to_degrees();
    (lat + dlat, lon + dlon)
}

/// Follow a ray from `(lat, lon, alt)` (metres above sea level) at `pitch`
/// (down negative) and `bearing` degrees until it meets the ground from
/// `height`. Returns the point, its ground height and the distance along the
/// ray.
pub(crate) fn ray_to_ground(
    lat: f64,
    lon: f64,
    alt: f64,
    pitch: f64,
    bearing: f64,
    height: &dyn Fn(f64, f64) -> Option<f64>,
) -> Result<(f64, f64, f64, f64), NoPoint> {
    let ground0 = height(lat, lon).ok_or(NoPoint::NoTerrain)?;
    let above0 = alt - ground0;
    if above0 < 0.0 {
        return Err(NoPoint::BelowGround);
    }
    let (p, b) = (pitch.to_radians(), bearing.to_radians());
    let (h, v) = (p.cos(), p.sin());
    let (dn, de) = (h * b.cos(), h * b.sin());
    let mut prev = (0.0, above0);
    let mut d = 0.0;
    while d < MAX_DIST_M {
        d += STEP_M;
        let (la, lo) = offset(lat, lon, dn * d, de * d);
        let g = height(la, lo).ok_or(NoPoint::NoTerrain)?;
        let above = alt + v * d - g;
        if above <= 0.0 {
            // Between the last step above the ground and this one.
            let t = if prev.1 - above > 0.0 {
                prev.1 / (prev.1 - above)
            } else {
                1.0
            };
            let dist = prev.0 + t * (d - prev.0);
            let (la, lo) = offset(lat, lon, dn * dist, de * dist);
            let g = height(la, lo).unwrap_or(g);
            return Ok((la, lo, g, dist));
        }
        prev = (d, above);
    }
    Err(NoPoint::NoGround)
}

/// The ground point for a ray, with how far it moves for a 1° error.
pub(crate) fn locate(
    lat: f64,
    lon: f64,
    alt: f64,
    pitch: f32,
    bearing: f32,
    height: &dyn Fn(f64, f64) -> Option<f64>,
) -> Result<VideoPoint, NoPoint> {
    let (pitch, bearing) = (pitch as f64, (bearing as f64).rem_euclid(360.0));
    let (la, lo, g, slant) = ray_to_ground(lat, lon, alt, pitch, bearing, height)?;
    let dist = crate::geo::distance(lat, lon, la, lo);
    let e = SPREAD_DEG as f64;
    let mut spread: Option<f64> = Some(0.0);
    for (dp, db) in [(e, 0.0), (-e, 0.0), (0.0, e), (0.0, -e)] {
        spread = match (
            spread,
            ray_to_ground(lat, lon, alt, pitch + dp, bearing + db, height),
        ) {
            (Some(s), Ok((a, o, _, _))) => Some(s.max(crate::geo::distance(la, lo, a, o))),
            _ => None,
        };
    }
    Ok(VideoPoint {
        lat: la,
        lon: lo,
        ground_amsl: g,
        dist_m: dist,
        slant_m: slant,
        bearing,
        pitch,
        spread_m: spread,
        ground_offset_m: 0.0,
    })
}

impl Gcs {
    /// Ground heights for finding points from the video (the app's elevation
    /// tiles), independent of serving terrain to the vehicle.
    pub fn set_elevation_source(&self, source: Option<crate::terrain::Source>) {
        *self.inner.elevation.lock().unwrap() = source;
    }

    /// The ground point at `x`, `y` in the picture of gimbal `r`'s camera
    /// (-1..1 from the centre, right and down positive), with the camera's
    /// field of view in degrees. May block on an elevation tile download.
    pub fn video_point(
        &self,
        r: PartRef,
        x: f32,
        y: f32,
        hfov: f32,
        vfov: f32,
    ) -> Result<VideoPointAnswer, Error> {
        let spot = |v: f32| v.is_finite() && (-1.0..=1.0).contains(&v);
        let fov = |v: f32| v.is_finite() && v > 0.0 && v < 180.0;
        if !spot(x) || !spot(y) || !fov(hfov) || !fov(vfov) {
            return Err(Error::Rejected("out of range".into()));
        }
        // A bound handle (the video's drone): refused unless it is the active
        // one, and everything below must come from that same drone.
        self.check_expect()?;
        let target = self
            .inner
            .target_sys
            .load(std::sync::atomic::Ordering::SeqCst);
        let view = self.payload();
        if view.sysid != target {
            return Err(Error::WrongVehicle(target));
        }
        let g = view
            .gimbals
            .into_iter()
            .find(|g| g.comp == r.comp && g.device == r.device)
            .ok_or_else(|| Error::NotForVehicle("gimbal".into()))?;
        self.require_vehicle()?;
        let no = |why| Ok(VideoPointAnswer::NotFound { why });
        // Where it points, as reported (never what was last sent).
        let Some((roll, pitch, yaw)) = self.gimbal_reported(&g) else {
            return no(NoPoint::NoAttitude);
        };
        let keys = [
            "GLOBAL_POSITION_INT.lat",
            "GLOBAL_POSITION_INT.lon",
            "GLOBAL_POSITION_INT.alt",
        ]
        .map(String::from);
        let v = self.field_values(&keys);
        let (Some(lat), Some(lon), Some(alt)) = (v[0], v[1], v[2]) else {
            return no(NoPoint::NoPosition);
        };
        if lat == 0.0 && lon == 0.0 {
            return no(NoPoint::NoPosition);
        }
        let (lat, lon, alt) = (lat / 1e7, lon / 1e7, alt / 1000.0);
        // The image ray follows from where the camera points, whatever the
        // gimbal can move: a tilt-only gimbal looks along the nose (yaw 0).
        let (p, y_nose) = aim_from_image(roll, pitch, yaw, x, y, hfov, vfov);
        let heading = self.telemetry().heading;
        let Some(src) = self.inner.elevation.lock().unwrap().clone() else {
            return no(NoPoint::NoTerrain);
        };
        let t = self.telemetry();
        let ofs_max = self.param("TERRAIN_OFS_MAX").unwrap_or(OFS_MAX_DEFAULT);
        let shift = if t.has_home && ofs_max > 0.0 {
            src.height(t.home_lat, t.home_lon)
                .map(|g| (t.home_alt as f64 - g).clamp(-ofs_max, ofs_max))
                .unwrap_or(0.0)
        } else {
            0.0
        };
        let height = |la: f64, lo: f64| src.height(la, lo).map(|g| g + shift);
        let found = locate(lat, lon, alt, p, y_nose + heading, &height);
        // The active drone changed while the tiles loaded: not this video's point.
        self.check_expect()?;
        if self
            .inner
            .target_sys
            .load(std::sync::atomic::Ordering::SeqCst)
            != target
        {
            return Err(Error::WrongVehicle(target));
        }
        Ok(match found {
            Ok(pt) => VideoPointAnswer::Found(VideoPoint {
                ground_offset_m: shift,
                ..pt
            }),
            Err(why) => VideoPointAnswer::NotFound { why },
        })
    }

    /// The gimbal's reported roll, pitch and yaw (yaw relative to the nose).
    fn gimbal_reported(&self, g: &crate::payload::GimbalView) -> Option<(f32, f32, f32)> {
        let roll = self.gimbal_roll(g)?;
        Some((roll, g.pitch?, g.yaw.unwrap_or(0.0)))
    }

    fn gimbal_roll(&self, g: &crate::payload::GimbalView) -> Option<f32> {
        let id = if g.protocol == Protocol::V1 {
            1
        } else {
            g.device
        };
        self.inner.payload.lock().unwrap().reported_roll(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FLAT: f64 = 100.0;

    fn flat(_: f64, _: f64) -> Option<f64> {
        Some(FLAT)
    }

    #[test]
    fn straight_down_off_centre_lands_to_the_side() {
        // 50 m up, camera straight down, right edge of a 60° wide picture:
        // tan(30°) * 50 = 28.9 m to the right of the nose (east, heading north).
        let (p, y) = aim_from_image(0.0, -90.0, 0.0, 1.0, 0.0, 60.0, 40.0);
        let pt = locate(60.0, 10.0, FLAT + 50.0, p, y, &flat).unwrap();
        assert!(
            (pt.dist_m - 50.0 * 30f64.to_radians().tan()).abs() < 0.5,
            "{pt:?}"
        );
        assert!((crate::geo::bearing(60.0, 10.0, pt.lat, pt.lon) - 90.0).abs() < 1.0);
    }

    #[test]
    fn looking_down_45_degrees_lands_as_far_as_it_is_high() {
        let (lat, lon) = (60.0, 10.0);
        let p = locate(lat, lon, FLAT + 100.0, -45.0, 90.0, &flat).unwrap();
        assert!((p.dist_m - 100.0).abs() < 0.5, "{p:?}");
        assert!((p.slant_m - 100.0 * 2f64.sqrt()).abs() < 0.5);
        assert!((crate::geo::bearing(lat, lon, p.lat, p.lon) - 90.0).abs() < 0.1);
        assert_eq!(p.ground_amsl, FLAT);
        // 1° of pitch at 45°: 100 / tan(44°) - 100 ≈ 3.6 m; 1° of heading ≈ 1.7 m.
        let s = p.spread_m.unwrap();
        assert!((s - 3.55).abs() < 0.3, "{s}");
    }

    #[test]
    fn straight_down_is_under_the_vehicle() {
        let p = locate(-35.0, 149.0, FLAT + 50.0, -90.0, 0.0, &flat).unwrap();
        assert!(p.dist_m < 0.01 && (p.slant_m - 50.0).abs() < 0.01, "{p:?}");
    }

    #[test]
    fn a_hill_stops_the_ray_early() {
        // Ground rises 0.2 m per metre east of lon 10.0005 (about 27 m east at 60°N).
        let hill = |_la: f64, lo: f64| {
            let east = (lo - 10.0).to_radians() * R * 60f64.to_radians().cos();
            Some(if east > 27.8 {
                FLAT + 0.2 * (east - 27.8)
            } else {
                FLAT
            })
        };
        let p = locate(60.0, 10.0, FLAT + 30.0, -10.0, 90.0, &hill).unwrap();
        // Flat ground would be 170 m away; the slope meets the ray sooner:
        // 30 - d tan10° = 0.2 (d - 27.8) -> d = 35.56 / 0.3763 ≈ 94.5 m.
        assert!((p.dist_m - 94.5).abs() < 0.3, "{p:?}");
        assert!((p.ground_amsl - (FLAT + 0.2 * (p.dist_m - 27.8))).abs() < 0.5);
    }

    #[test]
    fn refuses_what_it_cannot_know() {
        assert_eq!(
            locate(0.0, 0.0, FLAT + 10.0, 5.0, 0.0, &flat),
            Err(NoPoint::NoGround)
        );
        assert_eq!(
            locate(0.0, 0.0, FLAT - 1.0, -30.0, 0.0, &flat),
            Err(NoPoint::BelowGround)
        );
        assert_eq!(
            locate(0.0, 0.0, FLAT + 10.0, -30.0, 0.0, &|_, _| None),
            Err(NoPoint::NoTerrain)
        );
        // Heights missing part way along.
        let edge = |la: f64, _: f64| (la < 0.0001).then_some(FLAT);
        assert_eq!(
            locate(0.0, 0.0, FLAT + 100.0, -5.0, 0.0, &edge),
            Err(NoPoint::NoTerrain)
        );
    }

    #[test]
    fn near_the_horizon_the_spread_says_so() {
        // 2° down from 50 m: 1.4 km away, and 1° more or less moves it by ~0.5-1.4 km.
        let p = locate(0.0, 0.0, FLAT + 50.0, -2.0, 0.0, &flat).unwrap();
        assert!((p.dist_m - 50.0 / 2f64.to_radians().tan()).abs() < 3.0);
        let s = p.spread_m.unwrap();
        assert!(s > 400.0, "{s}");
        // At 1° down the -1° ray is level and never lands: no spread.
        let p = locate(0.0, 0.0, FLAT + 50.0, -1.0, 0.0, &flat).unwrap();
        assert_eq!(p.spread_m, None);
    }
}
