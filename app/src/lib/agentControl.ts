// Limits for flying plugins: the pilot's ceiling for every plugin that flies
// through MavCraft's command gate and supervisor (src-tauri/plugin_flight.rs,
// crates/mavcraft-agent), the Agent MCP plugin (outside AI agents such as
// Claude Code) included. Set in App › Plugins; kept under the "agent" key,
// where Agent control kept them before the Agent MCP became a registry
// plugin, so a pilot's limits carry over. Also the job types the top-bar
// chip and the safety layer show, and the vehicle names plugins see.
//
// Separate from the in-app AI assistant (lib/ai), which can never command a
// vehicle and must never import this file (lib/ai/noVehicleAccess.test.ts).
import { invoke } from "./vehicleInvoke";
import { definePrefs } from "./prefs";
import { inTauri } from "./core";
import { useFleet, vehicleName } from "./fleet";

export type AgentLevel = "off" | "read" | "supervised" | "autonomous";

export const useAgentPrefs = definePrefs("agent", {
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

/** The key the core uses for a vehicle's grant and name. */
export const vehicleKey = (sysid: number, link: string) => `${sysid}@${link}`;

/** The limits as the core takes them. */
export function limitsPayload(p: AgentPrefs) {
  return {
    maxAltM: p.maxAltM,
    maxRadiusM: p.maxRadiusM,
    maxSpeedMS: p.maxSpeedMS,
    minBatteryPct: p.minBatteryPct,
    maxTiltDeg: p.maxTiltDeg,
    maxJobS: p.maxJobS,
  };
}

/** Send the saved limits to the core (every flying plugin's jobs). */
export async function applyLimits(): Promise<void> {
  await invoke("plugin_flight_limits", { limits: limitsPayload(useAgentPrefs.getState()) });
}

/** The names the operator sees ("sysid@link" -> name), so a plugin's agent can say "Egeland". */
export function agentNames(): Record<string, string> {
  const names: Record<string, string> = {};
  for (const v of useFleet.getState().vehicles) names[vehicleKey(v.sysid, v.link)] = vehicleName(v.sysid);
  return names;
}

let started = false;

/** Main window: apply the saved limits and keep the vehicle names current. */
export function startAgentControl() {
  if (started || !inTauri) return;
  started = true;
  void applyLimits().catch(() => {});
  // Names change when vehicles come and go and when the operator renames one.
  let last = "";
  setInterval(() => {
    const names = agentNames();
    const key = JSON.stringify(names);
    if (key === last) return;
    last = key;
    void invoke("plugin_flight_set_names", { names }).catch(() => {});
  }, 3000);
}
