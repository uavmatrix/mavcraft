// HUD layouts: where each HUD element sits, how big it is, its colour,
// opacity and background, which elements show, and extra values placed
// anywhere. One layout per vehicle type (copter, plane, sub and so on), edited
// from the HUD's right-click menu (components/HudEditor.tsx).
//
// Positions are fractions of the HUD's width and height and sizes multiply
// the HUD's own scale, so one layout fits the small HUD panel, the HUD over
// full-screen video and a HUD window alike.
import type { Telemetry, VehicleClass, Vtol } from "./core";
import { frameIcon } from "../components/vehicleIcon";
import { baseField } from "./fields";
import { isPhone } from "./platform";
import { hudPrefs, live, useApp, type HudItem, type Settings } from "./store";

export const HUD_VEHICLES = ["copter", "heli", "plane", "vtol", "rover", "boat", "sub", "other"] as const;
export type HudVehicle = (typeof HUD_VEHICLES)[number];

/** The layout a vehicle uses, from its class, MAV_TYPE and VTOL flag (the same split as the map icons). */
export function hudVehicle(cls: VehicleClass | null | undefined, mavType: number | undefined, vtol: Vtol | undefined): HudVehicle {
  if (!cls) return "copter";
  switch (frameIcon(cls, mavType, vtol)) {
    case "quad":
    case "tri":
    case "hexa":
    case "octo":
      return "copter";
    case "heli":
      return "heli";
    case "plane":
      return "plane";
    case "vtol":
      return "vtol";
    case "rover":
      return "rover";
    case "boat":
      return "boat";
    case "sub":
      return "sub";
    default:
      return "other";
  }
}

/** The layout for the vehicle on the HUD now. */
export function currentHudVehicle(tel: Telemetry | null = live.t): HudVehicle {
  return hudVehicle(tel?.class, tel?.mav_type, useApp.getState().profile?.kind.vtol);
}

/**
 * HUD elements, back to front. Where an element is one of the right-click
 * "HUD items" it has the same id, so hiding it from either place is the same.
 */
export const HUD_ELEMENTS = [
  "horizon",
  "rollpitch",
  "aircraft",
  "heading",
  "speed",
  "alt",
  "arm",
  "mode",
  "info",
  "clock",
  "connection",
  "waypoint",
  "battery",
  "pills",
  "gps",
  "home",
  "messages",
] as const;
export type HudElement = (typeof HUD_ELEMENTS)[number];

/** Extra values placed on the HUD are elements too: "val:" + a field key (lib/fields.ts). */
export const VALUE_PREFIX = "val:";
export const isValueEl = (id: string) => id.startsWith(VALUE_PREFIX);
export const valueKey = (id: string) => id.slice(VALUE_PREFIX.length);

/** Smaller parts of an element that can be hidden on their own (right-click "HUD items"). */
export const EL_PARTS: Partial<Record<HudElement, HudItem[]>> = {
  arm: ["prearm"],
  info: ["wind", "aoa", "xtrack"],
  battery: ["battery2"],
  pills: ["ekf", "vibe"],
};

/** Elements that fill the HUD and cannot be moved or resized. */
export const FIXED: string[] = ["horizon"];

export interface HudElStyle {
  /** Centre, as a fraction of the HUD's width and height; missing = where it is by default. */
  x?: number;
  y?: number;
  /** Size, times the default. */
  k?: number;
  /** Text and line colour, #rrggbb. */
  color?: string;
  /** Opacity, 0.1-1. */
  alpha?: number;
  /** Dark backing plate behind it, 0 (none) to 1. */
  bg?: number;
  /** Line thickness, times the default (elements in LINE_ELS). */
  lw?: number;
  /** Dark outline around lines and text for reading over video, 0 (none) to 1; missing = the default soft shadow. */
  outline?: number;
  /** Text size, times the default, on top of the element's size (elements in TEXT_ELS). */
  fs?: number;
  /** Font weight for all its text (FONT_WEIGHTS); missing = each text's own. */
  fw?: number;
  /** Pitch ladder: degrees between lines (LADDER_STEPS). */
  step?: number;
  /** Pitch ladder: degrees shown above and below the centre. */
  range?: number;
  /** Roll arc: degrees each side of the top. */
  arc?: number;
  /** Roll arc tick marks: fewer or more than the default. */
  ticks?: RollTicks;
}

export type RollTicks = "sparse" | "dense";

export interface HudLayout {
  /** Style and place of each element that differs from the default, by element id. */
  els: Record<string, HudElStyle>;
  /** Hidden elements and parts (element ids and HUD item ids). */
  hidden: string[];
  /** Extra values placed on the HUD, as field keys, in the order they were added. */
  values: string[];
}

export const SIZE_RANGE = [0.4, 3] as const;
export const ALPHA_RANGE = [0.1, 1] as const;
export const LINE_RANGE = [0.5, 4] as const;
export const OUTLINE_RANGE = [0, 1] as const;
/** What "no outline set" looks like on the outline slider (the default soft shadow). */
export const OUTLINE_DEFAULT = 0.4;
export const FONT_RANGE = [0.6, 2] as const;
export const FONT_WEIGHTS = [400, 600, 700, 800] as const;
export const LADDER_STEPS = [2.5, 5, 10, 15, 20] as const;
export const LADDER_STEP = 5;
/** Degrees the ladder shows above and below the centre by default (its old fixed clip). */
export const LADDER_RANGE = [8, 45] as const;
export const LADDER_RANGE_DEFAULT = 22;
export const ARC_RANGE = [20, 90] as const;
export const ARC_DEFAULT = 60;

/** Elements with lines whose thickness can change. */
export const LINE_ELS: string[] = ["horizon", "rollpitch", "aircraft", "heading", "speed", "alt", "pills"];
/** Elements with no text, so no text size or weight. */
export const NO_TEXT_ELS: string[] = ["horizon", "aircraft"];
export const hasLines = (id: string) => LINE_ELS.includes(id);
export const hasText = (id: string) => !NO_TEXT_ELS.includes(id);

/** Angles of the roll arc's tick marks, for an arc of ±`arc` degrees. */
export function rollTicks(arc: number = ARC_DEFAULT, ticks?: RollTicks): number[] {
  let side: number[];
  if (ticks === "dense") {
    side = [];
    for (let a = 5; a <= arc + 1e-6; a += 5) side.push(a);
  } else if (ticks === "sparse") side = [30, 60, 90].filter((a) => a <= arc);
  else side = [10, 20, 30, 45, 60, 75, 90].filter((a) => a <= arc);
  // A tick closes the end of the arc when the list stops short of it.
  if (side.length === 0 || arc - side[side.length - 1] > 2.5) side.push(arc);
  return [...side.map((a) => -a).reverse(), 0, ...side];
}

/** The pitch angles the ladder draws lines at, from -90 to 90 every `step` (0 left out). */
export function ladderAngles(step: number = LADDER_STEP): number[] {
  const out: number[] = [];
  const n = Math.floor(90 / step + 1e-6);
  for (let i = -n; i <= n; i++) if (i !== 0) out.push(Math.round(i * step * 100) / 100);
  return out;
}

/** Whether a ladder line at `deg` is long and labelled: every 10° on a fine ladder, every line on a coarse one. */
export function ladderMajor(deg: number, step: number = LADDER_STEP) {
  const every = step < 10 ? 10 : step;
  return Math.abs(deg / every - Math.round(deg / every)) < 1e-6;
}
/** Snap grid: this many cells across and down. */
export const GRID_X = 48;
export const GRID_Y = 30;

/** Colours offered for text and lines; they read on sky, ground and video. */
export const HUD_COLORS = ["#ffffff", "#f97316", "#facc15", "#4ade80", "#22d3ee", "#60a5fa", "#e040fb", "#f87171", "#a3a3a3"];

/** The layout used for `v`: its own, or (never edited) the defaults with the right-click hidden items. */
export function layoutFor(s: Pick<Settings, "hud" | "hudLayouts">, v: HudVehicle): HudLayout {
  if (draft && draft.vehicle === v) return draft.layout;
  return s.hudLayouts?.[v] ?? defaultLayout(hudPrefs(s).hidden);
}

// The default layout, kept while the right-click hidden list stays the same:
// the HUD asks for its layout every frame, and its boxes are cached by `values`.
const NO_VALUES: string[] = [];
let defaultCache: { hidden: string[]; layout: HudLayout } | null = null;
function defaultLayout(hidden: string[]): HudLayout {
  if (defaultCache?.hidden !== hidden) defaultCache = { hidden, layout: { els: {}, hidden: [...hidden], values: NO_VALUES } };
  return defaultCache.layout;
}

/** Whether `v` has a layout of its own. */
export const hasOwnLayout = (s: Pick<Settings, "hudLayouts">, v: HudVehicle) => !!s.hudLayouts?.[v];

// A layout being dragged in the editor: every HUD in this window draws it at
// once, and it is saved when the drag ends (not on every mouse move).
let draft: { vehicle: HudVehicle; layout: HudLayout } | null = null;
export function setDraft(d: typeof draft) {
  draft = d;
}

/** Save `layout` for `v` (null: back to the defaults). */
export function saveLayout(v: HudVehicle, layout: HudLayout | null) {
  const s = useApp.getState();
  const all = { ...s.settings.hudLayouts };
  if (layout) all[v] = cleanLayout(layout) ?? { els: {}, hidden: [], values: [] };
  else delete all[v];
  s.setSettings({ hudLayouts: all });
}

/**
 * Show or hide a HUD item from the right-click menu: in the layout of the
 * vehicle on the HUD when it has one, otherwise for every vehicle.
 */
export function toggleHudHidden(item: string) {
  const s = useApp.getState();
  const v = currentHudVehicle();
  const flip = (list: string[]) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);
  const own = s.settings.hudLayouts?.[v];
  if (own) saveLayout(v, { ...own, hidden: flip(own.hidden) });
  else {
    const hud = hudPrefs(s.settings);
    s.setSettings({ hud: { ...hud, hidden: flip(hud.hidden) as HudItem[] } });
  }
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Things the default boxes depend on besides the HUD's size. */
export interface BoxOpts {
  /** Lines the info list under the mode can hold. */
  infoLines: number;
  values: string[];
}

/** HUD design scale: the drawing is laid out for 560 x 360. */
/** How far the last message sits above the bottom line: a phone has no room for it between the battery and the GPS. */
export const MSG_RISE = isPhone ? 16 : 0;
/** How far apart the bottom lines are, in design pixels. */
export const MSG_ROW = 14;
/**
 * The line, counted from the bottom, where the last message (from `left` to `right`) fits between
 * the texts at both ends. `lines` has where those texts end and start; above them there is room.
 */
export function messageRow(left: number, right: number, lines: { left: number; right: number }[]): number {
  const from = MSG_RISE > 0 ? 1 : 0;
  for (let i = from; i < lines.length; i++) if (left >= lines[i].left && right <= lines[i].right) return i;
  return lines.length;
}
/**
 * How big the HUD's text and lines are in a view w × h. Beside a phone's small view and
 * flight buttons it gets half of a small screen: drawn closer together there, so its numbers can be read.
 */
export const hudScale = (w: number, h: number) => Math.min(w / (isPhone ? 440 : 560), h / 360);

/** How far down the readouts in the HUD's upper corners reach (the link, the clock and the waypoint line). */
export const hudCornerH = (w: number, h: number) => 42 * hudScale(w, h);

/** Room kept on each side of the heading tape, in design pixels. */
const HEADING_SIDE = 150;

/**
 * The heading tape's width: centred across the top, it leaves room on each
 * side for the mode and speed lines (left) and the link and clock (right),
 * so in a narrow HUD it gets shorter instead of running over them.
 */
export const headingTapeW = (w: number, s: number) => Math.max(120 * s, Math.min(w * 0.62, 360 * s, w - 2 * HEADING_SIDE * s));

/**
 * Where each element sits by default, in HUD pixels. These match what
 * components/Hud.tsx draws; the editor's handles and the move and resize
 * maths are based on them.
 */
export function defaultBoxes(w: number, h: number, o: BoxOpts): Record<string, Box> {
  const s = hudScale(w, h);
  const cx = w / 2;
  const cy = h / 2 + 8 * s;
  const pad = 10 * s;
  const by = h - pad;
  const tapeW = headingTapeW(w, s);
  const b = (x: number, y: number, bw: number, bh: number): Box => ({ x, y, w: bw, h: bh });
  const out: Record<string, Box> = {
    horizon: b(0, 0, w, h),
    rollpitch: b(cx - 150 * s, cy - 126 * s, 300 * s, 240 * s),
    aircraft: b(cx - 62 * s, cy - 6 * s, 124 * s, 18 * s),
    heading: b(cx - tapeW / 2, 5 * s, tapeW, 36 * s),
    speed: b(46 * s - 26 * s, cy - 100 * s, 52 * s, 214 * s),
    alt: b(w - 46 * s - 26 * s, cy - 100 * s, 60 * s, 214 * s),
    arm: b(cx - 60 * s, cy + 31 * s, 120 * s, 29 * s),
    mode: b(pad - 2 * s, 9 * s, 120 * s, 17 * s),
    info: b(pad - 2 * s, 27 * s, 180 * s, Math.max(1, o.infoLines) * 13 * s + 2 * s),
    clock: b(w - pad - 52 * s, 12 * s, 54 * s, 14 * s),
    connection: b(w - pad - 102 * s, 12 * s, 48 * s, 14 * s),
    waypoint: b(w - pad - 110 * s, 27 * s, 112 * s, 13 * s),
    battery: b(pad - 2 * s, by - 24 * s, 230 * s, 28 * s),
    pills: b(pad - 2 * s, by - 39 * s, 78 * s, 16 * s),
    gps: b(w - pad - 120 * s, by - 10 * s, 122 * s, 14 * s),
    home: b(w - pad - 100 * s, by - 24 * s, 102 * s, 13 * s),
    messages: b(cx - 160 * s, by - (12 + MSG_RISE) * s, 320 * s, 15 * s),
  };
  o.values.forEach((k, i) => {
    out[VALUE_PREFIX + k] = b(w - pad - 130 * s, 44 * s + i * 17 * s, 130 * s, 16 * s);
  });
  return out;
}

let boxCache: { w: number; h: number; lines: number; values: string[]; out: Record<string, Box> } | null = null;

/** The default boxes for a HUD of w x h showing `user` listed values and the layout's placed `values` (cached: called every frame). */
export function hudBoxes(w: number, h: number, user: number, values: string[]): Record<string, Box> {
  const lines = 4 + user;
  const c = boxCache;
  if (c && c.w === w && c.h === h && c.lines === lines && c.values === values) return c.out;
  const out = defaultBoxes(w, h, { infoLines: lines, values });
  boxCache = { w, h, lines, values, out };
  return out;
}

/** Where an element is drawn: its box, and how to map the default drawing onto it. */
export interface Placed {
  box: Box;
  k: number;
  /** Translate after scaling: drawn = default * k + (dx, dy). */
  dx: number;
  dy: number;
}

export function place(def: Box, st: HudElStyle | undefined, w: number, h: number): Placed {
  const k = st?.k ?? 1;
  const dcx = def.x + def.w / 2;
  const dcy = def.y + def.h / 2;
  const cx = st?.x !== undefined ? st.x * w : dcx;
  const cy = st?.y !== undefined ? st.y * h : dcy;
  const bw = def.w * k;
  const bh = def.h * k;
  return { box: { x: cx - bw / 2, y: cy - bh / 2, w: bw, h: bh }, k, dx: cx - dcx * k, dy: cy - dcy * k };
}

/**
 * The gap kept clear in the pitch ladder for the arm state text, so ladder
 * lines never run through "Disarmed" or "Ready to arm". `def` is the arm
 * element's default box and `st` its layout style (it may be moved or
 * scaled). The text's own size: `textW` is the widest of its lines as drawn
 * (before the layout's scale), `fs` its text size multiplier, `twoLines`
 * false when only the arm state shows. Its baselines are fixed (12 and 26
 * design px under the box's top edge, as Hud.tsx draws them).
 */
export function armGap(def: Box, st: HudElStyle | undefined, w: number, h: number, textW: number, twoLines: boolean, s: number, fs = 1): Box {
  const p = place(def, st, w, h);
  const base1 = def.y + 11 * s;
  const base2 = def.y + 25 * s;
  // Ascent and descent of the 12 px and 10 px lines, with a little air.
  const top = Math.min(def.y, base1 - 12 * s * fs * 0.85);
  const bottom = twoLines ? Math.max(def.y + def.h, base2 + 10 * s * fs * 0.35) : base1 + 12 * s * fs * 0.35;
  const gw = Math.max(def.w, textW + 12 * s);
  const x = def.x + def.w / 2 - gw / 2;
  return { x: p.dx + p.k * x, y: p.dy + p.k * top, w: p.k * gw, h: p.k * (bottom - top) };
}

/**
 * Does a pitch ladder rung cross `box`? The rung is `y` below the ladder's
 * centre (cx, cy), reaches `reach` to each side (its numbers included) and
 * `band` above and below its line (end ticks, numbers, stroke); the ladder
 * turns with the roll (radians), as the HUD draws it. An exact test of the
 * turned rectangle against the box (separating axes).
 */
export function rungHits(cx: number, cy: number, roll: number, y: number, reach: number, band: number, box: Box): boolean {
  const cos = Math.cos(-roll);
  const sin = Math.sin(-roll);
  const at = (x: number, yy: number): [number, number] => [cx + x * cos - yy * sin, cy + x * sin + yy * cos];
  const rung = [at(-reach, y - band), at(reach, y - band), at(reach, y + band), at(-reach, y + band)];
  const rect: [number, number][] = [
    [box.x, box.y],
    [box.x + box.w, box.y],
    [box.x + box.w, box.y + box.h],
    [box.x, box.y + box.h],
  ];
  const axes: [number, number][] = [
    [1, 0],
    [0, 1],
    [cos, sin],
    [-sin, cos],
  ];
  for (const [ax, ay] of axes) {
    let aMin = Infinity;
    let aMax = -Infinity;
    let bMin = Infinity;
    let bMax = -Infinity;
    for (const [px, py] of rung) {
      const d = px * ax + py * ay;
      aMin = Math.min(aMin, d);
      aMax = Math.max(aMax, d);
    }
    for (const [px, py] of rect) {
      const d = px * ax + py * ay;
      bMin = Math.min(bMin, d);
      bMax = Math.max(bMax, d);
    }
    if (aMax < bMin || bMax < aMin) return false;
  }
  return true;
}

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round = (v: number, d = 4) => Math.round(v * 10 ** d) / 10 ** d;

/** Snap a centre (fractions) so the box's nearest edge or its centre sits on the grid. */
export function snap(fx: number, fy: number, bw: number, bh: number, w: number, h: number): [number, number] {
  const one = (f: number, size: number, total: number, cells: number) => {
    const step = total / cells;
    const c = f * total;
    const options = [c - size / 2, c, c + size / 2];
    let best = c;
    let dist = Infinity;
    for (const o of options) {
      const g = Math.round(o / step) * step;
      if (Math.abs(g - o) < dist) {
        dist = Math.abs(g - o);
        best = c + (g - o);
      }
    }
    return best / total;
  };
  return [one(fx, bw, w, GRID_X), one(fy, bh, h, GRID_Y)];
}

/** Keep a box's centre so at least a third of it stays on the HUD. */
export function keepOn(fx: number, fy: number, bw: number, bh: number, w: number, h: number): [number, number] {
  const mx = Math.min(bw / 3, w / 2) / w;
  const my = Math.min(bh / 3, h / 2) / h;
  return [clamp(fx, -bw / 2 / w + mx, 1 + bw / 2 / w - mx), clamp(fy, -bh / 2 / h + my, 1 + bh / 2 / h - my)];
}

const HEX = /^#[0-9a-f]{6}$/i;

/** A layout from anything (a saved copy or an imported file): unknown keys and bad values dropped. */
export function cleanLayout(raw: unknown): HudLayout | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const els: Record<string, HudElStyle> = {};
  const ok = (id: string) => (HUD_ELEMENTS as readonly string[]).includes(id) || (isValueEl(id) && knownValue(valueKey(id)));
  if (r.els && typeof r.els === "object" && !Array.isArray(r.els)) {
    for (const [id, v] of Object.entries(r.els as Record<string, unknown>)) {
      if (!ok(id) || !v || typeof v !== "object") continue;
      const e = v as Record<string, unknown>;
      const num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
      const st: HudElStyle = {};
      if (!FIXED.includes(id) && num(e.x) && num(e.y)) {
        st.x = round(clamp(e.x as number, -0.5, 1.5));
        st.y = round(clamp(e.y as number, -0.5, 1.5));
      }
      if (!FIXED.includes(id) && num(e.k) && Math.abs((e.k as number) - 1) > 1e-3) st.k = round(clamp(e.k as number, ...SIZE_RANGE), 3);
      if (typeof e.color === "string" && HEX.test(e.color)) st.color = e.color.toLowerCase();
      if (num(e.alpha) && (e.alpha as number) < 0.999) st.alpha = round(clamp(e.alpha as number, ...ALPHA_RANGE), 2);
      if (num(e.bg) && (e.bg as number) > 0.005) st.bg = round(clamp(e.bg as number, 0, 1), 2);
      if (hasLines(id) && num(e.lw) && Math.abs((e.lw as number) - 1) > 1e-3) st.lw = round(clamp(e.lw as number, ...LINE_RANGE), 2);
      if (num(e.outline)) st.outline = round(clamp(e.outline as number, ...OUTLINE_RANGE), 2);
      if (hasText(id) && num(e.fs) && Math.abs((e.fs as number) - 1) > 1e-3) st.fs = round(clamp(e.fs as number, ...FONT_RANGE), 2);
      if (hasText(id) && (FONT_WEIGHTS as readonly unknown[]).includes(e.fw)) st.fw = e.fw as number;
      if (id === "rollpitch") {
        if ((LADDER_STEPS as readonly unknown[]).includes(e.step) && e.step !== LADDER_STEP) st.step = e.step as number;
        if (num(e.range) && Math.abs((e.range as number) - LADDER_RANGE_DEFAULT) > 0.5) st.range = Math.round(clamp(e.range as number, ...LADDER_RANGE));
        if (num(e.arc) && Math.abs((e.arc as number) - ARC_DEFAULT) > 0.5) st.arc = Math.round(clamp(e.arc as number, ...ARC_RANGE));
        if (e.ticks === "sparse" || e.ticks === "dense") st.ticks = e.ticks;
      }
      if (Object.keys(st).length) els[id] = st;
    }
  }
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length < 120) : []);
  // Only values the HUD can show: a field from lib/fields.ts or a raw MAVLink field.
  const values = [...new Set(strings(r.values))].filter(knownValue).slice(0, 24);
  // Styles of values no longer on the HUD go with them.
  for (const id of Object.keys(els)) if (isValueEl(id) && !values.includes(valueKey(id))) delete els[id];
  const hidden = [...new Set(strings(r.hidden))];
  return { els, hidden, values };
}

/** Whether `key` names a value (field() shows the first field for a key it does not know). */
const knownValue = (key: string) => key.length > 0 && key.length < 120 && baseField(key) !== null;

/** The style of one element with `p` merged in; keys set to undefined go back to the default. */
export function withStyle(l: HudLayout, id: string, p: Partial<HudElStyle>): HudLayout {
  const st: HudElStyle = { ...l.els[id], ...p };
  for (const k of Object.keys(st) as (keyof HudElStyle)[]) if (st[k] === undefined) delete st[k];
  const els = { ...l.els };
  if (Object.keys(st).length) els[id] = st;
  else delete els[id];
  return { ...l, els };
}

export function setHidden(l: HudLayout, id: string, hide: boolean): HudLayout {
  const hidden = l.hidden.filter((x) => x !== id);
  return { ...l, hidden: hide ? [...hidden, id] : hidden };
}

export function addValue(l: HudLayout, key: string): HudLayout {
  if (l.values.includes(key)) return setHidden(l, VALUE_PREFIX + key, false);
  return { ...l, values: [...l.values, key] };
}

export function removeValue(l: HudLayout, key: string): HudLayout {
  const els = { ...l.els };
  delete els[VALUE_PREFIX + key];
  return { ...l, els, values: l.values.filter((v) => v !== key), hidden: l.hidden.filter((h) => h !== VALUE_PREFIX + key) };
}

/** #rrggbb with an alpha, for the dimmer second text colour. */
export function withAlpha(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// ----- files -------------------------------------------------------------------

const FILE_KIND = "mavcraft-hud-layout";

/** The JSON for an exported layout. */
export function layoutToFile(v: HudVehicle, l: HudLayout) {
  return JSON.stringify({ kind: FILE_KIND, version: 1, vehicle: v, layout: cleanLayout(l) }, null, 2);
}

/** A layout from an exported file, and the vehicle type it was made for. Throws on a file that is not one. */
export function layoutFromFile(text: string): { vehicle: HudVehicle | null; layout: HudLayout } {
  let d: unknown;
  try {
    d = JSON.parse(text);
  } catch {
    throw new Error("notJson");
  }
  const r = d as Record<string, unknown> | null;
  if (!r || typeof r !== "object" || r.kind !== FILE_KIND) throw new Error("notLayout");
  const layout = cleanLayout(r.layout);
  if (!layout) throw new Error("notLayout");
  const vehicle = (HUD_VEHICLES as readonly string[]).includes(r.vehicle as string) ? (r.vehicle as HudVehicle) : null;
  return { vehicle, layout };
}

// ----- sample data for the editor ----------------------------------------------

/** Made-up telemetry so every element shows while a layout is edited with no vehicle connected. */
export function sampleTelemetry(now: number): Telemetry {
  const t = now / 1000;
  const prearm = 0x10000000;
  return {
    sysid: 1,
    compid: 1,
    firmware: "ardupilot",
    class: "copter",
    mav_type: 2,
    armed: false,
    custom_mode: 5,
    mode: "LOITER",
    system_status: 3,
    heartbeat_age_ms: 100,
    roll: 0.12 * Math.sin(t * 0.7),
    pitch: -0.05 + 0.04 * Math.sin(t * 0.5),
    yaw: 1.26,
    heading: 72 + 6 * Math.sin(t * 0.3),
    airspeed: 8.4,
    groundspeed: 7.9,
    throttle: 46,
    alt_msl: 142.5,
    alt_rel: 42.5 + Math.sin(t * 0.4),
    climb: 0.4,
    lat: 59.91,
    lon: 10.75,
    has_position: true,
    home_lat: 59.909,
    home_lon: 10.748,
    home_alt: 100,
    has_home: true,
    dist_to_home: 182,
    wp_current: 3,
    mission_state: 3,
    wp_dist: 120,
    target_bearing: 95,
    xtrack_error: 1.2,
    alt_error: 0,
    battery_voltage: 16.1,
    battery_current: 12.4,
    battery_remaining: 76,
    has_battery2: true,
    battery2_voltage: 16.0,
    battery2_current: 11.8,
    battery2_remaining: 74,
    has_aoa: true,
    aoa: 3.1,
    ssa: 0.4,
    has_wind: true,
    wind_dir: 230,
    wind_speed: 4.2,
    gps_fix: 3,
    gps_sats: 17,
    gps_hdop: 0.7,
    link_loss_pct: 0,
    ekf_vel_var: 0.1,
    ekf_pos_var: 0.08,
    ekf_hgt_var: 0.1,
    ekf_compass_var: 0.05,
    vibe_x: 9,
    vibe_y: 11,
    vibe_z: 14,
    sensors_present: prearm,
    sensors_enabled: prearm,
    sensors_health: prearm,
  } as unknown as Telemetry;
}
