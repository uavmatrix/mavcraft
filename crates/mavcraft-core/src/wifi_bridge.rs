//! WiFi telemetry modules on the vehicle: ESP8266 (and ESP32) boards running
//! the MavESP8266 firmware, which bridge the flight controller's serial port
//! to MAVLink over UDP on their own WiFi network, and DroneBridge for ESP32.
//!
//! MavESP8266 answers as its own component, `MAV_COMP_ID_UDP_BRIDGE` (240),
//! with the vehicle's system id. Its settings are parameters whose 32 bits
//! are the value itself, not a float: a WiFi name or password is four
//! parameters of four characters each, and an IP address is its four octets,
//! first octet in the lowest byte. `PARAM_SET` changes the running value
//! only; `MAV_CMD_PREFLIGHT_STORAGE` (1 = save, 2 = defaults) keeps it, and it
//! takes effect after `MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN` with param2 = 1.
//! In client mode the module tries the network for a minute and then falls
//! back to its own access point.
//!
//! DroneBridge for ESP32 talks as `MAV_COMP_ID_TELEMETRY_RADIO` (68). Its WiFi
//! name and password are text, which it doesn't take over MAVLink, so the
//! page shows what it reports and points to its own web page.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;
use serde::{Deserialize, Serialize};

use crate::gcs::Gcs;
use crate::params;
use crate::Error;

/// MAV_COMP_ID_UDP_BRIDGE: MavESP8266.
pub const COMPID_MAVESP: u8 = 240;
/// MAV_COMP_ID_TELEMETRY_RADIO: DroneBridge for ESP32 (and SiK radios, which
/// report with their own system id 51 and are not taken for a bridge).
pub const COMPID_DRONEBRIDGE: u8 = 68;

/// Longest WiFi name or password the module keeps: 16 bytes, and the module
/// reads them as C strings, so one byte stays free for the end.
pub const MAX_TEXT: usize = 15;
/// WPA2 needs a password of at least 8 characters (or none: an open network).
pub const MIN_PASSWORD: usize = 8;
/// Baud rates offered for the module's serial port (Mission Planner's list).
pub const BAUDS: [u32; 9] = [
    1200, 2400, 4800, 9600, 19200, 38400, 57600, 115_200, 921_600,
];
/// WiFi channels offered (Mission Planner's list, allowed everywhere).
pub const CHANNELS: std::ops::RangeInclusive<u8> = 1..=11;
/// After this long without a word from the module it is taken as gone.
const GONE: Duration = Duration::from_secs(15);

/// Which firmware the WiFi module runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeKind {
    MavEsp,
    DroneBridge,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WifiMode {
    /// The module makes its own network (access point).
    Ap,
    /// The module joins an existing network (station).
    Client,
}

/// The settings the page edits. IP addresses are dotted text; all three
/// empty means the network hands one out (DHCP).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WifiSettings {
    pub mode: WifiMode,
    pub ap_ssid: String,
    pub ap_password: String,
    pub channel: u8,
    pub baud: u32,
    pub sta_ssid: String,
    pub sta_password: String,
    pub sta_ip: String,
    pub sta_gateway: String,
    pub sta_subnet: String,
}

/// What DroneBridge reports of itself (numbers only).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct DroneBridgeInfo {
    /// SYS_ESP32_MODE: 1 access point, 2 client, 3 long range AP, 4 ESP-NOW
    /// air, 5 ESP-NOW ground, 6 Bluetooth.
    pub mode: Option<u8>,
    pub channel: Option<u8>,
    pub baud: Option<i32>,
}

/// The active vehicle's WiFi module, for the Setup page.
#[derive(Debug, Clone, Default, Serialize)]
pub struct WifiBridgeView {
    pub sysid: u8,
    /// None: no module heard from on this vehicle.
    pub kind: Option<BridgeKind>,
    /// ms since the module was last heard.
    pub heard_ms: Option<u64>,
    /// Every setting was read.
    pub loaded: bool,
    pub settings: Option<WifiSettings>,
    /// The module's own address now (read only).
    pub ip: Option<String>,
    pub version: Option<String>,
    /// UDP port the module sends to (the GCS's) and listens on.
    pub gcs_port: Option<u16>,
    pub local_port: Option<u16>,
    /// RADIO_STATUS: percent of messages lost from the vehicle (serial) and
    /// from the ground station (UDP).
    pub lost_vehicle_pct: Option<u8>,
    pub lost_gcs_pct: Option<u8>,
    /// Saved and told to restart; cleared when it is heard again.
    pub restarting: bool,
    pub dronebridge: Option<DroneBridgeInfo>,
}

/// What a write did.
#[derive(Debug, Clone, Serialize)]
pub struct WifiWriteResult {
    /// Parameters written (those that changed).
    pub written: Vec<String>,
    pub restarted: bool,
}

// ------------------------------------------------------------------ encoding

/// Four characters of `s` from `word` * 4, as the module packs them.
pub fn text_word(s: &str, word: usize) -> u32 {
    let b = s.as_bytes();
    let mut w = [0u8; 4];
    for (i, d) in w.iter_mut().enumerate() {
        *d = b.get(word * 4 + i).copied().unwrap_or(0);
    }
    u32::from_le_bytes(w)
}

/// Text from four words, cut at the first zero byte.
pub fn text_from_words(words: [u32; 4]) -> String {
    let bytes: Vec<u8> = words
        .iter()
        .flat_map(|w| w.to_le_bytes())
        .take_while(|&b| b != 0)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// An address as the module keeps it (first octet in the lowest byte).
pub fn ip_word(ip: Ipv4Addr) -> u32 {
    u32::from_le_bytes(ip.octets())
}

pub fn ip_from_word(w: u32) -> Ipv4Addr {
    Ipv4Addr::from(w.to_le_bytes())
}

/// "1.2.3" from SW_VER (major in the top byte, minor, then a 16-bit build).
pub fn version_text(v: u32) -> String {
    format!("{}.{}.{}", (v >> 24) & 0xff, (v >> 16) & 0xff, v & 0xffff)
}

fn parse_ip(s: &str) -> Option<Option<Ipv4Addr>> {
    let s = s.trim();
    if s.is_empty() {
        return Some(None);
    }
    s.parse().ok().map(Some)
}

/// Why these settings can't be written, if they can't. Keys are stable so
/// the UI can translate them. A channel or baud rate outside the offered
/// lists is accepted when it is what the module already has (`old`).
pub fn check(s: &WifiSettings, old: Option<&WifiSettings>) -> Result<(), String> {
    let text_ok = |t: &str| t.len() <= MAX_TEXT && t.bytes().all(|b| (0x20..0x7f).contains(&b));
    let pass_ok = |p: &str| p.is_empty() || (p.len() >= MIN_PASSWORD && text_ok(p));
    if s.ap_ssid.trim().is_empty() || !text_ok(&s.ap_ssid) {
        return Err("ap_ssid".into());
    }
    if !pass_ok(&s.ap_password) {
        return Err("ap_password".into());
    }
    if !CHANNELS.contains(&s.channel) && old.map(|o| o.channel) != Some(s.channel) {
        return Err("channel".into());
    }
    if !BAUDS.contains(&s.baud) && old.map(|o| o.baud) != Some(s.baud) {
        return Err("baud".into());
    }
    if s.mode == WifiMode::Client {
        if s.sta_ssid.trim().is_empty() || !text_ok(&s.sta_ssid) {
            return Err("sta_ssid".into());
        }
        if !pass_ok(&s.sta_password) {
            return Err("sta_password".into());
        }
    } else if !text_ok(&s.sta_ssid) || !(s.sta_password.is_empty() || text_ok(&s.sta_password)) {
        // Kept for later, but still has to fit.
        return Err("sta_ssid".into());
    }
    let ips = [&s.sta_ip, &s.sta_gateway, &s.sta_subnet].map(|a| parse_ip(a));
    if ips.iter().any(|a| a.is_none()) {
        return Err("ip".into());
    }
    // A fixed address needs all three (the firmware sets them together).
    let set = ips.iter().filter(|a| matches!(a, Some(Some(_)))).count();
    if set != 0 && set != 3 {
        return Err("ip_partial".into());
    }
    Ok(())
}

/// The module's parameters for these settings: (name, 32 bits, MAV_PARAM_TYPE).
/// `subnet` is the name this module uses for the subnet mask.
pub fn to_params(s: &WifiSettings, subnet: &str) -> Vec<(String, u32, u8)> {
    const U32: u8 = MavParamType::MAV_PARAM_TYPE_UINT32 as u8;
    const I8: u8 = MavParamType::MAV_PARAM_TYPE_INT8 as u8;
    let mut out = vec![
        (
            "WIFI_MODE".to_string(),
            u32::from(s.mode == WifiMode::Client),
            I8,
        ),
        ("WIFI_CHANNEL".into(), u32::from(s.channel), U32),
        ("UART_BAUDRATE".into(), s.baud, U32),
    ];
    for (prefix, text) in [
        ("WIFI_SSID", &s.ap_ssid),
        ("WIFI_PASSWORD", &s.ap_password),
        ("WIFI_SSIDSTA", &s.sta_ssid),
        ("WIFI_PWDSTA", &s.sta_password),
    ] {
        for w in 0..4 {
            out.push((format!("{prefix}{}", w + 1), text_word(text, w), U32));
        }
    }
    let ip = |a: &str| parse_ip(a).flatten().map(ip_word).unwrap_or(0);
    out.push(("WIFI_IPSTA".into(), ip(&s.sta_ip), U32));
    out.push(("WIFI_GATEWAYSTA".into(), ip(&s.sta_gateway), U32));
    out.push((subnet.into(), ip(&s.sta_subnet), U32));
    out
}

/// The subnet parameter's two spellings (firmware vs its documentation).
const SUBNET_NAMES: [&str; 2] = ["WIFI_SUBNET_STA", "WIFI_SUBNETSTA"];

/// Settings from the module's parameters, once all are known.
pub fn from_params(p: &HashMap<String, u32>) -> Option<WifiSettings> {
    let g = |n: &str| p.get(n).copied();
    let text = |prefix: &str| -> Option<String> {
        let mut w = [0u32; 4];
        for (i, d) in w.iter_mut().enumerate() {
            *d = g(&format!("{prefix}{}", i + 1))?;
        }
        Some(text_from_words(w))
    };
    let ip = |w: u32| {
        if w == 0 {
            String::new()
        } else {
            ip_from_word(w).to_string()
        }
    };
    let subnet = SUBNET_NAMES.iter().find_map(|n| g(n))?;
    Some(WifiSettings {
        mode: if g("WIFI_MODE")? & 0xff == 1 {
            WifiMode::Client
        } else {
            WifiMode::Ap
        },
        ap_ssid: text("WIFI_SSID")?,
        ap_password: text("WIFI_PASSWORD")?,
        channel: g("WIFI_CHANNEL")?.min(255) as u8,
        baud: g("UART_BAUDRATE")?,
        sta_ssid: text("WIFI_SSIDSTA")?,
        sta_password: text("WIFI_PWDSTA")?,
        sta_ip: ip(g("WIFI_IPSTA")?),
        sta_gateway: ip(g("WIFI_GATEWAYSTA")?),
        sta_subnet: ip(subnet),
    })
}

/// The bits of a value of this type that the module keeps (it copies only
/// the type's size out of the 32).
fn mask(ptype: u8) -> u32 {
    use MavParamType::*;
    match ptype {
        t if t == MAV_PARAM_TYPE_UINT8 as u8 || t == MAV_PARAM_TYPE_INT8 as u8 => 0xff,
        t if t == MAV_PARAM_TYPE_UINT16 as u8 || t == MAV_PARAM_TYPE_INT16 as u8 => 0xffff,
        _ => u32::MAX,
    }
}

// ------------------------------------------------------------------ store

#[derive(Debug)]
struct Bridge {
    kind: BridgeKind,
    compid: u8,
    heard: Instant,
    /// Raw 32 bits and MAV_PARAM_TYPE of each parameter.
    params: HashMap<String, (u32, u8)>,
    count: Option<u16>,
    lost: Option<(u8, u8)>,
    restarting: bool,
    restarted_at: Option<Instant>,
    /// Values were set in the module's RAM but not yet saved and restarted.
    unsaved: bool,
}

impl Bridge {
    fn new(kind: BridgeKind, compid: u8) -> Self {
        Self {
            kind,
            compid,
            heard: Instant::now(),
            params: HashMap::new(),
            count: None,
            lost: None,
            restarting: false,
            restarted_at: None,
            unsaved: false,
        }
    }

    /// Heard lately, or restarting (client mode tries for a minute first).
    fn alive(&self) -> bool {
        self.heard.elapsed() < GONE
            || (self.restarting
                && self
                    .restarted_at
                    .is_some_and(|t| t.elapsed() < Duration::from_secs(120)))
    }

    fn values(&self) -> HashMap<String, u32> {
        self.params
            .iter()
            .map(|(k, (v, t))| (k.clone(), v & mask(*t)))
            .collect()
    }

    fn view(&self, sysid: u8, now: Instant) -> WifiBridgeView {
        let values = self.values();
        let g = |n: &str| values.get(n).copied();
        let mut v = WifiBridgeView {
            sysid,
            kind: Some(self.kind),
            heard_ms: Some(now.duration_since(self.heard).as_millis() as u64),
            restarting: self.restarting,
            ..Default::default()
        };
        match self.kind {
            BridgeKind::MavEsp => {
                v.settings = from_params(&values);
                v.loaded = v.settings.is_some();
                v.ip = g("WIFI_IPADDRESS")
                    .filter(|&w| w != 0)
                    .map(|w| ip_from_word(w).to_string());
                v.version = g("SW_VER").map(version_text);
                v.gcs_port = g("WIFI_UDP_HPORT").map(|p| p as u16);
                v.local_port = g("WIFI_UDP_CPORT").map(|p| p as u16);
                if let Some((veh, gcs)) = self.lost {
                    v.lost_vehicle_pct = Some(veh);
                    v.lost_gcs_pct = Some(gcs);
                }
            }
            BridgeKind::DroneBridge => {
                v.loaded = !self.params.is_empty();
                v.dronebridge = Some(DroneBridgeInfo {
                    mode: g("SYS_ESP32_MODE").map(|m| m as u8),
                    channel: g("WIFI_AP_CHANNEL").map(|c| c as u8),
                    baud: g("SERIAL_BAUD").map(|b| b as i32),
                });
            }
        }
        v
    }
}

/// WiFi modules by vehicle system id.
#[derive(Debug, Default)]
pub(crate) struct Store {
    bridges: HashMap<u8, Bridge>,
}

impl Store {
    /// Take in a message from a component of vehicle `sysid`.
    fn apply(&mut self, sysid: u8, compid: u8, msg: &MavMessage) {
        let kind = match compid {
            COMPID_MAVESP => BridgeKind::MavEsp,
            COMPID_DRONEBRIDGE => {
                // DroneBridge's own heartbeat, or one of its parameters.
                let own = match msg {
                    MavMessage::HEARTBEAT(h) => {
                        h.autopilot == MavAutopilot::MAV_AUTOPILOT_INVALID
                            && h.mavtype == MavType::MAV_TYPE_ONBOARD_CONTROLLER
                    }
                    MavMessage::PARAM_VALUE(p) => params::id_str(&p.param_id) == "SYS_ESP32_MODE",
                    _ => false,
                };
                if !own && !self.bridges.contains_key(&sysid) {
                    return;
                }
                BridgeKind::DroneBridge
            }
            _ => return,
        };
        let b = self
            .bridges
            .entry(sysid)
            .or_insert_with(|| Bridge::new(kind, compid));
        if b.compid != compid {
            // Another kind of module took its place.
            *b = Bridge::new(kind, compid);
        }
        b.heard = Instant::now();
        // Messages already on their way when it was told to restart don't
        // count as it being back.
        if b.restarted_at
            .is_none_or(|t| t.elapsed() > Duration::from_secs(2))
        {
            b.restarting = false;
        }
        match msg {
            MavMessage::PARAM_VALUE(p) => {
                b.params.insert(
                    params::id_str(&p.param_id),
                    (p.param_value.to_bits(), p.param_type as u8),
                );
                b.count = Some(p.param_count);
            }
            MavMessage::RADIO_STATUS(r) if kind == BridgeKind::MavEsp => {
                b.lost = Some(lost_from(r))
            }
            _ => {}
        }
    }
}

/// MavESP8266's RADIO_STATUS: `remnoise` is the percent of messages lost
/// from the vehicle (serial), `rxerrors` the percent lost from the ground
/// station (UDP).
fn lost_from(r: &RADIO_STATUS_DATA) -> (u8, u8) {
    (r.remnoise, r.rxerrors.min(255) as u8)
}

// ------------------------------------------------------------------ Gcs

impl Gcs {
    /// Called for every message of the active vehicle, from any component.
    pub(crate) fn wifi_bridge_on_message(&self, hdr: &MavHeader, msg: &MavMessage) {
        if hdr.component_id != COMPID_MAVESP && hdr.component_id != COMPID_DRONEBRIDGE {
            return;
        }
        let mut s = self.inner.wifi_bridges.lock().unwrap();
        s.apply(hdr.system_id as u8, hdr.component_id, msg);
    }

    /// Forget the modules of vehicles that left (their link closed).
    pub(crate) fn wifi_bridge_forget(&self, sysids: &[u8]) {
        let mut s = self.inner.wifi_bridges.lock().unwrap();
        for id in sysids {
            s.bridges.remove(id);
        }
    }

    /// Forget every module (disconnect): nothing carries over to the next link.
    pub(crate) fn wifi_bridge_forget_all(&self) {
        self.inner.wifi_bridges.lock().unwrap().bridges.clear();
    }

    /// The kind of WiFi module on vehicle `sysid`, if one was heard lately.
    pub fn wifi_bridge_kind(&self, sysid: u8) -> Option<BridgeKind> {
        let s = self.inner.wifi_bridges.lock().unwrap();
        s.bridges.get(&sysid).filter(|b| b.alive()).map(|b| b.kind)
    }

    /// Ask for MavESP8266's mode once, so a module that sends nothing of its
    /// own yet (no GCS heard) shows up. Only the module answers it.
    pub(crate) fn wifi_bridge_probe(&self) {
        let Ok((sys, _)) = self.require_vehicle() else {
            return;
        };
        let _ = self.send(&MavMessage::PARAM_REQUEST_READ(PARAM_REQUEST_READ_DATA {
            param_index: -1,
            target_system: sys,
            target_component: COMPID_MAVESP,
            param_id: "WIFI_MODE".into(),
        }));
    }

    /// The active vehicle's WiFi module, as last heard (cheap; no traffic).
    pub fn wifi_bridge(&self) -> WifiBridgeView {
        let (sys, _) = self.target();
        let s = self.inner.wifi_bridges.lock().unwrap();
        match s.bridges.get(&sys) {
            Some(b) if b.alive() => b.view(sys, Instant::now()),
            _ => WifiBridgeView {
                sysid: sys,
                ..Default::default()
            },
        }
    }

    /// Read every setting of the active vehicle's WiFi module.
    pub fn wifi_bridge_read(&self) -> Result<WifiBridgeView, Error> {
        let (sys, _) = self.require_vehicle()?;
        let comp = {
            let s = self.inner.wifi_bridges.lock().unwrap();
            s.bridges.get(&sys).map(|b| b.compid)
        };
        let comp = match comp {
            Some(c) => c,
            None => {
                // Not heard yet: try MavESP8266 by name.
                self.wifi_bridge_probe();
                self.wait_bridge(sys, Duration::from_secs(2), |b| {
                    (!b.params.is_empty()).then_some(())
                })
                .ok_or(Error::NotForVehicle("WiFi module setup".into()))?;
                COMPID_MAVESP
            }
        };
        for _ in 0..3 {
            // Only answers to this read count, not what is cached. Values set
            // but not saved are what the module runs now, so they read back
            // as they are; the unsaved mark stays.
            {
                let mut s = self.inner.wifi_bridges.lock().unwrap();
                if let Some(b) = s.bridges.get_mut(&sys) {
                    b.params.clear();
                    b.count = None;
                }
            }
            self.send(&MavMessage::PARAM_REQUEST_LIST(PARAM_REQUEST_LIST_DATA {
                target_system: sys,
                target_component: comp,
            }))?;
            let done = self.wait_bridge(sys, Duration::from_secs(3), |b| match b.kind {
                BridgeKind::MavEsp => (b.count.is_some_and(|n| b.params.len() >= n as usize)
                    && from_params(&b.values()).is_some())
                .then_some(()),
                // It leaves its text settings out of the list.
                BridgeKind::DroneBridge => b.params.contains_key("SERIAL_BAUD").then_some(()),
            });
            if done.is_some() {
                return Ok(self.wifi_bridge());
            }
        }
        let v = self.wifi_bridge();
        if v.loaded {
            Ok(v)
        } else {
            Err(Error::Timeout("WiFi module settings"))
        }
    }

    /// Write the settings to MavESP8266 (only what changed), save them and
    /// restart it so they take effect. The link through the module drops
    /// while it restarts. Refused while armed.
    pub fn wifi_bridge_write(&self, settings: &WifiSettings) -> Result<WifiWriteResult, Error> {
        let (sys, _) = self.require_vehicle()?;
        if self.telemetry().armed {
            return Err(Error::Armed);
        }
        let (old, subnet, unsaved) = {
            let s = self.inner.wifi_bridges.lock().unwrap();
            let b = s
                .bridges
                .get(&sys)
                .filter(|b| b.kind == BridgeKind::MavEsp)
                .ok_or(Error::NotForVehicle("WiFi module setup".into()))?;
            let subnet = SUBNET_NAMES
                .iter()
                .find(|n| b.params.contains_key(**n))
                .copied()
                .unwrap_or(SUBNET_NAMES[0]);
            (b.values(), subnet, b.unsaved)
        };
        let Some(current) = from_params(&old) else {
            return Err(Error::Timeout("WiFi module settings"));
        };
        check(settings, Some(&current))
            .map_err(|why| Error::BadParamValue(format!("wifi {why}")))?;
        let changes: Vec<(String, u32, u8)> = to_params(settings, subnet)
            .into_iter()
            .filter(|(n, v, t)| old.get(n).map(|o| o & mask(*t)) != Some(v & mask(*t)))
            .collect();
        for (name, value, ptype) in &changes {
            self.wifi_bridge_set(sys, name, *value, *ptype)?;
            let mut s = self.inner.wifi_bridges.lock().unwrap();
            if let Some(b) = s.bridges.get_mut(&sys) {
                b.unsaved = true;
            }
        }
        // Nothing new, and nothing left unsaved by a write that failed later.
        if changes.is_empty() && !unsaved {
            return Ok(WifiWriteResult {
                written: vec![],
                restarted: false,
            });
        }
        self.wifi_bridge_save_and_restart(sys)?;
        Ok(WifiWriteResult {
            written: changes.into_iter().map(|(n, ..)| n).collect(),
            restarted: true,
        })
    }

    /// Put MavESP8266 back to its firmware's defaults, save and restart it.
    pub fn wifi_bridge_reset(&self) -> Result<(), Error> {
        let (sys, _) = self.require_vehicle()?;
        if self.telemetry().armed {
            return Err(Error::Armed);
        }
        if self.wifi_bridge_kind(sys) != Some(BridgeKind::MavEsp) {
            return Err(Error::NotForVehicle("WiFi module setup".into()));
        }
        self.wifi_bridge_command(sys, MavCmd::MAV_CMD_PREFLIGHT_STORAGE, 2.0, 0.0)?;
        self.wifi_bridge_save_and_restart(sys)
    }

    fn wifi_bridge_save_and_restart(&self, sys: u8) -> Result<(), Error> {
        self.wifi_bridge_command(sys, MavCmd::MAV_CMD_PREFLIGHT_STORAGE, 1.0, 0.0)?;
        self.wifi_bridge_command(sys, MavCmd::MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, 0.0, 1.0)?;
        // What it had is gone with the restart; read again when it's back.
        let mut s = self.inner.wifi_bridges.lock().unwrap();
        if let Some(b) = s.bridges.get_mut(&sys) {
            b.params.clear();
            b.count = None;
            b.lost = None;
            b.restarting = true;
            b.restarted_at = Some(Instant::now());
            b.unsaved = false;
        }
        Ok(())
    }

    /// A command to the module on vehicle `sys` only: refused if another
    /// vehicle became active or this one was armed since the write began
    /// (`send` refuses a message for a vehicle that is no longer active).
    fn wifi_bridge_command(&self, sys: u8, cmd: MavCmd, p1: f32, p2: f32) -> Result<(), Error> {
        for attempt in 0..3u8 {
            if self.target().0 != sys {
                return Err(Error::Cancelled);
            }
            if self.telemetry().armed {
                return Err(Error::Armed);
            }
            let sub = self.subscribe();
            self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                param1: p1,
                param2: p2,
                command: cmd,
                target_system: sys,
                target_component: COMPID_MAVESP,
                confirmation: attempt,
                ..Default::default()
            }))?;
            let ack = crate::gcs::wait_for(&sub, Duration::from_millis(1500), |m| match m {
                MavMessage::COMMAND_ACK(a) if a.command == cmd => Some(a.result),
                _ => None,
            });
            match ack {
                Some(MavResult::MAV_RESULT_ACCEPTED) => return Ok(()),
                Some(r) => return Err(Error::Rejected(format!("{cmd:?}: {r:?}"))),
                None => {}
            }
        }
        Err(Error::Timeout("WiFi module command"))
    }

    /// One PARAM_SET to the module, until it echoes the value back.
    fn wifi_bridge_set(&self, sys: u8, name: &str, value: u32, ptype: u8) -> Result<(), Error> {
        let m = mask(ptype);
        for _ in 0..3 {
            if self.telemetry().armed {
                return Err(Error::Armed);
            }
            {
                let mut s = self.inner.wifi_bridges.lock().unwrap();
                if let Some(b) = s.bridges.get_mut(&sys) {
                    b.params.remove(name);
                }
            }
            self.send(&MavMessage::PARAM_SET(PARAM_SET_DATA {
                param_value: f32::from_bits(value),
                target_system: sys,
                target_component: COMPID_MAVESP,
                param_id: name.into(),
                param_type: num_traits::FromPrimitive::from_u8(ptype)
                    .unwrap_or(MavParamType::MAV_PARAM_TYPE_UINT32),
            }))?;
            let echo = self.wait_bridge(sys, Duration::from_millis(1500), |b| {
                b.params.get(name).map(|(v, _)| v & m)
            });
            match echo {
                Some(v) if v == value & m => return Ok(()),
                Some(v) => return Err(Error::Rejected(format!("{name} reads back {v}"))),
                None => {}
            }
        }
        Err(Error::Timeout("WiFi module parameter"))
    }

    /// Wait until `f` gives something for the module on vehicle `sys`.
    fn wait_bridge<T>(
        &self,
        sys: u8,
        timeout: Duration,
        mut f: impl FnMut(&Bridge) -> Option<T>,
    ) -> Option<T> {
        let end = Instant::now() + timeout;
        loop {
            {
                let s = self.inner.wifi_bridges.lock().unwrap();
                if let Some(v) = s.bridges.get(&sys).and_then(&mut f) {
                    return Some(v);
                }
            }
            if Instant::now() >= end {
                return None;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> WifiSettings {
        WifiSettings {
            mode: WifiMode::Ap,
            ap_ssid: "ArduPilot".into(),
            ap_password: "ardupilot".into(),
            channel: 11,
            baud: 921_600,
            sta_ssid: "Hangar".into(),
            sta_password: "secret123".into(),
            sta_ip: String::new(),
            sta_gateway: String::new(),
            sta_subnet: String::new(),
        }
    }

    #[test]
    fn text_round_trip() {
        for s in ["", "a", "abcd", "abcde", "PixRacer", "fifteen-chars-x"] {
            let w = [0, 1, 2, 3].map(|i| text_word(s, i));
            assert_eq!(text_from_words(w), s);
        }
        // "Ardu" packs first character lowest.
        assert_eq!(text_word("Ardu", 0), u32::from_le_bytes(*b"Ardu"));
    }

    #[test]
    fn ip_octets_first_lowest() {
        let ip: Ipv4Addr = "192.168.4.1".parse().unwrap();
        assert_eq!(ip_word(ip), 0x0104_a8c0);
        assert_eq!(ip_from_word(0x0104_a8c0), ip);
    }

    #[test]
    fn version() {
        assert_eq!(version_text((1 << 24) | (2 << 16) | 3), "1.2.3");
    }

    #[test]
    fn params_round_trip() {
        let mut s = sample();
        s.mode = WifiMode::Client;
        s.sta_ip = "10.0.0.50".into();
        s.sta_gateway = "10.0.0.1".into();
        s.sta_subnet = "255.255.255.0".into();
        for subnet in SUBNET_NAMES {
            let p: HashMap<String, u32> = to_params(&s, subnet)
                .into_iter()
                .map(|(n, v, _)| (n, v))
                .collect();
            assert_eq!(p.len(), 22);
            assert_eq!(from_params(&p), Some(s.clone()));
        }
    }

    #[test]
    fn checks() {
        assert_eq!(check(&sample(), None), Ok(()));
        let bad = |f: fn(&mut WifiSettings)| {
            let mut s = sample();
            f(&mut s);
            check(&s, None).unwrap_err()
        };
        assert_eq!(bad(|s| s.ap_ssid = String::new()), "ap_ssid");
        assert_eq!(bad(|s| s.ap_ssid = "sixteen-chars-xx".into()), "ap_ssid");
        assert_eq!(bad(|s| s.ap_ssid = "café".into()), "ap_ssid");
        assert_eq!(bad(|s| s.ap_password = "short".into()), "ap_password");
        assert_eq!(bad(|s| s.channel = 12), "channel");
        assert_eq!(bad(|s| s.baud = 12345), "baud");
        assert_eq!(
            bad(|s| {
                s.mode = WifiMode::Client;
                s.sta_ssid = String::new();
            }),
            "sta_ssid"
        );
        assert_eq!(bad(|s| s.sta_ip = "10.0.0.300".into()), "ip");
        assert_eq!(bad(|s| s.sta_ip = "10.0.0.5".into()), "ip_partial");
        // An open network is allowed.
        let mut open = sample();
        open.ap_password.clear();
        assert_eq!(check(&open, None), Ok(()));
        // A channel or baud the module already has is kept.
        let mut odd = sample();
        odd.channel = 13;
        odd.baud = 460_800;
        assert!(check(&odd, None).is_err());
        assert_eq!(check(&odd, Some(&odd.clone())), Ok(()));
    }

    #[test]
    fn store_finds_modules() {
        let mut s = Store::default();
        // A SiK-style radio status on another component is not a bridge.
        s.apply(
            1,
            COMPID_DRONEBRIDGE,
            &MavMessage::RADIO_STATUS(RADIO_STATUS_DATA::default()),
        );
        assert!(s.bridges.is_empty());
        s.apply(
            1,
            COMPID_MAVESP,
            &MavMessage::RADIO_STATUS(RADIO_STATUS_DATA::default()),
        );
        assert_eq!(s.bridges[&1].kind, BridgeKind::MavEsp);
        s.apply(
            2,
            COMPID_DRONEBRIDGE,
            &MavMessage::HEARTBEAT(HEARTBEAT_DATA {
                autopilot: MavAutopilot::MAV_AUTOPILOT_INVALID,
                mavtype: MavType::MAV_TYPE_ONBOARD_CONTROLLER,
                ..Default::default()
            }),
        );
        assert_eq!(s.bridges[&2].kind, BridgeKind::DroneBridge);
    }

    #[test]
    fn int8_mode_reads_low_byte() {
        let mut b = Bridge::new(BridgeKind::MavEsp, COMPID_MAVESP);
        for (n, v, t) in to_params(&sample(), SUBNET_NAMES[0]) {
            b.params.insert(n, (v, t));
        }
        // Garbage in the unused bytes of an INT8 doesn't change the mode.
        b.params.insert(
            "WIFI_MODE".into(),
            (0xdead_be00, MavParamType::MAV_PARAM_TYPE_INT8 as u8),
        );
        assert_eq!(from_params(&b.values()).unwrap().mode, WifiMode::Ap);
    }
}
