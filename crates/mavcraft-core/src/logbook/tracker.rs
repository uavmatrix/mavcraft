//! Turns one vehicle's telemetry into flights: a flight starts when the
//! vehicle arms and ends when it disarms (or its link is gone for good). Only
//! an arming in which the vehicle was airborne for [`MIN_AIR_S`] or more is a
//! flight; bench arming and motor tests are not.
//!
//! "Airborne" is the core's own rule ([`crate::fleet::airborne`]): armed and
//! more than 1 m above home or moving faster than 1 m/s, the same test that
//! refuses a disarm in the air. Ground vehicles count while they drive.

use serde::Serialize;

use crate::state::{haversine_m, Telemetry};

/// Shortest airborne time that makes an arming a flight, seconds.
pub const MIN_AIR_S: f64 = 5.0;

/// A gap between samples longer than this is lost telemetry, ms.
pub const GAP_MS: i64 = 5_000;

/// What the tracker needs from one telemetry sample.
#[derive(Debug, Clone, Copy, Default)]
pub struct Sample {
    pub armed: bool,
    pub airborne: bool,
    pub has_position: bool,
    pub lat: f64,
    pub lon: f64,
    /// Changes with every new position message.
    pub pos_seq: u32,
    /// Height above home, m.
    pub alt_rel: f32,
    /// m/s.
    pub groundspeed: f32,
}

impl Sample {
    pub fn from_telemetry(t: &Telemetry) -> Sample {
        Sample {
            armed: t.armed,
            airborne: crate::fleet::airborne(t),
            has_position: t.has_position,
            lat: t.lat,
            lon: t.lon,
            pos_seq: t.pos_seq,
            alt_rel: t.alt_rel,
            groundspeed: t.groundspeed,
        }
    }
}

/// Why a flight ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum EndReason {
    #[default]
    Disarmed,
    /// The vehicle left the fleet (link closed or forgotten) or the app
    /// closed while it was still armed: the landing is the last airborne
    /// sample heard.
    LinkLost,
}

/// A finished flight, before the logbook gives it an aircraft and pilot.
#[derive(Debug, Clone, PartialEq)]
pub struct Draft {
    pub arm_ms: i64,
    pub disarm_ms: i64,
    /// First and last airborne sample, ms since 1970 (UTC).
    pub takeoff_ms: i64,
    pub landing_ms: i64,
    /// Time airborne, s.
    pub air_s: f64,
    pub takeoff: Option<(f64, f64)>,
    pub landing: Option<(f64, f64)>,
    /// Highest above home, m.
    pub max_alt_m: f64,
    /// Farthest from the takeoff point, m.
    pub max_dist_m: f64,
    /// Ground track length, m.
    pub distance_m: f64,
    /// m/s.
    pub max_speed: f64,
    /// Time with no telemetry while armed, s.
    pub gap_s: f64,
    /// The telemetry log being written when it took off.
    pub tlog: Option<String>,
    pub ended: EndReason,
}

#[derive(Debug, Clone)]
struct Open {
    arm_ms: i64,
    last_ms: i64,
    last_airborne: bool,
    takeoff_ms: Option<i64>,
    last_air_ms: i64,
    air_ms: i64,
    gap_ms: i64,
    /// Where it armed, else where it took off: the origin of max distance.
    origin: Option<(f64, f64)>,
    takeoff: Option<(f64, f64)>,
    landing: Option<(f64, f64)>,
    last_pos: Option<(f64, f64)>,
    last_seq: u32,
    max_alt: f64,
    max_dist: f64,
    dist: f64,
    max_speed: f64,
    tlog: Option<String>,
}

/// One vehicle's flight in progress.
#[derive(Debug, Clone, Default)]
pub struct Tracker {
    open: Option<Open>,
}

impl Tracker {
    pub fn is_open(&self) -> bool {
        self.open.is_some()
    }

    /// Airborne time so far in the flight in progress, s.
    pub fn air_s(&self) -> Option<f64> {
        self.open.as_ref().map(|o| o.air_ms as f64 / 1000.0)
    }

    /// Feed one fresh sample. `tlog`: the telemetry log being written now.
    /// Returns the flight that this sample ended, if it was one.
    pub fn step(&mut self, s: &Sample, now_ms: i64, tlog: Option<&str>) -> Option<Draft> {
        let pos = s.has_position.then_some((s.lat, s.lon));
        if !s.armed {
            return self.finish(now_ms, EndReason::Disarmed);
        }
        let o = self.open.get_or_insert_with(|| Open {
            arm_ms: now_ms,
            last_ms: now_ms,
            last_airborne: false,
            takeoff_ms: None,
            last_air_ms: now_ms,
            air_ms: 0,
            gap_ms: 0,
            origin: pos,
            takeoff: None,
            landing: None,
            last_pos: pos,
            last_seq: s.pos_seq,
            max_alt: 0.0,
            max_dist: 0.0,
            dist: 0.0,
            max_speed: 0.0,
            tlog: tlog.map(str::to_string),
        });
        let dt = (now_ms - o.last_ms).max(0);
        if dt > GAP_MS {
            o.gap_ms += dt;
        }
        // Time between two airborne samples is airborne, even across a gap in
        // telemetry; a gap that ends on the ground counts for nothing.
        if o.last_airborne && s.airborne {
            o.air_ms += dt;
        }
        if s.airborne {
            if o.takeoff_ms.is_none() {
                o.takeoff_ms = Some(now_ms);
                o.takeoff = pos;
                if o.origin.is_none() {
                    o.origin = pos;
                }
            }
            o.last_air_ms = now_ms;
            if pos.is_some() {
                o.landing = pos;
            }
        }
        if s.has_position && s.pos_seq != o.last_seq {
            if let (Some((la, lo)), Some(prev)) = (pos, o.last_pos) {
                o.dist += haversine_m(prev.0, prev.1, la, lo);
            }
            o.last_seq = s.pos_seq;
        }
        if pos.is_some() {
            o.last_pos = pos;
        }
        if let (Some((la, lo)), Some(org)) = (pos, o.origin) {
            o.max_dist = o.max_dist.max(haversine_m(org.0, org.1, la, lo));
        }
        if s.airborne {
            o.max_alt = o.max_alt.max(s.alt_rel as f64);
            o.max_speed = o.max_speed.max(s.groundspeed as f64);
        }
        if o.tlog.is_none() {
            o.tlog = tlog.map(str::to_string);
        }
        o.last_airborne = s.airborne;
        o.last_ms = now_ms;
        None
    }

    /// End the flight in progress (disarmed, or its link is gone).
    pub fn finish(&mut self, now_ms: i64, ended: EndReason) -> Option<Draft> {
        let o = self.open.take()?;
        let takeoff_ms = o.takeoff_ms?;
        let air_s = o.air_ms as f64 / 1000.0;
        if air_s < MIN_AIR_S {
            return None;
        }
        let disarm_ms = match ended {
            EndReason::Disarmed => now_ms,
            EndReason::LinkLost => o.last_ms,
        };
        Some(Draft {
            arm_ms: o.arm_ms,
            disarm_ms,
            takeoff_ms,
            landing_ms: o.last_air_ms,
            air_s,
            takeoff: o.takeoff,
            landing: o.landing,
            max_alt_m: o.max_alt,
            max_dist_m: o.max_dist,
            distance_m: o.dist,
            max_speed: o.max_speed,
            gap_s: o.gap_ms as f64 / 1000.0,
            tlog: o.tlog,
            ended,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_797_249_600_000;

    fn at(armed: bool, alt: f32, lat: f64, seq: u32) -> Sample {
        Sample {
            armed,
            airborne: armed && alt > 1.0,
            has_position: true,
            lat,
            lon: 10.0,
            pos_seq: seq,
            alt_rel: alt,
            groundspeed: if alt > 1.0 { 5.0 } else { 0.0 },
        }
    }

    /// Feed one sample every 500 ms; returns what the last one ended.
    fn fly(tr: &mut Tracker, samples: &[Sample]) -> Option<Draft> {
        let mut out = None;
        for (i, s) in samples.iter().enumerate() {
            out = tr.step(s, T0 + i as i64 * 500, Some("a.tlog"));
        }
        out
    }

    #[test]
    fn arm_fly_disarm_is_one_flight() {
        let mut tr = Tracker::default();
        let mut s = vec![at(true, 0.0, 60.0, 0); 4];
        // 20 s airborne, climbing to 40 m and moving north 0.0001° per sample.
        for i in 0..41 {
            s.push(at(
                true,
                (i as f32).min(40.0),
                60.0 + i as f64 * 0.0001,
                i + 1,
            ));
        }
        s.push(at(true, 0.5, 60.004, 50));
        s.push(at(false, 0.0, 60.004, 50));
        let d = fly(&mut tr, &s).expect("a flight");
        assert_eq!(d.arm_ms, T0);
        // Airborne from sample 6 (alt 2) to sample 44 (alt 40): 38 intervals.
        assert_eq!(d.takeoff_ms, T0 + 6 * 500);
        assert_eq!(d.landing_ms, T0 + 44 * 500);
        assert!((d.air_s - 19.0).abs() < 1e-9, "{}", d.air_s);
        assert_eq!(d.max_alt_m, 40.0);
        // 0.0040° of latitude is about 445 m.
        assert!((d.distance_m - 445.0).abs() < 5.0, "{}", d.distance_m);
        assert!((d.max_dist_m - 445.0).abs() < 5.0, "{}", d.max_dist_m);
        assert_eq!(d.ended, EndReason::Disarmed);
        assert_eq!(d.tlog.as_deref(), Some("a.tlog"));
        assert!(!tr.is_open());
    }

    #[test]
    fn bench_arming_is_not_a_flight() {
        let mut tr = Tracker::default();
        let mut s = vec![at(true, 0.0, 60.0, 0); 120];
        s.push(at(false, 0.0, 60.0, 0));
        assert_eq!(fly(&mut tr, &s), None);
        // A hop shorter than MIN_AIR_S isn't either.
        let mut s = vec![at(true, 2.0, 60.0, 0); 9]; // 4 s airborne
        s.push(at(false, 0.0, 60.0, 0));
        assert_eq!(fly(&mut tr, &s), None);
    }

    #[test]
    fn a_gap_that_ends_on_the_ground_counts_no_air_time() {
        let mut tr = Tracker::default();
        for i in 0..21 {
            assert!(tr
                .step(&at(true, 10.0, 60.0, 0), T0 + i * 500, None)
                .is_none());
        }
        // Telemetry gone for 60 s, back on the ground, then disarmed.
        tr.step(&at(true, 0.0, 60.0, 0), T0 + 70_000, None);
        let d = tr.finish(T0 + 71_000, EndReason::Disarmed).unwrap();
        assert!((d.air_s - 10.0).abs() < 1e-9);
        assert_eq!(d.landing_ms, T0 + 10_000);
        assert!((d.gap_s - 60.0).abs() < 1e-9);
    }

    #[test]
    fn a_lost_link_ends_at_the_last_sample() {
        let mut tr = Tracker::default();
        for i in 0..21 {
            tr.step(&at(true, 10.0, 60.0, 0), T0 + i * 500, None);
        }
        let d = tr.finish(T0 + 600_000, EndReason::LinkLost).unwrap();
        assert_eq!(d.disarm_ms, T0 + 10_000);
        assert_eq!(d.ended, EndReason::LinkLost);
    }
}
