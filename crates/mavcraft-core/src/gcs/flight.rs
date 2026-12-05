//! Balloon and rocket flight tracking for the active vehicle (see `crate::flight`).

use mavlink::dialects::ardupilotmega::*;

use super::{CoreEvent, Gcs};
use crate::autopilot::Firmware;
use crate::flight::{Fix, FlightKind, FlightView, Settings, Tracker};

impl Gcs {
    /// Feed the flight tracker from a message of the active vehicle's autopilot.
    pub(super) fn flight_on_message(
        &self,
        sysid: u8,
        msg: &MavMessage,
        firmware: Option<Firmware>,
    ) {
        let mut tr = self.inner.flight.lock().unwrap();
        if tr.sysid() != sysid {
            // Another vehicle: its own flight, with the same settings.
            let settings = tr.settings();
            let forecast = tr.forecast().cloned();
            *tr = Tracker::new(sysid, FlightKind::Other);
            tr.set_settings(settings);
            tr.set_forecast(forecast);
        }
        match msg {
            MavMessage::HEARTBEAT(h) => {
                let kind = FlightKind::from_mav_type(h.mavtype as u32);
                if kind != tr.kind() {
                    tr.set_kind(kind);
                }
            }
            MavMessage::HOME_POSITION(h) => tr.set_home_alt(h.altitude as f64 / 1000.0),
            MavMessage::GLOBAL_POSITION_INT(p) => {
                if let Some(fix) =
                    Fix::from_global_position(p.time_boot_ms, p.lat, p.lon, p.alt, p.vx, p.vy, p.vz)
                {
                    let before = tr.view_events_len();
                    tr.on_fix(fix);
                    let new: Vec<_> = tr.events()[before..].to_vec();
                    drop(tr);
                    for event in new {
                        self.emit(CoreEvent::FlightEvent { sysid, event });
                    }
                }
            }
            // mG.
            MavMessage::SCALED_IMU(m) => tr.on_accel(norm(m.xacc, m.yacc, m.zacc) / 1000.0),
            MavMessage::SCALED_IMU2(m) => tr.on_accel(norm(m.xacc, m.yacc, m.zacc) / 1000.0),
            // ArduPilot sends RAW_IMU in mG too; other senders use raw counts.
            MavMessage::RAW_IMU(m) if firmware == Some(Firmware::ArduPilot) => {
                tr.on_accel(norm(m.xacc, m.yacc, m.zacc) / 1000.0)
            }
            MavMessage::HIGHRES_IMU(m) => {
                let a =
                    ((m.xacc as f64).powi(2) + (m.yacc as f64).powi(2) + (m.zacc as f64).powi(2))
                        .sqrt();
                tr.on_accel(a / 9.806_65)
            }
            _ => {}
        }
    }

    /// The active vehicle's flight: phase, events, statistics and landing prediction.
    pub fn flight(&self) -> FlightView {
        self.inner.flight.lock().unwrap().view()
    }

    pub fn set_flight_settings(&self, s: Settings) {
        self.inner.flight.lock().unwrap().set_settings(s);
    }

    /// Ask a Tawhiri service (`base`, e.g. `forecast::SONDEHUB_TAWHIRI`) for
    /// the flight's forecast, and use its winds for the prediction. Blocks.
    pub fn flight_forecast(
        &self,
        base: &str,
        req: &crate::forecast::Request,
        user_agent: &str,
    ) -> Result<crate::forecast::Forecast, crate::Error> {
        let f = crate::forecast::fetch(base, req, user_agent)?;
        self.inner
            .flight
            .lock()
            .unwrap()
            .set_forecast(Some(f.clone()));
        Ok(f)
    }

    pub fn flight_clear_forecast(&self) {
        self.inner.flight.lock().unwrap().set_forecast(None);
    }

    /// Forget the flight so far (a new launch with the same vehicle).
    pub fn flight_reset(&self) {
        self.inner.flight.lock().unwrap().reset();
    }
}

fn norm(x: i16, y: i16, z: i16) -> f64 {
    ((x as f64).powi(2) + (y as f64).powi(2) + (z as f64).powi(2)).sqrt()
}
