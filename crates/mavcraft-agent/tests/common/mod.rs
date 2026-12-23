//! Shared helpers for the agent tests: vehicles built by hand, a seeded
//! random source (so every failure replays), and the fingerprints the
//! recipes cover plus the ones they must refuse.

#![allow(dead_code)]

use mavcraft_agent::{Fingerprint, VehicleView};
use mavcraft_core::autopilot::{Firmware, Flavor, Kind, VehicleClass};
use mavcraft_core::fleet::LinkHealth;

pub const HOME: (f64, f64) = (-35.363262, 149.165237);

/// HEARTBEAT types used below.
pub const QUAD: u32 = 2;
pub const FIXED_WING: u32 = 1;
pub const GROUND_ROVER: u32 = 10;
pub const SUBMARINE: u32 = 12;
pub const VTOL_QUAD: u32 = 20;
pub const HELI: u32 = 4;
pub const SURFACE_BOAT: u32 = 11;

/// A fingerprint and the command table the core builds for it.
pub fn fingerprint(
    fw: Firmware,
    flavor: Flavor,
    class: VehicleClass,
    mav_type: u32,
    q: Option<f64>,
    version: Option<&str>,
) -> Fingerprint {
    let kind = Kind::new(fw, class, mav_type, q).with_flavor(flavor);
    Fingerprint {
        firmware: fw,
        flavor: kind.flavor,
        class,
        vtol: kind.vtol,
        mav_type,
        version: version.map(str::to_string),
        release: Some(255),
    }
}

/// A healthy simulator on the ground at home with a 3D fix and full battery.
pub fn view(sysid: u8, fp: Fingerprint) -> VehicleView {
    let commands = Kind {
        firmware: fp.firmware,
        class: fp.class,
        vtol: fp.vtol,
        flavor: fp.flavor,
        heli: false,
    }
    .commands();
    VehicleView {
        sysid,
        name: None,
        link: "sim".into(),
        fingerprint: fp,
        simulator: Some(true),
        commands,
        health: LinkHealth::Ok,
        age_ms: 100,
        high_latency: false,
        mode: "HOLD".into(),
        armed: false,
        airborne: false,
        lat: HOME.0,
        lon: HOME.1,
        has_position: true,
        alt_rel: 0.0,
        climb: 0.0,
        groundspeed: 0.0,
        airspeed: 0.0,
        roll: 0.0,
        pitch: 0.0,
        battery_remaining: 100,
        gps_fix: 3,
        gps_sats: 12,
        has_home: true,
        home_lat: HOME.0,
        home_lon: HOME.1,
        dist_to_home: 0.0,
        mission_state: 0,
        warning: None,
    }
}

pub fn flying(mut v: VehicleView, alt: f32) -> VehicleView {
    v.armed = true;
    v.airborne = true;
    v.alt_rel = alt;
    v
}

/// Every kind of vehicle the gate must handle, named for the golden table:
/// the proven fingerprints, plus versions, flavours and classes that must
/// be refused.
pub fn fleet_of_kinds() -> Vec<(&'static str, Fingerprint)> {
    use Firmware::*;
    use VehicleClass::*;
    let s = Flavor::Stock;
    vec![
        (
            "ap-copter-4.6",
            fingerprint(ArduPilot, s, Copter, QUAD, None, Some("4.6.2")),
        ),
        (
            "ap-copter-4.7",
            fingerprint(ArduPilot, s, Copter, QUAD, None, Some("4.7.3")),
        ),
        (
            "ap-copter-4.5",
            fingerprint(ArduPilot, s, Copter, QUAD, None, Some("4.5.7")),
        ),
        (
            "ap-copter-noversion",
            fingerprint(ArduPilot, s, Copter, QUAD, None, None),
        ),
        (
            "ap-heli-4.6",
            fingerprint(ArduPilot, s, Copter, HELI, None, Some("4.6.2")),
        ),
        (
            "ap-plane-4.6",
            fingerprint(ArduPilot, s, Plane, FIXED_WING, Some(0.0), Some("4.6.2")),
        ),
        // The built-in simulator's Plane (4.7.4 beta, 19 Dec 2026).
        (
            "ap-plane-4.7",
            fingerprint(ArduPilot, s, Plane, FIXED_WING, Some(0.0), Some("4.7.4")),
        ),
        // A development build: not proven, so no takeoff.
        (
            "ap-plane-4.8",
            fingerprint(ArduPilot, s, Plane, FIXED_WING, Some(0.0), Some("4.8.0")),
        ),
        (
            "ap-plane-qunknown",
            fingerprint(ArduPilot, s, Plane, FIXED_WING, None, Some("4.6.2")),
        ),
        (
            "ap-quadplane-4.6",
            fingerprint(ArduPilot, s, Plane, FIXED_WING, Some(1.0), Some("4.6.2")),
        ),
        (
            "ap-quadplane-4.7",
            fingerprint(ArduPilot, s, Plane, FIXED_WING, Some(1.0), Some("4.7.3")),
        ),
        (
            "ap-rover-4.6",
            fingerprint(ArduPilot, s, Rover, GROUND_ROVER, None, Some("4.6.2")),
        ),
        (
            "ap-rover-4.7",
            fingerprint(ArduPilot, s, Rover, GROUND_ROVER, None, Some("4.7.3")),
        ),
        (
            "ap-boat-4.6",
            fingerprint(ArduPilot, s, Boat, SURFACE_BOAT, None, Some("4.6.2")),
        ),
        (
            "ap-sub-4.6",
            fingerprint(ArduPilot, s, Sub, SUBMARINE, None, Some("4.6.2")),
        ),
        (
            "px4-copter-1.16",
            fingerprint(Px4, s, Copter, QUAD, None, Some("1.16.0")),
        ),
        // The built-in simulator's PX4 (v1.18.0 SIH).
        (
            "px4-copter-1.18",
            fingerprint(Px4, s, Copter, QUAD, None, Some("1.18.0")),
        ),
        (
            "px4-copter-1.15",
            fingerprint(Px4, s, Copter, QUAD, None, Some("1.15.4")),
        ),
        (
            "px4-vtol-1.16",
            fingerprint(Px4, s, Plane, VTOL_QUAD, None, Some("1.16.0")),
        ),
        (
            "acfly-copter",
            fingerprint(Px4, Flavor::Acfly, Copter, QUAD, None, Some("1.16.0")),
        ),
        ("generic", fingerprint(Generic, s, Other, 0, None, None)),
    ]
}

/// xorshift64*: small, seeded, no dependency.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Rng {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }
    pub fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    pub fn chance(&mut self, pct: u64) -> bool {
        self.next() % 100 < pct
    }
    pub fn pick<'a, T>(&mut self, xs: &'a [T]) -> &'a T {
        &xs[self.below(xs.len())]
    }
    pub fn range(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (self.next() >> 11) as f64 / (1u64 << 53) as f64 * (hi - lo)
    }
    /// A float that is usually sane and sometimes hostile.
    pub fn float(&mut self, lo: f64, hi: f64) -> f64 {
        match self.below(20) {
            0 => f64::NAN,
            1 => f64::INFINITY,
            2 => f64::NEG_INFINITY,
            3 => 0.0,
            4 => -self.range(0.0, 1e6),
            5 => self.range(1e4, 1e9),
            6 => f32::MAX as f64,
            _ => self.range(lo, hi),
        }
    }
}
