// Parameter, mission and file proposals from plugins (params.propose,
// mission.propose, and files.propose in pluginFiles.ts). A proposal never changes anything by itself: it is a
// card for the pilot. Review puts parameter values into the Params page as
// unsaved edits, marked with the plugin's name, or the mission into the Plan
// view as unsaved edits; only the pilot's Write sends either to the vehicle.
// File changes open in a dialog that shows each file; its button makes them.
// Each proposal is bound to the vehicle it was made for.
import { create } from "zustand";
import i18n from "../i18n";
import type { MissionItem } from "./core";
import { vehicleKey } from "./ai/context";
import { stageParam } from "./ai/stage";
import { commonPrefix } from "./ai/apply";
import { commandDef } from "./missionCommands";
import { alreadyHas } from "./paramEdits";
import { paramValue, resolveParam } from "./paramNames";
import { CMD, FRAME_MISSION } from "./mission";
import { homeItem } from "./homeItem";
import { POPOUT } from "./popout";
import { leaveLibraryMission } from "./missionLibrary";
import { useApp } from "./store";
import { useGeo } from "./geofence";
import { currentCal } from "./calCancel";
import type { FileChange } from "./tools";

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
  kind: "params" | "mission" | "files";
  /** The vehicle it was checked against (ai/context vehicleKey). */
  vehicle: string;
  note: string;
  params?: ParamChange[];
  mission?: MissionItem[];
  files?: ProposedFile[];
}

/** One proposed file change, with what it does on the vehicle now. */
export interface ProposedFile {
  change: FileChange;
  /** The size of the file it replaces or deletes; null for a new one. */
  replaces: number | null;
  /** The file it replaces, deletes or renames, as the pilot saw it (size and CRC). */
  seen: string | null;
}

export const useProposals = create<{ list: Proposal[]; /** The file proposal open in the review dialog. */ reviewing: number | null }>(() => ({ list: [], reviewing: null }));

let seq = 0;
export class Refused extends Error {}

// The cards live in the main window: a frame in a pop-out (map, gadget board)
// is told so instead of getting an id for a card nobody sees.
export function mainOnlyCall() {
  if (POPOUT) throw new Refused("proposals can only be made from a plugin in the main window");
}

export function addProposal(p: Omit<Proposal, "id">): number {
  const id = ++seq;
  // One open proposal of each kind per plugin: a newer one replaces it.
  useProposals.setState((s) => ({ list: [...s.list.filter((x) => !(x.plugin === p.plugin && x.kind === p.kind)), { ...p, id }] }));
  return id;
}

export const noteOf = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE) : "");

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
  mainOnlyCall();
  const s = useApp.getState();
  const vehicle = vehicleKey();
  if (!vehicle || !s.t) throw new Refused("no vehicle");
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Refused("values: { NAME: number }");
  const entries = Object.entries(values as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_PARAMS) throw new Refused(`1 to ${MAX_PARAMS} parameters`);
  const params: ParamChange[] = [];
  for (const [name, to] of entries) {
    if (typeof to !== "number" || !Number.isFinite(to)) throw new Refused(`${name}: not a number`);
    // An ArduPilot release that renamed it (RTL_ALT -> RTL_ALT_M): stage the
    // vehicle's own name, with the value in that name's unit.
    const r = resolveParam(s.params, name, s.t.firmware);
    if (!r) throw new Refused(`${name}: the vehicle has no such parameter`);
    const from = s.params[r.name]!.value;
    const want = r.alias ? r.alias.toPartner(to) : to;
    if (!Number.isFinite(want)) throw new Refused(`${name}: not a number`);
    // The vehicle keeps 0.12 as the nearest 32-bit number: that is no change.
    if (!alreadyHas(from, want) && !params.some((c) => c.name === r.name)) params.push({ name: r.name, from, to: want });
  }
  if (!params.length) return { id: 0, changes: 0 };
  return { id: addProposal({ plugin, pluginName, kind: "params", vehicle, note: noteOf(note), params }), changes: params.length };
}

/** The plan as plugins see it, without the home row: positions and heights (m, as framed), with the raw command. */
export function readMission() {
  const m = useApp.getState().mission;
  const items = m.length && m[0].frame === 0 && m[0].command === CMD.NAV_WAYPOINT ? m.slice(1) : m;
  return items.map((it) => ({ command: it.command, frame: it.frame, lat: it.x, lon: it.y, alt: it.z, params: [it.param1, it.param2, it.param3, it.param4] }));
}

/** Check a plugin's mission and put up its card. Items: { command, lat, lon, alt, frame?, params? }. */
export function proposeMission(plugin: string, pluginName: string, items: unknown, note: unknown): { id: number; items: number } {
  mainOnlyCall();
  const s = useApp.getState();
  const vehicle = vehicleKey();
  if (!vehicle || !s.t) throw new Refused("no vehicle");
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) throw new Refused(`1 to ${MAX_ITEMS} items`);
  // Numbers a plugin gives must be real numbers; only fields it leaves out get defaults.
  const num = (v: unknown, def: number | null, what: string, i: number): number => {
    if (v === undefined || v === null) {
      if (def === null) throw new Refused(`item ${i + 1}: ${what} is missing`);
      return def;
    }
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Refused(`item ${i + 1}: ${what} is not a number`);
    return v;
  };
  const mission: MissionItem[] = items.map((raw, i) => {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const command = r.command;
    const def = typeof command === "number" ? commandDef(command, s.t?.firmware) : undefined;
    if (typeof command !== "number" || !def) throw new Refused(`item ${i + 1}: unknown command`);
    const hasPos = def.pos;
    const hasAlt = def.pos || !!def.alt;
    const lat = num(r.lat, hasPos ? null : 0, "lat", i);
    const lon = num(r.lon, hasPos ? null : 0, "lon", i);
    const alt = num(r.alt, hasAlt ? null : 0, "alt", i);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Refused(`item ${i + 1}: position out of range`);
    // Frame 2 (mission) is how a plan marks commands with no position or height (speed, RTL).
    const frame = num(r.frame, hasPos || hasAlt ? 3 : FRAME_MISSION, "frame", i);
    const frames = hasPos || hasAlt ? [0, 3, 10] : [FRAME_MISSION, 0, 3, 10];
    if (!frames.includes(frame)) throw new Refused(`item ${i + 1}: frame must be 0 (sea level), 3 (above home) or 10 (above terrain)${hasPos || hasAlt ? "" : ", or 2 for a command without a position"}`);
    if (r.params !== undefined && (!Array.isArray(r.params) || r.params.length > 4)) throw new Refused(`item ${i + 1}: params is a list of up to 4 numbers`);
    const p = (r.params as unknown[] | undefined) ?? [];
    return { seq: i + 1, frame, command, autocontinue: true, param1: num(p[0], 0, "params[0]", i), param2: num(p[1], 0, "params[1]", i), param3: num(p[2], 0, "params[2]", i), param4: num(p[3], 0, "params[3]", i), x: lat, y: lon, z: alt };
  });
  return { id: addProposal({ plugin, pluginName, kind: "mission", vehicle, note: noteOf(note), mission }), items: mission.length };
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
  // Not in the middle of a calibration: Review leaves Setup without its cancel step.
  if (currentCal()) return "busy";
  if (p.kind === "files") {
    useProposals.setState({ reviewing: p.id });
    return "ok";
  }
  const s = useApp.getState();
  if (p.kind === "params" && p.params) {
    for (const c of p.params) stageParam(c.name, c.to, p.vehicle, p.pluginName);
    const filter = p.params.length === 1 ? p.params[0].name : commonPrefix(p.params.map((c) => c.name));
    s.set({ view: "params", paramFilter: filter });
  } else if (p.kind === "mission" && p.mission) {
    useGeo.getState().set({ layer: "mission" });
    leaveLibraryMission();
    // Plan's row 0 is home; the plugin's items follow it.
    s.set({ mission: [homeItem(), ...p.mission].map((it, i) => ({ ...it, seq: i })), missionDirty: true, selectedWp: null, view: "plan" });
  }
  s.closeUnpinnedDrawers();
  dismissProposal(p.id);
  return "ok";
}

/** One line for the card: what it changes. */
export function proposalSummary(p: Proposal): string {
  if (p.kind === "params") return i18n.t("plugins.proposal.params", { count: p.params?.length ?? 0 });
  if (p.kind === "files") return i18n.t("plugins.proposal.files", { count: p.files?.length ?? 0 });
  return i18n.t("plugins.proposal.mission", { count: p.mission?.length ?? 0 });
}
