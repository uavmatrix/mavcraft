// The gadget board: gadgets popped out of the Fly view into their own window
// (for a second monitor). More gadgets can be added there. Closing the window
// returns every gadget on it to the Fly view.
import i18n from "../i18n";
import { windowTitle } from "./windowTitle";
import { core } from "./core";
import { useApp, type Cockpit, type GadgetCfg } from "./store";
import { leaveGroups, loadGroups, membersOf, pruneGroups, stripGroup, type GadgetGroup } from "./gadgetGroups";
import { fileUnits, limitsIn } from "./gadgetUnits";
import { prefs } from "./units";
import { cleanButton, type ActionButton } from "./actionButtons";
import { WINDOW, mainOnly } from "./popout";
import { detachMap } from "./mapWindow";
import { BAR, PAD, boardSpot } from "./boardSpot";
import type { Bounds, Rect } from "./placement";
import { clampScale, useUiScale } from "./uiScale";

const cleanButtons = (xs: unknown): ActionButton[] => (Array.isArray(xs) ? xs.flatMap((x, i) => cleanButton(x, `${newId()}${i}`) ?? []) : []);

const BOARD_ID = "1";
const LABEL = `gadgets-${BOARD_ID}`;

/** This window's board id, or undefined in the main window. */
export const BOARD: string | undefined = (() => {
  if (typeof location === "undefined") return undefined;
  const m = /^#gadgets=(\w+)$/.exec(location.hash);
  return m ? m[1] : undefined;
})();

/** Gadgets (and groups) in the Fly map's own window carry this as their `board`. */
export const MAP_SURFACE = "map";

/**
 * Where gadgets added in this window go: undefined for the Fly view, the board
 * id in the gadget board window, MAP_SURFACE in the map window. Gadgets on the
 * map window stay there while the map is back in the Fly view, and show again
 * the next time it pops out.
 */
export const SURFACE: string | undefined = BOARD ?? (WINDOW.kind === "map" ? MAP_SURFACE : undefined);

/** Places a gadget can be moved to. */
export type Destination = "fly" | "map" | "board";

export const surfaceOf = (board: string | undefined): Destination => (!board ? "fly" : board === MAP_SURFACE ? "map" : "board");

/** The element gadgets in this window are laid out in. */
export function surfaceEl(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector(BOARD ? "[data-gadget-board]" : SURFACE === MAP_SURFACE ? "[data-map-window]" : "[data-fly-view]");
}

/** Where a gadget (or group) on `from` can go: every place but the one it is on. */
export function destinations(from: string | undefined): Destination[] {
  const here = surfaceOf(from);
  return (["fly", "map", "board"] as Destination[]).filter((d) => d !== here);
}

/** Leaving the map window: where it was there, to go back to next time. */
const mapAtOf = (x: { board?: string; x: number; y: number; mapAt?: { x: number; y: number } }) => (x.board === MAP_SURFACE ? { mapAt: { x: x.x, y: x.y } } : x.mapAt ? { mapAt: x.mapAt } : {});

/**
 * Where a gadget or group going to the board comes back to on the Fly view:
 * its spot there; from the map window the Fly view spot it had, or upper
 * right for one made in the map window, so opening a cockpit or closing the
 * board never drops it.
 */
function homeFor(x: { board?: string; x: number; y: number; home?: { x: number; y: number } }, w: number) {
  if (!x.board) return { x: x.x, y: x.y };
  if (x.home || x.board !== MAP_SURFACE) return x.home;
  const W = typeof window === "undefined" ? 1400 : window.innerWidth;
  return { x: Math.max(400, W - w - 120), y: 48 };
}

let watching = false;

async function boardWindow() {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return WebviewWindow.getByLabel(LABEL);
}

/** Window pixels per CSS pixel: gadgets are laid out in the second, windows are sized in the first. */
const uiZoom = () => clampScale(useUiScale.getState().scale);

/** Open the board window (if needed) at an inner size in CSS pixels; returns whether it was already open (`resize`: then set to that size too). */
async function ensureBoard(w: number, h: number, resize = false): Promise<boolean> {
  const existing = await boardWindow();
  if (existing) {
    if (resize) {
      const { LogicalSize } = await import("@tauri-apps/api/window");
      await existing.setSize(new LogicalSize(Math.ceil(w * uiZoom()), Math.ceil(h * uiZoom()))).catch(() => {});
    }
    await existing.setFocus();
    return true;
  }
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const pos = useApp.getState().settings.gadgetBoardPos;
  const win = new WebviewWindow(LABEL, {
    url: `index.html#gadgets=${BOARD_ID}`,
    title: windowTitle(i18n.t("gadget.board")),
    width: Math.max(160, Math.ceil(w * uiZoom())),
    height: Math.max(120, Math.ceil(h * uiZoom())),
    minWidth: 160,
    minHeight: 120,
    ...(pos ? { x: pos.x, y: pos.y } : {}),
  });
  watching = true;
  void win.once("tauri://destroyed", () => {
    watching = false;
    closeBoardGadgets();
  });
  void win.once("tauri://error", (e) => {
    watching = false;
    closeBoardGadgets();
    useApp.getState().toast("error", String(e.payload));
  });
  return false;
}

/** Move a gadget to the board window, opening it at the gadget's size if needed. */
export async function popOutGadget(id: string) {
  const s = useApp.getState();
  const g = s.settings.gadgets.find((x) => x.id === id);
  if (!g) return;
  const open = !!(await boardWindow());
  // A new board holds just this gadget; an open one gets it beside the others.
  const spot = open ? await roomOnBoard(g.w, g.h, id) : { x: PAD, y: BAR };
  // From the map window, the Fly view spot it had stays the one to go back to.
  const moved: GadgetCfg = { ...g, ...mapAtOf(g), fromMap: undefined, board: BOARD_ID, home: homeFor(g, g.w), ...spot };
  // A grouped gadget leaves its group: the group stays on the Fly view.
  // Last in the list is drawn on top, in case it had to go over others.
  s.setSettings({ gadgets: [...s.settings.gadgets.filter((x) => x.id !== id), moved], gadgetGroups: leaveGroups([id], s.settings.gadgetGroups ?? []), ...(open ? {} : { activeCockpit: null }) });
  await ensureBoard(g.w + PAD * 2, g.h + BAR + PAD);
}

/**
 * Move a whole group to the board window with its gadgets, laid out as it is.
 * `size` is the group's box as drawn now (the window opens to fit it).
 */
export async function popOutGroup(id: string, size: { w: number; h: number }) {
  const s = useApp.getState();
  const groups = s.settings.gadgetGroups ?? [];
  const gr = groups.find((x) => x.id === id);
  if (!gr || gr.board === BOARD_ID) return;
  const members = new Set(membersOf(gr, s.settings.gadgets).map((g) => g.id));
  const open = !!(await boardWindow());
  const spot = open ? await roomOnBoard(size.w, size.h, id) : { x: PAD, y: BAR };
  const gadgets = s.settings.gadgets.map((g) => (members.has(g.id) ? { ...g, fromMap: undefined, board: BOARD_ID, home: homeFor(g, g.w) } : g));
  const gadgetGroups = [...groups.filter((x) => x.id !== id), { ...gr, ...mapAtOf(gr), fromMap: undefined, board: BOARD_ID, home: homeFor(gr, size.w), ...spot, drawn: size }];
  s.setSettings({ gadgets, gadgetGroups, ...(open ? {} : { activeCockpit: null }) });
  await ensureBoard(size.w + PAD * 2, size.h + BAR + PAD);
}

/** The boxes these gadgets and groups are drawn in. */
function boxes(gadgets: GadgetCfg[], groups: GadgetGroup[]): Rect[] {
  // Grouped gadgets are drawn by their group: their own x/y are old.
  const grouped = new Set(groups.flatMap((gr) => gr.items));
  // The board window records each group's drawn size (this may run in the main window).
  return [...gadgets.filter((x) => !grouped.has(x.id)).map(({ x, y, w, h }) => ({ x, y, w, h })), ...groups.map((gr) => ({ x: gr.x, y: gr.y, w: gr.drawn?.w ?? 200, h: gr.drawn?.h ?? 120 }))];
}

/** What is on the board now, without the gadget or group `except`. */
function onBoard(except: string): Rect[] {
  const { gadgets, gadgetGroups } = useApp.getState().settings;
  const here = (x: { id: string; board?: string }) => x.board === BOARD_ID && x.id !== except;
  return boxes(gadgets.filter(here), (gadgetGroups ?? []).filter(here));
}

/** The open board's inner size, and how far it can grow on its screen, in CSS pixels. */
async function boardSize(): Promise<{ size: Bounds; max: Bounds } | null> {
  const win = await boardWindow();
  if (!win) return null;
  const { availableMonitors } = await import("@tauri-apps/api/window");
  const [f, inner, pos, full, monitors] = await Promise.all([win.scaleFactor(), win.innerSize(), win.outerPosition(), win.isMaximized(), availableMonitors()]);
  const px = f * uiZoom();
  const size = { w: inner.width / px, h: inner.height / px };
  // Minimized: its size says nothing.
  if (size.w < 50 || size.h < 50) return null;
  const m = monitors.find((x) => pos.x >= x.position.x && pos.x < x.position.x + x.size.width && pos.y >= x.position.y && pos.y < x.position.y + x.size.height);
  if (full || !m) return { size, max: size };
  // Room for the window's title bar and a task bar.
  const spare = 80 * f;
  return { size, max: { w: (m.position.x + m.size.width - pos.x) / px, h: (m.position.y + m.size.height - pos.y - spare) / px } };
}

/** A spot on the open board for an item this big, in sight: the window grows when it has no room for it. */
async function roomOnBoard(w: number, h: number, id: string): Promise<{ x: number; y: number }> {
  const taken = onBoard(id);
  const b = await boardSize().catch(() => null);
  if (!b) return { x: PAD, y: Math.max(BAR, ...taken.map((r) => r.y + r.h + PAD)) };
  const { x, y, grow } = boardSpot(w, h, taken, b.size, b.max);
  if (grow) {
    const { LogicalSize } = await import("@tauri-apps/api/window");
    await (await boardWindow())?.setSize(new LogicalSize(Math.ceil(grow.w * uiZoom()), Math.ceil(grow.h * uiZoom()))).catch(() => {});
  }
  return { x: Math.round(x), y: Math.round(y) };
}

/** Board window: a gadget added here that found no room gets some. */
export async function fitOnBoard(id: string) {
  const g = useApp.getState().settings.gadgets.find((x) => x.id === id);
  if (!g) return;
  const spot = await roomOnBoard(g.w, g.h, id);
  const s = useApp.getState();
  s.setSettings({ gadgets: s.settings.gadgets.map((x) => (x.id === id ? { ...x, ...spot } : x)) });
}

/** Pop a gadget out to the board from any window (only the main window opens it). */
export const popOutGadgetAnywhere = mainOnly("popOutGadget", popOutGadget);
/** Pop a group out to the board from any window. */
export const popOutGroupAnywhere = mainOnly("popOutGroup", popOutGroup);

/** Top left of the map window, below its 2D/3D chip, a step down and right for each one already there. */
function mapSpot() {
  const s = useApp.getState();
  const n = s.settings.gadgets.filter((g) => g.board === MAP_SURFACE).length + (s.settings.gadgetGroups ?? []).filter((g) => g.board === MAP_SURFACE).length;
  return { x: 12 + 24 * (n % 8), y: 56 + 24 * (n % 8) };
}

/**
 * Move a gadget to the map window: where it was the last time it was there,
 * or top left. The map pops out if it isn't out already.
 */
export function gadgetToMap(id: string) {
  const s = useApp.getState();
  const g = s.settings.gadgets.find((x) => x.id === id);
  if (!g || g.board === MAP_SURFACE) return;
  const at = g.mapAt ?? mapSpot();
  const moved: GadgetCfg = { ...g, fromMap: undefined, board: MAP_SURFACE, home: g.board ? g.home : { x: g.x, y: g.y }, x: at.x, y: at.y };
  s.setSettings({ gadgets: s.settings.gadgets.map((x) => (x.id === id ? moved : x)), gadgetGroups: leaveGroups([id], s.settings.gadgetGroups ?? []) });
  void detachMap();
}

/** Move a whole group, with its gadgets, to the map window. */
export function groupToMap(id: string) {
  const s = useApp.getState();
  const groups = s.settings.gadgetGroups ?? [];
  const gr = groups.find((x) => x.id === id);
  if (!gr || gr.board === MAP_SURFACE) return;
  const members = new Set(membersOf(gr, s.settings.gadgets).map((g) => g.id));
  const at = gr.mapAt ?? mapSpot();
  const gadgets = s.settings.gadgets.map((g) => (members.has(g.id) ? { ...g, fromMap: undefined, board: MAP_SURFACE, home: g.board ? g.home : { x: g.x, y: g.y } } : g));
  const gadgetGroups = groups.map((x) => (x.id === id ? { ...x, fromMap: undefined, board: MAP_SURFACE, home: x.board ? x.home : { x: x.x, y: x.y }, x: at.x, y: at.y } : x));
  s.setSettings({ gadgets, gadgetGroups });
  void detachMap();
}

/**
 * The map docked back into the Fly view: the map window's gadgets and groups
 * come with it, each to its Fly view spot (or upper right for one made in the
 * map window), marked to go back when the map pops out again.
 */
export function dockMapGadgets() {
  const s = useApp.getState();
  const groups = s.settings.gadgetGroups ?? [];
  if (!s.settings.gadgets.some((g) => g.board === MAP_SURFACE) && !groups.some((g) => g.board === MAP_SURFACE)) return;
  let n = 0;
  const W = typeof window === "undefined" ? 1400 : window.innerWidth;
  const spot = (w: number) => ({ x: Math.max(400, W - w - 120), y: 48 + 24 * n++ });
  const gadgets = s.settings.gadgets.map((g) => (g.board === MAP_SURFACE ? { ...strip(g), ...(g.home ?? spot(g.w)), mapAt: { x: g.x, y: g.y }, fromMap: true } : g));
  const gadgetGroups = groups.map((g) => (g.board === MAP_SURFACE ? { ...stripGroup(g), ...(g.home ?? spot(g.drawn?.w ?? g.w ?? 300)), mapAt: { x: g.x, y: g.y }, fromMap: true } : g));
  s.setSettings({ gadgets, gadgetGroups });
}

/** The map popped out again: what came from its window goes back there, where it was. */
export function undockMapGadgets() {
  const s = useApp.getState();
  const groups = s.settings.gadgetGroups ?? [];
  if (!s.settings.gadgets.some((g) => g.fromMap && !g.board) && !groups.some((g) => g.fromMap && !g.board)) return;
  const back = <T extends { board?: string; x: number; y: number; mapAt?: { x: number; y: number }; fromMap?: boolean }>(g: T): T => {
    const { fromMap: _f, ...rest } = g;
    const at = g.mapAt ?? mapSpot();
    return { ...rest, board: MAP_SURFACE, home: { x: g.x, y: g.y }, x: at.x, y: at.y } as unknown as T;
  };
  // A grouped gadget follows its group, whatever its own mark says (groups may have changed while docked).
  const going = groups.filter((g) => g.fromMap && !g.board);
  const owner = new Map<string, boolean>();
  for (const gr of groups) if (!gr.board) for (const id of gr.items) owner.set(id, !!gr.fromMap);
  const goes = (g: GadgetCfg) => !g.board && (owner.get(g.id) ?? !!g.fromMap);
  const gadgets = s.settings.gadgets.map((g) => {
    if (goes(g)) return back(g);
    if (!g.fromMap || g.board) return g;
    const { fromMap: _f, ...rest } = g;
    return rest;
  });
  const gadgetGroups = groups.map((g) => (going.includes(g) ? back(g) : g));
  s.setSettings({ gadgets, gadgetGroups });
}

/** Main window: the map window's gadgets follow the map, docked or popped out (also right after start). */
export function watchMapDock() {
  if (!useApp.getState().mapDetached) dockMapGadgets();
  useApp.subscribe((s, p) => {
    if (s.mapDetached === p.mapDetached) return;
    if (s.mapDetached) undockMapGadgets();
    else dockMapGadgets();
  });
}

/** Move a gadget to another place: the Fly view, the map window or the gadget board. */
export function moveGadget(id: string, to: Destination) {
  if (to === "fly") return gadgetBackToFly(id);
  if (to === "map") return gadgetToMap(id);
  void popOutGadgetAnywhere(id);
}

/** Move a group to another place; `size` is its box as drawn (a new board window opens to fit it). */
export function moveGroup(id: string, to: Destination, size: { w: number; h: number }) {
  if (to === "fly") return groupBackToFly(id);
  if (to === "map") return groupToMap(id);
  void popOutGroupAnywhere(id, size);
}

/** Board window: send a group (and its gadgets) back to the Fly view, where it was. */
export function groupBackToFly(id: string) {
  const s = useApp.getState();
  const groups = s.settings.gadgetGroups ?? [];
  const gr = groups.find((x) => x.id === id);
  if (!gr || !gr.board) return;
  const members = new Set(membersOf(gr, s.settings.gadgets).map((g) => g.id));
  const gadgets = s.settings.gadgets.map((g) => (members.has(g.id) ? { ...strip(g), ...(g.home ?? {}), ...mapAtOf(g) } : g));
  const home = gr.home ?? { x: 400, y: 48 };
  const gadgetGroups = groups.map((x) => (x.id === id ? { ...stripGroup(x), x: home.x, y: home.y, ...mapAtOf(x) } : x));
  s.setSettings({ gadgets, gadgetGroups });
}

/** Board window: send one gadget back to the Fly view, where it was. */
export function gadgetBackToFly(id: string) {
  const s = useApp.getState();
  const g = s.settings.gadgets.find((x) => x.id === id);
  if (!g || !g.board) return;
  const home = g.home ?? { x: 400, y: 48 };
  s.setSettings({
    gadgets: s.settings.gadgets.map((x) => (x.id === id ? { ...strip(x), x: home.x, y: home.y, ...mapAtOf(x) } : x)),
    gadgetGroups: leaveGroups([id], s.settings.gadgetGroups ?? []),
  });
}

// ------------------------------------------------------------ cockpits

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** A cockpit's gadgets, as stored: no board, home or map spot, fresh ids when loaded. (Gadgets going back to a window keep their map spot: add mapAtOf.) */
const strip = (g: GadgetCfg): GadgetCfg => {
  const { board: _b, home: _h, mapAt: _m, fromMap: _f, ...rest } = g;
  return rest;
};

/** Board window: save what's on it as a cockpit (the active one, or a new one). */
export async function saveCockpit(name: string) {
  const s = useApp.getState();
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  const f = await win.scaleFactor();
  const size = await win.innerSize();
  const id = s.settings.activeCockpit ?? newId();
  const c: Cockpit = {
    id,
    name: name.trim() || i18n.t("gadget.cockpitDefault"),
    w: Math.round(size.width / f / uiZoom()),
    h: Math.round(size.height / f / uiZoom()),
    gadgets: s.settings.gadgets.filter((g) => g.board === BOARD_ID).map(strip),
    groups: (s.settings.gadgetGroups ?? []).filter((g) => g.board === BOARD_ID).map(stripGroup),
  };
  const others = s.settings.cockpits.filter((x) => x.id !== id);
  s.setSettings({ cockpits: [...others, c], activeCockpit: id });
  s.toast("ok", i18n.t("gadget.cockpitSaved", { name: c.name }));
}

/**
 * The window size for a cockpit: the one it was saved with, and never too small
 * for what is in it (the window grew since, or it was saved at another scale).
 */
function cockpitSize(size: Bounds, gadgets: GadgetCfg[], groups: GadgetGroup[] = []): Bounds {
  const items = boxes(gadgets, groups);
  return { w: Math.max(size.w, ...items.map((r) => r.x + r.w + PAD)), h: Math.max(size.h, ...items.map((r) => r.y + r.h + PAD)) };
}

/**
 * Open a saved cockpit on the board, replacing what's there. That is put away
 * as when the board closes: saved into its own cockpit, or back to the Fly view.
 */
export async function openCockpit(id: string) {
  // The one that is open already: only bring its window to the front.
  const before = useApp.getState().settings;
  // It may have no gadgets left, so its window counts too.
  if (before.activeCockpit === id && (before.gadgets.some((g) => g.board === BOARD_ID) || BOARD || (await boardWindow().catch(() => null)))) {
    const open = before.cockpits.find((x) => x.id === id);
    if (open && !BOARD) {
      const size = cockpitSize(open, open.gadgets, open.groups);
      await ensureBoard(size.w, size.h);
    }
    if (open) return;
  }
  if (!before.cockpits.some((x) => x.id === id)) return;
  closeBoardGadgets();
  const s = useApp.getState();
  const c = s.settings.cockpits.find((x) => x.id === id);
  if (!c) return;
  const kept = s.settings.gadgets;
  const ids = new Map<string, string>();
  const loaded = c.gadgets.map((g) => {
    const nid = newId();
    ids.set(g.id, nid);
    return { ...g, id: nid, board: BOARD_ID };
  });
  // The board's groups give way to the cockpit's, with their members' new ids.
  const groups = [...(s.settings.gadgetGroups ?? []), ...loadGroups(c.groups, ids, BOARD_ID)];
  s.setSettings({ gadgets: [...kept, ...loaded], gadgetGroups: pruneGroups([...kept, ...loaded], groups), activeCockpit: id });
  const size = cockpitSize(c, c.gadgets, c.groups);
  if (BOARD) {
    const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setSize(new LogicalSize(Math.ceil(size.w * uiZoom()), Math.ceil(size.h * uiZoom()))).catch(() => {});
    return;
  }
  await ensureBoard(size.w, size.h, true);
}

/**
 * Open a cockpit from any window. The board window loads it itself; for the
 * others the main window opens the board, as it must see it close: another
 * window may be gone by then, and the gadgets would stay on a closed board.
 */
export const openCockpitAnywhere = BOARD ? openCockpit : mainOnly("openCockpit", openCockpit);

export function renameCockpit(id: string, name: string) {
  const s = useApp.getState();
  s.setSettings({ cockpits: s.settings.cockpits.map((c) => (c.id === id ? { ...c, name: name.trim() || c.name } : c)) });
}

export function deleteCockpit(id: string) {
  const s = useApp.getState();
  s.setSettings({
    cockpits: s.settings.cockpits.filter((c) => c.id !== id),
    activeCockpit: s.settings.activeCockpit === id ? null : s.settings.activeCockpit,
  });
}

export async function exportCockpit(id: string) {
  const c = useApp.getState().settings.cockpits.find((x) => x.id === id);
  if (!c) return;
  const doc = { type: "cockpit", version: 1, name: c.name, w: c.w, h: c.h, units: prefs(), gadgets: c.gadgets.map(strip), ...(c.groups?.length ? { groups: c.groups.map(stripGroup) } : {}) };
  const safe = c.name.replace(/[^\w.-]+/g, "_") || "cockpit";
  await core.jsonSave(`${safe}.json`, JSON.stringify(doc, null, 2));
}

/** Read a cockpit file; returns its name, or throws on a file that isn't one. */
export async function importCockpit(): Promise<string | null> {
  const text = await core.jsonOpen();
  if (!text) return null;
  const d = JSON.parse(text);
  if (d?.type !== "cockpit" || !Array.isArray(d.gadgets)) throw new Error(i18n.t("gadget.notCockpit"));
  // Its gadgets' limits are in the units of who saved it.
  const units = fileUnits(d.units);
  const own = (g: GadgetCfg) => (units ? limitsIn(g, units, prefs()) : g);
  // Groups name their gadgets by the file's ids: keep them in step with the fresh ones.
  const ids = new Map<string, string>();
  const gadgets: GadgetCfg[] = d.gadgets
    .filter((g: GadgetCfg) => g && typeof g.kind === "string" && typeof g.field === "string")
    .filter((g: GadgetCfg) => g.kind !== "buttons" || Array.isArray(g.buttons))
    .map((g: GadgetCfg) => ({
      ...strip(own(g)),
      id: typeof g.id === "string" ? (ids.set(g.id, newId()), ids.get(g.id)!) : newId(),
      x: +g.x || 0,
      y: +g.y || 0,
      w: +g.w || 150,
      h: +g.h || 76,
      // A file's buttons are checked one by one; anything that isn't a known action is dropped.
      ...(g.kind === "buttons" ? { buttons: cleanButtons(g.buttons) } : {}),
    }));
  const groups = loadGroups(d.groups, ids, undefined);
  const c: Cockpit = { id: newId(), name: String(d.name || i18n.t("gadget.cockpitDefault")), w: +d.w || 600, h: +d.h || 400, gadgets, ...(groups.length ? { groups } : {}) };
  const s = useApp.getState();
  s.setSettings({ cockpits: [...s.settings.cockpits, c] });
  return c.name;
}

/**
 * The board closed. Popped-out gadgets go back where they were. With an active
 * cockpit the layout is saved into it first and its own gadgets just close;
 * without one, gadgets made on the board come to the Fly view so nothing is lost.
 */
function closeBoardGadgets() {
  const s = useApp.getState();
  const active = s.settings.cockpits.find((c) => c.id === s.settings.activeCockpit);
  // The map window's gadgets stay with it: only the board's are handled here.
  const isBoard = (b: string | undefined) => !!b && b !== MAP_SURFACE;
  const onBoard = s.settings.gadgets.filter((g) => isBoard(g.board));
  const boardGroups = (s.settings.gadgetGroups ?? []).filter((g) => isBoard(g.board));
  const cockpits = active ? s.settings.cockpits.map((c) => (c.id === active.id ? { ...c, ...cockpitSize(c, onBoard, boardGroups), gadgets: onBoard.map(strip), groups: boardGroups.map(stripGroup) } : c)) : s.settings.cockpits;
  let n = 0;
  const gadgets = s.settings.gadgets.flatMap((g) => {
    if (!isBoard(g.board)) return [g];
    if (!g.home && active) return [];
    const home = g.home ?? { x: Math.max(400, (typeof window === "undefined" ? 1400 : window.innerWidth) - g.w - 120), y: 48 + 24 * n++ };
    return [{ ...strip(g), x: home.x, y: home.y, ...mapAtOf(g) }];
  });
  // The board's groups close with their cockpit; without one they come to the Fly view with their gadgets.
  // A group popped out from the Fly view goes back where it was.
  const groups = (s.settings.gadgetGroups ?? []).flatMap((g) => (!isBoard(g.board) ? [g] : g.home ? [{ ...stripGroup(g), ...g.home, ...mapAtOf(g) }] : active ? [] : [{ ...stripGroup(g), y: g.y + 48, ...mapAtOf(g) }]));
  s.setSettings({ gadgets, cockpits, gadgetGroups: pruneGroups(gadgets, groups), activeCockpit: null });
}

/** Main window: return the gadgets when the board closes. Also tidies up after a crash. */
export async function watchBoard() {
  if (BOARD || watching) return;
  const existing = await boardWindow().catch(() => null);
  if (!existing) {
    // The app was closed with the board open: open it again as it was.
    const s = useApp.getState();
    const onBoard = s.settings.gadgets.filter((g) => g.board === BOARD_ID);
    // Gadgets on any other board can't be shown: bring them back to the Fly view.
    if (s.settings.gadgets.some((g) => g.board && g.board !== BOARD_ID && g.board !== MAP_SURFACE)) closeBoardGadgets();
    if (!onBoard.length) return;
    const c = s.settings.cockpits.find((x) => x.id === s.settings.activeCockpit);
    const { w, h } = cockpitSize(c ?? { w: 0, h: 0 }, onBoard, (s.settings.gadgetGroups ?? []).filter((g) => g.board === BOARD_ID));
    await ensureBoard(w, h).catch(() => closeBoardGadgets());
    return;
  }
  watching = true;
  void existing.once("tauri://destroyed", () => {
    watching = false;
    closeBoardGadgets();
  });
}

/** Board window: remember where it sits on screen. */
export async function trackBoardPosition() {
  if (!BOARD) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  let timer: ReturnType<typeof setTimeout> | null = null;
  await w.onMoved(async ({ payload }) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      const f = await w.scaleFactor();
      useApp.getState().setSettings({ gadgetBoardPos: { x: Math.round(payload.x / f), y: Math.round(payload.y / f) } });
    }, 400);
  });
}
