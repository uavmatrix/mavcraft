//! Read-only live view links for MavCraft.
//!
//! MavCraft seals small snapshots of the shared vehicles with a key that only
//! exists in the link (after `#`) and sends them to the UAVmatrix share
//! relay, which passes them on to whoever opens the link. The relay can't
//! read them, and nothing flows back but the number of viewers.
//!
//! Protocol: see README.md.

pub mod crypto;
pub mod model;
pub mod publisher;

pub use crypto::{Keys, Kind, Secret};
pub use model::{
    Fence, MissionFrame, MissionPoint, SharedMission, SharedTrack, SharedVehicle, Show, StateFrame,
    TrackFrame,
};
pub use publisher::{relay_url, Config, Ended, Saved, Share, Status, MAX_LIFETIME_S};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("no random numbers available from the operating system")]
    Random,
    #[error("not a share link")]
    BadSecret,
    #[error("frame can't be sealed or opened")]
    Crypto,
    #[error("this share has ended")]
    Gone,
    #[error("the share relay is busy, try again in a minute")]
    Busy,
    #[error("share relay: {0}")]
    Relay(String),
}
