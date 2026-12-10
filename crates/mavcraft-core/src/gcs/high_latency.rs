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
    /// When high latency mode was last asked for (on) or ended (off).
    asked_on: Option<Instant>,
    asked_off: Option<Instant>,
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
        let mut l = self.inner.hl.lock().unwrap();
        if on {
            l.urls.insert(url.to_string());
            l.stats.entry(url.to_string()).or_default();
        } else {
            l.urls.remove(url);
        }
        drop(l);
        let mut f = self.inner.fleet.lock().unwrap();
        for e in f.vehicles.values_mut() {
            if e.link_url == url {
                e.hl_primary = on;
            }
            if !on && e.hl.as_ref().is_some_and(|r| r.url == url) {
                e.hl = None;
            }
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
                asked_on: c.asked_on,
                asked_off: c.asked_off,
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
        if let Some(c) = self.inner.hl.lock().unwrap().stats.get_mut(&src.url) {
            c.last_hl2 = Some(Instant::now());
        }
        let sysid = hdr.system_id as u8;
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
            // Vehicles known on this link: (sysid, needs it, own link's connection).
            // Before any is known: the vehicles whose own link is lost, or
            // whatever vehicle is there when the fleet is empty.
            let (vehicles, unknown): (Vec<OnLink>, Option<Vec<u8>>) = {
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
                let unknown = known.is_empty().then(|| {
                    if f.vehicles.is_empty() {
                        vec![0]
                    } else {
                        f.vehicles
                            .iter()
                            .filter(|(_, e)| !e.hl_primary && e.hl.is_none() && lost(e))
                            .map(|(s, _)| *s)
                            .collect()
                    }
                });
                (known, unknown)
            };
            let need = match &unknown {
                Some(lost) => !lost.is_empty(),
                None => vehicles.iter().any(|v| v.1),
            };
            let (ask_on, ask_off) = {
                let mut l = self.inner.hl.lock().unwrap();
                let c = l.stats.entry(url.clone()).or_default();
                let sending = c.last_hl2.is_some_and(|t| t.elapsed() < hl::STALE_AFTER);
                let due = |t: Option<Instant>| t.is_none_or(|t| t.elapsed() > ASK_EVERY);
                let ask_on = need && !sending && due(c.asked_on);
                let ask_off = !need
                    && c.last_hl2.is_some_and(|t| t.elapsed() < hl::LOST_AFTER)
                    && due(c.asked_off);
                if ask_on {
                    c.asked_on = Some(Instant::now());
                }
                if ask_off {
                    c.asked_off = Some(Instant::now());
                }
                (ask_on, ask_off)
            };
            if ask_on {
                let targets: Vec<u8> = match unknown {
                    Some(lost) => lost,
                    None => vehicles.iter().filter(|v| v.1).map(|v| v.0).collect(),
                };
                for sys in targets {
                    log::info!(target: "mavcraft::link", "asking for high latency mode on {url} (system {sys})");
                    let _ = self.tx(&conn, &hl::control_command(sys, true));
                }
            }
            if ask_off {
                for (sys, _, own) in &vehicles {
                    log::info!(target: "mavcraft::link", "ending high latency mode (system {sys}): its own link is back");
                    let _ = self.tx(own, &hl::control_command(*sys, false));
                }
            }
        }
    }
}
