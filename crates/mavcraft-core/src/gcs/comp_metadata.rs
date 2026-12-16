//! The component metadata protocol on the link: ask the vehicle where its
//! general metadata file is (COMPONENT_METADATA, or the older
//! COMPONENT_INFORMATION), read it and the files it names over MAVFTP. Used
//! for PX4's events (`gcs/events.rs`) and parameter metadata (here).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use mavlink::dialects::ardupilotmega::*;
use serde::Serialize;

use super::{wait_for, Gcs};
use crate::comp_metadata::{self, MetadataUri};
use crate::Error;

/// The vehicle's own parameter metadata, in the UI's compact shape.
#[derive(Debug, Clone, Serialize)]
pub struct VehicleParamMeta {
    /// The firmware version from AUTOPILOT_VERSION ("1.16.0"), when it answered.
    pub version: Option<String>,
    /// The metadata file's CRC from the general file.
    pub crc: Option<u32>,
    /// JSON object: parameter name → metadata (`ParamMeta` in `app/src/lib/px4.ts`).
    pub params: String,
}

/// Parameter metadata already converted this run, by the file's CRC.
fn param_cache() -> &'static Mutex<HashMap<u32, Arc<str>>> {
    static C: OnceLock<Mutex<HashMap<u32, Arc<str>>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

impl Gcs {
    /// Read component `comp`'s general metadata file and find the entry of
    /// metadata type `kind` in it.
    pub(crate) fn metadata_uri(&self, comp: u8, kind: u64) -> Result<MetadataUri, Error> {
        if self.is_replaying() {
            return Err(Error::NotConnected);
        }
        let (sys, _) = self.require_vehicle()?;
        let sub = self.subscribe();
        let mut general = None;
        for id in [397.0f32, 395.0, 397.0] {
            self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
                param1: id,
                target_system: sys,
                target_component: comp,
                ..Default::default()
            }))?;
            general = wait_for(&sub, Duration::from_secs(2), |m| match m {
                MavMessage::COMPONENT_METADATA(c) => {
                    Some((c.uri.to_str().unwrap_or("").to_string(), c.file_crc))
                }
                MavMessage::COMPONENT_INFORMATION(c) => Some((
                    c.general_metadata_uri.to_str().unwrap_or("").to_string(),
                    c.general_metadata_file_crc,
                )),
                _ => None,
            })
            .filter(|(uri, _)| !uri.trim_end_matches('\0').is_empty());
            if general.is_some() {
                break;
            }
        }
        drop(sub);
        let (uri, _) = general.ok_or(Error::Timeout("component metadata"))?;
        let general = self.metadata_read(comp, uri.trim_end_matches('\0'))?;
        let general = crate::camera_def::decode_file(&general)?;
        comp_metadata::metadata_uri(&general, kind).ok_or_else(|| {
            Error::BadFile(format!(
                "no metadata of type {kind} in the component metadata"
            ))
        })
    }

    /// Read a metadata file named by an `mftp://` URI.
    pub(crate) fn metadata_read(&self, comp: u8, uri: &str) -> Result<Vec<u8>, Error> {
        let (on, path) = comp_metadata::ftp_path(uri)
            .ok_or_else(|| Error::BadFile(format!("metadata uri not supported: {uri}")))?;
        let cancel = std::sync::atomic::AtomicBool::new(false);
        match on {
            Some(c) if c != comp => self.ftp_read_component(c, &path, &cancel),
            _ => self.ftp_read(&path, &|_, _| {}, &cancel),
        }
    }

    /// The active vehicle's own parameter metadata (PX4: `parameters.json`
    /// over MAVFTP), so enum lists, ranges and units match its firmware.
    /// Cached by the file's CRC. Errors when the vehicle serves none (ArduPilot,
    /// ACFLY, MSP boards, replay); callers fall back to bundled metadata.
    pub fn vehicle_param_meta(&self) -> Result<VehicleParamMeta, Error> {
        let (_, comp) = self.require_vehicle()?;
        let at = self.metadata_uri(comp, comp_metadata::TYPE_PARAMETER)?;
        let cached = at
            .crc
            .and_then(|c| param_cache().lock().unwrap().get(&c).cloned());
        let params = match cached {
            Some(p) => p,
            None => {
                let bytes = self.metadata_read(comp, &at.uri)?;
                let p: Arc<str> = crate::px4_params::load(&bytes)?.into();
                if let Some(crc) = at.crc {
                    param_cache().lock().unwrap().insert(crc, p.clone());
                }
                p
            }
        };
        Ok(VehicleParamMeta {
            version: self.firmware_version(),
            crc: at.crc,
            params: params.to_string(),
        })
    }

    /// The firmware version from one AUTOPILOT_VERSION request, if it answers.
    fn firmware_version(&self) -> Option<String> {
        let (sys, comp) = self.require_vehicle().ok()?;
        let sub = self.subscribe();
        self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
            param1: 148.0, // AUTOPILOT_VERSION
            target_system: sys,
            target_component: comp,
            ..Default::default()
        }))
        .ok()?;
        wait_for(&sub, Duration::from_millis(1500), |m| match m {
            MavMessage::AUTOPILOT_VERSION(v) => Some(crate::inspector::version_text(v)),
            _ => None,
        })
    }
}
