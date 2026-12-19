// Parameter and mission proposals from plugins (params.propose,
// mission.propose). A proposal never changes anything by itself: it is a
// card for the pilot. Review puts parameter values into the Params page as
// unsaved edits, marked with the plugin's name, or the mission into the Plan
// view as unsaved edits; only the pilot's Write sends either to the vehicle.
// Each proposal is bound to the vehicle it was made for.
import { create } from "zustand";
import i18n from "../i18n";
import type { MissionItem } from "./core";
import { vehicleKey } from "./ai/context";
import { stageParam } from "./ai/stage";
import { commonPrefix } from "./ai/apply";
import { commandDef } from "./missionCommands";
import { paramValue } from "./paramNames";
import { useApp } from "./store";
import { useGeo } from "./geofence";
import { currentCal } from "./calCancel";

export const MAX_PARAMS = 64;
export const MAX_ITEMS = 500;
const MAX_NOTE = 300;

export interface ParamChange {
  name: string;
  from: number;
  to: number;
}

export interface Proposal {
  id: number;
  plugin: string;
  pluginName: string;
  kind: "params" | "mission";
  /** The vehicle it was checked against (ai/context vehicleKey). */
  vehicle: string;
  note: string;
  params?: ParamChange[];
  mission?: MissionItem[];
}

export const useProposals = create<{ list: Proposal[] }>(() => ({ list: [] }));

let seq = 0;
class Refused extends Error {}

function add(p: Omit<Proposal, "id">): number {
  const id = ++seq;
  // One open proposal of each kind per plugin: a newer one replaces it.
  useProposals.setState((s) => ({ list: [...s.list.filter((x) => !(x.plugin === p.plugin && x.kind === p.kind)), { ...p, id }] }));
  return id;
}

const noteOf = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE) : "");

/** The shown vehicle's values of `names` (missing: null). */
export function readParams(names: unknown): Record<string, number | null> {
  const s = useApp.getState();
  if (!Array.isArray(names) || names.length > 256) throw new Refused("names: a list of up to 256 parameter names");
  const out: Record<string, number | null> = {};
  for (const n of names) if (typeof n === "string" && n.length <= 32) out[n] = paramValue(s.params, n, s.t?.firmware) ?? null;
  return out;
}

/** Check a plugin's parameter proposal against the shown vehicle and put up its card. */
export function proposeParams(plugin: string, pluginName: string, values: unknown, note: unknown): { id: number; changes: number } {
  const s = useApp.getState();
  const vehicle = vehicleKey();
  if (!vehicle || !s.t) throw new Refused("no vehicle");
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Refused("values: { NAME: number }");
  const entries = Object.entries(values as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_PARAMS) throw new Refused(`1 to ${MAX_PARAMS} parameters`);
  const params: ParamChange[] = [];
  for (const [name, to] of entries) {
    if (typeof to !== "number" || !Number.isFinite(to)) throw new Refused(`${name}: not a number`);
    const from = paramValue(s.params, name, s.t.firmware);
    if (from === undefined) throw new Refused(`${name}: the vehicle has no such parameter`);
    if (from !== to) params.push({ name, from, to });
  }
  if (!params.length) return { id: 0, changes: 0 };
  return { id: add({ plugin, pluginName, kind: "params", vehicle, note: noteOf(note), params }), changes: params.length };
}

/** The plan as plugins see it: positions and heights (m, as framed), with the raw command. */
export function readMission() {
  return useApp.getState().mission.map((it) => ({ command: it.command, frame: it.frame, lat: it.x, lon: it.y, alt: it.z, params: [it.param1, it.param2, it.param3, it.param4] }));
}

/** Check a plugin's mission and put up its card. Items: { command, lat, lon, alt, frame?, params? }. */
export function proposeMission(plugin: string, pluginName: string, items: unknown, note: unknown): { id: number; items: number } {
  const s = useApp.getState();
  const vehicle = vehicleKey();
  if (!vehicle || !s.t) throw new Refused("no vehicle");
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) throw new Refused(`1 to ${MAX_ITEMS} items`);
  const num = (v: unknown, def: number) => (typeof v === "number" && Number.isFinite(v) ? v : def);
  const mission: MissionItem[] = items.map((raw, i) => {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const command = r.command;
    if (typeof command !== "number" || !commandDef(command, s.t?.firmware)) throw new Refused(`item ${i + 1}: unknown command`);
    const lat = num(r.lat, 0);
    const lon = num(r.lon, 0);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Refused(`item ${i + 1}: position out of range`);
    const frame = num(r.frame, 3);
    if (![0, 3, 10].includes(frame)) throw new Refused(`item ${i + 1}: frame must be 0 (sea level), 3 (above home) or 10 (above terrain)`);
    const p = Array.isArray(r.params) ? r.params : [];
    return { seq: i, frame, command, autocontinue: true, param1: num(p[0], 0), param2: num(p[1], 0), param3: num(p[2], 0), param4: num(p[3], 0), x: lat, y: lon, z: num(r.alt, 0) };
  });
  return { id: add({ plugin, pluginName, kind: "mission", vehicle, note: noteOf(note), mission }), items: mission.length };
}

export function dismissProposal(id: number) {
  useProposals.setState((s) => ({ list: s.list.filter((x) => x.id !== id) }));
}

/** Drop a plugin's proposals (it was switched off or removed). */
export function dropProposalsOf(plugin: string) {
  useProposals.setState((s) => ({ list: s.list.filter((x) => x.plugin !== plugin) }));
}

export type ReviewResult = "ok" | "otherVehicle" | "busy";

/** The pilot pressed Review: stage the values or put the plan up, unsent, and show it. */
export function reviewProposal(p: Proposal): ReviewResult {
  if (vehicleKey() !== p.vehicle) return "otherVehicle";
  const s = useApp.getState();
  if (p.kind === "params" && p.params) {
    for (const c of p.params) stageParam(c.name, c.to, p.vehicle, p.pluginName);
    const filter = p.params.length === 1 ? p.params[0].name : commonPrefix(p.params.map((c) => c.name));
    s.set({ view: "params", paramFilter: filter });
  } else if (p.kind === "mission" && p.mission) {
    if (currentCal()) return "busy";
    useGeo.getState().set({ layer: "mission" });
    s.set({ mission: p.mission.map((it, i) => ({ ...it, seq: i })), missionDirty: true, selectedWp: null, view: "plan" });
  }
  s.closeUnpinnedDrawers();
  dismissProposal(p.id);
  return "ok";
}

/** One line for the card: what it changes. */
export function proposalSummary(p: Proposal): string {
  if (p.kind === "params") return i18n.t("plugins.proposal.params", { count: p.params?.length ?? 0 });
  return i18n.t("plugins.proposal.mission", { count: p.mission?.length ?? 0 });
}
