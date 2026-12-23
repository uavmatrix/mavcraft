//! Every telemetry value in the range and units the UI expects, checked
//! against a real autopilot: headings and bearings 0..360 like the HUD,
//! "unknown" markers (UINT8_MAX satellites, -1 %) not shown as numbers,
//! altitudes in metres (not mm), and the heading agreeing with the attitude.
#![allow(dead_code)]

use mavcraft_core::state::Telemetry;

fn compass(what: &str, v: f32, bad: &mut Vec<String>) {
    if !(0.0..360.0).contains(&v) {
        bad.push(format!("{what} {v} outside 0..360"));
    }
}

/// What is wrong with this snapshot; empty when it all makes sense.
pub fn problems(t: &Telemetry) -> Vec<String> {
    let mut bad = Vec::new();
    let pi = std::f32::consts::PI + 1e-3;
    for (n, v) in [("roll", t.roll), ("pitch", t.pitch), ("yaw", t.yaw)] {
        if !(-pi..=pi).contains(&v) {
            bad.push(format!("{n} {v} rad outside ±π"));
        }
    }
    compass("heading", t.heading, &mut bad);
    if t.has_nav {
        compass("nav_bearing", t.nav_bearing, &mut bad);
        compass("target_bearing", t.target_bearing, &mut bad);
    }
    if t.has_cog {
        compass("cog", t.cog, &mut bad);
    }
    if t.has_wind {
        compass("wind_dir", t.wind_dir, &mut bad);
    }
    // The heading is where the nose points: the same as the attitude's yaw.
    // They come in two messages: in a turn (a plane on its takeoff run turns
    // 25 deg/s) the older one may be up to a second behind on a busy machine.
    let yaw = t.yaw.to_degrees().rem_euclid(360.0);
    let d = ((t.heading - yaw + 540.0).rem_euclid(360.0) - 180.0).abs();
    if d > 15.0 + t.yawspeed.to_degrees().abs() {
        bad.push(format!(
            "heading {} but yaw {yaw}, turning {} deg/s",
            t.heading,
            t.yawspeed.to_degrees()
        ));
    }
    if t.gps_sats > 64 {
        bad.push(format!("gps_sats {}", t.gps_sats));
    }
    if !(0.0..=99.99).contains(&t.gps_hdop) {
        bad.push(format!("gps_hdop {}", t.gps_hdop));
    }
    if !(-1..=100).contains(&t.battery_remaining) {
        bad.push(format!("battery_remaining {}", t.battery_remaining));
    }
    if !(0.0..=100.0).contains(&t.battery_voltage) {
        bad.push(format!("battery_voltage {}", t.battery_voltage));
    }
    if !(0.0..=500.0).contains(&t.battery_current) {
        bad.push(format!("battery_current {}", t.battery_current));
    }
    if t.throttle > 100 {
        bad.push(format!("throttle {}", t.throttle));
    }
    // Per mille on the wire, so % here. PX4 SITL reports a little over 100 %
    // (its load is CPU time over simulated time); 10x that means bad scaling.
    if !(0.0..=200.0).contains(&t.cpu_load) {
        bad.push(format!("cpu_load {}", t.cpu_load));
    }
    if t.has_position {
        if t.lat.abs() > 90.0 || t.lon.abs() > 180.0 {
            bad.push(format!("position {} {}", t.lat, t.lon));
        }
        // Metres, all three: MSL = home + height above home.
        if t.has_home && (t.alt_msl - t.alt_rel - t.home_alt).abs() > 5.0 {
            bad.push(format!(
                "alt_msl {} != home_alt {} + alt_rel {}",
                t.alt_msl, t.home_alt, t.alt_rel
            ));
        }
        if t.has_home && !(0.0..50_000.0).contains(&t.dist_to_home) {
            bad.push(format!("dist_to_home {}", t.dist_to_home));
        }
    }
    if !(0.0..=200.0).contains(&t.groundspeed) || !(0.0..=200.0).contains(&t.airspeed) {
        bad.push(format!("speeds {} {}", t.groundspeed, t.airspeed));
    }
    for (i, &v) in t.rc.iter().enumerate() {
        if v != 0 && !(500..=2600).contains(&v) {
            bad.push(format!("rc{} {v}", i + 1));
        }
    }
    for (i, &v) in t.servo.iter().enumerate() {
        if v != 0 && !(500..=2600).contains(&v) {
            bad.push(format!("servo{} {v}", i + 1));
        }
    }
    bad
}

/// Panics with every problem in the snapshot.
#[track_caller]
pub fn check(t: &Telemetry) {
    let bad = problems(t);
    assert!(bad.is_empty(), "telemetry out of range: {bad:#?}");
}
