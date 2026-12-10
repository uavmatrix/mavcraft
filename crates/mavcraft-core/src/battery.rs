//! Every battery of the active vehicle, for the battery panel: cells,
//! temperature, current, use, time left, charge state and faults from
//! `BATTERY_STATUS` (one per battery id), plus what a smart battery tells about
//! itself (`BATTERY_INFO`, or the older `SMART_BATTERY_INFO`): serial number,
//! cycles, health and capacity.
//!
//! The info messages are not streamed: they are asked for with
//! `MAV_CMD_REQUEST_MESSAGE` when a battery is first seen, a few times until
//! one answers, then again now and then (a pack can be swapped). Vehicles
//! that never answer (ArduPilot 4.6 sends neither) are left alone after
//! [`ASK_TRIES`] tries.
//!
//! Time left is the vehicle's own estimate (`time_remaining`) when it gives
//! one; otherwise it is worked out from the charge left (capacity from the
//! info message or the `BATT_CAPACITY` parameter, minus what is used) and the
//! current draw, while the current is high enough to mean something.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;
use serde::Serialize;

use crate::autopilot::Firmware;
use crate::gcs::Gcs;

/// A battery not heard from for this long is dropped from the panel.
pub const STALE: Duration = Duration::from_secs(10);
/// Ask for the info message this many times before giving up on a battery.
pub const ASK_TRIES: u8 = 3;
/// Between two unanswered asks.
const ASK_EVERY: Duration = Duration::from_secs(5);
/// Once a battery has answered, ask again this often (a pack swap, cycles).
const REFRESH_EVERY: Duration = Duration::from_secs(120);
/// Below this draw, amps, there is no time-left estimate (on the ground).
const MIN_AMPS: f32 = 0.5;
/// `MAVLINK_MSG_ID_BATTERY_INFO` and `MAVLINK_MSG_ID_SMART_BATTERY_INFO`.
const MSG_BATTERY_INFO: f32 = 372.0;
const MSG_SMART_BATTERY_INFO: f32 = 370.0;

/// What a battery says about itself. Fields it doesn't fill are `None`.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BatteryInfo {
    /// `battery_info` (372) or `smart_battery_info` (370).
    pub source: &'static str,
    /// Manufacturer and product, e.g. "Tattu_Plus 16000".
    pub name: Option<String>,
    pub serial: Option<String>,
    /// As the battery sends it (DDMMYYYY or DD/MM/YYYY).
    pub manufacture_date: Option<String>,
    pub cycles: Option<u32>,
    /// State of health, %.
    pub health: Option<u8>,
    /// Design capacity, mAh.
    pub design_capacity_mah: Option<f32>,
    /// Capacity when full now (wear included), mAh.
    pub full_capacity_mah: Option<f32>,
    pub cells_in_series: Option<u8>,
    pub weight_g: Option<u16>,
    /// Lowest cell voltage when discharging, V.
    pub cell_min_v: Option<f32>,
    /// Highest cell voltage when charged, V.
    pub cell_max_v: Option<f32>,
    pub nominal_v: Option<f32>,
}

/// One battery on the panel.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BatteryView {
    /// `BATTERY_STATUS.id` (0 is the first battery).
    pub id: u8,
    /// The component that reports it (the autopilot, or a battery of its own).
    pub compid: u8,
    /// unknown, all, propulsion, avionics, payload
    pub function: &'static str,
    /// unknown, lipo, life, lion, nimh
    pub chemistry: &'static str,
    /// Cell voltages, V, when the battery reports them one by one.
    pub cells: Vec<f32>,
    /// Lowest and highest cell, and the difference between them, V.
    pub cell_min: Option<f32>,
    pub cell_max: Option<f32>,
    pub cell_spread: Option<f32>,
    /// Pack voltage, V.
    pub voltage: Option<f32>,
    /// A, positive when discharging.
    pub current: Option<f32>,
    pub used_mah: Option<f32>,
    pub used_wh: Option<f32>,
    /// %.
    pub remaining: Option<u8>,
    /// Time left, s, and where it comes from: `vehicle` or `estimate`.
    pub time_left: Option<f32>,
    pub time_left_source: Option<&'static str>,
    /// °C.
    pub temperature: Option<f32>,
    /// ok, low, critical, emergency, failed, unhealthy, charging (unknown when not sent).
    pub charge_state: &'static str,
    /// auto_discharging, hot_swap (normal use is `None`).
    pub mode: Option<&'static str>,
    /// MAV_BATTERY_FAULT bits by name.
    pub faults: Vec<&'static str>,
    /// Capacity used for the estimate, mAh (info message, else the parameter).
    pub capacity_mah: Option<f32>,
    /// Seconds since the last `BATTERY_STATUS`.
    pub age: f32,
    pub info: Option<BatteryInfo>,
}

/// Every battery of the active vehicle.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BatteriesView {
    pub sysid: u8,
    pub batteries: Vec<BatteryView>,
}

#[derive(Debug, Clone)]
struct Entry {
    status: BATTERY_STATUS_DATA,
    at: Instant,
    info: Option<BatteryInfo>,
    /// The info has come as BATTERY_INFO: the older message doesn't override it.
    full_info: bool,
    asked: u8,
    asked_at: Option<Instant>,
}

/// Batteries of one vehicle, by (component, battery id).
#[derive(Debug, Default)]
pub struct Store {
    sysid: u8,
    by_id: BTreeMap<(u8, u8), Entry>,
}

impl Store {
    /// Start over when the active vehicle changes.
    pub fn for_vehicle(&mut self, sysid: u8) {
        if self.sysid != sysid {
            *self = Store {
                sysid,
                ..Default::default()
            };
        }
    }

    pub fn apply(&mut self, compid: u8, msg: &MavMessage, now: Instant) {
        match msg {
            MavMessage::BATTERY_STATUS(b) => {
                // Gone for a while: it may be another pack now, so its info
                // and asks start over.
                let key = (compid, b.id);
                if self
                    .by_id
                    .get(&key)
                    .is_some_and(|e| now.duration_since(e.at) > STALE)
                {
                    self.by_id.remove(&key);
                }
                let e = self.by_id.entry(key).or_insert_with(|| Entry {
                    status: b.clone(),
                    at: now,
                    info: None,
                    full_info: false,
                    asked: 0,
                    asked_at: None,
                });
                e.status = b.clone();
                e.at = now;
            }
            MavMessage::BATTERY_INFO(i) => {
                if let Some(e) = self.by_id.get_mut(&(compid, i.id)) {
                    e.info = Some(from_battery_info(i));
                    e.full_info = true;
                }
            }
            MavMessage::SMART_BATTERY_INFO(i) => {
                if let Some(e) = self.by_id.get_mut(&(compid, i.id)) {
                    if !e.full_info {
                        e.info = Some(from_smart_info(i));
                    }
                }
            }
            _ => {}
        }
    }

    /// The batteries to ask the info of now, as (component, id); counts the ask.
    pub fn due_asks(&mut self, now: Instant) -> Vec<(u8, u8)> {
        let mut out = Vec::new();
        for (&(comp, id), e) in self.by_id.iter_mut() {
            if now.duration_since(e.at) > STALE {
                continue;
            }
            let due = match (e.info.is_some(), e.asked_at) {
                (_, None) => true,
                (true, Some(t)) => now.duration_since(t) >= REFRESH_EVERY,
                (false, Some(t)) => e.asked < ASK_TRIES && now.duration_since(t) >= ASK_EVERY,
            };
            if due {
                e.asked = e.asked.saturating_add(1);
                e.asked_at = Some(now);
                out.push((comp, id));
            }
        }
        out
    }

    /// `capacity(id)`: the capacity parameter for that battery, mAh.
    pub fn view(&self, now: Instant, capacity: impl Fn(u8) -> Option<f32>) -> BatteriesView {
        let batteries = self
            .by_id
            .iter()
            .filter(|(_, e)| now.duration_since(e.at) <= STALE)
            .map(|(&(comp, _), e)| {
                let mut v = status_view(&e.status, comp, e.info.clone());
                let pct = v.remaining;
                v.age = now.duration_since(e.at).as_secs_f32();
                v.capacity_mah = e
                    .info
                    .as_ref()
                    .and_then(|i| i.full_capacity_mah.or(i.design_capacity_mah))
                    .or_else(|| capacity(e.status.id));
                if v.time_left.is_none() {
                    if let Some(s) = estimate_time_left(v.capacity_mah, v.used_mah, pct, v.current)
                    {
                        v.time_left = Some(s);
                        v.time_left_source = Some("estimate");
                    }
                }
                v
            })
            .collect();
        BatteriesView {
            sysid: self.sysid,
            batteries,
        }
    }
}

/// Cell voltages, V, when the message carries them one by one. A battery that
/// only knows its pack voltage puts it in the first cell (and the rest of a
/// pack over 65.534 V in the next ones), which is not a cell list. Unused
/// cells are UINT16_MAX in `voltages` (a 0 there is a dead cell, kept) and 0
/// in `voltages_ext`.
pub fn cells_of(b: &BATTERY_STATUS_DATA) -> Vec<f32> {
    let main = b.voltages.iter().copied().filter(|&v| v != u16::MAX);
    let ext = b
        .voltages_ext
        .iter()
        .copied()
        .filter(|&v| v != 0 && v != u16::MAX);
    let mv: Vec<u16> = main.chain(ext).collect();
    if mv.len() < 2 || mv.contains(&0xFFFE) {
        return Vec::new();
    }
    mv.into_iter().map(|v| v as f32 / 1000.0).collect()
}

/// Pack voltage, V: the sum of every valid entry (cells, or a split pack voltage).
pub fn pack_voltage(b: &BATTERY_STATUS_DATA) -> Option<f32> {
    let mv: u32 = b
        .voltages
        .iter()
        .copied()
        .filter(|&v| v != u16::MAX)
        .chain(
            b.voltages_ext
                .iter()
                .copied()
                .filter(|&v| v != 0 && v != u16::MAX),
        )
        .map(u32::from)
        .sum();
    (mv > 0).then_some(mv as f32 / 1000.0)
}

/// Seconds left at this draw, from the charge left: capacity minus what is
/// used, else the capacity times the remaining %. `None` on the ground (low
/// current), without a capacity, or when neither use nor charge is known.
pub fn estimate_time_left(
    capacity_mah: Option<f32>,
    used_mah: Option<f32>,
    remaining_pct: Option<u8>,
    amps: Option<f32>,
) -> Option<f32> {
    let cap = capacity_mah.filter(|c| *c > 0.0)?;
    let amps = amps.filter(|a| *a >= MIN_AMPS)?;
    let left = match (used_mah, remaining_pct) {
        (Some(used), _) => cap - used,
        (None, Some(pct)) => cap * pct as f32 / 100.0,
        (None, None) => return None,
    };
    Some(left.max(0.0) / (amps * 1000.0) * 3600.0)
}

fn status_view(b: &BATTERY_STATUS_DATA, compid: u8, info: Option<BatteryInfo>) -> BatteryView {
    let cells = cells_of(b);
    let (cell_min, cell_max) = if cells.is_empty() {
        (None, None)
    } else {
        (
            Some(cells.iter().copied().fold(f32::INFINITY, f32::min)),
            Some(cells.iter().copied().fold(f32::NEG_INFINITY, f32::max)),
        )
    };
    BatteryView {
        id: b.id,
        compid,
        function: function_name(b.battery_function),
        chemistry: chemistry_name(b.mavtype),
        cell_spread: cell_min.zip(cell_max).map(|(lo, hi)| hi - lo),
        cell_min,
        cell_max,
        cells,
        voltage: pack_voltage(b),
        current: (b.current_battery >= 0).then_some(b.current_battery as f32 / 100.0),
        used_mah: (b.current_consumed >= 0).then_some(b.current_consumed as f32),
        // hJ to Wh.
        used_wh: (b.energy_consumed >= 0).then_some(b.energy_consumed as f32 / 36.0),
        remaining: (0..=100)
            .contains(&b.battery_remaining)
            .then_some(b.battery_remaining as u8),
        time_left: (b.time_remaining > 0).then_some(b.time_remaining as f32),
        time_left_source: (b.time_remaining > 0).then_some("vehicle"),
        temperature: (b.temperature != i16::MAX).then_some(b.temperature as f32 / 100.0),
        charge_state: charge_state_name(b.charge_state),
        mode: mode_name(b.mode),
        faults: fault_names(b.fault_bitmask),
        capacity_mah: None,
        age: 0.0,
        info,
    }
}

fn function_name(f: MavBatteryFunction) -> &'static str {
    match f {
        MavBatteryFunction::MAV_BATTERY_FUNCTION_ALL => "all",
        MavBatteryFunction::MAV_BATTERY_FUNCTION_PROPULSION => "propulsion",
        MavBatteryFunction::MAV_BATTERY_FUNCTION_AVIONICS => "avionics",
        MavBatteryFunction::MAV_BATTERY_FUNCTION_PAYLOAD => "payload",
        _ => "unknown",
    }
}

fn chemistry_name(t: MavBatteryType) -> &'static str {
    match t {
        MavBatteryType::MAV_BATTERY_TYPE_LIPO => "lipo",
        MavBatteryType::MAV_BATTERY_TYPE_LIFE => "life",
        MavBatteryType::MAV_BATTERY_TYPE_LION => "lion",
        MavBatteryType::MAV_BATTERY_TYPE_NIMH => "nimh",
        _ => "unknown",
    }
}

fn charge_state_name(c: MavBatteryChargeState) -> &'static str {
    match c {
        MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_OK => "ok",
        MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_LOW => "low",
        MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_CRITICAL => "critical",
        MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_EMERGENCY => "emergency",
        MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_FAILED => "failed",
        MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_UNHEALTHY => "unhealthy",
        MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_CHARGING => "charging",
        _ => "unknown",
    }
}

fn mode_name(m: MavBatteryMode) -> Option<&'static str> {
    match m {
        MavBatteryMode::MAV_BATTERY_MODE_AUTO_DISCHARGING => Some("auto_discharging"),
        MavBatteryMode::MAV_BATTERY_MODE_HOT_SWAP => Some("hot_swap"),
        _ => None,
    }
}

/// `MAV_BATTERY_FAULT` bits, lowest first.
const FAULTS: [(u32, &str); 9] = [
    (1, "deep_discharge"),
    (2, "spikes"),
    (4, "cell_fail"),
    (8, "over_current"),
    (16, "over_temperature"),
    (32, "under_temperature"),
    (64, "incompatible_voltage"),
    (128, "incompatible_firmware"),
    (256, "incompatible_cells"),
];

pub fn fault_names(bits: MavBatteryFault) -> Vec<&'static str> {
    let b = bits.bits();
    FAULTS
        .iter()
        .filter(|(bit, _)| b & bit != 0)
        .map(|(_, n)| *n)
        .collect()
}

/// A NUL-terminated ASCII field, `None` when empty.
fn text(bytes: &[u8]) -> Option<String> {
    let end = bytes.iter().position(|&c| c == 0).unwrap_or(bytes.len());
    let s: String = String::from_utf8_lossy(&bytes[..end])
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

fn pos(v: f32) -> Option<f32> {
    (v.is_finite() && v > 0.0).then_some(v)
}

fn from_battery_info(i: &BATTERY_INFO_DATA) -> BatteryInfo {
    BatteryInfo {
        source: "battery_info",
        name: text(&i.name[..]),
        serial: text(&i.serial_number[..]),
        manufacture_date: text(&i.manufacture_date[..]),
        cycles: (i.cycle_count != u16::MAX).then_some(i.cycle_count as u32),
        health: (i.state_of_health <= 100).then_some(i.state_of_health),
        // Ah to mAh.
        design_capacity_mah: pos(i.design_capacity).map(|a| a * 1000.0),
        full_capacity_mah: pos(i.full_charge_capacity).map(|a| a * 1000.0),
        cells_in_series: (i.cells_in_series != 0).then_some(i.cells_in_series),
        weight_g: (i.weight != 0).then_some(i.weight),
        cell_min_v: pos(i.discharge_minimum_voltage),
        cell_max_v: pos(i.charging_maximum_voltage),
        nominal_v: pos(i.nominal_voltage),
    }
}

fn from_smart_info(i: &SMART_BATTERY_INFO_DATA) -> BatteryInfo {
    let mv = |v: u16| (v != u16::MAX && v != 0).then_some(v as f32 / 1000.0);
    BatteryInfo {
        source: "smart_battery_info",
        name: text(&i.device_name[..]),
        serial: text(&i.serial_number[..]),
        manufacture_date: text(&i.manufacture_date[..]),
        cycles: (i.cycle_count != u16::MAX).then_some(i.cycle_count as u32),
        health: None,
        design_capacity_mah: (i.capacity_full_specification > 0)
            .then_some(i.capacity_full_specification as f32),
        full_capacity_mah: (i.capacity_full > 0).then_some(i.capacity_full as f32),
        cells_in_series: (i.cells_in_series != 0).then_some(i.cells_in_series),
        weight_g: (i.weight != 0).then_some(i.weight),
        cell_min_v: mv(i.discharge_minimum_voltage),
        cell_max_v: (i.charging_maximum_voltage != 0)
            .then_some(i.charging_maximum_voltage as f32 / 1000.0),
        nominal_v: None,
    }
}

/// The capacity parameter of battery `id`, by firmware: ArduPilot `BATT_`,
/// `BATT2_` … `BATT9_`, then `BATTA_` …; PX4 `BAT1_` and `BAT2_`.
pub fn capacity_param(fw: Firmware, id: u8) -> Option<String> {
    match fw {
        Firmware::ArduPilot => match id {
            0 => Some("BATT_CAPACITY".into()),
            1..=8 => Some(format!("BATT{}_CAPACITY", id + 1)),
            9..=15 => Some(format!("BATT{}_CAPACITY", (b'A' + id - 9) as char)),
            _ => None,
        },
        Firmware::Px4 => (id < 2).then(|| format!("BAT{}_CAPACITY", id + 1)),
        _ => None,
    }
}

impl Gcs {
    pub(crate) fn battery_on_message(&self, hdr: &MavHeader, msg: &MavMessage) {
        if !matches!(
            msg,
            MavMessage::BATTERY_STATUS(_)
                | MavMessage::BATTERY_INFO(_)
                | MavMessage::SMART_BATTERY_INFO(_)
        ) {
            return;
        }
        let mut s = self.inner.battery.lock().unwrap();
        s.for_vehicle(hdr.system_id as u8);
        s.apply(hdr.component_id, msg, Instant::now());
    }

    /// Every battery of the active vehicle. Asks for the info message of
    /// batteries that haven't sent it yet.
    pub fn batteries(&self) -> BatteriesView {
        let (sys, _) = self.target();
        if sys == 0 {
            return BatteriesView::default();
        }
        let now = Instant::now();
        let asks = {
            let mut s = self.inner.battery.lock().unwrap();
            s.for_vehicle(sys);
            if self.is_replaying() {
                Vec::new()
            } else {
                s.due_asks(now)
            }
        };
        for (comp, id) in asks {
            for msg_id in [MSG_BATTERY_INFO, MSG_SMART_BATTERY_INFO] {
                let _ = self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: msg_id,
                    param2: id as f32,
                    command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
                    target_system: sys,
                    target_component: comp,
                    ..Default::default()
                }));
            }
        }
        let fw = self.firmware();
        let s = self.inner.battery.lock().unwrap();
        s.view(now, |id| {
            capacity_param(fw, id)
                .and_then(|n| self.param(&n))
                .map(|v| v as f32)
                .filter(|v| *v > 0.0)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(id: u8, cells: &[u16]) -> BATTERY_STATUS_DATA {
        let mut voltages = [u16::MAX; 10];
        for (i, c) in cells.iter().take(10).enumerate() {
            voltages[i] = *c;
        }
        let mut voltages_ext = [0u16; 4];
        for (i, c) in cells.iter().skip(10).take(4).enumerate() {
            voltages_ext[i] = *c;
        }
        BATTERY_STATUS_DATA {
            id,
            voltages,
            voltages_ext,
            current_battery: 1250,
            current_consumed: 1200,
            energy_consumed: 7200,
            battery_remaining: 76,
            temperature: 3150,
            time_remaining: 0,
            ..Default::default()
        }
    }

    #[test]
    fn cells_and_spread() {
        let v = status_view(&status(0, &[4012, 4105, 3998, 4050]), 1, None);
        assert_eq!(v.cells.len(), 4);
        assert!((v.voltage.unwrap() - 16.165).abs() < 1e-3);
        assert!((v.cell_min.unwrap() - 3.998).abs() < 1e-4);
        assert!((v.cell_max.unwrap() - 4.105).abs() < 1e-4);
        assert!((v.cell_spread.unwrap() - 0.107).abs() < 1e-4);
        assert_eq!(v.current, Some(12.5));
        assert_eq!(v.used_mah, Some(1200.0));
        assert_eq!(v.used_wh, Some(200.0));
        assert_eq!(v.remaining, Some(76));
        assert_eq!(v.temperature, Some(31.5));
        assert_eq!(v.time_left, None);
    }

    #[test]
    fn fourteen_cells_use_the_extension() {
        let cells: Vec<u16> = (0..14).map(|i| 3900 + i).collect();
        let v = status_view(&status(0, &cells), 1, None);
        assert_eq!(v.cells.len(), 14);
        assert_eq!(v.cells[13], 3.913);
    }

    #[test]
    fn a_dead_cell_is_kept() {
        let v = status_view(&status(0, &[4000, 0, 4000, 4000]), 1, None);
        assert_eq!(v.cells, vec![4.0, 0.0, 4.0, 4.0]);
        assert_eq!(v.cell_spread, Some(4.0));
    }

    #[test]
    fn a_battery_back_after_a_gap_starts_over() {
        let mut s = Store::default();
        let t0 = Instant::now();
        s.apply(1, &MavMessage::BATTERY_STATUS(status(0, &[4000, 4000])), t0);
        s.apply(
            1,
            &MavMessage::SMART_BATTERY_INFO(SMART_BATTERY_INFO_DATA {
                id: 0,
                serial_number: "OLD".into(),
                ..Default::default()
            }),
            t0,
        );
        assert_eq!(s.due_asks(t0), vec![(1, 0)]);
        // Swapped while off the air: no old serial, asked again at once.
        let t1 = t0 + STALE + Duration::from_secs(1);
        s.apply(1, &MavMessage::BATTERY_STATUS(status(0, &[4000, 4000])), t1);
        assert_eq!(s.view(t1, |_| None).batteries[0].info, None);
        assert_eq!(s.due_asks(t1), vec![(1, 0)]);
    }

    #[test]
    fn pack_voltage_only_is_not_a_cell_list() {
        // One entry: the pack voltage.
        let v = status_view(&status(0, &[16_200]), 1, None);
        assert!(v.cells.is_empty());
        assert_eq!(v.cell_spread, None);
        assert_eq!(v.voltage, Some(16.2));
        // A 70 V pack split over two entries (ArduPilot does this).
        let v = status_view(&status(0, &[0xFFFE, 4466]), 1, None);
        assert!(v.cells.is_empty());
        assert!((v.voltage.unwrap() - 70.0).abs() < 1e-3);
    }

    #[test]
    fn unknown_values_are_none() {
        let mut b = status(2, &[]);
        b.current_battery = -1;
        b.current_consumed = -1;
        b.energy_consumed = -1;
        b.battery_remaining = -1;
        b.temperature = i16::MAX;
        let v = status_view(&b, 1, None);
        assert_eq!(v.voltage, None);
        assert_eq!(v.current, None);
        assert_eq!(v.used_mah, None);
        assert_eq!(v.used_wh, None);
        assert_eq!(v.remaining, None);
        assert_eq!(v.temperature, None);
        assert_eq!(v.charge_state, "unknown");
    }

    #[test]
    fn faults_and_states() {
        let mut b = status(0, &[3700, 3710]);
        b.fault_bitmask = MavBatteryFault::from_bits_truncate(4 | 16);
        b.charge_state = MavBatteryChargeState::MAV_BATTERY_CHARGE_STATE_UNHEALTHY;
        b.mode = MavBatteryMode::MAV_BATTERY_MODE_HOT_SWAP;
        b.battery_function = MavBatteryFunction::MAV_BATTERY_FUNCTION_PROPULSION;
        b.mavtype = MavBatteryType::MAV_BATTERY_TYPE_LION;
        let v = status_view(&b, 1, None);
        assert_eq!(v.faults, vec!["cell_fail", "over_temperature"]);
        assert_eq!(v.charge_state, "unhealthy");
        assert_eq!(v.mode, Some("hot_swap"));
        assert_eq!(v.function, "propulsion");
        assert_eq!(v.chemistry, "lion");
    }

    #[test]
    fn time_left_from_the_vehicle_wins() {
        let mut s = Store::default();
        let now = Instant::now();
        let mut b = status(0, &[4000, 4000]);
        b.time_remaining = 600;
        s.apply(1, &MavMessage::BATTERY_STATUS(b), now);
        let v = s.view(now, |_| Some(5000.0));
        assert_eq!(v.batteries[0].time_left, Some(600.0));
        assert_eq!(v.batteries[0].time_left_source, Some("vehicle"));
    }

    #[test]
    fn time_left_estimate_from_capacity() {
        let mut s = Store::default();
        let now = Instant::now();
        // 12.5 A, 1200 mAh used of 5000: 3800 mAh / 12.5 A = 0.304 h.
        s.apply(
            1,
            &MavMessage::BATTERY_STATUS(status(0, &[4000, 4000])),
            now,
        );
        let v = s.view(now, |id| (id == 0).then_some(5000.0));
        let b = &v.batteries[0];
        assert_eq!(b.capacity_mah, Some(5000.0));
        assert!((b.time_left.unwrap() - 1094.4).abs() < 0.1);
        assert_eq!(b.time_left_source, Some("estimate"));
        // On the ground: no estimate.
        assert_eq!(
            estimate_time_left(Some(5000.0), Some(0.0), None, Some(0.2)),
            None
        );
        assert_eq!(estimate_time_left(None, Some(0.0), None, Some(20.0)), None);
        // Used more than the capacity: zero, not negative.
        assert_eq!(
            estimate_time_left(Some(1000.0), Some(1500.0), None, Some(10.0)),
            Some(0.0)
        );
        // Use unknown: from the charge left, or nothing at all.
        assert_eq!(
            estimate_time_left(Some(5000.0), None, Some(10), Some(10.0)),
            Some(180.0)
        );
        assert_eq!(
            estimate_time_left(Some(5000.0), None, None, Some(10.0)),
            None
        );
    }

    #[test]
    fn battery_info_is_decoded_and_wins_over_smart_info() {
        let mut s = Store::default();
        let now = Instant::now();
        s.apply(
            1,
            &MavMessage::BATTERY_STATUS(status(1, &[4000, 4010])),
            now,
        );
        let info = BATTERY_INFO_DATA {
            id: 1,
            state_of_health: 93,
            cells_in_series: 2,
            cycle_count: 57,
            weight: 640,
            discharge_minimum_voltage: 3.3,
            charging_maximum_voltage: 4.2,
            nominal_voltage: 7.4,
            design_capacity: 5.2,
            full_charge_capacity: 4.9,
            manufacture_date: "01032025".into(),
            serial_number: "TB-00412".into(),
            name: "Tattu_Smart 5200".into(),
            ..Default::default()
        };
        s.apply(1, &MavMessage::BATTERY_INFO(info), now);
        let smart = SMART_BATTERY_INFO_DATA {
            id: 1,
            cycle_count: 1,
            serial_number: "OLD".into(),
            ..Default::default()
        };
        s.apply(1, &MavMessage::SMART_BATTERY_INFO(smart), now);
        let v = s.view(now, |_| None);
        let i = v.batteries[0].info.as_ref().unwrap();
        assert_eq!(i.source, "battery_info");
        assert_eq!(i.serial.as_deref(), Some("TB-00412"));
        assert_eq!(i.name.as_deref(), Some("Tattu_Smart 5200"));
        assert_eq!(i.cycles, Some(57));
        assert_eq!(i.health, Some(93));
        assert!((i.full_capacity_mah.unwrap() - 4900.0).abs() < 0.5);
        assert_eq!(i.weight_g, Some(640));
        // The info's capacity drives the estimate.
        assert!((v.batteries[0].capacity_mah.unwrap() - 4900.0).abs() < 0.5);
    }

    #[test]
    fn smart_battery_info_is_decoded() {
        let mut s = Store::default();
        let now = Instant::now();
        s.apply(
            1,
            &MavMessage::BATTERY_STATUS(status(0, &[4000, 4010])),
            now,
        );
        let smart = SMART_BATTERY_INFO_DATA {
            id: 0,
            capacity_full_specification: 16000,
            capacity_full: 15200,
            cycle_count: 211,
            serial_number: "SN12345".into(),
            device_name: "ArduPilot_SMBus".into(),
            weight: 0,
            discharge_minimum_voltage: 3000,
            charging_maximum_voltage: 4350,
            cells_in_series: 6,
            ..Default::default()
        };
        s.apply(1, &MavMessage::SMART_BATTERY_INFO(smart), now);
        let v = s.view(now, |_| Some(1.0));
        let i = v.batteries[0].info.as_ref().unwrap();
        assert_eq!(i.source, "smart_battery_info");
        assert_eq!(i.cycles, Some(211));
        assert_eq!(i.serial.as_deref(), Some("SN12345"));
        assert_eq!(i.weight_g, None);
        assert_eq!(i.cell_min_v, Some(3.0));
        assert_eq!(i.cell_max_v, Some(4.35));
        assert_eq!(v.batteries[0].capacity_mah, Some(15200.0));
    }

    #[test]
    fn info_asks_stop_after_three_tries_and_refresh_after_an_answer() {
        let mut s = Store::default();
        let t0 = Instant::now();
        s.apply(1, &MavMessage::BATTERY_STATUS(status(0, &[4000, 4000])), t0);
        s.apply(1, &MavMessage::BATTERY_STATUS(status(1, &[4000, 4000])), t0);
        assert_eq!(s.due_asks(t0), vec![(1, 0), (1, 1)]);
        // Not again right away.
        assert!(s.due_asks(t0 + Duration::from_secs(1)).is_empty());
        // Battery 1 answers.
        s.apply(
            1,
            &MavMessage::SMART_BATTERY_INFO(SMART_BATTERY_INFO_DATA {
                id: 1,
                ..Default::default()
            }),
            t0,
        );
        let mut asks = 0;
        for k in 1..=10 {
            let t = t0 + ASK_EVERY * k;
            // Keep both batteries fresh.
            s.apply(1, &MavMessage::BATTERY_STATUS(status(0, &[4000, 4000])), t);
            s.apply(1, &MavMessage::BATTERY_STATUS(status(1, &[4000, 4000])), t);
            asks += s.due_asks(t).iter().filter(|a| a.1 == 0).count();
        }
        assert_eq!(asks, (ASK_TRIES - 1) as usize);
        // The battery that answered is asked again later.
        let late = t0 + REFRESH_EVERY + Duration::from_secs(1);
        s.apply(
            1,
            &MavMessage::BATTERY_STATUS(status(1, &[4000, 4000])),
            late,
        );
        assert_eq!(s.due_asks(late), vec![(1, 1)]);
    }

    #[test]
    fn stale_batteries_drop_and_a_new_vehicle_starts_over() {
        let mut s = Store::default();
        s.for_vehicle(1);
        let t0 = Instant::now();
        s.apply(1, &MavMessage::BATTERY_STATUS(status(0, &[4000, 4000])), t0);
        assert_eq!(s.view(t0, |_| None).batteries.len(), 1);
        assert!(s
            .view(t0 + STALE + Duration::from_secs(1), |_| None)
            .batteries
            .is_empty());
        s.for_vehicle(2);
        assert!(s.view(t0, |_| None).batteries.is_empty());
        assert_eq!(s.view(t0, |_| None).sysid, 2);
    }

    #[test]
    fn capacity_param_names() {
        assert_eq!(
            capacity_param(Firmware::ArduPilot, 0).unwrap(),
            "BATT_CAPACITY"
        );
        assert_eq!(
            capacity_param(Firmware::ArduPilot, 1).unwrap(),
            "BATT2_CAPACITY"
        );
        assert_eq!(
            capacity_param(Firmware::ArduPilot, 8).unwrap(),
            "BATT9_CAPACITY"
        );
        assert_eq!(
            capacity_param(Firmware::ArduPilot, 9).unwrap(),
            "BATTA_CAPACITY"
        );
        assert_eq!(capacity_param(Firmware::Px4, 1).unwrap(), "BAT2_CAPACITY");
        assert_eq!(capacity_param(Firmware::Px4, 2), None);
    }
}
