// Gadget groups: any gadgets on the Fly view (or the gadget board) kept
// together in one floating box, with an optional title in the user's pick of
// style. The group owns where its gadgets sit: their own x/y are kept for when
// they leave the group again.
import { create } from "zustand";
import { useApp, type GadgetCfg } from "./store";
import type { TitleStyle } from "./groupTitle";

export type GroupLayout = "row" | "column" | "grid";
export type GroupAlign = "start" | "center" | "end";

export interface GadgetGroup {
  id: string;
  /** Set while the group sits on the gadget board window, not the Fly view. */
  board?: string;
  x: number;
  y: number;
  /** Gadget ids, in order. Ids of gadgets that are gone (or on another surface) are skipped. */
  items: string[];
  title?: string;
  titleStyle?: TitleStyle;
  /** Accent colour key from lib/gadgetLook ACCENTS. */
  titleColor?: string;
  /** Side by side (default), stacked, or a grid of `cols` columns. */
  layout?: GroupLayout;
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

/** Take a gadget out of its group and leave it at `at` (its old spot when absent). */
export function removeFromGroup(gadgetId: string, at?: { x: number; y: number }) {
  const s = useApp.getState();
  const gadgets = at ? s.settings.gadgets.map((g) => (g.id === gadgetId ? { ...g, x: Math.round(at.x), y: Math.round(at.y) } : g)) : undefined;
  save(
    groupsOf().map((gr) => (gr.items.includes(gadgetId) ? { ...gr, items: gr.items.filter((i) => i !== gadgetId) } : gr)),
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

/** Remove a group together with its gadgets. */
export function removeGroupAndGadgets(id: string) {
  const gr = groupsOf().find((x) => x.id === id);
  if (!gr) return;
  const s = useApp.getState();
  save(
    groupsOf().filter((x) => x.id !== id),
    s.settings.gadgets.filter((g) => !gr.items.includes(g.id)),
  );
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
 * Where a dragged gadget would land among a group's gadgets: before the first
 * one whose middle is past the pointer (reading order for rows and grids).
 */
export function dropIndex(layout: GroupLayout, rects: { id: string; r: DOMRect }[], x: number, y: number, self?: string) {
  const others = rects.filter((o) => o.id !== self);
  const i = others.findIndex(({ r }) => {
    if (layout === "column") return y < r.top + r.height / 2;
    if (layout === "row") return x < r.left + r.width / 2;
    return y < r.top || (y <= r.bottom && x < r.left + r.width / 2);
  });
  return i < 0 ? others.length : i;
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
