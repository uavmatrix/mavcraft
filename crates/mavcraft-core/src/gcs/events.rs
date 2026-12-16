//! The events protocol on the link: sequence tracking with REQUEST_EVENT,
//! loading the metadata file over MAVFTP, and turning events into messages
//! and PX4's health and arming report. Only the active vehicle's autopilot.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavHeader;
use serde::Serialize;

use super::{our_sysid, wait_for, CoreEvent, Gcs, GCS_COMPID};
use crate::autopilot::Firmware;
use crate::events::{self, HealthChecks, HealthReport, Metadata, SeqAction, SeqTracker};
use crate::state::{Pushed, StatusText};
use crate::Error;

/// Events kept while the metadata loads (PX4 sends a burst at boot).
const PENDING_MAX: usize = 256;

/// Where the events metadata came from, or why there is none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MetaSource {
    /// The vehicle sends no events (ArduPilot), or nothing heard yet.
    #[default]
    None,
    Loading,
    /// The vehicle's own file, read over MAVFTP.
    Vehicle,
    /// The file bundled with the app (PX4 1.16), because the vehicle's could not be read.
    Bundled,
    Failed,
}

/// What the UI shows: the report, and how events are going.
#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct HealthStatus {
    pub sysid: u8,
    pub metadata: MetaSource,
    pub report: Option<HealthReport>,
    /// Events the vehicle no longer had when they were asked for again.
    pub lost: u32,
}

#[derive(Default)]
pub(crate) struct EventsState {
    /// Bumped on every reset, so a metadata load for an earlier link or
    /// vehicle doesn't land on this one.
    epoch: u64,
    sysid: u8,
    comp: u8,
    seq: SeqTracker,
    meta: Option<Arc<Metadata>>,
    source: MetaSource,
    pending: VecDeque<EVENT_DATA>,
    health: HealthChecks,
    last_request: Option<Instant>,
}

/// Metadata already loaded this run, by the file's CRC.
fn cache() -> &'static Mutex<HashMap<u32, Arc<Metadata>>> {
    static C: OnceLock<Mutex<HashMap<u32, Arc<Metadata>>>> = OnceLock::new();
    C.get_or_init(Default::default)
}

impl Gcs {
    /// Forget the events state: a new link, another active vehicle, a replay
    /// seek. The metadata cache (by CRC) stays.
    pub(crate) fn events_reset(&self) {
        let mut st = self.inner.events.lock().unwrap();
        let epoch = st.epoch + 1;
        *st = EventsState {
            epoch,
            ..Default::default()
        };
    }

    pub(crate) fn events_on_message(&self, hdr: &MavHeader, msg: &MavMessage) {
        if !matches!(
            msg,
            MavMessage::EVENT(_)
                | MavMessage::CURRENT_EVENT_SEQUENCE(_)
                | MavMessage::RESPONSE_EVENT_ERROR(_)
        ) {
            return;
        }
        let (sys, comp) = (hdr.system_id as u8, hdr.component_id);
        let mut st = self.inner.events.lock().unwrap();
        if st.sysid != sys || st.comp != comp {
            let epoch = st.epoch + 1;
            *st = EventsState {
                epoch,
                sysid: sys,
                comp,
                ..Default::default()
            };
        }
        let mut request = None;
        let mut deliver = None;
        match msg {
            MavMessage::EVENT(e) => match st.seq.on_event(e.sequence) {
                SeqAction::Deliver => {
                    let ours = (e.destination_system == 0 || e.destination_system == our_sysid())
                        && (e.destination_component == 0 || e.destination_component == GCS_COMPID);
                    if ours {
                        deliver = Some(e.clone());
                    }
                    request = st.seq.behind();
                }
                SeqAction::Request(s) => request = Some(s),
                SeqAction::Ignore => {}
            },
            MavMessage::CURRENT_EVENT_SEQUENCE(c) => {
                let reset = c.flags.bits() & 1 != 0;
                match st.seq.on_current(c.sequence, reset) {
                    SeqAction::Request(s) => request = Some(s),
                    // Nothing came back for the last request: ask again.
                    _ if st
                        .last_request
                        .is_some_and(|t| t.elapsed() > Duration::from_millis(500)) =>
                    {
                        request = st.seq.retry();
                    }
                    _ => {}
                }
            }
            MavMessage::RESPONSE_EVENT_ERROR(r) => {
                if let SeqAction::Request(s) =
                    st.seq.on_error(r.sequence, r.sequence_oldest_available)
                {
                    request = Some(s);
                }
            }
            _ => {}
        }
        // The vehicle speaks the events protocol: find out what its events mean.
        let start = st.source == MetaSource::None;
        if start {
            st.source = MetaSource::Loading;
        }
        let epoch = st.epoch;
        let mut out = Vec::new();
        if let Some(e) = deliver {
            match st.meta.clone() {
                Some(meta) => out.extend(Self::events_apply(&mut st, &meta, &e)),
                None => {
                    if st.pending.len() >= PENDING_MAX {
                        st.pending.pop_front();
                    }
                    st.pending.push_back(e);
                }
            }
        }
        if request.is_some() {
            st.last_request = Some(Instant::now());
        } else if st.seq.behind().is_none() {
            st.last_request = None;
        }
        drop(st);
        if let Some(seq) = request {
            if !self.is_replaying() {
                let _ = self.send(&MavMessage::REQUEST_EVENT(REQUEST_EVENT_DATA {
                    target_system: sys,
                    target_component: comp,
                    first_sequence: seq,
                    last_sequence: seq,
                }));
            }
        }
        self.events_publish(out);
        if start {
            let me = self.clone();
            thread::spawn(move || me.events_load(epoch, comp));
        }
    }

    /// Decode one event into what to publish: a message, or a new health report.
    fn events_apply(st: &mut EventsState, meta: &Metadata, e: &EVENT_DATA) -> Vec<Out> {
        let Some(d) = meta.decode(e.id, e.log_levels, &e.arguments) else {
            log::debug!("events: unknown id {:#x}", e.id);
            return Vec::new();
        };
        let mut out = Vec::new();
        if d.is_check() {
            if st.health.handle(meta, &d) {
                out.push(Out::Health);
            }
        } else if d.is_message() {
            let text = events::with_checks(meta, &d, st.health.report());
            out.push(Out::Text {
                severity: d.severity.min(7),
                text,
                detail: (!d.description.is_empty()).then(|| d.description.clone()),
            });
        }
        out
    }

    fn events_publish(&self, out: Vec<Out>) {
        let mut health = false;
        for o in out {
            match o {
                Out::Health => health = true,
                Out::Text {
                    severity,
                    text,
                    detail,
                } => {
                    let pushed = {
                        let mut state = self.inner.state.lock().unwrap();
                        let st = StatusText {
                            severity,
                            text,
                            t_ms: state.elapsed_ms(),
                            detail,
                            event: true,
                        };
                        state.push_text(st)
                    };
                    match pushed {
                        Pushed::Added(st) => self.emit(CoreEvent::StatusText(st)),
                        Pushed::Upgraded { old_text, message } => {
                            self.emit(CoreEvent::StatusTextUpdated { old_text, message })
                        }
                        Pushed::Dropped => {}
                    }
                }
            }
        }
        if health {
            self.emit(CoreEvent::HealthChecks(self.health_status()));
        }
    }

    /// The active vehicle's health and arming report (PX4).
    pub fn health_status(&self) -> HealthStatus {
        let st = self.inner.events.lock().unwrap();
        let active = self
            .inner
            .target_sys
            .load(std::sync::atomic::Ordering::SeqCst);
        if st.sysid != active {
            return HealthStatus {
                sysid: active,
                ..Default::default()
            };
        }
        HealthStatus {
            sysid: st.sysid,
            metadata: st.source,
            report: st.health.report().cloned(),
            lost: st.seq.lost,
        }
    }

    /// The failing arming checks (errors) for the mode the vehicle is in now,
    /// from its last report. Empty without a report.
    pub(crate) fn failing_checks_now(&self) -> Vec<String> {
        let mode = self.inner.state.lock().unwrap().telemetry.custom_mode;
        let active = self
            .inner
            .target_sys
            .load(std::sync::atomic::Ordering::SeqCst);
        let st = self.inner.events.lock().unwrap();
        // A report from the vehicle that was active before is not this one's.
        if st.sysid != active {
            return Vec::new();
        }
        let (Some(meta), Some(report)) = (st.meta.as_ref(), st.health.report()) else {
            return Vec::new();
        };
        let Some(group) = meta.mode_group_of(mode) else {
            return Vec::new();
        };
        let mut out: Vec<String> = Vec::new();
        for c in report.checks_for(group).filter(|c| c.severity <= 3) {
            if !out.contains(&c.text) {
                out.push(c.text.clone());
            }
        }
        out
    }

    /// Ask the vehicle to run its checks and report now (PX4 sends the report
    /// only when something changes).
    pub fn run_prearm_checks(&self) -> Result<(), Error> {
        let (sys, comp) = self.require_vehicle()?;
        self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
            command: MavCmd::MAV_CMD_RUN_PREARM_CHECKS,
            target_system: sys,
            target_component: comp,
            ..Default::default()
        }))
    }

    fn events_load(&self, epoch: u64, comp: u8) {
        let (meta, source) = match self.events_fetch(comp) {
            Ok(m) => (Some(m), MetaSource::Vehicle),
            Err(e) => {
                log::info!(
                    "events: metadata from the vehicle failed ({e}), using the bundled PX4 file"
                );
                let bundled = (self.firmware() == Firmware::Px4)
                    .then(|| {
                        static B: OnceLock<Option<Arc<Metadata>>> = OnceLock::new();
                        B.get_or_init(|| events::bundled_px4().map(Arc::new))
                            .clone()
                    })
                    .flatten();
                let source = if bundled.is_some() {
                    MetaSource::Bundled
                } else {
                    MetaSource::Failed
                };
                (bundled, source)
            }
        };
        let mut out = Vec::new();
        {
            let mut st = self.inner.events.lock().unwrap();
            if st.epoch != epoch {
                return; // another link or vehicle meanwhile
            }
            st.source = source;
            st.meta = meta.clone();
            if let Some(meta) = &meta {
                let pending: Vec<_> = st.pending.drain(..).collect();
                for e in pending {
                    out.extend(Self::events_apply(&mut st, meta, &e));
                }
            }
        }
        self.events_publish(out);
        self.emit(CoreEvent::HealthChecks(self.health_status()));
        if meta.is_some() && !self.is_replaying() {
            // The boot-time report may have gone by before we could read it.
            let _ = self.run_prearm_checks();
        }
    }

    /// Read the events metadata file from the vehicle: COMPONENT_METADATA
    /// names the general file, which names the events file.
    fn events_fetch(&self, comp: u8) -> Result<Arc<Metadata>, Error> {
        if self.is_replaying() {
            return Err(Error::NotConnected);
        }
        let (sys, _) = self.require_vehicle()?;
        let sub = self.subscribe();
        let mut general = None;
        for id in [397.0f32, 395.0, 397.0] {
            self.send(&MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
                param1: id,
                target_system: sys,
                target_component: comp,
                ..Default::default()
            }))?;
            general = wait_for(&sub, Duration::from_secs(2), |m| match m {
                MavMessage::COMPONENT_METADATA(c) => {
                    Some((c.uri.to_str().unwrap_or("").to_string(), c.file_crc))
                }
                MavMessage::COMPONENT_INFORMATION(c) => Some((
                    c.general_metadata_uri.to_str().unwrap_or("").to_string(),
                    c.general_metadata_file_crc,
                )),
                _ => None,
            })
            .filter(|(uri, _)| !uri.trim_end_matches('\0').is_empty());
            if general.is_some() {
                break;
            }
        }
        drop(sub);
        let (uri, _) = general.ok_or(Error::Timeout("component metadata"))?;
        let general = self.events_read(comp, uri.trim_end_matches('\0'))?;
        let general = crate::camera_def::decode_file(&general)?;
        let ev = events::events_uri(&general)
            .ok_or_else(|| Error::BadFile("no events in the component metadata".into()))?;
        if let Some(m) = ev
            .crc
            .and_then(|c| cache().lock().unwrap().get(&c).cloned())
        {
            return Ok(m);
        }
        let bytes = self.events_read(comp, &ev.uri)?;
        let meta = Arc::new(events::load(&bytes)?);
        if let Some(crc) = ev.crc {
            cache().lock().unwrap().insert(crc, meta.clone());
        }
        Ok(meta)
    }

    fn events_read(&self, comp: u8, uri: &str) -> Result<Vec<u8>, Error> {
        let (on, path) = events::ftp_path(uri)
            .ok_or_else(|| Error::BadFile(format!("metadata uri not supported: {uri}")))?;
        let cancel = std::sync::atomic::AtomicBool::new(false);
        match on {
            Some(c) if c != comp => self.ftp_read_component(c, &path, &cancel),
            _ => self.ftp_read(&path, &|_, _| {}, &cancel),
        }
    }
}

enum Out {
    Health,
    Text {
        severity: u8,
        text: String,
        detail: Option<String>,
    },
}
