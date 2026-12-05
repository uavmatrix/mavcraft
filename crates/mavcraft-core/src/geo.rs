//! Small-distance geodesy on a sphere: distance, bearing and offsetting a
//! point. Good to well under a metre over the few kilometres a ground
//! station deals with.

const R: f64 = 6_371_000.0;

/// Metres between two points.
pub fn distance(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    crate::state::haversine_m(lat1, lon1, lat2, lon2)
}

/// Initial bearing from the first point to the second, degrees 0..360.
pub fn bearing(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let (p1, p2) = (lat1.to_radians(), lat2.to_radians());
    let dl = (lon2 - lon1).to_radians();
    let y = dl.sin() * p2.cos();
    let x = p1.cos() * p2.sin() - p1.sin() * p2.cos() * dl.cos();
    (y.atan2(x).to_degrees() + 360.0) % 360.0
}

/// The point `dist` metres from `(lat, lon)` towards `bearing` degrees.
pub fn offset(lat: f64, lon: f64, bearing: f64, dist: f64) -> (f64, f64) {
    let d = dist / R;
    let b = bearing.to_radians();
    let p1 = lat.to_radians();
    let l1 = lon.to_radians();
    let p2 = (p1.sin() * d.cos() + p1.cos() * d.sin() * b.cos()).asin();
    let l2 = l1 + (b.sin() * d.sin() * p1.cos()).atan2(d.cos() - p1.sin() * p2.sin());
    (p2.to_degrees(), (l2.to_degrees() + 540.0) % 360.0 - 180.0)
}

/// Difference between two angles in degrees, -180..180.
pub fn angle_diff(a: f64, b: f64) -> f64 {
    (a - b + 540.0) % 360.0 - 180.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offset_round_trips() {
        for b in [0.0, 45.0, 135.0, 270.0, 359.0] {
            let (lat, lon) = offset(-35.36, 149.16, b, 250.0);
            assert!((distance(-35.36, 149.16, lat, lon) - 250.0).abs() < 0.01);
            assert!(angle_diff(bearing(-35.36, 149.16, lat, lon), b).abs() < 0.01);
        }
    }

    #[test]
    fn angle_diff_wraps() {
        assert_eq!(angle_diff(10.0, 350.0), 20.0);
        assert_eq!(angle_diff(350.0, 10.0), -20.0);
    }
}
