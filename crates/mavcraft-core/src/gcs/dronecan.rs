//! DroneCAN on the active vehicle: a thread keeps ArduPilot forwarding a CAN
//! bus (`MAV_CMD_CAN_FORWARD`, refreshed before its 5 s timeout), feeds the
//! `CAN_FRAME`s to the protocol state in `crate::dronecan` and sends that
//! state's frames back. Node calls (parameters, restart, firmware) block the
//! caller until the node answers.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use serde::Serialize;

use super::Gcs;
use crate::autopilot::Firmware;
use crate::dronecan::codec::{self, dtid, NodeParam, Value};
use crate::dronecan::{Bus, FwStatus, NodeView, OutFrame, TrafficRow, MANAGEMENT_IDS};
use crate::Error;

/// Refresh forwarding well inside ArduPilot's 5 s timeout.
const REFRESH: Duration = Duration::from_secs(2);
/// After switching to a bus, forward everything this long so each node's
/// broadcasts show what it is, then only node management unless traffic is open.
const SCAN: Duration = Duration::from_secs(4);
/// With several buses and nothing in focus, watch each this long in turn.
const CYCLE: Duration = Duration::from_secs(5);

type Handles = (Arc<Mutex<Bus>>, Arc<Mutex<Control>>);

#[derive(Default)]
struct Control {
    /// Buses to watch (0-based).
    buses: Vec<u8>,
    /// Stay on this bus (a node page is open, or a call is running).
    focus: Option<u8>,
    /// Forwarding was refused or never acknowledged.
    error: Option<String>,
    watching: Option<(u8, Instant)>,
}

pub(crate) struct CanRunner {
    /// The vehicle whose CAN bus this session forwards.
    sysid: u8,
    stop: Arc<AtomicBool>,
    bus: Arc<Mutex<Bus>>,
    ctl: Arc<Mutex<Control>>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for CanRunner {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct CanBusView {
    pub bus: u8,
    /// Frames per second forwarded from it (only while watched).
    pub rate: f32,
}

#[derive(Clone, Debug, Serialize)]
pub struct CanState {
    pub open: bool,
    pub our_node: u8,
    pub watching: Option<u8>,
    pub buses: Vec<CanBusView>,
    pub nodes: Vec<NodeView>,
    pub traffic: Vec<TrafficRow>,
    pub firmware: FwStatus,
    pub error: Option<String>,
}

impl Gcs {
    /// Start watching DroneCAN `buses` (0-based CAN interfaces) on the active
    /// vehicle. ArduPilot only. Replaces a running session.
    pub fn can_open(&self, buses: Vec<u8>) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        if self.firmware() != Firmware::ArduPilot {
            return Err(Error::NotForVehicle("DroneCAN".into()));
        }
        if buses.is_empty() {
            return Err(Error::NotForVehicle("DroneCAN".into()));
        }
        let mut slot = self.inner.can.lock().unwrap();
        let old = slot.take();
        // Keep what was learnt when only the buses change.
        let bus = old
            .as_ref()
            .map(|o| o.bus.clone())
            .unwrap_or_else(|| Arc::new(Mutex::new(Bus::new(Instant::now()))));
        drop(old);
        let stop = Arc::new(AtomicBool::new(false));
        let ctl = Arc::new(Mutex::new(Control {
            buses,
            ..Default::default()
        }));
        let me = self.clone();
        let (s2, b2, c2) = (stop.clone(), bus.clone(), ctl.clone());
        let gen = self.inner.active_gen.load(Ordering::SeqCst);
        let thread = thread::Builder::new()
            .name("dronecan".into())
            .spawn(move || me.can_loop(sys, comp, gen, s2, b2, c2))
            .map_err(crate::view_only::io_err)?;
        *slot = Some(CanRunner {
            sysid: sys,
            stop,
            bus,
            ctl,
            thread: Some(thread),
        });
        Ok(())
    }

    /// Stop forwarding and forget the nodes.
    pub fn can_close(&self) {
        self.inner.can.lock().unwrap().take();
    }

    /// The nodes, bus rates, firmware progress and traffic rows after `since`.
    pub fn can_state(&self, since: u64) -> CanState {
        let slot = self.inner.can.lock().unwrap();
        let Some(r) = slot.as_ref() else {
            return CanState {
                open: false,
                our_node: 0,
                watching: None,
                buses: Vec::new(),
                nodes: Vec::new(),
                traffic: Vec::new(),
                firmware: FwStatus::default(),
                error: None,
            };
        };
        let ctl = r.ctl.lock().unwrap();
        let bus = r.bus.lock().unwrap();
        let now = Instant::now();
        CanState {
            open: true,
            our_node: bus.our_node,
            watching: ctl.watching.map(|w| w.0),
            buses: ctl
                .buses
                .iter()
                .map(|&b| CanBusView {
                    bus: b,
                    rate: if ctl.watching.map(|w| w.0) == Some(b) {
                        bus.bus_rate(b)
                    } else {
                        0.0
                    },
                })
                .collect(),
            nodes: bus.nodes(now),
            traffic: if bus.capture {
                bus.traffic_since(since)
            } else {
                Vec::new()
            },
            firmware: bus.firmware_status(),
            error: ctl.error.clone(),
        }
    }

    /// Record decoded traffic (the inspector). Forwards every frame while on.
    pub fn can_capture(&self, on: bool) {
        if let Some(r) = self.inner.can.lock().unwrap().as_ref() {
            r.bus.lock().unwrap().capture = on;
        }
    }

    /// Stay on one bus (`None`: take turns between them).
    pub fn can_focus(&self, bus: Option<u8>) {
        if let Some(r) = self.inner.can.lock().unwrap().as_ref() {
            r.ctl.lock().unwrap().focus = bus;
        }
    }

    fn can_handles(&self) -> Result<Handles, Error> {
        // A handle bound to a drone only reaches that drone's CAN session.
        self.check_expect()?;
        let slot = self.inner.can.lock().unwrap();
        let r = slot.as_ref().ok_or(Error::NotConnected)?;
        if let Some(e) = self.expect.filter(|e| *e != r.sysid) {
            return Err(Error::WrongVehicle(e));
        }
        Ok((r.bus.clone(), r.ctl.clone()))
    }

    /// Call a service on a node and wait for its answer.
    fn can_call(
        &self,
        bus: u8,
        node: u8,
        service: u8,
        payload: Vec<u8>,
        tries: u8,
    ) -> Result<Vec<u8>, Error> {
        let (b, ctl) = self.can_handles()?;
        // The node's bus must be the one forwarded; wait for the switch.
        let deadline = Instant::now() + Duration::from_secs(4);
        ctl.lock().unwrap().focus = Some(bus);
        while ctl.lock().unwrap().watching.map(|w| w.0) != Some(bus) {
            if Instant::now() > deadline {
                return Err(Error::Timeout("CAN forwarding"));
            }
            thread::sleep(Duration::from_millis(20));
        }
        let (tx, rx) = channel();
        b.lock().unwrap().request(
            bus,
            node,
            service,
            payload,
            Duration::from_millis(600),
            tries,
            Some(tx),
            Instant::now(),
        );
        match rx.recv_timeout(Duration::from_millis(600) * tries as u32 + Duration::from_secs(1)) {
            Ok(Some(p)) => Ok(p),
            _ => Err(Error::Timeout("DroneCAN node")),
        }
    }

    /// Every parameter of a node, read by index.
    pub fn can_params(&self, bus: u8, node: u8) -> Result<Vec<NodeParam>, Error> {
        let mut out = Vec::new();
        for i in 0..2000u16 {
            let r = self.can_call(
                bus,
                node,
                dtid::PARAM_GETSET,
                codec::getset_request(i, &Value::Empty, ""),
                3,
            )?;
            let p = codec::decode_getset_response(&r).ok_or(Error::BadFile("GetSet".into()))?;
            if p.name.is_empty() {
                break;
            }
            out.push(p);
        }
        Ok(out)
    }

    /// Read one parameter by name.
    pub fn can_get_param(&self, bus: u8, node: u8, name: &str) -> Result<NodeParam, Error> {
        self.can_set_param(bus, node, name, Value::Empty)
    }

    /// Write one parameter (by name) and return what the node now reports.
    pub fn can_set_param(
        &self,
        bus: u8,
        node: u8,
        name: &str,
        value: Value,
    ) -> Result<NodeParam, Error> {
        let r = self.can_call(
            bus,
            node,
            dtid::PARAM_GETSET,
            codec::getset_request(0, &value, name),
            3,
        )?;
        let p = codec::decode_getset_response(&r).ok_or(Error::BadFile("GetSet".into()))?;
        if p.name.is_empty() {
            return Err(Error::UnknownParam(name.into()));
        }
        Ok(p)
    }

    /// Save the node's parameters to its flash (`erase`: reset them to defaults).
    pub fn can_save_params(&self, bus: u8, node: u8, erase: bool) -> Result<(), Error> {
        if erase {
            self.can_require_disarmed()?;
        }
        let r = self.can_call(
            bus,
            node,
            dtid::PARAM_OPCODE,
            codec::opcode_request(erase as u8),
            2,
        )?;
        match codec::decode_opcode_response(&r) {
            Some(true) => Ok(()),
            _ => Err(Error::Rejected("opcode".into())),
        }
    }

    pub fn can_restart(&self, bus: u8, node: u8) -> Result<(), Error> {
        self.can_require_disarmed()?;
        // A node may restart before it answers; that counts.
        match self.can_call(bus, node, dtid::RESTART_NODE, codec::restart_request(), 1) {
            Ok(_) | Err(Error::Timeout(_)) => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// Start a firmware update of `node` from an image file (AP_Periph .bin).
    pub fn can_firmware(&self, bus: u8, node: u8, path: &str) -> Result<(), Error> {
        self.can_require_disarmed()?;
        let image = std::fs::read(path).map_err(crate::view_only::io_err)?;
        if image.is_empty() {
            return Err(Error::BadFile("empty".into()));
        }
        let (b, ctl) = self.can_handles()?;
        ctl.lock().unwrap().focus = Some(bus);
        b.lock().unwrap().firmware(bus, node, image, Instant::now());
        Ok(())
    }

    pub fn can_firmware_cancel(&self) {
        if let Ok((b, _)) = self.can_handles() {
            b.lock().unwrap().firmware_cancel();
        }
    }

    fn can_require_disarmed(&self) -> Result<(), Error> {
        if self.inner.state.lock().unwrap().telemetry.armed {
            Err(Error::Armed)
        } else {
            Ok(())
        }
    }

    fn can_forward(&self, sys: u8, comp: u8, bus: Option<u8>) -> Result<(), Error> {
        self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            param1: bus.map(|b| b as f32 + 1.0).unwrap_or(0.0),
            command: MavCmd::MAV_CMD_CAN_FORWARD,
            target_system: sys,
            target_component: comp,
            ..Default::default()
        }))
    }

    fn can_filter(&self, sys: u8, comp: u8, bus: u8, ids: &[u16]) {
        let mut arr = [0u16; 16];
        arr[..ids.len()].copy_from_slice(ids);
        let _ = self.send(&MavMessage::CAN_FILTER_MODIFY(CAN_FILTER_MODIFY_DATA {
            ids: arr,
            target_system: sys,
            target_component: comp,
            bus,
            operation: CanFilterOp::CAN_FILTER_REPLACE,
            num_ids: ids.len() as u8,
        }));
    }

    fn can_send(&self, sys: u8, comp: u8, frames: Vec<OutFrame>) {
        for (i, f) in frames.into_iter().enumerate() {
            let mut data = [0u8; 8];
            let n = f.data.len().min(8);
            data[..n].copy_from_slice(&f.data[..n]);
            let _ = self.send(&MavMessage::CAN_FRAME(CAN_FRAME_DATA {
                // Bit 31: extended (29-bit) frame, as ArduPilot's CANFrame expects.
                id: f.id | 0x8000_0000,
                target_system: sys,
                target_component: comp,
                bus: f.bus,
                len: n as u8,
                data,
            }));
            // ArduPilot queues 20 forwarded frames; let a long transfer drain.
            if i % 8 == 7 {
                thread::sleep(Duration::from_millis(2));
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn can_loop(
        &self,
        sys: u8,
        comp: u8,
        gen: u32,
        stop: Arc<AtomicBool>,
        bus: Arc<Mutex<Bus>>,
        ctl: Arc<Mutex<Control>>,
    ) {
        let sub = self.subscribe();
        let mut watching: Option<(u8, Instant)> = None;
        let mut refreshed = Instant::now() - REFRESH;
        let mut filtered = false;
        let mut capture_was = false;
        let mut cycle_from = Instant::now();
        let mut acked = false;
        while !stop.load(Ordering::SeqCst) {
            if self.inner.active_gen.load(Ordering::SeqCst) != gen {
                break;
            }
            let now = Instant::now();
            // Which bus to watch.
            let want = {
                let c = ctl.lock().unwrap();
                match (c.focus, watching) {
                    (Some(f), _) => Some(f),
                    (_, Some((w, _)))
                        if c.buses.len() < 2 || now.duration_since(cycle_from) < CYCLE =>
                    {
                        Some(w)
                            .filter(|w| c.buses.contains(w))
                            .or(c.buses.first().copied())
                    }
                    (_, Some((w, _))) => {
                        let i = c
                            .buses
                            .iter()
                            .position(|b| *b == w)
                            .map(|i| i + 1)
                            .unwrap_or(0);
                        c.buses.get(i % c.buses.len()).copied()
                    }
                    (_, None) => c.buses.first().copied(),
                }
            };
            if want != watching.map(|w| w.0) {
                if let Some(b) = want {
                    watching = Some((b, now));
                    cycle_from = now;
                    refreshed = now - REFRESH;
                    filtered = true; // forces the scan filter (none) below
                    acked = false;
                    ctl.lock().unwrap().watching = None;
                }
            }
            let Some((wbus, wsince)) = watching else {
                thread::sleep(Duration::from_millis(50));
                continue;
            };
            // Start or refresh forwarding. The first time on a bus, check the ACK.
            if now.duration_since(refreshed) >= REFRESH {
                refreshed = now;
                if !acked {
                    match self.command_long_inner(
                        None,
                        MavCmd::MAV_CMD_CAN_FORWARD,
                        [wbus as f32 + 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                    ) {
                        Ok(()) => {
                            acked = true;
                            let mut c = ctl.lock().unwrap();
                            c.error = None;
                            c.watching = Some((wbus, wsince));
                        }
                        Err(e) => {
                            ctl.lock().unwrap().error = Some(match e {
                                Error::Rejected(_) => "rejected".into(),
                                Error::Timeout(_) => "no_answer".into(),
                                e => e.to_string(),
                            });
                        }
                    }
                } else {
                    let _ = self.can_forward(sys, comp, Some(wbus));
                }
            }
            // Filter: everything while scanning or capturing, else node management only.
            let capture = bus.lock().unwrap().capture;
            let want_filter = !capture && now.duration_since(wsince) > SCAN;
            if acked && (want_filter != filtered || capture != capture_was) {
                self.can_filter(
                    sys,
                    comp,
                    wbus,
                    if want_filter { &MANAGEMENT_IDS } else { &[] },
                );
                filtered = want_filter;
                capture_was = capture;
            }
            // Frames in.
            let deadline = Instant::now() + Duration::from_millis(20);
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                match sub.0.recv_timeout(left) {
                    Ok(MavMessage::CAN_FRAME(f)) => {
                        let n = (f.len as usize).min(8);
                        bus.lock().unwrap().on_frame(
                            f.bus,
                            f.id & 0x1fff_ffff,
                            &f.data[..n],
                            Instant::now(),
                        );
                    }
                    Ok(MavMessage::CANFD_FRAME(f)) => {
                        let n = (f.len as usize).min(64);
                        bus.lock().unwrap().on_frame(
                            f.bus,
                            f.id & 0x1fff_ffff,
                            &f.data[..n],
                            Instant::now(),
                        );
                    }
                    Ok(_) => {}
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
            // Frames out.
            let out = {
                let mut b = bus.lock().unwrap();
                b.tick(Instant::now(), Some((wbus, wsince)));
                b.take_out()
            };
            if !out.is_empty() {
                self.can_send(sys, comp, out);
            }
        }
        // Leave the vehicle as it was: no filter, no forwarding.
        if let Some((b, _)) = watching {
            if self.inner.active_gen.load(Ordering::SeqCst) == gen {
                self.can_filter(sys, comp, b, &[]);
                let _ = self.can_forward(sys, comp, None);
            }
        }
        ctl.lock().unwrap().watching = None;
    }
}
