//! A WiFi telemetry module (MavESP8266) on its own component (240), the way
//! the firmware behaves: its settings are parameters whose 32 bits are the
//! value (text four characters at a time), PARAM_SET changes the running
//! value only, MAV_CMD_PREFLIGHT_STORAGE loads (0), saves (1) or resets to
//! defaults (2), and MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN with param2 = 1
//! restarts it: it goes quiet for a moment and comes back with what was saved.
//! It reports RADIO_STATUS once a second.
//!
//! Off by default; `Sim::add_wifi_bridge` turns it on.

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;

/// MAV_COMP_ID_UDP_BRIDGE.
pub const COMPID: u8 = 240;
/// Seconds it stays quiet while restarting.
const RESTART: f32 = 2.0;

const U32: MavParamType = MavParamType::MAV_PARAM_TYPE_UINT32;
const U16: MavParamType = MavParamType::MAV_PARAM_TYPE_UINT16;
const I8: MavParamType = MavParamType::MAV_PARAM_TYPE_INT8;

/// (name, type, read only), in the firmware's order.
const TABLE: [(&str, MavParamType, bool); 27] = [
    ("SW_VER", U32, true),
    ("DEBUG_ENABLED", I8, false),
    ("WIFI_MODE", I8, false),
    ("WIFI_CHANNEL", U32, false),
    ("WIFI_UDP_HPORT", U16, false),
    ("WIFI_UDP_CPORT", U16, false),
    ("WIFI_IPADDRESS", U32, true),
    ("WIFI_SSID1", U32, false),
    ("WIFI_SSID2", U32, false),
    ("WIFI_SSID3", U32, false),
    ("WIFI_SSID4", U32, false),
    ("WIFI_PASSWORD1", U32, false),
    ("WIFI_PASSWORD2", U32, false),
    ("WIFI_PASSWORD3", U32, false),
    ("WIFI_PASSWORD4", U32, false),
    ("WIFI_SSIDSTA1", U32, false),
    ("WIFI_SSIDSTA2", U32, false),
    ("WIFI_SSIDSTA3", U32, false),
    ("WIFI_SSIDSTA4", U32, false),
    ("WIFI_PWDSTA1", U32, false),
    ("WIFI_PWDSTA2", U32, false),
    ("WIFI_PWDSTA3", U32, false),
    ("WIFI_PWDSTA4", U32, false),
    ("WIFI_IPSTA", U32, false),
    ("WIFI_GATEWAYSTA", U32, false),
    ("WIFI_SUBNET_STA", U32, false),
    ("UART_BAUDRATE", U32, false),
];

fn word(s: &str, i: usize) -> u32 {
    let b = s.as_bytes();
    u32::from_le_bytes([0, 1, 2, 3].map(|k| b.get(i * 4 + k).copied().unwrap_or(0)))
}

fn defaults() -> Vec<u32> {
    let mut v = vec![0u32; TABLE.len()];
    let set = |v: &mut Vec<u32>, n: &str, x: u32| {
        let i = TABLE.iter().position(|t| t.0 == n).unwrap();
        v[i] = x;
    };
    set(&mut v, "SW_VER", (1 << 24) | (2 << 16) | 2);
    set(&mut v, "WIFI_CHANNEL", 11);
    set(&mut v, "WIFI_UDP_HPORT", 14550);
    set(&mut v, "WIFI_UDP_CPORT", 14555);
    set(
        &mut v,
        "WIFI_IPADDRESS",
        u32::from_le_bytes([192, 168, 4, 1]),
    );
    set(&mut v, "UART_BAUDRATE", 921_600);
    for (prefix, text) in [
        ("WIFI_SSID", "PixRacer"),
        ("WIFI_PASSWORD", "pixracer"),
        ("WIFI_SSIDSTA", "PixRacer"),
        ("WIFI_PWDSTA", "pixracer"),
    ] {
        for i in 0..4 {
            set(&mut v, &format!("{prefix}{}", i + 1), word(text, i));
        }
    }
    v
}

fn mask(t: MavParamType) -> u32 {
    match t {
        I8 => 0xff,
        U16 => 0xffff,
        _ => u32::MAX,
    }
}

pub struct SimBridge {
    /// Running values.
    values: Vec<u32>,
    /// What survives a restart.
    saved: Vec<u32>,
    /// Quiet until this many seconds from now (restarting).
    quiet: f32,
    since_status: f32,
    pub restarts: u32,
}

impl SimBridge {
    pub fn new() -> Self {
        let d = defaults();
        Self {
            values: d.clone(),
            saved: d,
            quiet: 0.0,
            since_status: 0.0,
            restarts: 0,
        }
    }

    /// A value as the module has it now (running, not saved).
    pub fn value(&self, name: &str) -> Option<u32> {
        let i = TABLE.iter().position(|t| t.0 == name)?;
        Some(self.values[i])
    }

    /// A value as saved (what it comes back with after a restart).
    pub fn saved(&self, name: &str) -> Option<u32> {
        let i = TABLE.iter().position(|t| t.0 == name)?;
        Some(self.saved[i])
    }

    fn param(&self, i: usize) -> MavMessage {
        let (name, ty, _) = TABLE[i];
        MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
            param_value: f32::from_bits(self.values[i] & mask(ty)),
            param_count: TABLE.len() as u16,
            param_index: i as u16,
            param_id: name.into(),
            param_type: ty,
        })
    }

    pub fn tick(&mut self, dt: f32) -> Vec<MavMessage> {
        if self.quiet > 0.0 {
            self.quiet -= dt;
            return vec![];
        }
        self.since_status += dt;
        if self.since_status < 1.0 {
            return vec![];
        }
        self.since_status = 0.0;
        vec![MavMessage::RADIO_STATUS(RADIO_STATUS_DATA {
            txbuf: 100,
            remnoise: 0,
            rxerrors: 0,
            ..Default::default()
        })]
    }

    /// Messages addressed to component 240 (or broadcast parameter lists).
    pub fn handle(&mut self, msg: &MavMessage) -> Vec<MavMessage> {
        if self.quiet > 0.0 {
            return vec![];
        }
        match msg {
            MavMessage::PARAM_REQUEST_LIST(_) => (0..TABLE.len()).map(|i| self.param(i)).collect(),
            MavMessage::PARAM_REQUEST_READ(r) => {
                let name = id(&r.param_id[..]);
                let i = if r.param_index >= 0 {
                    Some(r.param_index as usize).filter(|&i| i < TABLE.len())
                } else {
                    TABLE.iter().position(|t| t.0 == name)
                };
                i.map(|i| vec![self.param(i)]).unwrap_or_default()
            }
            MavMessage::PARAM_SET(p) => {
                let name = id(&p.param_id[..]);
                let Some(i) = TABLE.iter().position(|t| t.0 == name) else {
                    return vec![];
                };
                let (_, ty, ro) = TABLE[i];
                if !ro {
                    self.values[i] = p.param_value.to_bits() & mask(ty);
                }
                vec![self.param(i)]
            }
            MavMessage::COMMAND_LONG(c) => {
                let mut result = MavResult::MAV_RESULT_UNSUPPORTED;
                let mut restart = false;
                match c.command {
                    MavCmd::MAV_CMD_PREFLIGHT_STORAGE => match c.param1 as u8 {
                        0 => {
                            self.values = self.saved.clone();
                            result = MavResult::MAV_RESULT_ACCEPTED;
                        }
                        1 => {
                            self.saved = self.values.clone();
                            result = MavResult::MAV_RESULT_ACCEPTED;
                        }
                        2 => {
                            self.values = defaults();
                            result = MavResult::MAV_RESULT_ACCEPTED;
                        }
                        _ => {}
                    },
                    MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN if c.param2 as u8 == 1 => {
                        result = MavResult::MAV_RESULT_ACCEPTED;
                        restart = true;
                    }
                    _ => {}
                }
                let out = vec![MavMessage::COMMAND_ACK(COMMAND_ACK_DATA {
                    command: c.command,
                    result,
                    ..Default::default()
                })];
                if restart {
                    self.values = self.saved.clone();
                    self.quiet = RESTART;
                    self.restarts += 1;
                }
                out
            }
            _ => vec![],
        }
    }
}

impl Default for SimBridge {
    fn default() -> Self {
        Self::new()
    }
}

fn id(raw: &[u8]) -> String {
    raw.iter()
        .take_while(|&&b| b != 0)
        .map(|&b| b as char)
        .collect()
}

pub fn hdr(sysid: u8) -> MavHeader {
    MavHeader {
        system_id: sysid as _,
        component_id: COMPID,
        sequence: 0,
    }
}
