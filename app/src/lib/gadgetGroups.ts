// Gadget groups: any gadgets on the Fly view (or the gadget board) kept
// together in one floating box, with an optional title in the user's pick of
// style. The group owns where its gadgets sit: their own x/y are kept for when
// they leave the group again.
import { create } from "zustand";
import { useApp, type GadgetCfg } from "./store";
import type { TitleStyle } from "./groupTitle";
import { cleanLook, type GadgetLook } from "./gadgetLook";

export type GroupLayout = "row" | "column" | "grid" | "free";
export type Spot = { x: number; y: number };
export type GroupAlign = "start" | "center" | "end";

export interface GadgetGroup {
  id: string;
  /** Set while the group sits on the gadget board window ("map": the map window), not the Fly view. */
  board?: string;
  x: number;
  y: number;
  /** Gadget ids, in order. Ids of gadgets that are gone (or on another surface) are skipped. */
  items: string[];
  title?: string;
  titleStyle?: TitleStyle;
  /** Accent colour key from lib/gadgetLook ACCENTS. */
  titleColor?: string;
  /** Side by side (default), stacked, a grid of `cols` columns, or free (each where it was put: `spots`). */
  layout?: GroupLayout;
  /** Free layout: each gadget's top-left inside the group, px. A gadget without one goes below the rest. */
  spots?: Record<string, Spot>;
  cols?: number;
  /** Space between gadgets, px (default 6). */
  gap?: number;
  /** How gadgets of different sizes line up across the row/column (default start). */
  align?: GroupAlign;
  /** A card behind the gadgets (default on). */
  frame?: boolean;
  /** The gadgets' own boxes are hidden, so the group reads as one card. */
  seamless?: boolean;
  /** Only the title shows. */
  collapsed?: boolean;
  locked?: boolean;
  /** The card's look (background opacity, blur, border, shadow), as a gadget's Appearance. */
  look?: GadgetLook;
  /** Smallest size of the card's content, px (set by dragging its corner); it still grows to fit. */
  w?: number;
  h?: number;
  /** On the gadget board: the group's drawn size, so the main window can place things below it. */
  drawn?: { w: number; h: number };
  /** Popped out to the gadget board: where it was on the Fly view, to go back to. */
  home?: Spot;
  /** Where it was in the map window the last time it was there. */
  mapAt?: Spot;
  /** A map window group shown on the Fly view while the map is docked: it goes back when the map pops out. */
  fromMap?: boolean;
}

export const GROUP_GAPS = [0, 4, 6, 10, 16];
export const GROUP_PAD = 6;

const groupsOf = () => useApp.getState().settings.gadgetGroups ?? [];
const save = (gadgetGroups: GadgetGroup[], gadgets?: GadgetCfg[]) => useApp.getState().setSettings({ gadgetGroups, ...(gadgets ? { gadgets } : {}) });
const newId = () => `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** The group a gadget is in, if any. */
export const groupOf = (id: string, groups = groupsOf()) => groups.find((gr) => gr.items.includes(id));

/** A group's gadgets that are really here, in order. */
export function membersOf(gr: GadgetGroup, gadgets: GadgetCfg[]) {
  const byId = new Map(gadgets.map((g) => [g.id, g]));
  return gr.items.flatMap((id) => {
    const g = byId.get(id);
    return g && (g.board ?? undefined) === (gr.board ?? undefined) ? [g] : [];
  });
}

/** A new group at that spot, holding these gadgets (taken out of any group they were in). */
export function createGroup(at: { x: number; y: number }, board: string | undefined, items: string[] = [], p: Partial<GadgetGroup> = {}) {
  const id = newId();
  const rest = groupsOf().map((gr) => ({ ...gr, items: gr.items.filter((i) => !items.includes(i)) }));
  save([...rest, { id, x: Math.round(at.x), y: Math.round(at.y), items, ...(board ? { board } : {}), ...p }]);
  return id;
}

export function updateGroup(id: string, p: Partial<GadgetGroup>) {
  save(groupsOf().map((gr) => (gr.id === id ? { ...gr, ...p } : gr)));
}

/** Put a gadget into a group at `index` (end when absent); it leaves any other group. */
export function addToGroup(groupId: string, gadgetId: string, index?: number) {
  save(
    groupsOf().map((gr) => {
      const items = gr.items.filter((i) => i !== gadgetId);
      if (gr.id !== groupId) return items.length === gr.items.length ? gr : { ...gr, items };
      const at = index === undefined ? items.length : Math.max(0, Math.min(items.length, index));
      return { ...gr, items: [...items.slice(0, at), gadgetId, ...items.slice(at)] };
    }),
  );
}

/**
 * Free layout: where each gadget sits inside the group, and the room they
 * take. A gadget with no spot yet goes at the left, below all the others.
 */
export function freeLayout(members: { id: string; w: number; h: number }[], spots: Record<string, Spot> | undefined, gap: number) {
  const at: Record<string, Spot> = {};
  let bottom = 0;
  for (const m of members) {
    const p = spots?.[m.id];
    if (p) (at[m.id] = p), (bottom = Math.max(bottom, p.y + m.h));
  }
  for (const m of members) {
    if (at[m.id]) continue;
    at[m.id] = { x: 0, y: bottom ? bottom + gap : 0 };
    bottom = at[m.id].y + m.h;
  }
  // No overlaps: a gadget that grew (or was dropped onto another) pushes the ones below it down.
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  for (const m of [...members].sort((a, b) => at[a.id].y - at[b.id].y || at[a.id].x - at[b.id].x)) {
    const p = { ...at[m.id] };
    for (let hit = true; hit; ) {
      hit = false;
      for (const o of placed)
        if (p.x < o.x + o.w && p.x + m.w > o.x && p.y < o.y + o.h && p.y + m.h > o.y) {
          p.y = o.y + o.h + gap;
          hit = true;
        }
    }
    at[m.id] = p;
    placed.push({ ...p, w: m.w, h: m.h });
  }
  const w = Math.max(0, ...members.map((m) => at[m.id].x + m.w));
  const h = Math.max(0, ...members.map((m) => at[m.id].y + m.h));
  return { at, w, h };
}

/**
 * Free layout: a dragged gadget's spot, pulled onto the other gadgets' edges
 * (and the group's own left/top) when within `near` px, so lining up is easy.
 */
export function snapSpot(p: Spot, size: { w: number; h: number }, others: { x: number; y: number; w: number; h: number }[], near = 6): Spot {
  const xs = [0, ...others.flatMap((o) => [o.x, o.x + o.w])];
  const ys = [0, ...others.flatMap((o) => [o.y, o.y + o.h])];
  const pick = (v: number, len: number, lines: number[]) => {
    let best = v;
    let d = near + 1;
    for (const l of lines)
      for (const c of [l, l - len]) {
        const dd = Math.abs(v - c);
        if (dd < d) (d = dd), (best = c);
      }
    return best;
  };
  return { x: Math.round(pick(p.x, size.w, xs)), y: Math.round(pick(p.y, size.h, ys)) };
}

/** Spots moved so the top-left one is at 0,0, and by how much (the group moves the other way to keep them still). */
export function normSpots(spots: Record<string, Spot>) {
  const list = Object.values(spots);
  if (!list.length) return { spots, dx: 0, dy: 0 };
  const dx = Math.min(...list.map((p) => p.x));
  const dy = Math.min(...list.map((p) => p.y));
  if (!dx && !dy) return { spots, dx, dy };
  return { spots: Object.fromEntries(Object.entries(spots).map(([k, p]) => [k, { x: p.x - dx, y: p.y - dy }])), dx, dy };
}

/**
 * Free layout: put a gadget at `spot` inside the group (it joins when not in
 * it yet). `known` are the other gadgets' spots as drawn now, so none moves.
 * The group shifts so its top-left gadget stays at its corner.
 */
export function placeInGroup(groupId: string, gadgetId: string, spot: Spot, known: Record<string, Spot> = {}) {
  save(
    groupsOf().map((gr) => {
      if (gr.id !== groupId) return gr.items.includes(gadgetId) ? { ...gr, items: gr.items.filter((i) => i !== gadgetId), ...dropSpot(gr, gadgetId) } : gr;
      const items = gr.items.includes(gadgetId) ? gr.items : [...gr.items, gadgetId];
      // Where they are drawn now wins over saved spots (overlaps may have pushed some down).
      const all = { ...gr.spots, ...known, [gadgetId]: { x: Math.round(spot.x), y: Math.round(spot.y) } };
      const n = normSpots(Object.fromEntries(Object.entries(all).filter(([k]) => items.includes(k))));
      return { ...gr, items, spots: n.spots, x: Math.max(0, Math.round(gr.x + n.dx)), y: Math.max(0, Math.round(gr.y + n.dy)) };
    }),
  );
}

const dropSpot = (gr: GadgetGroup, id: string): Partial<GadgetGroup> => {
  if (!gr.spots?.[id]) return {};
  const { [id]: _gone, ...spots } = gr.spots;
  return { spots };
};

/** Take a gadget out of its group and leave it at `at` (its old spot when absent). */
export function removeFromGroup(gadgetId: string, at?: { x: number; y: number }) {
  const s = useApp.getState();
  const gadgets = at ? s.settings.gadgets.map((g) => (g.id === gadgetId ? { ...g, x: Math.round(at.x), y: Math.round(at.y) } : g)) : undefined;
  save(
    groupsOf().map((gr) => (gr.items.includes(gadgetId) ? { ...gr, items: gr.items.filter((i) => i !== gadgetId), ...dropSpot(gr, gadgetId) } : gr)),
    gadgets,
  );
}

/**
 * Break a group up: its gadgets stay where they are on screen. `spots` are
 * their current top-left corners in surface coordinates.
 */
export function ungroup(id: string, spots: Record<string, { x: number; y: number }>) {
  const s = useApp.getState();
  const gadgets = s.settings.gadgets.map((g) => (spots[g.id] ? { ...g, x: Math.round(spots[g.id].x), y: Math.round(spots[g.id].y) } : g));
  save(
    groupsOf().filter((gr) => gr.id !== id),
    gadgets,
  );
}

/** Remove a group together with its gadgets (only those on the group's own surface). */
export function removeGroupAndGadgets(id: string) {
  const gr = groupsOf().find((x) => x.id === id);
  if (!gr) return;
  const s = useApp.getState();
  const gone = new Set(membersOf(gr, s.settings.gadgets).map((g) => g.id));
  save(
    groupsOf().filter((x) => x.id !== id),
    s.settings.gadgets.filter((g) => !gone.has(g.id)),
  );
}

const LAYOUTS: GroupLayout[] = ["row", "column", "grid", "free"];
const ALIGNS: GroupAlign[] = ["start", "center", "end"];
const TITLE_STYLES = ["tab", "inline", "border", "band"];

/**
 * Groups as read from a saved cockpit or a file: only known fields of the
 * right type, ids made fresh, and member ids mapped to the loaded gadgets'
 * new ids (members that didn't load are dropped). `board` is set on each.
 */
export function loadGroups(raw: unknown, ids: Map<string, string>, board: string | undefined): GadgetGroup[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r): GadgetGroup[] => {
    if (!r || typeof r !== "object" || !Array.isArray((r as GadgetGroup).items)) return [];
    const g = r as Partial<GadgetGroup>;
    const items = g.items!.flatMap((i) => (typeof i === "string" && ids.has(i) ? [ids.get(i)!] : []));
    const num = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : undefined);
    const out: GadgetGroup = { id: newId(), x: num(g.x, 0, 1e5) ?? 0, y: num(g.y, 0, 1e5) ?? 0, items, ...(board ? { board } : {}) };
    if (typeof g.title === "string" && g.title.trim()) out.title = g.title.trim().slice(0, 32);
    if (TITLE_STYLES.includes(g.titleStyle as string)) out.titleStyle = g.titleStyle;
    if (typeof g.titleColor === "string") out.titleColor = g.titleColor;
    if (LAYOUTS.includes(g.layout as GroupLayout)) out.layout = g.layout;
    if (g.spots && typeof g.spots === "object") {
      const spots: Record<string, Spot> = {};
      for (const [k, p] of Object.entries(g.spots)) if (ids.has(k) && num(p?.x, -1e4, 1e4) !== undefined && num(p?.y, -1e4, 1e4) !== undefined) spots[ids.get(k)!] = { x: Math.round(p.x), y: Math.round(p.y) };
      if (Object.keys(spots).length) out.spots = spots;
    }
    if (num(g.cols, 1, 6) !== undefined) out.cols = Math.round(num(g.cols, 1, 6)!);
    if (num(g.gap, 0, 32) !== undefined) out.gap = num(g.gap, 0, 32);
    if (ALIGNS.includes(g.align as GroupAlign)) out.align = g.align;
    if (g.look && typeof g.look === "object") {
      const look = cleanLook(g.look);
      if (look) out.look = look;
    }
    if (num(g.w, 40, 4000) !== undefined) out.w = Math.round(num(g.w, 40, 4000)!);
    if (num(g.h, 30, 4000) !== undefined) out.h = Math.round(num(g.h, 30, 4000)!);
    for (const k of ["frame", "seamless", "collapsed", "locked"] as const) if (typeof g[k] === "boolean") out[k] = g[k];
    return [out];
  });
}

/** A group as saved in a cockpit: no board. */
export function stripGroup(g: GadgetGroup): GadgetGroup {
  const { board: _b, home: _h, drawn: _d, mapAt: _m, fromMap: _f, ...rest } = g;
  return rest;
}

/** Take gadgets out of every group (a gadget popped out to the board). */
export function leaveGroups(ids: string[], groups: GadgetGroup[]) {
  return groups.map((gr) => (gr.items.some((i) => ids.includes(i)) ? { ...gr, items: gr.items.filter((i) => !ids.includes(i)) } : gr));
}

/** Drop ids of gadgets that no longer exist (after a remove). */
export function pruneGroups(gadgets: GadgetCfg[], groups: GadgetGroup[]) {
  const ids = new Set(gadgets.map((g) => g.id));
  let changed = false;
  const next = groups.map((gr) => {
    const items = gr.items.filter((i) => ids.has(i));
    if (items.length === gr.items.length) return gr;
    changed = true;
    return { ...gr, items };
  });
  return changed ? next : groups;
}

/**
 * Where a dragged gadget would land among a group's gadgets (in their order):
 * before the first one whose middle is past the pointer. In a grid, first the
 * row the pointer is in (a row's cells share its top and bottom, whatever
 * their heights and line-up), then across that row.
 */
export function dropIndex(layout: GroupLayout, rects: { id: string; r: DOMRect }[], x: number, y: number, self?: string) {
  const others = rects.filter((o) => o.id !== self);
  const before = (list: typeof others, f: (r: DOMRect) => boolean) => {
    const i = list.findIndex(({ r }) => f(r));
    return i < 0 ? list.length : i;
  };
  if (layout === "column") return before(others, (r) => y < r.top + r.height / 2);
  if (layout === "row") return before(others, (r) => x < r.left + r.width / 2);
  // Grid rows: a new row starts where a cell is not to the right of the one before.
  const rows: (typeof others)[] = [];
  others.forEach((o, i) => (i > 0 && o.r.left > others[i - 1].r.left ? rows[rows.length - 1].push(o) : rows.push([o])));
  let start = 0;
  for (const row of rows) {
    const bottom = Math.max(...row.map((o) => o.r.bottom));
    if (y <= bottom) return start + before(row, (r) => x < r.left + r.width / 2);
    start += row.length;
  }
  return others.length;
}

/** The group a gadget being dragged is over, so it can light up. */
export const useGroupDrop = create<{ over: string | null; set: (over: string | null) => void }>((set) => ({
  over: null,
  set: (over) => set((s) => (s.over === over ? s : { over })),
}));

/** The group under the pointer (not counting `except`), from what is drawn there. */
export function groupAt(x: number, y: number, except?: string): string | null {
  for (const el of document.elementsFromPoint(x, y)) {
    const box = (el as HTMLElement).closest?.("[data-gadget-group]") as HTMLElement | null;
    const id = box?.dataset.gadgetGroup;
    if (id && id !== except) return id;
  }
  return null;
}

/**
 * The next gadget added from the + Gadget menu joins this group (set by a
 * group's "Add a new gadget"). Cleared once used or when the menu closes.
 */
let joinNext: string | null = null;
/** Window event that opens the + Gadget menu. */
export const OPEN_ADD_GADGET = "mavcraft:add-gadget";
export const joinNextGadget = (groupId: string | null) => {
  joinNext = groupId;
};
export function takeJoinNext() {
  const id = joinNext;
  joinNext = null;
  return id;
}
