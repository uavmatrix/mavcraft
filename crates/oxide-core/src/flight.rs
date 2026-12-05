//! Flight tracking for high-altitude balloons and rockets: flight phases
//! (launch, burst or apogee, float, landing), flight statistics, the winds
//! the vehicle drifted through, and a live landing prediction.
//!
//! The tracker is fed from GLOBAL_POSITION_INT and the IMU messages and works
//! in the vehicle's own time (`time_boot_ms`), so a log replayed at any speed
//! gives the same result as the live flight.
//!
//! The landing prediction descends from the current position (or, for a
//! balloon still going up, from the expected burst altitude) in 100 m steps.
//! The descent rate follows the parachute law, rate ∝ 1/√(air density), scaled
//! to the rate the vehicle is seen to fall at (or the configured sea-level rate
//! before it falls). Each step drifts with the wind measured in that altitude
//! band on the way up (balloons) or on the way down (both).

use std::collections::BTreeMap;
use std::time::Instant;

use serde::{Deserialize, Serialize};

use mavlink::dialects::ardupilotmega::MavType;

/// Which flight model fits the vehicle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlightKind {
    Balloon,
    Rocket,
    #[default]
    Other,
}

impl FlightKind {
    pub fn from_mav_type(t: u32) -> Self {
        if t == MavType::MAV_TYPE_FREE_BALLOON as u32 {
            FlightKind::Balloon
        } else if t == MavType::MAV_TYPE_ROCKET as u32 {
            FlightKind::Rocket
        } else {
            FlightKind::Other
        }
    }

    /// Height gain over the pad that counts as a launch, m.
    fn launch_gain(self) -> f64 {
        match self {
            FlightKind::Rocket => 15.0,
            _ => 25.0,
        }
    }

    /// Height lost from the highest point that counts as burst or apogee, m.
    fn top_drop(self) -> f64 {
        match self {
            FlightKind::Rocket => 10.0,
            _ => 40.0,
        }
    }

    /// Time constant of the rate smoothing, s.
    fn tau(self) -> f64 {
        match self {
            FlightKind::Rocket => 0.4,
            _ => 4.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    /// On the pad, before launch.
    #[default]
    Ground,
    Ascent,
    /// A balloon holding its altitude.
    Float,
    Descent,
    Landed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EventKind {
    Launch,
    /// A balloon's highest point (burst or cut down).
    Burst,
    /// A rocket's (or any other vehicle's) highest point.
    Apogee,
    /// A balloon stopped climbing and floats.
    Float,
    Landing,
}

/// A point in the flight.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Point {
    pub lat: f64,
    pub lon: f64,
    /// Metres above mean sea level.
    pub alt: f64,
    /// Seconds since launch (negative before it); vehicle time.
    pub t: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Event {
    pub kind: EventKind,
    pub at: Point,
}

/// What the user tells the predictor.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Expected burst altitude of a balloon, m MSL.
    pub burst_alt: f64,
    /// Expected descent rate under the parachute at sea level, m/s.
    pub descent_rate: f64,
    /// Ground altitude at the landing area, m MSL. `None`: the launch site's.
    pub ground_alt: Option<f64>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            burst_alt: 30_000.0,
            descent_rate: 5.0,
            ground_alt: None,
        }
    }
}

/// One position report.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Fix {
    /// Vehicle time, s.
    pub t: f64,
    pub lat: f64,
    pub lon: f64,
    /// m MSL.
    pub alt: f64,
    /// Velocity north, east and up, m/s. `None` when the sender gives none.
    pub vel: Option<[f64; 3]>,
}

impl Fix {
    /// From GLOBAL_POSITION_INT. Velocities of exactly zero on all three
    /// axes, or at the int16 limit, are taken as "not given": simple
    /// trackers leave them at zero, and a rocket can exceed 327 m/s.
    pub fn from_global_position(
        time_boot_ms: u32,
        lat: i32,
        lon: i32,
        alt_mm: i32,
        vx: i16,
        vy: i16,
        vz: i16,
    ) -> Option<Self> {
        if lat == 0 && lon == 0 {
            return None;
        }
        let sat = |v: i16| v.unsigned_abs() >= 32_000;
        let vel = if (vx == 0 && vy == 0 && vz == 0) || sat(vx) || sat(vy) || sat(vz) {
            None
        } else {
            Some([vx as f64 / 100.0, vy as f64 / 100.0, -(vz as f64) / 100.0])
        };
        Some(Fix {
            t: time_boot_ms as f64 / 1000.0,
            lat: lat as f64 / 1e7,
            lon: lon as f64 / 1e7,
            alt: alt_mm as f64 / 1000.0,
            vel,
        })
    }
}

/// A landing prediction.
#[derive(Debug, Clone, Serialize)]
pub struct Prediction {
    pub lat: f64,
    pub lon: f64,
    /// Ground altitude used, m MSL.
    pub alt: f64,
    /// Seconds until landing.
    pub time_to_land: f64,
    /// A rough radius the landing should fall within, m.
    pub radius: f64,
    /// The predicted path from now to the ground: [lat, lon, alt MSL].
    pub path: Vec<[f64; 3]>,
    /// The balloon is still going up: the path climbs to `burst_alt` first.
    pub from_burst: bool,
    /// The burst altitude used, m MSL (balloons going up).
    pub burst_alt: Option<f64>,
    /// The balloon floats: the path shows a cut down now.
    pub if_cut_now: bool,
    /// Sea-level descent rate used, m/s.
    pub descent_rate: f64,
    /// Altitude bands with a measured wind.
    pub wind_bands: usize,
}

/// Everything the UI shows about the flight.
#[derive(Debug, Clone, Serialize)]
pub struct FlightView {
    pub sysid: u8,
    pub kind: FlightKind,
    pub phase: Phase,
    pub events: Vec<Event>,
    pub launch: Option<Point>,
    /// Latest fix (kept after the link is lost).
    pub last: Option<Point>,
    /// Seconds since the latest fix reached the ground station.
    pub last_age: Option<f64>,
    /// Seconds since launch, until landing.
    pub flight_time: Option<f64>,
    /// Current smoothed vertical speed, m/s (up is positive).
    pub climb: f64,
    pub speed: f64,
    pub mach: f64,
    pub g: Option<f64>,
    pub max_alt: Option<f64>,
    pub max_climb: f64,
    pub max_sink: f64,
    pub max_speed: f64,
    pub max_mach: f64,
    pub max_g: Option<f64>,
    /// Mean climb from launch to the top, m/s.
    pub ascent_rate: Option<f64>,
    /// Ground distance from the launch site, m.
    pub downrange: Option<f64>,
    pub prediction: Option<Prediction>,
    /// The wind forecast asked for this flight, if any.
    pub forecast: Option<crate::forecast::Forecast>,
    pub settings: Settings,
}

#[derive(Default, Clone, Copy)]
struct WindBin {
    n: f64,
    e: f64,
    count: u32,
}

/// Altitude band size for the wind profile, m.
const BAND: f64 = 250.0;
/// Prediction step, m.
const STEP: f64 = 100.0;

#[derive(Clone)]
pub struct Tracker {
    sysid: u8,
    kind: FlightKind,
    settings: Settings,
    phase: Phase,
    last: Option<Fix>,
    last_at: Option<Instant>,
    /// Pad altitude (smoothed while on the ground) and position.
    pad: Option<Fix>,
    home_alt: Option<f64>,
    launch: Option<Fix>,
    top: Option<Fix>,
    events: Vec<Event>,
    climb: f64,
    vel_n: f64,
    vel_e: f64,
    speed: f64,
    max_climb: f64,
    max_sink: f64,
    max_speed: f64,
    max_mach: f64,
    g: Option<f64>,
    max_g: Option<f64>,
    /// Since when the phase-change condition has held, vehicle time.
    pending: Option<(Phase, f64)>,
    descent_start: Option<f64>,
    winds: BTreeMap<i32, WindBin>,
    /// A forecast for this flight, and its winds by band.
    forecast: Option<crate::forecast::Forecast>,
    forecast_winds: BTreeMap<i32, (f64, f64)>,
}

impl Default for Tracker {
    fn default() -> Self {
        Self::new(0, FlightKind::Other)
    }
}

impl Tracker {
    pub fn new(sysid: u8, kind: FlightKind) -> Self {
        Self {
            sysid,
            kind,
            settings: Settings::default(),
            phase: Phase::Ground,
            last: None,
            last_at: None,
            pad: None,
            home_alt: None,
            launch: None,
            top: None,
            events: Vec::new(),
            climb: 0.0,
            vel_n: 0.0,
            vel_e: 0.0,
            speed: 0.0,
            max_climb: 0.0,
            max_sink: 0.0,
            max_speed: 0.0,
            max_mach: 0.0,
            g: None,
            max_g: None,
            pending: None,
            descent_start: None,
            winds: BTreeMap::new(),
            forecast: None,
            forecast_winds: BTreeMap::new(),
        }
    }

    pub fn sysid(&self) -> u8 {
        self.sysid
    }

    pub fn kind(&self) -> FlightKind {
        self.kind
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn forecast(&self) -> Option<&crate::forecast::Forecast> {
        self.forecast.as_ref()
    }

    pub fn events(&self) -> &[Event] {
        &self.events
    }

    pub fn view_events_len(&self) -> usize {
        self.events.len()
    }

    pub fn set_kind(&mut self, kind: FlightKind) {
        self.kind = kind;
    }

    pub fn settings(&self) -> Settings {
        self.settings
    }

    pub fn set_settings(&mut self, s: Settings) {
        self.settings = s;
    }

    /// Start over for a new flight, keeping the settings and vehicle.
    pub fn reset(&mut self) {
        let (sysid, kind, settings, home) = (self.sysid, self.kind, self.settings, self.home_alt);
        let forecast = self.forecast.take();
        *self = Self::new(sysid, kind);
        self.settings = settings;
        self.home_alt = home;
        self.set_forecast(forecast);
    }

    /// A wind forecast for the flight (or none): its path is shown before
    /// launch, and its winds fill the altitudes not measured yet.
    pub fn set_forecast(&mut self, f: Option<crate::forecast::Forecast>) {
        self.forecast_winds = f
            .as_ref()
            .map(|f| crate::forecast::winds(f, BAND))
            .unwrap_or_default();
        self.forecast = f;
    }

    /// The vehicle's home altitude (HOME_POSITION), m MSL: the ground for
    /// predictions when the launch was not seen.
    pub fn set_home_alt(&mut self, alt: f64) {
        self.home_alt = Some(alt);
    }

    /// Acceleration magnitude in g, from an IMU message.
    pub fn on_accel(&mut self, g: f64) {
        if !g.is_finite() {
            return;
        }
        self.g = Some(g);
        if matches!(self.phase, Phase::Ascent | Phase::Float | Phase::Descent) {
            self.max_g = Some(self.max_g.map_or(g, |m| m.max(g)));
        }
    }

    pub fn on_fix(&mut self, fix: Fix) {
        self.on_fix_at(fix, Instant::now());
    }

    pub fn on_fix_at(&mut self, fix: Fix, now: Instant) {
        if !(fix.lat.is_finite() && fix.lon.is_finite() && fix.alt.is_finite()) {
            return;
        }
        let prev = self.last;
        self.last = Some(fix);
        self.last_at = Some(now);
        let Some(prev) = prev else {
            self.pad = Some(fix);
            return;
        };
        let dt = fix.t - prev.t;
        // A reboot (time went back) or a long gap: take the new fix as is.
        if dt <= 0.0 || dt > 120.0 {
            return;
        }
        let vel = fix.vel.unwrap_or_else(|| {
            let (n, e) = ne(prev.lat, prev.lon, fix.lat, fix.lon);
            [n / dt, e / dt, (fix.alt - prev.alt) / dt]
        });
        let a = 1.0 - (-dt / self.kind.tau()).exp();
        self.climb += a * (vel[2] - self.climb);
        self.vel_n += a * (vel[0] - self.vel_n);
        self.vel_e += a * (vel[1] - self.vel_e);
        self.speed = (vel[0] * vel[0] + vel[1] * vel[1] + vel[2] * vel[2]).sqrt();
        let airborne = matches!(self.phase, Phase::Ascent | Phase::Float | Phase::Descent);
        if airborne {
            self.max_climb = self.max_climb.max(self.climb);
            self.max_sink = self.max_sink.max(-self.climb);
            self.max_speed = self.max_speed.max(self.speed);
            self.max_mach = self.max_mach.max(self.speed / speed_of_sound(fix.alt));
            if self.top.is_none_or(|t| fix.alt > t.alt) {
                self.top = Some(fix);
            }
        }
        self.record_wind(fix);
        self.step_phase(fix);
    }

    fn record_wind(&mut self, fix: Fix) {
        // A balloon going up drifts with the wind; anything under a parachute
        // does once it has settled after burst or apogee.
        let settled = self.descent_start.is_some_and(|t0| fix.t - t0 > 8.0);
        let drifting = match self.phase {
            Phase::Ascent | Phase::Float => self.kind == FlightKind::Balloon,
            Phase::Descent => settled,
            _ => false,
        };
        if !drifting {
            return;
        }
        let bin = self.winds.entry(band(fix.alt)).or_default();
        bin.count += 1;
        // Newer reports weigh more (the wind changes over a long flight).
        let w = (1.0 / bin.count as f64).max(0.3);
        bin.n += w * (self.vel_n - bin.n);
        bin.e += w * (self.vel_e - bin.e);
    }

    fn hold(&mut self, next: Phase, t: f64, secs: f64) -> bool {
        match self.pending {
            Some((p, since)) if p == next => t - since >= secs,
            _ => {
                self.pending = Some((next, t));
                secs <= 0.0
            }
        }
    }

    fn step_phase(&mut self, fix: Fix) {
        let kind = self.kind;
        match self.phase {
            Phase::Ground => {
                let pad = self.pad.get_or_insert(fix);
                let gain = fix.alt - pad.alt;
                if gain > kind.launch_gain() && self.climb > 1.0 {
                    let pad = *pad;
                    self.launch_at(pad, fix);
                } else if gain.abs() < 50.0 {
                    // Follow the pad slowly: GPS altitude wanders on the ground.
                    pad.alt += 0.05 * (fix.alt - pad.alt);
                    pad.lat = fix.lat;
                    pad.lon = fix.lon;
                    pad.t = fix.t;
                    self.pending = None;
                } else if self.climb.abs() > 2.0 {
                    // Heard for the first time already in flight.
                    if self.hold(Phase::Ascent, fix.t, 5.0) {
                        self.phase = if self.climb > 0.0 {
                            Phase::Ascent
                        } else {
                            Phase::Descent
                        };
                        self.pending = None;
                        self.top = Some(fix);
                        if self.phase == Phase::Descent {
                            self.descent_start = Some(fix.t);
                        }
                    }
                } else {
                    // Far above the first fix but not moving: re-anchor.
                    *pad = fix;
                }
            }
            Phase::Ascent | Phase::Float => {
                let top = self.top.unwrap_or(fix);
                if top.alt - fix.alt > kind.top_drop() && self.climb < -2.0 {
                    let ev = if kind == FlightKind::Balloon {
                        EventKind::Burst
                    } else {
                        EventKind::Apogee
                    };
                    self.push(ev, top);
                    self.phase = Phase::Descent;
                    self.descent_start = Some(fix.t);
                    self.pending = None;
                } else if self.phase == Phase::Ascent
                    && kind == FlightKind::Balloon
                    && self.climb.abs() < 0.5
                {
                    if self.hold(Phase::Float, fix.t, 120.0) {
                        self.push(EventKind::Float, fix);
                        self.phase = Phase::Float;
                        self.pending = None;
                    }
                } else if self.phase == Phase::Float && self.climb > 1.0 {
                    if self.hold(Phase::Ascent, fix.t, 30.0) {
                        self.phase = Phase::Ascent;
                        self.pending = None;
                    }
                } else {
                    self.pending = None;
                }
            }
            Phase::Descent => {
                let horiz = (self.vel_n.powi(2) + self.vel_e.powi(2)).sqrt();
                let near_ground = fix.alt - self.ground_alt() < 500.0;
                let still = self.climb.abs() < 0.6 && horiz < 2.0;
                if still {
                    // Still far above the expected ground: landed on high
                    // ground, or the ground altitude is wrong. Wait longer.
                    let need = if near_ground { 10.0 } else { 60.0 };
                    if self.hold(Phase::Landed, fix.t, need) {
                        self.push(EventKind::Landing, fix);
                        self.phase = Phase::Landed;
                        self.pending = None;
                    }
                } else {
                    self.pending = None;
                }
            }
            Phase::Landed => {}
        }
    }

    fn launch_at(&mut self, pad: Fix, fix: Fix) {
        self.launch = Some(pad);
        self.phase = Phase::Ascent;
        self.pending = None;
        self.top = Some(fix);
        self.push(EventKind::Launch, pad);
    }

    fn push(&mut self, kind: EventKind, at: Fix) {
        let at = self.point(at);
        self.events.push(Event { kind, at });
    }

    fn point(&self, f: Fix) -> Point {
        Point {
            lat: f.lat,
            lon: f.lon,
            alt: f.alt,
            t: self.launch.map_or(0.0, |l| f.t - l.t),
        }
    }

    fn ground_alt(&self) -> f64 {
        self.settings
            .ground_alt
            .or(self.launch.map(|l| l.alt))
            .or(self.home_alt)
            .or(self.pad.map(|p| p.alt))
            .unwrap_or(0.0)
    }

    /// The wind at `alt`, and how much of the drift through it is a guess
    /// (0 measured there, 0.3 forecast, 1 borrowed from another altitude).
    fn wind_at(&self, alt: f64) -> (f64, f64, f64) {
        let b = band(alt);
        if self.winds.range(b - 1..=b + 1).next().is_none() {
            if let Some((n, e)) = self.forecast_winds.get(&b) {
                return (*n, *e, 0.3);
            }
        }
        if self.winds.is_empty() {
            return if self.phase == Phase::Descent {
                (self.vel_n, self.vel_e, 1.0)
            } else {
                (0.0, 0.0, 1.0)
            };
        }
        let measured = self.winds.range(b - 1..=b + 1).next().is_some();
        let nearest = self
            .winds
            .range(..=b)
            .next_back()
            .map(|(k, v)| (b - k, *v))
            .into_iter()
            .chain(self.winds.range(b..).next().map(|(k, v)| (k - b, *v)))
            .min_by_key(|(d, _)| *d)
            .map(|(_, v)| v)
            .unwrap_or_default();
        (nearest.n, nearest.e, if measured { 0.0 } else { 1.0 })
    }

    pub fn predict(&self) -> Option<Prediction> {
        let fix = self.last?;
        let ground = self.ground_alt();
        let kind = self.kind;
        let (mut lat, mut lon, mut alt) = (fix.lat, fix.lon, fix.alt);
        let mut t = 0.0;
        let mut path = vec![[lat, lon, alt]];
        let mut from_burst = false;
        let mut burst_alt = None;
        let mut if_cut_now = false;
        // Drift through altitudes with no measured wind, m: the guess there
        // widens the landing area.
        let mut guessed = 0.0;
        match self.phase {
            Phase::Ground | Phase::Landed => return None,
            Phase::Ascent if kind == FlightKind::Balloon => {
                let burst = self.settings.burst_alt.max(alt);
                let rate = self.climb.max(0.5);
                from_burst = true;
                burst_alt = Some(burst);
                while alt < burst {
                    let dh = (burst - alt).min(STEP);
                    let dt = dh / rate;
                    let (wn, we, guess) = self.wind_at(alt + dh / 2.0);
                    guessed += guess * (wn * wn + we * we).sqrt() * dt;
                    (lat, lon) = move_ne(lat, lon, wn * dt, we * dt);
                    alt += dh;
                    t += dt;
                    path.push([lat, lon, alt]);
                }
            }
            // A rocket or another vehicle still going up: the top is unknown.
            Phase::Ascent => return None,
            Phase::Float => if_cut_now = true,
            Phase::Descent => {}
        }
        let observed = self.phase == Phase::Descent
            && self.descent_start.is_some_and(|t0| fix.t - t0 > 5.0)
            && self.climb < -0.5;
        let rate_sl = if observed {
            -self.climb * (density(fix.alt) / RHO0).sqrt()
        } else {
            self.settings.descent_rate
        }
        .max(0.5);
        while alt > ground {
            let dh = (alt - ground).min(STEP);
            let mid = alt - dh / 2.0;
            let v = rate_sl * (RHO0 / density(mid)).sqrt();
            let dt = dh / v;
            let (wn, we, guess) = self.wind_at(mid);
            guessed += guess * (wn * wn + we * we).sqrt() * dt;
            (lat, lon) = move_ne(lat, lon, wn * dt, we * dt);
            alt -= dh;
            t += dt;
            path.push([lat, lon, alt]);
        }
        let drift = crate::geo::distance(fix.lat, fix.lon, lat, lon);
        Some(Prediction {
            lat,
            lon,
            alt: ground,
            time_to_land: t,
            radius: 100.0 + 0.1 * drift + guessed,
            path: thin(path, 200),
            from_burst,
            burst_alt,
            if_cut_now,
            descent_rate: rate_sl,
            wind_bands: self.winds.len(),
        })
    }

    pub fn view(&self) -> FlightView {
        let launch = self.launch.map(|l| self.point(l));
        let last = self.last.map(|f| self.point(f));
        let flight_time = self.launch.and_then(|l| {
            let end = self
                .events
                .iter()
                .find(|e| e.kind == EventKind::Landing)
                .map(|e| e.at.t + l.t)
                .or(self.last.map(|f| f.t))?;
            Some(end - l.t)
        });
        let top_event = self.events.iter().find(|e| {
            matches!(
                e.kind,
                EventKind::Burst | EventKind::Apogee | EventKind::Float
            )
        });
        let ascent_rate = match (self.launch, top_event) {
            (Some(l), Some(e)) if e.at.t > 0.0 => Some((e.at.alt - l.alt) / e.at.t),
            _ => None,
        };
        let downrange = match (self.launch, self.last) {
            (Some(l), Some(f)) => Some(crate::geo::distance(l.lat, l.lon, f.lat, f.lon)),
            _ => None,
        };
        let alt = self.last.map_or(0.0, |f| f.alt);
        FlightView {
            sysid: self.sysid,
            kind: self.kind,
            phase: self.phase,
            events: self.events.clone(),
            launch,
            last,
            last_age: self.last_at.map(|t| t.elapsed().as_secs_f64()),
            flight_time,
            climb: self.climb,
            speed: self.speed,
            mach: self.speed / speed_of_sound(alt),
            g: self.g,
            max_alt: self.top.map(|t| t.alt),
            max_climb: self.max_climb,
            max_sink: self.max_sink,
            max_speed: self.max_speed,
            max_mach: self.max_mach,
            max_g: self.max_g,
            ascent_rate,
            downrange,
            prediction: self.predict(),
            forecast: self.forecast.clone(),
            settings: self.settings,
        }
    }
}

fn band(alt: f64) -> i32 {
    (alt / BAND).floor() as i32
}

/// Metres north and east from the first point to the second (flat earth).
fn ne(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> (f64, f64) {
    let m = 111_320.0;
    (
        (lat2 - lat1) * m,
        (lon2 - lon1) * m * lat1.to_radians().cos(),
    )
}

fn move_ne(lat: f64, lon: f64, n: f64, e: f64) -> (f64, f64) {
    let m = 111_320.0;
    let lat2 = lat + n / m;
    let lon2 = lon + e / (m * lat.to_radians().cos().max(0.01));
    (lat2, (lon2 + 540.0) % 360.0 - 180.0)
}

fn thin(path: Vec<[f64; 3]>, max: usize) -> Vec<[f64; 3]> {
    if path.len() <= max {
        return path;
    }
    let step = path.len().div_ceil(max);
    let last = *path.last().unwrap();
    let mut out: Vec<_> = path.into_iter().step_by(step).collect();
    if out.last() != Some(&last) {
        out.push(last);
    }
    out
}

/// Sea-level air density of the standard atmosphere, kg/m³.
pub const RHO0: f64 = 1.225;

/// Temperature (K) and pressure (Pa) of the 1976 standard atmosphere, to 51 km.
pub fn isa(alt: f64) -> (f64, f64) {
    let h = alt.clamp(-500.0, 51_000.0);
    if h < 11_000.0 {
        let t = 288.15 - 0.0065 * h;
        (t, 101_325.0 * (t / 288.15).powf(5.255_88))
    } else if h < 20_000.0 {
        (216.65, 22_632.1 * (-0.000_157_688 * (h - 11_000.0)).exp())
    } else if h < 32_000.0 {
        let t = 216.65 + 0.001 * (h - 20_000.0);
        (t, 5_474.89 * (t / 216.65).powf(-34.163_2))
    } else {
        let t = 228.65 + 0.0028 * (h - 32_000.0);
        (t, 868.019 * (t / 228.65).powf(-12.201_1))
    }
}

/// Air density, kg/m³.
pub fn density(alt: f64) -> f64 {
    let (t, p) = isa(alt);
    p / (287.053 * t)
}

/// Speed of sound, m/s.
pub fn speed_of_sound(alt: f64) -> f64 {
    (1.4 * 287.053 * isa(alt).0).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_from_mav_type() {
        assert_eq!(FlightKind::from_mav_type(8), FlightKind::Balloon);
        assert_eq!(FlightKind::from_mav_type(9), FlightKind::Rocket);
        assert_eq!(FlightKind::from_mav_type(7), FlightKind::Other); // airship
        assert_eq!(FlightKind::from_mav_type(2), FlightKind::Other);
    }

    #[test]
    fn standard_atmosphere() {
        assert!((density(0.0) - 1.225).abs() < 0.001);
        assert!((density(11_000.0) - 0.3639).abs() < 0.002);
        assert!((density(30_000.0) - 0.01841).abs() < 0.0005);
        assert!((speed_of_sound(0.0) - 340.3).abs() < 0.5);
        assert!((speed_of_sound(15_000.0) - 295.1).abs() < 0.5);
    }

    #[test]
    fn velocity_from_global_position() {
        let f = Fix::from_global_position(1000, 599_000_000, 107_000_000, 500_000, 100, -200, -300)
            .unwrap();
        assert_eq!(f.vel, Some([1.0, -2.0, 3.0]));
        // All zero: a tracker that sends no velocity.
        let f = Fix::from_global_position(1000, 1, 1, 0, 0, 0, 0).unwrap();
        assert_eq!(f.vel, None);
        // Saturated: faster than int16 cm/s holds.
        let f = Fix::from_global_position(1000, 1, 1, 0, 0, 0, i16::MIN).unwrap();
        assert_eq!(f.vel, None);
        assert!(Fix::from_global_position(1000, 0, 0, 0, 0, 0, 0).is_none());
    }

    fn fix(t: f64, alt: f64, up: f64) -> Fix {
        Fix {
            t,
            lat: 60.0,
            lon: 10.0,
            alt,
            vel: Some([0.0, 0.0, up]),
        }
    }

    #[test]
    fn ground_noise_is_not_a_launch() {
        let mut tr = Tracker::new(1, FlightKind::Balloon);
        for i in 0..600 {
            let noise = if i % 2 == 0 { 8.0 } else { -8.0 };
            tr.on_fix(fix(i as f64, 100.0 + noise, noise / 4.0));
        }
        assert_eq!(tr.phase(), Phase::Ground);
        assert!(tr.predict().is_none());
    }

    #[test]
    fn heard_first_in_flight() {
        let mut tr = Tracker::new(1, FlightKind::Balloon);
        for i in 0..30 {
            tr.on_fix(fix(i as f64, 12_000.0 - 6.0 * i as f64, -6.0));
        }
        assert_eq!(tr.phase(), Phase::Descent);
        assert!(tr.predict().is_some());
    }

    #[test]
    fn floating_balloon_predicts_a_cut_down() {
        let mut tr = Tracker::new(1, FlightKind::Balloon);
        let mut alt = 100.0;
        let mut t = 0.0;
        for _ in 0..10 {
            tr.on_fix(fix(t, alt, 0.0));
            t += 1.0;
        }
        while alt < 20_000.0 {
            alt += 5.0;
            tr.on_fix(fix(t, alt, 5.0));
            t += 1.0;
        }
        for _ in 0..300 {
            tr.on_fix(fix(t, alt, 0.0));
            t += 1.0;
        }
        assert_eq!(tr.phase(), Phase::Float);
        let v = tr.view();
        assert!(v.events.iter().any(|e| e.kind == EventKind::Float));
        assert!(
            (v.ascent_rate.unwrap() - 5.0).abs() < 0.2,
            "{:?}",
            v.ascent_rate
        );
        let p = v.prediction.unwrap();
        assert!(p.if_cut_now);
        assert!(!p.from_burst);
    }

    #[test]
    fn density_corrected_descent() {
        // From 30 km with a 5 m/s sea-level rate it takes about 40 minutes
        // to land, much less than 30000 / 5 s, as the air is thin up high.
        let mut tr = Tracker::new(1, FlightKind::Balloon);
        tr.set_settings(Settings {
            ground_alt: Some(0.0),
            ..Settings::default()
        });
        tr.phase = Phase::Float;
        tr.on_fix(fix(0.0, 30_000.0, 0.0));
        let p = tr.predict().unwrap();
        assert!(
            p.time_to_land > 1_800.0 && p.time_to_land < 3_000.0,
            "{}",
            p.time_to_land
        );
        assert!(p.path.len() <= 201);
        assert_eq!(p.path.last().unwrap()[2], 0.0);
    }
}
