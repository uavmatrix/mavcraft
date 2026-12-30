//! Map tiles for the UI: one SQLite store that is both the browsing cache and
//! the home of offline tile sets, a memory cache in front of it, and polite
//! fetching from the tile servers.
//!
//! * The browsing cache is every tile that no set holds. It is bounded by a
//!   disk limit and trimmed least recently used first.
//! * A set holds the tiles of an area and zoom range. Its tiles are never
//!   trimmed, and deleting the set hands them back to the browsing cache.
//! * Fetching follows the tile servers' rules: a clear User-Agent, cache
//!   headers honoured (with ETag revalidation), at most a few connections at a
//!   time, and no requests while the network is known to be down.
//! * Sets can be exported to and imported from a `.mvxtiles` pack, and
//!   `.mbtiles` files can be imported as sets of their own.

pub mod elevation;
pub mod geo;
mod mem;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

pub use geo::Bounds;
use mem::MemCache;
pub use mem::MemTile;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("database: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("{0}")]
    Json(#[from] serde_json::Error),
    #[error("not found")]
    NotFound,
    #[error("too many tiles: {0} (at most {MAX_SET_TILES})")]
    TooLarge(u64),
    #[error("not a tile pack or MBTiles file")]
    BadFile,
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

/// The most tiles one set may plan.
pub const MAX_SET_TILES: u64 = 300_000;
/// Tiles without cache headers are kept this long before they are revalidated
/// (the OpenStreetMap tile policy's minimum).
const DEFAULT_TTL: i64 = 7 * 24 * 3600;
/// Never revalidate more often than this, whatever the headers say.
const MIN_TTL: i64 = 3600;
/// Parallel requests to tile servers while browsing.
const BROWSE_CONNECTIONS: usize = 6;
/// Parallel requests while downloading a set.
const DOWNLOAD_CONNECTIONS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Deserialize)]
pub struct TileId {
    pub layer: String,
    pub z: u8,
    pub x: u32,
    pub y: u32,
}

/// A layer the UI shows: its cache key and upstream URL template (with any API
/// token already in it). A layer without a URL is served from the store only.
#[derive(Debug, Clone, Deserialize)]
pub struct LayerUrl {
    pub key: String,
    pub url: Option<String>,
}

/// One layer of a set. `zoom_offset` maps map zoom to the layer's own zoom
/// (-1 for 512 px tiles); `max_zoom` caps it (elevation needs no more than 12).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SetLayer {
    pub key: String,
    #[serde(default)]
    pub zoom_offset: i8,
    #[serde(default)]
    pub max_zoom: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetSpec {
    pub name: String,
    pub provider: String,
    pub map_type: String,
    pub layers: Vec<SetLayer>,
    pub bounds: Bounds,
    pub min_zoom: u8,
    pub max_zoom: u8,
}

#[derive(Debug, Clone, Serialize)]
pub struct SetInfo {
    pub id: i64,
    #[serde(flatten)]
    pub spec: SetSpec,
    pub created: i64,
    /// Tiles the set should hold (for imported sets, the tiles it holds).
    pub planned: u64,
    pub tiles: u64,
    pub bytes: u64,
    /// The last download fetched everything (tiles the server doesn't have,
    /// such as open sea, are not stored and don't count against it).
    pub complete: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct CacheStats {
    /// Browsing cache: tiles no set holds.
    pub tiles: u64,
    pub bytes: u64,
    pub mem_bytes: u64,
    pub disk_limit: u64,
    pub mem_limit: u64,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Progress {
    pub set_id: i64,
    pub total: u64,
    pub done: u64,
    pub failed: u64,
    pub bytes: u64,
    pub finished: bool,
    pub cancelled: bool,
}

/// How much of an area the store already holds.
#[derive(Debug, Clone, Copy, Serialize, Default, PartialEq, Eq)]
pub struct Coverage {
    /// Tiles the area needs (what `count` returns).
    pub total: u64,
    /// Of those, tiles in the store: shown even with no network.
    pub stored: u64,
    /// Of those, tiles a set holds, which the browsing cache never trims.
    pub kept: u64,
}

/// The most tiles `stored_in` answers for in one call.
pub const MAX_STORED_QUERY: u64 = 16_384;

/// Plan a set: every tile of every layer, without duplicates.
pub fn plan(spec: &SetSpec) -> Vec<TileId> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for l in &spec.layers {
        for z in spec.min_zoom..=spec.max_zoom {
            let pz = layer_zoom(l, z);
            if !seen.insert((l.key.clone(), pz)) {
                continue;
            }
            let (x0, x1, y0, y1) = geo::tile_range(&spec.bounds, pz);
            for x in x0..=x1 {
                for y in y0..=y1 {
                    out.push(TileId {
                        layer: l.key.clone(),
                        z: pz,
                        x,
                        y,
                    });
                }
            }
        }
    }
    out
}

/// How many tiles `plan` would return, without building the list.
pub fn count(spec: &SetSpec) -> u64 {
    let mut seen = HashSet::new();
    let mut n = 0;
    for l in &spec.layers {
        for z in spec.min_zoom..=spec.max_zoom {
            let pz = layer_zoom(l, z);
            if seen.insert((l.key.clone(), pz)) {
                n += geo::tiles_at(&spec.bounds, pz);
            }
        }
    }
    n
}

/// Once per store: sets that start above a layer's highest zoom used to be
/// complete without that layer (elevation, for an area drawn zoomed in). They
/// are not complete any more, so the app offers to download what is missing.
fn reopen_sets_without_a_layer(db: &Connection) -> Result<()> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version >= 1 {
        return Ok(());
    }
    let sets: Vec<(i64, String, i64)> = db
        .prepare(
            "SELECT id, layers, min_zoom FROM sets WHERE complete = 1 AND provider != 'imported'",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<std::result::Result<_, _>>()?;
    for (id, layers, min_zoom) in sets {
        let layers: Vec<SetLayer> = serde_json::from_str(&layers).unwrap_or_default();
        if layers.iter().any(|l| {
            l.max_zoom
                .is_some_and(|m| min_zoom + l.zoom_offset as i64 > m as i64)
        }) {
            db.execute("UPDATE sets SET complete = 0 WHERE id = ?1", [id])?;
        }
    }
    db.execute_batch("PRAGMA user_version = 1")?;
    Ok(())
}

/// The layer's own zoom that a set needs at map zoom `z`: past the layer's
/// highest zoom that one, so a set that starts above it still gets the layer.
fn layer_zoom(l: &SetLayer, z: u8) -> u8 {
    let pz = (z as i16 + l.zoom_offset as i16).clamp(0, 24) as u8;
    l.max_zoom.map_or(pz, |m| pz.min(m))
}

/// A background worker: runs jobs until the store is gone or it sits idle.
fn background(store: std::sync::Weak<TileStore>) {
    loop {
        let Some(s) = store.upgrade() else { return };
        let Some(job) = s.next_job() else { return };
        s.run_job(job);
    }
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Which queue a request to a tile server waits in.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Lane {
    /// A tile the map is showing now. Newest first: after a jump across the
    /// world the new view's tiles go ahead of the old view's, which the map
    /// has already given up on.
    Browse,
    /// Revalidating stale tiles and warming tiles around other vehicles. Runs
    /// only while nothing in the browse lane waits, and leaves
    /// [`BROWSE_RESERVED`] connections free for it.
    Background,
}

/// Connections the background lane never takes, so the map always has some.
const BROWSE_RESERVED: usize = 2;

/// A counting gate that limits parallel requests to tile servers and lets
/// the newest browse request through first.
struct Gate {
    st: Mutex<GateState>,
    cv: Condvar,
    /// Connections the background lane leaves free.
    reserve: usize,
}

struct GateState {
    free: usize,
    next: u64,
    /// Tickets of waiting requests; the highest goes next.
    waiting: std::collections::BTreeSet<u64>,
}

impl Gate {
    fn new(n: usize) -> Self {
        Gate {
            st: Mutex::new(GateState {
                free: n,
                next: 0,
                waiting: Default::default(),
            }),
            cv: Condvar::new(),
            reserve: BROWSE_RESERVED.min(n.saturating_sub(1)),
        }
    }

    #[cfg(test)]
    fn enter(&self, lane: Lane) -> GateGuard<'_> {
        self.enter_as(&Ticket::new(lane))
    }

    /// Wait for a connection. The ticket can be moved to the browse lane
    /// meanwhile with [`Gate::promote`].
    fn enter_as(&self, t: &Ticket) -> GateGuard<'_> {
        let mut s = self.st.lock().unwrap();
        let lane = if t.browse.load(Ordering::SeqCst) {
            Lane::Browse
        } else {
            Lane::Background
        };
        let ticket = Self::issue(&mut s, lane);
        t.waiting.store(ticket, Ordering::SeqCst);
        s.waiting.insert(ticket);
        loop {
            // Re-read: a promotion swaps the ticket while this one waits.
            let ticket = t.waiting.load(Ordering::SeqCst);
            let floor = if ticket & BROWSE_BIT == 0 {
                self.reserve
            } else {
                0
            };
            if s.free > floor && s.waiting.last() == Some(&ticket) {
                s.waiting.remove(&ticket);
                break;
            }
            s = self.cv.wait(s).unwrap();
        }
        t.waiting.store(0, Ordering::SeqCst);
        s.free -= 1;
        drop(s);
        // The next in line may fit in a connection that is still free.
        self.cv.notify_all();
        GateGuard(self)
    }

    fn issue(s: &mut GateState, lane: Lane) -> u64 {
        s.next += 1;
        // Browse tickets all rank above background ones.
        match lane {
            Lane::Browse => BROWSE_BIT | s.next,
            Lane::Background => s.next,
        }
    }

    /// Move a waiting (or about to wait) background request to the front of
    /// the browse lane: the map now wants the tile it is fetching.
    fn promote(&self, t: &Ticket) {
        t.browse.store(true, Ordering::SeqCst);
        let mut s = self.st.lock().unwrap();
        let old = t.waiting.load(Ordering::SeqCst);
        if old != 0 && old & BROWSE_BIT == 0 && s.waiting.remove(&old) {
            let new = Self::issue(&mut s, Lane::Browse);
            t.waiting.store(new, Ordering::SeqCst);
            s.waiting.insert(new);
            drop(s);
            self.cv.notify_all();
        }
    }
}

/// Marks browse tickets, which rank above every background one.
const BROWSE_BIT: u64 = 1 << 63;

/// A request's place at the gate.
#[derive(Default)]
struct Ticket {
    /// Wants the browse lane.
    browse: AtomicBool,
    /// The ticket while waiting, else 0.
    waiting: AtomicU64,
}

impl Ticket {
    #[cfg(test)]
    fn new(lane: Lane) -> Self {
        let t = Ticket::default();
        t.browse.store(lane == Lane::Browse, Ordering::SeqCst);
        t
    }
}

struct GateGuard<'a>(&'a Gate);

impl Drop for GateGuard<'_> {
    fn drop(&mut self) {
        self.0.st.lock().unwrap().free += 1;
        self.0.cv.notify_all();
    }
}

/// A fetch in progress, so two requests for the same tile (the backdrop and
/// the sharp layer share low zooms) make one request to the server.
#[derive(Default)]
struct Flight {
    done: Mutex<Option<Option<MemTile>>>,
    cv: Condvar,
    /// Its place at the gate, so the map asking for a tile being warmed
    /// moves it to the browse lane.
    ticket: Ticket,
}

/// Work for the background threads.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
enum Job {
    /// Revalidate a stale tile the map was just given.
    Refresh(TileId),
    /// Fetch a tile the store doesn't have yet, if it still doesn't.
    Warm(TileId),
}

#[derive(Default)]
struct Background {
    /// Newest last; workers take from the end.
    queue: Vec<Job>,
    queued: HashSet<Job>,
    workers: usize,
}

/// Background worker threads.
const BG_WORKERS: usize = 2;
/// Queued background jobs beyond this are dropped, oldest first.
const BG_QUEUE: usize = 4000;

enum Fetch {
    Got {
        data: Vec<u8>,
        ctype: String,
        expires: i64,
        etag: Option<String>,
    },
    NotModified {
        expires: i64,
    },
    /// The server has no tile here (404/204), as over open sea.
    Missing,
    Failed,
}

struct Row {
    id: i64,
    data: Vec<u8>,
    ctype: String,
    expires: i64,
    etag: Option<String>,
    accessed: i64,
}

pub struct TileStore {
    db: Mutex<Connection>,
    mem: Mutex<MemCache>,
    layers: RwLock<HashMap<String, String>>,
    agent: ureq::Agent,
    gate: Gate,
    /// Tiles being fetched right now.
    inflight: Mutex<HashMap<TileId, Arc<Flight>>>,
    /// Revalidation and warming, off the map's path.
    bg: Mutex<Background>,
    bg_cv: Condvar,
    disk_limit: AtomicU64,
    mem_limit: AtomicU64,
    /// Running estimate of the browsing cache size; exact after each trim.
    cache_bytes: AtomicI64,
    inserts: AtomicU32,
    /// Per tile server: skip it until this time after a network error.
    offline_until: Mutex<HashMap<String, i64>>,
    /// The latest tile server outcome: 0 none yet, `t` answered at time t,
    /// `-t` could not be reached at time t.
    net: AtomicI64,
    /// Bumped whenever tiles are stored or removed, so the UI knows when
    /// coverage it worked out may be out of date.
    rev: AtomicU64,
}

/// For this long after a tile server can't be reached (and none has answered
/// since), the store counts as offline.
const OFFLINE_HOLD: i64 = 90;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS tiles(
  id INTEGER PRIMARY KEY,
  layer TEXT NOT NULL, z INTEGER NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL,
  data BLOB NOT NULL, ctype TEXT NOT NULL, size INTEGER NOT NULL,
  fetched INTEGER NOT NULL, expires INTEGER NOT NULL, etag TEXT, accessed INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS tiles_key ON tiles(layer, z, x, y);
CREATE INDEX IF NOT EXISTS tiles_accessed ON tiles(accessed);
CREATE TABLE IF NOT EXISTS sets(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, map_type TEXT NOT NULL,
  layers TEXT NOT NULL, north REAL, south REAL, east REAL, west REAL,
  min_zoom INTEGER NOT NULL, max_zoom INTEGER NOT NULL, created INTEGER NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS set_tiles(
  set_id INTEGER NOT NULL, tile_id INTEGER NOT NULL, PRIMARY KEY(set_id, tile_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS set_tiles_tile ON set_tiles(tile_id);
";

const PACK_SCHEMA: &str = "
CREATE TABLE pack.meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE pack.tiles(
  id INTEGER PRIMARY KEY, layer TEXT, z INTEGER, x INTEGER, y INTEGER,
  data BLOB, ctype TEXT, size INTEGER, fetched INTEGER, expires INTEGER, etag TEXT, accessed INTEGER);
CREATE TABLE pack.sets(
  id INTEGER PRIMARY KEY, name TEXT, provider TEXT, map_type TEXT, layers TEXT,
  north REAL, south REAL, east REAL, west REAL, min_zoom INTEGER, max_zoom INTEGER, created INTEGER,
  complete INTEGER);
CREATE TABLE pack.set_tiles(set_id INTEGER, tile_id INTEGER, PRIMARY KEY(set_id, tile_id)) WITHOUT ROWID;
";

const BROWSE_BYTES_SQL: &str = "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM tiles t
  WHERE NOT EXISTS (SELECT 1 FROM set_tiles s WHERE s.tile_id = t.id)";

impl TileStore {
    /// Open (or create) the store. `user_agent` names the app to tile servers.
    pub fn open(path: &Path, user_agent: &str) -> Result<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF;",
        )?;
        db.execute_batch(SCHEMA)?;
        // Stores made before sets remembered whether they were complete.
        if db.prepare("SELECT complete FROM sets LIMIT 0").is_err() {
            db.execute_batch("ALTER TABLE sets ADD COLUMN complete INTEGER NOT NULL DEFAULT 0")?;
        }
        reopen_sets_without_a_layer(&db)?;
        let bytes: i64 = db.query_row(BROWSE_BYTES_SQL, [], |r| r.get(1))?;
        let agent = ureq::Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(4)))
            .timeout_global(Some(Duration::from_secs(20)))
            .http_status_as_error(false)
            .user_agent(user_agent)
            .max_idle_connections_per_host(BROWSE_CONNECTIONS)
            .build()
            .into();
        Ok(TileStore {
            db: Mutex::new(db),
            mem: Mutex::new(MemCache::new(128 << 20)),
            layers: Default::default(),
            agent,
            gate: Gate::new(BROWSE_CONNECTIONS),
            inflight: Default::default(),
            bg: Default::default(),
            bg_cv: Condvar::new(),
            disk_limit: AtomicU64::new(1024 << 20),
            mem_limit: AtomicU64::new(128 << 20),
            cache_bytes: AtomicI64::new(bytes),
            inserts: AtomicU32::new(0),
            offline_until: Default::default(),
            net: AtomicI64::new(0),
            rev: AtomicU64::new(0),
        })
    }

    /// Browsing cache limits in MB.
    pub fn set_limits(&self, disk_mb: u64, mem_mb: u64) {
        self.disk_limit
            .store(disk_mb.max(16) << 20, Ordering::Relaxed);
        self.mem_limit.store(mem_mb.max(8) << 20, Ordering::Relaxed);
        self.mem
            .lock()
            .unwrap()
            .set_limit((mem_mb.max(8) << 20) as usize);
        let _ = self.trim();
    }

    /// Add or replace layers the UI may ask for.
    pub fn register(&self, layers: Vec<LayerUrl>) {
        let mut map = self.layers.write().unwrap();
        for l in layers {
            match l.url {
                Some(u) if !u.trim().is_empty() => {
                    map.insert(l.key, u);
                }
                _ => {
                    map.remove(&l.key);
                }
            }
        }
    }

    fn url_for(&self, id: &TileId) -> Option<String> {
        let t = self.layers.read().unwrap().get(&id.layer).cloned()?;
        Some(geo::fill_template(&t, id.z, id.x, id.y))
    }

    /// False for a while after the server of `url` could not be reached.
    fn reachable(&self, url: Option<&str>) -> bool {
        let Some(url) = url else { return false };
        match self.offline_until.lock().unwrap().get(host(url)) {
            Some(t) => *t <= now(),
            None => true,
        }
    }

    /// A tile for the map: memory, then disk, then the tile server. A cached
    /// tile is served at once even when it has expired; expired tiles are
    /// revalidated in the background when the server can be reached, so a
    /// place seen before shows straight away.
    pub fn tile(self: &Arc<Self>, id: &TileId) -> Option<MemTile> {
        let t = now();
        let url = self.url_for(id);
        let online = self.reachable(url.as_deref());
        let cached = self.mem.lock().unwrap().get(id);
        if let Some(c) = cached {
            if c.expires <= t && online {
                self.queue(Job::Refresh(id.clone()));
            }
            return Some(c);
        }
        if let Some(r) = self.row(id) {
            if t - r.accessed > 600 {
                let _ = self.db.lock().unwrap().execute(
                    "UPDATE tiles SET accessed = ?1 WHERE id = ?2",
                    params![t, r.id],
                );
            }
            if r.expires <= t && online {
                self.queue(Job::Refresh(id.clone()));
            }
            return Some(self.remember(id, r.data, &r.ctype, r.expires));
        }
        if !online {
            return None;
        }
        self.fetch_store(id, &url?, None, Lane::Browse)
    }

    /// Fetch `id` from its server into the store (revalidating `row` when
    /// given) and return it. Waits for a fetch of the same tile already under
    /// way instead of making a second request.
    fn fetch_store(&self, id: &TileId, url: &str, row: Option<Row>, lane: Lane) -> Option<MemTile> {
        let (flight, mine) = {
            let mut f = self.inflight.lock().unwrap();
            match f.get(id) {
                Some(x) => (x.clone(), false),
                None => {
                    let x = Arc::new(Flight::default());
                    f.insert(id.clone(), x.clone());
                    (x, true)
                }
            }
        };
        if !mine {
            if lane == Lane::Browse {
                self.gate.promote(&flight.ticket);
            }
            let mut d = flight.done.lock().unwrap();
            while d.is_none() {
                d = flight.cv.wait(d).unwrap();
            }
            return d.clone().flatten();
        }
        if lane == Lane::Browse {
            flight.ticket.browse.store(true, Ordering::SeqCst);
        }
        let got = self.fetch_store_now(id, url, row, &flight.ticket);
        self.inflight.lock().unwrap().remove(id);
        *flight.done.lock().unwrap() = Some(got.clone());
        flight.cv.notify_all();
        got
    }

    fn fetch_store_now(
        &self,
        id: &TileId,
        url: &str,
        row: Option<Row>,
        ticket: &Ticket,
    ) -> Option<MemTile> {
        let t = now();
        let fetched = {
            let _g = self.gate.enter_as(ticket);
            // The server may have failed for another request while this one waited.
            if !self.reachable(Some(url)) {
                Fetch::Failed
            } else {
                self.fetch(url, row.as_ref().and_then(|r| r.etag.as_deref()))
            }
        };
        match fetched {
            Fetch::Got {
                data,
                ctype,
                expires,
                etag,
            } => {
                let size = data.len() as i64;
                let res = self.upsert(id, &data, &ctype, expires, etag.as_deref());
                if res.is_ok() {
                    let grew = size - row.as_ref().map(|r| r.data.len() as i64).unwrap_or(0);
                    let total = self.cache_bytes.fetch_add(grew, Ordering::Relaxed) + grew;
                    // Trimming scans the whole cache with the database locked,
                    // which stalls every tile behind it: only when over the
                    // limit, and now and then to correct the running estimate.
                    if total as u64 > self.disk_limit.load(Ordering::Relaxed)
                        || self.inserts.fetch_add(1, Ordering::Relaxed) % 1024 == 1023
                    {
                        let _ = self.trim();
                    }
                }
                Some(self.remember(id, data, &ctype, expires))
            }
            Fetch::NotModified { expires } => {
                let r = row?;
                let _ = self.db.lock().unwrap().execute(
                    "UPDATE tiles SET expires = ?1, accessed = ?2 WHERE id = ?3",
                    params![expires, t, r.id],
                );
                Some(self.remember(id, r.data, &r.ctype, expires))
            }
            Fetch::Missing | Fetch::Failed => {
                row.map(|r| self.remember(id, r.data, &r.ctype, t + 60))
            }
        }
    }

    /// Fetch tiles the store doesn't have yet in the background, so the map
    /// shows them at once when it gets there (the area around another
    /// vehicle, before the user jumps to it). Tiles already stored, even
    /// stale ones, are left alone. Newest calls go first.
    pub fn warm(self: &Arc<Self>, ids: Vec<TileId>) {
        // Workers take the newest job first: queue backwards so the first
        // tiles (the centre) go first.
        for id in ids.into_iter().rev() {
            self.queue(Job::Warm(id));
        }
    }

    fn queue(self: &Arc<Self>, job: Job) {
        let mut bg = self.bg.lock().unwrap();
        if !bg.queued.insert(job.clone()) {
            return;
        }
        bg.queue.push(job);
        if bg.queue.len() > BG_QUEUE {
            let old = bg.queue.remove(0);
            bg.queued.remove(&old);
        }
        if bg.workers < BG_WORKERS {
            bg.workers += 1;
            let me = Arc::downgrade(self);
            std::thread::Builder::new()
                .name("tiles-bg".into())
                .spawn(move || background(me))
                .ok();
        }
        drop(bg);
        self.bg_cv.notify_one();
    }

    /// The next background job, or None once idle for a while.
    fn next_job(&self) -> Option<Job> {
        let mut bg = self.bg.lock().unwrap();
        loop {
            if let Some(j) = bg.queue.pop() {
                bg.queued.remove(&j);
                return Some(j);
            }
            let (g, to) = self
                .bg_cv
                .wait_timeout(bg, Duration::from_secs(20))
                .unwrap();
            bg = g;
            if to.timed_out() && bg.queue.is_empty() {
                bg.workers -= 1;
                return None;
            }
        }
    }

    fn run_job(&self, job: Job) {
        let (id, refresh) = match job {
            Job::Refresh(id) => (id, true),
            Job::Warm(id) => (id, false),
        };
        let Some(url) = self.url_for(&id) else { return };
        if !self.reachable(Some(&url)) {
            return;
        }
        if !refresh && (self.mem.lock().unwrap().contains(&id) || self.tile_rowid(&id).is_some()) {
            return;
        }
        let row = if refresh {
            match self.row(&id) {
                // Refreshed meanwhile: bring the memory copy up to date.
                Some(r) if r.expires > now() => {
                    self.remember(&id, r.data, &r.ctype, r.expires);
                    return;
                }
                r => r,
            }
        } else {
            None
        };
        self.fetch_store(&id, &url, row, Lane::Background);
    }

    fn remember(&self, id: &TileId, data: Vec<u8>, ctype: &str, expires: i64) -> MemTile {
        let m = MemTile {
            data: Arc::new(data),
            ctype: ctype.into(),
            expires,
        };
        self.mem.lock().unwrap().put(id.clone(), m.clone());
        m
    }

    fn row(&self, id: &TileId) -> Option<Row> {
        self.db
            .lock()
            .unwrap()
            .query_row(
                "SELECT id, data, ctype, expires, etag, accessed FROM tiles
                 WHERE layer = ?1 AND z = ?2 AND x = ?3 AND y = ?4",
                params![id.layer, id.z, id.x, id.y],
                |r| {
                    Ok(Row {
                        id: r.get(0)?,
                        data: r.get(1)?,
                        ctype: r.get(2)?,
                        expires: r.get(3)?,
                        etag: r.get(4)?,
                        accessed: r.get(5)?,
                    })
                },
            )
            .optional()
            .ok()
            .flatten()
    }

    fn tile_rowid(&self, id: &TileId) -> Option<i64> {
        self.db
            .lock()
            .unwrap()
            .query_row(
                "SELECT id FROM tiles WHERE layer = ?1 AND z = ?2 AND x = ?3 AND y = ?4",
                params![id.layer, id.z, id.x, id.y],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
    }

    fn upsert(
        &self,
        id: &TileId,
        data: &[u8],
        ctype: &str,
        expires: i64,
        etag: Option<&str>,
    ) -> Result<i64> {
        let t = now();
        let db = self.db.lock().unwrap();
        db.execute(
            "INSERT INTO tiles(layer, z, x, y, data, ctype, size, fetched, expires, etag, accessed)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?8)
             ON CONFLICT(layer, z, x, y) DO UPDATE SET data = excluded.data, ctype = excluded.ctype,
               size = excluded.size, fetched = excluded.fetched, expires = excluded.expires,
               etag = excluded.etag, accessed = excluded.accessed",
            params![
                id.layer,
                id.z,
                id.x,
                id.y,
                data,
                ctype,
                data.len() as i64,
                t,
                expires,
                etag
            ],
        )?;
        self.rev.fetch_add(1, Ordering::Relaxed);
        Ok(db.query_row(
            "SELECT id FROM tiles WHERE layer = ?1 AND z = ?2 AND x = ?3 AND y = ?4",
            params![id.layer, id.z, id.x, id.y],
            |r| r.get(0),
        )?)
    }

    fn fetch(&self, url: &str, etag: Option<&str>) -> Fetch {
        let mut req = self.agent.get(url);
        if let Some(e) = etag {
            req = req.header("If-None-Match", e);
        }
        let mut resp = match req.call() {
            Ok(r) => r,
            Err(e) => {
                log::debug!("tile fetch failed: {e}");
                // Transport error: leave this server alone for a while.
                self.offline_until
                    .lock()
                    .unwrap()
                    .insert(host(url).to_string(), now() + 20);
                self.net.store(-now(), Ordering::Relaxed);
                return Fetch::Failed;
            }
        };
        self.net.store(now(), Ordering::Relaxed);
        let status = resp.status().as_u16();
        let header = |k: &str| {
            resp.headers()
                .get(k)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        };
        let expires = now() + ttl(header("cache-control").as_deref());
        match status {
            200 => {
                let ctype = header("content-type").unwrap_or_else(|| "image/png".into());
                if !ctype.starts_with("image/") && !ctype.contains("octet-stream") {
                    return Fetch::Failed; // an error page, not a tile
                }
                let etag = header("etag");
                match resp.body_mut().with_config().limit(8 << 20).read_to_vec() {
                    Ok(data) if !data.is_empty() => Fetch::Got {
                        data,
                        ctype,
                        expires,
                        etag,
                    },
                    Ok(_) => Fetch::Missing,
                    Err(_) => Fetch::Failed,
                }
            }
            304 => Fetch::NotModified { expires },
            204 | 404 => Fetch::Missing,
            _ => Fetch::Failed,
        }
    }

    /// Trim the browsing cache to 90% of the disk limit, oldest first.
    pub fn trim(&self) -> Result<()> {
        let limit = self.disk_limit.load(Ordering::Relaxed) as i64;
        let db = self.db.lock().unwrap();
        let mut bytes: i64 = db.query_row(BROWSE_BYTES_SQL, [], |r| r.get(1))?;
        if bytes > limit {
            let target = limit / 10 * 9;
            let mut pick = db.prepare(
                "SELECT id, size FROM tiles t
                 WHERE NOT EXISTS (SELECT 1 FROM set_tiles s WHERE s.tile_id = t.id)
                 ORDER BY accessed LIMIT 500",
            )?;
            while bytes > target {
                let batch: Vec<(i64, i64)> = pick
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<std::result::Result<_, _>>()?;
                if batch.is_empty() {
                    break;
                }
                for (id, size) in batch {
                    db.execute("DELETE FROM tiles WHERE id = ?1", [id])?;
                    self.rev.fetch_add(1, Ordering::Relaxed);
                    bytes -= size;
                    if bytes <= target {
                        break;
                    }
                }
            }
        }
        self.cache_bytes.store(bytes, Ordering::Relaxed);
        Ok(())
    }

    pub fn stats(&self) -> Result<CacheStats> {
        let (tiles, bytes): (i64, i64) =
            self.db
                .lock()
                .unwrap()
                .query_row(BROWSE_BYTES_SQL, [], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(CacheStats {
            tiles: tiles as u64,
            bytes: bytes as u64,
            mem_bytes: self.mem.lock().unwrap().bytes() as u64,
            disk_limit: self.disk_limit.load(Ordering::Relaxed),
            mem_limit: self.mem_limit.load(Ordering::Relaxed),
        })
    }

    /// Empty the browsing cache. Tiles that sets hold stay.
    pub fn clear_cache(&self) -> Result<()> {
        {
            let db = self.db.lock().unwrap();
            db.execute(
                "DELETE FROM tiles WHERE NOT EXISTS (SELECT 1 FROM set_tiles s WHERE s.tile_id = tiles.id)",
                [],
            )?;
            db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?;
        }
        self.mem.lock().unwrap().clear();
        self.cache_bytes.store(0, Ordering::Relaxed);
        self.rev.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    /// Whether tile servers can be reached: `Some(false)` when the latest
    /// request failed at the network level within the last 90 s, `Some(true)` once one has answered, `None` before any
    /// request.
    pub fn network(&self) -> Option<bool> {
        net_state(self.net.load(Ordering::Relaxed), now())
    }

    /// Changes whenever tiles are stored or removed.
    pub fn revision(&self) -> u64 {
        self.rev.load(Ordering::Relaxed)
    }

    /// How much of `spec`'s area and zooms is in the store, per tile and
    /// without duplicates (the same tiles `plan` lists).
    pub fn coverage(&self, spec: &SetSpec) -> Result<Coverage> {
        let db = self.db.lock().unwrap();
        let mut q = db.prepare_cached(
            "SELECT COUNT(*),
                    COALESCE(SUM(EXISTS (SELECT 1 FROM set_tiles s WHERE s.tile_id = t.id)), 0)
             FROM tiles t
             WHERE layer = ?1 AND z = ?2 AND x BETWEEN ?3 AND ?4 AND y BETWEEN ?5 AND ?6",
        )?;
        let mut seen = HashSet::new();
        let mut c = Coverage::default();
        for l in &spec.layers {
            for z in spec.min_zoom..=spec.max_zoom {
                let pz = layer_zoom(l, z);
                if !seen.insert((l.key.clone(), pz)) {
                    continue;
                }
                let (x0, x1, y0, y1) = geo::tile_range(&spec.bounds, pz);
                c.total += (x1 - x0 + 1) as u64 * (y1 - y0 + 1) as u64;
                let (n, k): (i64, i64) = q.query_row(params![l.key, pz, x0, x1, y0, y1], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })?;
                c.stored += n as u64;
                c.kept += k as u64;
            }
        }
        Ok(c)
    }

    /// The tiles of one layer and zoom, inside the inclusive x and y ranges,
    /// that the store holds, as (x, y). At most [`MAX_STORED_QUERY`] tiles
    /// may be asked for at once.
    pub fn stored_in(
        &self,
        layer: &str,
        z: u8,
        (x0, x1): (u32, u32),
        (y0, y1): (u32, u32),
    ) -> Result<Vec<(u32, u32)>> {
        if x1 < x0 || y1 < y0 {
            return Ok(vec![]);
        }
        let n = (x1 - x0 + 1) as u64 * (y1 - y0 + 1) as u64;
        if n > MAX_STORED_QUERY {
            return Err(Error::TooLarge(n));
        }
        let db = self.db.lock().unwrap();
        let mut q = db.prepare_cached(
            "SELECT x, y FROM tiles
             WHERE layer = ?1 AND z = ?2 AND x BETWEEN ?3 AND ?4 AND y BETWEEN ?5 AND ?6",
        )?;
        let rows = q.query_map(params![layer, z, x0, x1, y0, y1], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
        Ok(rows.collect::<std::result::Result<_, _>>()?)
    }

    // ------------------------------------------------------------ sets

    /// A set whose first layer (the map itself) has no tile at all is never
    /// complete: the server answered "no such tile" for every one, as it does
    /// for a mistyped address or an area it doesn't cover.
    pub fn sets(&self) -> Result<Vec<SetInfo>> {
        let db = self.db.lock().unwrap();
        let mut q = db.prepare(
            "SELECT s.id, s.name, s.provider, s.map_type, s.layers, s.north, s.south, s.east, s.west,
                    s.min_zoom, s.max_zoom, s.created,
                    s.complete AND (s.provider = 'imported' OR EXISTS
                      (SELECT 1 FROM set_tiles st JOIN tiles t ON t.id = st.tile_id
                       WHERE st.set_id = s.id AND t.layer = json_extract(s.layers, '$[0].key'))),
                    (SELECT COUNT(*) FROM set_tiles st WHERE st.set_id = s.id),
                    (SELECT COALESCE(SUM(t.size), 0) FROM set_tiles st JOIN tiles t ON t.id = st.tile_id
                       WHERE st.set_id = s.id)
             FROM sets s ORDER BY s.created",
        )?;
        let rows = q.query_map([], |r| {
            let layers: String = r.get(4)?;
            Ok((
                r.get::<_, i64>(0)?,
                SetSpec {
                    name: r.get(1)?,
                    provider: r.get(2)?,
                    map_type: r.get(3)?,
                    layers: serde_json::from_str(&layers).unwrap_or_default(),
                    bounds: Bounds {
                        north: r.get(5)?,
                        south: r.get(6)?,
                        east: r.get(7)?,
                        west: r.get(8)?,
                    },
                    min_zoom: r.get(9)?,
                    max_zoom: r.get(10)?,
                },
                r.get::<_, i64>(11)?,
                r.get::<_, i64>(13)?,
                r.get::<_, i64>(14)?,
                r.get::<_, bool>(12)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, spec, created, tiles, bytes, complete) = row?;
            let planned = if spec.provider == "imported" {
                tiles as u64
            } else {
                count(&spec)
            };
            out.push(SetInfo {
                id,
                spec,
                created,
                planned,
                tiles: tiles as u64,
                bytes: bytes as u64,
                complete,
            });
        }
        Ok(out)
    }

    fn set_spec(&self, id: i64) -> Result<SetSpec> {
        self.sets()?
            .into_iter()
            .find(|s| s.id == id)
            .map(|s| s.spec)
            .ok_or(Error::NotFound)
    }

    pub fn create_set(&self, spec: &SetSpec) -> Result<i64> {
        let n = count(spec);
        if n > MAX_SET_TILES {
            return Err(Error::TooLarge(n));
        }
        let db = self.db.lock().unwrap();
        insert_set(&db, spec, now())
    }

    /// Change a set's name, area or zoom range. Tiles outside the new plan are
    /// handed back to the browsing cache; download again to fill new ones.
    pub fn update_set(&self, id: i64, spec: &SetSpec) -> Result<()> {
        let old = self.set_spec(id)?;
        let n = count(spec);
        if old.provider != "imported" && n > MAX_SET_TILES {
            return Err(Error::TooLarge(n));
        }
        let db = self.db.lock().unwrap();
        db.execute(
            "UPDATE sets SET name = ?1, north = ?2, south = ?3, east = ?4, west = ?5,
               min_zoom = ?6, max_zoom = ?7, complete = (provider = 'imported') WHERE id = ?8",
            params![
                spec.name,
                spec.bounds.north,
                spec.bounds.south,
                spec.bounds.east,
                spec.bounds.west,
                spec.min_zoom,
                spec.max_zoom,
                id
            ],
        )?;
        if old.provider == "imported" {
            return Ok(());
        }
        let keep: HashSet<TileId> = plan(&SetSpec {
            layers: old.layers,
            ..spec.clone()
        })
        .into_iter()
        .collect();
        let mut q = db.prepare(
            "SELECT t.id, t.layer, t.z, t.x, t.y FROM set_tiles s JOIN tiles t ON t.id = s.tile_id
             WHERE s.set_id = ?1",
        )?;
        let drop: Vec<i64> = q
            .query_map([id], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    TileId {
                        layer: r.get(1)?,
                        z: r.get(2)?,
                        x: r.get(3)?,
                        y: r.get(4)?,
                    },
                ))
            })?
            .filter_map(|r| r.ok())
            .filter(|(_, t)| !keep.contains(t))
            .map(|(i, _)| i)
            .collect();
        for t in drop {
            db.execute(
                "DELETE FROM set_tiles WHERE set_id = ?1 AND tile_id = ?2",
                params![id, t],
            )?;
        }
        Ok(())
    }

    /// Delete a set. Its tiles go back to the browsing cache.
    pub fn delete_set(&self, id: i64) -> Result<()> {
        {
            let db = self.db.lock().unwrap();
            db.execute("DELETE FROM set_tiles WHERE set_id = ?1", [id])?;
            db.execute("DELETE FROM sets WHERE id = ?1", [id])?;
        }
        self.trim()
    }

    /// Fetch every tile the set is missing. Blocks until done or cancelled;
    /// `progress` is called about four times a second and once at the end.
    pub fn download_set(
        &self,
        id: i64,
        cancel: &AtomicBool,
        progress: &(dyn Fn(Progress) + Sync),
    ) -> Result<Progress> {
        let spec = self.set_spec(id)?;
        let tiles = plan(&spec);
        let total = tiles.len() as u64;
        let queue = Mutex::new(tiles.into_iter());
        let done = AtomicU64::new(0);
        let failed = AtomicU64::new(0);
        let bytes = AtomicU64::new(0);
        let last = Mutex::new(Instant::now());
        let snapshot = |finished: bool| Progress {
            set_id: id,
            total,
            done: done.load(Ordering::Relaxed),
            failed: failed.load(Ordering::Relaxed),
            bytes: bytes.load(Ordering::Relaxed),
            finished,
            cancelled: cancel.load(Ordering::Relaxed),
        };
        progress(snapshot(false));
        std::thread::scope(|s| {
            for _ in 0..DOWNLOAD_CONNECTIONS {
                s.spawn(|| loop {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    let Some(t) = queue.lock().unwrap().next() else {
                        break;
                    };
                    let ok = self.download_one(id, &t, &bytes);
                    if ok {
                        done.fetch_add(1, Ordering::Relaxed);
                    } else {
                        failed.fetch_add(1, Ordering::Relaxed);
                    }
                    let mut l = last.lock().unwrap();
                    if l.elapsed() >= Duration::from_millis(250) {
                        *l = Instant::now();
                        drop(l);
                        progress(snapshot(false));
                    }
                });
            }
        });
        let p = snapshot(true);
        if p.failed == 0 && !p.cancelled {
            self.db
                .lock()
                .unwrap()
                .execute("UPDATE sets SET complete = 1 WHERE id = ?1", [id])?;
        }
        progress(p.clone());
        Ok(p)
    }

    fn download_one(&self, set: i64, t: &TileId, bytes: &AtomicU64) -> bool {
        let rowid = match self.tile_rowid(t) {
            Some(r) => Some(r),
            None => {
                let Some(url) = self.url_for(t) else {
                    return false;
                };
                match self.fetch(&url, None) {
                    Fetch::Got {
                        data,
                        ctype,
                        expires,
                        etag,
                    } => {
                        bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
                        self.upsert(t, &data, &ctype, expires, etag.as_deref()).ok()
                    }
                    // Nothing to keep here (open sea, outside coverage).
                    Fetch::Missing => return true,
                    _ => return false,
                }
            }
        };
        let Some(rowid) = rowid else { return false };
        self.db
            .lock()
            .unwrap()
            .execute(
                "INSERT OR IGNORE INTO set_tiles(set_id, tile_id) VALUES (?1, ?2)",
                params![set, rowid],
            )
            .is_ok()
    }

    // ------------------------------------------------------------ packs

    /// Write sets and their tiles to a `.mvxtiles` pack.
    pub fn export(&self, ids: &[i64], path: &Path) -> Result<()> {
        if path.exists() {
            std::fs::remove_file(path)?;
        }
        let db = self.db.lock().unwrap();
        db.execute("ATTACH DATABASE ?1 AS pack", [path.to_string_lossy()])?;
        let res = export_into_pack(&db, ids);
        db.execute("DETACH DATABASE pack", [])?;
        res
    }

    /// Import a `.mvxtiles` pack or an `.mbtiles` file. Returns the new set ids.
    pub fn import(&self, path: &Path) -> Result<Vec<i64>> {
        let db = self.db.lock().unwrap();
        db.execute("ATTACH DATABASE ?1 AS pack", [path.to_string_lossy()])?;
        let res = import_from_pack(&db, path);
        db.execute("DETACH DATABASE pack", [])?;
        res
    }
}

fn export_into_pack(db: &Connection, ids: &[i64]) -> Result<()> {
    db.execute_batch(PACK_SCHEMA)?;
    db.execute(
        "INSERT INTO pack.meta VALUES ('format', 'mavcraft-tiles'), ('version', '1')",
        [],
    )?;
    for id in ids {
        db.execute(
            "INSERT INTO pack.sets SELECT * FROM sets WHERE id = ?1",
            [id],
        )?;
        db.execute(
            "INSERT OR IGNORE INTO pack.tiles SELECT t.* FROM tiles t
                     JOIN set_tiles s ON s.tile_id = t.id WHERE s.set_id = ?1",
            [id],
        )?;
        db.execute(
            "INSERT INTO pack.set_tiles SELECT * FROM set_tiles WHERE set_id = ?1",
            [id],
        )?;
    }
    Ok(())
}

fn import_from_pack(db: &Connection, path: &Path) -> Result<Vec<i64>> {
    let has = |name: &str| -> bool {
        db.query_row(
            "SELECT 1 FROM pack.sqlite_master WHERE name = ?1",
            [name],
            |_| Ok(()),
        )
        .is_ok()
    };
    if has("meta") && has("set_tiles") {
        import_pack(db)
    } else if has("metadata") && has("tiles") {
        let name = path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "MBTiles".into());
        import_mbtiles(db, &name).map(|id| vec![id])
    } else {
        Err(Error::BadFile)
    }
}

fn insert_set(db: &Connection, spec: &SetSpec, created: i64) -> Result<i64> {
    db.execute(
        "INSERT INTO sets(name, provider, map_type, layers, north, south, east, west, min_zoom, max_zoom, created)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            spec.name,
            spec.provider,
            spec.map_type,
            serde_json::to_string(&spec.layers)?,
            spec.bounds.north,
            spec.bounds.south,
            spec.bounds.east,
            spec.bounds.west,
            spec.min_zoom,
            spec.max_zoom,
            created
        ],
    )?;
    Ok(db.last_insert_rowid())
}

fn import_pack(db: &Connection) -> Result<Vec<i64>> {
    let format: String = db
        .query_row("SELECT v FROM pack.meta WHERE k = 'format'", [], |r| {
            r.get(0)
        })
        .map_err(|_| Error::BadFile)?;
    // "oxide-tiles": packs exported before the app was renamed to MavCraft.
    if format != "mavcraft-tiles" && format != "oxide-tiles" {
        return Err(Error::BadFile);
    }
    let old: Vec<i64> = db
        .prepare("SELECT id FROM pack.sets ORDER BY id")?
        .query_map([], |r| r.get(0))?
        .collect::<std::result::Result<_, _>>()?;
    let mut ids = Vec::new();
    for o in old {
        db.execute(
            "INSERT INTO sets(name, provider, map_type, layers, north, south, east, west, min_zoom, max_zoom, created, complete)
             SELECT name, provider, map_type, layers, north, south, east, west, min_zoom, max_zoom, created,
                    COALESCE(complete, 0)
             FROM pack.sets WHERE id = ?1",
            [o],
        )?;
        let id = db.last_insert_rowid();
        db.execute(
            "INSERT OR IGNORE INTO tiles(layer, z, x, y, data, ctype, size, fetched, expires, etag, accessed)
             SELECT pt.layer, pt.z, pt.x, pt.y, pt.data, pt.ctype, pt.size, pt.fetched, pt.expires, pt.etag, pt.accessed
             FROM pack.tiles pt JOIN pack.set_tiles ps ON ps.tile_id = pt.id WHERE ps.set_id = ?1",
            [o],
        )?;
        db.execute(
            "INSERT OR IGNORE INTO set_tiles(set_id, tile_id)
             SELECT ?1, t.id FROM pack.set_tiles ps JOIN pack.tiles pt ON pt.id = ps.tile_id
             JOIN tiles t ON t.layer = pt.layer AND t.z = pt.z AND t.x = pt.x AND t.y = pt.y
             WHERE ps.set_id = ?2",
            params![id, o],
        )?;
        ids.push(id);
    }
    Ok(ids)
}

fn import_mbtiles(db: &Connection, file_name: &str) -> Result<i64> {
    let meta = |k: &str| -> Option<String> {
        db.query_row(
            "SELECT value FROM pack.metadata WHERE name = ?1",
            [k],
            |r| r.get(0),
        )
        .ok()
    };
    let name = meta("name").unwrap_or_else(|| file_name.to_string());
    let format = meta("format").unwrap_or_else(|| "png".into());
    let ctype = match format.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "png" => "image/png",
        _ => return Err(Error::BadFile), // vector tiles (pbf) can't be shown as raster
    };
    let (zmin, zmax): (Option<i64>, Option<i64>) = db.query_row(
        "SELECT MIN(zoom_level), MAX(zoom_level) FROM pack.tiles",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let (Some(zmin), Some(zmax)) = (zmin, zmax) else {
        return Err(Error::BadFile);
    };
    let bounds = meta("bounds")
        .and_then(|b| {
            let v: Vec<f64> = b.split(',').filter_map(|x| x.trim().parse().ok()).collect();
            (v.len() == 4).then(|| Bounds {
                west: v[0],
                south: v[1],
                east: v[2],
                north: v[3],
            })
        })
        .unwrap_or(Bounds {
            north: 85.0,
            south: -85.0,
            east: 180.0,
            west: -180.0,
        });
    let t = now();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let key = format!("mb-{:x}", nanos & 0xffff_ffff_ffff);
    let spec = SetSpec {
        name,
        provider: "imported".into(),
        map_type: format,
        layers: vec![SetLayer {
            key: key.clone(),
            zoom_offset: 0,
            max_zoom: None,
        }],
        bounds,
        min_zoom: zmin as u8,
        max_zoom: zmax as u8,
    };
    let id = insert_set(db, &spec, t)?;
    db.execute("UPDATE sets SET complete = 1 WHERE id = ?1", [id])?;
    db.execute(
        "INSERT OR IGNORE INTO tiles(layer, z, x, y, data, ctype, size, fetched, expires, etag, accessed)
         SELECT ?1, zoom_level, tile_column, (1 << zoom_level) - 1 - tile_row, tile_data, ?2,
                length(tile_data), ?3, ?4, NULL, ?3 FROM pack.tiles",
        params![key, ctype, t, i64::MAX],
    )?;
    db.execute(
        "INSERT OR IGNORE INTO set_tiles(set_id, tile_id) SELECT ?1, id FROM tiles WHERE layer = ?2",
        params![id, key],
    )?;
    Ok(id)
}

fn net_state(latest: i64, now: i64) -> Option<bool> {
    match latest {
        0 => None,
        t if t > 0 => Some(true),
        t if now + t < OFFLINE_HOLD => Some(false),
        _ => None,
    }
}

fn host(url: &str) -> &str {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    rest.split(['/', '?']).next().unwrap_or(rest)
}

/// Seconds to keep a tile, from its Cache-Control header.
fn ttl(cache_control: Option<&str>) -> i64 {
    let Some(cc) = cache_control else {
        return DEFAULT_TTL;
    };
    let max_age = cc
        .split(',')
        .filter_map(|p| p.trim().strip_prefix("max-age="))
        .find_map(|v| v.trim().parse::<i64>().ok());
    match max_age {
        Some(s) => s.max(MIN_TTL),
        None if cc.contains("no-cache") || cc.contains("no-store") => MIN_TTL,
        None => DEFAULT_TTL,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (Arc<TileStore>, tempdir::Dir) {
        let d = tempdir::Dir::new();
        let s = TileStore::open(&d.0.join("tiles.db"), "mavcraft-test").unwrap();
        (Arc::new(s), d)
    }

    mod tempdir {
        pub struct Dir(pub std::path::PathBuf);
        impl Dir {
            pub fn new() -> Self {
                let p = std::env::temp_dir().join(format!(
                    "mvxtiles-{}-{:?}",
                    std::process::id(),
                    std::thread::current().id()
                ));
                let _ = std::fs::remove_dir_all(&p);
                std::fs::create_dir_all(&p).unwrap();
                Dir(p)
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    fn spec(layers: Vec<SetLayer>) -> SetSpec {
        SetSpec {
            name: "Test".into(),
            provider: "kartverket".into(),
            map_type: "street".into(),
            layers,
            bounds: Bounds {
                north: 59.92,
                south: 59.90,
                east: 10.76,
                west: 10.74,
            },
            min_zoom: 10,
            max_zoom: 14,
        }
    }

    fn layer(key: &str) -> SetLayer {
        SetLayer {
            key: key.into(),
            zoom_offset: 0,
            max_zoom: None,
        }
    }

    #[test]
    fn plan_matches_count_and_dedups() {
        let s = spec(vec![
            layer("a"),
            SetLayer {
                key: "e".into(),
                zoom_offset: 0,
                max_zoom: Some(12),
            },
            SetLayer {
                key: "h".into(),
                zoom_offset: -1,
                max_zoom: None,
            },
        ]);
        assert_eq!(plan(&s).len() as u64, count(&s));
        assert!(plan(&s).iter().all(|t| t.layer != "e" || t.z <= 12));
        assert!(plan(&s).iter().any(|t| t.layer == "h" && t.z == 9));
    }

    #[test]
    fn a_set_saved_without_a_layer_is_offered_again_once() {
        let d = tempdir::Dir::new();
        let path = d.0.join("tiles.db");
        let elevation = SetLayer {
            key: "e".into(),
            zoom_offset: 0,
            max_zoom: Some(12),
        };
        let mut zoomed_in = spec(vec![layer("a"), elevation]);
        (zoomed_in.min_zoom, zoomed_in.max_zoom) = (13, 18);
        let wide = spec(zoomed_in.layers.clone());
        {
            let s = TileStore::open(&path, "mavcraft-test").unwrap();
            for sp in [&zoomed_in, &wide] {
                let id = s.create_set(sp).unwrap();
                let tile = put(&s, &plan(sp)[0], 100);
                s.db.lock()
                    .unwrap()
                    .execute("INSERT INTO set_tiles VALUES (?1, ?2)", [id, tile])
                    .unwrap();
            }
            let db = s.db.lock().unwrap();
            db.execute_batch("UPDATE sets SET complete = 1; PRAGMA user_version = 0")
                .unwrap();
        }
        let complete = |s: &TileStore| -> Vec<(u8, bool)> {
            let sets = s.sets().unwrap();
            sets.iter().map(|x| (x.spec.min_zoom, x.complete)).collect()
        };
        {
            let s = TileStore::open(&path, "mavcraft-test").unwrap();
            assert_eq!(complete(&s), [(13, false), (10, true)]);
            let db = s.db.lock().unwrap();
            db.execute_batch("UPDATE sets SET complete = 1").unwrap();
        }
        // Downloaded again: it stays complete.
        let s = TileStore::open(&path, "mavcraft-test").unwrap();
        assert_eq!(complete(&s), [(13, true), (10, true)]);
    }

    #[test]
    fn a_set_above_a_layers_highest_zoom_still_gets_it() {
        let elevation = SetLayer {
            key: "e".into(),
            zoom_offset: 0,
            max_zoom: Some(12),
        };
        let mut s = spec(vec![layer("a"), elevation]);
        s.min_zoom = 13;
        s.max_zoom = 18;
        let tiles = plan(&s);
        let zooms: HashSet<u8> = tiles
            .iter()
            .filter(|t| t.layer == "e")
            .map(|t| t.z)
            .collect();
        assert_eq!(zooms, HashSet::from([12]));
        assert_eq!(tiles.len() as u64, count(&s));
        let (st, _d) = store();
        assert_eq!(st.coverage(&s).unwrap().total, count(&s));
    }

    #[test]
    fn ttl_rules() {
        assert_eq!(ttl(None), DEFAULT_TTL);
        assert_eq!(ttl(Some("max-age=43200,s-maxage=300")), 43200);
        assert_eq!(ttl(Some("max-age=10")), MIN_TTL);
        assert_eq!(ttl(Some("no-cache")), MIN_TTL);
        assert_eq!(host("https://a.tile.org/1/2/3.png"), "a.tile.org");
        assert_eq!(host("https://x.com?k=1"), "x.com");
    }

    fn put(s: &TileStore, id: &TileId, n: usize) -> i64 {
        s.upsert(id, &vec![1; n], "image/png", now() + 1000, None)
            .unwrap()
    }

    fn tid(layer: &str, z: u8, x: u32, y: u32) -> TileId {
        TileId {
            layer: layer.into(),
            z,
            x,
            y,
        }
    }

    #[test]
    fn coverage_counts_stored_and_kept() {
        let (s, _d) = store();
        let mut sp = spec(vec![
            layer("a"),
            SetLayer {
                key: "e".into(),
                zoom_offset: 0,
                max_zoom: Some(11),
            },
        ]);
        sp.min_zoom = 10;
        sp.max_zoom = 12;
        sp.bounds = Bounds {
            north: 60.0,
            south: 59.8,
            east: 10.9,
            west: 10.6,
        };
        let empty = s.coverage(&sp).unwrap();
        assert_eq!(empty.total, count(&sp));
        assert_eq!((empty.stored, empty.kept), (0, 0));

        // Two tiles of "a" at zoom 12 inside the area, one outside it, one of
        // a layer the area doesn't use.
        let (x0, _, y0, _) = geo::tile_range(&sp.bounds, 12);
        put(&s, &tid("a", 12, x0, y0), 5);
        let kept = put(&s, &tid("a", 12, x0, y0 + 1), 5);
        put(&s, &tid("a", 12, x0 + 50, y0), 5);
        put(&s, &tid("b", 12, x0, y0), 5);
        let set = s.create_set(&sp).unwrap();
        s.db.lock()
            .unwrap()
            .execute(
                "INSERT INTO set_tiles(set_id, tile_id) VALUES (?1, ?2)",
                params![set, kept],
            )
            .unwrap();
        let c = s.coverage(&sp).unwrap();
        assert_eq!((c.stored, c.kept), (2, 1));

        let got = s.stored_in("a", 12, (x0, x0 + 1), (y0, y0 + 1)).unwrap();
        assert_eq!(got.len(), 2);
        assert!(got.contains(&(x0, y0)) && got.contains(&(x0, y0 + 1)));
        assert!(s.stored_in("a", 12, (0, 1000), (0, 1000)).is_err());
        assert!(s.stored_in("a", 12, (5, 4), (0, 1)).unwrap().is_empty());
    }

    #[test]
    fn network_state() {
        assert_eq!(net_state(0, 1000), None);
        assert_eq!(net_state(900, 1000), Some(true));
        // The latest outcome wins, even within the same second as an answer.
        assert_eq!(net_state(-1000, 1000), Some(false));
        assert_eq!(net_state(-950, 1000), Some(false));
        // A failure long ago no longer counts.
        assert_eq!(net_state(-(1000 - OFFLINE_HOLD - 1), 1000), None);
    }

    #[test]
    fn serves_from_store_without_network() {
        let (s, _d) = store();
        let id = tid("a", 1, 0, 0);
        put(&s, &id, 10);
        let t = s.tile(&id).unwrap();
        assert_eq!(t.data.len(), 10);
        // Unknown layer, nothing stored: no tile, and no request made.
        assert!(s.tile(&tid("nope", 1, 0, 0)).is_none());
    }

    #[test]
    fn trim_spares_set_tiles() {
        let (s, _d) = store();
        let sp = spec(vec![layer("a")]);
        let set = s.create_set(&sp).unwrap();
        let first = plan(&sp)[0].clone();
        let pinned = put(&s, &first, 1 << 20);
        s.db.lock()
            .unwrap()
            .execute(
                "INSERT INTO set_tiles VALUES (?1, ?2)",
                params![set, pinned],
            )
            .unwrap();
        for i in 0..40 {
            put(&s, &tid("b", 18, i, 0), 1 << 20);
        }
        s.set_limits(16, 8);
        let st = s.stats().unwrap();
        assert!(st.bytes <= 16 << 20, "{}", st.bytes);
        assert!(s.row(&first).is_some());
        let info = &s.sets().unwrap()[0];
        assert_eq!(info.tiles, 1);
        assert_eq!(info.planned, count(&sp));
        // Shrinking the zoom range drops tiles outside it.
        s.update_set(
            set,
            &SetSpec {
                min_zoom: first.z + 1,
                ..sp.clone()
            },
        )
        .unwrap();
        assert_eq!(s.sets().unwrap()[0].tiles, 0);
        s.delete_set(set).unwrap();
        assert!(s.sets().unwrap().is_empty());
    }

    #[test]
    fn download_uses_cached_tiles() {
        let (s, _d) = store();
        let sp = SetSpec {
            min_zoom: 10,
            max_zoom: 11,
            ..spec(vec![layer("a")])
        };
        for t in plan(&sp) {
            put(&s, &t, 100);
        }
        let set = s.create_set(&sp).unwrap();
        let cancel = AtomicBool::new(false);
        let p = s.download_set(set, &cancel, &|_| {}).unwrap();
        assert_eq!(p.done, p.total);
        assert_eq!(p.failed, 0);
        assert!(s.sets().unwrap()[0].complete);
        assert_eq!(s.sets().unwrap()[0].tiles, p.total);
    }

    #[test]
    fn pack_and_mbtiles_round_trip() {
        let (s, d) = store();
        let sp = SetSpec {
            min_zoom: 10,
            max_zoom: 10,
            ..spec(vec![layer("a")])
        };
        for t in plan(&sp) {
            put(&s, &t, 50);
        }
        let set = s.create_set(&sp).unwrap();
        s.download_set(set, &AtomicBool::new(false), &|_| {})
            .unwrap();
        let pack = d.0.join("x.mvxtiles");
        s.export(&[set], &pack).unwrap();

        let d2 = d.0.join("other.db");
        let s2 = Arc::new(TileStore::open(&d2, "t").unwrap());
        let ids = s2.import(&pack).unwrap();
        assert_eq!(ids.len(), 1);
        let info = &s2.sets().unwrap()[0];
        assert_eq!(info.spec.name, "Test");
        assert_eq!(info.tiles, count(&sp));
        assert!(info.complete);

        // A tiny MBTiles file: one tile at z1, TMS row 0 = XYZ row 1.
        let mb = d.0.join("tiny.mbtiles");
        {
            let c = Connection::open(&mb).unwrap();
            c.execute_batch(
                "CREATE TABLE metadata(name TEXT, value TEXT);
                 CREATE TABLE tiles(zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
                 INSERT INTO metadata VALUES ('name', 'Field'), ('format', 'jpg');
                 INSERT INTO tiles VALUES (1, 0, 0, x'ffd8ff');",
            )
            .unwrap();
        }
        let ids = s2.import(&mb).unwrap();
        let info = s2
            .sets()
            .unwrap()
            .into_iter()
            .find(|i| i.id == ids[0])
            .unwrap();
        assert_eq!(info.spec.provider, "imported");
        assert_eq!(info.tiles, 1);
        let key = &info.spec.layers[0].key;
        let t = s2.tile(&tid(key, 1, 0, 1)).unwrap();
        assert_eq!(&*t.ctype, "image/jpeg");
        assert!(s2.import(&d.0.join("tiles.db")).is_err());
    }

    /// A tile server on localhost that counts requests per path and answers
    /// each after `delay`.
    fn server(delay: Duration) -> (String, Arc<Mutex<HashMap<String, u32>>>) {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let hits: Arc<Mutex<HashMap<String, u32>>> = Default::default();
        let h = hits.clone();
        std::thread::spawn(move || {
            for c in l.incoming() {
                let Ok(mut c) = c else { continue };
                let h = h.clone();
                std::thread::spawn(move || {
                    let mut buf = [0u8; 2048];
                    let n = c.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split(' ').nth(1).unwrap_or("").to_string();
                    *h.lock().unwrap().entry(path.clone()).or_default() += 1;
                    std::thread::sleep(delay);
                    // Under /none/ it has no tiles, under /some/ only at zoom 10.
                    let none = path.starts_with("/none/")
                        || (path.starts_with("/some/") && !path.starts_with("/some/10/"));
                    let status = if none { "404 Not Found" } else { "200 OK" };
                    let body = format!("tile {path}");
                    let _ = write!(
                        c,
                        "HTTP/1.1 {status}\r\nContent-Type: image/png\r\nCache-Control: max-age=86400\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                });
            }
        });
        (base, hits)
    }

    fn wait_until(mut f: impl FnMut() -> bool) -> bool {
        let t = Instant::now();
        while t.elapsed() < Duration::from_secs(10) {
            if f() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn a_set_without_any_map_tile_is_not_complete() {
        let (s, _d) = store();
        let (base, _) = server(Duration::ZERO);
        let url = |dir: &str| Some(format!("{base}/{dir}/{{z}}/{{x}}/{{y}}.png"));
        s.register(
            ["none", "some", "all"]
                .map(|k| LayerUrl {
                    key: k.into(),
                    url: url(k),
                })
                .into(),
        );
        let get = |layers: &[&str]| {
            let id = s
                .create_set(&SetSpec {
                    max_zoom: 11,
                    ..spec(layers.iter().map(|k| layer(k)).collect())
                })
                .unwrap();
            let p = s
                .download_set(id, &AtomicBool::new(false), &|_| {})
                .unwrap();
            assert_eq!((p.done, p.failed), (p.total, 0));
            s.sets()
                .unwrap()
                .into_iter()
                .find(|x| x.id == id)
                .unwrap()
                .complete
        };
        assert!(!get(&["none"]));
        // The ground heights came, the map didn't.
        assert!(!get(&["none", "all"]));
        // Tiles missing here and there (open sea), or an overlay with nothing in this area, are normal.
        assert!(get(&["some", "all"]));
        assert!(get(&["all", "none"]));
    }

    #[test]
    fn stale_tile_is_served_at_once_and_refreshed_behind() {
        let (s, _d) = store();
        let (base, hits) = server(Duration::from_millis(300));
        s.register(vec![LayerUrl {
            key: "a".into(),
            url: Some(format!("{base}/{{z}}/{{x}}/{{y}}.png")),
        }]);
        let id = tid("a", 3, 1, 2);
        s.upsert(&id, b"old", "image/png", now() - 10, None)
            .unwrap();
        let t0 = Instant::now();
        let t = s.tile(&id).unwrap();
        // The cached copy, without waiting for the slow server.
        assert_eq!(&**t.data, b"old");
        assert!(t0.elapsed() < Duration::from_millis(200));
        assert!(wait_until(|| s
            .row(&id)
            .is_some_and(|r| r.data == b"tile /3/1/2.png")));
        // The copy in memory follows the one on the disk a moment later.
        assert!(wait_until(
            || &**s.tile(&id).unwrap().data == b"tile /3/1/2.png"
        ));
        assert_eq!(hits.lock().unwrap().get("/3/1/2.png"), Some(&1));
    }

    #[test]
    fn same_tile_is_fetched_once() {
        let (s, _d) = store();
        let (base, hits) = server(Duration::from_millis(200));
        s.register(vec![LayerUrl {
            key: "a".into(),
            url: Some(format!("{base}/{{z}}/{{x}}/{{y}}.png")),
        }]);
        let id = tid("a", 4, 5, 6);
        let got: Vec<_> = std::thread::scope(|sc| {
            let hs: Vec<_> = (0..4).map(|_| sc.spawn(|| s.tile(&id))).collect();
            hs.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert!(got
            .iter()
            .all(|t| t.as_ref().is_some_and(|t| &**t.data == b"tile /4/5/6.png")));
        assert_eq!(hits.lock().unwrap().get("/4/5/6.png"), Some(&1));
    }

    #[test]
    fn warm_fetches_only_missing_tiles() {
        let (s, _d) = store();
        let (base, hits) = server(Duration::ZERO);
        s.register(vec![LayerUrl {
            key: "a".into(),
            url: Some(format!("{base}/{{z}}/{{x}}/{{y}}.png")),
        }]);
        let have = tid("a", 5, 1, 1);
        // Stale but stored: warming leaves it alone.
        s.upsert(&have, b"x", "image/png", now() - 10, None)
            .unwrap();
        s.warm(vec![have.clone(), tid("a", 5, 2, 1), tid("a", 5, 3, 1)]);
        assert!(wait_until(|| s.tile_rowid(&tid("a", 5, 2, 1)).is_some()
            && s.tile_rowid(&tid("a", 5, 3, 1)).is_some()));
        assert_eq!(hits.lock().unwrap().get("/5/1/1.png"), None);
    }

    #[test]
    fn gate_lets_newest_browse_request_through_first() {
        let g = Arc::new(Gate::new(1));
        let order = Arc::new(Mutex::new(Vec::new()));
        let first = g.enter(Lane::Browse);
        let mut hs = Vec::new();
        for (i, lane) in [(0, Lane::Background), (1, Lane::Browse), (2, Lane::Browse)] {
            let (g2, order) = (g.clone(), order.clone());
            hs.push(std::thread::spawn(move || {
                let _x = g2.enter(lane);
                order.lock().unwrap().push(i);
            }));
            // Queue them in this order.
            assert!(wait_until(|| g.st.lock().unwrap().waiting.len() == i + 1));
        }
        drop(first);
        for h in hs {
            h.join().unwrap();
        }
        // Newest browse first, background last.
        assert_eq!(*order.lock().unwrap(), vec![2, 1, 0]);
    }

    #[test]
    fn promoted_background_request_goes_before_browse() {
        let g = Arc::new(Gate::new(1));
        let order = Arc::new(Mutex::new(Vec::new()));
        let first = g.enter(Lane::Browse);
        let bg = Arc::new(Ticket::new(Lane::Background));
        let mut hs = Vec::new();
        for i in 0..2 {
            let (g2, order, bg) = (g.clone(), order.clone(), bg.clone());
            hs.push(std::thread::spawn(move || {
                let _x = if i == 0 {
                    g2.enter_as(&bg)
                } else {
                    g2.enter(Lane::Browse)
                };
                order.lock().unwrap().push(i);
            }));
            assert!(wait_until(|| g.st.lock().unwrap().waiting.len() == i + 1));
        }
        g.promote(&bg);
        drop(first);
        for h in hs {
            h.join().unwrap();
        }
        assert_eq!(*order.lock().unwrap(), vec![0, 1]);
    }
}
