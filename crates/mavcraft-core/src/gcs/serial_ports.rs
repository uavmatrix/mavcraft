//! Which of the vehicle's serial ports carries this link (see
//! [`crate::serial_ports`]).

use std::collections::HashMap;
use std::time::Duration;

use mavlink::dialects::ardupilotmega::*;

use super::{wait_for, Gcs};
use crate::autopilot::Firmware;
use crate::params;
use crate::serial_ports::{self as sp, GcsPorts};
use crate::Error;

impl Gcs {
    /// Find the ArduPilot serial ports this link runs through. Reads the
    /// MAVLink channels' stream rates fresh from the vehicle (Copter keeps a
    /// GCS's rates in RAM only, so the downloaded list can be stale).
    pub fn gcs_serial_ports(&self) -> Result<GcsPorts, Error> {
        self.require_vehicle()?;
        if self.firmware() != Firmware::ArduPilot {
            return Err(Error::NotForVehicle("serial port setup".into()));
        }
        let protocols: Vec<(u8, f64)> = (0..sp::MAX_PORTS)
            .filter_map(|n| self.param(&format!("SERIAL{n}_PROTOCOL")).map(|v| (n, v)))
            .collect();
        let channels = sp::mavlink_channels(&protocols);
        let matched = self.probe_channel(channels.len() as u8);

        let over_usb = self.vehicle_link().is_some_and(|u| {
            crate::link::LinkConfig::parse(&u)
                .ok()
                .is_some_and(|l| matches!(l, crate::link::LinkConfig::Serial { port, .. } if crate::link::is_autopilot_usb(&port)))
        });
        let (ports, found) = sp::decide(&channels, &matched, over_usb);
        let board = self.board_info().ok();
        Ok(GcsPorts {
            ports,
            found,
            channels,
            board_id: board.as_ref().map(|b| b.board_id),
            board_name: board.and_then(|b| b.board_name),
        })
    }

    /// The MAVLink channels this link arrives on: set the probe stream's rate
    /// to a value no channel has, see which channel took it, put it back.
    fn probe_channel(&self, channels: u8) -> Vec<u8> {
        let Ok((sys, comp)) = self.require_vehicle() else {
            return vec![];
        };
        let names: Vec<String> = (0..channels)
            .filter_map(|c| sp::stream_param(c, sp::PROBE_STREAM))
            .collect();
        let read = |m: &HashMap<String, f64>| -> Vec<Option<f64>> {
            names.iter().map(|n| m.get(n).copied()).collect()
        };
        let before = read(&self.read_params_now(&names));
        let rate = sp::probe_rate(&before);
        let ask = |rate: u16| {
            let _ = self.send(&MavMessage::REQUEST_DATA_STREAM(REQUEST_DATA_STREAM_DATA {
                req_message_rate: rate,
                target_system: sys,
                target_component: comp,
                req_stream_id: sp::PROBE_STREAM,
                start_stop: u8::from(rate > 0),
            }));
        };
        ask(rate);
        let after = read(&self.read_params_now(&names));
        let ours = sp::probed(&before, &after, rate);
        // Put the rate back (0 when it couldn't be read).
        let old = ours
            .first()
            .and_then(|c| before.get(*c as usize).copied().flatten())
            .unwrap_or(0.0);
        ask(old.round().clamp(0.0, 1000.0) as u16);
        ours
    }

    /// Read parameters from the vehicle now (PARAM_REQUEST_READ), by either
    /// ArduPilot release's name. Returns the ones that answered, under the
    /// names asked for and in their units. The parameter store takes the
    /// answers too.
    pub fn read_params_now(&self, names: &[String]) -> HashMap<String, f64> {
        let mut out = HashMap::new();
        let Ok((sys, comp)) = self.require_vehicle() else {
            return out;
        };
        // Asked name -> (name on the vehicle, conversion back).
        let real: Vec<(String, String, Option<crate::param_names::Alias>)> = {
            let s = self.inner.params.lock().unwrap();
            names
                .iter()
                .filter_map(|n| s.resolve(n).map(|(p, a)| (n.clone(), p.name.clone(), a)))
                .collect()
        };
        let fw = self.firmware();
        for _ in 0..2 {
            let left: Vec<_> = real.iter().filter(|(n, ..)| !out.contains_key(n)).collect();
            if left.is_empty() {
                break;
            }
            let sub = self.subscribe();
            for (_, name, _) in &left {
                let _ = self.send(&MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
                    param_index: -1,
                    target_system: sys,
                    target_component: comp,
                    param_id: name.as_str().into(),
                }));
            }
            let mut got: HashMap<String, f64> = HashMap::new();
            let want = left.len();
            let _ = wait_for(&sub, Duration::from_millis(1500), |m| {
                if let MavMessage::PARAM_VALUE(p) = m {
                    let id = params::id_str(&p.param_id);
                    if left.iter().any(|(_, n, _)| *n == id) {
                        got.insert(id, params::decode(fw, p.param_type as u8, p.param_value));
                    }
                }
                (got.len() >= want).then_some(())
            });
            for (asked, name, alias) in &left {
                if let Some(v) = got.get(name) {
                    out.insert(
                        asked.clone(),
                        alias.map_or(*v, |a| a.from_partner.apply(*v)),
                    );
                }
            }
        }
        out
    }
}
