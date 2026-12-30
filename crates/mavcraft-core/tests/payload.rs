//! Gimbal and camera control against the simulator, which answers like
//! ArduPilot 4.5+: a gimbal manager (protocol v2) and a camera (protocol v2)
//! on the autopilot component.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::fleet::{FleetAction, FleetStep};
use mavcraft_core::payload::{CameraModeName, GimbalMode, PartRef, Protocol, Search, Zoom};
use mavcraft_core::{CoreEvent, Error, EventSink, Gcs, LinkConfig};
use mavcraft_sim::{Sim, SimOptions};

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

fn setup(port: u16) -> (Sim, Gcs) {
    setup_with(port, Arc::new(|_| {}))
}

fn setup_with(port: u16, sink: EventSink) -> (Sim, Gcs) {
    let gcs = Gcs::new(sink);
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let sim = Sim::start(&format!("udpout:127.0.0.1:{port}")).unwrap();
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    (sim, gcs)
}

fn found(gcs: &Gcs) -> (PartRef, PartRef) {
    wait_until("search done", Duration::from_secs(8), || {
        gcs.payload().search == Search::Done
    });
    let p = gcs.payload();
    assert_eq!(p.gimbals.len(), 1, "{p:?}");
    assert_eq!(p.cameras.len(), 1, "{p:?}");
    let g = &p.gimbals[0];
    let c = &p.cameras[0];
    assert_eq!(g.protocol, Protocol::V2);
    assert_eq!(c.protocol, Protocol::V2);
    (
        PartRef {
            comp: g.comp,
            device: g.device,
        },
        PartRef {
            comp: c.comp,
            device: c.device,
        },
    )
}

fn gimbal_at(gcs: &Gcs, pitch: f32, yaw: f32) -> bool {
    let g = &gcs.payload().gimbals[0];
    g.pitch.is_some_and(|p| (p - pitch).abs() < 1.0) && g.yaw.is_some_and(|y| (y - yaw).abs() < 1.0)
}

/// "Point camera here" looks up the ground first: every other way to aim the
/// camera meanwhile is counted, so the late aim is dropped.
#[test]
fn counts_every_camera_aim() {
    let (_sim, gcs) = setup(14635);
    let (g, _) = found(&gcs);
    let me = [gcs.telemetry().sysid];
    let mut last = gcs.aim_begin(&me);
    assert_eq!(gcs.latest_aims(&me), last);
    // Another vehicle's count is its own.
    gcs.aim_begin(&[me[0] + 1]);
    assert_eq!(gcs.latest_aims(&me), last);

    let mut aimed = |what: &str| {
        let now = gcs.latest_aims(&me);
        assert_ne!(now, last, "{what}");
        last = now;
    };
    gcs.gimbal_point(g, -20.0, 0.0, false, true).unwrap();
    aimed("angle");
    gcs.gimbal_aim_image(g, 0.1, 0.1, 60.0, 40.0).unwrap();
    aimed("tap on the video");
    gcs.gimbal_rate(g, -10.0, 0.0).unwrap();
    aimed("joystick");
    gcs.gimbal_mode(g, GimbalMode::Neutral).unwrap();
    aimed("neutral");
    gcs.fleet_run(FleetAction::RoiNone, me.to_vec()).unwrap();
    aimed("stop pointing");
    // Letting go of the stick, or taking a picture, aims nothing.
    gcs.gimbal_rate(g, 0.0, 0.0).unwrap();
    gcs.fleet_run(FleetAction::TriggerCamera, me.to_vec())
        .unwrap();
    assert_eq!(gcs.latest_aims(&me), last);
}

/// PX4 ignores GIMBAL_MANAGER_SET_PITCHYAW: dragging a slider or moving the
/// stick has to reach its gimbal another way.
#[test]
fn a_px4_gimbal_follows_sliders_and_sticks() {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port: 14637,
    })
    .unwrap();
    let _sim = Sim::start_px4("udpout:127.0.0.1:14637").unwrap();
    wait_until("vehicle", Duration::from_secs(5), || {
        gcs.target().0 == 1 && gcs.vehicle_kind().supported()
    });
    let (g, _) = found(&gcs);
    // A slider being dragged.
    gcs.gimbal_point(g, -30.0, 40.0, false, false).unwrap();
    wait_until("slider", Duration::from_secs(4), || {
        gimbal_at(&gcs, -30.0, 40.0)
    });
    // The stick: up and left for a second, on from where it points.
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(1) {
        gcs.gimbal_rate(g, 20.0, -30.0).unwrap();
        sleep(Duration::from_millis(20));
    }
    gcs.gimbal_rate(g, 0.0, 0.0).unwrap();
    sleep(Duration::from_millis(700));
    let v = gcs.payload().gimbals[0].clone();
    let (p, y) = (v.pitch.unwrap(), v.yaw.unwrap());
    assert!((-15.0..-5.0).contains(&p), "pitch {p}");
    assert!((3.0..18.0).contains(&y), "yaw {y}");
    // Let go: it stays there.
    sleep(Duration::from_millis(500));
    assert!(gimbal_at(&gcs, p, y));
    // Locked: it keeps its bearing, and the stick moves that.
    let heading = gcs.telemetry().heading;
    gcs.gimbal_point(g, -10.0, heading + 20.0, true, true)
        .unwrap();
    wait_until("lock", Duration::from_secs(4), || {
        gimbal_at(&gcs, -10.0, 20.0) && gcs.payload().gimbals[0].locked
    });
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(1) {
        gcs.gimbal_rate(g, 0.0, 20.0).unwrap();
        sleep(Duration::from_millis(20));
    }
    gcs.gimbal_rate(g, 0.0, 0.0).unwrap();
    sleep(Duration::from_millis(500));
    let v = gcs.payload().gimbals[0].clone();
    assert!(v.locked);
    assert!((32.0..46.0).contains(&v.yaw.unwrap()), "{v:?}");
}

/// The ground height came after the camera was aimed again: nothing is sent.
#[test]
fn a_late_map_aim_is_dropped() {
    let (tx, rx) = std::sync::mpsc::channel();
    let (_sim, gcs) = setup_with(
        14636,
        Arc::new(move |e| {
            if let CoreEvent::FleetJob(j) = e {
                let _ = tx.send(j);
            }
        }),
    );
    let (g, _) = found(&gcs);
    let me = gcs.telemetry().sysid;
    let end = |job: u64| loop {
        let j = rx.recv_timeout(Duration::from_secs(6)).unwrap();
        match j.step {
            FleetStep::Done if j.job == job => return "done".to_string(),
            FleetStep::Failed { reason, .. } if j.job == job => return reason,
            _ => {}
        }
    };
    let roi = |aim: u64| FleetAction::Roi {
        lat: gcs.telemetry().lat + 0.001,
        lon: gcs.telemetry().lon,
        alt: 0.0,
        alts: vec![],
        aims: vec![(me, aim)],
    };
    let aim = gcs.aim_begin(&[me])[0];
    gcs.gimbal_point(g, -30.0, 0.0, false, true).unwrap();
    let job = gcs.fleet_run(roi(aim), vec![me]).unwrap();
    assert_eq!(end(job), "superseded");
    wait_until("the gimbal's own angle", Duration::from_secs(4), || {
        gimbal_at(&gcs, -30.0, 0.0)
    });

    let aim = gcs.aim_begin(&[me])[0];
    let job = gcs.fleet_run(roi(aim), vec![me]).unwrap();
    assert_eq!(end(job), "done");
}

#[test]
fn finds_and_aims_the_gimbal() {
    let (_sim, gcs) = setup(14691);
    let (g, _) = found(&gcs);
    let v = &gcs.payload().gimbals[0];
    assert!(v.can_lock && v.can_retract && v.can_neutral && v.has_yaw);
    assert_eq!((v.pitch_min, v.pitch_max), (-90.0, 30.0));

    // A button: confirmed by the vehicle, then reported back.
    gcs.gimbal_point(g, -90.0, 0.0, false, true).unwrap();
    wait_until("nadir", Duration::from_secs(4), || {
        gimbal_at(&gcs, -90.0, 0.0)
    });
    // Out of range is clamped to the gimbal's limits.
    gcs.gimbal_point(g, -45.0, 400.0, false, true).unwrap();
    wait_until("clamped yaw", Duration::from_secs(4), || {
        gimbal_at(&gcs, -45.0, 160.0)
    });
    // Rates move it until stopped.
    gcs.gimbal_point(g, 0.0, 0.0, false, true).unwrap();
    wait_until("centre", Duration::from_secs(4), || {
        gimbal_at(&gcs, 0.0, 0.0)
    });
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(800) {
        gcs.gimbal_rate(g, -30.0, 0.0).unwrap();
        sleep(Duration::from_millis(50));
    }
    gcs.gimbal_rate(g, 0.0, 0.0).unwrap();
    sleep(Duration::from_millis(400));
    let p1 = gcs.payload().gimbals[0].pitch.unwrap();
    assert!(p1 < -15.0, "moved down: {p1}");
    sleep(Duration::from_millis(500));
    let p2 = gcs.payload().gimbals[0].pitch.unwrap();
    assert!((p1 - p2).abs() < 1.0, "stopped: {p1} then {p2}");

    // Yaw lock is reported back.
    gcs.gimbal_point(g, -30.0, 20.0, true, true).unwrap();
    wait_until("locked", Duration::from_secs(4), || {
        gcs.payload().gimbals[0].locked
    });
    // Retract.
    gcs.gimbal_mode(g, GimbalMode::Retract).unwrap();
    wait_until("retracted", Duration::from_secs(4), || {
        gcs.payload().gimbals[0].retracted
    });

    // A gimbal that was not found is refused, never guessed.
    let other = PartRef {
        comp: 154,
        device: 9,
    };
    assert!(matches!(
        gcs.gimbal_point(other, 0.0, 0.0, false, true),
        Err(Error::NotForVehicle(_))
    ));
}

#[test]
fn aims_at_a_spot_in_the_picture() {
    let (_sim, gcs) = setup(14694);
    let (g, _) = found(&gcs);
    // The camera's field of view: from CAMERA_FOV_STATUS, a 16:9 picture.
    wait_until("field of view", Duration::from_secs(4), || {
        let c = &gcs.payload().cameras[0];
        c.hfov.is_some_and(|h| (h - 71.3).abs() < 0.5)
            && c.vfov.is_some_and(|v| (v - 44.0).abs() < 0.5)
    });
    gcs.gimbal_point(g, -30.0, 0.0, false, true).unwrap();
    wait_until("start", Duration::from_secs(4), || {
        gimbal_at(&gcs, -30.0, 0.0)
    });
    // The right edge, halfway up, of a 60° x 40° picture.
    gcs.gimbal_aim_image(g, 1.0, -0.5, 60.0, 40.0).unwrap();
    wait_until("aimed", Duration::from_secs(4), || {
        let v = &gcs.payload().gimbals[0];
        v.yaw.is_some_and(|y| y > 25.0 && y < 40.0)
            && v.pitch.is_some_and(|p| p > -30.0 && p < -15.0)
    });
    // Nonsense is refused.
    assert!(gcs.gimbal_aim_image(g, 2.0, 0.0, 60.0, 40.0).is_err());
    assert!(gcs.gimbal_aim_image(g, 0.0, 0.0, 0.0, 40.0).is_err());
    assert!(gcs.gimbal_aim_image(g, 0.0, 0.0, 60.0, 180.0).is_err());
    // A narrow zoomed view is fine.
    gcs.gimbal_aim_image(g, 0.0, 0.0, 1.2, 0.7).unwrap();
}

#[test]
fn drives_the_camera() {
    let (_sim, gcs) = setup(14692);
    let (_, c) = found(&gcs);
    let v = &gcs.payload().cameras[0];
    assert!(v.can_photo && v.can_video && v.can_zoom && v.can_focus && v.has_modes);
    assert_eq!(v.name, "MavCraft Sim EO-30");
    wait_until("settings", Duration::from_secs(3), || {
        gcs.payload().cameras[0].mode == Some("image")
    });

    gcs.camera_photo(c).unwrap();
    wait_until("one picture", Duration::from_secs(3), || {
        gcs.payload().cameras[0].images == 1
    });

    gcs.camera_mode(c, CameraModeName::Video).unwrap();
    wait_until("video mode", Duration::from_secs(3), || {
        gcs.payload().cameras[0].mode == Some("video")
    });
    gcs.camera_video(c, true).unwrap();
    wait_until("recording", Duration::from_secs(3), || {
        gcs.payload().cameras[0].recording
    });
    sleep(Duration::from_millis(600));
    assert!(gcs.payload().cameras[0].recording_ms >= 500);
    gcs.camera_video(c, false).unwrap();
    wait_until("stopped", Duration::from_secs(3), || {
        !gcs.payload().cameras[0].recording
    });

    gcs.camera_zoom(c, Zoom::Level(60.0)).unwrap();
    wait_until("zoom 60", Duration::from_secs(3), || {
        gcs.payload().cameras[0].zoom == Some(60.0)
    });
    gcs.camera_zoom(c, Zoom::Step(1)).unwrap();
    sleep(Duration::from_millis(400));
    gcs.camera_zoom(c, Zoom::Step(0)).unwrap();
    wait_until("zoomed in", Duration::from_secs(3), || {
        gcs.payload().cameras[0].zoom.is_some_and(|z| z > 60.0)
    });
}

#[test]
fn tracks_an_object_and_stops() {
    use mavcraft_core::camera_track::TrackKind;
    let (_sim, gcs) = setup(14697);
    let (g, c) = found(&gcs);
    let cam = gcs.payload().cameras[0].clone();
    assert!(cam.can_track_point && cam.can_track_rect && !cam.can_track_geo);
    assert_eq!(cam.tracking.requested, None);

    // A box right of centre: the camera reports it, and the gimbal turns to it.
    gcs.camera_track_rect(c, 0.9, 0.4, 0.7, 0.6).unwrap();
    assert_eq!(
        gcs.payload().cameras[0].tracking.requested,
        Some(TrackKind::Rectangle)
    );
    wait_until("tracked box in the centre", Duration::from_secs(5), || {
        let t = gcs.payload().cameras[0].tracking;
        t.image.is_some_and(|i| {
            i.active
                && i.mode == Some(TrackKind::Rectangle)
                && i.rect.is_some_and(|r| {
                    ((r[0] + r[2]) / 2.0 - 0.5).abs() < 0.02 && (r[2] - r[0] - 0.2).abs() < 0.02
                })
        })
    });
    assert!(gcs.payload().gimbals[0].yaw.unwrap() > 5.0);

    // Out of range or empty boxes never reach the camera.
    assert!(gcs.camera_track_rect(c, 0.5, 0.5, 0.5, 0.7).is_err());
    assert!(gcs.camera_track_point(c, 1.2, 0.5, 0.0).is_err());

    gcs.camera_track_point(c, 0.5, 0.5, 0.02).unwrap();
    wait_until("tracked point", Duration::from_secs(3), || {
        let t = gcs.payload().cameras[0].tracking;
        t.requested == Some(TrackKind::Point)
            && t.image
                .is_some_and(|i| i.point.is_some_and(|p| (p[2] - 0.02).abs() < 1e-4))
    });

    gcs.camera_stop_tracking(c).unwrap();
    let t = gcs.payload().cameras[0].tracking;
    assert_eq!(t.requested, None);
    assert!(t.image.is_none());
    wait_until("no status after stop", Duration::from_secs(4), || {
        gcs.payload().cameras[0]
            .tracking
            .image
            .is_none_or(|i| !i.active)
    });
    // Aiming by hand works again.
    gcs.gimbal_point(g, -30.0, 0.0, false, true).unwrap();
}

/// The pad or a zoom button is held while another vehicle becomes active: the
/// stop that follows can't reach the first one any more, so the switch sends it.
#[test]
fn another_active_vehicle_stops_the_gimbal_and_the_zoom() {
    let port = 14638;
    let (_sim, gcs) = setup(port);
    let (g, c) = found(&gcs);
    let _second = Sim::start_with(
        &format!("udpout:127.0.0.1:{port}"),
        SimOptions {
            sysid: 2,
            board: 1,
            ..Default::default()
        },
    )
    .unwrap();
    wait_until("second vehicle", Duration::from_secs(8), || {
        gcs.pair_add(2, &format!("udpin:127.0.0.1:{port}")).is_ok()
    });
    let one = gcs.for_vehicle(Some(1));
    one.gimbal_rate(g, 0.0, 5.0).unwrap();
    one.camera_zoom(c, Zoom::Step(1)).unwrap();
    gcs.set_active(2).unwrap();
    // What the held pad still sends is for the first vehicle only.
    assert!(one.gimbal_rate(g, 0.0, 5.0).is_err());
    gcs.set_active(1).unwrap();
    found(&gcs);
    let yaw = || gcs.payload().gimbals[0].yaw;
    wait_until("gimbal attitude", Duration::from_secs(5), || {
        yaw().is_some()
    });
    let before = yaw().unwrap();
    sleep(Duration::from_secs(1));
    let after = yaw().unwrap();
    assert!((after - before).abs() < 1.0, "{before} {after}");
    // The simulator zooms 25 % a second; this asks for where it is now.
    gcs.camera_zoom(c, Zoom::Step(0)).unwrap();
    sleep(Duration::from_millis(500));
    let zoom = gcs.payload().cameras[0].zoom.unwrap();
    assert!(zoom < 25.0, "{zoom}");
}
