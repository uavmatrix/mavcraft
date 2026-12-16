// Parameter documentation for the Params view, whatever the autopilot:
// PX4 ships it (lib/px4), ArduPilot's comes from the core per vehicle type
// and release (downloaded and cached, or a bundled copy offline). Bundled
// docs can be one release off, so a parameter ArduPilot 4.7 renamed is
// looked up under its other name, with ranges and units converted.
import { create } from "zustand";
import { core, inTauri } from "./core";
import { paramAlias } from "./paramNames";
import type { ParamMeta } from "./px4";

/** ArduPilot's extra flags on top of PX4's metadata shape. */
export interface Doc extends ParamMeta {
  /** Read-only: the vehicle refuses writes. */
  ro?: 1;
  /** A calibration result (offsets, scales): specific to one vehicle. */
  cal?: 1;
  /** Changes by itself (ground pressure, temperatures). */
  vol?: 1;
  /** Found under the parameter's other ArduPilot release name. */
  via?: string;
}

export type Docs = Record<string, Doc>;

export type DocsSource = "online" | "cache" | "bundled";

interface DocsState {
  /** ArduPilot docs for the active vehicle, null until loaded. */
  params: Docs | null;
  /** The release they describe, e.g. "Copter-4.6". */
  key: string | null;
  source: DocsSource | null;
  loading: boolean;
}

export const useParamDocs = create<DocsState>(() => ({
  params: null,
  key: null,
  source: null,
  loading: false,
}));

let loadedFor: string | null = null;

/**
 * Load the ArduPilot docs for the active vehicle once per vehicle (`who`
 * names it, e.g. "1:ardupilot"). Safe to call often.
 */
export async function loadArduPilotDocs(who: string): Promise<void> {
  if (!inTauri || loadedFor === who) return;
  loadedFor = who;
  useParamDocs.setState({ loading: true });
  try {
    const d = await core.paramDocs();
    if (loadedFor !== who) return;
    useParamDocs.setState(
      d
        ? {
            params: JSON.parse(d.params) as Docs,
            key: d.key,
            source: d.source,
            loading: false,
          }
        : { params: null, key: null, source: null, loading: false },
    );
  } catch {
    if (loadedFor === who) {
      loadedFor = null;
      useParamDocs.setState({ loading: false });
    }
  }
}

/** Forget the loaded docs (vehicle gone). */
export function clearArduPilotDocs() {
  loadedFor = null;
  useParamDocs.setState({
    params: null,
    key: null,
    source: null,
    loading: false,
  });
}

/** ArduPilot units after a 4.7 rename that scaled the value by 0.01 (cm to m and so on). */
const HUNDREDTHS: Record<string, string> = {
  cm: "m",
  "cm/s": "m/s",
  "cm/s/s": "m/s/s",
  cdeg: "deg",
  "cdeg/s": "deg/s",
  "cdeg/s/s": "deg/s/s",
};
const HUNDREDFOLD = Object.fromEntries(Object.entries(HUNDREDTHS).map(([a, b]) => [b, a]));

/** The unit of a value converted by `factor` from one in `u`; undefined when unknown. */
export function scaledUnit(u: string | undefined, factor: number): string | undefined {
  if (!u || factor === 1) return u;
  if (Math.abs(factor - 0.01) < 1e-12) return HUNDREDTHS[u];
  if (Math.abs(factor - 100) < 1e-9) return HUNDREDFOLD[u];
  return undefined;
}

const tidy = (x: number) => Number(x.toPrecision(7));

/**
 * Docs for `name`: its own entry, else its other-release name's entry with
 * the range, step and unit converted to this name's unit. An inverted rename
 * (ARMING_CHECK, checks to run; ARMING_SKIPCHK, checks to skip) keeps only
 * the bit names, since the description says the opposite.
 */
/** Docs built from an alias, per docs table, so a name gets the same object every time. */
const aliasDocs = new WeakMap<Docs, Map<string, Doc | undefined>>();

/**
 * The docs for `name`, or for the older or newer name it was renamed from.
 * Returns the same object for the same docs and name, which store selectors
 * need: a new object on each call makes React re-render without end.
 */
export function docFor(docs: Docs | null | undefined, name: string): Doc | undefined {
  if (!docs) return undefined;
  const own = docs[name];
  if (own) return own;
  let cache = aliasDocs.get(docs);
  if (!cache) aliasDocs.set(docs, (cache = new Map()));
  if (cache.has(name)) return cache.get(name);
  const doc = aliasDoc(docs, name);
  cache.set(name, doc);
  return doc;
}

function aliasDoc(docs: Docs, name: string): Doc | undefined {
  const a = paramAlias(name);
  const other = a && docs[a.name];
  if (!a || !other) return undefined;
  if (a.factor === undefined) return { g: other.g, t: "m", b: other.b, via: a.name };
  const k = a.factor;
  const conv = (x?: number) => (x === undefined ? undefined : tidy(x * k));
  let min = conv(other.min);
  let max = conv(other.max);
  if (k < 0 && min !== undefined && max !== undefined) [min, max] = [max, min];
  const out: Doc = {
    ...other,
    min,
    max,
    inc: other.inc === undefined ? undefined : tidy(Math.abs(other.inc * k)),
    u: scaledUnit(other.u, k),
    via: a.name,
  };
  if (k !== 1) delete out.d;
  return out;
}

/** Enum labels sorted by value. */
export function valueList(doc: Doc | undefined): { v: number; label: string }[] {
  if (!doc?.v) return [];
  return Object.entries(doc.v)
    .map(([k, label]) => ({ v: Number(k), label }))
    .filter((o) => Number.isFinite(o.v))
    .sort((a, b) => a.v - b.v);
}

/** The enum option a parameter value stands for. Parameters travel as float32,
 *  so 0.3 arrives as 0.30000001192…: compare with a float32-sized tolerance. */
export function enumOption<T extends { v: number }>(options: T[], value: number): T | undefined {
  return options.find((o) => o.v === value) ?? options.find((o) => Math.abs(o.v - value) <= 1e-6 * Math.max(1, Math.abs(o.v)));
}

/** Bitmask bits sorted by bit number. */
export function bitList(doc: Doc | undefined): { bit: number; label: string }[] {
  if (!doc?.b) return [];
  return Object.entries(doc.b)
    .map(([k, label]) => ({ bit: Number(k), label }))
    .filter((o) => Number.isInteger(o.bit) && o.bit >= 0 && o.bit < 53)
    .sort((a, b) => a.bit - b.bit);
}

// A negative value is a 32-bit (int32) bitmask with its top bit set, as
// the autopilot stores it: -1 has every bit set, -2 every bit but bit 0.
const int32 = (v: number, bit: number) => v < 0 && v >= -(2 ** 31) && bit < 32;

/** Whether bit `bit` is set in `value` (values beyond 32 bits too). */
export function hasBit(value: number, bit: number): boolean {
  const v = Math.round(value);
  if (int32(v, bit)) return ((v >>> bit) & 1) === 1;
  return Math.floor(Math.abs(v) / 2 ** bit) % 2 === 1;
}

/** `value` with bit `bit` set or cleared. */
export function withBit(value: number, bit: number, on: boolean): number {
  const v = Math.round(value);
  if (int32(v, bit)) return on ? v | (1 << bit) : v & ~(1 << bit);
  if (v < 0 || bit >= 31) {
    const has = hasBit(v, bit);
    return has === on ? v : on ? v + 2 ** bit : v - 2 ** bit;
  }
  return on ? v | (1 << bit) : v & ~(1 << bit);
}

/** The label of the value an enum parameter holds, if named. */
export function valueLabel(doc: Doc | undefined, value: number): string | undefined {
  return enumOption(valueList(doc), value)?.label;
}

/** Text the parameter filter searches besides the name. */
export function searchText(doc: Doc | undefined): string {
  return doc ? `${doc.s ?? ""} ${doc.l ?? ""}`.toLowerCase() : "";
}
