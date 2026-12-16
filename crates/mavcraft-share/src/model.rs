//! What a share sends, before sealing. JSON, kept short: the viewer reads it.
//!
//! These types are built by the app from its own vehicle state. This crate
//! does not depend on `mavcraft-core` at all, so the share code has no way to
//! reach a vehicle: it can only send what it is handed.

use serde::{Deserialize, Serialize};

/// What the person sharing picked in the Share drawer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Show {
    /// Position, track and heading.
    pub position: bool,
    /// Altitude, speeds, climb.
    pub flight: bool,
    /// Battery, mode, armed, GPS fix, link state.
    pub status: bool,
    /// Missions and fences.
    pub mission: bool,
    /// Home position. Off by default: it is often someone's house.
    pub home: bool,
}

impl Default for Show {
    fn default() -> Self {
        Show {
            position: true,
            flight: true,
            status: true,
            mission: true,
            home: false,
        }
    }
}

/// One vehicle as the viewer sees it. Fields the person didn't share are left out.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SharedVehicle {
    /// A per-share number, not the vehicle's MAVLink id.
    pub id: u16,
    pub name: String,
    /// `copter`, `plane`, `vtol`, `heli`, `rover`, `boat`, `sub`, `other`.
    pub kind: String,
    /// The map icon, as MavCraft draws it: `quad`, `tri`, `hexa`, `octo`,
    /// `heli`, `plane`, `vtol`, `rover`, `boat`, `sub`, `balloon`, `rocket`,
    /// `airship` or `arrow`. Older viewers use `kind`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub frame: String,
    /// Map colour, `#rrggbb`.
    pub color: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lat: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lon: Option<f64>,
    /// Degrees 0..360.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading: Option<f32>,
    /// Height above home, m.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alt: Option<f32>,
    /// Ground speed, m/s.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed: Option<f32>,
    /// Climb rate, m/s.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub climb: Option<f32>,
    /// Roll and pitch, degrees (the viewer's HUD).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub roll: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pitch: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub armed: Option<bool>,
    /// Battery left, %.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub battery: Option<u8>,
    /// `none`, `2d`, `3d`, `dgps`, `rtk-float`, `rtk`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gps: Option<String>,
    /// `ok`, `slow` or `lost`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    /// Mission item being flown, and the distance to it (m).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wp: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wp_dist: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home: Option<[f64; 2]>,
    /// Satellites seen (status).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sats: Option<u8>,
    /// Battery voltage, V (status).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub volts: Option<f32>,
    /// Distance from home, m; only when home is shared too, since a distance
    /// over time gives away where home is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub home_dist: Option<f32>,
    /// Seconds since it armed, while armed (status).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_s: Option<u32>,
}

/// Kind 1: sent about twice a second.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StateFrame {
    /// Unix time, ms, on the sender's clock.
    pub t: u64,
    pub title: String,
    pub vehicles: Vec<SharedVehicle>,
    /// Video is shared: the viewer shows a video tile (frames are kinds 4-6).
    #[serde(default, skip_serializing_if = "is_false")]
    pub video: bool,
    /// The sender's map look, "light" or "dark": the viewer's map follows it
    /// until the viewer picks one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub map: Option<String>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SharedMission {
    /// Matches `SharedVehicle::id`.
    pub id: u16,
    /// Waypoints as `[lat, lon, alt]`, in flight order, with their item numbers.
    pub points: Vec<MissionPoint>,
    /// Fence polygons as rings of `[lat, lon]`. `inclusion` tells inside from outside.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fences: Vec<Fence>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct MissionPoint {
    pub seq: u16,
    pub lat: f64,
    pub lon: f64,
    pub alt: f32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Fence {
    pub inclusion: bool,
    pub ring: Vec<[f64; 2]>,
}

/// Kind 2: sent when a mission changes, and kept by the relay for late joiners.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct MissionFrame {
    pub missions: Vec<SharedMission>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct SharedTrack {
    pub id: u16,
    /// `[lat, lon]`, oldest first.
    pub points: Vec<[f64; 2]>,
}

/// Kind 3: recent tracks every few seconds, so a viewer who just joined sees
/// where the vehicles have been.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TrackFrame {
    pub tracks: Vec<SharedTrack>,
}
