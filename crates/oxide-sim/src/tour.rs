//! Demo mode: a scripted show for the simulated vehicle, so every part of the
//! ground station has something to show without hardware.
//!
//! The lead vehicle boots like a real autopilot (boot banner, EKF and GPS
//! notices, a pre-arm failure until the GPS gets a fix), then flies a mission
//! on its own: arm, takeoff, waypoints, a timed loiter and RTL, with a GPS
//! glitch and a low-battery warning on the way. After landing it waits and
//! flies again. Wingmen fly the same mission from their own home, a few seconds
//! apart. An ADS-B helicopter crosses close to the lead every few minutes.
//!
//! The script stops flying a vehicle as soon as the ground station commands it
//! (mode, arm, takeoff, a mission upload...): from then on it is flown by hand.

use mavlink::dialects::ardupilotmega::*;

use super::{home_item, offset_ll, Item, Vehicle, AUTO, LOITER, STABILIZE};

/// What a simulated vehicle does in demo mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TourRole {
    /// The main vehicle: boot narrative, mission, warnings and ADS-B traffic.
    Lead,
    /// A fleet member (1-based): flies the mission behind the lead.
    Wingman(u8),
}

/// First flight starts this many seconds after boot (the lead's GPS is fixed by then).
const FIRST_FLIGHT: f32 = 24.0;
/// A wingman takes off this much later than the one before it.
const WINGMAN_STAGGER: f32 = 7.0;
/// Time on the ground between flights.
const TURNAROUND: f32 = 25.0;
/// The lead starts each flight with this battery, so the low warning shows in flight.
const LEAD_BATTERY: f32 = 0.52;
const LOW_BATTERY: f32 = 0.35;
/// An ADS-B helicopter passes close to the lead this often (seconds), first at INTRUDER_FIRST.
const INTRUDER_EVERY: f32 = 170.0;
const INTRUDER_FIRST: f32 = 55.0;
/// It flies this far before and after its closest point (m), at this speed (m/s).
const INTRUDER_HALF: f32 = 3000.0;
const INTRUDER_SPEED: f32 = 55.0;

/// Boot messages of the lead: seconds after start, severity, text.
const BOOT: &[(f32, MavSeverity, &str)] = &[
    (
        0.2,
        MavSeverity::MAV_SEVERITY_INFO,
        "ArduCopter V4.6.0 (demo)",
    ),
    (0.2, MavSeverity::MAV_SEVERITY_INFO, "ChibiOS: 6a85082c"),
    (
        0.3,
        MavSeverity::MAV_SEVERITY_INFO,
        "CubeOrangePlus 003A0021 3532510F 33373835",
    ),
    (0.4, MavSeverity::MAV_SEVERITY_INFO, "RCOut: PWM:1-12"),
    (
        0.5,
        MavSeverity::MAV_SEVERITY_INFO,
        "IMU0: fast sampling enabled 8.0kHz/2.0kHz",
    ),
    (0.6, MavSeverity::MAV_SEVERITY_INFO, "Frame: QUAD/X"),
    (
        1.4,
        MavSeverity::MAV_SEVERITY_INFO,
        "GPS 1: detected u-blox at 230400 baud",
    ),
    (2.0, MavSeverity::MAV_SEVERITY_INFO, "EKF3 IMU0 initialised"),
    (2.0, MavSeverity::MAV_SEVERITY_INFO, "EKF3 IMU1 initialised"),
    (2.2, MavSeverity::MAV_SEVERITY_INFO, "AHRS: EKF3 active"),
    (
        3.0,
        MavSeverity::MAV_SEVERITY_INFO,
        "EKF3 IMU0 tilt alignment complete",
    ),
    (
        3.0,
        MavSeverity::MAV_SEVERITY_INFO,
        "EKF3 IMU1 tilt alignment complete",
    ),
    (
        3.6,
        MavSeverity::MAV_SEVERITY_INFO,
        "EKF3 IMU0 MAG0 initial yaw alignment complete",
    ),
    (
        3.6,
        MavSeverity::MAV_SEVERITY_INFO,
        "EKF3 IMU1 MAG0 initial yaw alignment complete",
    ),
    (
        4.5,
        MavSeverity::MAV_SEVERITY_CRITICAL,
        "PreArm: GPS 1: Bad fix",
    ),
    (9.0, MavSeverity::MAV_SEVERITY_INFO, "EKF3 IMU0 origin set"),
    (
        9.4,
        MavSeverity::MAV_SEVERITY_INFO,
        "EKF3 IMU0 is using GPS",
    ),
    (
        9.4,
        MavSeverity::MAV_SEVERITY_INFO,
        "EKF3 IMU1 is using GPS",
    ),
    (
        10.0,
        MavSeverity::MAV_SEVERITY_INFO,
        "Field Elevation Set: 30m",
    ),
];

/// GPS getting its fix: seconds after start, fix, satellites, HDOP x100.
const GPS: &[(f32, GpsFixType, u8, u16)] = &[
    (0.0, GpsFixType::GPS_FIX_TYPE_NO_FIX, 3, 9999),
    (5.0, GpsFixType::GPS_FIX_TYPE_2D_FIX, 6, 380),
    (8.0, GpsFixType::GPS_FIX_TYPE_3D_FIX, 10, 190),
    (11.0, GpsFixType::GPS_FIX_TYPE_DGPS, 14, 110),
    (14.0, GpsFixType::GPS_FIX_TYPE_RTK_FLOAT, 17, 80),
    (18.0, GpsFixType::GPS_FIX_TYPE_RTK_FIXED, 19, 62),
];

/// The demo mission, relative to the vehicle's home: north and east (m),
/// altitude above home (m). Waypoints, then a 12 s loiter, then home.
const ROUTE: &[(MavCmd, f32, f32, f32, f32)] = &[
    (MavCmd::MAV_CMD_NAV_TAKEOFF, 0.0, 0.0, 40.0, 0.0),
    (MavCmd::MAV_CMD_NAV_WAYPOINT, 120.0, 60.0, 40.0, 0.0),
    (MavCmd::MAV_CMD_NAV_WAYPOINT, 230.0, 250.0, 50.0, 0.0),
    (MavCmd::MAV_CMD_NAV_WAYPOINT, 90.0, 430.0, 50.0, 0.0),
    (MavCmd::MAV_CMD_NAV_LOITER_TIME, -90.0, 330.0, 45.0, 12.0),
    (MavCmd::MAV_CMD_NAV_WAYPOINT, -160.0, 120.0, 40.0, 0.0),
    (MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH, 0.0, 0.0, 0.0, 0.0),
];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Phase {
    Ground,
    Flying,
}

/// The intruder's straight pass: the point it passes closest to, its track and start time.
#[derive(Debug, Clone, Copy)]
struct Pass {
    lat: f64,
    lon: f64,
    alt_amsl: f32,
    track: f32,
    start: f32,
}

pub(crate) struct Tour {
    role: TourRole,
    /// The script flies the vehicle until the ground station commands it.
    scripted: bool,
    /// Seconds since the simulator started.
    t: f32,
    next_boot: usize,
    gps_stage: usize,
    phase: Phase,
    /// When the next flight starts.
    next_flight: f32,
    /// The mission item last announced ("Mission: 2 WP").
    announced: u16,
    glitch_until: Option<f32>,
    glitched: bool,
    low_said: bool,
    /// When the battery is swapped after a landing.
    swap_at: Option<f32>,
    pass: Option<Pass>,
    next_pass: f32,
    next_adsb: f32,
}

impl Tour {
    pub(crate) fn new(role: TourRole) -> Self {
        let first = match role {
            TourRole::Lead => FIRST_FLIGHT,
            TourRole::Wingman(i) => FIRST_FLIGHT + WINGMAN_STAGGER * i as f32,
        };
        Self {
            role,
            scripted: true,
            t: 0.0,
            next_boot: 0,
            gps_stage: 0,
            phase: Phase::Ground,
            next_flight: first,
            announced: 0,
            glitch_until: None,
            glitched: false,
            low_said: false,
            swap_at: None,
            pass: None,
            next_pass: INTRUDER_FIRST,
            next_adsb: 0.0,
        }
    }

    /// The ground station took control: stop flying the script.
    pub(crate) fn release(&mut self) {
        self.scripted = false;
    }

    pub(crate) fn lead(&self) -> bool {
        self.role == TourRole::Lead
    }

    fn start_battery(&self) -> f32 {
        match self.role {
            TourRole::Lead => LEAD_BATTERY,
            TourRole::Wingman(i) => (0.62 + 0.08 * i as f32).min(0.98),
        }
    }
}

/// The demo mission for a vehicle with this home; wingmen fly a little higher.
pub(crate) fn mission(home: (f64, f64, f32), role: TourRole) -> Vec<Item> {
    let up = match role {
        TourRole::Lead => 0.0,
        TourRole::Wingman(i) => 5.0 * i as f32,
    };
    let mut out = vec![home_item(home)];
    for &(command, n, e, alt, p1) in ROUTE {
        let (lat, lon) = offset_ll(home.0, home.1, n, e);
        let at_home = command == MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH;
        out.push(Item {
            command,
            frame: MavFrame::MAV_FRAME_GLOBAL_RELATIVE_ALT,
            p: [p1, 0.0, 0.0, 0.0],
            x: if at_home { 0 } else { (lat * 1e7) as i32 },
            y: if at_home { 0 } else { (lon * 1e7) as i32 },
            z: if at_home { 0.0 } else { alt + up },
        });
    }
    out
}

/// Set up a vehicle for the demo: its mission, battery and a GPS still searching.
pub(crate) fn prepare(v: &mut Vehicle, role: TourRole) {
    let tour = Tour::new(role);
    v.mission = mission(v.home, role);
    v.battery = tour.start_battery();
    let (_, fix, sats, hdop) = GPS[0];
    v.gps = (fix, sats, hdop);
    if role == TourRole::Lead {
        v.texts.clear();
    }
    v.tour = Some(tour);
}

fn item_name(c: MavCmd) -> &'static str {
    match c {
        MavCmd::MAV_CMD_NAV_TAKEOFF => "Takeoff",
        MavCmd::MAV_CMD_NAV_WAYPOINT => "WP",
        MavCmd::MAV_CMD_NAV_SPLINE_WAYPOINT => "SplineWP",
        MavCmd::MAV_CMD_NAV_LOITER_TIME => "LoitTime",
        MavCmd::MAV_CMD_NAV_RETURN_TO_LAUNCH => "RTL",
        MavCmd::MAV_CMD_NAV_LAND => "Land",
        _ => "Cmd",
    }
}

/// Advance the demo by `dt` seconds. Returns extra messages to send (ADS-B traffic).
pub(crate) fn tick(v: &mut Vehicle, dt: f32) -> Vec<MavMessage> {
    let Some(mut tour) = v.tour.take() else {
        return Vec::new();
    };
    tour.t += dt;
    let out = step(&mut tour, v);
    v.tour = Some(tour);
    out
}

fn step(tr: &mut Tour, v: &mut Vehicle) -> Vec<MavMessage> {
    let t = tr.t;
    let lead = tr.lead();

    // Boot narrative (the lead only: the others' messages are not shown anyway).
    if lead {
        while let Some(&(at, sev, text)) = BOOT.get(tr.next_boot) {
            if at > t {
                break;
            }
            v.say(sev, text);
            tr.next_boot += 1;
        }
    }
    // The GPS gets its fix; a glitch takes it back to a plain 3D fix for a moment.
    while let Some(&(at, fix, sats, hdop)) = GPS.get(tr.gps_stage) {
        if at > t {
            break;
        }
        if tr.glitch_until.is_none() {
            v.gps = (fix, sats, hdop);
        }
        tr.gps_stage += 1;
    }
    if let Some(until) = tr.glitch_until {
        if t >= until {
            tr.glitch_until = None;
            let (_, fix, sats, hdop) = GPS[tr.gps_stage.saturating_sub(1)];
            v.gps = (fix, sats, hdop);
            v.say(MavSeverity::MAV_SEVERITY_CRITICAL, "GPS Glitch cleared");
        }
    }

    // Battery warning, as ArduPilot words it.
    if v.armed && !tr.low_said && v.battery < LOW_BATTERY {
        tr.low_said = true;
        if lead {
            let volts = 13.2 + 3.6 * v.battery;
            let used = ((1.0 - v.battery) * 5200.0) as u32;
            v.say(
                MavSeverity::MAV_SEVERITY_CRITICAL,
                format!("Battery 1 is low {volts:.2}V used {used} mAh"),
            );
        }
    }

    if tr.scripted {
        fly_script(tr, v, t, lead);
    }

    // ADS-B: a helicopter crossing near the lead, whoever flies it.
    let mut out = Vec::new();
    if lead {
        if t >= tr.next_pass {
            tr.next_pass = t + INTRUDER_EVERY;
            tr.pass = Some(plan_pass(v, t));
        }
        if t >= tr.next_adsb {
            tr.next_adsb = t + 1.0;
            if let Some(p) = tr.pass {
                match intruder(&p, t) {
                    Some(m) => out.push(m),
                    None => tr.pass = None,
                }
            }
        }
    }
    out
}

fn fly_script(tr: &mut Tour, v: &mut Vehicle, t: f32, lead: bool) {
    match tr.phase {
        Phase::Ground => {
            if let Some(at) = tr.swap_at {
                if t >= at {
                    tr.swap_at = None;
                    v.battery = tr.start_battery();
                    tr.low_said = false;
                }
            }
            // A pilot flips the mode switch to Loiter a few seconds before arming.
            if t >= tr.next_flight - 5.0 && v.mode == STABILIZE && !v.armed {
                v.mode = LOITER;
            }
            if t >= tr.next_flight && !v.armed {
                if v.mission.len() < 2 {
                    v.mission = mission(v.home, tr.role);
                }
                v.armed = true;
                v.say(MavSeverity::MAV_SEVERITY_INFO, "Arming motors");
                v.set_mode(AUTO);
                tr.phase = Phase::Flying;
                tr.announced = 0;
                tr.glitched = false;
            }
        }
        Phase::Flying => {
            if v.mode == AUTO && v.wp != tr.announced {
                tr.announced = v.wp;
                if let Some(it) = v.mission.get(v.wp as usize) {
                    let text = format!("Mission: {} {}", v.wp, item_name(it.command));
                    v.say(MavSeverity::MAV_SEVERITY_INFO, text);
                }
                // Halfway round, the GPS has a moment.
                if lead && v.wp == 4 && !tr.glitched {
                    tr.glitched = true;
                    tr.glitch_until = Some(t + 5.0);
                    v.gps = (GpsFixType::GPS_FIX_TYPE_3D_FIX, 8, 260);
                    v.say(
                        MavSeverity::MAV_SEVERITY_CRITICAL,
                        "GPS Glitch or Compass error",
                    );
                }
            }
            if !v.armed {
                tr.phase = Phase::Ground;
                tr.next_flight = t + TURNAROUND;
                tr.swap_at = Some(t + TURNAROUND * 0.5);
                v.mode = LOITER;
                v.wp = 0;
            }
        }
    }
}

/// A pass that starts now, crossing 350 m north of the lead, 90 m above it.
fn plan_pass(v: &Vehicle, t: f32) -> Pass {
    let (lat, lon) = offset_ll(v.lat, v.lon, 350.0, 0.0);
    Pass {
        lat,
        lon,
        alt_amsl: v.home.2 + v.alt.max(40.0) + 90.0,
        track: 70.0,
        start: t,
    }
}

/// The intruder's ADSB_VEHICLE at time `t`, or None once the pass is over.
fn intruder(p: &Pass, t: f32) -> Option<MavMessage> {
    let s = -INTRUDER_HALF + (t - p.start) * INTRUDER_SPEED;
    if s > INTRUDER_HALF {
        return None;
    }
    let (sn, cs) = p.track.to_radians().sin_cos();
    let (lat, lon) = offset_ll(p.lat, p.lon, s * cs, s * sn);
    let mut callsign = [0u8; 9];
    callsign[..6].copy_from_slice(b"LNOHA ");
    // Ease down a little as it approaches.
    let descent = if s < 0.0 { -1.5 } else { 0.0 };
    let alt = p.alt_amsl - descent * (s / INTRUDER_SPEED).min(0.0);
    Some(MavMessage::ADSB_VEHICLE(ADSB_VEHICLE_DATA {
        ICAO_address: 0x47_83_A1,
        lat: (lat * 1e7) as i32,
        lon: (lon * 1e7) as i32,
        altitude: (alt * 1000.0) as i32,
        heading: (p.track * 100.0) as u16,
        hor_velocity: (INTRUDER_SPEED * 100.0) as u16,
        ver_velocity: (descent * 100.0) as i16,
        flags: AdsbFlags::ADSB_FLAGS_VALID_COORDS
            | AdsbFlags::ADSB_FLAGS_VALID_ALTITUDE
            | AdsbFlags::ADSB_FLAGS_VALID_HEADING
            | AdsbFlags::ADSB_FLAGS_VALID_VELOCITY
            | AdsbFlags::ADSB_FLAGS_VALID_CALLSIGN
            | AdsbFlags::ADSB_FLAGS_SIMULATED,
        squawk: 7000,
        altitude_type: AdsbAltitudeType::ADSB_ALTITUDE_TYPE_GEOMETRIC,
        callsign: callsign.into(),
        emitter_type: AdsbEmitterType::ADSB_EMITTER_TYPE_ROTOCRAFT,
        tslc: 1,
    }))
}

/// Distance in metres between two positions (for tests).
#[cfg(test)]
fn dist(a: (f64, f64), b: (f64, f64)) -> f32 {
    let (n, e) = super::ne_offset(a.0, a.1, b.0, b.1);
    (n * n + e * e).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SimOptions;

    fn vehicle(role: TourRole) -> Vehicle {
        let mut v = Vehicle::new(&SimOptions::default());
        prepare(&mut v, role);
        v
    }

    /// Run the vehicle and the script for `secs`, collecting texts and ADS-B.
    fn run(v: &mut Vehicle, secs: f32) -> (Vec<String>, Vec<MavMessage>) {
        let dt = 0.04;
        let mut texts = Vec::new();
        let mut adsb = Vec::new();
        let mut t = 0.0;
        while t < secs {
            v.step(dt);
            adsb.extend(tick(v, dt));
            texts.extend(v.texts.drain(..).map(|(_, s)| s));
            t += dt;
        }
        (texts, adsb)
    }

    #[test]
    fn lead_boots_then_flies_the_mission_home_and_again() {
        let mut v = vehicle(TourRole::Lead);
        assert_eq!(v.gps.0, GpsFixType::GPS_FIX_TYPE_NO_FIX);
        let (boot, _) = run(&mut v, 20.0);
        assert!(boot.iter().any(|s| s.starts_with("ArduCopter")));
        assert!(boot.iter().any(|s| s.starts_with("PreArm")));
        assert_eq!(v.gps.0, GpsFixType::GPS_FIX_TYPE_RTK_FIXED);
        assert!(!v.armed);

        // Fly until landed (about three and a half minutes).
        let (mut flight, mut adsb) = (Vec::new(), Vec::new());
        for _ in 0..400 {
            let (t, a) = run(&mut v, 1.0);
            flight.extend(t);
            adsb.extend(a);
            if flight.iter().any(|s| s == "Land complete, disarming") {
                break;
            }
        }
        for want in [
            "Arming motors",
            "Mission: 1 Takeoff",
            "Mission: 5 LoitTime",
            "GPS Glitch or Compass error",
            "GPS Glitch cleared",
            "Land complete, disarming",
        ] {
            assert!(
                flight.iter().any(|s| s == want),
                "missing {want:?} in {flight:?}"
            );
        }
        assert!(flight.iter().any(|s| s.starts_with("Battery 1 is low")));
        assert!(!v.armed, "landed after the mission");
        assert!(dist((v.lat, v.lon), (v.home.0, v.home.1)) < 3.0);

        // The helicopter passes within a few hundred metres.
        assert!(!adsb.is_empty());
        // ... and the next flight starts after the turnaround.
        let (again, _) = run(&mut v, TURNAROUND + 5.0);
        assert!(again.iter().any(|s| s == "Arming motors"));
        assert!(v.armed);
    }

    #[test]
    fn script_stops_when_the_ground_station_takes_over() {
        let mut v = vehicle(TourRole::Lead);
        v.tour.as_mut().unwrap().release();
        run(&mut v, FIRST_FLIGHT + 5.0);
        assert!(!v.armed);
    }

    #[test]
    fn wingmen_start_later_and_fly_higher() {
        let mut w = vehicle(TourRole::Wingman(2));
        let lead_takeoff = &mission(w.home, TourRole::Lead)[1];
        assert!(w.mission[1].z > lead_takeoff.z);
        run(&mut w, FIRST_FLIGHT + 1.0);
        assert!(!w.armed);
        run(&mut w, 2.0 * WINGMAN_STAGGER);
        assert!(w.armed);
    }

    #[test]
    fn intruder_passes_close_then_goes() {
        let v = vehicle(TourRole::Lead);
        let p = plan_pass(&v, 0.0);
        let mid = INTRUDER_HALF / INTRUDER_SPEED;
        let Some(MavMessage::ADSB_VEHICLE(a)) = intruder(&p, mid) else {
            panic!("no intruder");
        };
        let d = dist((a.lat as f64 / 1e7, a.lon as f64 / 1e7), (v.lat, v.lon));
        assert!(d < 400.0, "closest {d} m");
        assert!(intruder(&p, 2.0 * mid + 2.0).is_none());
    }
}
