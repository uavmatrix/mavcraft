// DroneCAN setup: which CAN ports run DroneCAN, node labels, parameter
// values typed by the operator, and the page's live state. The protocol
// itself is in the core (mavcraft-core `dronecan`); this only shows it.
import { create } from "zustand";
import { core, inTauri, isCoreError, type CanNode, type CanParam, type CanState, type CanTrafficRow, type CanValue } from "./core";
import { definePrefs } from "./prefs";

type Params = Record<string, { value: number } | undefined>;

/** ArduPilot CAN_Dn_PROTOCOL values (4.6 metadata), kept in English. */
export const CAN_PROTOCOLS: [number, string][] = [
  [0, "Disabled"],
  [1, "DroneCAN"],
  [4, "PiccoloCAN"],
  [6, "EFI_NWPMU"],
  [7, "USD1"],
  [8, "KDECAN"],
  [10, "Scripting"],
  [11, "Benewake"],
  [12, "Scripting2"],
  [13, "TOFSenseP"],
  [14, "RadarCAN (NanoRadar/Hexsoon)"],
];
export const CAN_BITRATES = [125000, 250000, 500000, 1000000];

export interface CanPort {
  /** 0-based interface (CAN_P1 is 0), as the core and MAVLink number it. */
  bus: number;
  /** 1-based driver slot, 0 when the port is off. */
  driver: number;
  bitrate: number | undefined;
  /** CAN_Dn_PROTOCOL of its driver, undefined until the driver exists. */
  protocol: number | undefined;
}

/** The CAN ports this board has (CAN_P1..3), with their driver and protocol. */
export function canPorts(p: Params): CanPort[] {
  const out: CanPort[] = [];
  for (let i = 1; i <= 3; i++) {
    const driver = p[`CAN_P${i}_DRIVER`]?.value;
    if (driver === undefined) continue;
    out.push({
      bus: i - 1,
      driver,
      bitrate: p[`CAN_P${i}_BITRATE`]?.value,
      protocol: driver > 0 ? p[`CAN_D${driver}_PROTOCOL`]?.value : undefined,
    });
  }
  return out;
}

/** The buses to watch: ports on, with a DroneCAN driver. */
export const dronecanBuses = (p: Params) =>
  canPorts(p)
    .filter((c) => c.driver > 0 && c.protocol === 1)
    .map((c) => c.bus);

/** Health colour key: ok, warn, bad, or off for a node that went silent. */
export function healthTone(n: Pick<CanNode, "online" | "status">): "ok" | "warn" | "bad" | "off" {
  if (!n.online) return "off";
  return n.status.health === 0 ? "ok" : n.status.health === 1 ? "warn" : "bad";
}

/** Mode i18n key ending. */
export function modeKey(mode: number): string {
  return ["operational", "initialization", "maintenance", "softwareUpdate"][mode] ?? (mode === 7 ? "offline" : "unknown");
}

export function fmtUptime(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h >= 24 ? `${Math.floor(h / 24)}d ${p(h % 24)}:${p(m)}` : `${p(h)}:${p(m)}:${p(sec)}`;
}

export function swVersion(n: CanNode): string | null {
  const i = n.info;
  if (!i) return null;
  return `${i.sw_major}.${i.sw_minor}`;
}

export function vcsHex(v: number | null | undefined): string | null {
  return v === null || v === undefined ? null : v.toString(16).padStart(7, "0");
}

/** The vendor part of a node name ("com.cubepilot.here4" → "here4"), for a short label. */
export function shortName(name: string): string {
  const parts = name.split(/[.:]/).filter(Boolean);
  return parts[parts.length - 1] ?? name;
}

/** Value as the operator sees it. */
export function showValue(v: CanValue): string {
  switch (v.type) {
    case "empty":
      return "";
    case "int":
      return String(v.value);
    case "real":
      return String(+v.value.toPrecision(7));
    case "bool":
      return v.value ? "1" : "0";
    case "text":
      return v.value;
  }
}

const num = (v: CanValue) => (v.type === "int" || v.type === "real" ? v.value : undefined);

/**
 * Parse what the operator typed into the parameter's own type. Integers must
 * be whole, and both kinds stay within the node's min and max when it gives them.
 */
export function parseValue(p: CanParam, text: string): { ok: true; value: CanValue } | { ok: false; why: "number" | "whole" | "range" } {
  const s = text.trim().replace(",", ".");
  if (p.value.type === "text") return { ok: true, value: { type: "text", value: text } };
  if (p.value.type === "bool") {
    if (["1", "true", "on"].includes(s.toLowerCase())) return { ok: true, value: { type: "bool", value: true } };
    if (["0", "false", "off"].includes(s.toLowerCase())) return { ok: true, value: { type: "bool", value: false } };
    return { ok: false, why: "number" };
  }
  const v = Number(s);
  if (s === "" || !isFinite(v)) return { ok: false, why: "number" };
  if (p.value.type === "int" && !Number.isInteger(v)) return { ok: false, why: "whole" };
  const lo = num(p.min);
  const hi = num(p.max);
  if ((lo !== undefined && v < lo) || (hi !== undefined && v > hi)) return { ok: false, why: "range" };
  return {
    ok: true,
    value: p.value.type === "int" ? { type: "int", value: v } : { type: "real", value: v },
  };
}

export function sameValue(a: CanValue, b: CanValue): boolean {
  return showValue(a) === showValue(b) && a.type === b.type;
}

/** Firmware progress 0..1. */
export const fwProgress = (sent: number, size: number) => (size > 0 ? Math.min(1, sent / size) : 0);

// ---------------------------------------------------------------- live state

export const useCanPrefs = definePrefs("dronecan", { traffic: false });

const RATE_HISTORY = 40;
const TRAFFIC_ROWS = 400;

export interface NodeKey {
  bus: number;
  id: number;
}

interface CanStore {
  state: CanState | null;
  /** Frame rate history per bus, for the sparkline. */
  rates: Record<number, number[]>;
  traffic: CanTrafficRow[];
  paused: boolean;
  selected: NodeKey | null;
  /** The right panel shows the port settings instead of a node. */
  ports: boolean;
  error: string | null;
  set: (s: Partial<CanStore>) => void;
}

export const useCan = create<CanStore>((set) => ({
  state: null,
  rates: {},
  traffic: [],
  paused: false,
  selected: null,
  ports: false,
  error: null,
  set,
}));

/** Fold a new snapshot in: append rate history and traffic rows. */
export function applyState(prev: Pick<CanStore, "rates" | "traffic" | "paused">, s: CanState): Pick<CanStore, "state" | "rates" | "traffic"> {
  const rates = { ...prev.rates };
  for (const b of s.buses) {
    const h = [...(rates[b.bus] ?? []), b.rate];
    rates[b.bus] = h.length > RATE_HISTORY ? h.slice(h.length - RATE_HISTORY) : h;
  }
  let traffic = prev.traffic;
  if (s.traffic.length && !prev.paused) {
    traffic = [...prev.traffic, ...s.traffic];
    if (traffic.length > TRAFFIC_ROWS) traffic = traffic.slice(traffic.length - TRAFFIC_ROWS);
  }
  return { state: s, rates, traffic };
}

/** Rows matching the filter: node id ("124", "#124") or part of the type name. */
export function filterTraffic(rows: CanTrafficRow[], filter: string): CanTrafficRow[] {
  const f = filter.trim().toLowerCase().replace(/^#/, "");
  if (!f) return rows;
  if (/^\d+$/.test(f)) {
    const id = Number(f);
    return rows.filter((r) => r.source === id || r.dest === id || r.type_id === id);
  }
  return rows.filter((r) => (r.name ?? "").toLowerCase().includes(f));
}

/** The last part of a DSDL name ("uavcan.equipment.gnss.Fix2" → "gnss.Fix2"). */
export function typeLabel(name: string | null, id: number): string {
  if (!name) return `#${id}`;
  const parts = name.split(".");
  return parts.slice(-2).join(".");
}

let since = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let openKey = "";

/**
 * Keep the session open on `buses` while the page is shown: poll the core
 * twice a second. Returns the stop function.
 */
export function watchCan(buses: number[]): () => void {
  if (!inTauri) return () => {};
  const key = buses.join(",");
  if (key !== openKey) {
    openKey = key;
    since = 0;
    useCan.getState().set({ traffic: [], rates: {} });
    core
      .canOpen(buses)
      .then(() => useCan.getState().set({ error: null }))
      .catch((e: { code?: string }) => useCan.getState().set({ error: e?.code ?? "io" }));
    void core.canCapture(useCanPrefs.getState().traffic);
  }
  const poll = async () => {
    try {
      const s = await core.canState(since);
      const last = s.traffic[s.traffic.length - 1];
      if (last) since = last.seq;
      const st = useCan.getState();
      st.set(applyState(st, s));
    } catch {
      /* the next poll tries again */
    }
  };
  void poll();
  timer = setInterval(poll, 500);
  return () => {
    if (timer) clearInterval(timer);
    timer = null;
    openKey = "";
    void core.canClose();
  };
}

/** Open or close the traffic view (the core forwards every frame while it's open). */
export function setTraffic(on: boolean) {
  useCanPrefs.getState().set({ traffic: on });
  if (inTauri) void core.canCapture(on);
}

/** Select a node; the core then stays on its bus. */
export function selectNode(k: NodeKey | null) {
  useCan.getState().set({ selected: k, ports: false });
  if (inTauri) void core.canFocus(k ? k.bus : null);
}

/** What a write to a node ended with: the list as the node has it, and the names not written. */
export interface CanWritten {
  list: CanParam[];
  left: string[];
  errors: { name: string; error: unknown }[];
}

/**
 * Write the edits one by one, each answered with the value the node stored.
 * After `wrong_vehicle` (another drone became active) the rest is not tried:
 * that drone may have a node with the same id.
 */
export async function writeCanParams(list: CanParam[], edits: { name: string; value: CanValue }[], set: (name: string, value: CanValue) => Promise<CanParam>): Promise<CanWritten> {
  const out: CanWritten = { list: [...list], left: [], errors: [] };
  for (const [i, e] of edits.entries()) {
    try {
      const back = await set(e.name, e.value);
      out.list = out.list.map((p) => (p.name === back.name ? back : p));
    } catch (error) {
      out.errors.push({ name: e.name, error });
      if (isCoreError(error) && error.code === "wrong_vehicle") {
        out.left.push(...edits.slice(i).map((x) => x.name));
        break;
      }
      out.left.push(e.name);
    }
  }
  return out;
}

// Edits a write left over after its page was gone (another drone was picked, or
// the node closed), as typed. Kept for the same drone, bus and node only.
const unwritten = new Map<string, Record<string, string>>();
const nodeKey = (sysid: number | null, k: NodeKey) => `${sysid}/${k.bus}/${k.id}`;

export function keepUnwritten(sysid: number | null, k: NodeKey, edits: Record<string, string>) {
  if (Object.keys(edits).length) unwritten.set(nodeKey(sysid, k), edits);
}

export const unwrittenEdits = (sysid: number | null, k: NodeKey): Record<string, string> => unwritten.get(nodeKey(sysid, k)) ?? {};

export const forgetUnwritten = (sysid: number | null, k: NodeKey) => void unwritten.delete(nodeKey(sysid, k));
