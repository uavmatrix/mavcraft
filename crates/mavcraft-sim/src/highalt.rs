//! Simulated high-altitude balloon and model rocket flights, sent like a
//! simple MAVLink tracker would (autopilot GENERIC, MAV_TYPE_FREE_BALLOON or
//! MAV_TYPE_ROCKET): HEARTBEAT, GLOBAL_POSITION_INT, GPS_RAW_INT, VFR_HUD,
//! SCALED_IMU and SYS_STATUS.
//!
//! The flight is worked out ahead as a table ([`Trajectory`]) and played back
//! at any speed, so tests can fly a three-hour balloon flight in seconds and
//! still check the ground station against the true path.
//!
//! - Balloon: a minute on the pad, 5 m/s up to burst (30 km by default), then
//!   down under a parachute at 5 m/s at sea level, faster in thin air. The
//!   wind depends on altitude only: a jet stream near 11 km blowing east-
//!   north-east and weak easterlies above 20 km.
//! - Rocket: 20 s on the pad, a 2.5 s motor burn (about 11 g) on a rail
//!   tilted 5° east, coast with drag to apogee, a drogue at 20 m/s and the
//!   main parachute at 6 m/s from 300 m above the ground, in a 6 m/s wind.
//!
//! A cut down (MAV_CMD_DO_PARACHUTE release, DO_SET_RELAY on, or DO_SET_SERVO)
//! makes a climbing balloon start down at once, as if it burst there.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavConnection, MavHeader};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HighAltKind {
    Balloon,
    Rocket,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HighAltOptions {
    pub kind: HighAltKind,
    pub sysid: u8,
    /// Launch site: latitude, longitude (degrees) and altitude (m MSL).
    pub home: (f64, f64, f64),
    /// Balloon burst altitude, m MSL.
    pub burst_alt: f64,
    /// Seconds of flight played per second (1 = real time).
    pub speed: f64,
    /// Position reports per second of wall time.
    pub rate_hz: f64,
}

impl HighAltOptions {
    pub fn balloon() -> Self {
        Self {
            kind: HighAltKind::Balloon,
            sysid: 1,
            home: (59.91180, 10.75090, 30.0),
            burst_alt: 30_000.0,
            speed: 1.0,
            rate_hz: 1.0,
        }
    }

    pub fn rocket() -> Self {
        Self {
            kind: HighAltKind::Rocket,
            rate_hz: 10.0,
            ..Self::balloon()
        }
    }
}

/// One point of the flight. `n`/`e` are metres from the launch site.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Sample {
    pub t: f64,
    pub n: f64,
    pub e: f64,
    /// m MSL.
    pub alt: f64,
    pub vn: f64,
    pub ve: f64,
    pub vu: f64,
    /// Specific force the accelerometer feels, g.
    pub g: f64,
}

#[derive(Debug, Clone)]
pub struct Trajectory {
    pub kind: HighAltKind,
    pub home: (f64, f64, f64),
    pub samples: Vec<Sample>,
    /// Launch, top and landing times, s.
    pub launch_t: f64,
    pub top_t: f64,
    pub land_t: f64,
}

/// Standard atmosphere density, kg/m³ (same model the ground station uses,
/// written out again so the simulator stays independent).
pub fn density(alt: f64) -> f64 {
    let h = alt.clamp(-500.0, 51_000.0);
    let (t, p) = if h < 11_000.0 {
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
    };
    p / (287.053 * t)
}

/// The balloon's wind (north, east), m/s, by altitude MSL.
pub fn balloon_wind(alt: f64) -> (f64, f64) {
    // Blowing towards 70° below 20 km, strongest near 11 km; towards 270°
    // above 22 km; turning in between.
    let low = 6.0 + 28.0 * (-((alt - 11_000.0) / 3_500.0).powi(2)).exp();
    let (lo_n, lo_e) = (
        low * 70f64.to_radians().cos(),
        low * 70f64.to_radians().sin(),
    );
    let (hi_n, hi_e) = (0.0, -4.0);
    let k = ((alt - 20_000.0) / 2_000.0).clamp(0.0, 1.0);
    (lo_n + k * (hi_n - lo_n), lo_e + k * (hi_e - lo_e))
}

const ROCKET_WIND: (f64, f64) = (0.0, 6.0);

impl Trajectory {
    pub fn new(opts: &HighAltOptions) -> Self {
        match opts.kind {
            HighAltKind::Balloon => Self::balloon(opts),
            HighAltKind::Rocket => Self::rocket(opts),
        }
    }

    fn balloon(opts: &HighAltOptions) -> Self {
        let ground = opts.home.2;
        let (launch_t, rate) = (60.0, 5.0);
        let mut s = Sample {
            alt: ground,
            g: 1.0,
            ..Default::default()
        };
        let mut out = Vec::new();
        let (mut top_t, mut land_t) = (0.0, 0.0);
        let mut phase = 0; // 0 pad, 1 up, 2 down, 3 landed
        let dt = 1.0;
        loop {
            out.push(s);
            let t = s.t + dt;
            match phase {
                0 if t >= launch_t => phase = 1,
                1 if s.alt >= opts.burst_alt => {
                    phase = 2;
                    top_t = s.t;
                }
                2 if s.alt <= ground => {
                    phase = 3;
                    land_t = s.t;
                }
                3 if t > land_t + 600.0 => break,
                _ => {}
            }
            let (vn, ve, vu) = match phase {
                1 => {
                    let (n, e) = balloon_wind(s.alt);
                    (n, e, rate)
                }
                2 => {
                    let (n, e) = balloon_wind(s.alt);
                    (n, e, -5.0 * (1.225 / density(s.alt)).sqrt())
                }
                _ => (0.0, 0.0, 0.0),
            };
            s = Sample {
                t,
                n: s.n + vn * dt,
                e: s.e + ve * dt,
                alt: (s.alt + vu * dt).max(ground),
                vn,
                ve,
                vu: if phase == 2 && s.alt + vu * dt <= ground {
                    0.0
                } else {
                    vu
                },
                g: if phase == 2 && t - top_t < 15.0 {
                    0.3
                } else {
                    1.0
                },
            };
        }
        Self {
            kind: HighAltKind::Balloon,
            home: opts.home,
            samples: out,
            launch_t,
            top_t,
            land_t,
        }
    }

    fn rocket(opts: &HighAltOptions) -> Self {
        let ground = opts.home.2;
        let launch_t = 20.0;
        let dt = 0.01;
        let tilt = 5f64.to_radians();
        let (mut t, mut n, mut e, mut u) = (0.0f64, 0.0f64, 0.0f64, ground);
        let (mut vn, mut ve, mut vu) = (0.0f64, 0.0f64, 0.0f64);
        let mut out = Vec::new();
        let (mut top_t, mut land_t) = (0.0, 0.0);
        let mut phase = 0; // 0 pad, 1 burn, 2 coast, 3 drogue, 4 main, 5 landed
        let mut g = 1.0;
        let mut k = 0usize;
        loop {
            if k % 5 == 0 {
                out.push(Sample {
                    t,
                    n,
                    e,
                    alt: u,
                    vn,
                    ve,
                    vu,
                    g,
                });
            }
            k += 1;
            match phase {
                0 if t >= launch_t => phase = 1,
                1 if t >= launch_t + 2.5 => phase = 2,
                2 if vu <= 0.0 => {
                    phase = 3;
                    top_t = t;
                }
                3 if u - ground <= 300.0 => phase = 4,
                3 | 4 if u <= ground => {
                    phase = 5;
                    land_t = t;
                    u = ground;
                    (vn, ve, vu) = (0.0, 0.0, 0.0);
                }
                5 if t > land_t + 120.0 => break,
                _ => {}
            }
            let rho = density(u) / 1.225;
            match phase {
                1 | 2 => {
                    let v = (vn * vn + ve * ve + vu * vu).sqrt();
                    let drag = 0.0003 * rho * v * v;
                    let (dn, de, du) = if v > 0.1 {
                        (vn / v, ve / v, vu / v)
                    } else {
                        (0.0, tilt.sin(), tilt.cos())
                    };
                    let thrust = if phase == 1 { 100.0 } else { 0.0 };
                    let (tn, te, tu) = if v > 0.1 {
                        (dn, de, du)
                    } else {
                        (0.0, tilt.sin(), tilt.cos())
                    };
                    let an = thrust * tn - drag * dn;
                    let ae = thrust * te - drag * de;
                    let au = thrust * tu - drag * du - 9.806_65;
                    g = (thrust - drag).abs() / 9.806_65;
                    vn += an * dt;
                    ve += ae * dt;
                    vu += au * dt;
                }
                3 | 4 => {
                    let rate = if phase == 3 { 20.0 } else { 6.0 } / rho.sqrt();
                    // Settle on the parachute within about a second.
                    let a = dt / 1.0;
                    vn += a * (ROCKET_WIND.0 - vn);
                    ve += a * (ROCKET_WIND.1 - ve);
                    vu += a * (-rate - vu);
                    g = 1.0;
                }
                _ => g = 1.0,
            }
            if phase != 5 {
                n += vn * dt;
                e += ve * dt;
                u += vu * dt;
                if phase == 0 {
                    (n, e, u, vn, ve, vu) = (0.0, 0.0, ground, 0.0, 0.0, 0.0);
                }
            }
            t += dt;
        }
        Self {
            kind: HighAltKind::Rocket,
            home: opts.home,
            samples: out,
            launch_t,
            top_t,
            land_t,
        }
    }

    /// The flight at time `t` (held at the ends), linearly interpolated.
    pub fn at(&self, t: f64) -> Sample {
        let s = &self.samples;
        if t <= s[0].t {
            return s[0];
        }
        if t >= s[s.len() - 1].t {
            let mut last = s[s.len() - 1];
            last.t = t;
            return last;
        }
        let i = s.partition_point(|p| p.t <= t);
        let (a, b) = (s[i - 1], s[i]);
        let f = (t - a.t) / (b.t - a.t);
        let l = |x: f64, y: f64| x + f * (y - x);
        Sample {
            t,
            n: l(a.n, b.n),
            e: l(a.e, b.e),
            alt: l(a.alt, b.alt),
            vn: l(a.vn, b.vn),
            ve: l(a.ve, b.ve),
            vu: l(a.vu, b.vu),
            g: l(a.g, b.g),
        }
    }

    pub fn duration(&self) -> f64 {
        self.samples.last().map_or(0.0, |s| s.t)
    }

    pub fn max_alt(&self) -> f64 {
        self.samples.iter().map(|s| s.alt).fold(f64::MIN, f64::max)
    }

    /// Latitude and longitude of a sample.
    pub fn lat_lon(&self, s: &Sample) -> (f64, f64) {
        let m = 111_320.0;
        let lat = self.home.0 + s.n / m;
        let lon = self.home.1 + s.e / (m * self.home.0.to_radians().cos());
        (lat, lon)
    }

    /// Where it lands.
    pub fn landing(&self) -> (f64, f64) {
        self.lat_lon(&self.at(self.land_t))
    }

    /// The messages a tracker would send at time `t`.
    pub fn messages(&self, t: f64) -> Vec<MavMessage> {
        let s = self.at(t);
        let (lat, lon) = self.lat_lon(&s);
        let ms = (t * 1000.0) as u32;
        let cm = |v: f64| (v * 100.0).round().clamp(-32_767.0, 32_767.0) as i16;
        let speed = (s.vn * s.vn + s.ve * s.ve).sqrt();
        let course = (s.ve.atan2(s.vn).to_degrees() + 360.0) % 360.0;
        let rel = s.alt - self.home.2;
        vec![
            MavMessage::GLOBAL_POSITION_INT(GLOBAL_POSITION_INT_DATA {
                time_boot_ms: ms,
                lat: (lat * 1e7) as i32,
                lon: (lon * 1e7) as i32,
                alt: (s.alt * 1000.0) as i32,
                relative_alt: (rel * 1000.0) as i32,
                vx: cm(s.vn),
                vy: cm(s.ve),
                vz: cm(-s.vu),
                hdg: (course * 100.0) as u16,
            }),
            MavMessage::GPS_RAW_INT(GPS_RAW_INT_DATA {
                time_usec: t as u64 * 1_000_000,
                lat: (lat * 1e7) as i32,
                lon: (lon * 1e7) as i32,
                alt: (s.alt * 1000.0) as i32,
                eph: 90,
                epv: 150,
                vel: (speed * 100.0) as u16,
                cog: (course * 100.0) as u16,
                fix_type: GpsFixType::GPS_FIX_TYPE_3D_FIX,
                satellites_visible: 11,
                ..Default::default()
            }),
            MavMessage::VFR_HUD(VFR_HUD_DATA {
                airspeed: 0.0,
                groundspeed: speed as f32,
                heading: course as i16,
                throttle: 0,
                alt: s.alt as f32,
                climb: s.vu as f32,
            }),
            MavMessage::SCALED_IMU(SCALED_IMU_DATA {
                time_boot_ms: ms,
                zacc: (-s.g * 1000.0).clamp(-32_000.0, 32_000.0) as i16,
                ..Default::default()
            }),
        ]
    }
}

/// A simulated balloon or rocket on a MAVLink address (e.g. `udpout:127.0.0.1:14550`).
/// Stops when dropped.
pub struct HighAltSim {
    stop: Arc<AtomicBool>,
    traj: Arc<Mutex<Arc<Trajectory>>>,
    /// Commands that cut the payload down, by name (for tests).
    pub cuts: Arc<Mutex<Vec<String>>>,
}

impl Drop for HighAltSim {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

struct Shared {
    stop: Arc<AtomicBool>,
    traj: Arc<Mutex<Arc<Trajectory>>>,
    cuts: Arc<Mutex<Vec<String>>>,
    start: Instant,
    opts: HighAltOptions,
}

impl HighAltSim {
    pub fn start(address: &str, opts: HighAltOptions) -> std::io::Result<Self> {
        let conn: Arc<mavlink::Connection<MavMessage>> = Arc::new(mavlink::connect(address)?);
        let sh = Arc::new(Shared {
            stop: Arc::new(AtomicBool::new(false)),
            traj: Arc::new(Mutex::new(Arc::new(Trajectory::new(&opts)))),
            cuts: Arc::default(),
            start: Instant::now(),
            opts,
        });
        {
            let (conn, sh) = (conn.clone(), sh.clone());
            thread::Builder::new()
                .name("sim-highalt".into())
                .spawn(move || run(conn, sh))?;
        }
        {
            let (conn, sh) = (conn.clone(), sh.clone());
            thread::Builder::new()
                .name("sim-highalt-rx".into())
                .spawn(move || rx(conn, sh))?;
        }
        Ok(Self {
            stop: sh.stop.clone(),
            traj: sh.traj.clone(),
            cuts: sh.cuts.clone(),
        })
    }

    /// The flight as planned now (it changes after a cut down).
    pub fn trajectory(&self) -> Arc<Trajectory> {
        self.traj.lock().unwrap().clone()
    }
}

fn now(sh: &Shared) -> f64 {
    sh.start.elapsed().as_secs_f64() * sh.opts.speed
}

fn rx(conn: Arc<mavlink::Connection<MavMessage>>, sh: Arc<Shared>) {
    while !sh.stop.load(Ordering::SeqCst) {
        let Ok((_, msg)) = conn.recv() else {
            thread::sleep(Duration::from_millis(5));
            continue;
        };
        let MavMessage::COMMAND_LONG(c) = msg else {
            continue;
        };
        if c.target_system != 0 && c.target_system != sh.opts.sysid {
            continue;
        }
        let cut = match c.command {
            MavCmd::MAV_CMD_DO_PARACHUTE
                if c.param1 == ParachuteAction::PARACHUTE_RELEASE as u32 as f32 =>
            {
                Some("parachute")
            }
            MavCmd::MAV_CMD_DO_SET_RELAY if c.param2 >= 0.5 => Some("relay"),
            MavCmd::MAV_CMD_DO_SET_SERVO => Some("servo"),
            _ => None,
        };
        let result = if cut.is_some() {
            MavResult::MAV_RESULT_ACCEPTED
        } else {
            MavResult::MAV_RESULT_UNSUPPORTED
        };
        let hdr = MavHeader {
            system_id: sh.opts.sysid as u32,
            component_id: 1,
            sequence: 0,
        };
        let _ = conn.send(
            &hdr,
            &MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                command: c.command,
                result,
                ..Default::default()
            }),
        );
        if let Some(how) = cut {
            sh.cuts.lock().unwrap().push(how.to_string());
            let t = now(&sh);
            let mut traj = sh.traj.lock().unwrap();
            // A climbing balloon: the same flight, bursting where it is now.
            let s = traj.at(t);
            if traj.kind == HighAltKind::Balloon && t > traj.launch_t && t < traj.top_t {
                *traj = Arc::new(Trajectory::new(&HighAltOptions {
                    burst_alt: s.alt,
                    ..sh.opts
                }));
            }
        }
    }
}

fn run(conn: Arc<mavlink::Connection<MavMessage>>, sh: Arc<Shared>) {
    let opts = sh.opts;
    let period = Duration::from_secs_f64(1.0 / opts.rate_hz.max(0.1));
    let mut seq = 0u8;
    let mut last_hb: Option<Instant> = None;
    let mavtype = match opts.kind {
        HighAltKind::Balloon => MavType::MAV_TYPE_FREE_BALLOON,
        HighAltKind::Rocket => MavType::MAV_TYPE_ROCKET,
    };
    while !sh.stop.load(Ordering::SeqCst) {
        let mut send = |msg: &MavMessage| {
            let hdr = MavHeader {
                system_id: opts.sysid as u32,
                component_id: 1,
                sequence: seq,
            };
            seq = seq.wrapping_add(1);
            let _ = conn.send(&hdr, msg);
        };
        let t = now(&sh);
        if last_hb.is_none_or(|h| h.elapsed() >= Duration::from_millis(500)) {
            last_hb = Some(Instant::now());
            send(&MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                custom_mode: 0,
                mavtype,
                autopilot: MavAutopilot::MAV_AUTOPILOT_GENERIC,
                base_mode: MavModeFlag::empty(),
                system_status: MavState::MAV_STATE_ACTIVE,
                mavlink_version: 3,
            }));
            send(&MavMessage::SYS_STATUS(SYS_STATUS_DATA {
                voltage_battery: 7_400,
                current_battery: 30,
                battery_remaining: 80,
                ..Default::default()
            }));
        }
        let traj = sh.traj.lock().unwrap().clone();
        for msg in traj.messages(t) {
            send(&msg);
        }
        thread::sleep(period);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn balloon_flight_shape() {
        let tr = Trajectory::new(&HighAltOptions::balloon());
        assert!((tr.max_alt() - 30_000.0).abs() < 10.0);
        // About 100 minutes up, 40 to 50 down.
        let up = tr.top_t - tr.launch_t;
        let down = tr.land_t - tr.top_t;
        assert!((up - 5_994.0).abs() < 10.0, "{up}");
        assert!(down > 2_000.0 && down < 3_200.0, "{down}");
        let (lat, lon) = tr.landing();
        // Drifted tens of km east.
        assert!(lon > 10.75090 + 0.5, "{lat} {lon}");
    }

    #[test]
    fn rocket_flight_shape() {
        let tr = Trajectory::new(&HighAltOptions::rocket());
        let top = tr.max_alt() - 30.0;
        assert!(top > 1_500.0 && top < 4_000.0, "{top}");
        let peak_g = tr.samples.iter().map(|s| s.g).fold(0.0, f64::max);
        assert!(peak_g > 9.0 && peak_g < 14.0, "{peak_g}");
        let peak_v = tr.samples.iter().map(|s| s.vu).fold(0.0, f64::max);
        assert!(peak_v > 150.0 && peak_v < 300.0, "{peak_v}");
        assert!(tr.land_t > tr.top_t + 60.0);
    }

    #[test]
    fn early_burst_follows_the_same_path_up() {
        let a = Trajectory::new(&HighAltOptions::balloon());
        let b = Trajectory::new(&HighAltOptions {
            burst_alt: 12_000.0,
            ..HighAltOptions::balloon()
        });
        let t = b.top_t - 10.0;
        assert_eq!(a.at(t), b.at(t));
        assert!(b.land_t < a.land_t);
    }
}
