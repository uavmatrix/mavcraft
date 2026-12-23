//! The flight logbook on the GCS: every fleet vehicle is sampled twice a
//! second, its flights are logged when it disarms, and each vehicle is asked
//! once for AUTOPILOT_VERSION so its flights go on the right aircraft (by the
//! flight controller's serial number, not the system id that many drones share).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mavlink::dialects::ardupilotmega::{
    MavCmd, MavMessage, AUTOPILOT_VERSION_DATA, COMMAND_LONG_DATA,
};
use serde::Serialize;

use super::{CoreEvent, Gcs};
use crate::logbook::{self, Book, Data, EndReason, Op, Sample, Tracker, Who};

/// AUTOPILOT_VERSION message id, for MAV_CMD_REQUEST_MESSAGE.
const MSG_AUTOPILOT_VERSION: f32 = 148.0;
/// Asks for a vehicle's serial before giving up, and the time between them.
const SERIAL_TRIES: u8 = 3;
const SERIAL_RETRY: Duration = Duration::from_secs(5);

/// A flight is ended as link lost after this long without telemetry, so a
/// vehicle that never comes back is still logged without the operator
/// disconnecting. Our own choice, not from a regulation: long enough that a
/// drone out of range for a while and back keeps one flight.
pub(crate) const SILENT_END: Duration = Duration::from_secs(600);

static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn next_generation() -> u64 {
    GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// What a fleet vehicle has said about its flight controller serial, and
/// which fleet entry it is (a new entry on the same system id is another
/// vehicle, or the same one reconnected: its flight in progress ends).
#[derive(Debug, Clone)]
pub(crate) struct FcSerial {
    /// Some(None): it answered without a serial.
    pub(crate) serial: Option<Option<String>>,
    /// Firmware version ("4.6.2") and release type (AUTOPILOT_VERSION's
    /// FIRMWARE_VERSION_TYPE: 0 dev, 64 alpha, 128 beta, 192 rc, 255 official).
    pub(crate) version: Option<(String, u8)>,
    asks: u8,
    asked: Option<Instant>,
    /// Quiet since it answered: ask again, it may be another vehicle now.
    recheck: bool,
    generation: u64,
    /// This stay of the vehicle: a new one when it may have been swapped.
    visit: u64,
    /// How often the vehicle went quiet and came back (or moved back to its
    /// own link): it may have been swapped meanwhile.
    pub(crate) gaps: u64,
}

impl Default for FcSerial {
    fn default() -> Self {
        FcSerial {
            serial: None,
            version: None,
            asks: 0,
            asked: None,
            recheck: false,
            gaps: 0,
            generation: next_generation(),
            visit: next_generation(),
        }
    }
}

impl FcSerial {
    /// Which fleet entry this is (a new one on every join).
    pub(crate) fn generation(&self) -> u64 {
        self.generation
    }

    /// This stay of the vehicle on its system id. A new one starts when it
    /// joins, when it was quiet for a while and when it answers with another
    /// serial: one visit is always one and the same vehicle.
    pub(crate) fn visit(&self) -> u64 {
        self.visit
    }

    /// The serial, unless the vehicle may have been swapped since it said so.
    pub(crate) fn sure_serial(&self) -> Option<&str> {
        self.serial
            .as_ref()
            .and_then(|s| s.as_deref())
            .filter(|_| !self.recheck)
    }

    /// The vehicle was quiet and is back. Someone may have switched one drone
    /// off and the next one on, on the same radio and with the same system id:
    /// ask for the serial again. Until it answers, it counts as the same one.
    pub(crate) fn back_after_gap(&mut self) {
        self.gaps += 1;
        self.visit = next_generation();
        self.recheck = true;
        self.asks = 0;
        self.asked = None;
    }

    /// The vehicle's AUTOPILOT_VERSION arrived (asked for by anyone).
    pub(crate) fn on_version(&mut self, v: &AUTOPILOT_VERSION_DATA) {
        let serial = logbook::fc_serial(v.uid, &v.uid2);
        // Another serial, or one where there was none (or none where there was
        // one): another vehicle. A flight still open was the old one's.
        if self.serial.as_ref().is_some_and(|old| *old != serial) {
            self.generation = next_generation();
            // After a gap it was this vehicle since the gap.
            if !self.recheck {
                self.visit = next_generation();
            }
        }
        self.serial = Some(serial);
        self.recheck = false;
        if v.flight_sw_version != 0 {
            self.version = Some((
                crate::inspector::version_text(v),
                (v.flight_sw_version & 0xff) as u8,
            ));
        }
    }

    /// Whether an answer may still come: not answered, and not given up.
    fn asking(&self, now: Instant) -> bool {
        (self.serial.is_none() || self.recheck)
            && (self.asks < SERIAL_TRIES
                || self
                    .asked
                    .is_some_and(|t| now.duration_since(t) < SERIAL_RETRY))
    }

    /// Quiet since its serial came, and it never answered again: maybe another
    /// vehicle now, which can't be told.
    fn unsure(&self, now: Instant) -> bool {
        self.recheck && self.serial.is_some() && !self.asking(now)
    }

    /// Time to ask (again)?
    fn due(&mut self, now: Instant) -> bool {
        if (self.serial.is_some() && !self.recheck) || self.asks >= SERIAL_TRIES {
            return false;
        }
        if self
            .asked
            .is_some_and(|t| now.duration_since(t) < SERIAL_RETRY)
        {
            return false;
        }
        self.asks += 1;
        self.asked = Some(now);
        true
    }
}

#[derive(Default)]
pub(crate) struct LogbookState {
    book: Book,
    /// The flight in progress of each fleet vehicle, by system id.
    trackers: BTreeMap<u8, Tracker>,
    /// Who each vehicle was when last sampled, to log a flight after it left.
    last_who: BTreeMap<u8, Who>,
    /// The fleet entry each tracker belongs to (FcSerial generation).
    generation: BTreeMap<u8, u64>,
}

/// The logbook for the UI, with the live state that isn't saved.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogbookView {
    pub data: Data,
    pub path: Option<String>,
    pub error: Option<String>,
    /// The aircraft key of each fleet vehicle now, by system id.
    pub fleet: BTreeMap<u8, String>,
    /// Vehicles still being asked for their flight controller serial: their
    /// key in `fleet` may change when they answer.
    pub asking: Vec<u8>,
    /// Vehicles that never answered again after a gap: their key in `fleet` is
    /// from before it, and may be another vehicle's.
    pub unsure: Vec<u8>,
    /// Vehicles flying now: airborne seconds so far, by system id.
    pub flying: BTreeMap<u8, f64>,
    /// Day or night of each flight under the logbook's night rule, by id.
    pub light: BTreeMap<String, logbook::Light>,
    /// Share (0 to 1) of each flight's take-off to landing that was night, by id.
    pub night: BTreeMap<String, f64>,
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Gcs {
    /// Open the logbook file (once, at startup). Until then flights are
    /// tracked but not saved.
    pub fn open_logbook(&self, path: PathBuf) {
        let book = Book::open(path, now_ms());
        if let Some(e) = &book.error {
            log::warn!("{e}");
        }
        self.inner.logbook.lock().unwrap().book = book;
        self.emit(CoreEvent::LogbookChanged);
    }

    pub fn logbook(&self) -> LogbookView {
        let (fleet, asking, unsure) = self.logbook_fleet();
        let s = self.inner.logbook.lock().unwrap();
        let rule = s.book.data.settings.night_rule;
        let mut light = BTreeMap::new();
        let mut night = BTreeMap::new();
        for f in &s.book.data.flights {
            let Some(p) = f.takeoff.or(f.landing) else {
                continue;
            };
            let l = logbook::sun::light(rule, p.lat, p.lon, f.takeoff_ms, f.landing_ms);
            let share = match l {
                logbook::Light::Day => 0.0,
                logbook::Light::Night => 1.0,
                logbook::Light::Mixed => {
                    logbook::sun::night_share(rule, p.lat, p.lon, f.takeoff_ms, f.landing_ms)
                }
            };
            light.insert(f.id.clone(), l);
            night.insert(f.id.clone(), share);
        }
        LogbookView {
            data: s.book.data.clone(),
            path: s.book.path().map(|p| p.display().to_string()),
            error: s.book.error.clone(),
            fleet,
            asking,
            unsure,
            flying: s
                .trackers
                .iter()
                .filter_map(|(sys, t)| t.air_s().map(|a| (*sys, a)))
                .collect(),
            light,
            night,
        }
    }

    /// Apply a change from the UI and save.
    pub fn logbook_apply(&self, op: Op) -> Result<(), crate::Error> {
        {
            let mut s = self.inner.logbook.lock().unwrap();
            s.book
                .data
                .apply(op, now_ms())
                .map_err(crate::Error::Rejected)?;
            s.book.save().map_err(crate::Error::Io)?;
        }
        self.emit(CoreEvent::LogbookChanged);
        Ok(())
    }

    /// End every flight in progress as it stands (the app is closing).
    pub fn logbook_close(&self) {
        let now = now_ms();
        let mut guard = self.inner.logbook.lock().unwrap();
        let s = &mut *guard;
        let trackers = std::mem::take(&mut s.trackers);
        let mut changed = false;
        for (sys, mut t) in trackers {
            if let (Some(d), Some(who)) = (t.finish(now, EndReason::LinkLost), s.last_who.get(&sys))
            {
                changed |= s.book.data.add_flight(who, d).is_some();
            }
        }
        if changed {
            let _ = s.book.save();
        }
    }

    /// Mark a link as a simulator's (demo, built-in simulator): its flights
    /// are logged as simulated.
    pub fn mark_sim_link(&self, url: &str) {
        self.inner
            .fleet
            .lock()
            .unwrap()
            .sim_links
            .insert(url.to_string());
    }

    /// The link closed: a later link at the same address may be anything.
    pub(crate) fn unmark_sim_link(&self, url: &str) {
        self.inner.fleet.lock().unwrap().sim_links.remove(url);
    }

    /// The link is one of the app's own simulators (demo, built-in simulator).
    pub fn is_sim_link(&self, url: &str) -> bool {
        self.inner.fleet.lock().unwrap().sim_links.contains(url)
    }

    /// The aircraft key of each fleet vehicle (replayed ones have none), the
    /// vehicles whose serial may still come, and those that never answered
    /// again. All from one look at the fleet, so that a key and its state
    /// belong together.
    fn logbook_fleet(&self) -> (BTreeMap<u8, String>, Vec<u8>, Vec<u8>) {
        // Nobody asks in a replay or a view-only window (see `logbook_tick`).
        let asks = !self.is_replaying()
            && !self
                .inner
                .view_only
                .load(std::sync::atomic::Ordering::Relaxed);
        let now = Instant::now();
        let mut keys = BTreeMap::new();
        let mut asking = Vec::new();
        let mut unsure = Vec::new();
        let f = self.inner.fleet.lock().unwrap();
        for (sys, e) in &f.vehicles {
            if e.link_url.starts_with("replay:") {
                continue;
            }
            keys.insert(*sys, f.logbook_who(*sys, e).key);
            if asks && e.fc.asking(now) {
                asking.push(*sys);
            }
            if asks && e.fc.unsure(now) {
                unsure.push(*sys);
            }
        }
        (keys, asking, unsure)
    }

    /// Sample every fleet vehicle, end and log flights, ask for serials.
    pub(crate) fn logbook_tick(&self) {
        // A view-only window watches someone else's flights: not this
        // operator's logbook.
        if self.is_replaying()
            || self
                .inner
                .view_only
                .load(std::sync::atomic::Ordering::Relaxed)
        {
            return;
        }
        let now = Instant::now();
        let ms = now_ms();
        let tlog = self.log_status().path;
        let mut asks = Vec::new();
        let mut samples = BTreeMap::new();
        let mut present = BTreeMap::new();
        let mut generation = BTreeMap::new();
        let mut silent = Vec::new();
        {
            let mut f = self.inner.fleet.lock().unwrap();
            for (sys, e) in f.vehicles.iter_mut() {
                if e.link_url.starts_with("replay:") {
                    continue;
                }
                if e.fc.due(now) {
                    asks.push((*sys, e.compid));
                }
                // Only fresh telemetry: a vehicle whose link is quiet keeps
                // its flight open until it is heard again (or leaves).
                if e.health == crate::fleet::LinkHealth::Ok {
                    samples.insert(*sys, Sample::from_telemetry(&e.state.snapshot()));
                } else if e.last_seen.elapsed() > SILENT_END {
                    silent.push(*sys);
                }
                generation.insert(*sys, e.fc.generation);
            }
            for (sys, e) in f.vehicles.iter() {
                if !e.link_url.starts_with("replay:") {
                    present.insert(*sys, f.logbook_who(*sys, e));
                }
            }
        }
        let mut logged = false;
        {
            let mut guard = self.inner.logbook.lock().unwrap();
            let s = &mut *guard;
            // End, as link lost and on the vehicle it was, a flight whose
            // fleet entry was replaced (disconnected and another vehicle, or
            // the same one, joined on its id) or that has been silent too long.
            let ended: Vec<u8> = s
                .trackers
                .keys()
                .filter(|sys| {
                    silent.contains(sys)
                        || matches!((s.generation.get(sys), generation.get(sys)), (Some(a), Some(b)) if a != b)
                })
                .copied()
                .collect();
            for sys in ended {
                let mut tr = s.trackers.remove(&sys).unwrap();
                if let (Some(d), Some(who)) =
                    (tr.finish(ms, EndReason::LinkLost), s.last_who.get(&sys))
                {
                    logged |= s.book.data.add_flight(who, d).is_some();
                }
            }
            for (sys, sample) in &samples {
                let tr = s.trackers.entry(*sys).or_default();
                let ended = tr.step(sample, ms, tlog.as_deref());
                let open = tr.is_open();
                if let Some(d) = ended {
                    log::info!(
                        target: "mavcraft::logbook",
                        "flight logged: vehicle {sys}, {:.0} s airborne, max {:.0} m",
                        d.air_s,
                        d.max_alt_m
                    );
                    logged |= s.book.data.add_flight(&present[sys], d).is_some();
                }
                if !open {
                    s.trackers.remove(sys);
                }
            }
            // Vehicles that left the fleet while armed: logged as they were last seen.
            let gone: Vec<u8> = s
                .trackers
                .keys()
                .filter(|k| !present.contains_key(k))
                .copied()
                .collect();
            for sys in gone {
                let mut tr = s.trackers.remove(&sys).unwrap();
                if let (Some(d), Some(who)) =
                    (tr.finish(ms, EndReason::LinkLost), s.last_who.get(&sys))
                {
                    logged |= s.book.data.add_flight(who, d).is_some();
                }
            }
            for (sys, who) in present {
                s.last_who.insert(sys, who);
            }
            s.generation = generation;
            if logged {
                if let Err(e) = s.book.save() {
                    log::warn!("logbook: {e}");
                }
            }
        }
        if logged {
            self.emit(CoreEvent::LogbookChanged);
        }
        for (sys, comp) in asks {
            let _ = self.send_to_vehicle(
                sys,
                &MavMessage::COMMAND_LONG(COMMAND_LONG_DATA {
                    param1: MSG_AUTOPILOT_VERSION,
                    command: MavCmd::MAV_CMD_REQUEST_MESSAGE,
                    target_system: sys,
                    target_component: comp,
                    ..Default::default()
                }),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serial_is_asked_three_times_five_seconds_apart() {
        let mut fc = FcSerial::default();
        let t0 = Instant::now();
        assert!(fc.asking(t0));
        assert!(fc.due(t0));
        assert!(!fc.due(t0 + Duration::from_secs(1)));
        assert!(fc.due(t0 + Duration::from_secs(5)));
        assert!(fc.due(t0 + Duration::from_secs(10)));
        // The last answer gets its time too, then it is given up.
        assert!(fc.asking(t0 + Duration::from_secs(12)));
        assert!(!fc.asking(t0 + Duration::from_secs(60)));
        assert!(!fc.due(t0 + Duration::from_secs(60)));
        let mut fc = FcSerial::default();
        fc.on_version(&AUTOPILOT_VERSION_DATA::default());
        assert!(!fc.due(t0) && !fc.asking(t0));
        assert_eq!(fc.serial, Some(None));
        assert_eq!(fc.version, None);
        fc.on_version(&AUTOPILOT_VERSION_DATA {
            flight_sw_version: (4 << 24) | (6 << 16) | (2 << 8) | 255,
            ..Default::default()
        });
        assert_eq!(fc.version, Some(("4.6.2".into(), 255)));
    }

    #[test]
    fn asks_for_the_serial_again_after_a_gap() {
        let id = |n: u64| AUTOPILOT_VERSION_DATA {
            uid: n,
            ..Default::default()
        };
        let mut fc = FcSerial::default();
        let t0 = Instant::now();
        fc.on_version(&id(1));
        let first = fc.generation();
        assert!(!fc.due(t0));
        // Quiet for a while, and the same drone answers: nothing changes.
        fc.back_after_gap();
        assert!(fc.asking(t0));
        assert!(fc.due(t0));
        fc.on_version(&id(1));
        assert!(!fc.asking(t0));
        assert!(!fc.due(t0 + Duration::from_secs(5)));
        assert_eq!(fc.generation(), first);
        // Swapped for another one: its own serial, and a new entry.
        fc.back_after_gap();
        let was = fc.serial.clone();
        assert!(fc.due(t0));
        assert_eq!(fc.serial, was);
        fc.on_version(&id(2));
        assert_ne!(fc.serial, was);
        assert_ne!(fc.generation(), first);
        // Quiet again, and no answer this time: the serial may be the last one's.
        fc.back_after_gap();
        for s in [0, 5, 10] {
            assert!(fc.due(t0 + Duration::from_secs(s)));
            assert!(!fc.unsure(t0 + Duration::from_secs(s)));
        }
        assert!(fc.unsure(t0 + Duration::from_secs(60)));
        fc.on_version(&id(2));
        assert!(!fc.unsure(t0 + Duration::from_secs(60)));
        // Swapped for one that has no serial: not the last one either.
        let second = fc.generation();
        fc.back_after_gap();
        fc.on_version(&id(0));
        assert_eq!(fc.serial, Some(None));
        assert_ne!(fc.generation(), second);
    }
}
