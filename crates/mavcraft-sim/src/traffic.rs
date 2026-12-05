//! Simulated ADS-B traffic around home, sent as `ADSB_VEHICLE` like an
//! ArduPilot vehicle with an ADS-B receiver: a few airliners passing high
//! overhead, a light aircraft orbiting, a glider, a drone, and a helicopter that crosses close
//! to home at low level about every three minutes (so the proximity warning
//! can be seen in the demo).

use mavlink::dialects::ardupilotmega::*;

struct Plane {
    icao: u32,
    callsign: &'static str,
    emitter: AdsbEmitterType,
    /// Metres MSL.
    alt: f32,
    /// m/s.
    speed: f32,
    path: Path,
}

enum Path {
    /// Back and forth along a line through (n, e) at `track`, `half` metres each way.
    Line {
        n: f32,
        e: f32,
        track: f32,
        half: f32,
    },
    /// Circle around home.
    Orbit { r: f32 },
}

const PLANES: &[Plane] = &[
    Plane {
        icao: 0x4CA2D6,
        callsign: "SAS4417",
        emitter: AdsbEmitterType::ADSB_EMITTER_TYPE_HEAVY,
        alt: 10_970.0,
        speed: 230.0,
        path: Path::Line {
            n: 2_000.0,
            e: 0.0,
            track: 75.0,
            half: 40_000.0,
        },
    },
    Plane {
        icao: 0x47825A,
        callsign: "NOZ7HK",
        emitter: AdsbEmitterType::ADSB_EMITTER_TYPE_LARGE,
        alt: 6_100.0,
        speed: 190.0,
        path: Path::Line {
            n: -6_000.0,
            e: 3_000.0,
            track: 200.0,
            half: 30_000.0,
        },
    },
    Plane {
        icao: 0x4AC9E1,
        callsign: "WIF52Y",
        emitter: AdsbEmitterType::ADSB_EMITTER_TYPE_SMALL,
        alt: 2_400.0,
        speed: 140.0,
        path: Path::Line {
            n: 8_000.0,
            e: -4_000.0,
            track: 320.0,
            half: 25_000.0,
        },
    },
    Plane {
        icao: 0x478F11,
        callsign: "LNTOR",
        emitter: AdsbEmitterType::ADSB_EMITTER_TYPE_LIGHT,
        alt: 450.0,
        speed: 45.0,
        path: Path::Orbit { r: 2_600.0 },
    },
    Plane {
        icao: 0x4791B2,
        callsign: "LNGDX",
        emitter: AdsbEmitterType::ADSB_EMITTER_TYPE_GLIDER,
        alt: 900.0,
        speed: 28.0,
        path: Path::Line {
            n: -3_500.0,
            e: -2_500.0,
            track: 60.0,
            half: 3_000.0,
        },
    },
    Plane {
        icao: 0x47F00D,
        callsign: "DRONE1",
        emitter: AdsbEmitterType::ADSB_EMITTER_TYPE_UAV,
        alt: 110.0,
        speed: 12.0,
        path: Path::Line {
            n: 3_800.0,
            e: -1_200.0,
            track: 100.0,
            half: 800.0,
        },
    },
    Plane {
        icao: 0x47A0C3,
        callsign: "LNOHX",
        emitter: AdsbEmitterType::ADSB_EMITTER_TYPE_ROTOCRAFT,
        alt: 110.0,
        speed: 55.0,
        path: Path::Line {
            n: 0.0,
            e: 350.0,
            track: 10.0,
            half: 5_000.0,
        },
    },
];

/// Every simulated aircraft at `t` seconds, around `home` (lat, lon).
pub fn adsb_at(t: f32, home: (f64, f64)) -> Vec<MavMessage> {
    PLANES
        .iter()
        .map(|p| {
            let (dn, de, trk) = match p.path {
                Path::Line { n, e, track, half } => {
                    // Triangle wave: out along the track, then back.
                    let period = 4.0 * half / p.speed;
                    let ph = (t % period) / period;
                    let (s, dir) = if ph < 0.5 {
                        (-half + ph * 4.0 * half, track)
                    } else {
                        (half - (ph - 0.5) * 4.0 * half, (track + 180.0) % 360.0)
                    };
                    let (sn, cs) = track.to_radians().sin_cos();
                    (n + s * cs, e + s * sn, dir)
                }
                Path::Orbit { r } => {
                    let a = t * p.speed / r;
                    (r * a.cos(), r * a.sin(), (a.to_degrees() + 90.0) % 360.0)
                }
            };
            let (lat, lon) = super::offset_ll(home.0, home.1, dn, de);
            let mut cs = [0u8; 9];
            cs[..p.callsign.len()].copy_from_slice(p.callsign.as_bytes());
            MavMessage::ADSB_VEHICLE(ADSB_VEHICLE_DATA {
                ICAO_address: p.icao,
                lat: (lat * 1e7) as i32,
                lon: (lon * 1e7) as i32,
                altitude: (p.alt * 1000.0) as i32,
                heading: (trk * 100.0) as u16,
                hor_velocity: (p.speed * 100.0) as u16,
                ver_velocity: 0,
                flags: AdsbFlags::ADSB_FLAGS_VALID_COORDS
                    | AdsbFlags::ADSB_FLAGS_VALID_ALTITUDE
                    | AdsbFlags::ADSB_FLAGS_VALID_HEADING
                    | AdsbFlags::ADSB_FLAGS_VALID_VELOCITY
                    | AdsbFlags::ADSB_FLAGS_VALID_CALLSIGN
                    | AdsbFlags::ADSB_FLAGS_SIMULATED,
                squawk: 7000,
                altitude_type: AdsbAltitudeType::ADSB_ALTITUDE_TYPE_GEOMETRIC,
                callsign: cs.into(),
                emitter_type: p.emitter,
                tslc: 0,
            })
        })
        .collect()
}
