// Flying plugins: UI plugins (through the broker, lib/pluginHost.ts) and
// full-access programs such as the Agent MCP (through the host API) with the
// `flight.command` permission submit typed plans to the command gate and
// supervisor (src-tauri/plugin_flight.rs, crates/mavcraft-agent/src/pilots.rs). This file is the pilot's side: the
// plugins' jobs for the top-bar chip and the safety layer, and the per
// vehicle grants on a plugin's page. Plugins never reach these calls.
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { invoke } from "./vehicleInvoke";
import { inTauri } from "./core";
import { isLive, type AgentJob, type AgentLevel } from "./agentControl";

export interface PluginJob {
  plugin: string;
  job: AgentJob;
}

/** The pilot's grant for one plugin on one vehicle ("sysid@link"). */
export interface FlightGrant {
  level: AgentLevel;
  /** Saved; otherwise for this session only. */
  always: boolean;
}

/** What the level picker offers: no (Read), ask each job (Supervised), without asking (Autonomous). */
export const GRANT_LEVELS = ["read", "supervised", "autonomous"] as const;
export type GrantLevel = (typeof GRANT_LEVELS)[number];

/** What the gate knows about a connected vehicle: only a proven simulator ("sim") can be granted. */
export type SimStatus = "sim" | "demo" | "real" | "checking";

/** A vehicle's status, unknown keys (just joined, not asked yet) as "checking". */
export const simStatusOf = (all: Record<string, SimStatus> | undefined, key: string): SimStatus => all?.[key] ?? "checking";

/** Whether the pilot can grant a plugin flight on a vehicle with this status. */
export const grantable = (s: SimStatus) => s === "sim";

interface State {
  jobs: PluginJob[];
  /** Vehicle key -> what the gate knows about it, as last asked. */
  simulators: Record<string, SimStatus>;
  /** Plugin id -> vehicle key -> grant, as last loaded. */
  grants: Record<string, Record<string, FlightGrant>>;
}

export const usePluginFlight = create<State>(() => ({ jobs: [], grants: {}, simulators: {} }));

const keyOf = (j: PluginJob) => `${j.plugin}#${j.job.id}`;

/** Jobs merged by plugin and id, the newer version winning, newest first. */
export function mergePluginJobs(current: PluginJob[], incoming: PluginJob[]): PluginJob[] {
  const by = new Map<string, PluginJob>();
  for (const j of [...current, ...incoming]) {
    const had = by.get(keyOf(j));
    if (!had || j.job.version >= had.job.version) by.set(keyOf(j), j);
  }
  const all = [...by.values()].sort((a, b) => b.job.created_ms - a.job.created_ms || b.job.id - a.job.id);
  // Every live job stays (its indicator and Approve/Stop); only finished history is capped.
  let finished = 0;
  return all.filter((j) => isLive(j.job) || ++finished <= HISTORY);
}

/** Finished jobs kept for the pages. */
const HISTORY = 100;

/** Live (waiting or running) jobs per plugin. */
export function flyingPlugins(jobs: PluginJob[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const j of jobs) if (isLive(j.job)) m.set(j.plugin, (m.get(j.plugin) ?? 0) + 1);
  return m;
}

export const approvePluginJob = (plugin: string, id: number, ok: boolean) => invoke<boolean>("plugin_flight_approve", { plugin, id, ok });

/** Stop one job, every job of a plugin, or every plugin's jobs. */
export const stopPluginJobs = (plugin?: string, id?: number) => invoke<number>("plugin_flight_stop", { plugin: plugin ?? null, id: id ?? null });

function setGrants(plugin: string, g: Record<string, FlightGrant>) {
  usePluginFlight.setState((s) => ({ grants: { ...s.grants, [plugin]: g } }));
}

export async function loadGrants(plugin: string): Promise<void> {
  setGrants(plugin, await invoke<Record<string, FlightGrant>>("plugin_flight_grants", { plugin }));
}

/** Ask the gate which connected vehicles are proven simulators. */
export async function loadSimulators(): Promise<void> {
  const simulators = await invoke<Record<string, SimStatus>>("plugin_flight_simulators");
  usePluginFlight.setState({ simulators });
}

export async function setGrant(plugin: string, vehicle: string, level: GrantLevel, always: boolean): Promise<void> {
  setGrants(plugin, await invoke<Record<string, FlightGrant>>("plugin_flight_grant", { plugin, vehicle, level, always }));
}

/** Stop the plugin's jobs (on one vehicle, or all) and drop its grants there to Read. */
export async function revokeFlight(plugin: string, vehicle?: string): Promise<void> {
  setGrants(plugin, await invoke<Record<string, FlightGrant>>("plugin_flight_revoke", { plugin, vehicle: vehicle ?? null }));
}

let started = false;

/** Main window: follow every plugin's jobs. */
export function startPluginFlight() {
  if (started || !inTauri) return;
  started = true;
  const add = (incoming: PluginJob[]) => usePluginFlight.setState({ jobs: mergePluginJobs(usePluginFlight.getState().jobs, incoming) });
  void listen<PluginJob>("plugin-flight", (e) => add([e.payload]));
  void invoke<PluginJob[]>("plugin_flight_jobs").then(add, () => {});
}
