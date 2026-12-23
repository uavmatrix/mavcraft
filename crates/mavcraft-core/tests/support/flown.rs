//! Did the vehicle fly the plan? Records where it really was and checks that
//! against the plan's rows as the user sees them, not against what was sent
//! or accepted: every place visited in order (jumps included), at the planned
//! height, along the route, at the set speed, for the planned stop, and on
//! the ground where the plan ends.
#![allow(dead_code)]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::mission::{cmd, MissionItem, FRAME_GLOBAL};
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};

const LOITER_TO_ALT: u16 = 31;
const VTOL_LAND: u16 = 85;

/// One look at the vehicle. `east` and `north` are metres from the plan's home.
#[derive(Debug, Clone, Default)]
pub struct Sample {
    /// Seconds since the recording started.
    pub t: f64,
    pub east: f64,
    pub north: f64,
    /// Metres above the plan's home.
    pub alt: f64,
    pub speed: f64,
    pub armed: bool,
    pub mode: String,
    /// The row the app shows as being flown.
    pub row: u16,
}

impl Sample {
    pub fn home_dist(&self) -> f64 {
        self.east.hypot(self.north)
    }
    pub fn to(&self, p: (f64, f64)) -> f64 {
        (self.east - p.0).hypot(self.north - p.1)
    }
}

/// Metres east and north of `home` (small distances).
pub fn local(home: (f64, f64), lat: f64, lon: f64) -> (f64, f64) {
    let r = 6_371_000.0_f64;
    (
        (lon - home.1).to_radians() * r * home.0.to_radians().cos(),
        (lat - home.0).to_radians() * r,
    )
}

pub fn sample(gcs: &Gcs, home: &MissionItem, since: Instant) -> Sample {
    let t = gcs.telemetry();
    let (east, north) = local((home.x, home.y), t.lat, t.lon);
    Sample {
        t: since.elapsed().as_secs_f64(),
        east,
        north,
        alt: (t.alt_msl - home.z) as f64,
        speed: t.groundspeed as f64,
        armed: t.armed,
        mode: t.mode.clone(),
        row: t.wp_current,
    }
}

/// Record at 10 Hz until `done`; the track so far is printed when it never is.
pub fn record(
    gcs: &Gcs,
    home: &MissionItem,
    what: &str,
    limit: Duration,
    mut done: impl FnMut(&[Sample]) -> bool,
) -> Vec<Sample> {
    let t0 = Instant::now();
    let mut track = Vec::new();
    loop {
        track.push(sample(gcs, home, t0));
        if done(&track) {
            return track;
        }
        if t0.elapsed() > limit {
            let every: Vec<_> = track.iter().step_by(50).map(short).collect();
            let said: Vec<_> = gcs.status_messages().into_iter().rev().take(12).collect();
            panic!(
                "no {what} after {limit:?}. Flown:\n{}\nLast messages, newest first: {said:?}",
                every.join("\n")
            );
        }
        sleep(Duration::from_millis(100));
    }
}

fn short(s: &Sample) -> String {
    format!(
        "{:5.0} s  row {}  {:7.1} E {:7.1} N {:6.1} up  {:4.1} m/s  {}{}",
        s.t,
        s.row,
        s.east,
        s.north,
        s.alt,
        s.speed,
        s.mode,
        if s.armed { "" } else { " disarmed" }
    )
}

/// How close the vehicle must keep to the plan, metres (speeds m/s).
#[derive(Debug, Clone, Copy)]
pub struct Tolerance {
    /// This near a waypoint counts as having been there.
    pub reach: f64,
    pub height: f64,
    /// Beside the straight line between two places.
    pub beside: f64,
    /// From the planned landing place.
    pub landing: f64,
    /// From the landing place once it was over it.
    pub descent: f64,
    pub speed: f64,
    /// ArduCopter flies through a corner with the next leg already begun, and
    /// a leg under way keeps its speed: a speed row counts one leg later.
    pub speed_a_leg_late: bool,
}

#[derive(Debug, Clone)]
struct Place {
    row: u16,
    at: (f64, f64),
    height: f64,
    /// Seconds to stay there.
    stay: f64,
    /// Set speed on the way there.
    speed: Option<f64>,
    /// The speed row is right before this place.
    speed_is_new: bool,
    /// Circles this far out instead of reaching the point itself.
    circle: f64,
}

struct Route {
    /// Height of a takeoff straight up before anything else.
    climb: Option<f64>,
    places: Vec<Place>,
    ends_at: Option<(f64, f64)>,
}

/// The plan as flown: jumps followed, heights above home. Return goes to
/// `start`: arming makes that the vehicle's home.
fn route(plan: &[MissionItem], start: (f64, f64)) -> Route {
    let home = &plan[0];
    let mut r = Route {
        climb: None,
        places: Vec::new(),
        ends_at: None,
    };
    let mut jumps: HashMap<usize, i32> = HashMap::new();
    let mut speed = None;
    let mut speed_is_new = false;
    let mut i = 1;
    while i < plan.len() {
        let it = &plan[i];
        let at = local((home.x, home.y), it.x, it.y);
        match it.command {
            cmd::NAV_TAKEOFF | cmd::NAV_VTOL_TAKEOFF => r.climb = Some(height(home, it)),
            cmd::NAV_WAYPOINT | cmd::NAV_LOITER_TIME | LOITER_TO_ALT => r.places.push(Place {
                row: i as u16,
                at,
                height: height(home, it),
                stay: if it.command == LOITER_TO_ALT {
                    0.0
                } else {
                    it.param1 as f64
                },
                speed,
                speed_is_new: std::mem::take(&mut speed_is_new),
                circle: if it.command == LOITER_TO_ALT {
                    it.param2.abs() as f64
                } else {
                    0.0
                },
            }),
            cmd::DO_CHANGE_SPEED if it.param2 > 0.0 => {
                speed = Some(it.param2 as f64);
                speed_is_new = true;
            }
            cmd::DO_JUMP => {
                let left = jumps.entry(i).or_insert(it.param2 as i32);
                if *left > 0 {
                    *left -= 1;
                    i = it.param1 as usize;
                    continue;
                }
            }
            cmd::NAV_LAND | VTOL_LAND => {
                r.ends_at = Some(at);
                break;
            }
            cmd::NAV_RETURN_TO_LAUNCH => {
                r.ends_at = Some(start);
                break;
            }
            _ => {}
        }
        i += 1;
    }
    r
}

fn height(home: &MissionItem, it: &MissionItem) -> f64 {
    if it.frame == FRAME_GLOBAL {
        (it.z - home.z) as f64
    } else {
        it.z as f64
    }
}

/// Metres from `p` to the line between `a` and `b`.
fn beside(p: &Sample, a: (f64, f64), b: (f64, f64)) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len2 = dx * dx + dy * dy;
    let k = if len2 > 0.0 {
        (((p.east - a.0) * dx + (p.north - a.1) * dy) / len2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    p.to((a.0 + k * dx, a.1 + k * dy))
}

/// Everything wrong with how `track` followed `plan`; empty when it was flown
/// as planned. `straight_up`: the takeoff is vertical (copter, VTOL).
pub fn problems(
    plan: &[MissionItem],
    track: &[Sample],
    tol: &Tolerance,
    straight_up: bool,
) -> Vec<String> {
    let start = (track[0].east, track[0].north);
    let route = route(plan, start);
    let mut bad = Vec::new();

    if let (Some(climb), true) = (route.climb, straight_up) {
        // Up to the takeoff's height before it goes anywhere.
        let left = track.iter().find(|s| s.to(start) > tol.reach + 2.0);
        match left {
            Some(s) if s.alt < climb - tol.height => bad.push(format!(
                "left the takeoff place at {:.1} m, before the planned {climb:.1} m: {}",
                s.alt,
                short(s)
            )),
            None if !route.places.is_empty() => bad.push("never left the takeoff place".into()),
            _ => {}
        }
    }

    let mut from = 0;
    let mut last = start;
    let mut last_circle = 0.0_f64;
    for p in &route.places {
        let near = |s: &Sample| s.to(p.at) <= p.circle + tol.reach;
        let leg = |to: usize| &track[from..to];
        let Some(n) = track[from..].iter().position(near) else {
            let c = leg(track.len())
                .iter()
                .min_by(|a, b| a.to(p.at).total_cmp(&b.to(p.at)));
            bad.push(format!(
                "row {} at {:.0} E {:.0} N was never reached; closest {:.1} m: {}",
                p.row,
                p.at.0,
                p.at.1,
                c.map_or(f64::NAN, |c| c.to(p.at)),
                c.map_or(String::new(), short)
            ));
            return bad;
        };
        let arrived = from + n;
        let there = arrived
            + track[arrived..]
                .iter()
                .position(|s| !near(s))
                .unwrap_or(track.len() - arrived)
            - 1;
        let stop = &track[arrived..=there];

        // The best height while there: a loiter down starts above it.
        let best = stop
            .iter()
            .map(|s| (s.alt - p.height).abs())
            .fold(f64::INFINITY, f64::min);
        let stayed = stop[stop.len() - 1].t - stop[0].t;
        let off = leg(arrived)
            .iter()
            .map(|s| (beside(s, last, p.at) - last_circle.max(p.circle), s))
            .max_by(|a, b| a.0.total_cmp(&b.0));
        eprintln!(
            "row {}: {:.0} m beside the route, {best:.1} m off its height, there after {:.0} s for {stayed:.0} s",
            p.row,
            off.map_or(0.0, |o| o.0.max(0.0)),
            stop[0].t
        );
        if let Some((off, s)) = off.filter(|(o, _)| *o > tol.beside) {
            bad.push(format!(
                "{off:.0} m beside the route to row {}: {}",
                p.row,
                short(s)
            ));
        }
        if best > tol.height {
            bad.push(format!(
                "row {} flown {best:.1} m off its {:.1} m: {}",
                p.row,
                p.height,
                short(&stop[stop.len() / 2])
            ));
        }
        if p.stay > 0.0 && !(p.stay..p.stay + 15.0).contains(&stayed) {
            bad.push(format!(
                "stayed {stayed:.0} s at row {}, planned {:.0} s",
                p.row, p.stay
            ));
        }
        let late = tol.speed_a_leg_late && p.speed_is_new;
        if let Some(v) = p.speed.filter(|_| !late && arrived > from + 30) {
            // The leg's own speed: past the first seconds, where the change
            // is still on its way.
            let cruise = &track[from + 30..arrived];
            let top = cruise.iter().map(|s| s.speed).fold(0.0, f64::max);
            // A short leg is over before the speed is reached.
            let long = (p.at.0 - last.0).hypot(p.at.1 - last.1) > 2.5 * v * v;
            if top > v + tol.speed || (long && top < v - tol.speed) {
                bad.push(format!(
                    "{top:.1} m/s on the way to row {}, planned {v:.1}",
                    p.row
                ));
            }
        }
        if !track[from..=there].iter().any(|s| s.row == p.row) {
            bad.push(format!("the app never showed row {} as flown", p.row));
        }
        // Where it leaves for the next place; a stop at the same point goes on.
        from = arrived;
        last = p.at;
        last_circle = p.circle;
    }

    if let Some(end) = route.ends_at {
        let s = &track[track.len() - 1];
        eprintln!(
            "ended {:.1} m from the landing place after {:.0} s",
            s.to(end),
            s.t
        );
        if s.armed {
            bad.push(format!("still armed at the end: {}", short(s)));
        }
        if s.to(end) > tol.landing {
            bad.push(format!(
                "ended {:.1} m from the landing place: {}",
                s.to(end),
                short(s)
            ));
        }
        if s.alt.abs() > 3.0 {
            bad.push(format!("ended {:.1} m up: {}", s.alt, short(s)));
        }
        let down = track[from..]
            .iter()
            .position(|s| s.to(end) <= tol.reach)
            .map_or(track.len(), |n| from + n);
        let off = track[from..down]
            .iter()
            .map(|s| (beside(s, last, end) - last_circle, s))
            .max_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((off, s)) = off.filter(|(o, _)| *o > tol.beside) {
            bad.push(format!(
                "{off:.0} m beside the way to the landing: {}",
                short(s)
            ));
        }
        let off = track[down..]
            .iter()
            .map(|s| (s.to(end), s))
            .max_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((off, s)) = off.filter(|(o, _)| *o > tol.descent) {
            bad.push(format!(
                "{off:.0} m off the landing place on the way down: {}",
                short(s)
            ));
        }
    }
    bad
}

/// Fail with everything `problems` found and the track.
#[track_caller]
pub fn check(plan: &[MissionItem], track: &[Sample], tol: &Tolerance, straight_up: bool) {
    let bad = problems(plan, track, tol, straight_up);
    if !bad.is_empty() {
        let every: Vec<_> = track.iter().step_by(20).map(short).collect();
        panic!(
            "not flown as planned:\n- {}\nFlown:\n{}",
            bad.join("\n- "),
            every.join("\n")
        );
    }
}

pub fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    panic!("timed out after {timeout:?} waiting for {what}");
}

/// The app's side of one vehicle: connected, and flown as the app does it.
pub struct Pilot {
    pub gcs: Gcs,
    sysid: u8,
    link: LinkConfig,
    events: Arc<Mutex<Vec<CoreEvent>>>,
}

impl Drop for Pilot {
    fn drop(&mut self) {
        self.gcs.disconnect();
    }
}

impl Pilot {
    /// Connect, and wait for the parameters and a position with home.
    pub fn new(link: LinkConfig, sysid: u8) -> Pilot {
        let events: Arc<Mutex<Vec<CoreEvent>>> = Default::default();
        let ev = events.clone();
        let p = Pilot {
            gcs: Gcs::new(Arc::new(move |e| ev.lock().unwrap().push(e))),
            sysid,
            link,
            events,
        };
        p.gcs.pair_trusted(&[sysid]);
        p.connect();
        wait_until("parameters", Duration::from_secs(180), || {
            let e = p.events.lock().unwrap();
            e.iter()
                .any(|e| matches!(e, CoreEvent::ParamsLoaded { .. }))
        });
        wait_until("home and position", Duration::from_secs(90), || {
            let t = p.gcs.telemetry();
            t.has_home && t.has_position
        });
        p
    }

    pub fn connect(&self) {
        wait_until("the link", Duration::from_secs(30), || {
            self.gcs.connect(&self.link).is_ok()
        });
        wait_until("vehicle", Duration::from_secs(60), || {
            self.gcs.target().0 == self.sysid && self.gcs.telemetry().firmware.is_some()
        });
    }

    pub fn set(&self, name: &str, value: f64) {
        assert_eq!(self.gcs.set_param(name, value).unwrap(), value, "{name}");
    }

    /// Arm-and-start, as the app's Start mission does on the ground, retried
    /// while the vehicle is still getting ready.
    pub fn go(&self) {
        self.ready("the mission", || self.gcs.arm_and_start_mission());
    }

    pub fn ready(&self, what: &str, f: impl Fn() -> Result<(), mavcraft_core::Error>) {
        let t0 = Instant::now();
        while let Err(e) = f() {
            assert!(
                t0.elapsed() < Duration::from_secs(120),
                "{what} never started: {e}; {:?}",
                self.said(6)
            );
            sleep(Duration::from_secs(2));
        }
    }

    /// The vehicle's last `n` messages, newest first.
    pub fn said(&self, n: usize) -> Vec<String> {
        let m = self.gcs.status_messages();
        m.iter().rev().take(n).map(|m| format!("{m:?}")).collect()
    }

    /// Fly the mission from the ground until the vehicle has disarmed again.
    pub fn fly(&self, home: &MissionItem, limit: u64) -> Vec<Sample> {
        self.go();
        self.until_down(home, limit)
    }

    pub fn until_down(&self, home: &MissionItem, limit: u64) -> Vec<Sample> {
        record(
            &self.gcs,
            home,
            "landing",
            Duration::from_secs(limit),
            |t| t.iter().any(|s| s.armed) && !t[t.len() - 1].armed,
        )
    }

    /// A Fly view button on this vehicle; what it ended in.
    pub fn run(&self, a: FleetAction) -> FleetStep {
        let what = format!("{a:?}");
        let job = self.gcs.fleet_run(a, vec![self.sysid]).unwrap();
        let mut end = None;
        wait_until(&format!("{what} to end"), Duration::from_secs(60), || {
            end = self.events.lock().unwrap().iter().find_map(|e| match e {
                CoreEvent::FleetJob(j)
                    if j.job == job
                        && matches!(j.step, FleetStep::Done | FleetStep::Failed { .. }) =>
                {
                    Some(j.step.clone())
                }
                _ => None,
            });
            end.is_some()
        });
        end.unwrap()
    }

    /// A button that must work.
    #[track_caller]
    pub fn does(&self, a: FleetAction) {
        let what = format!("{a:?}");
        let step = self.run(a);
        assert!(matches!(step, FleetStep::Done), "{what}: {step:?}");
    }

    /// Fly here, `east` and `north` of home.
    pub fn fly_to(&self, home: &MissionItem, east: f64, north: f64, alt: f32) -> FleetStep {
        let (lat, lon) = place(home, east, north);
        self.run(FleetAction::FlyTo {
            lat,
            lon,
            alt,
            points: vec![],
        })
    }

    /// Take off, Fly here, and wait until it hovers there.
    pub fn hover_at(&self, home: &MissionItem, east: f64, north: f64, alt: f32) {
        self.ready("the takeoff", || self.gcs.arm_and_takeoff(alt));
        wait_until("the climb", Duration::from_secs(60), || {
            self.gcs.telemetry().alt_rel > alt - 1.0
        });
        let step = self.fly_to(home, east, north, alt);
        assert!(matches!(step, FleetStep::Done), "{step:?}");
        self.arrives(home, east, north, alt);
    }

    /// Set home to `home` again, as from the map. A vehicle takes the place
    /// it is armed at for home, which may be where its last flight ended.
    pub fn home_back(&self, home: &MissionItem) {
        let step = self.run(FleetAction::SetHome {
            lat: home.x,
            lon: home.y,
            alt: None,
        });
        assert!(matches!(step, FleetStep::Done), "{step:?}");
        let t = self.gcs.telemetry();
        let (east, north) = local((home.x, home.y), t.home_lat, t.home_lon);
        assert!(east.hypot(north) < 1.0, "home {east} E {north} N");
    }

    pub fn arrives(&self, home: &MissionItem, east: f64, north: f64, alt: f32) -> Vec<Sample> {
        record(&self.gcs, home, "hover", Duration::from_secs(90), |t| {
            let s = &t[t.len() - 1];
            s.to((east, north)) < 2.0 && (s.alt - alt as f64).abs() < 1.5 && s.speed < 0.5
        })
    }
}

/// The position `east` and `north` metres from home.
pub fn place(home: &MissionItem, east: f64, north: f64) -> (f64, f64) {
    let (lat, lon) = mavcraft_core::geo::offset(home.x, home.y, 0.0, north);
    mavcraft_core::geo::offset(lat, lon, 90.0, east)
}

/// One of the plans the Plan view made (app/src/lib/planFlights.test.ts).
pub fn plan(name: &str) -> Vec<MissionItem> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../app/src/lib/planFlights.fixture.json"
    );
    let text = std::fs::read_to_string(path).expect("read the plans");
    let mut all: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&text).unwrap();
    serde_json::from_value(all.remove(name).unwrap_or_else(|| panic!("no plan {name}"))).unwrap()
}
