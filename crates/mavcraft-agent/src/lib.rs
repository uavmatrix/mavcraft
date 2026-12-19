//! Agent control: how an outside AI agent (through a flying plugin such as
//! the Agent MCP, a full-access plugin in the registry)
//! flies vehicles through MavCraft without ever holding a MAVLink message.
//!
//! The agent names typed [`Intent`]s ("take off to 10 m") in a [`Plan`] with
//! contracts: what must happen by when ([`Expect`]) and what must never
//! happen ([`Never`]). Three layers stand between that and the vehicle:
//!
//! * The command [`gate`]: resolves the vehicle, applies the operator's
//!   [`Policy`], checks the intent against what this vehicle's firmware,
//!   version and frame can do and against a recipe proven in SITL for that
//!   fingerprint ([`recipes`]), checks the vehicle's state and the envelope,
//!   and only then compiles the intent into the core's own vehicle-specific
//!   fleet command. Anything else is refused with a reason the agent can read.
//! * The [`supervisor`]: runs each job closed loop, checking every contract
//!   on every tick and stepping down an abort ladder (hold, return, land) by
//!   itself when one breaks. The operator's own commands always win.
//! * The core's command safety underneath (sysid-bound fleet commands, view
//!   only, the autopilot's own checks).
//!
//! Community UI plugins with the `flight.command` permission fly through
//! the same gate and supervisor, one agent per plugin with the pilot's
//! per-vehicle grants as its policy ([`pilots`]).
//!
//! This first version only commands simulators: a real vehicle is refused
//! whatever the policy says ([`policy::REAL_VEHICLES_ALLOWED`]).

pub mod agent;
pub mod audit;
pub mod core_io;
pub mod gate;
pub mod intent;
pub mod model;
pub mod monitor;
pub mod pilots;
pub mod plan;
pub mod policy;
pub mod recipes;
pub mod supervisor;

pub use agent::{Agent, AgentConfig, AgentEvent, LeaseBoard};
pub use gate::{Compiled, Refusal, RefusalCode};
pub use intent::{Intent, IntentKind};
pub use model::{Fingerprint, VehicleView};
pub use plan::{Envelope, Expect, Never, Plan, Step, VehicleRef};
pub use policy::{Level, Limits, Policy};
pub use supervisor::FleetIo;
