//! Balloon and rocket flight tracking against simulated flights: phases,
//! statistics and the landing prediction, checked against the simulator's
//! true path.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::flight::{EventKind, Fix, FlightKind, Phase, Tracker};
use mavcraft_core::geo::distance;
use mavcraft_core::mavlink::dialects::ardupilotmega::MavMessage;
use mavcraft_core::servo::Release;
use mavcraft_core::{CoreEvent, Gcs, LinkConfig};
use mavcraft_sim::highalt::{HighAltOptions, HighAltSim, Trajectory};

/// Feed the tracker what the simulator sends at time `t`.
fn feed(tr: &mut Tracker, traj: &Trajectory, t: f64) {
    for msg in traj.messages(t) {
        match msg {
            MavMessage::GLOBAL_POSITION_INT(p) => {
                let f = Fix::from_global_position(
                    p.time_boot_ms,
                    p.lat,
                    p.lon,
                    p.alt,
                    p.vx,
                    p.vy,
                    p.vz,
                )
                .unwrap();
                tr.on_fix(f);
            }
            MavMessage::SCALED_IMU(m) => tr.on_accel((m.zacc as f64).abs() / 1000.0),
            _ => {}
        }
    }
}

fn event_t(tr: &Tracker, kind: EventKind) -> Option<(f64, f64)> {
    tr.events()
        .iter()
        .find(|e| e.kind == kind)
        .map(|e| (e.at.t, e.at.alt))
}

#[test]
fn balloon_flight_and_landing_prediction() {
    let traj = Trajectory::new(&HighAltOptions::balloon());
    let (land_lat, land_lon) = traj.landing();
    let mut tr = Tracker::new(1, FlightKind::Balloon);
    let dt = 2.0;
    let mut t = 0.0;
    let mut checked_mid = false;
    let mut checked_burst = false;
    let mut checked_low = false;
    while t < traj.duration() {
        feed(&mut tr, &traj, t);
        let s = traj.at(t);
        // Halfway up: the path goes to the 30 km burst, the winds above are a guess.
        if !checked_mid && s.alt > 15_000.0 && tr.phase() == Phase::Ascent {
            checked_mid = true;
            let p = tr.predict().expect("prediction while going up");
            assert!(p.from_burst);
            let err = distance(p.lat, p.lon, land_lat, land_lon);
            // The winds above are a guess, and the landing area says so.
            assert!(
                err < p.radius,
                "mid-ascent error {err:.0} m, radius {:.0} m",
                p.radius
            );
            assert!(p.radius < 100_000.0, "radius {:.0}", p.radius);
        }
        // A minute after burst: the winds below were all measured on the way up.
        if !checked_burst && tr.phase() == Phase::Descent && t > traj.top_t + 60.0 {
            checked_burst = true;
            let p = tr.predict().unwrap();
            let err = distance(p.lat, p.lon, land_lat, land_lon);
            assert!(err < 3_000.0, "after-burst error {err:.0} m");
            assert!(
                err < p.radius,
                "after-burst error {err:.0} m, radius {:.0}",
                p.radius
            );
            let left = traj.land_t - t;
            assert!(
                (p.time_to_land - left).abs() < 0.1 * left,
                "{} vs {left}",
                p.time_to_land
            );
        }
        if !checked_low && tr.phase() == Phase::Descent && s.alt < 3_000.0 {
            checked_low = true;
            let p = tr.predict().unwrap();
            let err = distance(p.lat, p.lon, land_lat, land_lon);
            assert!(err < 600.0, "3 km error {err:.0} m");
        }
        t += dt;
    }
    assert!(checked_mid && checked_burst && checked_low);
    assert_eq!(tr.phase(), Phase::Landed);
    let (lt, _) = event_t(&tr, EventKind::Launch).unwrap();
    assert_eq!(lt, 0.0);
    let launch = tr.view().launch.unwrap();
    // The launch is put at the last fix on the pad.
    assert!(launch.alt - traj.home.2 < 15.0);
    let (bt, balt) = event_t(&tr, EventKind::Burst).unwrap();
    assert!((balt - 30_000.0).abs() < 50.0, "burst at {balt}");
    assert!(
        (bt - (traj.top_t - traj.launch_t)).abs() < 30.0,
        "burst t {bt}"
    );
    assert!(event_t(&tr, EventKind::Apogee).is_none());
    let v = tr.view();
    assert!((v.ascent_rate.unwrap() - 5.0).abs() < 0.1);
    assert!(v.max_sink > 15.0, "fast fall after burst: {}", v.max_sink);
    let landing = tr
        .events()
        .iter()
        .find(|e| e.kind == EventKind::Landing)
        .unwrap();
    assert!(distance(landing.at.lat, landing.at.lon, land_lat, land_lon) < 50.0);
    assert!(tr.predict().is_none(), "no prediction once landed");
}

#[test]
fn rocket_flight_apogee_and_landing() {
    let traj = Trajectory::new(&HighAltOptions::rocket());
    let (land_lat, land_lon) = traj.landing();
    let mut tr = Tracker::new(1, FlightKind::Rocket);
    let mut t = 0.0;
    let mut under_drogue = None;
    let mut under_main = None;
    while t < traj.duration() {
        feed(&mut tr, &traj, t);
        if tr.phase() == Phase::Ascent {
            assert!(tr.predict().is_none(), "no prediction before apogee");
        }
        let s = traj.at(t);
        if under_drogue.is_none() && tr.phase() == Phase::Descent && t > traj.top_t + 10.0 {
            under_drogue = tr.predict();
        }
        if under_main.is_none() && s.alt - traj.home.2 < 200.0 && t > traj.top_t + 10.0 {
            under_main = tr.predict();
        }
        t += 0.1;
    }
    let d = under_drogue.unwrap();
    let err = distance(d.lat, d.lon, land_lat, land_lon);
    assert!(err < 400.0, "under drogue: {err:.0} m");
    let m = under_main.unwrap();
    let err = distance(m.lat, m.lon, land_lat, land_lon);
    assert!(err < 60.0, "under main: {err:.0} m");
    let (_, apogee) = event_t(&tr, EventKind::Apogee).unwrap();
    assert!(
        (apogee - traj.max_alt()).abs() < 15.0,
        "{apogee} vs {}",
        traj.max_alt()
    );
    let v = tr.view();
    let peak_g = traj.samples.iter().map(|s| s.g).fold(0.0, f64::max);
    assert!(
        (v.max_g.unwrap() - peak_g).abs() < 0.5,
        "{:?} vs {peak_g}",
        v.max_g
    );
    let peak_v = traj
        .samples
        .iter()
        .map(|s| (s.vn.powi(2) + s.ve.powi(2) + s.vu.powi(2)).sqrt())
        .fold(0.0, f64::max);
    assert!(
        (v.max_speed - peak_v).abs() < 5.0,
        "{} vs {peak_v}",
        v.max_speed
    );
    assert!(v.max_mach > 0.5 && v.max_mach < 0.9, "{}", v.max_mach);
    assert_eq!(tr.phase(), Phase::Landed);
}

fn wait_until(what: &str, timeout: Duration, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < timeout {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

/// A balloon tracker over UDP: the ground station recognises it, follows
/// the flight and reports each stage as an event.
#[test]
fn balloon_over_mavlink() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let ev = events.clone();
    let gcs = Gcs::new(Arc::new(move |e| {
        if let CoreEvent::FlightEvent { event, .. } = e {
            ev.lock().unwrap().push(event.kind);
        }
    }));
    let port = 14877;
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    // A 12 km flight, 300 times real time.
    let opts = HighAltOptions {
        burst_alt: 12_000.0,
        speed: 300.0,
        rate_hz: 50.0,
        ..HighAltOptions::balloon()
    };
    let sim = HighAltSim::start(&format!("udpout:127.0.0.1:{port}"), opts).unwrap();
    wait_until("balloon found", Duration::from_secs(10), || {
        gcs.target().0 == 1
    });
    wait_until("balloon kind", Duration::from_secs(5), || {
        gcs.flight().kind == FlightKind::Balloon
    });
    assert_eq!(gcs.telemetry().mav_type, 8);
    // Nothing a balloon could do: disarm only.
    assert!(!gcs.vehicle_kind().supported());
    let secs = (sim.trajectory().land_t + 30.0) / opts.speed + 10.0;
    wait_until("landing", Duration::from_secs_f64(secs), || {
        gcs.flight().phase == Phase::Landed
    });
    let v = gcs.flight();
    assert!((v.max_alt.unwrap() - 12_000.0).abs() < 100.0);
    assert_eq!(
        *events.lock().unwrap(),
        vec![EventKind::Launch, EventKind::Burst, EventKind::Landing]
    );
    gcs.flight_reset();
    assert_eq!(gcs.flight().phase, Phase::Ground);
    assert!(gcs.flight().events.is_empty());
}

/// Cutting a climbing balloon down over MAVLink: the tracker sees the burst
/// at the altitude of the cut and predicts from there, for each release type.
#[test]
fn cutdown_over_mavlink() {
    for (i, (release, name)) in [
        (Release::Parachute, "parachute"),
        (
            Release::Servo {
                channel: 9,
                pwm: 1900,
            },
            "servo",
        ),
        (Release::Relay { instance: 0 }, "relay"),
    ]
    .into_iter()
    .enumerate()
    {
        let gcs = Gcs::new(Arc::new(|_| {}));
        let port = 14881 + i as u16;
        gcs.connect(&LinkConfig::Udp {
            bind: "127.0.0.1".into(),
            port,
        })
        .unwrap();
        let opts = HighAltOptions {
            burst_alt: 20_000.0,
            speed: 200.0,
            rate_hz: 50.0,
            ..HighAltOptions::balloon()
        };
        let sim = HighAltSim::start(&format!("udpout:127.0.0.1:{port}"), opts).unwrap();
        wait_until("balloon kind", Duration::from_secs(10), || {
            gcs.flight().kind == FlightKind::Balloon
        });
        wait_until("climb past 3 km", Duration::from_secs(30), || {
            gcs.flight().last.is_some_and(|p| p.alt > 3_000.0)
        });
        assert_eq!(gcs.flight().phase, Phase::Ascent);
        gcs.release(release).unwrap();
        assert_eq!(*sim.cuts.lock().unwrap(), vec![name.to_string()]);
        let top = sim.trajectory().max_alt();
        assert!(top < 6_000.0, "cut at {top}");
        wait_until("burst", Duration::from_secs(30), || {
            gcs.flight().phase == Phase::Descent
        });
        let v = gcs.flight();
        let burst = v
            .events
            .iter()
            .find(|e| e.kind == EventKind::Burst)
            .unwrap();
        assert!(
            (burst.at.alt - top).abs() < 150.0,
            "{} vs {top}",
            burst.at.alt
        );
        // Once it is coming down, the prediction is the new landing spot.
        wait_until("prediction", Duration::from_secs(30), || {
            gcs.flight().prediction.is_some_and(|p| !p.from_burst)
        });
        let p = gcs.flight().prediction.unwrap();
        let (lat, lon) = sim.trajectory().landing();
        let err = distance(p.lat, p.lon, lat, lon);
        assert!(err < p.radius.max(1_000.0), "{name}: {err} m off");
    }
}

/// A Tawhiri answer made from the simulator's own flight, with its winds
/// scaled by `k` (1 = a perfect forecast).
fn tawhiri_body(traj: &Trajectory, k: f64) -> String {
    use mavcraft_core::forecast::rfc3339;
    let t0 = 1_796_551_200i64;
    let (mut lat, mut lon) = (traj.home.0, traj.home.1);
    let mut stage = |from: f64, to: f64| {
        let mut pts = vec![];
        let mut t = from;
        while t <= to + 1e-6 {
            let s = traj.at(t);
            pts.push(serde_json::json!({
                "latitude": lat, "longitude": (lon + 360.0) % 360.0, "altitude": s.alt,
                "datetime": rfc3339(t0 + (t - traj.launch_t).round() as i64),
            }));
            let dt = 60.0f64.min(to - t).max(1e-3);
            let m = 111_320.0;
            lat += k * s.vn * dt / m;
            lon += k * s.ve * dt / (m * traj.home.0.to_radians().cos());
            t += 60.0;
        }
        pts
    };
    let up = stage(traj.launch_t, traj.top_t);
    let down = stage(traj.top_t, traj.land_t);
    serde_json::json!({
        "request": {"dataset": "2026-12-06T06:00:00Z"},
        "prediction": [{"stage": "ascent", "trajectory": up}, {"stage": "descent", "trajectory": down}],
    })
    .to_string()
}

/// Serve one canned HTTP answer per connection; returns the base URL.
fn serve(body: String) -> String {
    use std::io::{Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/tawhiri", l.local_addr().unwrap());
    std::thread::spawn(move || {
        for s in l.incoming() {
            let Ok(mut s) = s else { break };
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf);
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
        }
    });
    url
}

/// Forecast winds fill the altitudes above a climbing balloon: the
/// prediction halfway up is close, and its ring is small.
#[test]
fn forecast_winds_sharpen_the_ascent_prediction() {
    let traj = Trajectory::new(&HighAltOptions::balloon());
    let (land_lat, land_lon) = traj.landing();
    // A forecast with winds 15% too weak, as forecasts are.
    let url = serve(tawhiri_body(&traj, 0.85));
    let req = mavcraft_core::forecast::Request {
        lat: traj.home.0,
        lon: traj.home.1,
        alt: traj.home.2,
        launch_time: 1_796_551_200,
        ascent_rate: 5.0,
        burst_alt: 30_000.0,
        descent_rate: 5.0,
    };
    let f = mavcraft_core::forecast::fetch(&url, &req, "mavcraft-test").unwrap();
    let pre = distance(f.landing[0], f.landing[1], land_lat, land_lon);
    let total = distance(traj.home.0, traj.home.1, land_lat, land_lon);
    assert!(
        pre < 0.2 * total,
        "pre-launch forecast off by {pre:.0} of {total:.0} m"
    );

    let mut with = Tracker::new(1, FlightKind::Balloon);
    with.set_forecast(Some(f));
    let mut without = Tracker::new(1, FlightKind::Balloon);
    let mut t = 0.0;
    while traj.at(t).alt < 15_000.0 {
        feed(&mut with, &traj, t);
        feed(&mut without, &traj, t);
        t += 2.0;
    }
    let a = with.predict().unwrap();
    let b = without.predict().unwrap();
    let err_a = distance(a.lat, a.lon, land_lat, land_lon);
    let err_b = distance(b.lat, b.lon, land_lat, land_lon);
    assert!(err_a < 12_000.0, "with forecast: {err_a:.0} m");
    assert!(err_a < err_b / 3.0, "{err_a:.0} vs {err_b:.0}");
    assert!(err_a < a.radius, "{err_a:.0} m outside {:.0} m", a.radius);
    assert!(a.radius < b.radius / 2.0, "{} vs {}", a.radius, b.radius);
    // The forecast is still shown, and kept across a new flight.
    assert!(with.view().forecast.is_some());
    with.reset();
    assert!(with.view().forecast.is_some());
}
