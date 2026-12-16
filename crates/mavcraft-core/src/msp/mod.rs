//! iNav and Betaflight flight controllers over MSP (MultiWii Serial Protocol).
//!
//! These boards don't speak MAVLink to a ground station; their configurators
//! poll them with MSP requests. MavCraft does the same in a bridge thread
//! ([`bridge`]) and hands the rest of the app MAVLink, the way a vehicle on a
//! UDP link would: a HEARTBEAT with the board's mode and armed state,
//! ATTITUDE, GLOBAL_POSITION_INT, GPS_RAW_INT, VFR_HUD, SYS_STATUS,
//! RC_CHANNELS and so on. So the HUD, the map, gadgets, warnings and tlog
//! recording work unchanged.
//!
//! The bridge identifies itself with an AUTOPILOT_VERSION whose
//! `flight_custom_version` holds the board's MSP_FC_VARIANT ("INAV" or
//! "BTFL"), which the vehicle state turns into [`Firmware::Inav`] or
//! [`Firmware::Betaflight`] (see `state.rs`). Every command MavCraft would
//! send is refused (COMMAND_ACK UNSUPPORTED): iNav and Betaflight take modes
//! and arming from the transmitter's switches only.
//!
//! iNav boards hold waypoint missions: the bridge answers the MAVLink
//! mission protocol for the flight plan and converts it to and from iNav
//! waypoints ([`mission`]), so Plan reads and writes them as for any
//! vehicle. Betaflight has no missions.
//!
//! MSP is request/response, so telemetry is only as fast as the link
//! answers: USB (and TCP to a SITL) manage the full rate, a telemetry radio
//! much less.
//!
//! [`Firmware::Inav`]: crate::autopilot::Firmware::Inav
//! [`Firmware::Betaflight`]: crate::autopilot::Firmware::Betaflight

pub mod bridge;
pub mod calibration;
pub mod codec;
pub mod decode;
pub mod firmware;
pub mod mission;
pub mod mixer;
pub mod modes;
pub mod motors;
pub mod osd;
pub(crate) mod port;
pub mod ports;
pub mod servos;
pub mod settings;
pub mod setup;
pub mod tuning;

use serde::{Deserialize, Serialize};

pub use bridge::Guard;
pub use decode::Variant;

/// Where the MSP board is.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "via", rename_all = "lowercase")]
pub enum Transport {
    /// USB (the board's virtual COM port; baud is ignored there) or a UART
    /// through a USB-serial adapter or telemetry radio.
    Serial { port: String, baud: u32 },
    /// TCP: iNav SITL (UART1 on 5760) and Betaflight SITL (UART1 on 5761),
    /// or a serial-to-TCP bridge such as an ESP8266.
    Tcp { host: String, port: u16 },
}

impl Transport {
    pub fn describe(&self) -> String {
        match self {
            Transport::Serial { port, baud } => format!("serial:{port}:{baud}"),
            Transport::Tcp { host, port } => format!("tcp:{host}:{port}"),
        }
    }
}
