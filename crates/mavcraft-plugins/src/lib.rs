//! MavCraft's plugin host, without the UI.
//!
//! A plugin is a folder (or a `.mcplugin` zip of one) with a `plugin.toml`
//! manifest ([`manifest`]). What it may do is the list of permissions in that
//! manifest ([`perms`]); MavCraft shows them before install and checks them
//! on every call. Plugins come from the open registry, whose `index.json` is
//! signed with a registry key MavCraft ships ([`registry`]), are unpacked
//! after their hash and signature check ([`package`]), and are kept with
//! their on/off state and the pilot's consent in the app data folder
//! ([`store`]).
//!
//! Four kinds: a *pack* is data only; a *UI plugin* is HTML and JavaScript
//! that runs in a sandboxed frame and talks to MavCraft only through a
//! message broker; a *native* plugin is either built into MavCraft (our own,
//! none at the moment) or a *full-access* helper program of its own
//! (`[native] program`, permission `system.full`) that MavCraft starts as a
//! child process and serves the host API to over stdin/stdout
//! ([`native_api`] is the protocol and a small client, [`native`] the host
//! side); a *driver* is WebAssembly that reads one device on the port the
//! pilot assigns, in an interpreter with fuel and memory limits
//! ([`driver`]). Flight commands from any plugin go through MavCraft's
//! command gate (`mavcraft-agent`); drivers get none.
//!
//! A full-access plugin's program depends on this crate with
//! `default-features = false`: the manifest, permissions and
//! [`native_api`], nothing of MavCraft's host.

#[cfg(feature = "host")]
pub mod driver;
pub mod manifest;
#[cfg(feature = "host")]
pub mod native;
pub mod native_api;
#[cfg(feature = "host")]
pub mod package;
pub mod perms;
#[cfg(feature = "host")]
pub mod registry;
pub mod settings;
#[cfg(feature = "host")]
pub mod store;

pub use manifest::{Kind, Manifest};
pub use perms::{Permission, Risk};

/// The host API version this MavCraft speaks. A plugin's `api` must equal it
/// (or `API_OLDEST`..=`API`, once there is more than one).
pub const API: u32 = 1;
pub const API_OLDEST: u32 = 1;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("plugin.toml: {0}")]
    Manifest(String),
    #[error("package: {0}")]
    Package(String),
    #[error("registry: {0}")]
    Registry(String),
    #[error("signature: {0}")]
    Signature(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, Error>;
