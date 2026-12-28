// The ⌘K palette's search engine, kept free of React so it can be tested:
// matching with highlight ranges, result grouping, recent items and searches,
// typed commands ("mode loiter", "alt 30", "wp 3", "set BATT_LOW_VOLT 14.2",
// "pin hdop") and suggestions from what the vehicle is doing now.
import { definePrefs } from "./prefs";
import type { Action } from "./safety";

/** Result groups, in the order they are shown. */
export const GROUP_ORDER = [
  "suggested",
  "recent",
  "vehicle",
  "modes",
  "live",
  "views",
  "settings",
  "setup",
  "params",
  "mission",
  "fleet",
  "tools",
  "plugins",
  "display",
  "link",
  "logs",
] as const;
export type GroupId = (typeof GROUP_ORDER)[number];

/** Character ranges of the label that matched, [start, end). */
export type Ranges = [number, number][];

export interface Match {
  score: number;
  ranges: Ranges;
}

const SPLIT = /[\s_·/.\-›:()]+/;

/** Words of `text` with their start offsets. */
function words(text: string): { w: string; at: number }[] {
  const out: { w: string; at: number }[] = [];
  const re = /[^\s_·/.\-›:()]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ w: m[0].toLowerCase(), at: m.index });
  return out;
}

/** Endings that make another form of the same word: "calibration" of "calibrate", "Kalibrierung" of "kalibrieren". */
const ENDING = /(?:ations?|ating|ated?|ación|aciones|ação|ações|azione|azioni|ierung(?:en)?|ering(?:en)?|ings?|ung(?:en)?|ed|s)$/;

/** The part of a typed word its other forms share, or null when there is too little left to go by. */
function stem(term: string): string | null {
  const base = term.replace(ENDING, "");
  return base !== term && base.length >= 4 ? base : null;
}

/**
 * How well `query` matches an item. Every query word must match: a word start
 * in the label scores most (earlier words more), then a word start in the
 * keywords, then another form of one of those words ("calibration" for
 * "calibrate"), then anywhere in the label, then the letters in order (a
 * typo-free fuzzy match, e.g. "bvolt" for Battery voltage). Null for no match.
 * `forms` false leaves other forms of a word out.
 */
export function match(query: string, label: string, keywords = "", forms = true): Match | null {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return { score: 0, ranges: [] };
  const lw = words(label);
  const kw = keywords.toLowerCase().split(SPLIT).filter(Boolean);
  const low = label.toLowerCase();
  const ranges: Ranges = [];
  let score = 0;
  for (const term of terms) {
    const i = lw.findIndex((x) => x.w.startsWith(term));
    if (i >= 0) {
      score += 12 - Math.min(i, 8);
      ranges.push([lw[i].at, lw[i].at + term.length]);
      continue;
    }
    if (kw.some((k) => k.startsWith(term))) {
      score += 4;
      continue;
    }
    const base = forms ? stem(term) : null;
    const f = base ? lw.findIndex((x) => x.w.startsWith(base)) : -1;
    if (base && f >= 0) {
      score += 10 - Math.min(f, 6);
      ranges.push([lw[f].at, lw[f].at + base.length]);
      continue;
    }
    if (base && kw.some((k) => k.startsWith(base))) {
      score += 4;
      continue;
    }
    const at = low.indexOf(term);
    if (at >= 0) {
      score += 2;
      ranges.push([at, at + term.length]);
      continue;
    }
    const fz = term.length >= 3 ? fuzzy(term, low) : null;
    if (fz) {
      score += 1;
      ranges.push(...fz);
      continue;
    }
    return null;
  }
  // The whole query at the start of the label beats the same words scattered.
  if (low.startsWith(query.trim().toLowerCase())) score += 6;
  return { score, ranges: merge(ranges) };
}

/** `term`'s letters in order inside `text`, first letter on a word start. */
function fuzzy(term: string, text: string): Ranges | null {
  const out: Ranges = [];
  let j = 0;
  for (let i = 0; i < text.length && j < term.length; i++) {
    if (text[i] !== term[j]) continue;
    if (j === 0 && i > 0 && !SPLIT.test(text[i - 1])) continue;
    const last = out[out.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else out.push([i, i + 1]);
    j++;
  }
  // Too scattered to be what was meant.
  return j === term.length && out.length <= Math.ceil(term.length / 2) + 1 ? out : null;
}

function merge(r: Ranges): Ranges {
  const s = [...r].sort((a, b) => a[0] - b[0]);
  const out: Ranges = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
    else out.push([...x]);
  }
  return out;
}

/** Split `text` into plain and matched parts for highlighting. */
export function splitRanges(text: string, ranges: Ranges): { s: string; hit: boolean }[] {
  const out: { s: string; hit: boolean }[] = [];
  let at = 0;
  for (const [a, b] of ranges) {
    if (a > at) out.push({ s: text.slice(at, a), hit: false });
    out.push({ s: text.slice(a, b), hit: true });
    at = b;
  }
  if (at < text.length) out.push({ s: text.slice(at), hit: false });
  return out;
}

/** What the palette lists. `run` does it; vehicle commands go through guard() inside. */
export interface PaletteItem {
  id: string;
  group: GroupId;
  label: string;
  /** Where it lives, e.g. "Safety › Failsafe". */
  crumb?: string;
  keywords?: string;
  /** Keyboard shortcut shown on the right. */
  key?: string;
  /** Sends something to a vehicle: marked, and run through the safety checks. */
  vehicle?: boolean;
  /** A live value (field key): shown with its value, and can be pinned. */
  live?: string;
  /** A parameter name: shown with its value. */
  param?: string;
  /** Value shown on the right (a parameter's value). */
  hint?: string;
  /** A sentence for the preview. */
  detail?: string;
  /** The safety action it is checked as, to tell whether it asks first. */
  action?: Action;
  /** Opens the per-vehicle preview before anything is sent. */
  preview?: boolean;
  /** Added to the search score: below zero for things that are less likely meant (a value with no data). */
  weight?: number;
  run: () => void;
  /** What the preview's "Open in …" button does, where that is not what `run` does (a typed "set" or "pin" command). */
  open?: () => void;
  /** The value a typed "set" command writes, shown in the preview's box. */
  value?: number;
}

/** What a pick does: the row itself, "Pin to Quick values", or the preview's "Open in …" button. */
export type PickHow = "run" | "pin" | "open";

export function pickItem(item: PaletteItem, how: PickHow, pin: (key: string) => void) {
  if (how === "pin" && item.live) pin(item.live);
  else if (how === "open") (item.open ?? item.run)();
  else item.run();
}

export interface Hit {
  item: PaletteItem;
  ranges: Ranges;
  score: number;
}

export interface Section {
  group: GroupId;
  hits: Hit[];
  /** How many matched before the group was cut. */
  total: number;
}

/** Most rows a group shows before "N more" (the rest are a keypress away). */
export const GROUP_LIMIT: Partial<Record<GroupId, number>> = { params: 4, live: 5, modes: 4, settings: 5, setup: 4, tools: 4, display: 4, mission: 4 };

/**
 * Search `items` and group the hits. Groups follow GROUP_ORDER, except that the
 * group holding the best hit comes first, so the top row is always the best
 * answer. `expanded` lists groups shown in full.
 */
export function search(items: PaletteItem[], query: string, expanded: ReadonlySet<GroupId> = new Set()): Section[] {
  const by = new Map<GroupId, Hit[]>();
  for (const item of items) {
    // Another form of a word could put a command on top ("landing", Switch to Land): commands need the word itself.
    const m = match(query, item.label, `${item.keywords ?? ""} ${item.crumb ?? ""} ${item.param ?? ""}`, !item.vehicle);
    if (!m) continue;
    // Parameters and raw values are many and terse: they should not bury views and settings.
    const bias = item.group === "params" ? -3 : 0;
    const hit = { item, ranges: m.ranges, score: m.score + bias + (item.weight ?? 0) };
    const list = by.get(item.group);
    if (list) list.push(hit);
    else by.set(item.group, [hit]);
  }
  const sections: Section[] = [];
  for (const g of GROUP_ORDER) {
    const hits = by.get(g);
    if (!hits) continue;
    hits.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label));
    const limit = expanded.has(g) ? Infinity : (GROUP_LIMIT[g] ?? 6);
    sections.push({ group: g, hits: hits.slice(0, limit), total: hits.length });
  }
  const best = (s: Section) => s.hits[0]?.score ?? 0;
  const top = sections.reduce<Section | null>((a, s) => (!a || best(s) > best(a) ? s : a), null);
  return top ? [top, ...sections.filter((s) => s !== top)] : sections;
}

/** What people call the views, besides their names in the menu. */
export const VIEW_WORDS: Partial<Record<string, string>> = {
  fly: "map hud",
  plan: "mission planner planning waypoints route survey corridor",
  setup: "configure configuration calibrate",
  params: "parameters full parameter list",
};

// ---------------------------------------------------------------- recents

export const RECENT_ITEMS = 6;
export const RECENT_QUERIES = 6;

export const usePaletteRecents = definePrefs("palette", { items: [] as string[], queries: [] as string[] });

/** `list` with `x` moved to the front, at most `max` long. */
export function pushRecent(list: readonly string[], x: string, max: number): string[] {
  return [x, ...list.filter((y) => y.toLowerCase() !== x.toLowerCase())].slice(0, max);
}

/** Remember a chosen item and the search that found it. Typed commands are kept as searches. */
export function remember(id: string, query: string) {
  const s = usePaletteRecents.getState();
  const q = query.trim();
  s.set({
    // Suggestions are recomputed each time; the item they point to is what is remembered.
    items: id.startsWith("cmd.") ? s.items : pushRecent(s.items, id, RECENT_ITEMS + 4),
    queries: q.length >= 2 ? pushRecent(s.queries, q, RECENT_QUERIES) : s.queries,
  });
}

// ---------------------------------------------------------------- typed commands

export type Command =
  | { kind: "mode"; mode: string }
  | { kind: "takeoff"; alt: number }
  | { kind: "alt"; alt: number }
  | { kind: "speed"; speed: number }
  | { kind: "wp"; seq: number }
  | { kind: "param"; name: string; value: number }
  | { kind: "pin"; query: string };

/**
 * A typed command, or null. `modes` are the vehicle's mode names (a prefix of
 * one is enough: "mode loi"); `params` tells whether a parameter exists.
 * Numbers are as typed, in the user's units; the caller converts.
 */
export function parseCommand(q: string, modes: readonly string[], hasParam: (name: string) => boolean): Command | null {
  const s = q.trim().replace(/\s+/g, " ");
  let m: RegExpExecArray | null;
  if ((m = /^(?:mode|m) ([a-z0-9_ ]+)$/i.exec(s))) {
    const want = m[1].toUpperCase().replace(/ /g, "_");
    const mode = modes.find((x) => x.toUpperCase() === want) ?? modes.find((x) => x.toUpperCase().startsWith(want));
    return mode ? { kind: "mode", mode } : null;
  }
  const num = (x: string) => (/^-?\d+(?:[.,]\d+)?$/.test(x) ? Number(x.replace(",", ".")) : NaN);
  if ((m = /^(?:takeoff|to) (\S+)$/i.exec(s))) {
    const alt = num(m[1]);
    return alt > 0 && alt <= 10000 ? { kind: "takeoff", alt } : null;
  }
  if ((m = /^(?:alt|altitude|climb) (\S+)$/i.exec(s))) {
    const alt = num(m[1]);
    return alt >= 0 && alt <= 10000 ? { kind: "alt", alt } : null;
  }
  if ((m = /^(?:speed|spd|airspeed|groundspeed|gs|as) (\S+)$/i.exec(s))) {
    const speed = num(m[1]);
    return speed > 0 && speed <= 1000 ? { kind: "speed", speed } : null;
  }
  if ((m = /^(?:wp|waypoint|goto wp|go to wp) (\d+)$/i.exec(s))) return { kind: "wp", seq: Number(m[1]) };
  if ((m = /^pin (.+)$/i.exec(s))) return { kind: "pin", query: m[1] };
  if ((m = /^(?:set )?([A-Z][A-Z0-9_]{1,15}) ?(?:=|\s) ?(\S+)$/i.exec(s))) {
    const name = m[1].toUpperCase();
    const value = num(m[2]);
    // "set" is optional only with "=" or a known name, so "alt 30" never reads as a parameter.
    return Number.isFinite(value) && hasParam(name) ? { kind: "param", name, value } : null;
  }
  return null;
}

// ---------------------------------------------------------------- suggestions

export interface VehicleNow {
  connected: boolean;
  armed: boolean;
  /** In the air (or moving, for a rover). */
  flying: boolean;
  mode: string;
  /** The vehicle flies a loaded mission in this mode. */
  auto: boolean;
  /** Live values that are at a warning or critical level now, worst first. */
  warnings: string[];
}

/**
 * Item ids worth offering before anything is typed, for what the vehicle is
 * doing now: connect when there is no link, preflight and arm on the ground,
 * the ways home while flying, and whatever is warning.
 */
export function suggest(v: VehicleNow): string[] {
  if (!v.connected) return ["drawer.link", "drawer.sim", "demo-mode", "replay"];
  const out: string[] = v.warnings.slice(0, 2).map((k) => `live.${k}`);
  if (v.flying) out.push("rtl", v.auto ? "hold" : "land", v.auto ? "land" : "hold");
  else if (v.armed) out.push("takeoff", "mission", "disarm");
  else out.push("drawer.preflight", "arm", "takeoff");
  return out.slice(0, 5);
}
