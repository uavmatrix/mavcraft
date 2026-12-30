//! Log review end to end on small logs built here (nothing large is kept in
//! the repo): a two-minute ArduCopter DataFlash flight and a PX4 ULog flight,
//! opened, graphed, analysed, exported and used to geotag photos.
//!
//! `MAVCRAFT_REVIEW_LOG=/path/to/log.bin cargo test -p mavcraft-core --test review -- --nocapture`
//! also opens a real log and prints its summary and report.

use std::time::Instant;

use mavcraft_core::autopilot::VehicleClass;
use mavcraft_core::review::analysis::{analyze, Status};
use mavcraft_core::review::dataflash::writer::{Writer as DfWriter, V};
use mavcraft_core::review::exif;
use mavcraft_core::review::geotag::{self, MatchStatus, Mode};
use mavcraft_core::review::ulog::writer::{Body, Writer as UlWriter};
use mavcraft_core::review::{export, Event, Format, ReviewLog};

const LAT0: f64 = 59.9;
const LON0: f64 = 10.75;
/// GPS week/ms of the flight start: 2026-12-05 12:00:00 UTC.
const GWK: u32 = 2447;
const GMS0: u32 = 561_618_000;
const UTC0: u64 = 1_796_472_000_000_000;

/// Roll, pitch and yaw output at a second of the flight, and the roll rate asked for.
type Rate = fn(f64) -> ([f64; 3], f64);

struct Opts {
    vibe_z: f64,
    gps_dropout: bool,
    /// The GPS's Status at a second of the log, when not a 3D fix throughout.
    gps_status: fn(f64) -> u64,
    motor_max: bool,
    /// A second accelerometer that clips and a second GPS; the first GPS
    /// never gets a fix. The log also drops a message every 10 s.
    second: bool,
    with_err: bool,
    /// An ERR (subsystem, code) at this 100 ms step.
    err_at: Option<(u64, u64, u64)>,
    /// The log starts with the vehicle armed: no arming event in it.
    armed_at_start: bool,
    /// Board and servo rail voltage (POWR.Vcc, VServo) at each second.
    powr: fn(f64) -> (f64, f64),
    /// Parameters besides the ones every flight has.
    params: &'static [(&'static str, f64)],
    /// RATE messages.
    rate: Option<Rate>,
    /// Each ESC's RPM (0 to 3) at each second.
    rpm: Option<fn(u64, f64) -> f64>,
    /// Outputs (0 to 3) held at their lowest at a second of the flight.
    held: fn(u64, f64) -> bool,
    /// The camera shots at these seconds of the log say 0, 0: the vehicle
    /// didn't know where it was.
    lost_shots: fn(f64) -> bool,
    /// Parameters changed at a second of the log.
    later: &'static [(f64, &'static str, f64)],
    /// Copter's own take-off and landing events, at these seconds.
    air: Option<[f64; 2]>,
}

impl Default for Opts {
    fn default() -> Self {
        Opts {
            vibe_z: 12.0,
            gps_dropout: false,
            gps_status: |_| 3,
            motor_max: false,
            second: false,
            with_err: false,
            err_at: None,
            armed_at_start: false,
            powr: |s| (5.1 + 0.02 * (s * 0.5).sin(), 0.0),
            params: &[],
            rate: None,
            rpm: None,
            held: |_, _| false,
            lost_shots: |_| false,
            later: &[],
            air: None,
        }
    }
}

/// A 120 s copter flight at 10 Hz: armed 10-110 s, a circle of 100 m,
/// a photo every 5 s from 20 s to 95 s.
fn copter_bin(o: &Opts) -> Vec<u8> {
    let mut w = DfWriter::new();
    w.fmt(129, "UNIT", "QbZ", "TimeUS,Id,Label");
    w.fmt(130, "FMTU", "QBNN", "TimeUS,FmtType,UnitIds,MultIds");
    w.fmt(131, "PARM", "QNf", "TimeUS,Name,Value");
    w.fmt(132, "MSG", "QZ", "TimeUS,Message");
    w.fmt(133, "MODE", "QMBB", "TimeUS,Mode,ModeNum,Rsn");
    w.fmt(134, "EV", "QB", "TimeUS,Id");
    w.fmt(
        135,
        "GPS",
        "QBBIHBcLLeffffB",
        "TimeUS,I,Status,GMS,GWk,NSats,HDop,Lat,Lng,Alt,Spd,GCrs,VZ,Yaw,U",
    );
    w.fmt(136, "VIBE", "QBfffI", "TimeUS,IMU,VibeX,VibeY,VibeZ,Clip");
    w.fmt(137, "MAG", "QBhhh", "TimeUS,I,MagX,MagY,MagZ");
    w.fmt(138, "CTUN", "Qff", "TimeUS,ThI,ThO");
    w.fmt(139, "BAT", "QBff", "TimeUS,Inst,Volt,Curr");
    w.fmt(140, "POWR", "Qff", "TimeUS,Vcc,VServo");
    w.fmt(141, "XKF4", "QBccccc", "TimeUS,C,SV,SP,SH,SM,SVT");
    w.fmt(142, "RCOU", "QHHHH", "TimeUS,C1,C2,C3,C4");
    w.fmt(143, "ERR", "QBB", "TimeUS,Subsys,ECode");
    w.fmt(
        144,
        "CAM",
        "QBHQHLLeeeccc",
        "TimeUS,I,Img,GPSTime,GPSWeek,Lat,Lng,Alt,RelAlt,GPSAlt,R,P,Y",
    );
    w.fmt(146, "DSF", "QI", "TimeUS,Dp");
    w.fmt(145, "ATT", "Qccc", "TimeUS,Roll,Pitch,Yaw");
    w.fmt(
        160,
        "RATE",
        "Qfffffff",
        "TimeUS,RDes,ROut,PDes,POut,YDes,YOut,AOut",
    );
    w.fmt(161, "ESC", "QBf", "TimeUS,Instance,RPM");
    // "#" marks the instance.
    w.msg(
        "FMTU",
        &[V::U(1_000_000), V::U(161), V::S("s#q"), V::S("F--")],
    );
    w.msg("UNIT", &[V::U(1_000_000), V::I(b'v' as i64), V::S("V")]);
    w.msg("UNIT", &[V::U(1_000_000), V::I(b'm' as i64), V::S("m")]);
    w.msg(
        "FMTU",
        &[
            V::U(1_000_000),
            V::U(135),
            V::S("s#-------m-----"),
            V::S("---------------"),
        ],
    );
    w.msg(
        "FMTU",
        &[V::U(1_000_000), V::U(139), V::S("s#vA"), V::S("----")],
    );
    w.msg(
        "FMTU",
        &[V::U(1_000_000), V::U(136), V::S("s#----"), V::S("------")],
    );
    w.msg(
        "FMTU",
        &[V::U(1_000_000), V::U(137), V::S("s#---"), V::S("-----")],
    );
    w.msg(
        "FMTU",
        &[V::U(1_000_000), V::U(141), V::S("s#-----"), V::S("-------")],
    );
    w.msg(
        "MSG",
        &[V::U(1_000_000), V::S("ArduCopter V4.6.2 (abcdef12)")],
    );
    for (n, v) in [
        ("MOT_PWM_MIN", 1000.0),
        ("MOT_PWM_MAX", 2000.0),
        ("BATT_CELL_COUNT", 4.0),
    ] {
        w.msg("PARM", &[V::U(1_000_000), V::S(n), V::F(v)]);
    }
    for k in 1..=4 {
        w.msg(
            "PARM",
            &[
                V::U(1_000_000),
                V::S(&format!("SERVO{k}_FUNCTION")),
                V::F(32.0 + k as f64),
            ],
        );
    }
    for (n, v) in o.params {
        w.msg("PARM", &[V::U(1_000_000), V::S(n), V::F(*v)]);
    }
    w.msg("MODE", &[V::U(1_000_000), V::U(0), V::U(0), V::U(0)]);
    let mut clips = 0u64;
    let mut img = 0u64;
    for i in 0..1200u64 {
        let t = 1_000_000 + i * 100_000; // TimeUS
        let s = i as f64 / 10.0;
        let armed = (10.0..110.0).contains(&s);
        let flying = (15.0..105.0).contains(&s);
        if i == 100 && !o.armed_at_start {
            w.msg("EV", &[V::U(t), V::U(10)]);
        }
        if i == 1100 {
            w.msg("EV", &[V::U(t), V::U(11)]);
        }
        for (_, n, v) in o.later.iter().filter(|l| l.0 == s) {
            w.msg("PARM", &[V::U(t), V::S(n), V::F(*v)]);
        }
        if let Some(air) = o.air {
            for (at, id) in air.into_iter().zip([28, 18]) {
                if s == at {
                    w.msg("EV", &[V::U(t), V::U(id)]);
                }
            }
        }
        if i == 150 {
            w.msg("MODE", &[V::U(t), V::U(5), V::U(5), V::U(1)]);
        }
        if i == 900 {
            w.msg("MODE", &[V::U(t), V::U(6), V::U(6), V::U(1)]);
        }
        // Position: a 100 m circle while flying.
        let a = if flying {
            (s - 15.0) / 90.0 * std::f64::consts::TAU
        } else {
            0.0
        };
        let (dn, de) = (100.0 * a.sin(), 100.0 * (1.0 - a.cos()));
        let lat = LAT0 + dn / 111_320.0;
        let lon = LON0 + de / (111_320.0 * LAT0.to_radians().cos());
        let alt = 100.0 + if flying { 30.0 } else { 0.0 };
        for gps in 0..=u64::from(o.second) {
            let lost = o.gps_dropout && (60.0..62.0).contains(&s) || o.second && gps == 0;
            w.msg(
                "GPS",
                &[
                    V::U(t),
                    V::U(gps),
                    V::U(if lost { 1 } else { (o.gps_status)(s) }),
                    V::U(GMS0 as u64 + i * 100),
                    V::U(GWK as u64),
                    V::U(14),
                    V::F(0.8),
                    V::F(lat),
                    V::F(lon),
                    V::F(alt),
                    V::F(if flying { 3.5 } else { 0.0 }),
                    V::F(0.0),
                    V::F(0.0),
                    V::F(0.0),
                    V::U(1),
                ],
            );
        }
        if o.second && i % 10 == 0 {
            w.msg("DSF", &[V::U(t), V::U(i / 100)]);
        }
        let thr = if flying {
            0.45 + 0.2 * (s / 7.0).sin().abs()
        } else if armed {
            0.1
        } else {
            0.0
        };
        w.msg("CTUN", &[V::U(t), V::F(thr), V::F(thr)]);
        let vz = if flying {
            o.vibe_z + (s * 3.0).sin()
        } else {
            1.0
        };
        if flying && o.vibe_z > 50.0 && i % 50 == 0 {
            clips += 3;
        }
        w.msg(
            "VIBE",
            &[
                V::U(t),
                V::U(0),
                V::F(5.0),
                V::F(6.0),
                V::F(vz),
                V::U(clips),
            ],
        );
        if o.second {
            for imu in 1..=2 {
                w.msg(
                    "VIBE",
                    &[
                        V::U(t),
                        V::U(imu),
                        V::F(5.0),
                        V::F(6.0),
                        V::F(if imu == 2 { 90.0 } else { 15.0 }),
                        V::U(if s > 50.0 { 7 * imu } else { 0 }),
                    ],
                );
            }
        }
        // A clean compass: the field doesn't follow the throttle.
        w.msg("MAG", &[V::U(t), V::U(0), V::I(180), V::I(20), V::I(450)]);
        let volt = 16.6 - if armed { (s - 10.0) / 100.0 * 1.8 } else { 0.0 };
        w.msg(
            "BAT",
            &[
                V::U(t),
                V::U(0),
                V::F(volt),
                V::F(if flying { 18.0 } else { 0.5 }),
            ],
        );
        let (vcc, vservo) = (o.powr)(s);
        w.msg("POWR", &[V::U(t), V::F(vcc), V::F(vservo)]);
        w.msg(
            "XKF4",
            &[
                V::U(t),
                V::U(0),
                V::F(0.1),
                V::F(0.12),
                V::F(0.2),
                V::F(0.05),
                V::F(0.0),
            ],
        );
        let pwm = |k: f64| -> u64 {
            if !armed || (o.held)(k as u64 - 1, s) {
                1000
            } else if o.motor_max && flying && (40.0..70.0).contains(&s) {
                // As far as ArduPilot goes: MOT_SPIN_MAX 0.95.
                if k == 1.0 {
                    1950
                } else {
                    1700
                }
            } else {
                (1000.0 + thr * 900.0 + k * 5.0) as u64
            }
        };
        w.msg(
            "RCOU",
            &[
                V::U(t),
                V::U(pwm(1.0)),
                V::U(pwm(2.0)),
                V::U(pwm(3.0)),
                V::U(pwm(4.0)),
            ],
        );
        if let Some(rate) = o.rate {
            let ([ro, po, yo], want) = rate(s);
            w.msg(
                "RATE",
                &[
                    V::U(t),
                    V::F(want),
                    V::F(ro),
                    V::F(0.0),
                    V::F(po),
                    V::F(0.0),
                    V::F(yo),
                    V::F(if flying { 0.4 } else { 0.0 }),
                ],
            );
        }
        if let Some(rpm) = o.rpm {
            for n in 0..4 {
                let v = if armed { rpm(n, s) } else { 0.0 };
                w.msg("ESC", &[V::U(t), V::U(n), V::F(v)]);
            }
        }
        w.msg(
            "ATT",
            &[
                V::U(t),
                V::F(0.0),
                V::F(0.0),
                V::F((a.to_degrees() + 90.0).rem_euclid(360.0)),
            ],
        );
        if flying && i % 50 == 0 && (20.0..=95.0).contains(&s) {
            img += 1;
            let (lat, lon) = if (o.lost_shots)(s) {
                (0.0, 0.0)
            } else {
                (lat, lon)
            };
            w.msg(
                "CAM",
                &[
                    V::U(t),
                    V::U(0),
                    V::U(img),
                    V::U(GMS0 as u64 + i * 100),
                    V::U(GWK as u64),
                    V::F(lat),
                    V::F(lon),
                    V::F(alt),
                    V::F(30.0),
                    V::F(alt),
                    V::F(0.0),
                    V::F(0.0),
                    V::F(123.0),
                ],
            );
        }
        if let Some((at, subsys, code)) = o.err_at {
            if i == at {
                w.msg("ERR", &[V::U(t), V::U(subsys), V::U(code)]);
            }
        }
        if o.with_err && i == 700 {
            w.msg("ERR", &[V::U(t), V::U(6), V::U(1)]); // battery failsafe
        }
    }
    w.buf
}

fn open(bytes: Vec<u8>, name: &str) -> ReviewLog {
    ReviewLog::from_bytes(name.into(), bytes).expect("opens")
}

fn status(r: &mavcraft_core::review::analysis::Report, id: &str) -> Status {
    r.checks.iter().find(|c| c.id == id).unwrap().status
}

#[test]
fn dataflash_flight_summary_and_graph() {
    let log = open(copter_bin(&Opts::default()), "flight.bin");
    let info = log.info();
    assert_eq!(info.format, Format::DataFlash);
    assert_eq!(info.vehicle, VehicleClass::Copter);
    assert_eq!(info.firmware, "ArduCopter V4.6.2 (abcdef12)");
    assert!(
        (info.duration_s - 119.9).abs() < 0.01,
        "{}",
        info.duration_s
    );
    assert_eq!(info.armed.len(), 1);
    assert!((info.armed[0][0] - 9.999).abs() < 0.01 && (info.armed[0][1] - 109.999).abs() < 0.01);
    let modes: Vec<&str> = info.modes.iter().map(|m| m.name.as_str()).collect();
    assert_eq!(modes, ["STABILIZE", "LOITER", "RTL"]);
    assert_eq!(info.start_utc_us, Some(UTC0));
    assert!(info.params >= 7);
    assert!(info.messages.iter().any(|m| m.key == "GPS[0]"
        && m.fields
            .iter()
            .any(|f| f.name == "Alt" && f.unit.as_deref() == Some("m"))));
    assert!(info.events.iter().any(|e| matches!(e, Event::Armed { .. })));
    // Stats: a 100 m circle is 628 m.
    assert!(
        (info.stats.distance_m - 628.0).abs() < 15.0,
        "{}",
        info.stats.distance_m
    );
    assert!((info.stats.max_alt_m - 30.0).abs() < 0.5);
    assert!((info.stats.flight_time_s - 100.0).abs() < 0.1);

    let s = log.series("VIBE[0]", "VibeZ", 0.0, 200.0, 400).unwrap();
    assert_eq!(s.raw, 1200);
    assert!(s.t.len() <= 402);
    let z = log.series("BAT[0]", "Volt", 50.0, 51.0, 400).unwrap();
    assert_eq!(z.raw, 11);
    // The track and triggers.
    assert!(log.track().len() > 1000);
    assert_eq!(log.triggers().len(), 16);
}

/// A plane that logs while disarmed: its height starts at 0 m until the vehicle has
/// an origin, and jumps again after the landing. Neither is height flown.
#[test]
fn dataflash_height_is_the_flights_own() {
    let mut w = DfWriter::new();
    w.fmt(132, "MSG", "QZ", "TimeUS,Message");
    w.fmt(134, "EV", "QB", "TimeUS,Id");
    w.fmt(
        150,
        "POS",
        "QLLfff",
        "TimeUS,Lat,Lng,Alt,RelHomeAlt,RelOriginAlt",
    );
    w.msg("MSG", &[V::U(0), V::S("ArduPlane V4.6.2 (abcdef12)")]);
    // Second, height above sea level, height above the origin.
    let mut at = |s: u64, alt: f64, rel: f64| {
        let t = V::U(s * 1_000_000);
        match s {
            20 | 50 => w.msg("EV", &[t, V::U(10)]),
            40 | 70 => w.msg("EV", &[t, V::U(11)]),
            _ => {}
        }
        let t = V::U(s * 1_000_000 + 1000);
        w.msg(
            "POS",
            &[
                t,
                V::F(LAT0),
                V::F(LON0),
                V::F(alt),
                V::F(alt - 488.0),
                V::F(rel),
            ],
        );
    };
    for s in 1..80 {
        match s {
            0..=9 => at(s, 0.1, f64::NAN),
            // Carried up to the field, then a flight of 60 m.
            10..=18 => at(s, 488.0, 0.0),
            25..=35 => at(s, 560.0, 72.0),
            // The second flight, from a place 30 m higher, reaches 80 m. Its
            // first position after arming is already up there.
            44..=49 => at(s, 530.0, 42.0),
            50..=65 => at(s, 610.0, 122.0),
            // Disarmed: the height is reset.
            71.. => at(s, 672.0, 184.0),
            _ => at(s, 500.0, 12.0),
        }
    }
    let log = open(w.buf, "plane.bin");
    assert_eq!(log.info().armed.len(), 2, "{:?}", log.info().armed);
    let max = log.info().stats.max_alt_m;
    assert!((max - 80.0).abs() < 0.01, "{max}");
    assert!(log.track().alt.iter().all(|&a| a > 400.0));
}

/// ArduPilot opens the log when the vehicle arms, and the arming itself is
/// often not in it: the first disarm still ends a flight that counts.
#[test]
fn dataflash_log_started_by_arming() {
    let log = open(
        copter_bin(&Opts {
            armed_at_start: true,
            ..Opts::default()
        }),
        "armed.bin",
    );
    let info = log.info();
    assert_eq!(info.armed.len(), 1, "{:?}", info.armed);
    assert!(info.armed[0][0] == 0.0 && (info.armed[0][1] - 109.999).abs() < 0.01);
    assert!((info.stats.flight_time_s - 110.0).abs() < 0.1);
    assert!(matches!(info.events.first(), Some(Event::Armed { t }) if *t == 0.0));
}

#[test]
fn dataflash_clean_flight_passes() {
    let log = open(copter_bin(&Opts::default()), "clean.bin");
    let r = analyze(&log);
    for c in &r.checks {
        assert!(
            matches!(c.status, Status::Pass | Status::Na),
            "{} {:?} {} {:?}",
            c.id,
            c.status,
            c.reason,
            c.values
        );
    }
    assert_eq!(status(&r, "vibration"), Status::Pass);
    assert_eq!(status(&r, "compass"), Status::Pass);
    assert_eq!(status(&r, "battery"), Status::Pass);
    assert_eq!(status(&r, "gps"), Status::Pass);
    assert_eq!(status(&r, "ekf"), Status::Pass);
    assert_eq!(status(&r, "motors"), Status::Pass);
    assert_eq!(r.overall, Status::Pass);
}

#[test]
fn dataflash_problems_are_found() {
    let log = open(
        copter_bin(&Opts {
            vibe_z: 70.0,
            gps_dropout: true,
            motor_max: true,
            with_err: true,
            ..Opts::default()
        }),
        "bad.bin",
    );
    let r = analyze(&log);
    let vib = r.checks.iter().find(|c| c.id == "vibration").unwrap();
    assert_eq!(vib.status, Status::Fail);
    assert_eq!(vib.values["axis"], "Z");
    assert!(vib.t.is_some());
    assert_eq!(vib.fields[0], ["VIBE[0]".to_string(), "VibeZ".to_string()]);
    assert_eq!(status(&r, "gps"), Status::Fail);
    let m = r.checks.iter().find(|c| c.id == "motors").unwrap();
    assert!(matches!(m.status, Status::Warn | Status::Fail), "{m:?}");
    assert_eq!(m.values["motor"], 1);
    assert_eq!(status(&r, "errors"), Status::Fail);
    assert_eq!(r.overall, Status::Fail);
}

#[test]
fn second_sensors_and_motor_numbers_count() {
    let bin = |params| {
        let o = Opts {
            second: true,
            motor_max: true,
            params,
            ..Opts::default()
        };
        open(copter_bin(&o), "second.bin")
    };
    let log = bin(&[]);
    // UTC from the second GPS: the first never had a fix.
    assert_eq!(log.info().start_utc_us, Some(UTC0));
    let r = analyze(&log);
    let get = |id: &str| r.checks.iter().find(|c| c.id == id).unwrap();
    // The second GPS held its fix all flight.
    let c = get("gps");
    assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
    assert_eq!(c.fields[0][0], "GPS[1]");
    // The first accelerometer is fine, the second one clipped 7 times. The
    // third is worse but no EKF uses it.
    let c = get("vibration");
    assert_eq!((c.status, c.reason), (Status::Warn, "clipping"), "{c:?}");
    assert_eq!(c.values["clips"], 7);
    assert_eq!(c.fields[0], ["VIBE[1]".to_string(), "Clip".to_string()]);
    assert!((c.t.unwrap() - 50.1).abs() < 0.05, "{c:?}");
    // 11 messages in the whole log, however often DSF repeats the count.
    let c = get("logging");
    assert_eq!((c.status, c.reason), (Status::Warn, "dropped"), "{c:?}");
    assert_eq!(c.values["count"], 11);
    assert!((c.t.unwrap() - 10.0).abs() < 0.05, "{c:?}");
    // Output 1 is at full output (1950 with MOT_SPIN_MAX 0.95) for 30 s.
    let c = get("motors");
    assert_eq!((c.status, c.reason), (Status::Fail, "saturated"), "{c:?}");
    assert_eq!(c.values["motor"], 1);

    // Output 1 drives motor 4 here, and 1950 isn't the limit.
    let log = bin(&[
        ("EK3_IMU_MASK", 7.0),
        ("SERVO1_FUNCTION", 36.0),
        ("SERVO4_FUNCTION", 33.0),
        ("MOT_SPIN_MAX", 1.0),
    ]);
    let r = analyze(&log);
    let get = |id: &str| r.checks.iter().find(|c| c.id == id).unwrap();
    let c = get("motors");
    assert_ne!(c.reason, "saturated", "{c:?}");
    assert_eq!(c.values["motor"], 4);
    let c = get("vibration");
    assert_eq!((c.status, c.reason), (Status::Fail, "high"), "{c:?}");
    assert_eq!(c.fields[0][0], "VIBE[2]");

    // EKF2 flies it, on the third one only.
    let log = bin(&[
        ("AHRS_EKF_TYPE", 2.0),
        ("EK2_IMU_MASK", 4.0),
        ("EK3_IMU_MASK", 1.0),
    ]);
    let r = analyze(&log);
    let c = r.checks.iter().find(|c| c.id == "vibration").unwrap();
    assert_eq!(c.fields[0][0], "VIBE[2]");

    // A QuadPlane's motors go by Q_M_*, not by MOT_*.
    let log = bin(&[
        ("Q_ENABLE", 1.0),
        ("Q_M_PWM_MIN", 1100.0),
        ("Q_M_PWM_MAX", 1900.0),
        ("Q_M_SPIN_MAX", 0.9),
    ]);
    let r = analyze(&log);
    let c = r.checks.iter().find(|c| c.id == "motors").unwrap();
    assert_eq!(c.reason, "saturated", "{c:?}");
}

/// The report's check `id` for a flight with these voltages (Vcc, VServo at
/// each second; armed 10-110 s) and parameters.
fn powr_check(
    id: &str,
    powr: fn(f64) -> (f64, f64),
    params: &'static [(&'static str, f64)],
) -> Option<mavcraft_core::review::analysis::Check> {
    let log = open(
        copter_bin(&Opts {
            powr,
            params,
            ..Opts::default()
        }),
        "powr.bin",
    );
    analyze(&log).checks.into_iter().find(|c| c.id == id)
}

#[test]
fn board_voltage_counts_while_armed() {
    let power = |powr, params| powr_check("power", powr, params).unwrap();
    // One reading of 1200 dips: found, at its time.
    let c = power(|s| (if s == 60.0 { 4.4 } else { 5.1 }, 0.0), &[]);
    assert_eq!((c.status, c.reason), (Status::Fail, "out"), "{c:?}");
    assert_eq!(c.values["min"], 4.4);
    assert!((c.t.unwrap() - 60.0).abs() < 0.05, "{c:?}");
    // The high one is pointed at when that is what's wrong.
    let c = power(|s| (if s == 70.0 { 5.9 } else { 5.1 }, 0.0), &[]);
    assert_eq!((c.status, c.reason), (Status::Fail, "out"), "{c:?}");
    assert!((c.t.unwrap() - 70.0).abs() < 0.05, "{c:?}");
    // On USB before arming and after landing: not the flight's supply.
    let c = power(
        |s| {
            (
                if (10.0..=110.0).contains(&s) {
                    5.1
                } else {
                    4.4
                },
                0.0,
            )
        },
        &[("BRD_VBUS_MIN", 4.3)],
    );
    assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
    // Under the vehicle's own limit, though above 4.5 V.
    let sag = |s: f64| (if s == 60.0 { 4.85 } else { 5.1 }, 0.0);
    let c = power(sag, &[("BRD_VBUS_MIN", 4.9)]);
    assert_eq!((c.status, c.reason), (Status::Fail, "belowMin"), "{c:?}");
    assert_eq!(c.values["limit"], 4.9);
    // 0 turns that limit off.
    let c = power(sag, &[("BRD_VBUS_MIN", 0.0)]);
    assert_eq!(c.status, Status::Pass, "{c:?}");
    // Not measured: NaN since ArduPilot 4.4, 0 before.
    for powr in [(|_| (f64::NAN, f64::NAN)) as fn(f64) -> _, |_| (0.0, 0.0)] {
        let c = power(powr, &[("BRD_VBUS_MIN", 4.3)]);
        assert_eq!((c.status, c.reason), (Status::Na, "noData"), "{c:?}");
    }
}

/// Armed 10-110 s. Only a fix that was there can be lost.
#[test]
fn a_flight_without_a_gps_fix_lost_nothing() {
    let gps = |gps_status| {
        let o = Opts {
            gps_status,
            ..Opts::default()
        };
        find_check("gps", o).unwrap()
    };
    // Indoors all along, or from before arming.
    for status in [
        (|_| 1) as fn(f64) -> u64,
        |s| if s < 5.0 { 3 } else { 1 },
        |s| if s < 60.0 { 2 } else { 3 },
    ] {
        let c = gps(status);
        assert_eq!((c.status, c.reason), (Status::Warn, "noFix"), "{c:?}");
        assert!((c.t.unwrap() - 10.0).abs() < 0.2, "{c:?}");
        assert_eq!(c.fields[0], ["GPS[0]".to_string(), "Status".to_string()]);
    }
    // No GPS on the vehicle.
    let c = gps(|_| 0);
    assert_eq!((c.status, c.reason), (Status::Na, "noData"), "{c:?}");
    // PX4 logs a GPS only when there is one, and 0 is no fix there too.
    for fix in [0, 1] {
        let r = analyze(&open(px4_ulg_with_fix(1.5, fix), "nofix.ulg"));
        let c = r.checks.iter().find(|c| c.id == "gps").unwrap();
        assert_eq!((c.status, c.reason), (Status::Warn, "noFix"), "{c:?}");
    }
    // A late fix that jumped: the jump is what to look at.
    let c = find_check(
        "gps",
        Opts {
            gps_status: |s| if s < 20.0 { 1 } else { 3 },
            err_at: Some((700, 11, 2)),
            ..Opts::default()
        },
    )
    .unwrap();
    assert_eq!((c.status, c.reason), (Status::Warn, "glitch"), "{c:?}");
    // A fix that comes late and goes again is a lost one.
    let c = gps(|s| if (30.0..60.0).contains(&s) { 3 } else { 1 });
    assert_eq!((c.status, c.reason), (Status::Fail, "lost"), "{c:?}");
    assert!((c.t.unwrap() - 60.0).abs() < 0.2, "{c:?}");
}

fn find_check(id: &str, o: Opts) -> Option<mavcraft_core::review::analysis::Check> {
    let log = open(copter_bin(&o), "check.bin");
    analyze(&log).checks.into_iter().find(|c| c.id == id)
}

#[test]
fn control_output_in_calm_flight() {
    let control = |rate, params| {
        find_check(
            "control",
            Opts {
                rate: Some(rate),
                params,
                ..Opts::default()
            },
        )
    };
    let c = control(|s| ([0.03 * (s * 9.0).sin(), 0.02, 0.05], 0.0), &[]).unwrap();
    assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
    // Noise around the middle, a steady lean, and motors that twist it.
    type Case = (Rate, &'static str, &'static str);
    let cases: [Case; 3] = [
        (
            |s| ([0.0, 0.3 * (s * 9.0).sin(), 0.0], 0.0),
            "noisy",
            "pitch",
        ),
        (|_| ([0.14, 0.0, 0.0], 0.0), "lopsided", "roll"),
        (|_| ([0.0, 0.0, -0.2], 0.0), "twisted", "yaw"),
    ];
    for (rate, reason, axis) in cases {
        let c = control(rate, &[]).unwrap();
        assert_eq!((c.status, c.reason), (Status::Warn, reason), "{c:?}");
        assert_eq!(c.values["axis"], axis);
    }
    // Only while the pilot turns it hard, or on the ground: not a fault.
    let c = control(
        |s| {
            let hard = (30.0..50.0).contains(&s) || !(15.0..105.0).contains(&s);
            let out = if hard { 0.5 * (s * 9.0).sin() } else { 0.02 };
            ([out, 0.0, 0.0], if hard { 90.0 } else { 0.0 })
        },
        &[],
    )
    .unwrap();
    assert_eq!(c.status, Status::Pass, "{c:?}");
    // Armed on the ground with the throttle up a little: the vehicle's own
    // take-off and landing say when it flew.
    let c = find_check(
        "control",
        Opts {
            rate: Some(|s| {
                let out = if s > 80.0 {
                    0.5 * (s * 9.0).sin()
                } else {
                    0.02
                };
                ([out, 0.0, 0.0], 0.0)
            }),
            air: Some([15.0, 80.0]),
            ..Opts::default()
        },
    );
    assert_eq!(c.unwrap().status, Status::Pass);
    // A helicopter's outputs mean something else, and a log without RATE has no line.
    assert!(control(|_| ([0.5, 0.0, 0.0], 0.0), &[("H_RSC_MODE", 1.0)]).is_none());
    assert!(find_check("control", Opts::default()).is_none());
}

#[test]
fn a_motor_that_stops_in_flight() {
    let esc = |rpm| {
        find_check(
            "esc",
            Opts {
                rpm: Some(rpm),
                ..Opts::default()
            },
        )
    };
    let c = esc(|_, _| 6000.0).unwrap();
    assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
    let c = esc(|n, s| if n == 2 && s >= 60.0 { 0.0 } else { 6000.0 }).unwrap();
    assert_eq!((c.status, c.reason), (Status::Fail, "stopped"), "{c:?}");
    assert_eq!(c.values["esc"], 3);
    assert!((c.t.unwrap() - 60.0).abs() < 0.15, "{c:?}");
    // One bad reading, a slow start of one motor, or all stopped after landing.
    for ok in [
        (|n, s| if n == 1 && s == 50.0 { 0.0 } else { 6000.0 }) as fn(u64, f64) -> f64,
        |n, s| if n == 1 && s < 14.0 { 0.0 } else { 6000.0 },
        |_, s| if s > 105.0 { 0.0 } else { 6000.0 },
    ] {
        assert_eq!(esc(ok).unwrap().status, Status::Pass);
    }
    // Stopped because its output said so: a QuadPlane flying on its wing, or
    // the motors running down after touchdown.
    let c = find_check(
        "esc",
        Opts {
            rpm: Some(|n, s| if n < 3 && s >= 60.0 { 0.0 } else { 6000.0 }),
            held: |n, s| n < 3 && s >= 60.0,
            params: &[("Q_ENABLE", 1.0)],
            ..Opts::default()
        },
    );
    assert_eq!(c.unwrap().status, Status::Pass);
    // ESCs that send no RPM have nothing to check.
    assert!(esc(|_, _| 0.0).is_none());
    assert!(esc(|_, _| f64::NAN).is_none());
}

#[test]
fn arming_checks_turned_off() {
    let arming = |params| {
        find_check(
            "arming",
            Opts {
                params,
                ..Opts::default()
            },
        )
    };
    for (params, status, reason) in [
        (
            &[("ARMING_CHECK", 1.0)] as &'static [(&'static str, f64)],
            Status::Pass,
            "ok",
        ),
        (&[("ARMING_CHECK", 0.0)], Status::Warn, "off"),
        (&[("ARMING_CHECK", 1048566.0)], Status::Warn, "some"),
        (&[("ARMING_SKIPCHK", 0.0)], Status::Pass, "ok"),
        (&[("ARMING_SKIPCHK", -1.0)], Status::Warn, "off"),
        (&[("ARMING_SKIPCHK", 8.0)], Status::Warn, "some"),
    ] {
        let c = arming(params).unwrap();
        assert_eq!((c.status, c.reason), (status, reason), "{c:?}");
        assert_eq!(c.values["name"], params[0].0);
    }
    assert!(arming(&[]).is_none());
    // What it armed with counts (armed at 10 s), not a change after that.
    for (at, status) in [(5.0, Status::Warn), (60.0, Status::Pass)] {
        let later: &'static [(f64, &'static str, f64)] = if at == 5.0 {
            &[(5.0, "ARMING_CHECK", 0.0), (60.0, "ARMING_CHECK", 1.0)]
        } else {
            &[(60.0, "ARMING_CHECK", 0.0)]
        };
        let c = find_check(
            "arming",
            Opts {
                params: &[("ARMING_CHECK", 1.0)],
                later,
                ..Opts::default()
            },
        );
        assert_eq!(c.unwrap().status, status, "changed at {at}");
    }
}

#[test]
fn servo_rail_against_its_limit() {
    const LIMIT: &[(&str, f64)] = &[("BRD_VSERVO_MIN", 4.8)];
    let sag = |s: f64| (5.1, if s == 60.0 { 4.6 } else { 6.0 });
    let c = powr_check("servoRail", sag, LIMIT).unwrap();
    assert_eq!((c.status, c.reason), (Status::Fail, "belowMin"), "{c:?}");
    assert_eq!(
        (&c.values["min"], &c.values["limit"]),
        (&4.6.into(), &4.8.into())
    );
    assert!((c.t.unwrap() - 60.0).abs() < 0.05, "{c:?}");
    assert_eq!(c.fields[0], ["POWR".to_string(), "VServo".to_string()]);
    // Low only before arming (the BEC not yet on).
    let c = powr_check(
        "servoRail",
        |s| (5.1, if s < 10.0 { 0.0 } else { 6.0 }),
        LIMIT,
    )
    .unwrap();
    assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
    // No limit set: the range, without a verdict...
    let c = powr_check("servoRail", sag, &[]).unwrap();
    assert_eq!((c.status, c.reason), (Status::Na, "noLimit"), "{c:?}");
    // ...unless the rail lost its supply in flight.
    for cut in [
        (|s| (5.1, if s > 100.0 { 0.0 } else { 6.0 })) as fn(f64) -> _,
        |s| (5.1, if s > 20.0 { 0.0 } else { 6.0 }),
        // Gone within the first 1% of the time armed.
        |s| (5.1, if s > 11.0 { 0.0 } else { 6.0 }),
    ] {
        let c = powr_check("servoRail", cut, &[]).unwrap();
        assert_eq!((c.status, c.reason), (Status::Fail, "lost"), "{c:?}");
    }
    // Nothing on the rail, or not measured: no line in the report.
    for powr in [
        (|_| (5.1, 0.0)) as fn(f64) -> _,
        |_| (5.1, 0.4),
        |s| (5.1, if s == 60.0 { 4.0 } else { 0.4 }),
        |_| (5.1, f64::NAN),
    ] {
        assert!(powr_check("servoRail", powr, &[]).is_none());
    }
    assert!(powr_check("servoRail", |_| (5.1, f64::NAN), LIMIT).is_none());
}

#[test]
fn kml_and_gpx() {
    let log = open(copter_bin(&Opts::default()), "flight.bin");
    let mut k = Vec::new();
    export::kml(&log, &mut k).unwrap();
    let k = String::from_utf8(k).unwrap();
    assert!(k.contains("<gx:Track>") && k.contains("2026-12-05T12:00:"));
    assert!(k.contains("<name>LOITER</name>"));
    let mut g = Vec::new();
    export::gpx(&log, &mut g).unwrap();
    let g = String::from_utf8(g).unwrap();
    assert!(g.matches("<trkpt").count() > 1000);
    assert!(g.contains("<time>2026-12-05T12:01:"));
}

#[test]
fn csv_of_the_graphed_fields() {
    let log = open(copter_bin(&Opts::default()), "flight.bin");
    let f = |k: &str, f: &str| (k.to_string(), f.to_string());
    let fields = [f("ATT", "Roll"), f("NOPE", "x"), f("BAT[0]", "Volt")];
    let mut out = Vec::new();
    let rows = export::csv(&log, &fields, 20.0, 30.0, &mut out).unwrap();
    let text = String::from_utf8(out).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), rows + 1);
    assert!(lines[0].starts_with("time_s,utc,ATT.Roll"), "{}", lines[0]);
    assert!(lines[0].contains(",BAT[0].Volt") && !lines[0].contains("NOPE"));
    // Every sample of both fields is in the file, in order of time.
    let n = |k: &str, f: &str| log.column(k, f).unwrap().slice(20.0, 30.0).0.len();
    let filled = |c: usize| {
        let cells = lines[1..].iter().map(|l| l.split(',').nth(c).unwrap());
        cells.filter(|v| !v.is_empty()).count()
    };
    assert_eq!(filled(2), n("ATT", "Roll"));
    assert_eq!(filled(3), n("BAT[0]", "Volt"));
    let times: Vec<f64> = lines[1..]
        .iter()
        .map(|l| l.split(',').next().unwrap().parse().unwrap())
        .collect();
    assert!(times.windows(2).all(|w| w[0] < w[1]));
    assert!(times[0] >= 20.0 && *times.last().unwrap() <= 30.0);
    assert!(lines[1].contains("2026-12-05T12:00:2"));
}

#[test]
fn geotag_by_triggers_and_by_time() {
    let log = open(copter_bin(&Opts::default()), "flight.bin");
    let dir = std::env::temp_dir().join(format!("mavcraft-geotag-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // 16 photos, camera clock 1 hour ahead of UTC (local time), 2.5 s late.
    for k in 0..16u64 {
        let utc_s = UTC0 / 1_000_000 + 20 + k * 5; // shots at log t=20, 25 ...
        let cam_s = utc_s + 3600 + 2;
        let (y, mo, d, h, mi, s) = mavcraft_core::logging::civil(cam_s * 1_000_000);
        let dt = format!("{y:04}:{mo:02}:{d:02} {h:02}:{mi:02}:{s:02}");
        std::fs::write(
            dir.join(format!("IMG_{:04}.JPG", k + 1)),
            exif::test_jpeg(Some(&dt), k % 2 == 1),
        )
        .unwrap();
    }
    std::fs::write(dir.join("notes.txt"), "x").unwrap();
    // What a Mac leaves beside a photo on a memory card.
    std::fs::write(dir.join("._IMG_0001.JPG"), b"\0\x05\x16\x07").unwrap();
    let photos = geotag::scan(&dir).unwrap();
    assert_eq!(photos.len(), 16);
    assert_eq!(photos[0].name, "IMG_0001.JPG");

    let p = geotag::preview(&log, &photos, Mode::Triggers { skip: 0 });
    assert_eq!((p.triggers, p.matched), (16, 16));
    let off = p.suggested_offset_s.unwrap();
    // 3600 s ahead, 2 s late, and the SubSec 0.25 s in the test JPEG.
    assert!((off + 3602.25).abs() < 0.2, "{off}");
    assert_eq!(p.photos[3].yaw, Some(123.0));

    let skip = geotag::preview(&log, &photos, Mode::Triggers { skip: 1 });
    assert_eq!(skip.matched, 15);
    assert_eq!(skip.photos[15].status, MatchStatus::NoTrigger);

    let tp = geotag::preview(&log, &photos, Mode::Time { offset_s: off });
    assert_eq!(tp.matched, 16);
    for (a, b) in p.photos.iter().zip(&tp.photos) {
        let d = mavcraft_core::review::haversine(a.lat, a.lon, b.lat, b.lon);
        assert!(d < 2.0, "{} {d}", a.name);
    }

    let w = geotag::write(&p.photos, false);
    assert_eq!(w.written, 16, "{:?}", w.failed);
    let tagged = std::fs::read(dir.join("geotagged").join("IMG_0005.JPG")).unwrap();
    let (lat, lon, _) = exif::read_gps(&tagged).unwrap();
    assert!((lat - p.photos[4].lat).abs() < 1e-6 && (lon - p.photos[4].lon).abs() < 1e-6);
    // Originals untouched.
    assert!(exif::read_gps(&std::fs::read(dir.join("IMG_0005.JPG")).unwrap()).is_none());
    std::fs::remove_dir_all(&dir).unwrap();
}

/// ArduPilot logs 0, 0 for a shot it takes before it knows where it is
/// (AP_Camera's Write_CameraInfo). Such a photo is never placed at 0, 0.
#[test]
fn a_shot_without_a_position_is_not_placed_at_zero() {
    let photos: Vec<geotag::Photo> = (0..16)
        .map(|k| geotag::Photo {
            path: format!("IMG_{k:04}.JPG"),
            name: format!("IMG_{k:04}.JPG"),
            taken_us: None,
            utc_offset_s: None,
            has_gps: false,
        })
        .collect();
    let all = open(copter_bin(&Opts::default()), "flight.bin");
    let want = geotag::preview(&all, &photos, Mode::Triggers { skip: 0 });

    // The track knows where the vehicle was: the shot goes there.
    let some = Opts {
        lost_shots: |s| s < 26.0,
        ..Opts::default()
    };
    let log = open(copter_bin(&some), "flight.bin");
    let got = geotag::preview(&log, &photos, Mode::Triggers { skip: 0 });
    assert_eq!((got.triggers, got.matched), (16, 16));
    for (a, b) in want.photos.iter().zip(&got.photos) {
        let d = mavcraft_core::review::haversine(a.lat, a.lon, b.lat, b.lon);
        assert!(d < 1.0, "{} is {d} m off", a.name);
    }

    // No GPS until 27 s: the first two shots stay without a place, and the
    // third is still the third photo's.
    let none = Opts {
        gps_status: |s| if s < 27.0 { 1 } else { 3 },
        ..some
    };
    let log = open(copter_bin(&none), "flight.bin");
    let got = geotag::preview(&log, &photos, Mode::Triggers { skip: 0 });
    assert_eq!((got.triggers, got.matched), (16, 14));
    assert_eq!(got.photos[0].status, MatchStatus::Outside);
    assert_eq!(got.photos[1].status, MatchStatus::Outside);
    assert_eq!(got.photos[2].lat, want.photos[2].lat);
}

/// The same in a PX4 log. Every shot keeps its number, and one in a long hole
/// in the track isn't placed on a straight line across it.
#[test]
fn px4_shots_without_a_position() {
    let shots = |capture: bool| {
        let mut w = UlWriter::new();
        w.info("char[3] sys_name", b"PX4");
        w.format(
            "vehicle_global_position",
            "uint64_t timestamp;double lat;double lon;float alt;",
        );
        w.format(
            "camera_capture",
            "uint64_t timestamp;double lat;double lon;float alt;",
        );
        w.format("camera_trigger", "uint64_t timestamp;uint32_t seq;");
        let gp = w.add("vehicle_global_position", 0);
        let cam = w.add(
            if capture {
                "camera_capture"
            } else {
                "camera_trigger"
            },
            0,
        );
        for i in 0..100u64 {
            let t = 2_000_000 + i * 1_000_000;
            // Position from 10 s, none from 50 to 80 s.
            if (10..50).contains(&i) || i >= 80 {
                let lat = LAT0 + i as f64 * 1e-5;
                w.data(gp, &Body::default().u64(t).f64(lat).f64(LON0).f32(150.0).0);
            }
            if [5, 20, 60, 90].contains(&i) {
                let b = Body::default().u64(t);
                let b = if capture {
                    b.f64(0.0).f64(0.0).f32(0.0)
                } else {
                    b.u32(i as u32)
                };
                w.data(cam, &b.0);
            }
        }
        open(w.buf, "shots.ulg").triggers()
    };
    for capture in [true, false] {
        let s = shots(capture);
        let placed: Vec<bool> = s.iter().map(|t| t.has_position()).collect();
        assert_eq!(placed, [false, true, false, true], "capture {capture}");
        assert!((s[1].lat - (LAT0 + 20e-5)).abs() < 1e-9, "{}", s[1].lat);
    }
}

/// A PX4 multicopter flight: 60 s at 10 Hz, armed 5-55 s.
fn px4_ulg(vibe: f32) -> Vec<u8> {
    px4_ulg_with_fix(vibe, 3)
}

fn px4_ulg_with_fix(vibe: f32, fix: u8) -> Vec<u8> {
    let mut w = UlWriter::new();
    w.info("char[3] sys_name", b"PX4");
    w.info("uint32_t ver_sw_release", &0x010f00ffu32.to_le_bytes());
    w.param_i("MAV_TYPE", 2);
    w.param_f("MPC_XY_VEL_MAX", 12.0);
    w.format("vehicle_status", "uint64_t timestamp;uint8_t nav_state;uint8_t arming_state;uint8_t vehicle_type;bool is_vtol;");
    w.format(
        "vehicle_global_position",
        "uint64_t timestamp;double lat;double lon;float alt;",
    );
    w.format(
        "vehicle_gps_position",
        "uint64_t timestamp;uint64_t time_utc_usec;int32_t lat;int32_t lon;int32_t alt;float eph;uint8_t fix_type;uint8_t satellites_used;",
    );
    w.format(
        "vehicle_imu_status",
        "uint64_t timestamp;float accel_vibration_metric;uint32_t[3] accel_clipping;",
    );
    w.format("battery_status", "uint64_t timestamp;float voltage_v;");
    w.format("estimator_status", "uint64_t timestamp;float vel_test_ratio;float pos_test_ratio;float hgt_test_ratio;float mag_test_ratio;");
    w.format("actuator_motors", "uint64_t timestamp;float[4] control;");
    w.format(
        "camera_capture",
        "uint64_t timestamp;double lat;double lon;float alt;",
    );
    let st = w.add("vehicle_status", 0);
    let gp = w.add("vehicle_global_position", 0);
    let gps = w.add("vehicle_gps_position", 0);
    let imu = w.add("vehicle_imu_status", 0);
    let bat = w.add("battery_status", 0);
    let est = w.add("estimator_status", 0);
    let mot = w.add("actuator_motors", 0);
    let cam = w.add("camera_capture", 0);
    for i in 0..600u64 {
        let t = 2_000_000 + i * 100_000;
        let s = i as f64 / 10.0;
        let armed = (5.0..55.0).contains(&s);
        let nav = if s < 20.0 {
            2
        } else if s < 50.0 {
            3
        } else {
            5
        };
        w.data(
            st,
            &Body::default()
                .u64(t)
                .u8(nav)
                .u8(if armed { 2 } else { 1 })
                .u8(1)
                .u8(0)
                .0,
        );
        let lat = LAT0 + s * 1e-5;
        w.data(gp, &Body::default().u64(t).f64(lat).f64(LON0).f32(150.0).0);
        w.data(
            gps,
            &Body::default()
                .u64(t)
                .u64(UTC0 + i * 100_000)
                .i32((lat * 1e7) as i32)
                .i32((LON0 * 1e7) as i32)
                .i32(150_000)
                .f32(0.9)
                .u8(fix)
                .u8(16)
                .0,
        );
        w.data(
            imu,
            &Body::default()
                .u64(t)
                .f32(if armed { vibe } else { 0.2 })
                .u32(0)
                .u32(0)
                .u32(0)
                .0,
        );
        w.data(bat, &Body::default().u64(t).f32(16.4 - s as f32 * 0.02).0);
        w.data(
            est,
            &Body::default().u64(t).f32(0.1).f32(0.1).f32(0.2).f32(0.1).0,
        );
        let c = if armed { 0.5 } else { 0.0 };
        w.data(mot, &Body::default().u64(t).f32(c).f32(c).f32(c).f32(c).0);
        if armed && i % 100 == 0 {
            w.data(cam, &Body::default().u64(t).f64(lat).f64(LON0).f32(150.0).0);
        }
    }
    // Arming refused on the ground: the vehicle's checks working, not a fault.
    w.text(b'2', 2_000_000, "Preflight Fail: Accel Sensor 0 missing");
    w.text(
        b'2',
        3_000_000,
        "Arming denied: Resolve system health failures first",
    );
    w.text(b'3', 30_000_000, "Navigation error: something");
    // An arming check message while armed doesn't count either.
    w.text(b'2', 31_000_000, "Arming denied: already armed");
    // After landing, disarmed: an arming check, and a real error, both outside the flight.
    w.text(b'2', 58_000_000, "PreArm: Throttle below failsafe");
    w.text(b'2', 59_000_000, "Critical: navigation failure");
    w.buf
}

#[test]
fn ulog_flight() {
    let log = open(px4_ulg(1.5), "flight.ulg");
    let info = log.info();
    assert_eq!(info.format, Format::ULog);
    assert_eq!(info.vehicle, VehicleClass::Copter);
    assert_eq!(info.firmware, "PX4 v1.15.0");
    assert_eq!(info.armed.len(), 1);
    let modes: Vec<&str> = info.modes.iter().map(|m| m.name.as_str()).collect();
    assert_eq!(modes, ["POSCTL", "MISSION", "RTL"]);
    assert_eq!(info.start_utc_us, Some(UTC0));
    assert_eq!(log.triggers().len(), 5);
    assert!(log.track().len() > 500);
    let r = analyze(&log);
    assert_eq!(status(&r, "vibration"), Status::Pass);
    assert_eq!(status(&r, "ekf"), Status::Pass);
    assert_eq!(status(&r, "gps"), Status::Pass);
    assert_eq!(status(&r, "motors"), Status::Pass);
    // The logged error.
    let e = r.checks.iter().find(|c| c.id == "errors").unwrap();
    assert_eq!(e.status, Status::Warn);
    assert_eq!(e.values["text"], "Navigation error: something");
    assert_eq!(
        e.values["count"], 1,
        "arming checks on the ground don't count"
    );

    let bad = analyze(&open(px4_ulg(12.0), "bad.ulg"));
    assert_eq!(status(&bad, "vibration"), Status::Fail);
}

/// Several IMUs: the ones the vehicle flies on count, not just the first.
#[test]
fn px4_vibration_of_the_imus_in_use() {
    // (vibration metric, clips per second) of each IMU; (from second, IMU)
    // picked by the sensor voting. Armed from 5 s.
    let ulg = |mode: i32, multi: i32, imus: &[(f32, u32)], picks: &[(u64, u32)]| {
        let mut w = UlWriter::new();
        w.info("char[3] sys_name", b"PX4");
        w.param_i("MAV_TYPE", 2);
        w.param_i("SENS_IMU_MODE", mode);
        w.param_i("EKF2_MULTI_IMU", multi);
        w.format("vehicle_status", "uint64_t timestamp;uint8_t nav_state;uint8_t arming_state;uint8_t vehicle_type;bool is_vtol;");
        w.format(
            "sensor_selection",
            "uint64_t timestamp;uint32_t accel_device_id;",
        );
        w.format(
            "vehicle_imu_status",
            "uint64_t timestamp;uint32_t accel_device_id;float accel_vibration_metric;uint32_t[3] accel_clipping;",
        );
        let st = w.add("vehicle_status", 0);
        let sel = w.add("sensor_selection", 0);
        let ids: Vec<u16> = (0..imus.len())
            .map(|i| w.add("vehicle_imu_status", i as u8))
            .collect();
        for (at, k) in picks {
            let t = 2_000_000 + at * 1_000_000;
            w.data(sel, &Body::default().u64(t).u32(100 + k).0);
        }
        for i in 0..30u64 {
            let t = 2_000_000 + i * 1_000_000;
            let arming = if i < 5 { 1 } else { 2 };
            let status = Body::default().u64(t).u8(2).u8(arming).u8(1).u8(0);
            w.data(st, &status.0);
            for (k, (vibe, clips)) in imus.iter().enumerate() {
                let body = Body::default().u64(t).u32(100 + k as u32).f32(*vibe);
                let body = body.u32(0).u32(clips * i as u32).u32(0);
                w.data(ids[k], &body.0);
            }
        }
        let r = analyze(&open(w.buf, "imus.ulg"));
        r.checks.into_iter().find(|c| c.id == "vibration").unwrap()
    };
    let imus = [(1.0, 0), (12.0, 0), (1.5, 0)];
    // One estimator, on the IMU the voting picked.
    let c = ulg(1, 0, &imus, &[(0, 1)]);
    assert_eq!(c.status, Status::Fail);
    assert_eq!(c.values["peak"], 12.0);
    assert_eq!(ulg(1, 0, &imus, &[(0, 0)]).status, Status::Pass);
    // Dropped before arming, it doesn't; dropped in flight, it does.
    let c = ulg(1, 0, &imus, &[(0, 1), (3, 0)]);
    assert_eq!((c.status, &c.values["peak"]), (Status::Pass, &1.0.into()));
    let c = ulg(1, 0, &imus, &[(0, 1), (20, 0)]);
    assert_eq!(c.status, Status::Fail);
    // Only the clips while it flew the vehicle count: from 5 to 9 s.
    let c = ulg(1, 0, &[(1.0, 0), (1.0, 2)], &[(0, 1), (10, 0)]);
    assert_eq!(c.values["clips"], 8);
    // An estimator per IMU: each of them counts, the ones without don't.
    assert_eq!(ulg(0, 3, &imus, &[(0, 0)]).status, Status::Fail);
    assert_eq!(ulg(0, 1, &imus, &[(0, 0)]).status, Status::Pass);
    // Clipping alone points at the counter that rose.
    let c = ulg(0, 3, &[(1.0, 0), (1.0, 0), (1.0, 2)], &[]);
    assert_eq!(c.status, Status::Warn);
    assert_eq!(c.values["clips"], 48);
    let show = serde_json::to_string(&c).unwrap();
    assert!(
        show.contains("vehicle_imu_status[2]") && show.contains("accel_clipping[1]"),
        "{show}"
    );
}

/// A log whose header starts after the vehicle armed: the arming sample is
/// stamped before t=0, and the timeline starts at 0:00, not "-0:01".
#[test]
fn ulog_events_never_before_the_start() {
    let mut bytes = px4_ulg(1.5);
    // Logger start 8 s into boot; the vehicle armed at 7 s.
    bytes[8..16].copy_from_slice(&8_000_000u64.to_le_bytes());
    let log = open(bytes, "late.ulg");
    let info = log.info();
    assert_eq!(info.armed[0][0], 0.0, "{:?}", info.armed);
    assert!(info.events.iter().all(|e| e.t() >= 0.0));
    assert!(info.modes.iter().all(|m| m.t0 >= 0.0));

    // Logger start after a mode change (s=20): one mode span at 0:00, the
    // one in use then, and no zero-length leftovers.
    let mut bytes = px4_ulg(1.5);
    bytes[8..16].copy_from_slice(&25_000_000u64.to_le_bytes());
    let log = open(bytes, "later.ulg");
    let info = log.info();
    assert_eq!(
        info.modes.iter().filter(|m| m.t0 == 0.0).count(),
        1,
        "{:?}",
        info.modes
    );
    assert!(info.modes.iter().all(|m| m.t1 > m.t0), "{:?}", info.modes);
    let armed_at_0 = info
        .events
        .iter()
        .filter(|e| matches!(e, Event::Armed { t } if *t == 0.0));
    assert_eq!(armed_at_0.count(), 1);

    // Logger start after the vehicle armed and disarmed again (s=5..55):
    // nothing armed in this log at all.
    let mut bytes = px4_ulg(1.5);
    bytes[8..16].copy_from_slice(&58_000_000u64.to_le_bytes());
    let log = open(bytes, "after.ulg");
    let info = log.info();
    assert!(info.armed.is_empty(), "{:?}", info.armed);
    assert!(!info
        .events
        .iter()
        .any(|e| matches!(e, Event::Armed { .. } | Event::Disarmed { .. })));
}

#[test]
fn rejects_other_files() {
    assert!(ReviewLog::from_bytes("x.bin".into(), b"hello world".to_vec()).is_err());
    assert!(ReviewLog::from_bytes("x.ulg".into(), Vec::new()).is_err());
}

/// A 30 MB log (about 1.5 million messages) opens and graphs quickly.
#[test]
fn big_log_is_fast() {
    let one = copter_bin(&Opts::default());
    // Repeat the body with later timestamps is overkill; repeated copies of
    // the same flight still exercise the indexer at full size.
    let mut big = Vec::with_capacity(one.len() * 25);
    for _ in 0..25 {
        big.extend_from_slice(&one);
    }
    let t0 = Instant::now();
    let log = open(big, "big.bin");
    let open_ms = t0.elapsed().as_millis();
    let t1 = Instant::now();
    let s = log.series("VIBE[0]", "VibeZ", 0.0, 1e9, 2000).unwrap();
    let graph_ms = t1.elapsed().as_millis();
    assert!(s.t.len() <= 2002);
    eprintln!(
        "{} MB: open {open_ms} ms, first graph {graph_ms} ms",
        log.info().size / 1_000_000
    );
    // Generous bounds for slow CI runners in debug builds.
    assert!(open_ms < 15_000, "{open_ms}");
}

#[test]
fn real_log_if_given() {
    let Ok(path) = std::env::var("MAVCRAFT_REVIEW_LOG") else {
        return;
    };
    let t0 = Instant::now();
    let log = ReviewLog::open(std::path::Path::new(&path)).expect("opens");
    let info = log.info();
    eprintln!(
        "opened in {} ms: {} {:?} {:.0}s {} messages, {} params, utc {:?}",
        t0.elapsed().as_millis(),
        info.firmware,
        info.vehicle,
        info.duration_s,
        info.messages.len(),
        info.params,
        info.start_utc_us
    );
    eprintln!(
        "modes: {:?}",
        info.modes
            .iter()
            .map(|m| (m.t0 as i64, &m.name))
            .collect::<Vec<_>>()
    );
    eprintln!("armed: {:?} stats {:?}", info.armed, info.stats);
    eprintln!("events: {}", info.events.len());
    eprintln!(
        "track: {} points, triggers: {}",
        log.track().len(),
        log.triggers().len()
    );
    if let Ok(dump) = std::env::var("MAVCRAFT_REVIEW_DUMP") {
        let (k, f) = dump.split_once(':').unwrap();
        let c = log.column(k, f).unwrap();
        eprintln!(
            "{k}.{f}: n={} first={:?} last={:?}",
            c.t.len(),
            c.t.iter().zip(&c.v).take(3).collect::<Vec<_>>(),
            c.t.last().zip(c.v.last())
        );
    }
    for c in analyze(&log).checks {
        eprintln!(
            "{:>10} {:?} {} {:?} t={:?}",
            c.id, c.status, c.reason, c.values, c.t
        );
    }
}

/// `MAVCRAFT_REVIEW_WRITE=/dir` writes the test logs, to open them in other tools.
#[test]
fn write_logs_if_asked() {
    let Ok(dir) = std::env::var("MAVCRAFT_REVIEW_WRITE") else {
        return;
    };
    let dir = std::path::Path::new(&dir);
    std::fs::write(dir.join("copter.bin"), copter_bin(&Opts::default())).unwrap();
    std::fs::write(
        dir.join("copter-bad.bin"),
        copter_bin(&Opts {
            vibe_z: 70.0,
            gps_dropout: true,
            motor_max: true,
            with_err: true,
            ..Opts::default()
        }),
    )
    .unwrap();
    std::fs::write(dir.join("px4.ulg"), px4_ulg(1.5)).unwrap();
}

/// `MAVCRAFT_REVIEW_JSON=/out.json` with `MAVCRAFT_REVIEW_LOG` dumps what the UI
/// gets (info, track, report and a few columns), to drive the UI without the app.
#[test]
fn dump_json_if_asked() {
    let (Ok(path), Ok(out)) = (
        std::env::var("MAVCRAFT_REVIEW_LOG"),
        std::env::var("MAVCRAFT_REVIEW_JSON"),
    ) else {
        return;
    };
    let log = ReviewLog::open(std::path::Path::new(&path)).unwrap();
    let mut cols = serde_json::Map::new();
    for m in &log.info().messages {
        for f in &m.fields {
            if let Some(c) = log.column(&m.key, &f.name) {
                cols.insert(
                    format!("{}|{}", m.key, f.name),
                    serde_json::to_value(&*c).unwrap(),
                );
            }
        }
    }
    let v = serde_json::json!({
        "info": log.info(),
        "track": log.track().thin(8000),
        "report": analyze(&log),
        "params": log.params(),
        "columns": cols,
    });
    std::fs::write(out, serde_json::to_string(&v).unwrap()).unwrap();
}

/// The armed time is 10 to 110 s (100 ms steps). Turning the transmitter off
/// after landing logs a radio failsafe while the log runs on: not the flight's.
/// A crash is written at the disarm it causes, and a failsafe in flight counts.
#[test]
fn errors_after_the_flight_are_not_the_flights() {
    let report = |at, subsys, code| {
        let o = Opts {
            err_at: Some((at, subsys, code)),
            ..Default::default()
        };
        analyze(&open(copter_bin(&o), "err.bin"))
    };
    let with = |at, subsys| {
        let r = report(at, subsys, 1);
        (status(&r, "errors"), status(&r, "ekf"))
    };
    assert_eq!(with(1136, 5).0, Status::Pass);
    assert_eq!(with(20, 5).0, Status::Pass);
    assert_eq!(with(700, 5).0, Status::Fail);
    assert_eq!(with(1102, 12).0, Status::Fail);
    assert_ne!(with(1136, 17).1, Status::Fail);
    assert_eq!(with(700, 17).1, Status::Fail);
    // A GPS glitch is subsystem 11, code 2.
    let gps = |at| status(&report(at, 11, 2), "gps");
    assert_ne!(gps(1136), gps(700));
    assert_ne!(gps(1136), Status::Fail);
    // The EKF going back to its lane 0 is a switch in flight like any other;
    // code 0 of a failsafe says that it is over.
    assert_eq!(status(&report(700, 24, 0), "errors"), Status::Warn);
    assert_eq!(status(&report(700, 5, 0), "errors"), Status::Pass);
}

/// Every EKF core logs its test ratios; the report is about the one flown on.
#[test]
fn the_ekf_check_reads_the_core_flown_on() {
    // Core 0's and core 1's velocity ratio and the primary core, by time.
    let ekf = |f: fn(f64) -> (f64, f64, u64)| {
        let mut w = DfWriter::new();
        w.fmt(141, "XKF4", "QBcccccb", "TimeUS,C,SV,SP,SH,SM,SVT,PI");
        w.fmt(130, "FMTU", "QBNN", "TimeUS,FmtType,UnitIds,MultIds");
        let units = [V::U(1), V::U(141), V::S("s#------"), V::S("F-------")];
        w.msg("FMTU", &units);
        for i in 0..600u64 {
            let (a, b, pi) = f(i as f64 / 10.0);
            for (c, sv) in [(0, a), (1, b)] {
                let (t, low) = (V::U(1_000_000 + i * 100_000), || V::F(0.1));
                let row = [t, V::U(c), V::F(sv), low(), low(), low(), low(), V::U(pi)];
                w.msg("XKF4", &row);
            }
        }
        let r = analyze(&open(w.buf, "lanes.bin"));
        r.checks.into_iter().find(|c| c.id == "ekf").unwrap()
    };
    // Its IMU went bad at 20 s, the EKF changed to core 1 and stayed there.
    let c = ekf(|t| {
        if t < 20.0 {
            (0.2, 0.1, 0)
        } else {
            (2.5, 0.1, 1)
        }
    });
    assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
    // Core 1 has trouble while it is flown on; core 0 knows nothing of it.
    let c = ekf(|t| (0.1, if t > 40.0 { 1.5 } else { 0.1 }, (t > 10.0) as u64));
    assert_eq!((c.status, c.reason), (Status::Fail, "rejected"), "{c:?}");
    assert_eq!(c.fields, [["XKF4[1]".to_string(), "SV".into()]]);
    // And while it isn't.
    let c = ekf(|_| (0.1, 1.5, 0));
    assert_eq!(c.status, Status::Pass, "{c:?}");
}

/// The same with PX4's estimators, and not while disarmed.
#[test]
fn the_ekf_check_reads_the_px4_estimator_flown_on() {
    // Estimator 1's height ratio by time; armed from 10 s, flown on 1 from 20 to 40 s.
    let ekf = |f: fn(f64) -> f32| {
        let mut w = UlWriter::new();
        w.format("vehicle_status", "uint64_t timestamp;uint8_t arming_state;");
        w.format(
            "estimator_selector_status",
            "uint64_t timestamp;uint8_t primary_instance;",
        );
        w.format("estimator_status", "uint64_t timestamp;float vel_test_ratio;float pos_test_ratio;float hgt_test_ratio;float mag_test_ratio;");
        let st = w.add("vehicle_status", 0);
        let sel = w.add("estimator_selector_status", 0);
        let est = [0, 1].map(|i| w.add("estimator_status", i));
        for i in 0..600u64 {
            let (t, s) = (2_000_000 + i * 100_000, i as f64 / 10.0);
            let armed = if s >= 10.0 { 2 } else { 1 };
            w.data(st, &Body::default().u64(t).u8(armed).0);
            let on = u8::from((20.0..40.0).contains(&s));
            w.data(sel, &Body::default().u64(t).u8(on).0);
            for (id, hgt) in est.into_iter().zip([0.2, f(s)]) {
                let b = Body::default().u64(t).f32(0.1).f32(0.1).f32(hgt).f32(0.1);
                w.data(id, &b.0);
            }
        }
        let r = analyze(&open(w.buf, "estimators.ulg"));
        r.checks.into_iter().find(|c| c.id == "ekf").unwrap()
    };
    // Trouble before arming and while 0 is flown on.
    let c = ekf(|s| if (20.0..40.0).contains(&s) { 0.1 } else { 1.7 });
    assert_eq!((c.status, c.reason), (Status::Pass, "ok"), "{c:?}");
    // Trouble while it is flown on.
    let c = ekf(|s| if (25.0..30.0).contains(&s) { 1.7 } else { 0.1 });
    assert_eq!((c.status, c.reason), (Status::Fail, "rejected"), "{c:?}");
    let shown = [
        "estimator_status[1]".to_string(),
        "hgt_test_ratio".to_string(),
    ];
    assert_eq!(c.fields, [shown]);
}

/// ArduPilot often leaves the ARM message out of the log that arming starts
/// (times and messages as ArduCopter and ArduPlane 4.6.2 log them).
#[test]
fn armed_from_when_it_armed_without_the_arm_message() {
    // A flight from 60 s on, after an attempt to arm logged 0 to 15 s.
    let log = |early: bool, text: Option<&str>, copter: bool, disarm: bool| {
        let mut w = DfWriter::new();
        w.fmt(130, "MSG", "QZ", "TimeUS,Message");
        w.fmt(131, "EV", "QB", "TimeUS,Id");
        w.fmt(132, "MODE", "QMBB", "TimeUS,Mode,ModeNum,Rsn");
        w.fmt(
            133,
            "ARM",
            "QBIBB",
            "TimeUS,ArmState,ArmChecks,Forced,Method",
        );
        w.fmt(134, "CTUN", "Qf", "TimeUS,Alt");
        let at = |s: f64| V::U(7_000_000 + (s * 1e6) as u64);
        let mode = |w: &mut DfWriter, s: f64, m: u64| {
            w.msg("MODE", &[at(s), V::U(m), V::U(m), V::U(2)]);
        };
        if early {
            mode(&mut w, 0.0, 4);
            for i in 0..150 {
                w.msg("CTUN", &[at(f64::from(i) / 10.0), V::F(0.0)]);
            }
            // Texts and events are logged while the rest isn't.
            w.msg("MSG", &[at(45.0), V::S("PreArm: Need Position Estimate")]);
        }
        if let Some(text) = text {
            w.msg("MSG", &[at(60.0), V::S(text)]);
        }
        mode(&mut w, 60.0, 4);
        for i in 0..300u32 {
            let t = 60.0 + f64::from(i) / 10.0;
            // A slow card drops data in flight, and another mode follows.
            if (180..200).contains(&i) {
                continue;
            }
            w.msg("CTUN", &[at(t), V::F(f64::from(i.min(100)) / 10.0)]);
            if copter && i == 10 {
                w.msg("EV", &[at(t), V::U(15)]);
            }
            // That is no arming.
            if i == 200 {
                mode(&mut w, t, 9);
            }
        }
        if disarm {
            w.msg("ARM", &[at(90.0), V::U(0), V::U(0), V::U(0), V::U(1)]);
        }
        open(w.buf, "arm.bin").info().armed.clone()
    };
    let near = |got: Vec<[f64; 2]>, want: [f64; 2]| {
        let ok = got.len() == 1 && (0..2).all(|i| (got[0][i] - want[i]).abs() < 0.2);
        assert!(ok, "{got:?}, not {want:?}");
    };
    // A plane or rover says so, and a copter doesn't.
    near(log(true, Some("Throttle armed"), false, true), [60.0, 90.0]);
    near(log(true, None, true, true), [60.0, 90.0]);
    // The battery fell out in the air: no disarm.
    near(log(true, None, true, false), [60.0, 89.9]);
    near(log(false, None, true, false), [0.0, 29.9]);
    // Nothing says that it armed.
    assert!(log(false, None, false, false).is_empty());
}

/// Which outputs the Motors graph shows, by what the log says they do.
#[test]
fn motor_outputs_by_their_functions() {
    let motors = |p: &[(&str, f64)]| {
        let mut w = DfWriter::new();
        w.fmt(136, "PARM", "QNff", "TimeUS,Name,Value,Default");
        w.fmt(137, "RCOU", "QH", "TimeUS,C1");
        for (n, v) in p {
            w.msg("PARM", &[V::U(1), V::S(n), V::F(*v), V::F(0.0)]);
        }
        w.msg("RCOU", &[V::U(2), V::U(1500)]);
        open(w.buf, "out.bin").info().motors.clone()
    };
    // A QuadPlane: aileron, elevator, throttle, rudder and the lift motors.
    let vtol = [
        ("SERVO1_FUNCTION", 4.0),
        ("SERVO2_FUNCTION", 19.0),
        ("SERVO3_FUNCTION", 70.0),
        ("SERVO4_FUNCTION", 21.0),
        ("SERVO5_FUNCTION", 34.0),
        ("SERVO6_FUNCTION", 33.0),
        ("SERVO7_FUNCTION", 35.0),
        ("SERVO8_FUNCTION", 0.0),
        // Set while logging: the last value counts.
        ("SERVO8_FUNCTION", 36.0),
    ];
    assert_eq!(motors(&vtol), [6, 5, 7, 8, 3]);
    // A copter with its motors on the AUX outputs.
    let aux = [33.0, 34.0, 35.0, 36.0];
    let names = [9, 10, 11, 12].map(|n| format!("SERVO{n}_FUNCTION"));
    let aux: Vec<(&str, f64)> = names.iter().map(String::as_str).zip(aux).collect();
    assert_eq!(motors(&aux), [9, 10, 11, 12]);
    // A skid-steer rover: left throttle, then right.
    let rover = [("SERVO1_FUNCTION", 74.0), ("SERVO3_FUNCTION", 73.0)];
    assert_eq!(motors(&rover), [3, 1]);
    // A helicopter's motors 1 to 3 are its swashplate, and nothing known.
    assert!(motors(&[("H_RSC_MODE", 2.0), ("SERVO1_FUNCTION", 33.0)]).is_empty());
    assert!(motors(&[]).is_empty());
}

/// PX4 logs its motors in order, so their number is enough.
#[test]
fn motor_outputs_of_a_px4_log() {
    let motors = |count: Option<i32>| {
        let mut w = UlWriter::new();
        w.info("char[3] sys_name", b"PX4");
        if let Some(n) = count {
            w.param_i("CA_ROTOR_COUNT", n);
        }
        w.format("actuator_motors", "uint64_t timestamp;float[12] control;");
        let id = w.add("actuator_motors", 0);
        for i in 0..5u64 {
            let mut body = Body::default().u64(1_000_000 + i * 100_000);
            for _ in 0..12 {
                body = body.f32(0.5);
            }
            w.data(id, &body.0);
        }
        open(w.buf, "px4.ulg").info().motors.clone()
    };
    // A standard VTOL: four lift motors and the pusher.
    assert_eq!(motors(Some(5)), [1, 2, 3, 4, 5]);
    // More than the message has.
    assert_eq!(motors(Some(40)).len(), 12);
    // Not told, or no motors.
    assert!(motors(None).is_empty());
    assert!(motors(Some(0)).is_empty());
}

/// The parameters a flight changed, with when and from what.
#[test]
fn parameter_changes_in_a_dataflash_log() {
    let log = open(
        copter_bin(&Opts {
            params: &[("ATC_RAT_RLL_P", 0.135), ("STAT_RUNTIME", 500.0)],
            later: &[
                (30.0, "ATC_RAT_RLL_P", 0.15),
                // Set to what it already was: no change.
                (40.0, "MOT_PWM_MIN", 1000.0),
                (60.0, "STAT_RUNTIME", 530.0),
                (70.0, "ATC_RAT_RLL_P", 0.18),
            ],
            ..Opts::default()
        }),
        "flight.bin",
    );
    let c = log.param_changes();
    let got: Vec<(i64, &str, f32, f32, bool)> = c
        .iter()
        .map(|c| {
            (
                c.t.round() as i64,
                c.name.as_str(),
                c.from as f32,
                c.to as f32,
                c.counter,
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (30, "ATC_RAT_RLL_P", 0.135, 0.15, false),
            (60, "STAT_RUNTIME", 500.0, 530.0, true),
            (70, "ATC_RAT_RLL_P", 0.15, 0.18, false),
        ]
    );
    // As a column: from the start of the log, a step at each change.
    let col = log.param_column("ATC_RAT_RLL_P").unwrap();
    assert_eq!(col.t.len(), 3);
    assert_eq!(col.t[0], 0.0);
    assert!((col.at(50.0).unwrap() - 0.15).abs() < 1e-6);
    assert!(log.param_column("NOT_A_PARAM").is_none());
    // Graphed on its own it steps: the old value holds until the change.
    let g = log.formula("$ATC_RAT_RLL_P").unwrap();
    assert!((g.at(29.9).unwrap() - 0.135).abs() < 1e-6);
    assert!((g.at(30.0).unwrap() - 0.15).abs() < 1e-6);
    let before = g.t.iter().rposition(|t| *t < 30.0).unwrap();
    assert!(30.0 - g.t[before] < 1e-3 && (g.v[before] - 0.135).abs() < 1e-6);
    assert!(open(copter_bin(&Opts::default()), "flight.bin")
        .param_changes()
        .is_empty());
}

#[test]
fn parameter_changes_in_a_ulog() {
    let log = open(px4_ulg(1.0), "flight.ulg");
    assert!(log.param_changes().is_empty());
}

/// A PX4 field inside another field, as the field list names it.
#[test]
fn a_formula_on_a_nested_px4_field() {
    let mut w = UlWriter::new();
    w.info("char[3] sys_name", b"PX4");
    w.format("vec3", "float x;float y;float z;");
    w.format("thing", "uint64_t timestamp;vec3[2] v;");
    let a = w.add("thing", 0);
    let b = w.add("thing", 1);
    for i in 0..5u64 {
        let mut body = Body::default().u64(1_000_000 + i * 200_000);
        for k in 0..6 {
            body = body.f32((i * 10 + k) as f32);
        }
        w.data(a, &body.0);
        w.data(b, &body.0);
    }
    let log = open(w.buf, "nested.ulg");
    let c = log.formula("thing[1].v[1].y - thing[0].v[0].x").unwrap();
    assert_eq!(c.v, vec![4.0; 5]);
    let c = log.formula("2*thing[0].v[1].z+.5").unwrap();
    assert_eq!(c.v[1], 30.5);
    // A field that isn't there is named whole.
    match log.formula("thing[0].v[2].x") {
        Err(mavcraft_core::review::formula::FormulaError::UnknownField { name, at }) => {
            assert_eq!((name.as_str(), at), ("thing[0].v[2].x", 0));
        }
        other => panic!("{other:?}"),
    }
}

/// A part cut from the middle opens like a whole log: the parameters as
/// they were by then, the firmware, the mode and arming it starts in, and
/// only what was logged in the part.
#[test]
fn a_part_cut_from_a_dataflash_log() {
    use mavcraft_core::logging::cut::cut_log;
    let whole = copter_bin(&Opts {
        params: &[("ATC_RAT_RLL_P", 0.135)],
        later: &[(30.0, "ATC_RAT_RLL_P", 0.15), (70.0, "ATC_RAT_RLL_P", 0.18)],
        ..Opts::default()
    });
    let all = open(whole.clone(), "flight.bin");
    let cut = cut_log(whole.clone(), 40.0, 80.0).unwrap();
    assert!(cut.bytes.len() < whole.len() / 2, "{}", cut.bytes.len());
    assert!(cut.carried > 8);
    let part = open(cut.bytes.clone(), "part.bin");
    let info = part.info();
    assert!((info.duration_s - 40.0).abs() < 0.05, "{}", info.duration_s);
    assert_eq!(info.firmware, all.info().firmware);
    assert_eq!(info.vehicle, VehicleClass::Copter);
    assert_eq!(info.params, 8);
    assert_eq!(info.params, all.info().params);
    // Every message type of the whole log that was logged in the part.
    for key in ["GPS[0]", "VIBE[0]", "BAT[0]", "ATT", "RCOU"] {
        assert!(part.has(key), "{key}");
    }
    let unit = |l: &ReviewLog| {
        let m = l
            .info()
            .messages
            .iter()
            .find(|m| m.key == "GPS[0]")
            .unwrap();
        m.fields
            .iter()
            .find(|f| f.name == "Alt")
            .unwrap()
            .unit
            .clone()
    };
    assert_eq!(unit(&part), unit(&all));
    // LOITER since 15 s, armed since 10 s: both hold from the part's start.
    assert_eq!(info.modes[0].name, "LOITER");
    assert_eq!(info.modes[0].t0, 0.0);
    assert_eq!(info.armed.len(), 1);
    assert!(info.armed[0][0] < 0.01 && (info.armed[0][1] - 40.0).abs() < 0.05);
    // The change before the part is its starting value, the one in it a change.
    let c = part.param_changes();
    assert_eq!(c.len(), 1);
    assert!((c[0].t - 30.0).abs() < 0.01 && (c[0].from - 0.15).abs() < 1e-6);
    assert!((c[0].to - 0.18).abs() < 1e-6);
    // The same samples as the whole log has there, at the part's own times.
    let a = all.series("VIBE[0]", "VibeZ", 40.0, 80.0, 20_000).unwrap();
    let b = part
        .series("VIBE[0]", "VibeZ", -1.0, 100.0, 20_000)
        .unwrap();
    assert_eq!(b.raw, 401);
    assert_eq!(a.raw, b.raw);
    assert_eq!(
        part.info().start_utc_us.map(|u| u / 1_000_000),
        Some(UTC0 / 1_000_000 + 40)
    );
    // The whole log as one part is the whole log.
    let same = open(
        cut_log(whole.clone(), 0.0, 1000.0).unwrap().bytes,
        "all.bin",
    );
    assert_eq!(same.info().duration_s, all.info().duration_s);
    assert_eq!(same.track().len(), all.track().len());
    // A part of a part.
    let again = open(cut_log(cut.bytes, 10.0, 20.0).unwrap().bytes, "part2.bin");
    assert!((again.info().duration_s - 10.0).abs() < 0.05);
    assert_eq!(again.info().modes[0].name, "LOITER");
    assert_eq!(again.info().params, info.params);
    // Nothing there, or no length.
    assert!(cut_log(whole.clone(), 500.0, 600.0).is_err());
    assert!(cut_log(whole, 50.0, 50.0).is_err());
}

/// A part saved with its location hidden: cut first, then moved out to sea.
#[test]
fn a_part_without_its_location() {
    use mavcraft_core::logging::cut::cut_file;
    let dir = std::env::temp_dir().join(format!("mavcraft-cut-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let src = dir.join("flight.bin");
    std::fs::write(&src, copter_bin(&Opts::default())).unwrap();
    let dst = dir.join("part.bin");
    let r = cut_file(&src, &dst, 40.0, 80.0, true).unwrap();
    assert!(r.anon.as_ref().is_some_and(|a| a.moved > 400), "{r:?}");
    let part = ReviewLog::open(&dst).unwrap();
    assert!((part.info().duration_s - 40.0).abs() < 0.05);
    let tr = part.track();
    assert!(tr.len() > 300);
    assert!(
        tr.lat.iter().all(|l| (l - 1.0).abs() < 0.1),
        "{:?}",
        &tr.lat[..3]
    );
    // Onto the log itself: refused, and the log untouched.
    assert!(cut_file(&src, &src, 40.0, 80.0, false).is_err());
    assert_eq!(std::fs::read(&src).unwrap(), copter_bin(&Opts::default()));
    let _ = std::fs::remove_dir_all(dir);
}

/// Formulas over the fields of a log, graphed and measured like a field.
#[test]
fn calculated_graphs() {
    use mavcraft_core::review::formula::{FormulaError, CALC_KEY};
    let log = open(
        copter_bin(&Opts {
            params: &[("BATT_LOW_VOLT", 14.0)],
            later: &[(60.0, "BATT_LOW_VOLT", 13.0)],
            ..Opts::default()
        }),
        "flight.bin",
    );
    // Two fields of one message: sample for sample.
    let volt = log.col("BAT", "Volt").unwrap();
    let curr = log.col("BAT", "Curr").unwrap();
    let power = log.formula("BAT.Volt * BAT.Curr").unwrap();
    assert_eq!(power.t, volt.t);
    assert!(power
        .v
        .iter()
        .zip(volt.v.iter().zip(&curr.v))
        .all(|(p, (v, c))| (p - v * c).abs() < 1e-9));
    // "BAT" is the first battery.
    let info = log.formula_check("BAT.Volt - GPS[0].Alt").unwrap();
    assert_eq!(info.fields, ["BAT[0].Volt", "GPS[0].Alt"]);
    // Fields of different messages, lined up in time, and a parameter with
    // the value it had at each moment.
    let f = "VIBE.VibeZ / (BAT.Volt - $BATT_LOW_VOLT)";
    let c = log.formula(f).unwrap();
    assert_eq!(c.t.len(), 1200);
    let at = |t: f64| {
        let v = log.col("VIBE", "VibeZ").unwrap().at(t).unwrap();
        let b = log.col("BAT", "Volt").unwrap().interp(t).unwrap();
        v / (b - if t < 60.0 { 14.0 } else { 13.0 })
    };
    for t in [20.0, 59.0, 61.0, 100.0] {
        assert!((c.at(t).unwrap() - at(t)).abs() < 1e-6, "{t}");
    }
    assert_eq!(log.formula_check(f).unwrap().params, ["BATT_LOW_VOLT"]);
    // Through the same doors as a logged field: graph, measure, CSV.
    let s = log.series(CALC_KEY, f, 0.0, 200.0, 400).unwrap();
    assert_eq!(s.raw, 1200);
    assert!(log.measure(CALC_KEY, f, 20.0, 40.0).unwrap().n > 100);
    let mut out = Vec::new();
    let fields = [(CALC_KEY.to_string(), "BAT.Volt * 2".to_string())];
    assert!(export::csv(&log, &fields, 50.0, 51.0, &mut out).unwrap() > 5);
    assert!(String::from_utf8(out)
        .unwrap()
        .starts_with("time_s,utc,= BAT.Volt * 2\r\n"));
    // What the log doesn't have.
    assert!(matches!(
        log.formula("BAT.Volt + NOPE.X"),
        Err(FormulaError::UnknownField { at: 11, .. })
    ));
    assert!(matches!(
        log.formula("BAT.Nope"),
        Err(FormulaError::UnknownField { at: 0, .. })
    ));
    assert!(matches!(
        log.formula("$NO_SUCH_PARAM * BAT.Volt"),
        Err(FormulaError::UnknownParam { at: 0, .. })
    ));
    assert_eq!(log.formula("1 + 2"), Err(FormulaError::NoField));
    assert!(log.series(CALC_KEY, "1 +", 0.0, 10.0, 100).is_none());
    // A parameter on its own: a step at its change.
    let p = log.formula("$BATT_LOW_VOLT").unwrap();
    assert_eq!((p.at(10.0), p.at(100.0)), (Some(14.0), Some(13.0)));
    // The same on a PX4 log, with an array field.
    let ulg = open(px4_ulg(1.0), "flight.ulg");
    let key = &ulg.info().messages[0];
    let f = format!("{}.{} * 2", key.key, key.fields[0].name);
    assert_eq!(ulg.formula(&f).unwrap().t.len(), key.count);
}

/// A formula over messages logged at different rates: a heading is read the
/// short way round, and a mode is one of the modes there are.
#[test]
fn a_formula_across_messages_reads_headings_and_modes() {
    let mut w = DfWriter::new();
    w.fmt(133, "MODE", "QMBB", "TimeUS,Mode,ModeNum,Rsn");
    w.fmt(135, "GPS", "QBHff", "TimeUS,NSats,Flags,Spd,GCrs");
    w.fmt(136, "ATT", "Qff", "TimeUS,Roll,Yaw");
    // Turning right through north at 20 deg/s; the course over ground is the
    // heading, logged half as often and between its samples.
    let yaw = |s: f64| (340.0 + 20.0 * s).rem_euclid(360.0);
    for i in 0..100u64 {
        let (t, s) = (1_000_000 + i * 100_000, i as f64 / 10.0);
        if let Some(mode) = [(0, 4), (20, 3), (60, 6)].iter().find(|m| m.0 == i) {
            w.msg("MODE", &[V::U(t), V::U(mode.1), V::U(mode.1), V::U(1)]);
        }
        w.msg("ATT", &[V::U(t), V::F(0.0), V::F(yaw(s))]);
        if i % 2 == 0 {
            let at = V::U(t + 50_000);
            // Satellites 10 and 13, flags 1 and 4, in turn.
            let odd = i / 2 % 2;
            let (sats, flags) = (V::U(10 + 3 * odd), V::U(1 + 3 * odd));
            w.msg("GPS", &[at, sats, flags, V::F(5.0), V::F(yaw(s + 0.05))]);
        }
    }
    let log = open(w.buf, "turn.bin");
    let drift = log.formula("wrap180(ATT.Yaw - GPS.GCrs)").unwrap();
    let worst = drift.v.iter().filter(|v| !v.is_nan()).map(|v| v.abs());
    assert!(worst.fold(0.0, f64::max) < 0.01, "{:?}", drift.v);
    let mode = log.formula("MODE.Mode + 0 * ATT.Roll").unwrap();
    for (t, want) in [(0.5, 4.0), (1.9, 4.0), (2.1, 3.0), (5.9, 3.0), (9.8, 6.0)] {
        assert_eq!(mode.at(t), Some(want), "at {t}");
    }
    // Counts and flags have the value of a sample, never one in between.
    let only = |f: &str, allowed: [f64; 2]| {
        let v = log.formula(&format!("{f} + 0 * ATT.Roll")).unwrap().v;
        // No value before the first GPS sample and after the last.
        assert_eq!(v.iter().filter(|v| v.is_nan()).count(), 2, "{f}");
        assert!(v.iter().all(|v| v.is_nan() || allowed.contains(v)), "{f}");
    };
    only("GPS.NSats", [10.0, 13.0]);
    only("GPS.Flags", [1.0, 4.0]);
}

/// The same on a PX4 log, where a heading without a unit is in radians.
#[test]
fn a_formula_across_px4_messages() {
    use std::f64::consts::{PI, TAU};
    let mut w = UlWriter::new();
    w.format("vehicle_status", "uint64_t timestamp;uint8_t nav_state;");
    w.format(
        "vehicle_local_position",
        "uint64_t timestamp;float heading;",
    );
    w.format("vehicle_rates_setpoint", "uint64_t timestamp;float yaw;");
    w.format("battery_status", "uint64_t timestamp;float voltage_v;");
    let [st, pos, rate, bat] = [
        "vehicle_status",
        "vehicle_local_position",
        "vehicle_rates_setpoint",
        "battery_status",
    ]
    .map(|m| w.add(m, 0));
    // Turning right through south, where PX4's heading goes from π to -π.
    let heading = |s: f64| (PI - 1.0 + 0.3 * s + PI).rem_euclid(TAU) - PI;
    for i in 0..100u64 {
        let (t, s) = (2_000_000 + i * 100_000, i as f64 / 10.0);
        if i % 10 == 0 {
            let nav = if i < 50 { 3 } else { 5 };
            w.data(st, &Body::default().u64(t).u8(nav).0);
        }
        if i % 2 == 0 {
            w.data(pos, &Body::default().u64(t).f32(heading(s) as f32).0);
            let r = if i % 4 == 0 { 2.0 } else { -2.0 };
            w.data(rate, &Body::default().u64(t).f32(r).0);
        }
        w.data(bat, &Body::default().u64(t).f32(16.0).0);
    }
    let log = open(w.buf, "turn.ulg");
    let read = |f: &str| {
        let f = format!("{f} + 0 * battery_status.voltage_v");
        log.formula(&f).unwrap()
    };
    let nav = read("vehicle_status.nav_state");
    assert_eq!((nav.at(4.9), nav.at(5.0)), (Some(3.0), Some(5.0)));
    let turn = read("vehicle_local_position.heading");
    for (t, v) in turn.t.iter().zip(&turn.v).filter(|(_, v)| !v.is_nan()) {
        let off = (v - heading(*t) + PI).rem_euclid(TAU) - PI;
        assert!(off.abs() < 0.001, "{v} at {t}");
    }
    // A turn rate has the same name, but doesn't go round.
    let rate = read("vehicle_rates_setpoint.yaw");
    assert!(rate.at(0.1).unwrap().abs() < 0.001);
}

/// A part cut after a shorter mission, fence and rally list went up holds
/// those, without the last items of the longer ones before.
#[test]
fn a_part_holds_the_mission_of_its_time() {
    use mavcraft_core::logging::cut::cut_log;
    let mut w = DfWriter::new();
    w.fmt(132, "MSG", "QZ", "TimeUS,Message");
    w.fmt(136, "ATT", "Qff", "TimeUS,Roll,Yaw");
    w.fmt(137, "CMD", "QHHHLL", "TimeUS,CTot,CNum,CId,Lat,Lng");
    w.fmt(138, "RALY", "QBBLL", "TimeUS,Tot,Seq,Lat,Lng");
    w.fmt(139, "FNCE", "QBBBLL", "TimeUS,Tot,Seq,Type,Lat,Lng");
    // As ArduPilot writes them: the name of the list, then all of it.
    let lists = |w: &mut DfWriter, t: u64, items: u64, at: f64| {
        w.msg("MSG", &[V::U(t), V::S("New mission")]);
        for n in 0..items {
            let cmd = [V::U(t), V::U(items), V::U(n), V::U(16), V::F(at), V::F(at)];
            w.msg("CMD", &cmd);
        }
        w.msg("MSG", &[V::U(t), V::S("New rally")]);
        for n in 0..items - 3 {
            w.msg(
                "RALY",
                &[V::U(t), V::U(items - 3), V::U(n), V::F(at), V::F(at)],
            );
        }
        w.msg("MSG", &[V::U(t), V::S("New fence")]);
        for n in 0..items - 3 {
            let point = [
                V::U(t),
                V::U(items - 3),
                V::U(n),
                V::U(98),
                V::F(at),
                V::F(at),
            ];
            w.msg("FNCE", &point);
        }
    };
    for i in 0..600u64 {
        let t = 1_000_000 + i * 100_000;
        match i {
            0 => lists(&mut w, t, 9, 1.0),
            200 => lists(&mut w, t, 4, 2.0),
            // No rally points and no fence any more.
            400 => lists(&mut w, t, 3, 3.0),
            _ => {}
        }
        w.msg("ATT", &[V::U(t), V::F(1.0), V::F(90.0)]);
    }
    let part = |from: f64| {
        open(
            cut_log(w.buf.clone(), from, from + 5.0).unwrap().bytes,
            "part.bin",
        )
    };
    let col =
        |l: &ReviewLog, m: &str, f: &str| l.col(m, f).map(|c| c.v.clone()).unwrap_or_default();
    let first = part(10.0);
    assert_eq!(col(&first, "CMD", "CNum").len(), 9);
    assert_eq!(col(&first, "RALY", "Seq").len(), 6);
    let second = part(30.0);
    assert_eq!(col(&second, "CMD", "CNum"), [0.0, 1.0, 2.0, 3.0]);
    assert_eq!(col(&second, "CMD", "CTot"), [4.0; 4]);
    assert_eq!(col(&second, "CMD", "Lat"), [2.0; 4]);
    assert_eq!(col(&second, "RALY", "Seq"), [0.0]);
    assert_eq!(col(&second, "FNCE", "Seq"), [0.0]);
    let third = part(45.0);
    assert_eq!(col(&third, "CMD", "CNum").len(), 3);
    assert!(!third.has("RALY") && !third.has("FNCE"));
}
