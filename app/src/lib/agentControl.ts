// Agent control: outside AI agents (Claude Code, Claude Desktop, any MCP
// client) read the fleet and fly simulated vehicles through MavCraft's
// command gate and supervisor, over a local MCP server (src-tauri/agent.rs,
// crates/mavcraft-agent, plugins/mcp: the Agent MCP plugin). Off by default.
//
// Separate from the in-app AI assistant (lib/ai), which can never command a
// vehicle and must never import this file (lib/ai/noVehicleAccess.test.ts).
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { invoke } from "./vehicleInvoke";
import { definePrefs } from "./prefs";
import { inTauri } from "./core";
import { useFleet, vehicleName } from "./fleet";

export type AgentLevel = "off" | "read" | "supervised" | "autonomous";
export const AGENT_LEVELS: AgentLevel[] = ["off", "read", "supervised", "autonomous"];
/** Default port; any free one works. */
export const AGENT_PORT = 8749;

export const useAgentPrefs = definePrefs("agent", {
  enabled: false,
  port: AGENT_PORT,
  defaultLevel: "supervised" as AgentLevel,
  /** "sysid@link" -> level, for vehicles that differ from the default. */
  levels: {} as Record<string, AgentLevel>,
  maxAltM: 120,
  maxRadiusM: 500,
  maxSpeedMS: 15,
  minBatteryPct: 25,
  maxTiltDeg: 60,
  maxJobS: 1800,
});

export type AgentPrefs = ReturnType<typeof useAgentPrefs.getState>;

/** The limits each field takes (the core clamps them the same way). */
export const LIMIT_RANGES = {
  maxAltM: [2, 1000],
  maxRadiusM: [10, 20000],
  maxSpeedMS: [0.5, 60],
  minBatteryPct: [0, 90],
  maxTiltDeg: [10, 90],
  maxJobS: [10, 7200],
} as const;

export interface AgentStatus {
  running: boolean;
  port: number | null;
  error: string | null;
  token: string | null;
  exe: string | null;
  realVehiclesAllowed: boolean;
}

export type JobStatus = "awaiting_approval" | "running" | "done" | "failed" | "aborted" | "overridden" | "rejected" | "expired";

export interface JobEvent {
  seq: number;
  t_ms: number;
  sysid?: number;
  code: string;
  text: string;
}

export interface JobVehicle {
  sysid: number;
  label: string;
  state: "pending" | "running" | "done" | "failed" | "overridden" | "lost";
  detail?: string;
}

export interface AgentJob {
  id: number;
  status: JobStatus;
  source: string;
  purpose?: string;
  created_ms: number;
  vehicles: JobVehicle[];
  step: number;
  steps: string[];
  events: JobEvent[];
  result?: string;
  version: number;
}

export const isLive = (j: AgentJob) => j.status === "awaiting_approval" || j.status === "running";

interface AgentState {
  status: AgentStatus | null;
  jobs: AgentJob[];
}

export const useAgent = create<AgentState>(() => ({ status: null, jobs: [] }));

/** Jobs merged by id, the newer version of each winning: the first list
 * (`agent_jobs`) may answer after live events that are newer. */
export function mergeJobs(current: AgentJob[], incoming: AgentJob[]): AgentJob[] {
  const byId = new Map<number, AgentJob>();
  for (const j of [...current, ...incoming]) {
    const had = byId.get(j.id);
    if (!had || j.version >= had.version) byId.set(j.id, j);
  }
  return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, 50);
}

function upsert(job: AgentJob) {
  useAgent.setState({ jobs: mergeJobs(useAgent.getState().jobs, [job]) });
}

/** The key the core uses for a vehicle's level and name. */
export const vehicleKey = (sysid: number, link: string) => `${sysid}@${link}`;

export function settingsPayload(p: AgentPrefs) {
  return {
    enabled: p.enabled,
    port: p.port,
    defaultLevel: p.defaultLevel,
    levels: p.levels,
    limits: {
      maxAltM: p.maxAltM,
      maxRadiusM: p.maxRadiusM,
      maxSpeedMS: p.maxSpeedMS,
      minBatteryPct: p.minBatteryPct,
      maxTiltDeg: p.maxTiltDeg,
      maxJobS: p.maxJobS,
    },
  };
}

export async function applyAgent(): Promise<AgentStatus> {
  const status = await invoke<AgentStatus>("agent_configure", { settings: settingsPayload(useAgentPrefs.getState()) });
  useAgent.setState({ status });
  return status;
}

export async function newAgentToken(): Promise<void> {
  useAgent.setState({ status: await invoke<AgentStatus>("agent_new_token") });
}

export const approveJob = (id: number, ok: boolean) => invoke<boolean>("agent_approve", { id, ok });
/** Stop one job, or every running job. */
export const stopJobs = (id?: number) => invoke<number>("agent_abort", { id: id ?? null });

/** The names the operator sees ("sysid@link" -> name), so an agent can say "Egeland". */
export function agentNames(): Record<string, string> {
  const names: Record<string, string> = {};
  for (const v of useFleet.getState().vehicles) names[vehicleKey(v.sysid, v.link)] = vehicleName(v.sysid);
  return names;
}

/** The claude command line that adds MavCraft as an MCP server. */
export function claudeCodeCommand(exe: string): string {
  return `claude mcp add mavcraft -- "${exe}" --mcp-stdio`;
}

/** Claude Desktop / generic stdio MCP client configuration. */
export function stdioConfig(exe: string): string {
  return JSON.stringify({ mcpServers: { mavcraft: { command: exe, args: ["--mcp-stdio"] } } }, null, 2);
}

/** For HTTP MCP clients. */
export function httpConfig(port: number, token: string): string {
  return JSON.stringify({ mcpServers: { mavcraft: { type: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

let started = false;

/** Main window: apply the saved settings and follow jobs. */
export function startAgentControl() {
  if (started || !inTauri) return;
  started = true;
  void applyAgent().catch(() => {});
  void listen<AgentJob>("agent", (e) => upsert(e.payload));
  void invoke<AgentJob[]>("agent_jobs").then((jobs) => useAgent.setState({ jobs: mergeJobs(useAgent.getState().jobs, jobs) }), () => {});
  // Names change when vehicles come and go and when the operator renames one.
  // Flying plugins use them too, whether the Agent MCP is on or not.
  let last = "";
  setInterval(() => {
    const names = agentNames();
    const key = JSON.stringify(names);
    if (key === last) return;
    last = key;
    void invoke("agent_set_names", { names }).catch(() => {});
  }, 3000);
}
