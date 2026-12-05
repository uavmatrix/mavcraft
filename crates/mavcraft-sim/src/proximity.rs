//! A simulated 360° proximity sensor (lidar) for Demo mode: a hangar wall and
//! two trees near home, reported like ArduPilot reports its proximity sensor
//! (eight 45° sectors as DISTANCE_SENSOR, ids 10 to 17, sent only while
//! something is in range). Obstacles are only seen below their height, so
//! the radar fills up on takeoff and landing and clears at altitude.

use mavlink::dialects::ardupilotmega::*;
use num_traits::FromPrimitive;

/// What the sensor can measure, m.
pub const MIN_M: f32 = 0.2;
pub const MAX_M: f32 = 20.0;

/// Obstacles: points north/east of home (m), their radius and height (m).
/// The wall is a row of points.
fn obstacles() -> impl Iterator<Item = (f32, f32, f32, f32)> {
    let wall = (0..13).map(|i| (11.0, -6.0 + i as f32, 0.5, 8.0));
    wall.chain([(-6.0, 7.0, 1.2, 12.0), (3.0, -12.0, 1.0, 10.0)])
}

/// The nearest obstacle per 45° sector, body frame (0 = nose), m.
pub fn sectors(north: f32, east: f32, alt: f32, yaw_deg: f32) -> [Option<f32>; 8] {
    let mut out = [None::<f32>; 8];
    for (n, e, r, h) in obstacles() {
        if alt > h {
            continue;
        }
        let (dn, de) = (n - north, e - east);
        let d = (dn.hypot(de) - r).max(MIN_M);
        if d > MAX_M {
            continue;
        }
        let bearing = de.atan2(dn).to_degrees() - yaw_deg;
        let s = (((bearing.rem_euclid(360.0) + 22.5) / 45.0) as usize) % 8;
        out[s] = Some(out[s].map_or(d, |o: f32| o.min(d)));
    }
    out
}

/// DISTANCE_SENSOR for every sector while any sees something, like ArduPilot.
pub fn messages(boot_ms: u32, sectors: &[Option<f32>; 8]) -> Vec<MavMessage> {
    if sectors.iter().all(|s| s.is_none()) {
        return Vec::new();
    }
    sectors
        .iter()
        .enumerate()
        .map(|(i, d)| {
            MavMessage::DISTANCE_SENSOR(DISTANCE_SENSOR_DATA {
                time_boot_ms: boot_ms,
                min_distance: (MIN_M * 100.0) as u16,
                max_distance: (MAX_M * 100.0) as u16,
                current_distance: (d.unwrap_or(MAX_M) * 100.0) as u16,
                mavtype: MavDistanceSensor::MAV_DISTANCE_SENSOR_LASER,
                id: 10 + i as u8,
                orientation: MavSensorOrientation::from_u32(i as u32)
                    .unwrap_or(MavSensorOrientation::MAV_SENSOR_ROTATION_NONE),
                ..Default::default()
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sees_the_wall_ahead_and_not_from_above() {
        // At home, nose north: the wall is 11 m ahead (0.5 m thick).
        let s = sectors(0.0, 0.0, 2.0, 0.0);
        assert!((s[0].unwrap() - 10.5).abs() < 0.1, "{s:?}");
        // The tree south-east, the other tree west-north-west.
        assert!(s[3].is_some() && s[6].is_some(), "{s:?}");
        // Nose east: the wall is on the left.
        let s = sectors(0.0, 0.0, 2.0, 90.0);
        assert!((s[6].unwrap() - 10.5).abs() < 0.1, "{s:?}");
        // Above everything: nothing.
        assert!(sectors(0.0, 0.0, 30.0, 0.0).iter().all(|s| s.is_none()));
        assert!(messages(0, &[None; 8]).is_empty());
        assert_eq!(messages(0, &sectors(0.0, 0.0, 2.0, 0.0)).len(), 8);
    }
}
