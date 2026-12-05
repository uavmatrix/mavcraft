//! A uAvionix UCP style ADS-B transponder behind the autopilot: takes
//! `UAVIONIX_ADSB_OUT_CONTROL` and reports `UAVIONIX_ADSB_OUT_STATUS` once a
//! second, the way ArduPilot forwards a UCP transponder's status.

use mavlink::dialects::ardupilotmega::*;

/// How long the transponder holds IDENT after the button.
const IDENT_S: f32 = 18.0;

pub struct Transponder {
    pub squawk: u16,
    /// UAVIONIX_ADSB_OUT_STATUS_STATE mode bits (A 16, C 32, S 64, ES 128).
    pub modes: u8,
    pub emergency: u8,
    pub flight_id: [u8; 8],
    ident_until: Option<f32>,
    /// Control messages received.
    pub controls: u32,
}

impl Default for Transponder {
    fn default() -> Self {
        let mut flight_id = [0u8; 8];
        flight_id[..5].copy_from_slice(b"OXSIM");
        Self {
            // A UCP transponder starts on 1200 in standby.
            squawk: 1200,
            modes: 0,
            emergency: 0,
            flight_id,
            ident_until: None,
            controls: 0,
        }
    }
}

impl Transponder {
    pub fn control(&mut self, c: &UAVIONIX_ADSB_OUT_CONTROL_DATA, clock: f32) {
        self.controls += 1;
        self.squawk = c.squawk;
        self.modes = c.state.bits() & 0xf0;
        self.emergency = c.emergencyStatus as u8;
        let id: [u8; 8] = c.flight_id.into();
        if id[0] != 0 {
            self.flight_id = id;
        }
        if c.state.bits() & 8 != 0 {
            self.ident_until = Some(clock + IDENT_S);
        }
    }

    pub fn status(&self, clock: f32, on_ground: bool) -> MavMessage {
        let mut state = self.modes;
        if on_ground {
            state |= 1;
        }
        if self.ident_until.is_some_and(|t| clock < t) {
            state |= 8;
        }
        MavMessage::UAVIONIX_ADSB_OUT_STATUS(UAVIONIX_ADSB_OUT_STATUS_DATA {
            squawk: self.squawk,
            state: UavionixAdsbOutStatusState::from_bits_retain(state),
            // A real one packs NIC and NACp into this byte; the generated
            // enum only takes one of them, so the sim reports NACp 10.
            NIC_NACp: UavionixAdsbOutStatusNicNacp::UAVIONIX_ADSB_NACP_EPU_10_M,
            boardTemp: 41,
            fault: UavionixAdsbOutStatusFault::empty(),
            flight_id: self.flight_id.into(),
        })
    }
}
