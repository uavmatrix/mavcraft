//! Plugins that fly: UI plugins and full-access programs (the Agent MCP is
//! one) with the `flight.command` permission submit typed [`Plan`]s through
//! the gate and supervisor. Never MAVLink, never a mode string.
//!
//! Each plugin gets its own [`Agent`] (made when it first asks), sharing the
//! fleet, the operator's limits and the vehicle [`LeaseBoard`] with every
//! other plugin's, so one vehicle is never in two jobs. Its [`Policy`] comes
//! from the pilot's grants for that plugin, per vehicle:
//!
//! * no grant: [`Level::Read`], the plugin sees the vehicle but can't
//!   command it;
//! * [`Level::Supervised`]: every job waits for the pilot's approval;
//! * [`Level::Autonomous`]: jobs start without asking.
//!
//! A grant lasts for this session (memory only) or always (saved). Every
//! call names what the app knows about the plugin right now ([`Access`]):
//! a plugin that is off, blocked or without the pilot's agreement to
//! `flight.command` is refused, and an unverified (sideloaded) one may only
//! ever command simulators. Revoking aborts its jobs (the supervisor holds
//! the vehicles) and drops the grants back to Read.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mavcraft_core::fleet::FleetJobEvent;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::agent::{JobSnapshot, LeaseBoard, StepRefusal, Validation};
use crate::audit::Audit;
use crate::gate::{Refusal, RefusalCode};
use crate::plan::Plan;
use crate::policy::{Level, Limits, Policy, REAL_VEHICLES_ALLOWED};
use crate::supervisor::FleetIo;
use crate::{Agent, AgentConfig, AgentEvent};

/// The most vehicles a plugin may hold grants for (a key per vehicle and
/// link), so a saved file stays small.
const MAX_GRANTS: usize = 64;

/// What the app knows about a plugin now. Checked on every call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Access {
    /// Installed and running: on, not blocked, not "All plugins off", not
    /// safe start.
    pub runs: bool,
    /// It asks for `flight.command` and the pilot agreed to it (an update
    /// that added it keeps it unusable until they agree again).
    pub acked: bool,
    /// From the registry (signed and reviewed). False: sideloaded from a
    /// folder, which may only ever command simulators.
    pub verified: bool,
}

impl Access {
    pub fn may_fly(self) -> bool {
        self.runs && self.acked
    }

    fn refusal(self) -> Option<Refusal> {
        if !self.runs {
            return Some(Refusal::new(
                RefusalCode::PluginOff,
                None,
                "this plugin is off",
            ));
        }
        if !self.acked {
            return Some(Refusal::new(
                RefusalCode::NotGranted,
                None,
                "the pilot hasn't agreed to flight.command for this plugin",
            ));
        }
        None
    }
}

/// The pilot's grant for one plugin on one vehicle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    /// Supervised or Autonomous (anything less is no grant).
    pub level: Level,
    /// Saved, rather than for this session only.
    pub always: bool,
}

/// A plugin's policy: Read for every vehicle unless granted more, the
/// operator's limits, simulators only when unverified, and off entirely
/// unless the plugin may fly now.
pub fn policy_for(grants: &BTreeMap<String, Grant>, limits: Limits, access: Access) -> Policy {
    Policy {
        enabled: access.may_fly(),
        default_level: Level::Read,
        levels: grants
            .iter()
            .filter(|(_, g)| g.level.may_command())
            .map(|(k, g)| (k.clone(), g.level))
            .collect(),
        limits: limits.clamped(),
        simulators_only: !access.verified,
    }
}

/// Why a vehicle that isn't a proven simulator can't be granted.
fn real_rule(verified: bool) -> &'static str {
    if REAL_VEHICLES_ALLOWED && !verified {
        "an unverified plugin may only fly simulators"
    } else {
        "plugins may only fly simulators in this version"
    }
}

/// A vehicle key as [`crate::policy::vehicle_key`] makes it: "sysid@link".
fn valid_key(k: &str) -> bool {
    k.len() <= 300
        && k.split_once('@')
            .is_some_and(|(s, l)| s.parse::<u8>().is_ok() && !l.is_empty())
}

/// What the app shows about a plugin's job.
#[derive(Debug, Clone, Serialize)]
pub struct PluginJob {
    pub plugin: String,
    pub job: JobSnapshot,
}

/// The saved grants: plugin id -> vehicle key -> level.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    plugins: BTreeMap<String, BTreeMap<String, Level>>,
}

#[derive(Default)]
struct Inner {
    agents: BTreeMap<String, Agent>,
    grants: BTreeMap<String, BTreeMap<String, Grant>>,
    /// The last access the app reported for each plugin.
    access: BTreeMap<String, Access>,
    limits: Limits,
    names: HashMap<String, String>,
}

/// Every flying plugin's agent.
pub struct Pilots {
    io: Arc<dyn FleetIo>,
    cfg: AgentConfig,
    leases: Arc<LeaseBoard>,
    audit: Option<Audit>,
    store: Option<PathBuf>,
    inner: Mutex<Inner>,
    listeners: Arc<Mutex<Vec<Sender<PluginJob>>>>,
    /// Held by everything that starts a job or changes what a plugin may
    /// do (access, grants, limits) through to the policy it publishes, so
    /// an older request never undoes a newer switch-off or revoke.
    admit: Mutex<()>,
    /// Held from the grants snapshot to the rename of the saved file.
    saving: Mutex<()>,
}

impl Pilots {
    /// `store`: where "always" grants are kept (read now, written on every
    /// change). `audit`: the trail every plugin's agent writes, each line
    /// tagged with the plugin id.
    pub fn new(
        io: Arc<dyn FleetIo>,
        cfg: AgentConfig,
        leases: Arc<LeaseBoard>,
        audit: Option<Audit>,
        store: Option<PathBuf>,
    ) -> Pilots {
        let mut grants: BTreeMap<String, BTreeMap<String, Grant>> = BTreeMap::new();
        if let Some(saved) = store
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str::<Saved>(&t).ok())
        {
            for (id, vs) in saved.plugins {
                let g: BTreeMap<String, Grant> = vs
                    .into_iter()
                    .filter(|(k, l)| valid_key(k) && l.may_command())
                    .take(MAX_GRANTS)
                    .map(|(k, level)| {
                        (
                            k,
                            Grant {
                                level,
                                always: true,
                            },
                        )
                    })
                    .collect();
                if !g.is_empty() {
                    grants.insert(id, g);
                }
            }
        }
        Pilots {
            io,
            cfg,
            leases,
            audit,
            store,
            inner: Mutex::new(Inner {
                grants,
                ..Inner::default()
            }),
            listeners: Arc::new(Mutex::new(Vec::new())),
            admit: Mutex::new(()),
            saving: Mutex::new(()),
        }
    }

    /// Hear about every plugin's job changes.
    pub fn subscribe(&self) -> Receiver<PluginJob> {
        let (tx, rx) = channel();
        self.listeners.lock().unwrap().push(tx);
        rx
    }

    /// The operator's limits (App › Plugins › Limits for flying plugins);
    /// they hold for every plugin.
    pub fn set_limits(&self, limits: Limits) {
        let _admit = self.admit.lock().unwrap();
        self.inner.lock().unwrap().limits = limits.clamped();
        for id in self.ids() {
            self.apply(&id);
        }
    }

    /// The operator's vehicle names, keyed "sysid@link".
    pub fn set_names(&self, names: HashMap<String, String>) {
        let agents: Vec<Agent> = {
            let mut i = self.inner.lock().unwrap();
            i.names = names.clone();
            i.agents.values().cloned().collect()
        };
        for a in agents {
            a.set_names(names.clone());
        }
    }

    /// Feed the core's fleet command progress to every plugin's agent.
    pub fn on_fleet_job(&self, ev: &FleetJobEvent) {
        let agents: Vec<Agent> = self
            .inner
            .lock()
            .unwrap()
            .agents
            .values()
            .cloned()
            .collect();
        for a in agents {
            a.on_fleet_job(ev);
        }
    }

    fn ids(&self) -> Vec<String> {
        self.inner.lock().unwrap().agents.keys().cloned().collect()
    }

    fn existing(&self, id: &str) -> Option<Agent> {
        self.inner.lock().unwrap().agents.get(id).cloned()
    }

    /// The plugin's agent, made on first use; its policy set from the
    /// grants and `access` as they are now.
    fn agent(&self, id: &str, access: Access) -> Agent {
        let (agent, made) = {
            let mut i = self.inner.lock().unwrap();
            i.access.insert(id.to_string(), access);
            match i.agents.get(id) {
                Some(a) => (a.clone(), false),
                None => {
                    let audit = self.audit.as_ref().map(|a| a.tagged("plugin", id));
                    let a = Agent::with_leases(
                        self.io.clone(),
                        self.cfg.clone(),
                        audit,
                        self.leases.clone(),
                    );
                    a.set_names(i.names.clone());
                    i.agents.insert(id.to_string(), a.clone());
                    (a, true)
                }
            }
        };
        if made {
            let rx = agent.subscribe();
            let listeners = self.listeners.clone();
            let plugin = id.to_string();
            let _ = std::thread::Builder::new()
                .name("plugin-flight-events".into())
                .spawn(move || {
                    while let Ok(AgentEvent::Job { job }) = rx.recv() {
                        let ev = PluginJob {
                            plugin: plugin.clone(),
                            job,
                        };
                        listeners
                            .lock()
                            .unwrap()
                            .retain(|tx| tx.send(ev.clone()).is_ok());
                    }
                });
        }
        self.apply(id);
        agent
    }

    /// The plugin's agent for a read (validate, state, parameters): it
    /// never records the access it was asked with, which may be older than
    /// a switch-off already applied; a new agent takes the latest one known.
    fn reader(&self, id: &str, access: Access) -> Agent {
        let _admit = self.admit.lock().unwrap();
        if let Some(a) = self.existing(id) {
            return a;
        }
        let known = self.inner.lock().unwrap().access.get(id).copied();
        self.agent(id, known.unwrap_or(access))
    }

    /// Set a plugin's agent's policy from its grants and last access. A
    /// vehicle that may no longer be commanded stops its job at once.
    fn apply(&self, id: &str) {
        let (agent, policy) = {
            let i = self.inner.lock().unwrap();
            let Some(a) = i.agents.get(id) else { return };
            let access = i.access.get(id).copied().unwrap_or_default();
            let empty = BTreeMap::new();
            let g = i.grants.get(id).unwrap_or(&empty);
            (a.clone(), policy_for(g, i.limits, access))
        };
        if agent.policy() != policy {
            agent.set_policy(policy);
        }
    }

    // ------------------------------------------------------------ the plugin's calls

    /// The vehicles the plugin may see, with its level on each and what
    /// each accepts now.
    pub fn vehicles(&self, id: &str, access: Access) -> Result<Value, Refusal> {
        self.vehicles_checked(id, &|| access)
    }

    /// [`Pilots::vehicles`], with the plugin's access read while nothing
    /// else changes it (the app's `access` reads the plugin store now).
    pub fn vehicles_checked(
        &self,
        id: &str,
        access: &dyn Fn() -> Access,
    ) -> Result<Value, Refusal> {
        let _admit = self.admit.lock().unwrap();
        let access = access();
        if let Some(r) = access.refusal() {
            return Err(r);
        }
        let d = self.agent(id, access).describe();
        Ok(json!({
            "real_vehicles_allowed": d["real_vehicles_allowed"],
            "simulators_only": !access.verified,
            "limits": d["limits"],
            "vehicles": d["vehicles"],
        }))
    }

    /// Start a plan for the plugin. Refused as a whole when the plugin may
    /// not fly now or any step would be refused by the gate.
    pub fn run(&self, id: &str, access: Access, plan: Plan) -> Result<JobSnapshot, Validation> {
        self.run_checked(id, &|| access, plan)
    }

    /// [`Pilots::run`], with the plugin's access read once nothing else can
    /// change it, and the job started before a switch-off or revoke can
    /// look for jobs to stop.
    pub fn run_checked(
        &self,
        id: &str,
        access: &dyn Fn() -> Access,
        plan: Plan,
    ) -> Result<JobSnapshot, Validation> {
        let _admit = self.admit.lock().unwrap();
        let access = access();
        if let Some(r) = access.refusal() {
            if let Some(a) = &self.audit {
                a.tagged("plugin", id)
                    .record("refusal", json!({ "code": r.code, "message": r.message }));
            }
            return Err(Validation {
                ok: false,
                refusals: vec![StepRefusal {
                    step: 0,
                    refusal: r,
                }],
                needs_approval: false,
            });
        }
        self.agent(id, access).run(plan, &format!("plugin:{id}"))
    }

    /// One of the plugin's own jobs.
    pub fn job(&self, id: &str, access: Access, job: u64) -> Result<Option<JobSnapshot>, Refusal> {
        if let Some(r) = access.refusal() {
            return Err(r);
        }
        Ok(self.existing(id).and_then(|a| a.job(job)))
    }

    /// The plugin stops one of its own jobs (its vehicles hold).
    pub fn abort(&self, id: &str, access: Access, job: u64) -> Result<bool, Refusal> {
        self.abort_why(id, access, job, None)
    }

    /// [`Pilots::abort`] with the plugin's reason (cut to 200 characters),
    /// which goes to the job's events and the audit trail.
    pub fn abort_why(
        &self,
        id: &str,
        access: Access,
        job: u64,
        why: Option<&str>,
    ) -> Result<bool, Refusal> {
        if let Some(r) = access.refusal() {
            return Err(r);
        }
        let why = match why.map(|w| w.split_whitespace().collect::<Vec<_>>().join(" ")) {
            Some(w) if !w.is_empty() => {
                format!(
                    "stopped by the plugin: {}",
                    w.chars().take(200).collect::<String>()
                )
            }
            _ => "stopped by the plugin".to_string(),
        };
        Ok(self.existing(id).is_some_and(|a| a.abort(job, &why)))
    }

    /// What [`Pilots::run`] would say about a plan now, without running it.
    pub fn validate(&self, id: &str, access: Access, plan: &Plan) -> Result<Validation, Refusal> {
        if let Some(r) = access.refusal() {
            return Err(r);
        }
        Ok(self.reader(id, access).validate(plan))
    }

    /// One vehicle's state, as the plugin may see it (read only).
    pub fn vehicle_state(
        &self,
        id: &str,
        access: Access,
        vehicle: &crate::plan::VehicleRef,
    ) -> Result<Value, Refusal> {
        if let Some(r) = access.refusal() {
            return Err(r);
        }
        self.reader(id, access).vehicle_state(vehicle)
    }

    /// Read up to 20 parameters of a vehicle the plugin may see (read only;
    /// nothing writes parameters through this).
    pub fn params(
        &self,
        id: &str,
        access: Access,
        vehicle: &crate::plan::VehicleRef,
        names: &[String],
    ) -> Result<Value, Refusal> {
        if let Some(r) = access.refusal() {
            return Err(r);
        }
        self.reader(id, access).params(vehicle, names)
    }

    /// The plugin's own recent jobs, newest first.
    pub fn jobs_of(&self, id: &str, access: Access) -> Result<Vec<JobSnapshot>, Refusal> {
        if let Some(r) = access.refusal() {
            return Err(r);
        }
        Ok(self.existing(id).map(|a| a.jobs()).unwrap_or_default())
    }

    // ------------------------------------------------------------ the app's

    /// The app saw the plugin change (switched, blocked, All plugins off,
    /// permission withdrawn): a plugin that may no longer fly stops every
    /// job at once.
    pub fn sync(&self, id: &str, access: Access) {
        let _admit = self.admit.lock().unwrap();
        self.sync_locked(id, access);
    }

    /// [`Pilots::sync`], with the access read once nothing else changes it.
    pub fn sync_with(&self, id: &str, access: &dyn Fn() -> Access) {
        let _admit = self.admit.lock().unwrap();
        self.sync_locked(id, access());
    }

    fn sync_locked(&self, id: &str, access: Access) {
        let Some(a) = self.existing(id) else {
            // No agent yet: remember it, so a first request can't find
            // an older access.
            self.inner
                .lock()
                .unwrap()
                .access
                .insert(id.to_string(), access);
            return;
        };
        if !access.may_fly() {
            let why = if access.runs {
                "the plugin no longer has the pilot's flight.command permission"
            } else {
                "the plugin was turned off"
            };
            for j in a.running_jobs() {
                a.abort(j, why);
            }
        }
        self.inner
            .lock()
            .unwrap()
            .access
            .insert(id.to_string(), access);
        self.apply(id);
    }

    /// Every plugin that has an agent, for [`Pilots::sync`].
    pub fn plugins(&self) -> Vec<String> {
        self.ids()
    }

    /// Stop every job of a plugin now (it is being updated, rolled back or
    /// removed). Returns how many were stopped.
    pub fn stop_plugin(&self, id: &str, why: &str) -> usize {
        let _admit = self.admit.lock().unwrap();
        self.stop_plugin_locked(id, why)
    }

    fn stop_plugin_locked(&self, id: &str, why: &str) -> usize {
        let Some(a) = self.existing(id) else { return 0 };
        a.running_jobs()
            .into_iter()
            .filter(|j| a.abort(*j, why))
            .count()
    }

    /// The plugin was removed: stop its jobs and forget its grants.
    pub fn forget(&self, id: &str) {
        let _admit = self.admit.lock().unwrap();
        self.stop_plugin_locked(id, "the plugin was removed");
        let had = self.inner.lock().unwrap().grants.remove(id);
        if had.is_some_and(|g| g.values().any(|x| x.always)) {
            self.save();
        }
        if self.existing(id).is_some() {
            // Its agent stays (its jobs' history) with nothing allowed;
            // a reinstall's switch-on syncs it again.
            self.sync_locked(id, Access::default());
        } else {
            // Nothing to keep: a reinstall starts from its own access, not
            // a remembered "removed".
            self.inner.lock().unwrap().access.remove(id);
        }
    }

    /// Every plugin's kept jobs, newest first per plugin.
    pub fn jobs(&self) -> Vec<PluginJob> {
        let agents: Vec<(String, Agent)> = self
            .inner
            .lock()
            .unwrap()
            .agents
            .iter()
            .map(|(k, a)| (k.clone(), a.clone()))
            .collect();
        agents
            .into_iter()
            .flat_map(|(plugin, a)| {
                a.jobs().into_iter().map(move |job| PluginJob {
                    plugin: plugin.clone(),
                    job,
                })
            })
            .collect()
    }

    /// The pilot's answer to a plugin's job waiting for approval.
    pub fn approve(&self, id: &str, job: u64, ok: bool) -> bool {
        self.existing(id).is_some_and(|a| a.approve(job, ok))
    }

    /// The pilot stops a plugin's job, every job of a plugin (`job` none),
    /// or every plugin's jobs (`id` none too). Returns how many.
    pub fn stop(&self, id: Option<&str>, job: Option<u64>) -> usize {
        let ids = match id {
            Some(i) => vec![i.to_string()],
            None => self.ids(),
        };
        let mut n = 0;
        for i in ids {
            let Some(a) = self.existing(&i) else { continue };
            let jobs = match job {
                Some(j) => vec![j],
                None => a.running_jobs(),
            };
            n += jobs
                .into_iter()
                .filter(|j| a.abort(*j, "stopped by the operator"))
                .count();
        }
        n
    }

    /// Whether the vehicle on `key` ("sysid@link") is a proven simulator,
    /// as the gate sees it now. None: not connected, or not known yet.
    pub fn simulator(&self, key: &str) -> Option<bool> {
        let (sys, link) = key.split_once('@')?;
        let sys = sys.parse::<u8>().ok()?;
        self.io
            .vehicles()
            .into_iter()
            .find(|v| v.sysid == sys && v.link == link)
            .and_then(|v| v.simulator)
    }

    /// What the gate knows about every connected vehicle, by key: a proven
    /// simulator (true), a real vehicle (false), or not known yet (None).
    /// Only proven simulators may be granted while real vehicles are
    /// refused, so the pilot's page shows the same answer the gate gives.
    pub fn simulators(&self) -> BTreeMap<String, Option<bool>> {
        self.io
            .vehicles()
            .into_iter()
            .map(|v| (crate::policy::vehicle_key(v.sysid, &v.link), v.simulator))
            .collect()
    }

    /// The pilot's grants for a plugin, by vehicle key.
    pub fn grants(&self, id: &str) -> BTreeMap<String, Grant> {
        self.inner
            .lock()
            .unwrap()
            .grants
            .get(id)
            .cloned()
            .unwrap_or_default()
    }

    /// Grant a plugin a level on one vehicle. Read (or Off) removes the
    /// grant, which aborts the plugin's job on that vehicle.
    pub fn set_grant(&self, id: &str, key: &str, level: Level, always: bool) -> Result<(), String> {
        let _admit = self.admit.lock().unwrap();
        self.set_grant_locked(id, key, level, always)
    }

    fn set_grant_locked(
        &self,
        id: &str,
        key: &str,
        level: Level,
        always: bool,
    ) -> Result<(), String> {
        if !valid_key(key) {
            return Err(format!("{key:?} is not a vehicle"));
        }
        if level.may_command() {
            // A grant the gate would refuse anyway is refused here too, so
            // the pilot never sees a real drone as handed to a plugin.
            let verified = self
                .inner
                .lock()
                .unwrap()
                .access
                .get(id)
                .is_some_and(|a| a.verified);
            if !(REAL_VEHICLES_ALLOWED && verified) {
                match self.simulator(key) {
                    Some(true) => {}
                    Some(false) => {
                        return Err(format!("{key} is a real vehicle; {}", real_rule(verified)))
                    }
                    None => {
                        return Err(format!(
                            "{key} has not been confirmed as a simulator yet; {}",
                            real_rule(verified)
                        ))
                    }
                }
            }
        }
        let save = {
            let mut i = self.inner.lock().unwrap();
            let g = i.grants.entry(id.to_string()).or_default();
            let was_saved = g.get(key).is_some_and(|x| x.always);
            if level.may_command() {
                if !g.contains_key(key) && g.len() >= MAX_GRANTS {
                    return Err("too many vehicles granted".into());
                }
                g.insert(key.to_string(), Grant { level, always });
            } else {
                g.remove(key);
            }
            if g.is_empty() {
                i.grants.remove(id);
            }
            was_saved || always
        };
        if let Some(a) = &self.audit {
            a.tagged("plugin", id).record(
                "grant",
                json!({ "vehicle": key, "level": level, "always": always }),
            );
        }
        if save {
            self.save();
        }
        self.apply(id);
        Ok(())
    }

    /// Revoke: abort the plugin's jobs (on `key` only, or all of them) and
    /// drop its grants there back to Read. Returns how many jobs stopped.
    pub fn revoke(&self, id: &str, key: Option<&str>) -> usize {
        let _admit = self.admit.lock().unwrap();
        let mut stopped = 0;
        match key {
            None => {
                stopped =
                    self.stop_plugin_locked(id, "the pilot revoked the plugin's flight access");
                let had = self.inner.lock().unwrap().grants.remove(id);
                if had.is_some_and(|g| g.values().any(|x| x.always)) {
                    self.save();
                }
            }
            Some(k) => {
                // Jobs on that vehicle stop when the policy drops it (below);
                // count them first.
                if let (Some(a), Some((sys, _))) = (self.existing(id), k.split_once('@')) {
                    if let Ok(sys) = sys.parse::<u8>() {
                        for j in a.running_jobs() {
                            let on = a
                                .job(j)
                                .is_some_and(|s| s.vehicles.iter().any(|v| v.sysid == sys));
                            if on && a.abort(j, "the pilot revoked the plugin's flight access") {
                                stopped += 1;
                            }
                        }
                    }
                }
                let _ = self.set_grant_locked(id, k, Level::Read, false);
            }
        }
        if let Some(a) = &self.audit {
            a.tagged("plugin", id)
                .record("revoke", json!({ "vehicle": key, "stopped": stopped }));
        }
        self.apply(id);
        stopped
    }

    fn save(&self) {
        let Some(path) = &self.store else { return };
        let _saving = self.saving.lock().unwrap();
        let saved = Saved {
            plugins: self
                .inner
                .lock()
                .unwrap()
                .grants
                .iter()
                .map(|(id, g)| {
                    (
                        id.clone(),
                        g.iter()
                            .filter(|(_, x)| x.always)
                            .map(|(k, x)| (k.clone(), x.level))
                            .collect::<BTreeMap<_, _>>(),
                    )
                })
                .filter(|(_, g)| !g.is_empty())
                .collect(),
        };
        let write = || -> std::io::Result<()> {
            if let Some(d) = path.parent() {
                std::fs::create_dir_all(d)?;
            }
            let tmp = path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&saved)?)?;
            std::fs::rename(&tmp, path)
        };
        if let Err(e) = write() {
            log::warn!("plugin flight grants {}: {e}", path.display());
        }
    }

    /// Stop every plugin's jobs and wait for their holds (the app is
    /// closing). False if the time ran out.
    pub fn stop_all_and_wait(&self, why: &str, timeout: Duration) -> bool {
        let agents: Vec<Agent> = self
            .inner
            .lock()
            .unwrap()
            .agents
            .values()
            .cloned()
            .collect();
        let until = std::time::Instant::now() + timeout;
        for a in &agents {
            for j in a.running_jobs() {
                a.abort(j, why);
            }
        }
        agents.iter().all(|a| {
            a.stop_all_and_wait(
                why,
                until.saturating_duration_since(std::time::Instant::now()),
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on() -> Access {
        Access {
            runs: true,
            acked: true,
            verified: true,
        }
    }

    #[test]
    fn policy_is_read_by_default_and_follows_grants() {
        let mut g = BTreeMap::new();
        g.insert(
            "1@tcp:a".to_string(),
            Grant {
                level: Level::Supervised,
                always: false,
            },
        );
        g.insert(
            "2@tcp:a".to_string(),
            Grant {
                level: Level::Autonomous,
                always: true,
            },
        );
        let p = policy_for(&g, Limits::default(), on());
        assert!(p.enabled);
        assert!(!p.simulators_only);
        assert_eq!(p.level_of(1, "tcp:a"), Level::Supervised);
        assert_eq!(p.level_of(2, "tcp:a"), Level::Autonomous);
        assert_eq!(p.level_of(3, "tcp:a"), Level::Read);
        // The same system id on another link is another vehicle.
        assert_eq!(p.level_of(1, "udp:b"), Level::Read);
    }

    #[test]
    fn a_plugin_that_may_not_fly_gets_a_disabled_policy() {
        let g = BTreeMap::new();
        for a in [
            Access {
                runs: false,
                ..on()
            },
            Access {
                acked: false,
                ..on()
            },
        ] {
            assert!(!policy_for(&g, Limits::default(), a).enabled);
            assert!(a.refusal().is_some());
        }
        let side = Access {
            verified: false,
            ..on()
        };
        assert!(policy_for(&g, Limits::default(), side).simulators_only);
    }

    #[test]
    fn vehicle_keys_are_checked() {
        assert!(valid_key("1@tcp:127.0.0.1:5760"));
        assert!(!valid_key("x@tcp"));
        assert!(!valid_key("1@"));
        assert!(!valid_key("300@tcp"));
        assert!(!valid_key(&format!("1@{}", "a".repeat(400))));
    }
}
