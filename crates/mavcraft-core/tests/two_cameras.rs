//! Two cameras on an ArduPilot vehicle: the camera number in the commands sent
//! for each. ArduPilot 4.6 and 4.7 leave the camera's id out and count them by
//! lens id; newer firmware sends the id.

use std::sync::{Arc, Mutex};
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::payload::PartRef;
use mavcraft_core::{Gcs, LinkConfig};
use mavlink::dialects::ardupilotmega::*;
use mavlink::{MavConnection, MavHeader};

fn wait_until(what: &str, mut f: impl FnMut() -> bool) {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(10) {
        if f() {
            return;
        }
        sleep(Duration::from_millis(50));
    }
    panic!("timed out waiting for {what}");
}

type Asked = Arc<Mutex<Vec<(MavCmd, f32)>>>;

/// A copter that has `cameras` (id, lens id, name), accepts every command and
/// notes the photo and video ones with their first parameter.
fn copter(address: &str, cameras: &'static [(u8, u8, &'static str)]) -> Asked {
    let conn = Arc::new(mavlink::connect::<MavMessage>(address).unwrap());
    let h = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: 0,
    };
    let tx = conn.clone();
    std::thread::spawn(move || loop {
        let _ = tx.send(
            &h,
            &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
                mavtype: MavType::MAV_TYPE_QUADROTOR,
                ..Default::default()
            }),
        );
        for &(id, lens_id, name) in cameras {
            let mut model_name = [0; 32];
            model_name[..name.len()].copy_from_slice(name.as_bytes());
            let _ = tx.send(
                &h,
                &MavMessage::CAMERA_INFORMATION(CAMERA_INFORMATION_DATA {
                    flags: CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_IMAGE
                        | CameraCapFlags::CAMERA_CAP_FLAGS_CAPTURE_VIDEO,
                    camera_device_id: id,
                    lens_id,
                    model_name,
                    ..Default::default()
                }),
            );
        }
        sleep(Duration::from_millis(200));
    });
    let asked = Asked::default();
    let log = asked.clone();
    std::thread::spawn(move || loop {
        if let Ok((_, MavMessage::COMMAND_LONG(c))) = conn.recv() {
            if matches!(
                c.command,
                MavCmd::MAV_CMD_IMAGE_START_CAPTURE
                    | MavCmd::MAV_CMD_VIDEO_START_CAPTURE
                    | MavCmd::MAV_CMD_VIDEO_STOP_CAPTURE
            ) {
                log.lock().unwrap().push((c.command, c.param1));
            }
            let _ = conn.send(
                &h,
                &MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                    command: c.command,
                    result: MavResult::MAV_RESULT_ACCEPTED,
                    ..Default::default()
                }),
            );
        }
    });
    asked
}

/// The camera numbers of photo, start and stop recording, for each camera.
fn numbers(port: u16, cameras: &'static [(u8, u8, &'static str)]) -> Vec<[f32; 3]> {
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let asked = copter(&format!("udpout:127.0.0.1:{port}"), cameras);
    wait_until("the cameras", || {
        gcs.payload().cameras.len() == cameras.len()
    });
    cameras
        .iter()
        .map(|&(_, _, name)| {
            let c = gcs.payload().cameras;
            let c = c.iter().find(|c| c.name == name).unwrap();
            let r = PartRef {
                comp: c.comp,
                device: c.device,
            };
            asked.lock().unwrap().clear();
            gcs.camera_photo(r).unwrap();
            gcs.camera_video(r, true).unwrap();
            gcs.camera_video(r, false).unwrap();
            let a = asked.lock().unwrap();
            let of = |cmd| a.iter().find(|x| x.0 == cmd).expect("sent").1;
            [
                of(MavCmd::MAV_CMD_IMAGE_START_CAPTURE),
                of(MavCmd::MAV_CMD_VIDEO_START_CAPTURE),
                of(MavCmd::MAV_CMD_VIDEO_STOP_CAPTURE),
            ]
        })
        .collect()
}

#[test]
fn each_camera_is_commanded_by_its_own_number() {
    // By lens id.
    assert_eq!(
        numbers(14_711, &[(0, 0, "Front"), (0, 1, "Belly")]),
        [[1.0; 3], [2.0; 3]]
    );
    // By their own ids.
    assert_eq!(
        numbers(14_712, &[(1, 0, "Front"), (2, 1, "Belly")]),
        [[1.0; 3], [2.0; 3]]
    );
    // An only camera, as before.
    assert_eq!(numbers(14_713, &[(0, 0, "Front")]), [[0.0; 3]]);
}
