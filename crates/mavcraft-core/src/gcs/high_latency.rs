//! High latency (satellite) links: which links are, their byte counters, the
//! takeover when a vehicle's own link is lost, and switching the vehicle's
//! high latency mode on and off. See `crate::high_latency`.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::{MavMessage, HIGH_LATENCY2_DATA};
use mavlink::MavHeader;
use serde::Serialize;

use super::{Gcs, LinkRef};
use crate::fleet::HlRoute;
use crate::high_latency as hl;
use crate::link::Connection;
use crate::Error;

/// A vehicle known on a high latency link: system id, whether it needs the
/// link now, and its own link's connection.
type OnLink = (u8, bool, Arc<Connection>);

/// How often to ask again for high latency mode while nothing arrives.
const ASK_EVERY: Duration = Duration::from_secs(30);

#[derive(Default)]
pub(crate) struct HlLinks {
    /// Links the user marked as high latency, by URL (open or not).
    urls: BTreeSet<String>,
    /// Every open link's connection (by address) and URL.
    open: HashMap<usize, String>,
    /// Counters per high latency link URL, kept while the app runs.
    stats: HashMap<String, Counters>,
    /// High latency mode per vehicle on each link (URL, system id).
    modes: HashMap<(String, u8), Mode>,
}

/// One vehicle's high latency mode as asked over one link.
#[derive(Default, Clone, Copy)]
struct Mode {
    last_hl2: Option<Instant>,
    asked_on: Option<Instant>,
    asked_off: Option<Instant>,
}

impl Mode {
    /// The vehicle may be in high latency mode because of this link: it
    /// sends there, or it was asked to and not told to stop since. (A
    /// vehicle that was asked may never send here: the link was marked by
    /// mistake, or the mark is taken off before the first HIGH_LATENCY2.)
    fn may_be_on(&self) -> bool {
        self.last_hl2.is_some_and(|t| t.elapsed() < hl::LOST_AFTER)
            || self
                .asked_on
                .is_some_and(|on| self.asked_off.is_none_or(|off| off < on))
    }
}

#[derive(Default, Clone)]
struct Counters {
    rx_bytes: u64,
    tx_bytes: u64,
    rx_msgs: u64,
    tx_msgs: u64,
    /// Messages kept off the link (streams, downloads).
    held: u64,
    last_rx: Option<Instant>,
    last_hl2: Option<Instant>,
}

/// One high latency link, for the Connections drawer and the top bar.
#[derive(Debug, Clone, Serialize)]
pub struct HighLatencyLink {
    pub url: String,
    pub open: bool,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub rx_msgs: u64,
    pub tx_msgs: u64,
    /// Messages not sent because they don't belong on this link.
    pub held: u64,
    /// ms since anything arrived on it; None if nothing has.
    pub rx_age_ms: Option<u64>,
    /// ms since the last HIGH_LATENCY2; None if none has.
    pub hl2_age_ms: Option<u64>,
    /// High latency mode was asked for and the vehicle is sending.
    pub active: bool,
}

fn key(conn: &Connection) -> usize {
    conn as *const Connection as usize
}

fn ago(t: Option<Instant>) -> Option<u64> {
    t.map(|t| t.elapsed().as_millis() as u64)
}

impl Gcs {
    /// Mark a link (by URL, open or not) as high latency, or not. Over such a
    /// link only commands go out, and the vehicle is switched to high
    /// latency mode while its other link is lost.
    pub fn set_high_latency(&self, url: &str, on: bool) {
        // Lock order: the link list first, the high latency list after.
        let link = (!on)
            .then(|| self.open_links().into_iter().find(|l| l.url == url))
            .flatten()
            .map(|l| l.conn);
        let mut l = self.inner.hl.lock().unwrap();
        let mut told: Vec<u8> = if on {
            l.urls.insert(url.to_string());
            l.stats.entry(url.to_string()).or_default();
            Vec::new()
        } else {
            l.urls.remove(url);
            let s = l
                .modes
                .iter()
                .filter(|((u, _), m)| u == url && m.may_be_on())
                .map(|((_, s), _)| *s)
                .collect();
            l.modes.retain(|(u, _), _| u != url);
            s
        };
        drop(l);
        // Vehicles sending over it, or asked to, are told to stop: over
        // their own link while that works, else over this one.
        let mut off = Vec::new();
        // A vehicle known on this link is told; one stays in high latency
        // mode for another marked link.
        let (mut here, mut kept) = (false, false);
        {
            let mut f = self.inner.fleet.lock().unwrap();
            for (sys, e) in f.vehicles.iter_mut() {
                let own_ok = e.last_seen.elapsed() < crate::fleet::LOST_AFTER;
                let mut over = None;
                if e.link_url == url {
                    e.hl_primary = on;
                    over = Some(e.conn.clone());
                }
                if !on && e.hl.as_ref().is_some_and(|r| r.url == url) {
                    let r = e.hl.take().unwrap();
                    over = Some(if own_ok { e.conn.clone() } else { r.conn });
                }
                let Some(i) = told.iter().position(|s| s == sys) else {
                    continue;
                };
                // The command ends high latency mode on the whole vehicle,
                // and another marked link still needs it: its own link is
                // one, or its own link is lost and it reports on another.
                if (e.hl_primary && e.link_url != url) || (!own_ok && e.hl.is_some()) {
                    told.swap_remove(i);
                    kept = true;
                    continue;
                }
                here |= over.is_some();
                // Asked while its own link was lost, never heard here.
                if over.is_none() && own_ok {
                    over = Some(e.conn.clone());
                }
                if let Some(conn) = over {
                    told.swap_remove(i);
                    off.push((*sys, conn));
                }
            }
        }
        // The rest were asked over this link only: vehicles that are still
        // lost, and whatever vehicle was there before any was known (system
        // 0). System 0 reaches every vehicle on the link, so it goes alone.
        // It isn't sent when a vehicle known on this link was told, or when
        // it could reach one that stays in high latency mode.
        if let Some(conn) = link {
            if told.contains(&0) && !here && !kept {
                off.push((0, conn));
            } else {
                off.extend(
                    told.into_iter()
                        .filter(|sys| *sys != 0)
                        .map(|sys| (sys, conn.clone())),
                );
            }
        }
        for (sys, conn) in off {
            log::info!(target: "mavcraft::link", "ending high latency mode (system {sys}): {url} is no longer a high latency link");
            let _ = self.tx(&conn, &hl::control_command(sys, false));
        }
    }

    /// Mark exactly these links (by URL) as high latency.
    pub fn set_high_latency_links(&self, urls: &[String]) {
        let before: Vec<String> = self.inner.hl.lock().unwrap().urls.iter().cloned().collect();
        for u in before.iter().filter(|u| !urls.contains(u)) {
            self.set_high_latency(u, false);
        }
        for u in urls.iter().filter(|u| !before.contains(u)) {
            self.set_high_latency(u, true);
        }
    }

    /// The links marked high latency, with their counters.
    pub fn high_latency_links(&self) -> Vec<HighLatencyLink> {
        let l = self.inner.hl.lock().unwrap();
        l.urls
            .iter()
            .map(|url| {
                let c = l.stats.get(url).cloned().unwrap_or_default();
                let hl2 = ago(c.last_hl2);
                HighLatencyLink {
                    url: url.clone(),
                    open: l.open.values().any(|u| u == url),
                    rx_bytes: c.rx_bytes,
                    tx_bytes: c.tx_bytes,
                    rx_msgs: c.rx_msgs,
                    tx_msgs: c.tx_msgs,
                    held: c.held,
                    rx_age_ms: ago(c.last_rx),
                    hl2_age_ms: hl2,
                    active: hl2.is_some_and(|a| a < hl::LOST_AFTER.as_millis() as u64),
                }
            })
            .collect()
    }

    /// Zero a high latency link's byte counters (a new billing period).
    pub fn reset_high_latency_counters(&self, url: &str) {
        let mut l = self.inner.hl.lock().unwrap();
        if let Some(c) = l.stats.get_mut(url) {
            *c = Counters {
                last_rx: c.last_rx,
                last_hl2: c.last_hl2,
                ..Default::default()
            };
        }
    }

    pub(crate) fn is_hl_link(&self, url: &str) -> bool {
        self.inner.hl.lock().unwrap().urls.contains(url)
    }

    /// The active vehicle is heard over a high latency link now.
    pub fn on_high_latency(&self) -> bool {
        let sys = self.inner.target_sys.load(Ordering::SeqCst);
        sys != 0 && self.inner.fleet.lock().unwrap().on_hl(sys)
    }

    /// Parameters, missions and other downloads need a normal link.
    pub(crate) fn require_fast_link(&self) -> Result<(), Error> {
        if self.on_high_latency() {
            Err(Error::HighLatency)
        } else {
            Ok(())
        }
    }

    pub(crate) fn hl_link_opened(&self, conn: &Connection, url: &str) {
        self.inner
            .hl
            .lock()
            .unwrap()
            .open
            .insert(key(conn), url.to_string());
    }

    /// `conn` is a UAVcast direct link whose drone gives this computer view-only access.
    pub(crate) fn on_view_only_drone(&self, conn: &Connection) -> bool {
        let url = self.inner.hl.lock().unwrap().open.get(&key(conn)).cloned();
        url.and_then(|u| u.strip_prefix("uavlink:").map(crate::uavlink::is_view_only))
            .unwrap_or(false)
    }

    pub(crate) fn hl_link_closed(&self, conn: &Connection) {
        self.inner.hl.lock().unwrap().open.remove(&key(conn));
    }

    /// Before sending on `conn`: false keeps the message off a high latency
    /// link. Counts what goes out there.
    pub(crate) fn hl_may_send(&self, conn: &Connection, msg: &MavMessage) -> bool {
        let mut l = self.inner.hl.lock().unwrap();
        let Some(url) = l.open.get(&key(conn)).filter(|u| l.urls.contains(*u)) else {
            return true;
        };
        let url = url.clone();
        let c = l.stats.entry(url).or_default();
        if hl::may_send(msg) {
            c.tx_msgs += 1;
            true
        } else {
            c.held += 1;
            false
        }
    }

    /// `msg` would be kept off `conn` (a high latency link).
    pub(crate) fn hl_holds(&self, conn: &Connection, msg: &MavMessage) -> bool {
        let l = self.inner.hl.lock().unwrap();
        l.open.get(&key(conn)).is_some_and(|u| l.urls.contains(u)) && !hl::may_send(msg)
    }

    pub(crate) fn hl_count_tx(&self, conn: &Connection, bytes: usize) {
        let mut l = self.inner.hl.lock().unwrap();
        let Some(url) = l.open.get(&key(conn)).filter(|u| l.urls.contains(*u)) else {
            return;
        };
        let url = url.clone();
        l.stats.entry(url).or_default().tx_bytes += bytes as u64;
    }

    /// Count a frame received on `src` (if it is a high latency link).
    pub(crate) fn hl_count_rx(&self, src: &LinkRef, bytes: usize) {
        let mut l = self.inner.hl.lock().unwrap();
        if !l.urls.contains(&src.url) {
            return;
        }
        let c = l.stats.entry(src.url.clone()).or_default();
        c.rx_bytes += bytes as u64;
        c.rx_msgs += 1;
        c.last_rx = Some(Instant::now());
    }

    /// A HIGH_LATENCY2 arrived. Returns false when it isn't on a high
    /// latency link (then it is an ordinary message).
    pub(crate) fn high_latency_on_message(
        &self,
        hdr: &MavHeader,
        h: &HIGH_LATENCY2_DATA,
        src: &LinkRef,
    ) -> bool {
        if !self.is_hl_link(&src.url) {
            return false;
        }
        let sysid = hdr.system_id as u8;
        {
            let mut l = self.inner.hl.lock().unwrap();
            if let Some(c) = l.stats.get_mut(&src.url) {
                c.last_hl2 = Some(Instant::now());
            }
            l.modes
                .entry((src.url.clone(), sysid))
                .or_default()
                .last_hl2 = Some(Instant::now());
        }
        // Note it as the vehicle's backup route; use it only when its own
        // link is lost (or this is its own link).
        let (apply, armed) = {
            let mut f = self.inner.fleet.lock().unwrap();
            match f.vehicles.get_mut(&sysid) {
                Some(e) if e.link_id == src.id => (true, e.state.telemetry.armed),
                Some(e) if hdr.component_id == e.compid => {
                    match &mut e.hl {
                        Some(r) if r.link_id == src.id => r.last_seen = Instant::now(),
                        _ => {
                            e.hl = Some(HlRoute {
                                link_id: src.id,
                                url: src.url.clone(),
                                conn: src.conn.clone(),
                                last_seen: Instant::now(),
                            })
                        }
                    }
                    (e.hl_takeover(), e.state.telemetry.armed)
                }
                Some(_) => (false, false),
                // Heard only here so far: it joins like any vehicle.
                None => (true, false),
            }
        };
        if !apply {
            return true;
        }
        let hb = MavMessage::HEARTBEAT(hl::heartbeat_from(h, armed));
        self.on_message(*hdr, hb, Some(src));
        {
            let mut f = self.inner.fleet.lock().unwrap();
            if let Some(e) = f.vehicles.get_mut(&sysid) {
                if e.heard_on(src.id) {
                    e.state.apply_high_latency(h);
                }
            }
        }
        if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
            let mut st = self.inner.state.lock().unwrap();
            if self.inner.target_sys.load(Ordering::SeqCst) == sysid {
                st.apply_high_latency(h);
            }
        }
        true
    }

    /// Replay: a HIGH_LATENCY2 from the log while the vehicle was heard only
    /// over its high latency link.
    pub(crate) fn replay_high_latency(&self, hdr: MavHeader, h: &HIGH_LATENCY2_DATA) {
        let armed = self.inner.state.lock().unwrap().telemetry.armed;
        let hb = MavMessage::HEARTBEAT(hl::heartbeat_from(h, armed));
        self.on_message(hdr, hb, None);
        if self.inner.target_sys.load(Ordering::SeqCst) == hdr.system_id as u8 {
            self.inner.state.lock().unwrap().apply_high_latency(h);
        }
    }

    /// Once a second: on each open high latency link, ask for high latency
    /// mode while a vehicle there has no other working link (or none is
    /// known yet), and end it over the vehicle's own link once that is back.
    pub(crate) fn high_latency_tick(&self) {
        if self.is_replaying() {
            return;
        }
        if self.inner.hl.lock().unwrap().urls.is_empty() {
            return;
        }
        // Lock order: the link list first, the high latency list after.
        let open = self.open_links();
        let links: Vec<(String, Arc<Connection>)> = {
            let l = self.inner.hl.lock().unwrap();
            open.into_iter()
                .filter(|link| l.urls.contains(&link.url))
                .map(|link| (link.url, link.conn))
                .collect()
        };
        for (url, conn) in links {
            // Vehicles known on this link: (sysid, needs it, own link's
            // connection). Besides those, any vehicle whose own link is lost
            // and has no high latency route yet may be reachable here; with
            // an empty fleet, whatever vehicle is there (system 0).
            let (vehicles, unrouted): (Vec<OnLink>, Vec<u8>) = {
                let f = self.inner.fleet.lock().unwrap();
                let lost =
                    |e: &crate::fleet::Entry| e.last_seen.elapsed() > crate::fleet::LOST_AFTER;
                let known: Vec<_> = f
                    .vehicles
                    .iter()
                    .filter(|(_, e)| {
                        e.link_url == url || e.hl.as_ref().is_some_and(|r| r.url == url)
                    })
                    .map(|(s, e)| (*s, e.link_url == url || lost(e), e.conn.clone()))
                    .collect();
                let unrouted = if f.vehicles.is_empty() {
                    vec![0]
                } else {
                    f.vehicles
                        .iter()
                        .filter(|(_, e)| !e.hl_primary && e.hl.is_none() && lost(e))
                        .map(|(s, _)| *s)
                        .collect()
                };
                (known, unrouted)
            };
            let wanted: BTreeSet<u8> = vehicles
                .iter()
                .filter(|v| v.1)
                .map(|v| v.0)
                .chain(unrouted)
                .collect();
            let (on, off): (Vec<u8>, Vec<(u8, Arc<Connection>)>) = {
                let mut l = self.inner.hl.lock().unwrap();
                // The mark was taken off since the links were listed: asking
                // now would switch on what was just switched off.
                if !l.urls.contains(&url) {
                    continue;
                }
                let due = |t: Option<Instant>| t.is_none_or(|t| t.elapsed() > ASK_EVERY);
                let mut on = Vec::new();
                for sys in &wanted {
                    let m = l.modes.entry((url.clone(), *sys)).or_default();
                    let sending = m.last_hl2.is_some_and(|t| t.elapsed() < hl::STALE_AFTER);
                    if !sending && due(m.asked_on) {
                        m.asked_on = Some(Instant::now());
                        on.push(*sys);
                    }
                }
                let mut off = Vec::new();
                for (sys, need, own) in &vehicles {
                    if *need {
                        continue;
                    }
                    let m = l.modes.entry((url.clone(), *sys)).or_default();
                    if m.last_hl2.is_some_and(|t| t.elapsed() < hl::LOST_AFTER) && due(m.asked_off)
                    {
                        m.asked_off = Some(Instant::now());
                        off.push((*sys, own.clone()));
                    }
                }
                (on, off)
            };
            for sys in on {
                log::info!(target: "mavcraft::link", "asking for high latency mode on {url} (system {sys})");
                let _ = self.tx(&conn, &hl::control_command(sys, true));
            }
            for (sys, own) in off {
                log::info!(target: "mavcraft::link", "ending high latency mode (system {sys}): its own link is back");
                let _ = self.tx(&own, &hl::control_command(sys, false));
            }
        }
    }
}
