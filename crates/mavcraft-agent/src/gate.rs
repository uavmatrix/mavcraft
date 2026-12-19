//! The command gate: the only path from an agent's intent to a vehicle.
//!
//! [`resolve`] finds the one vehicle a request names; [`check`] runs the
//! remaining checks in a fixed order and either compiles the intent into the
//! core's fleet command for that vehicle or refuses it with a reason:
//!
//! 1. resolve: the name or id matches exactly one visible vehicle;
//! 2. policy: agent control on, the vehicle's level allows commands, a
//!    simulator, not view only, not replaying, not leased by another job;
//! 3. capability: the vehicle's own command table (`autopilot::Kind`) has it;
//! 4. recipe: a proven recipe covers this intent on this fingerprint and
//!    version (stopping, returning and landing need only step 3);
//! 5. state: fresh link and position, flying or not as the intent needs,
//!    battery;
//! 6. envelope: every argument inside the operator's limits and the plan's.
//!
//! Pure: no I/O, so every path is tested without a vehicle.

use mavcraft_core::autopilot::{VehicleClass, Vtol};
use mavcraft_core::fleet::{FleetAction, MAX_ORBIT_RADIUS, MIN_ORBIT_RADIUS};
use serde::Serialize;

use crate::intent::{Intent, IntentKind};
use crate::model::VehicleView;
use crate::plan::{valid_lat_lon, Envelope, VehicleRef};
use crate::policy::{Limits, Policy, REAL_VEHICLES_ALLOWED};
use crate::recipes::{self, NoRecipe};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalCode {
    AgentOff,
    UnknownVehicle,
    AmbiguousVehicle,
    ReadOnly,
    NotSimulator,
    ViewOnly,
    Replaying,
    Busy,
    Unsupported,
    VtolUnknown,
    NoRecipe,
    VersionUnproven,
    LinkUnhealthy,
    NoPosition,
    WrongState,
    LowBattery,
    OutOfEnvelope,
    BadArgument,
    BadPlan,
    /// The plugin asking is off, removed, blocked or every plugin is off.
    PluginOff,
    /// The plugin asking doesn't have the pilot's flight.command permission.
    NotGranted,
}

/// Why a request was refused: a code for programs and a sentence for the
/// agent and the operator.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Refusal {
    pub code: RefusalCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sysid: Option<u8>,
    pub message: String,
}

impl Refusal {
    pub fn new(code: RefusalCode, sysid: Option<u8>, message: impl Into<String>) -> Refusal {
        Refusal {
            code,
            sysid,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// An intent that passed the gate: the fleet command to send to exactly one
/// vehicle.
#[derive(Debug, Clone, Serialize)]
pub struct Compiled {
    pub sysid: u8,
    pub intent: Intent,
    #[serde(skip)]
    pub action: FleetAction,
    /// The proven recipe set used; None for a de-escalation.
    pub recipe: Option<&'static str>,
    /// Arm before sending `action`: a ground vehicle sent somewhere while
    /// disarmed (a flying vehicle arms only through takeoff).
    pub arm_first: bool,
}

/// What the gate needs besides the vehicle.
pub struct GateCtx<'a> {
    pub policy: &'a Policy,
    pub envelope: &'a Envelope,
    pub replaying: bool,
    pub view_only: bool,
    /// The vehicle is held by another job (not the one asking).
    pub leased_by_other: Option<u64>,
}

/// The operator's limits tightened by a plan's envelope (never loosened).
pub fn effective(limits: &Limits, env: &Envelope) -> Limits {
    let l = limits.clamped();
    fn tighter(a: f32, b: Option<f32>) -> f32 {
        match b {
            Some(b) if b.is_finite() && b > 0.0 => a.min(b),
            _ => a,
        }
    }
    Limits {
        max_alt_m: tighter(l.max_alt_m, env.max_alt_m),
        max_radius_m: tighter(l.max_radius_m, env.max_radius_m),
        max_speed_m_s: tighter(l.max_speed_m_s, env.max_speed_m_s),
        min_battery_pct: match env.min_battery_pct {
            Some(b) if b.is_finite() => l.min_battery_pct.max(b.clamp(0.0, 100.0)),
            _ => l.min_battery_pct,
        },
        max_tilt_deg: tighter(l.max_tilt_deg, env.max_tilt_deg),
        max_job_s: l.max_job_s,
    }
}

fn norm(s: &str) -> String {
    s.trim().to_lowercase()
}

/// Step 1: the one visible vehicle `r` names. A vehicle the operator turned
/// off for agents is treated as not there at all.
pub fn resolve<'a>(
    r: &VehicleRef,
    vehicles: &'a [VehicleView],
    policy: &Policy,
) -> Result<&'a VehicleView, Refusal> {
    let visible = |v: &&VehicleView| policy.level_of(v.sysid, &v.link).visible();
    let found: Vec<&VehicleView> = match r {
        VehicleRef::Id(id) => vehicles
            .iter()
            .filter(visible)
            .filter(|v| v.sysid == *id)
            .collect(),
        VehicleRef::Name(n) => {
            let want = norm(n);
            let by_name: Vec<_> = vehicles
                .iter()
                .filter(visible)
                .filter(|v| v.name.as_deref().is_some_and(|x| norm(x) == want))
                .collect();
            if by_name.is_empty() {
                // "3" or "vehicle 3" also name system id 3.
                let digits = want.strip_prefix("vehicle ").unwrap_or(&want);
                match digits.parse::<u8>() {
                    Ok(id) => vehicles
                        .iter()
                        .filter(visible)
                        .filter(|v| v.sysid == id)
                        .collect(),
                    Err(_) => by_name,
                }
            } else {
                by_name
            }
        }
    };
    match found.as_slice() {
        [one] => Ok(one),
        [] => Err(Refusal::new(
            RefusalCode::UnknownVehicle,
            None,
            format!("no vehicle {r} is available to agents; call fleet_describe for the list"),
        )),
        _ => Err(Refusal::new(
            RefusalCode::AmbiguousVehicle,
            None,
            format!("{r} names more than one vehicle; use its system id"),
        )),
    }
}

/// Steps 2 to 6 for one intent on one resolved vehicle.
pub fn check(intent: &Intent, v: &VehicleView, ctx: &GateCtx) -> Result<Compiled, Refusal> {
    let kind = intent.kind();
    let sys = Some(v.sysid);
    let no = |code, msg: String| Err(Refusal::new(code, sys, msg));
    let who = v.label();

    // 2. Policy.
    let p = ctx.policy;
    if !p.enabled {
        return no(
            RefusalCode::AgentOff,
            "agent control is off in MavCraft".into(),
        );
    }
    if !p.level_of(v.sysid, &v.link).may_command() {
        return no(
            RefusalCode::ReadOnly,
            format!("the operator lets agents watch {who} but not command it"),
        );
    }
    if (!REAL_VEHICLES_ALLOWED || p.simulators_only) && v.simulator != Some(true) {
        let why = match v.simulator {
            Some(false) => "it is a real vehicle",
            _ => "it has not been confirmed as a simulator yet",
        };
        let rule = if REAL_VEHICLES_ALLOWED {
            "an unverified plugin may only command simulators"
        } else {
            "agents may only command simulators in this version"
        };
        return no(
            RefusalCode::NotSimulator,
            format!("{rule}, and {who}: {why}"),
        );
    }
    if ctx.view_only {
        return no(
            RefusalCode::ViewOnly,
            "MavCraft is in view only mode".into(),
        );
    }
    if ctx.replaying {
        return no(RefusalCode::Replaying, "MavCraft is replaying a log".into());
    }
    if let Some(job) = ctx.leased_by_other {
        return no(
            RefusalCode::Busy,
            format!("{who} is in agent job {job}; wait for it or abort it first"),
        );
    }

    // 3. Capability, from the vehicle's own command table.
    let c = &v.commands;
    let fp = &v.fingerprint;
    if !c.supported && kind != IntentKind::Disarm {
        return no(
            RefusalCode::Unsupported,
            format!("MavCraft has no commands for {} ({})", who, fp.describe()),
        );
    }
    let able = match kind {
        IntentKind::Takeoff => c.takeoff.is_some(),
        IntentKind::Land => c.land.is_some(),
        IntentKind::ReturnHome => c.rtl.is_some(),
        IntentKind::Hold | IntentKind::Pause => c.hold.is_some(),
        IntentKind::Goto => c.hold.is_some() && v.fingerprint.class != VehicleClass::Sub,
        IntentKind::ChangeAlt => c.change_alt,
        IntentKind::Orbit => c.orbit.is_some(),
        IntentKind::StartMission | IntentKind::Resume => c.mission.is_some(),
        IntentKind::ChangeSpeed => c.speed.is_some(),
        IntentKind::Disarm => true,
    };
    if !able {
        return no(
            RefusalCode::Unsupported,
            format!(
                "{} can't {} ({})",
                who,
                kind.name().replace('_', " "),
                fp.describe()
            ),
        );
    }
    if fp.class == VehicleClass::Plane && fp.vtol == Vtol::Unknown && !kind.deescalates() {
        return no(
            RefusalCode::VtolUnknown,
            format!("{who} is a plane that hasn't said yet whether it hovers (Q_ENABLE); try again in a few seconds"),
        );
    }

    // 4. A proven recipe for this fingerprint and version.
    let recipe = if kind.deescalates() {
        None
    } else {
        match recipes::find(fp, kind) {
            Ok(r) => Some(r.id),
            Err(NoRecipe::Fingerprint) => {
                return no(
                    RefusalCode::NoRecipe,
                    format!("no proven agent recipes for {} yet: only hold, return home, land and disarm", fp.describe()),
                )
            }
            Err(NoRecipe::Version { proven }) => {
                return no(
                    RefusalCode::VersionUnproven,
                    format!(
                        "{} is not a version the agent recipes are proven on (proven: {}): only hold, return home, land and disarm",
                        fp.describe(),
                        proven.join(", ")
                    ),
                )
            }
            Err(NoRecipe::Intent { set }) => {
                return no(
                    RefusalCode::NoRecipe,
                    format!("{} is not proven on {} (recipe set {set})", kind.name(), fp.describe()),
                )
            }
        }
    };

    // 5. State.
    if !v.fresh() && !kind.deescalates() {
        return no(
            RefusalCode::LinkUnhealthy,
            format!(
                "{who}'s link is not healthy (last heard {} ms ago)",
                v.age_ms
            ),
        );
    }
    if v.high_latency && !kind.deescalates() {
        return no(
            RefusalCode::LinkUnhealthy,
            format!("{who} is only heard over a high latency link: too slow to supervise"),
        );
    }
    let limits = effective(&p.limits, ctx.envelope);
    if kind.moves() {
        if !v.has_position || v.gps_fix < 3 {
            return no(
                RefusalCode::NoPosition,
                format!("{who} has no 3D position fix"),
            );
        }
        if !v.has_home {
            return no(
                RefusalCode::NoPosition,
                format!("{who} has no home position yet"),
            );
        }
        if v.battery_remaining >= 0 && (v.battery_remaining as f32) < limits.min_battery_pct {
            return no(
                RefusalCode::LowBattery,
                format!(
                    "{who}'s battery is {}%, below the {}% limit",
                    v.battery_remaining, limits.min_battery_pct
                ),
            );
        }
    }
    let flies = matches!(
        v.fingerprint.class,
        VehicleClass::Copter | VehicleClass::Plane
    );
    match kind {
        IntentKind::Takeoff if v.airborne => {
            return no(RefusalCode::WrongState, format!("{who} is already flying"));
        }
        IntentKind::Disarm if flies && v.airborne => {
            return no(
                RefusalCode::WrongState,
                format!("{who} is flying: land first"),
            );
        }
        // A ground vehicle's "airborne" only says it is armed and moving.
        IntentKind::Disarm if !flies && v.groundspeed > 1.0 => {
            return no(
                RefusalCode::WrongState,
                format!("{who} is moving: hold first"),
            );
        }
        IntentKind::Goto | IntentKind::ChangeAlt | IntentKind::Orbit if flies && !v.airborne => {
            return no(
                RefusalCode::WrongState,
                format!("{who} is not flying: take off first"),
            );
        }
        IntentKind::StartMission
        | IntentKind::Resume
        | IntentKind::Pause
        | IntentKind::ChangeSpeed
            if !v.armed =>
        {
            return no(RefusalCode::WrongState, format!("{who} is not armed"));
        }
        // A copter or plane is armed only by takeoff; a ground vehicle is
        // armed on its way (arm_first below).
        IntentKind::Goto if flies && !v.armed => {
            return no(RefusalCode::WrongState, format!("{who} is not armed"));
        }
        _ => {}
    }

    // 6. Envelope.
    let min_alt = recipes::min_alt_m(fp);
    let alt_ok = |alt: f32| alt.is_finite() && alt >= min_alt && alt <= limits.max_alt_m;
    let alt_msg = |alt: f32| {
        format!(
            "{alt} m is outside {min_alt} to {} m above home for {who}",
            limits.max_alt_m
        )
    };
    match intent {
        Intent::Takeoff { alt_m } => {
            let lo = min_alt.max(1.0);
            if !alt_m.is_finite() || *alt_m < lo || *alt_m > limits.max_alt_m {
                return no(
                    RefusalCode::OutOfEnvelope,
                    format!(
                        "takeoff to {alt_m} m is outside {lo} to {} m",
                        limits.max_alt_m
                    ),
                );
            }
        }
        Intent::ChangeAlt { alt_m } => {
            if !alt_ok(*alt_m) {
                return no(RefusalCode::OutOfEnvelope, alt_msg(*alt_m));
            }
        }
        Intent::Goto { lat, lon, alt_m } => {
            if !valid_lat_lon(*lat, *lon) {
                return no(
                    RefusalCode::BadArgument,
                    "goto needs a real latitude and longitude".into(),
                );
            }
            if !alt_m.is_finite() {
                // A ground vehicle ignores it, but nothing non-finite is sent.
                return no(
                    RefusalCode::BadArgument,
                    "goto needs a real altitude".into(),
                );
            }
            if flies && !alt_ok(*alt_m) {
                return no(RefusalCode::OutOfEnvelope, alt_msg(*alt_m));
            }
            let d = v.from_home_m(*lat, *lon).unwrap_or(f64::INFINITY);
            if d > limits.max_radius_m as f64 {
                return no(
                    RefusalCode::OutOfEnvelope,
                    format!(
                        "that point is {d:.0} m from home, beyond the {} m limit",
                        limits.max_radius_m
                    ),
                );
            }
        }
        Intent::Orbit {
            lat,
            lon,
            radius_m,
            alt_m,
            ..
        } => {
            if !valid_lat_lon(*lat, *lon) {
                return no(
                    RefusalCode::BadArgument,
                    "orbit needs a real latitude and longitude".into(),
                );
            }
            if !radius_m.is_finite() || *radius_m < MIN_ORBIT_RADIUS || *radius_m > MAX_ORBIT_RADIUS
            {
                return no(
                    RefusalCode::BadArgument,
                    format!("orbit radius must be {MIN_ORBIT_RADIUS} to {MAX_ORBIT_RADIUS} m"),
                );
            }
            if let Some(a) = alt_m {
                if !alt_ok(*a) {
                    return no(RefusalCode::OutOfEnvelope, alt_msg(*a));
                }
            }
            let d = v.from_home_m(*lat, *lon).unwrap_or(f64::INFINITY) + *radius_m as f64;
            if d > limits.max_radius_m as f64 {
                return no(
                    RefusalCode::OutOfEnvelope,
                    format!(
                        "that orbit reaches {d:.0} m from home, beyond the {} m limit",
                        limits.max_radius_m
                    ),
                );
            }
        }
        Intent::ChangeSpeed { m_s }
            if !m_s.is_finite() || *m_s <= 0.0 || *m_s > limits.max_speed_m_s =>
        {
            return no(
                RefusalCode::OutOfEnvelope,
                format!("{m_s} m/s is outside 0 to {} m/s", limits.max_speed_m_s),
            );
        }
        _ => {}
    }

    Ok(Compiled {
        sysid: v.sysid,
        intent: intent.clone(),
        action: recipes::compile(intent),
        recipe,
        arm_first: kind == IntentKind::Goto && !flies && !v.armed,
    })
}

/// The intents this vehicle would accept now, and why each other one isn't.
pub fn offered(
    v: &VehicleView,
    ctx: &GateCtx,
) -> Vec<(IntentKind, Result<Option<&'static str>, Refusal>)> {
    IntentKind::ALL
        .iter()
        .map(|k| (*k, check(&probe(*k, v), v, ctx).map(|c| c.recipe)))
        .collect()
}

/// A harmless example of an intent for `offered`: a target right where the
/// vehicle is, at a sane height.
fn probe(k: IntentKind, v: &VehicleView) -> Intent {
    let alt = (v.alt_rel.max(recipes::min_alt_m(&v.fingerprint))).max(10.0);
    match k {
        IntentKind::Takeoff => Intent::Takeoff { alt_m: alt },
        IntentKind::Land => Intent::Land,
        IntentKind::ReturnHome => Intent::ReturnHome,
        IntentKind::Hold => Intent::Hold,
        IntentKind::Goto => Intent::Goto {
            lat: v.lat,
            lon: v.lon,
            alt_m: alt,
        },
        IntentKind::ChangeAlt => Intent::ChangeAlt { alt_m: alt },
        IntentKind::Orbit => Intent::Orbit {
            lat: v.lat,
            lon: v.lon,
            radius_m: 20.0,
            clockwise: true,
            alt_m: None,
        },
        IntentKind::StartMission => Intent::StartMission,
        IntentKind::Pause => Intent::Pause,
        IntentKind::Resume => Intent::Resume,
        IntentKind::ChangeSpeed => Intent::ChangeSpeed { m_s: 1.0 },
        IntentKind::Disarm => Intent::Disarm,
    }
}
