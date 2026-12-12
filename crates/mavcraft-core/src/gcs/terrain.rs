//! Terrain for the vehicles: answer their `TERRAIN_REQUEST`s from the
//! elevation source, keep their `TERRAIN_REPORT`s, and ask them to load the
//! ground under a terrain mission (`TERRAIN_CHECK`).

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;

use super::{Gcs, LinkRef};
use crate::autopilot::Firmware;
use crate::mission::MissionItem;
use crate::terrain::{is_terrain_frame, Source, Status};
use crate::Error;

/// TERRAIN_CHECKs sent after a mission upload: enough to cover a long
/// mission without flooding a slow radio.
const MAX_CHECKS: usize = 48;

impl Gcs {
    /// Called for every live message, from any vehicle on any link.
    pub(crate) fn terrain_on_message(&self, hdr: &MavHeader, msg: &MavMessage, src: &LinkRef) {
        match msg {
            MavMessage::TERRAIN_REQUEST(r) if !self.is_replaying() => {
                self.inner.terrain.request(
                    src.id,
                    src.conn.clone(),
                    hdr.system_id as u8,
                    r.clone(),
                    self.inner.tap.clone(),
                );
            }
            MavMessage::TERRAIN_REPORT(r) => self.inner.terrain.report(hdr.system_id as u8, r),
            // Read at connect and after every write, so a change made here
            // (or by another GCS) takes effect at once, no reboot. Only from
            // the tracked vehicle's autopilot on a link it uses: another
            // system reusing its id must not turn its terrain off.
            MavMessage::PARAM_VALUE(p)
                if crate::params::id_str(&p.param_id) == "TERRAIN_ENABLE"
                    && self.is_vehicle_autopilot(hdr, src) =>
            {
                self.inner
                    .terrain
                    .vehicle_enabled(hdr.system_id as u8, p.param_value != 0.0);
            }
            _ => {}
        }
    }

    /// The message comes from the autopilot of a tracked vehicle, over a
    /// link that vehicle uses.
    fn is_vehicle_autopilot(&self, hdr: &MavHeader, src: &LinkRef) -> bool {
        let fleet = self.inner.fleet.lock().unwrap();
        fleet
            .vehicles
            .get(&(hdr.system_id as u8))
            .is_some_and(|e| e.compid == hdr.component_id && e.heard_on(src.id))
    }

    /// Answer the vehicles' terrain requests from `source`, or stop with
    /// `None` (they then need terrain files on their SD card).
    pub fn set_terrain_source(&self, source: Option<Source>) {
        self.inner.terrain.set_source(source);
    }

    pub fn terrain_status(&self) -> Status {
        self.inner.terrain.status()
    }

    /// Ask the active vehicle to load the terrain at a place and report it.
    pub fn terrain_check(&self, lat: f64, lon: f64) -> Result<(), Error> {
        self.require_vehicle()?;
        let (lat, lon) = ((lat * 1e7).round() as i32, (lon * 1e7).round() as i32);
        self.inner.terrain.checking(lat, lon);
        self.send(&MavMessage::TERRAIN_CHECK(TERRAIN_CHECK_DATA { lat, lon }))
    }

    /// After a mission upload: have an ArduPilot vehicle load the ground
    /// under its terrain-relative items now, rather than in flight.
    pub(crate) fn terrain_preload(&self, items: &[MissionItem]) {
        if self.firmware() != Firmware::ArduPilot {
            return;
        }
        self.inner.terrain.clear_checks();
        for it in items
            .iter()
            .filter(|it| is_terrain_frame(it.frame) && (it.x != 0.0 || it.y != 0.0))
            .take(MAX_CHECKS)
        {
            if self.terrain_check(it.x, it.y).is_err() {
                return;
            }
        }
    }
}
