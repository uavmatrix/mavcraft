//! RTK corrections on the links: start and stop the source, and send its
//! `GPS_RTCM_DATA` to every vehicle.

use std::sync::Arc;

use mavlink::dialects::ardupilotmega::MavMessage;

use super::Gcs;
use crate::rtk::{Inject, Position, Runner, Source, Status};

impl Gcs {
    /// Start sending corrections from `source` to every vehicle, or stop
    /// with `None`. Replaces a running source. `agent` names the app to the
    /// caster (`MavCraft/0.4`).
    pub fn rtk(&self, source: Option<Source>, agent: &str) {
        let mut slot = self.inner.rtk.lock().unwrap();
        // Stop the old source first (joins its thread) so it can't overwrite the status.
        slot.take();
        *self.inner.rtk_live.lock().unwrap() = Default::default();
        let Some(source) = source else {
            return;
        };
        let weak = Arc::downgrade(&self.inner);
        let inject: Inject = Arc::new(move |msgs: &[MavMessage]| {
            weak.upgrade()
                .map(|inner| {
                    Gcs {
                        inner,
                        expect: None,
                    }
                    .rtk_send(msgs)
                })
                .unwrap_or(0)
        });
        let weak = Arc::downgrade(&self.inner);
        let position: Position = Arc::new(move || {
            weak.upgrade().and_then(|inner| {
                Gcs {
                    inner,
                    expect: None,
                }
                .rover_position()
            })
        });
        *slot = Some(Runner::start(
            source,
            agent.to_string(),
            self.inner.rtk_live.clone(),
            inject,
            position,
        ));
    }

    pub fn rtk_status(&self) -> Status {
        self.inner.rtk_live.lock().unwrap().snapshot()
    }

    /// Send to every open link: `GPS_RTCM_DATA` has no target, so each
    /// vehicle on a link takes it. Returns the links it went out on. Not
    /// while replaying a log.
    pub(crate) fn rtk_send(&self, msgs: &[MavMessage]) -> u32 {
        if self.is_replaying() {
            return 0;
        }
        let mut conns = Vec::new();
        if let Some(c) = self
            .inner
            .link
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|l| l.conn.clone())
        {
            conns.push(c);
        }
        conns.extend(
            self.inner
                .extra_links
                .lock()
                .unwrap()
                .iter()
                .filter_map(|l| l.conn.clone()),
        );
        let mut n = 0;
        for c in &conns {
            if msgs.iter().all(|m| self.tx(c, m).is_ok()) {
                n += 1;
            }
        }
        n
    }

    /// Where the rover is, for a network mountpoint: the active vehicle,
    /// else any vehicle with a position.
    fn rover_position(&self) -> Option<(f64, f64, f32, u8)> {
        {
            let t = &self.inner.state.lock().unwrap().telemetry;
            if t.has_position {
                return Some((t.lat, t.lon, t.alt_msl, t.gps_sats));
            }
        }
        let f = self.inner.fleet.lock().unwrap();
        f.vehicles.values().find_map(|e| {
            let t = &e.state.telemetry;
            t.has_position
                .then_some((t.lat, t.lon, t.alt_msl, t.gps_sats))
        })
    }
}
