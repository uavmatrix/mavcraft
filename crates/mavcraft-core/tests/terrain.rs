//! Terrain requests over a real link: a stand-in ArduPilot vehicle asks for
//! a grid and must get one TERRAIN_DATA per requested block, with the
//! source's heights, once per request and none while serving is off.

use std::sync::Arc;
use std::thread::sleep;
use std::time::{Duration, Instant};

use mavcraft_core::mavlink::dialects::ardupilotmega::*;
use mavcraft_core::mavlink::{self, MavConnection, MavHeader};
use mavcraft_core::terrain::ElevationSource;
use mavcraft_core::{Gcs, LinkConfig};

struct Flat(f64);
impl ElevationSource for Flat {
    fn height(&self, _: f64, _: f64) -> Option<f64> {
        Some(self.0)
    }
}

fn hb() -> MavMessage {
    MavMessage::HEARTBEAT(HEARTBEAT_DATA {
        custom_mode: 0,
        mavtype: MavType::MAV_TYPE_QUADROTOR,
        autopilot: MavAutopilot::MAV_AUTOPILOT_ARDUPILOTMEGA,
        base_mode: MavModeFlag::empty(),
        system_status: MavState::MAV_STATE_STANDBY,
        mavlink_version: 3,
    })
}

const REQ: TERRAIN_REQUEST_DATA = TERRAIN_REQUEST_DATA {
    lat: -353_632_610,
    lon: 1_491_652_300,
    grid_spacing: 100,
    mask: 0b1_0000_0101,
};

/// TERRAIN_DATA the vehicle gets within `wait`.
fn collect(v: &mavlink::Connection<MavMessage>, wait: Duration) -> Vec<TERRAIN_DATA_DATA> {
    let mut got = Vec::new();
    let t = Instant::now();
    while t.elapsed() < wait {
        if let Ok((_, MavMessage::TERRAIN_DATA(d))) = v.try_recv() {
            got.push(d);
        } else {
            sleep(Duration::from_millis(5));
        }
    }
    got
}

#[test]
fn answers_terrain_requests() {
    let port = 14791;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let mut v = mavlink::connect::<MavMessage>(&format!("udpout:127.0.0.1:{port}")).unwrap();
    v.set_protocol_version(mavlink::MavlinkVersion::V2);
    let me = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: 0,
    };
    let t = Instant::now();
    while gcs.target().0 != 1 {
        assert!(t.elapsed() < Duration::from_secs(5), "vehicle not found");
        v.send(&me, &hb()).unwrap();
        sleep(Duration::from_millis(100));
    }
    // Drain what the GCS sent on connect (stream requests and so on).
    collect(&v, Duration::from_millis(300));

    // Off: no source, no answer, but the request is counted.
    v.send(&me, &MavMessage::TERRAIN_REQUEST(REQ)).unwrap();
    assert!(collect(&v, Duration::from_millis(500)).is_empty());
    let s = gcs.terrain_status();
    assert!(!s.enabled);
    assert_eq!(s.requests, 1);
    assert_eq!(s.vehicles.len(), 1);
    assert_eq!(s.vehicles[0].pending, 3);
    assert!(s.vehicles[0].asked_ms.is_some_and(|ms| ms < 2000));

    // On: one block per requested bit, with the source's heights.
    gcs.set_terrain_source(Some(Arc::new(Flat(584.4))));
    v.send(&me, &MavMessage::TERRAIN_REQUEST(REQ)).unwrap();
    let mut got = collect(&v, Duration::from_millis(800));
    got.sort_by_key(|d| d.gridbit);
    assert_eq!(
        got.iter().map(|d| d.gridbit).collect::<Vec<_>>(),
        vec![0, 2, 8]
    );
    for d in &got {
        assert_eq!((d.lat, d.lon, d.grid_spacing), (REQ.lat, REQ.lon, 100));
        assert_eq!(d.data, [584; 16]);
    }
    // The same request again at once is not answered twice.
    v.send(&me, &MavMessage::TERRAIN_REQUEST(REQ)).unwrap();
    assert!(collect(&v, Duration::from_millis(500)).is_empty());
    assert_eq!(gcs.terrain_status().blocks_sent, 3);

    // The vehicle's report shows up in the status.
    v.send(
        &me,
        &MavMessage::TERRAIN_REPORT(TERRAIN_REPORT_DATA {
            lat: REQ.lat,
            lon: REQ.lon,
            terrain_height: 584.0,
            current_height: 12.5,
            spacing: 100,
            pending: 0,
            loaded: 3,
        }),
    )
    .unwrap();
    let t = Instant::now();
    while gcs.terrain_status().vehicles[0].loaded != 3 {
        assert!(t.elapsed() < Duration::from_secs(2), "report not kept");
        sleep(Duration::from_millis(20));
    }
    let r = &gcs.terrain_status().vehicles[0];
    assert_eq!(
        (r.pending, r.terrain_height, r.current_height),
        (0, Some(584.0), Some(12.5))
    );

    // TERRAIN_CHECK reaches the vehicle.
    gcs.terrain_check(-35.3, 149.1).unwrap();
    let t = Instant::now();
    loop {
        assert!(t.elapsed() < Duration::from_secs(2), "no TERRAIN_CHECK");
        if let Ok((_, MavMessage::TERRAIN_CHECK(c))) = v.try_recv() {
            assert_eq!((c.lat, c.lon), (-353_000_000, 1_491_000_000));
            break;
        }
    }
    // Its answer is kept with the check, not as the vehicle's own state.
    assert_eq!(gcs.terrain_status().checks[0].terrain_height, None);
    v.send(
        &me,
        &MavMessage::TERRAIN_REPORT(TERRAIN_REPORT_DATA {
            lat: -353_000_000,
            lon: 1_491_000_000,
            terrain_height: 700.0,
            current_height: 0.0,
            spacing: 100,
            pending: 0,
            loaded: 4,
        }),
    )
    .unwrap();
    let t = Instant::now();
    while gcs.terrain_status().checks[0].terrain_height != Some(700.0) {
        assert!(
            t.elapsed() < Duration::from_secs(2),
            "check answer not kept"
        );
        sleep(Duration::from_millis(20));
    }
    assert_eq!(gcs.terrain_status().vehicles[0].loaded, 3);
}

/// ArduPilot waiting for its SD card reports blocks pending but never asks:
/// the status must show that it never asked.
#[test]
fn a_vehicle_that_reports_but_never_asks() {
    let port = 14792;
    let gcs = Gcs::new(Arc::new(|_| {}));
    gcs.set_terrain_source(Some(Arc::new(Flat(10.0))));
    gcs.connect(&LinkConfig::Udp {
        bind: "127.0.0.1".into(),
        port,
    })
    .unwrap();
    let mut v = mavlink::connect::<MavMessage>(&format!("udpout:127.0.0.1:{port}")).unwrap();
    v.set_protocol_version(mavlink::MavlinkVersion::V2);
    let me = MavHeader {
        system_id: 1,
        component_id: 1,
        sequence: 0,
    };
    let t = Instant::now();
    while gcs.target().0 != 1 {
        assert!(t.elapsed() < Duration::from_secs(5), "vehicle not found");
        v.send(&me, &hb()).unwrap();
        sleep(Duration::from_millis(100));
    }
    // Nine grids still waiting for the SD card: 9 x 56 blocks pending.
    let report = MavMessage::TERRAIN_REPORT(TERRAIN_REPORT_DATA {
        lat: REQ.lat,
        lon: REQ.lon,
        pending: 504,
        ..Default::default()
    });
    let t = Instant::now();
    while gcs.terrain_status().vehicles.is_empty() {
        assert!(t.elapsed() < Duration::from_secs(2), "report not kept");
        v.send(&me, &report).unwrap();
        sleep(Duration::from_millis(50));
    }
    sleep(Duration::from_millis(300));
    let s = gcs.terrain_status();
    let r = &s.vehicles[0];
    assert_eq!((r.pending, r.loaded, r.asked_ms), (504, 0, None));
    assert!(r.seen_ms >= 300, "{}", r.seen_ms);
    assert_eq!(s.requests, 0);

    // The user sets TERRAIN_ENABLE=0. ArduPilot follows it live but keeps
    // reporting the old pending count; the vehicle drops out all the same.
    let off = MavMessage::PARAM_VALUE(PARAM_VALUE_DATA {
        param_value: 0.0,
        param_count: 1000,
        param_index: 42,
        param_id: "TERRAIN_ENABLE".into(),
        param_type: MavParamType::MAV_PARAM_TYPE_INT8,
    });
    // From another component of that system id (not its autopilot): ignored.
    let other = MavHeader {
        component_id: 154,
        ..me
    };
    v.send(&other, &off).unwrap();
    sleep(Duration::from_millis(300));
    v.send(&me, &report).unwrap();
    sleep(Duration::from_millis(100));
    assert_eq!(gcs.terrain_status().vehicles.len(), 1);
    v.send(&me, &off).unwrap();
    let t = Instant::now();
    while !gcs.terrain_status().vehicles.is_empty() {
        assert!(t.elapsed() < Duration::from_secs(2), "still listed");
        sleep(Duration::from_millis(50));
    }
    for _ in 0..5 {
        v.send(&me, &report).unwrap();
        sleep(Duration::from_millis(50));
    }
    sleep(Duration::from_millis(200));
    assert!(gcs.terrain_status().vehicles.is_empty());
}
