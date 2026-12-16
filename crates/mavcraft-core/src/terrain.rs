//! Terrain data for the vehicle (ArduPilot's terrain protocol).
//!
//! A vehicle with `TERRAIN_ENABLE` and no terrain files on its SD card asks
//! the ground station for ground heights with `TERRAIN_REQUEST`: the
//! south-west corner of a grid, the grid spacing in metres, and a 56-bit mask
//! of the 4x4 point blocks it still lacks. The ground station answers each
//! bit with one `TERRAIN_DATA` holding 16 heights in metres above sea level.
//! Without answers, terrain-relative waypoints, terrain following and
//! terrain-based RTL wait or fall back, so a GCS that stays quiet can stall a
//! mission.
//!
//! Layout of a request (from the protocol): bit `b` covers grid rows
//! `(b / 8) * 4 .. +4` to the north and columns `(b % 8) * 4 .. +4` to the
//! east of the corner, `spacing` metres apart; `data[i * 4 + j]` is row
//! `i`, column `j` of that block. Offsets from the corner use the same flat
//! earth step as the vehicle, so the points land where it expects them.
//!
//! The vehicle also reports its terrain state in `TERRAIN_REPORT` (blocks
//! pending and loaded, the ground under it); `TERRAIN_CHECK` asks it to load
//! and report one place, which warms its cache before a terrain mission.

use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::*;
use mavlink::MavConnection;
use serde::Serialize;

use crate::link::Connection;

/// Ground heights for the vehicle. `height` may block (a tile download);
/// it runs on the terrain thread, never on a link reader.
pub trait ElevationSource: Send + Sync {
    /// Ground height in metres above sea level, or None where unknown.
    fn height(&self, lat: f64, lon: f64) -> Option<f64>;
}

pub type Source = Arc<dyn ElevationSource>;

/// Blocks in one request: 7 rows of 8 (ArduPilot's 28 x 32 point grid).
pub const BLOCKS: u8 = 56;

/// Metres per 1e-7 degree of latitude, the vehicle's flat earth step.
const SCALE: f64 = 0.011_131_884_502_145_034;

/// Same request bit seen again within this window is not answered twice:
/// the vehicle repeats a request until its blocks arrive.
const REPEAT: Duration = Duration::from_millis(1500);

/// A vehicle silent about terrain this long starts afresh when heard again
/// (reconnected, rebooted, or another vehicle with its id): its old request
/// and first-heard times say nothing about the new session.
const GONE: Duration = Duration::from_secs(10);

/// The grid point `row` north and `col` east of the corner, in degrees.
pub fn grid_point(lat_e7: i32, lon_e7: i32, spacing: u16, row: u32, col: u32) -> (f64, f64) {
    let north = row as f64 * spacing as f64;
    let east = col as f64 * spacing as f64;
    let dlat = north / SCALE;
    let lat = lat_e7 as f64 + dlat;
    // Longitude scale at the middle of the step, as the vehicle does.
    let mid = (lat_e7 as f64 + dlat / 2.0) * 1e-7;
    let scale = mid.to_radians().cos().max(0.01);
    let lon = lon_e7 as f64 + east / SCALE / scale;
    (lat * 1e-7, wrap_lon(lon * 1e-7))
}

fn wrap_lon(lon: f64) -> f64 {
    if lon > 180.0 {
        lon - 360.0
    } else if lon < -180.0 {
        lon + 360.0
    } else {
        lon
    }
}

/// The 16 grid points of block `gridbit`, in `TERRAIN_DATA` order.
pub fn block_points(lat_e7: i32, lon_e7: i32, spacing: u16, gridbit: u8) -> [(f64, f64); 16] {
    let row0 = (gridbit as u32 / 8) * 4;
    let col0 = (gridbit as u32 % 8) * 4;
    std::array::from_fn(|k| {
        let (i, j) = (k as u32 / 4, k as u32 % 4);
        grid_point(lat_e7, lon_e7, spacing, row0 + i, col0 + j)
    })
}

/// Height sent to the vehicle. Elevation models give depths below the sea
/// surface; the vehicle would then fly that much lower over water, so the
/// sea surface (0 m) is the floor. Places on land below sea level are
/// reported a little high, which errs upward.
pub fn to_vehicle_height(h: f64) -> i16 {
    h.max(0.0).round().min(i16::MAX as f64) as i16
}

/// The answer to one bit of a request, or None when any point has no height
/// (sending a guess would be worse than letting the vehicle ask again).
pub fn terrain_data(
    req: &TERRAIN_REQUEST_DATA,
    gridbit: u8,
    src: &dyn ElevationSource,
) -> Option<TERRAIN_DATA_DATA> {
    if gridbit >= BLOCKS || req.grid_spacing == 0 {
        return None;
    }
    let mut data = [0i16; 16];
    for (d, (lat, lon)) in
        data.iter_mut()
            .zip(block_points(req.lat, req.lon, req.grid_spacing, gridbit))
    {
        let h = src.height(lat, lon)?;
        if !h.is_finite() {
            return None;
        }
        *d = to_vehicle_height(h);
    }
    Some(TERRAIN_DATA_DATA {
        lat: req.lat,
        lon: req.lon,
        grid_spacing: req.grid_spacing,
        gridbit,
        data,
    })
}

/// The bits a request asks for, lowest first.
pub fn requested(mask: u64) -> impl Iterator<Item = u8> {
    (0..BLOCKS).filter(move |b| mask & (1u64 << b) != 0)
}

/// What one vehicle last said about its terrain (`TERRAIN_REPORT`).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct VehicleTerrain {
    pub sysid: u8,
    /// Blocks the vehicle still waits for, and blocks it holds.
    pub pending: u16,
    pub loaded: u16,
    pub spacing: u16,
    /// Ground under the vehicle (m AMSL) and its height above it (m), when known.
    pub terrain_height: Option<f32>,
    pub current_height: Option<f32>,
    /// Milliseconds since this report.
    pub age_ms: u64,
    /// Milliseconds since this vehicle last sent a `TERRAIN_REQUEST`, None if
    /// it never did. ArduPilot asks nothing while it waits for its SD card,
    /// so reports with blocks pending and no requests point there.
    pub asked_ms: Option<u64>,
    /// Milliseconds since this vehicle was first heard about terrain.
    pub seen_ms: u64,
}

/// A place the vehicle was asked about with `TERRAIN_CHECK`, and its answer.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Check {
    pub lat: f64,
    pub lon: f64,
    /// Ground there (m AMSL) once the vehicle has it loaded.
    pub terrain_height: Option<f32>,
}

/// Places remembered for `TERRAIN_CHECK` answers.
const MAX_CHECKS: usize = 64;

/// The terrain server's state for the UI.
#[derive(Debug, Clone, Serialize, Default)]
pub struct Status {
    /// Requests are being answered (a source is set).
    pub enabled: bool,
    pub requests: u64,
    pub blocks_sent: u64,
    /// Blocks that could not be answered (no elevation there or offline).
    pub blocks_failed: u64,
    /// Milliseconds since the last request, and since the last failure.
    pub last_request_ms: Option<u64>,
    pub last_failure_ms: Option<u64>,
    /// Vehicles that asked for terrain or reported it, by system id.
    pub vehicles: Vec<VehicleTerrain>,
    /// The places last checked (the terrain items of the last mission upload).
    pub checks: Vec<Check>,
}

struct Job {
    link: u32,
    /// The vehicle that asked: its answers are dropped once it turns terrain off.
    sysid: u8,
    conn: Arc<Connection>,
    req: TERRAIN_REQUEST_DATA,
    /// Shows the answers in the MAVLink inspector.
    tap: Arc<crate::inspector::Tap>,
}

#[derive(Default)]
struct Counters {
    requests: u64,
    blocks_sent: u64,
    blocks_failed: u64,
    last_request: Option<Instant>,
    last_failure: Option<Instant>,
    reports: HashMap<u8, (Instant, TERRAIN_REPORT_DATA)>,
    /// Last `TERRAIN_REQUEST` and first terrain message, by system id.
    asked: HashMap<u8, Instant>,
    first: HashMap<u8, Instant>,
    checks: Vec<(i32, i32, Option<f32>)>,
    /// Vehicles whose `TERRAIN_ENABLE` is 0. ArduPilot keeps sending
    /// `TERRAIN_REPORT`s then, with whatever it had pending when terrain
    /// was turned off, so those reports say nothing and are ignored.
    off: HashSet<u8>,
}

impl Counters {
    /// A terrain message from `sysid`: start its session times afresh if it
    /// was gone, before this message is recorded.
    fn heard(&mut self, sysid: u8) {
        let last = [
            self.reports.get(&sysid).map(|(t, _)| *t),
            self.asked.get(&sysid).copied(),
        ]
        .into_iter()
        .flatten()
        .max();
        if last.is_none_or(|t| t.elapsed() >= GONE) {
            self.asked.remove(&sysid);
            self.first.insert(sysid, Instant::now());
        }
    }
}

/// Answers terrain requests from every vehicle on every link, on a thread
/// of its own so a slow elevation lookup never holds up telemetry.
#[derive(Default)]
pub struct Server {
    source: Arc<Mutex<Option<Source>>>,
    counters: Arc<Mutex<Counters>>,
    tx: Mutex<Option<Sender<Job>>>,
    /// View only: no terrain is sent, queued answers included.
    view_only: Arc<std::sync::atomic::AtomicBool>,
}

impl Server {
    /// Answer requests from `source`, or stop answering with `None`.
    pub fn set_source(&self, source: Option<Source>) {
        *self.source.lock().unwrap() = source;
    }

    pub(crate) fn set_view_only(&self, on: bool) {
        self.view_only
            .store(on, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn enabled(&self) -> bool {
        self.source.lock().unwrap().is_some()
    }

    /// A `TERRAIN_REQUEST` from system `sysid` on link `link`.
    pub(crate) fn request(
        &self,
        link: u32,
        conn: Arc<Connection>,
        sysid: u8,
        req: TERRAIN_REQUEST_DATA,
        tap: Arc<crate::inspector::Tap>,
    ) {
        {
            let mut c = self.counters.lock().unwrap();
            // Terrain off on the vehicle: nothing to serve or expect.
            if c.off.contains(&sysid) {
                return;
            }
            c.requests += 1;
            c.last_request = Some(Instant::now());
            c.heard(sysid);
            c.asked.insert(sysid, Instant::now());
            // A vehicle that asks is listed even before its first report.
            c.reports.entry(sysid).or_insert_with(|| {
                (
                    Instant::now(),
                    TERRAIN_REPORT_DATA {
                        spacing: req.grid_spacing,
                        pending: req.mask.count_ones() as u16,
                        ..Default::default()
                    },
                )
            });
        }
        if !self.enabled() || self.view_only.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let mut tx = self.tx.lock().unwrap();
        let mut job = Job {
            link,
            sysid,
            conn,
            req,
            tap,
        };
        if let Some(t) = tx.as_ref() {
            match t.send(job) {
                Ok(()) => return,
                Err(e) => job = e.0,
            }
        }
        let (t, rx) = channel();
        let _ = t.send(job);
        *tx = Some(t);
        let source = self.source.clone();
        let counters = self.counters.clone();
        let view_only = self.view_only.clone();
        let _ = thread::Builder::new()
            .name("terrain".into())
            .spawn(move || serve(rx, source, counters, view_only));
    }

    /// A `TERRAIN_REPORT` from system `sysid`: the answer to a check, or
    /// the vehicle's own state.
    pub(crate) fn report(&self, sysid: u8, r: &TERRAIN_REPORT_DATA) {
        let mut c = self.counters.lock().unwrap();
        // Terrain off: its reports carry stale state, checks included.
        if c.off.contains(&sysid) {
            return;
        }
        if let Some(chk) = c
            .checks
            .iter_mut()
            .find(|(lat, lon, _)| (*lat, *lon) == (r.lat, r.lon))
        {
            // 0 with blocks still pending means "not loaded yet".
            if r.pending == 0 || r.terrain_height != 0.0 {
                chk.2 = Some(r.terrain_height);
            }
            return;
        }
        c.heard(sysid);
        c.reports.insert(sysid, (Instant::now(), r.clone()));
    }

    /// The vehicle's `TERRAIN_ENABLE` (from the parameter list, or a change
    /// read back after a write). Off: forget its terrain state and stop
    /// serving it; on again: it starts afresh with its next report, as
    /// ArduPilot follows the parameter live, without a reboot.
    pub(crate) fn vehicle_enabled(&self, sysid: u8, on: bool) {
        let mut c = self.counters.lock().unwrap();
        if on {
            c.off.remove(&sysid);
        } else if c.off.insert(sysid) {
            c.reports.remove(&sysid);
            c.asked.remove(&sysid);
            c.first.remove(&sysid);
        }
    }

    /// Forget the places checked before (a new mission).
    pub(crate) fn clear_checks(&self) {
        self.counters.lock().unwrap().checks.clear();
    }

    /// A `TERRAIN_CHECK` went out for this place.
    pub(crate) fn checking(&self, lat: i32, lon: i32) {
        let mut c = self.counters.lock().unwrap();
        if !c.checks.iter().any(|(a, b, _)| (*a, *b) == (lat, lon)) {
            if c.checks.len() >= MAX_CHECKS {
                c.checks.remove(0);
            }
            c.checks.push((lat, lon, None));
        }
    }

    pub fn status(&self) -> Status {
        let c = self.counters.lock().unwrap();
        let ms = |t: Option<Instant>| t.map(|t| t.elapsed().as_millis() as u64);
        let mut vehicles: Vec<_> = c
            .reports
            .iter()
            .map(|(&sysid, (t, r))| {
                // The vehicle sends 0 heights until it knows the ground below it.
                let known = r.loaded > 0 && (r.terrain_height != 0.0 || r.current_height != 0.0);
                VehicleTerrain {
                    sysid,
                    pending: r.pending,
                    loaded: r.loaded,
                    spacing: r.spacing,
                    terrain_height: known.then_some(r.terrain_height),
                    current_height: known.then_some(r.current_height),
                    age_ms: t.elapsed().as_millis() as u64,
                    asked_ms: ms(c.asked.get(&sysid).copied()),
                    seen_ms: c
                        .first
                        .get(&sysid)
                        .map_or(0, |t| t.elapsed().as_millis() as u64),
                }
            })
            .collect();
        vehicles.sort_by_key(|v| v.sysid);
        Status {
            enabled: self.enabled(),
            requests: c.requests,
            blocks_sent: c.blocks_sent,
            blocks_failed: c.blocks_failed,
            last_request_ms: ms(c.last_request),
            last_failure_ms: ms(c.last_failure),
            vehicles,
            checks: c
                .checks
                .iter()
                .map(|&(lat, lon, h)| Check {
                    lat: lat as f64 * 1e-7,
                    lon: lon as f64 * 1e-7,
                    terrain_height: h,
                })
                .collect(),
        }
    }
}

type Key = (u32, i32, i32, u16, u8);

fn serve(
    rx: Receiver<Job>,
    source: Arc<Mutex<Option<Source>>>,
    counters: Arc<Mutex<Counters>>,
    view_only: Arc<std::sync::atomic::AtomicBool>,
) {
    let mut recent: HashMap<Key, Instant> = HashMap::new();
    while let Ok(job) = rx.recv() {
        // Turned on while answers were queued: drop them.
        if view_only.load(std::sync::atomic::Ordering::SeqCst) {
            continue;
        }
        let Some(src) = source.lock().unwrap().clone() else {
            continue;
        };
        let off = |c: &Arc<Mutex<Counters>>| c.lock().unwrap().off.contains(&job.sysid);
        // Turned terrain off while this request waited.
        if off(&counters) {
            continue;
        }
        recent.retain(|_, t| t.elapsed() < REPEAT);
        let r = &job.req;
        for bit in requested(r.mask) {
            let key = (job.link, r.lat, r.lon, r.grid_spacing, bit);
            if recent.contains_key(&key) {
                continue;
            }
            match terrain_data(r, bit, src.as_ref()) {
                // Or while the elevation lookup ran (it may download a tile).
                Some(_) if off(&counters) => break,
                Some(d) => {
                    let m = MavMessage::TERRAIN_DATA(d);
                    job.tap.tx(&job.conn, &m);
                    if job.conn.send(&crate::gcs::header(), &m).is_err() {
                        break;
                    }
                    recent.insert(key, Instant::now());
                    counters.lock().unwrap().blocks_sent += 1;
                }
                None => {
                    // Not remembered: the next request tries again (the
                    // tile may have arrived by then).
                    let mut c = counters.lock().unwrap();
                    c.blocks_failed += 1;
                    c.last_failure = Some(Instant::now());
                }
            }
        }
    }
}

/// True for mission frames whose altitude is above the terrain.
pub fn is_terrain_frame(frame: u8) -> bool {
    frame == MavFrame::MAV_FRAME_GLOBAL_TERRAIN_ALT as u8
        || frame == MavFrame::MAV_FRAME_GLOBAL_TERRAIN_ALT_INT as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Height rises 1 m per 10 m north and 2 m per 10 m east of a point.
    struct Slope;
    impl ElevationSource for Slope {
        fn height(&self, lat: f64, lon: f64) -> Option<f64> {
            let n = (lat - 60.0) * 111_319.49;
            let e = (lon - 10.0) * 111_319.49 * 60f64.to_radians().cos();
            Some(100.0 + n / 10.0 + e / 5.0)
        }
    }

    fn req(mask: u64) -> TERRAIN_REQUEST_DATA {
        TERRAIN_REQUEST_DATA {
            lat: 600_000_000,
            lon: 100_000_000,
            grid_spacing: 100,
            mask,
        }
    }

    #[test]
    fn first_point_is_the_corner() {
        let (lat, lon) = grid_point(600_000_000, 100_000_000, 100, 0, 0);
        assert!((lat - 60.0).abs() < 1e-9 && (lon - 10.0).abs() < 1e-9);
    }

    #[test]
    fn rows_go_north_and_columns_east() {
        // Bit 9 is block row 1, block column 1: point (4, 4) of the grid.
        let p = block_points(600_000_000, 100_000_000, 100, 9);
        let (lat, lon) = p[0];
        let north = (lat - 60.0) * 111_319.49;
        let east = (lon - 10.0) * 111_319.49 * 60f64.to_radians().cos();
        assert!((north - 400.0).abs() < 1.0, "north {north}");
        assert!((east - 400.0).abs() < 2.0, "east {east}");
        // data[1] is one column east, data[4] one row north.
        assert!(p[1].1 > p[0].1 && (p[1].0 - p[0].0).abs() < 1e-6);
        assert!(p[4].0 > p[0].0 && (p[4].1 - p[0].1).abs() < 1e-6);
    }

    #[test]
    fn answers_a_block_with_the_source_heights() {
        let d = terrain_data(&req(1 << 9), 9, &Slope).unwrap();
        assert_eq!(
            (d.lat, d.lon, d.grid_spacing, d.gridbit),
            (600_000_000, 100_000_000, 100, 9)
        );
        // (4,4) -> 100 + 40 + 80; (4,5) one column east: +20; (5,4): +10.
        assert!((d.data[0] - 220).abs() <= 1, "{:?}", d.data);
        assert!((d.data[1] - 240).abs() <= 1, "{:?}", d.data);
        assert!((d.data[4] - 230).abs() <= 1, "{:?}", d.data);
        assert!((d.data[15] - 310).abs() <= 1, "{:?}", d.data);
    }

    #[test]
    fn a_vehicle_heard_again_after_a_gap_starts_afresh() {
        let s = Server::default();
        let r = TERRAIN_REPORT_DATA {
            pending: 504,
            ..Default::default()
        };
        s.report(1, &r);
        // Pretend all of that was a minute ago (an earlier connection).
        {
            let mut c = s.counters.lock().unwrap();
            let old = Instant::now() - Duration::from_secs(60);
            c.first.insert(1, old);
            c.asked.insert(1, old);
            c.reports.get_mut(&1).unwrap().0 = old;
        }
        s.report(1, &r);
        let v = &s.status().vehicles[0];
        assert_eq!(v.asked_ms, None);
        assert!(v.seen_ms < 1000, "{}", v.seen_ms);
    }

    #[test]
    fn terrain_enable_0_drops_the_vehicle_and_its_stale_reports() {
        let s = Server::default();
        let r = TERRAIN_REPORT_DATA {
            pending: 504,
            ..Default::default()
        };
        s.report(1, &r);
        s.report(2, &r);
        s.vehicle_enabled(1, false);
        // ArduPilot keeps reporting the old pending count: ignored, also
        // where it matches a checked place.
        s.checking(r.lat, r.lon);
        s.report(1, &r);
        assert_eq!(s.status().checks[0].terrain_height, None);
        let v: Vec<_> = s.status().vehicles.iter().map(|v| v.sysid).collect();
        assert_eq!(v, vec![2]);
        // Turned back on: listed again from its next report, afresh.
        s.clear_checks();
        s.vehicle_enabled(1, true);
        s.report(1, &r);
        let st = s.status();
        let v1 = st.vehicles.iter().find(|v| v.sysid == 1).unwrap();
        assert_eq!((v1.pending, v1.asked_ms), (504, None));
        assert!(v1.seen_ms < 1000, "{}", v1.seen_ms);
    }

    #[test]
    fn requested_bits_stop_at_56() {
        assert_eq!(requested(0b1011).collect::<Vec<_>>(), vec![0, 1, 3]);
        assert_eq!(requested(u64::MAX).count(), 56);
        assert!(terrain_data(&req(0), 56, &Slope).is_none());
    }

    #[test]
    fn no_answer_when_a_point_is_unknown() {
        struct Hole;
        impl ElevationSource for Hole {
            fn height(&self, lat: f64, _: f64) -> Option<f64> {
                (lat < 60.003).then_some(10.0)
            }
        }
        assert!(terrain_data(&req(1), 0, &Hole).is_some());
        assert!(terrain_data(&req(1 << 48), 48, &Hole).is_none());
    }

    #[test]
    fn sea_depths_become_the_sea_surface() {
        assert_eq!(to_vehicle_height(-3500.0), 0);
        assert_eq!(to_vehicle_height(12.6), 13);
        assert_eq!(to_vehicle_height(1e9), i16::MAX);
    }

    #[test]
    fn terrain_frames() {
        assert!(is_terrain_frame(10) && is_terrain_frame(11));
        assert!(!is_terrain_frame(3) && !is_terrain_frame(6));
    }
}
