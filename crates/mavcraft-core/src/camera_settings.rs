//! Camera settings from a MAVLink camera definition file (camera protocol v2).
//!
//! A camera that has settings names a definition file in CAMERA_INFORMATION
//! (`cam_definition_uri`), served over HTTP(S) or by the camera's own MAVFTP
//! server (`mavlinkftp://path`, or `mavlinkftp://;comp=N path` for another
//! component). MavCraft loads it once per camera and version, reads the current
//! values with PARAM_EXT_REQUEST_LIST, writes them with PARAM_EXT_SET and
//! waits for the camera's PARAM_EXT_ACK. Storage (SD cards) is read with
//! STORAGE_INFORMATION and erased with MAV_CMD_STORAGE_FORMAT.
//!
//! What a setting may be set to comes from the file (see `camera_def`); a
//! value outside it is refused before anything is sent.

use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::Serialize;

use crate::camera_def::{self, Definition, SettingView, Value};
use crate::gcs::Gcs;
use crate::logging::OpKind;
use crate::payload::PartRef;
use crate::Error;

const MSG_STORAGE_INFORMATION: f32 = 261.0;
/// How long to wait for the values after asking for the list, before asking
/// for the missing ones one by one.
const LIST_WAIT: Duration = Duration::from_millis(1500);
/// Wait for PARAM_EXT_ACK per try; a camera that answers "in progress" gets longer.
const ACK_WAIT: Duration = Duration::from_millis(1500);
const IN_PROGRESS_WAIT: Duration = Duration::from_secs(10);
const SET_TRIES: u32 = 3;
/// Storage is asked again at most this often while the settings are open.
const STORAGE_EVERY: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DefStatus {
    /// The camera names no definition file.
    #[default]
    None,
    Loading,
    Ready,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StorageView {
    pub id: u8,
    pub name: String,
    /// "sd", "microsd", "usb", "hd", "other".
    pub kind: &'static str,
    /// "empty" (no medium), "unformatted", "ready", "not_supported".
    pub status: &'static str,
    /// MiB.
    pub total: f32,
    pub used: f32,
    pub available: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CameraSettingsView {
    pub status: DefStatus,
    /// Why loading failed.
    pub error: Option<String>,
    pub vendor: String,
    pub model: String,
    pub settings: Vec<SettingView>,
    /// Settings whose value the camera has not reported yet.
    pub waiting: usize,
    pub storage: Vec<StorageView>,
}

/// A camera's definition, the values it reported, and its storage.
#[derive(Debug, Clone, Default)]
pub(crate) struct DefSlot {
    pub(crate) status: DefStatus,
    pub(crate) error: Option<String>,
    pub(crate) def: Option<Arc<Definition>>,
    pub(crate) values: HashMap<String, Value>,
    /// Latest PARAM_EXT_ACK per setting.
    acks: HashMap<String, (ParamAck, Option<Value>)>,
    pub(crate) storage: Vec<StorageView>,
    storage_asked: Option<Instant>,
}

impl DefSlot {
    /// The status shown: a camera without a file has none.
    pub(crate) fn status_for(&self, uri: &str) -> DefStatus {
        if uri.is_empty() {
            DefStatus::None
        } else if self.status == DefStatus::None {
            DefStatus::Loading
        } else {
            self.status
        }
    }

    pub(crate) fn apply(&mut self, msg: &MavMessage, _now: Instant) {
        match msg {
            MavMessage::PARAM_EXT_VALUE(m) => {
                let name = camera_def::id_text(&m.param_id[..]);
                if let Some(v) = camera_def::decode(m.param_type, &m.param_value[..]) {
                    self.values.insert(name, v);
                }
            }
            MavMessage::PARAM_EXT_ACK(m) => {
                let name = camera_def::id_text(&m.param_id[..]);
                let v = camera_def::decode(m.param_type, &m.param_value[..]);
                if m.param_result == ParamAck::PARAM_ACK_ACCEPTED {
                    if let Some(v) = &v {
                        self.values.insert(name.clone(), v.clone());
                    }
                }
                self.acks.insert(name, (m.param_result, v));
            }
            MavMessage::STORAGE_INFORMATION(m) => {
                let view = storage_view(m);
                match self.storage.iter_mut().find(|s| s.id == view.id) {
                    Some(s) => *s = view,
                    None => {
                        self.storage.push(view);
                        self.storage.sort_by_key(|s| s.id);
                    }
                }
                // A camera that now has fewer cards than before.
                let count = m.storage_count.max(1);
                self.storage.retain(|s| s.id <= count);
            }
            _ => {}
        }
    }

    fn view(&self) -> CameraSettingsView {
        let (settings, waiting, vendor, model) = match &self.def {
            Some(d) => (
                camera_def::settings(d, &self.values),
                d.params
                    .iter()
                    .filter(|p| !p.writeonly && !self.values.contains_key(&p.name))
                    .count(),
                d.vendor.clone(),
                d.model.clone(),
            ),
            None => (Vec::new(), 0, String::new(), String::new()),
        };
        CameraSettingsView {
            status: self.status,
            error: self.error.clone(),
            vendor,
            model,
            settings,
            waiting,
            storage: self.storage.clone(),
        }
    }
}

fn storage_view(m: &STORAGE_INFORMATION_DATA) -> StorageView {
    let name = camera_def::id_text(&m.name[..]);
    let kind = match m.mavtype {
        StorageType::STORAGE_TYPE_SD => "sd",
        StorageType::STORAGE_TYPE_MICROSD => "microsd",
        StorageType::STORAGE_TYPE_USB_STICK => "usb",
        StorageType::STORAGE_TYPE_HD => "hd",
        _ => "other",
    };
    let status = match m.status {
        StorageStatus::STORAGE_STATUS_EMPTY => "empty",
        StorageStatus::STORAGE_STATUS_UNFORMATTED => "unformatted",
        StorageStatus::STORAGE_STATUS_READY => "ready",
        _ => "not_supported",
    };
    let mib = |v: f32| if v.is_finite() { v.max(0.0) } else { 0.0 };
    StorageView {
        // Storage ids start at 1; some cameras send 0 for their only card.
        id: m.storage_id.max(1),
        name,
        kind,
        status,
        total: mib(m.total_capacity),
        used: mib(m.used_capacity),
        available: mib(m.available_capacity),
    }
}

/// Definitions already loaded, by file, version and camera name: a camera
/// that reconnects doesn't fetch its file again.
type Cache = Mutex<HashMap<(String, u16, String), Arc<Definition>>>;

fn cache() -> &'static Cache {
    static C: OnceLock<Cache> = OnceLock::new();
    C.get_or_init(Default::default)
}

/// Where a definition file is: on the web, or on a component's MAVFTP server.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Source {
    Http(String),
    Ftp { comp: u8, path: String },
}

pub(crate) fn source(uri: &str, camera_comp: u8) -> Result<Source, Error> {
    let u = uri.trim();
    let lower = u.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Ok(Source::Http(u.to_string()));
    }
    if lower.starts_with("mavlinkftp://") {
        let rest = &u["mavlinkftp://".len()..];
        // "mavlinkftp://;comp=100/path": another component's server.
        let (comp, path) = match rest.strip_prefix(";comp=") {
            Some(r) => {
                let digits: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
                let comp = digits
                    .parse::<u8>()
                    .map_err(|_| Error::BadFile(format!("camera definition uri: {u}")))?;
                (comp, r[digits.len()..].to_string())
            }
            None => (camera_comp, rest.to_string()),
        };
        if path.is_empty() {
            return Err(Error::BadFile(format!("camera definition uri: {u}")));
        }
        return Ok(Source::Ftp { comp, path });
    }
    Err(Error::BadFile(format!(
        "camera definition uri not supported: {u}"
    )))
}

fn fetch_http(url: &str) -> Result<Vec<u8>, Error> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .build()
        .into();
    let mut resp = agent
        .get(url)
        .call()
        .map_err(|e| Error::Io(format!("camera definition: {e}")))?;
    if resp.status().as_u16() != 200 {
        return Err(Error::Io(format!(
            "camera definition: HTTP {}",
            resp.status().as_u16()
        )));
    }
    resp.body_mut()
        .with_config()
        .limit(camera_def::MAX_SIZE as u64)
        .read_to_vec()
        .map_err(|e| Error::Io(format!("camera definition: {e}")))
}

impl Gcs {
    fn slot<R>(&self, r: PartRef, f: impl FnOnce(&mut DefSlot) -> R) -> Option<R> {
        let mut s = self.inner.payload.lock().unwrap();
        s.cameras
            .iter_mut()
            .find(|c| c.comp == r.comp && c.device == r.device)
            .map(|c| f(&mut c.def))
    }

    /// Ask a camera component for its storage.
    pub(crate) fn request_storage(&self, comp: u8) {
        let _ = self.command_nowait(
            comp,
            MavCmd::MAV_CMD_REQUEST_MESSAGE,
            [MSG_STORAGE_INFORMATION, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        );
    }

    /// Start loading the definition file of every camera that names one and
    /// has not been loaded yet.
    pub(crate) fn load_camera_definitions(&self) {
        if self.is_replaying() {
            return;
        }
        let todo: Vec<(u8, PartRef, String, u16, String)> = {
            let mut s = self.inner.payload.lock().unwrap();
            let sys = s.sysid;
            s.cameras
                .iter_mut()
                .filter(|c| !c.uri.is_empty() && c.def.status == DefStatus::None)
                .map(|c| {
                    c.def.status = DefStatus::Loading;
                    (
                        sys,
                        PartRef {
                            comp: c.comp,
                            device: c.device,
                        },
                        c.uri.clone(),
                        c.def_version,
                        c.name.clone(),
                    )
                })
                .collect()
        };
        for (sys, part, uri, version, name) in todo {
            let me = self.clone();
            thread::spawn(move || me.load_definition(sys, part, uri, version, name));
        }
    }

    fn load_definition(&self, sys: u8, part: PartRef, uri: String, version: u16, name: String) {
        let key = (uri.clone(), version, name);
        let cached = cache().lock().unwrap().get(&key).cloned();
        let res = match cached {
            Some(d) => Ok(d),
            None => self.fetch_definition(part.comp, &uri).map(|d| {
                let d = Arc::new(d);
                cache().lock().unwrap().insert(key, d.clone());
                d
            }),
        };
        {
            let mut s = self.inner.payload.lock().unwrap();
            if s.sysid != sys {
                return;
            }
            let Some(c) = s
                .cameras
                .iter_mut()
                .find(|c| c.comp == part.comp && c.device == part.device && c.uri == uri)
            else {
                return;
            };
            match &res {
                Ok(d) => {
                    c.def.def = Some(d.clone());
                    c.def.status = DefStatus::Ready;
                    c.def.error = None;
                }
                Err(e) => {
                    log::warn!("camera {}:{} definition {uri}: {e}", part.comp, part.device);
                    c.def.status = DefStatus::Failed;
                    c.def.error = Some(e.to_string());
                }
            }
        }
        if res.is_ok() {
            self.read_camera_settings(sys, part);
        }
    }

    fn fetch_definition(&self, comp: u8, uri: &str) -> Result<Definition, Error> {
        let bytes = match source(uri, comp)? {
            Source::Http(url) => fetch_http(&url)?,
            Source::Ftp { comp, path } => {
                let cancel = AtomicBool::new(false);
                self.ftp_read_component(comp, &path, &cancel)?
            }
        };
        camera_def::parse(&camera_def::decode_file(&bytes)?)
    }

    /// Read every value: the whole list, then any that did not arrive one by one.
    fn read_camera_settings(&self, sys: u8, part: PartRef) {
        let _ = self.send(&MavMessage::PARAM_EXT_REQUEST_LIST(
            PARAM_EXT_REQUEST_LIST_DATA {
                target_system: sys,
                target_component: part.comp,
            },
        ));
        for _ in 0..2 {
            thread::sleep(LIST_WAIT);
            let missing: Vec<String> = self
                .slot(part, |d| {
                    d.def
                        .as_ref()
                        .map(|def| {
                            def.params
                                .iter()
                                .filter(|p| !p.writeonly && !d.values.contains_key(&p.name))
                                .map(|p| p.name.clone())
                                .collect()
                        })
                        .unwrap_or_default()
                })
                .unwrap_or_default();
            if missing.is_empty() || self.target().0 != sys {
                return;
            }
            for name in missing {
                self.read_camera_setting(sys, part.comp, &name);
            }
        }
    }

    fn read_camera_setting(&self, sys: u8, comp: u8, name: &str) {
        let _ = self.send(&MavMessage::PARAM_EXT_REQUEST_READ(
            PARAM_EXT_REQUEST_READ_DATA {
                param_index: -1,
                target_system: sys,
                target_component: comp,
                param_id: camera_def::id_bytes(name).into(),
            },
        ));
    }

    /// A camera's settings as its definition file describes them, with the
    /// values it reported. Polled while the settings are open; also keeps the
    /// storage fresh.
    pub fn camera_settings(&self, r: PartRef) -> Result<CameraSettingsView, Error> {
        let c = self.find_camera(r)?;
        let ask = self
            .slot(r, |d| {
                let due = d.storage_asked.is_none_or(|t| t.elapsed() >= STORAGE_EVERY);
                if due {
                    d.storage_asked = Some(Instant::now());
                }
                due
            })
            .unwrap_or(false);
        if ask && c.protocol == crate::payload::Protocol::V2 {
            self.request_storage(c.comp);
        }
        self.slot(r, |d| d.view())
            .ok_or_else(|| Error::NotForVehicle("camera".into()))
    }

    /// Change a setting and wait for the camera to confirm it. Returns the
    /// value the camera now has.
    pub fn camera_set(&self, r: PartRef, name: &str, value: Value) -> Result<Value, Error> {
        self.find_camera(r)?;
        let (sys, _) = self.require_vehicle()?;
        let (def, values) = self
            .slot(r, |d| (d.def.clone(), d.values.clone()))
            .ok_or_else(|| Error::NotForVehicle("camera".into()))?;
        let def = def.ok_or_else(|| Error::NotForVehicle("camera settings".into()))?;
        camera_def::check(&def, &values, name, &value)?;
        let p = def.param(name).expect("checked");
        let raw = camera_def::encode(p.kind, &value).expect("checked");
        let old = values.get(name).and_then(Value::num);
        let res = self.camera_set_inner(sys, r, name, p.kind, raw);
        if let Some(n) = value.num() {
            self.op(OpKind::Param {
                name: format!("camera {}:{} {name}", r.comp, r.device),
                old,
                new: res.as_ref().ok().and_then(Value::num).unwrap_or(n),
                ok: res.is_ok(),
            });
        }
        if res.is_ok() {
            // Settings the camera changes along with this one.
            for u in &p.updates {
                self.read_camera_setting(sys, r.comp, u);
            }
            // Exposure and mode settings can change what a picture is.
            self.request_message(r.comp, 260.0);
        }
        res
    }

    fn camera_set_inner(
        &self,
        sys: u8,
        r: PartRef,
        name: &str,
        kind: camera_def::ValueType,
        raw: [u8; 128],
    ) -> Result<Value, Error> {
        self.slot(r, |d| d.acks.remove(name));
        for _ in 0..SET_TRIES {
            self.send(&MavMessage::PARAM_EXT_SET(PARAM_EXT_SET_DATA {
                target_system: sys,
                target_component: r.comp,
                param_id: camera_def::id_bytes(name).into(),
                param_value: raw.into(),
                param_type: kind.ext(),
            }))?;
            let mut deadline = Instant::now() + ACK_WAIT;
            while Instant::now() < deadline {
                thread::sleep(Duration::from_millis(15));
                let ack = self.slot(r, |d| d.acks.remove(name)).flatten();
                let Some((result, v)) = ack else { continue };
                match result {
                    ParamAck::PARAM_ACK_ACCEPTED => {
                        return Ok(v.or_else(|| camera_def::decode(kind.ext(), &raw)).unwrap())
                    }
                    ParamAck::PARAM_ACK_IN_PROGRESS => {
                        deadline = Instant::now() + IN_PROGRESS_WAIT;
                    }
                    ParamAck::PARAM_ACK_VALUE_UNSUPPORTED => {
                        return Err(Error::Rejected(format!(
                            "{name}: the camera does not support that value"
                        )))
                    }
                    ParamAck::PARAM_ACK_FAILED => {
                        return Err(Error::Rejected(format!("{name}: the camera refused")))
                    }
                }
            }
        }
        Err(Error::Timeout("camera setting"))
    }

    /// Put every setting back to the camera's defaults, then read them again.
    pub fn camera_reset_settings(&self, r: PartRef) -> Result<(), Error> {
        let c = self.find_camera(r)?;
        if c.protocol != crate::payload::Protocol::V2 {
            return Err(Error::NotForVehicle("camera settings".into()));
        }
        let (sys, _) = self.require_vehicle()?;
        self.command_long_to(
            Some(c.comp),
            MavCmd::MAV_CMD_RESET_CAMERA_SETTINGS,
            [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        )?;
        let has_def = self
            .slot(r, |d| {
                d.values.clear();
                d.def.is_some()
            })
            .unwrap_or(false);
        if has_def {
            let me = self.clone();
            thread::spawn(move || me.read_camera_settings(sys, r));
        }
        self.request_message(c.comp, 260.0);
        Ok(())
    }

    /// Erase a camera's storage (all pictures and videos on it).
    pub fn camera_format(&self, r: PartRef, storage: u8) -> Result<(), Error> {
        let c = self.find_camera(r)?;
        let known = self
            .slot(r, |d| d.storage.iter().any(|s| s.id == storage))
            .unwrap_or(false);
        if !known {
            return Err(Error::NotForVehicle("storage".into()));
        }
        // Storage id, format, and start the picture count again.
        let res = self.command_long_to(
            Some(c.comp),
            MavCmd::MAV_CMD_STORAGE_FORMAT,
            [storage as f32, 1.0, 1.0, 0.0, 0.0, 0.0, 0.0],
        );
        self.slot(r, |d| d.storage_asked = Some(Instant::now()));
        self.request_storage(c.comp);
        self.request_message(c.comp, 262.0);
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn definition_uris() {
        assert_eq!(
            source("http://10.0.0.5/cam.xml", 100).unwrap(),
            Source::Http("http://10.0.0.5/cam.xml".into())
        );
        assert_eq!(
            source("mavlinkftp://camera.xml.xz", 100).unwrap(),
            Source::Ftp {
                comp: 100,
                path: "camera.xml.xz".into()
            }
        );
        assert_eq!(
            source("mavlinkftp://;comp=1/defs/cam.xml", 100).unwrap(),
            Source::Ftp {
                comp: 1,
                path: "/defs/cam.xml".into()
            }
        );
        assert!(source("ftp://x/cam.xml", 100).is_err());
        assert!(source("mavlinkftp://", 100).is_err());
        assert!(source("mavlinkftp://;comp=999/x", 100).is_err());
    }

    #[test]
    fn storage_is_reported_in_mib_and_by_id() {
        let mut d = DefSlot::default();
        let mut name = [0u8; 32];
        name[..4].copy_from_slice(b"SD 1");
        let m = |id: u8, used: f32| {
            MavMessage::STORAGE_INFORMATION(STORAGE_INFORMATION_DATA {
                storage_id: id,
                storage_count: 2,
                status: StorageStatus::STORAGE_STATUS_READY,
                total_capacity: 61_000.0,
                used_capacity: used,
                available_capacity: 61_000.0 - used,
                mavtype: StorageType::STORAGE_TYPE_MICROSD,
                name: name.into(),
                ..Default::default()
            })
        };
        d.apply(&m(2, 10.0), Instant::now());
        d.apply(&m(1, 500.0), Instant::now());
        d.apply(&m(1, 600.0), Instant::now());
        assert_eq!(d.storage.len(), 2);
        assert_eq!(d.storage[0].id, 1);
        assert_eq!(d.storage[0].used, 600.0);
        assert_eq!(d.storage[0].kind, "microsd");
        assert_eq!(d.storage[0].name, "SD 1");
        assert_eq!(d.storage[0].status, "ready");
    }

    #[test]
    fn acks_and_values_update_the_slot() {
        let mut d = DefSlot::default();
        let v = camera_def::encode(camera_def::ValueType::U32, &Value::Num(400.0)).unwrap();
        d.apply(
            &MavMessage::PARAM_EXT_VALUE(PARAM_EXT_VALUE_DATA {
                param_id: camera_def::id_bytes("CAM_ISO").into(),
                param_value: v.into(),
                param_type: MavParamExtType::MAV_PARAM_EXT_TYPE_UINT32,
                param_count: 1,
                param_index: 0,
            }),
            Instant::now(),
        );
        assert_eq!(d.values.get("CAM_ISO"), Some(&Value::Num(400.0)));
        let v = camera_def::encode(camera_def::ValueType::U32, &Value::Num(800.0)).unwrap();
        d.apply(
            &MavMessage::PARAM_EXT_ACK(PARAM_EXT_ACK_DATA {
                param_id: camera_def::id_bytes("CAM_ISO").into(),
                param_value: v.into(),
                param_type: MavParamExtType::MAV_PARAM_EXT_TYPE_UINT32,
                param_result: ParamAck::PARAM_ACK_ACCEPTED,
            }),
            Instant::now(),
        );
        assert_eq!(d.values.get("CAM_ISO"), Some(&Value::Num(800.0)));
        assert!(d.acks.contains_key("CAM_ISO"));
        assert_eq!(d.status_for(""), DefStatus::None);
        assert_eq!(d.status_for("http://x"), DefStatus::Loading);
    }
}
