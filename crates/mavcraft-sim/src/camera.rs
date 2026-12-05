//! A MAVLink camera on its own component (100), the way a camera with a
//! companion computer or a smart camera speaks camera protocol v2: it
//! heartbeats as MAV_TYPE_CAMERA, names a definition file in
//! CAMERA_INFORMATION and serves it from its own MAVFTP server, keeps its
//! settings as extended parameters (PARAM_EXT_*), and reports one SD card.
//!
//! Off by default; `Sim::add_camera` turns it on.

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;

use crate::files::Files;

/// MAV_COMP_ID_CAMERA.
pub const COMPID: u8 = 100;
/// Where its definition file is, on its own MAVFTP server.
pub const DEFINITION_PATH: &str = "camera.xml";
pub const DEFINITION: &str = include_str!("camera.xml");
/// SD card size, MiB.
const CARD: f32 = 61_035.0;

/// Which values a setting takes (mirrors `camera.xml`).
#[derive(Clone, Copy)]
enum Allowed {
    One(&'static [f64]),
    Range(f64, f64),
}

struct Setting {
    name: &'static str,
    ty: MavParamExtType,
    default: f64,
    allowed: Allowed,
}

const SHUTTER: &[f64] = &[
    0.0333333, 0.0166667, 0.008, 0.004, 0.002, 0.001, 0.0005, 0.00025,
];

fn table() -> Vec<Setting> {
    use MavParamExtType::*;
    let s = |name, ty, default, allowed| Setting {
        name,
        ty,
        default,
        allowed,
    };
    vec![
        s(
            "CAM_MODE",
            MAV_PARAM_EXT_TYPE_UINT32,
            0.0,
            Allowed::One(&[0.0, 1.0]),
        ),
        s(
            "CAM_EXPMODE",
            MAV_PARAM_EXT_TYPE_UINT32,
            0.0,
            Allowed::One(&[0.0, 1.0]),
        ),
        s(
            "CAM_ISO",
            MAV_PARAM_EXT_TYPE_UINT32,
            400.0,
            Allowed::One(&[100.0, 200.0, 400.0, 800.0, 1600.0, 3200.0, 6400.0]),
        ),
        s(
            "CAM_SHUTTERSPD",
            MAV_PARAM_EXT_TYPE_REAL32,
            0.004,
            Allowed::One(SHUTTER),
        ),
        s(
            "CAM_EV",
            MAV_PARAM_EXT_TYPE_REAL32,
            0.0,
            Allowed::Range(-3.0, 3.0),
        ),
        s(
            "CAM_WBMODE",
            MAV_PARAM_EXT_TYPE_UINT32,
            0.0,
            Allowed::One(&[0.0, 1.0, 2.0, 3.0, 4.0, 5.0]),
        ),
        s(
            "CAM_CUSTOMWB",
            MAV_PARAM_EXT_TYPE_UINT16,
            5500.0,
            Allowed::Range(2500.0, 9000.0),
        ),
        s(
            "CAM_METERING",
            MAV_PARAM_EXT_TYPE_UINT32,
            0.0,
            Allowed::One(&[0.0, 1.0, 2.0]),
        ),
        s(
            "CAM_COLORMODE",
            MAV_PARAM_EXT_TYPE_UINT32,
            0.0,
            Allowed::One(&[0.0, 1.0, 2.0]),
        ),
        s(
            "CAM_PHOTOFMT",
            MAV_PARAM_EXT_TYPE_UINT32,
            0.0,
            Allowed::One(&[0.0, 1.0, 2.0]),
        ),
        s(
            "CAM_PHOTORATIO",
            MAV_PARAM_EXT_TYPE_UINT32,
            1.0,
            Allowed::One(&[0.0, 1.0]),
        ),
        s(
            "CAM_VIDRES",
            MAV_PARAM_EXT_TYPE_UINT32,
            1.0,
            Allowed::One(&[0.0, 1.0, 2.0]),
        ),
        s(
            "CAM_VIDFMT",
            MAV_PARAM_EXT_TYPE_UINT32,
            0.0,
            Allowed::One(&[0.0, 1.0]),
        ),
        s(
            "CAM_STAMP",
            MAV_PARAM_EXT_TYPE_UINT8,
            0.0,
            Allowed::One(&[0.0, 1.0]),
        ),
    ]
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() <= 1e-6 * a.abs().max(b.abs()).max(1e-3)
}

fn encode(ty: MavParamExtType, v: f64) -> [u8; 128] {
    use MavParamExtType::*;
    let mut out = [0u8; 128];
    let b: Vec<u8> = match ty {
        MAV_PARAM_EXT_TYPE_UINT8 => vec![v as u8],
        MAV_PARAM_EXT_TYPE_UINT16 => (v as u16).to_le_bytes().to_vec(),
        MAV_PARAM_EXT_TYPE_UINT32 => (v as u32).to_le_bytes().to_vec(),
        MAV_PARAM_EXT_TYPE_REAL32 => (v as f32).to_le_bytes().to_vec(),
        _ => vec![],
    };
    out[..b.len()].copy_from_slice(&b);
    out
}

fn decode(ty: MavParamExtType, raw: &[u8]) -> Option<f64> {
    use MavParamExtType::*;
    Some(match ty {
        MAV_PARAM_EXT_TYPE_UINT8 => raw[0] as f64,
        MAV_PARAM_EXT_TYPE_UINT16 => u16::from_le_bytes([raw[0], raw[1]]) as f64,
        MAV_PARAM_EXT_TYPE_UINT32 => u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as f64,
        MAV_PARAM_EXT_TYPE_REAL32 => {
            let f = f32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
            format!("{f}").parse().ok()?
        }
        _ => return None,
    })
}

fn id_text(id: &[u8]) -> String {
    let end = id.iter().position(|c| *c == 0).unwrap_or(id.len());
    String::from_utf8_lossy(&id[..end]).to_string()
}

pub fn hdr(sysid: u8) -> MavHeader {
    MavHeader {
        system_id: sysid as _,
        component_id: COMPID,
        sequence: 0,
    }
}

pub struct SimCamera {
    /// The definition file named in CAMERA_INFORMATION.
    pub uri: String,
    table: Vec<Setting>,
    pub values: Vec<f64>,
    ftp: Files,
    pub images: i32,
    /// Simulated clock time recording started.
    recording: Option<f32>,
    /// MiB used on the card.
    pub used: f32,
    /// A write the camera is still busy with (video resolution takes a
    /// moment, like a real camera restarting its encoder): name, value, when done.
    busy: Option<(usize, f64, f32)>,
    since_heartbeat: f32,
    clock: f32,
}

impl SimCamera {
    pub fn new(uri: Option<String>) -> Self {
        let table = table();
        let values = table.iter().map(|s| s.default).collect();
        SimCamera {
            uri: uri.unwrap_or_else(|| format!("mavlinkftp://{DEFINITION_PATH}")),
            table,
            values,
            ftp: Files::serving(vec![(
                DEFINITION_PATH.to_string(),
                DEFINITION.as_bytes().to_vec(),
            )]),
            images: 0,
            recording: None,
            used: 1_234.0,
            busy: None,
            since_heartbeat: 1.0,
            clock: 0.0,
        }
    }

    fn index(&self, name: &str) -> Option<usize> {
        self.table.iter().position(|s| s.name == name)
    }

    pub fn value(&self, name: &str) -> Option<f64> {
        self.index(name).map(|i| self.values[i])
    }

    fn set(&mut self, name: &str, v: f64) {
        if let Some(i) = self.index(name) {
            self.values[i] = v;
        }
    }

    fn param_value(&self, i: usize) -> MavMessage {
        let s = &self.table[i];
        MavMessage::PARAM_EXT_VALUE(PARAM_EXT_VALUE_DATA {
            param_count: self.table.len() as u16,
            param_index: i as u16,
            param_id: s.name.into(),
            param_value: encode(s.ty, self.values[i]).into(),
            param_type: s.ty,
        })
    }

    fn ack(&self, i: usize, v: f64, result: ParamAck) -> MavMessage {
        let s = &self.table[i];
        MavMessage::PARAM_EXT_ACK(PARAM_EXT_ACK_DATA {
            param_id: s.name.into(),
            param_value: encode(s.ty, v).into(),
            param_type: s.ty,
            param_result: result,
        })
    }

    fn info(&self) -> MavMessage {
        use CameraCapFlags as F;
        let mut uri = [0u8; 140];
        let b = self.uri.as_bytes();
        let n = b.len().min(140);
        uri[..n].copy_from_slice(&b[..n]);
        let mut vendor = [0u8; 32];
        vendor[..8].copy_from_slice(b"MavCraft");
        let mut model = [0u8; 32];
        model[..9].copy_from_slice(b"SimCam 4K");
        MavMessage::CAMERA_INFORMATION(CAMERA_INFORMATION_DATA {
            flags: F::CAMERA_CAP_FLAGS_CAPTURE_IMAGE
                | F::CAMERA_CAP_FLAGS_CAPTURE_VIDEO
                | F::CAMERA_CAP_FLAGS_HAS_MODES,
            vendor_name: vendor,
            model_name: model,
            focal_length: 8.8,
            sensor_size_h: 13.2,
            sensor_size_v: 8.8,
            resolution_h: 5472,
            resolution_v: 3648,
            cam_definition_version: 1,
            cam_definition_uri: uri.into(),
            camera_device_id: 0,
            ..Default::default()
        })
    }

    fn settings(&self) -> MavMessage {
        MavMessage::CAMERA_SETTINGS(CAMERA_SETTINGS_DATA {
            mode_id: if self.value("CAM_MODE") == Some(1.0) {
                CameraMode::CAMERA_MODE_VIDEO
            } else {
                CameraMode::CAMERA_MODE_IMAGE
            },
            zoomLevel: f32::NAN,
            focusLevel: f32::NAN,
            ..Default::default()
        })
    }

    fn capture_status(&self) -> MavMessage {
        MavMessage::CAMERA_CAPTURE_STATUS(CAMERA_CAPTURE_STATUS_DATA {
            video_status: self.recording.is_some() as u8,
            recording_time_ms: self
                .recording
                .map(|t0| ((self.clock - t0).max(0.0) * 1000.0) as u32)
                .unwrap_or(0),
            available_capacity: CARD - self.used,
            image_count: self.images,
            ..Default::default()
        })
    }

    fn storage(&self) -> MavMessage {
        let mut name = [0u8; 32];
        name[..7].copy_from_slice(b"SD card");
        MavMessage::STORAGE_INFORMATION(STORAGE_INFORMATION_DATA {
            storage_id: 1,
            storage_count: 1,
            status: StorageStatus::STORAGE_STATUS_READY,
            total_capacity: CARD,
            used_capacity: self.used,
            available_capacity: CARD - self.used,
            read_speed: 90.0,
            write_speed: 60.0,
            mavtype: StorageType::STORAGE_TYPE_MICROSD,
            name: name.into(),
            ..Default::default()
        })
    }

    /// Advance by `dt` seconds. Returns what the camera sends now.
    pub fn tick(&mut self, dt: f32) -> Vec<MavMessage> {
        self.clock += dt;
        let mut out = Vec::new();
        self.since_heartbeat += dt;
        if self.since_heartbeat >= 1.0 {
            self.since_heartbeat = 0.0;
            out.push(MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                mavtype: MavType::MAV_TYPE_CAMERA,
                autopilot: MavAutopilot::MAV_AUTOPILOT_INVALID,
                system_status: MavState::MAV_STATE_ACTIVE,
                mavlink_version: 3,
                ..Default::default()
            }));
            if self.recording.is_some() {
                self.used += 45.0;
                out.push(self.capture_status());
            }
        }
        if let Some((i, v, at)) = self.busy {
            if self.clock >= at {
                self.busy = None;
                self.values[i] = v;
                out.push(self.ack(i, v, ParamAck::PARAM_ACK_ACCEPTED));
            }
        }
        out
    }

    /// A message for the camera (addressed to it, or a broadcast request).
    pub fn handle(&mut self, msg: &MavMessage) -> Vec<MavMessage> {
        match msg {
            MavMessage::FILE_TRANSFER_PROTOCOL(_) => self.ftp.handle(msg),
            MavMessage::PARAM_EXT_REQUEST_LIST(_) => {
                (0..self.table.len()).map(|i| self.param_value(i)).collect()
            }
            MavMessage::PARAM_EXT_REQUEST_READ(r) => {
                let i = if r.param_index >= 0 {
                    Some(r.param_index as usize).filter(|i| *i < self.table.len())
                } else {
                    self.index(&id_text(&r.param_id[..]))
                };
                i.map(|i| vec![self.param_value(i)]).unwrap_or_default()
            }
            MavMessage::PARAM_EXT_SET(m) => self.param_set(m),
            MavMessage::COMMAND_LONG(c) => {
                let to_us = c.target_component == COMPID;
                let (result, mut out) = self.command(c);
                if to_us {
                    out.insert(
                        0,
                        MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                            command: c.command,
                            result,
                            ..Default::default()
                        }),
                    );
                }
                out
            }
            _ => Vec::new(),
        }
    }

    fn param_set(&mut self, m: &PARAM_EXT_SET_DATA) -> Vec<MavMessage> {
        let name = id_text(&m.param_id[..]);
        let Some(i) = self.index(&name) else {
            return Vec::new();
        };
        let s = &self.table[i];
        let Some(v) = decode(s.ty, &m.param_value[..]).filter(|_| m.param_type == s.ty) else {
            return vec![self.ack(i, self.values[i], ParamAck::PARAM_ACK_FAILED)];
        };
        let ok = match s.allowed {
            Allowed::One(list) => list.iter().any(|x| close(*x, v)),
            Allowed::Range(lo, hi) => v >= lo && v <= hi,
        };
        if !ok {
            return vec![self.ack(i, self.values[i], ParamAck::PARAM_ACK_VALUE_UNSUPPORTED)];
        }
        if name == "CAM_VIDRES" {
            self.busy = Some((i, v, self.clock + 0.4));
            return vec![self.ack(i, v, ParamAck::PARAM_ACK_IN_PROGRESS)];
        }
        self.values[i] = v;
        if name == "CAM_EXPMODE" && v == 0.0 {
            // Automatic exposure picks its own ISO and shutter speed.
            self.set("CAM_ISO", 200.0);
            self.set("CAM_SHUTTERSPD", 0.002);
        }
        vec![self.ack(i, v, ParamAck::PARAM_ACK_ACCEPTED)]
    }

    fn command(&mut self, c: &COMMAND_LONG_DATA) -> (MavResult, Vec<MavMessage>) {
        use MavResult::*;
        match c.command {
            MavCmd::MAV_CMD_REQUEST_MESSAGE => {
                let m = match c.param1 as u32 {
                    259 => self.info(),
                    260 => self.settings(),
                    261 => self.storage(),
                    262 => self.capture_status(),
                    _ => return (MAV_RESULT_UNSUPPORTED, vec![]),
                };
                (MAV_RESULT_ACCEPTED, vec![m])
            }
            MavCmd::MAV_CMD_SET_CAMERA_MODE => match c.param2 as u32 {
                m @ (0 | 1) => {
                    self.set("CAM_MODE", m as f64);
                    let i = self.index("CAM_MODE").unwrap();
                    (
                        MAV_RESULT_ACCEPTED,
                        vec![self.settings(), self.param_value(i)],
                    )
                }
                _ => (MAV_RESULT_UNSUPPORTED, vec![]),
            },
            MavCmd::MAV_CMD_IMAGE_START_CAPTURE => {
                self.images += 1;
                // RAW pictures are bigger.
                self.used += if self.value("CAM_PHOTOFMT") == Some(0.0) {
                    8.0
                } else {
                    30.0
                };
                (MAV_RESULT_ACCEPTED, vec![self.capture_status()])
            }
            MavCmd::MAV_CMD_VIDEO_START_CAPTURE => {
                if self.recording.is_some() {
                    return (MAV_RESULT_TEMPORARILY_REJECTED, vec![]);
                }
                self.recording = Some(self.clock);
                (MAV_RESULT_ACCEPTED, vec![self.capture_status()])
            }
            MavCmd::MAV_CMD_VIDEO_STOP_CAPTURE => {
                self.recording = None;
                (MAV_RESULT_ACCEPTED, vec![self.capture_status()])
            }
            MavCmd::MAV_CMD_STORAGE_FORMAT => {
                if c.param1 as u32 != 1 || c.param2 as u32 != 1 {
                    return (MAV_RESULT_DENIED, vec![]);
                }
                if self.recording.is_some() {
                    return (MAV_RESULT_TEMPORARILY_REJECTED, vec![]);
                }
                self.used = 0.0;
                if c.param3 as u32 == 1 {
                    self.images = 0;
                }
                (
                    MAV_RESULT_ACCEPTED,
                    vec![self.storage(), self.capture_status()],
                )
            }
            MavCmd::MAV_CMD_RESET_CAMERA_SETTINGS => {
                if c.param1 as u32 != 1 {
                    return (MAV_RESULT_DENIED, vec![]);
                }
                self.values = self.table.iter().map(|s| s.default).collect();
                (MAV_RESULT_ACCEPTED, vec![self.settings()])
            }
            _ => (MAV_RESULT_UNSUPPORTED, vec![]),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(name: &str, ty: MavParamExtType, v: f64) -> MavMessage {
        MavMessage::PARAM_EXT_SET(PARAM_EXT_SET_DATA {
            target_system: 1,
            target_component: COMPID,
            param_id: name.into(),
            param_value: encode(ty, v).into(),
            param_type: ty,
        })
    }

    fn result(out: &[MavMessage]) -> ParamAck {
        match &out[0] {
            MavMessage::PARAM_EXT_ACK(a) => a.param_result,
            m => panic!("{m:?}"),
        }
    }

    #[test]
    fn the_table_matches_the_definition_file() {
        let c = SimCamera::new(None);
        for s in &c.table {
            assert!(
                DEFINITION.contains(&format!("name=\"{}\"", s.name)),
                "{} missing from camera.xml",
                s.name
            );
        }
        assert_eq!(DEFINITION.matches("<parameter ").count(), c.table.len());
    }

    #[test]
    fn settings_are_checked_and_written() {
        use MavParamExtType::*;
        let mut c = SimCamera::new(None);
        assert_eq!(
            result(&c.handle(&set("CAM_ISO", MAV_PARAM_EXT_TYPE_UINT32, 800.0))),
            ParamAck::PARAM_ACK_ACCEPTED
        );
        assert_eq!(c.value("CAM_ISO"), Some(800.0));
        assert_eq!(
            result(&c.handle(&set("CAM_ISO", MAV_PARAM_EXT_TYPE_UINT32, 500.0))),
            ParamAck::PARAM_ACK_VALUE_UNSUPPORTED
        );
        assert_eq!(
            result(&c.handle(&set("CAM_ISO", MAV_PARAM_EXT_TYPE_REAL32, 800.0))),
            ParamAck::PARAM_ACK_FAILED
        );
        assert_eq!(
            result(&c.handle(&set("CAM_SHUTTERSPD", MAV_PARAM_EXT_TYPE_REAL32, 0.001))),
            ParamAck::PARAM_ACK_ACCEPTED
        );
        // Video resolution: busy first, then done.
        assert_eq!(
            result(&c.handle(&set("CAM_VIDRES", MAV_PARAM_EXT_TYPE_UINT32, 0.0))),
            ParamAck::PARAM_ACK_IN_PROGRESS
        );
        let out: Vec<MavMessage> = (0..20).flat_map(|_| c.tick(0.05)).collect();
        assert!(out.iter().any(|m| matches!(m, MavMessage::PARAM_EXT_ACK(a) if a.param_result == ParamAck::PARAM_ACK_ACCEPTED)));
        assert_eq!(c.value("CAM_VIDRES"), Some(0.0));
        assert_eq!(
            c.handle(&MavMessage::PARAM_EXT_REQUEST_LIST(Default::default()))
                .len(),
            14
        );
    }
}
