// The gadget board: gadgets popped out of the Fly view into their own window
// (for a second monitor). More gadgets can be added there. Closing the window
// returns every gadget on it to the Fly view.
import i18n from "../i18n";
import { windowTitle } from "./windowTitle";
import { core } from "./core";
import { useApp, type Cockpit, type GadgetCfg } from "./store";
import { leaveGroups, loadGroups, membersOf, pruneGroups, stripGroup } from "./gadgetGroups";
import { cleanButton, type ActionButton } from "./actionButtons";

const cleanButtons = (xs: unknown): ActionButton[] => (Array.isArray(xs) ? xs.flatMap((x, i) => cleanButton(x, `${newId()}${i}`) ?? []) : []);

const BOARD_ID = "1";
const LABEL = `gadgets-${BOARD_ID}`;
/** Margin around gadgets in the board window, and room for its toolbar. */
const PAD = 12;
const BAR = 44;

/** This window's board id, or undefined in the main window. */
export const BOARD: string | undefined = (() => {
  if (typeof location === "undefined") return undefined;
  const m = /^#gadgets=(\w+)$/.exec(location.hash);
  return m ? m[1] : undefined;
})();

let watching = false;

async function boardWindow() {
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return WebviewWindow.getByLabel(LABEL);
}

/** Open the board window (if needed) at an inner size; returns whether it was already open. */
async function ensureBoard(w: number, h: number): Promise<boolean> {
  const existing = await boardWindow();
  if (existing) {
    await existing.setFocus();
    return true;
  }
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const pos = useApp.getState().settings.gadgetBoardPos;
  const win = new WebviewWindow(LABEL, {
    url: `index.html#gadgets=${BOARD_ID}`,
    title: windowTitle(i18n.t("gadget.board")),
    width: Math.max(160, w),
    height: Math.max(120, h),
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
  // A new board holds just this gadget; an open one gets it below the others.
  const y = open ? boardBottom() : BAR;
  const moved: GadgetCfg = { ...g, board: BOARD_ID, home: { x: g.x, y: g.y }, x: PAD, y };
  // A grouped gadget leaves its group: the group stays on the Fly view.
  s.setSettings({ gadgets: s.settings.gadgets.map((x) => (x.id === id ? moved : x)), gadgetGroups: leaveGroups([id], s.settings.gadgetGroups ?? []), ...(open ? {} : { activeCockpit: null }) });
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
  if (!gr || gr.board) return;
  const members = new Set(membersOf(gr, s.settings.gadgets).map((g) => g.id));
  const open = !!(await boardWindow());
  const y = open ? boardBottom() : BAR;
  const gadgets = s.settings.gadgets.map((g) => (members.has(g.id) ? { ...g, board: BOARD_ID, home: { x: g.x, y: g.y } } : g));
  const gadgetGroups = groups.map((x) => (x.id === id ? { ...x, board: BOARD_ID, home: { x: x.x, y: x.y }, x: PAD, y, drawn: size } : x));
  s.setSettings({ gadgets, gadgetGroups, ...(open ? {} : { activeCockpit: null }) });
  await ensureBoard(size.w + PAD * 2, size.h + BAR + PAD);
}

/** Below everything on the board now (gadgets and groups). */
function boardBottom() {
  const s = useApp.getState();
  const groups = (s.settings.gadgetGroups ?? []).filter((gr) => gr.board === BOARD_ID);
  // Grouped gadgets are drawn by their group: their own x/y are old.
  const grouped = new Set(groups.flatMap((gr) => gr.items));
  const bottoms = s.settings.gadgets.filter((x) => x.board === BOARD_ID && !grouped.has(x.id)).map((x) => x.y + x.h + PAD);
  // The board window records each group's drawn size (this may run in the main window).
  for (const gr of groups) bottoms.push(gr.y + (gr.drawn?.h ?? 120) + PAD);
  return Math.max(BAR, ...bottoms);
}

/** Board window: send a group (and its gadgets) back to the Fly view, where it was. */
export function groupBackToFly(id: string) {
  const s = useApp.getState();
  const groups = s.settings.gadgetGroups ?? [];
  const gr = groups.find((x) => x.id === id);
  if (!gr || !gr.board) return;
  const members = new Set(membersOf(gr, s.settings.gadgets).map((g) => g.id));
  const gadgets = s.settings.gadgets.map((g) => (members.has(g.id) ? { ...strip(g), ...(g.home ?? {}) } : g));
  const home = gr.home ?? { x: 400, y: 48 };
  const gadgetGroups = groups.map((x) => (x.id === id ? { ...stripGroup(x), x: home.x, y: home.y } : x));
  s.setSettings({ gadgets, gadgetGroups });
}

/** Board window: send one gadget back to the Fly view, where it was. */
export function gadgetBackToFly(id: string) {
  const s = useApp.getState();
  const g = s.settings.gadgets.find((x) => x.id === id);
  if (!g || !g.board) return;
  const home = g.home ?? { x: 400, y: 48 };
  s.setSettings({
    gadgets: s.settings.gadgets.map((x) => (x.id === id ? { ...strip(x), x: home.x, y: home.y } : x)),
    gadgetGroups: leaveGroups([id], s.settings.gadgetGroups ?? []),
  });
}

// ------------------------------------------------------------ cockpits

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** A cockpit's gadgets, as stored: no board or home, fresh ids when loaded. */
const strip = (g: GadgetCfg): GadgetCfg => {
  const { board: _b, home: _h, ...rest } = g;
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
    w: Math.round(size.width / f),
    h: Math.round(size.height / f),
    gadgets: s.settings.gadgets.filter((g) => g.board === BOARD_ID).map(strip),
    groups: (s.settings.gadgetGroups ?? []).filter((g) => g.board === BOARD_ID).map(stripGroup),
  };
  const others = s.settings.cockpits.filter((x) => x.id !== id);
  s.setSettings({ cockpits: [...others, c], activeCockpit: id });
  s.toast("ok", i18n.t("gadget.cockpitSaved", { name: c.name }));
}

/** Open a saved cockpit on the board, replacing what's there (popped-out gadgets go home). */
export async function openCockpit(id: string) {
  const s = useApp.getState();
  const c = s.settings.cockpits.find((x) => x.id === id);
  if (!c) return;
  const kept = s.settings.gadgets.flatMap((g) => (g.board !== BOARD_ID ? [g] : g.home ? [{ ...strip(g), ...g.home }] : []));
  // Groups popped out from the Fly view go back there; the board's own give way to the cockpit's.
  const home = (s.settings.gadgetGroups ?? []).flatMap((g) => (g.board === BOARD_ID && g.home ? [{ ...stripGroup(g), ...g.home }] : []));
  const ids = new Map<string, string>();
  const loaded = c.gadgets.map((g) => {
    const nid = newId();
    ids.set(g.id, nid);
    return { ...g, id: nid, board: BOARD_ID };
  });
  // The board's groups give way to the cockpit's, with their members' new ids.
  const groups = [...(s.settings.gadgetGroups ?? []).filter((g) => g.board !== BOARD_ID), ...home, ...loadGroups(c.groups, ids, BOARD_ID)];
  s.setSettings({ gadgets: [...kept, ...loaded], gadgetGroups: pruneGroups([...kept, ...loaded], groups), activeCockpit: id });
  if (BOARD) {
    const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setSize(new LogicalSize(c.w, c.h)).catch(() => {});
    return;
  }
  await ensureBoard(c.w, c.h);
}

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
  const doc = { type: "cockpit", version: 1, name: c.name, w: c.w, h: c.h, gadgets: c.gadgets.map(strip), ...(c.groups?.length ? { groups: c.groups.map(stripGroup) } : {}) };
  const safe = c.name.replace(/[^\w.-]+/g, "_") || "cockpit";
  await core.jsonSave(`${safe}.json`, JSON.stringify(doc, null, 2));
}

/** Read a cockpit file; returns its name, or throws on a file that isn't one. */
export async function importCockpit(): Promise<string | null> {
  const text = await core.jsonOpen();
  if (!text) return null;
  const d = JSON.parse(text);
  if (d?.type !== "cockpit" || !Array.isArray(d.gadgets)) throw new Error(i18n.t("gadget.notCockpit"));
  // Groups name their gadgets by the file's ids: keep them in step with the fresh ones.
  const ids = new Map<string, string>();
  const gadgets: GadgetCfg[] = d.gadgets
    .filter((g: GadgetCfg) => g && typeof g.kind === "string" && typeof g.field === "string")
    .filter((g: GadgetCfg) => g.kind !== "buttons" || Array.isArray(g.buttons))
    .map((g: GadgetCfg) => ({
      ...strip(g),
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
  const onBoard = s.settings.gadgets.filter((g) => g.board);
  const boardGroups = (s.settings.gadgetGroups ?? []).filter((g) => g.board);
  const cockpits = active ? s.settings.cockpits.map((c) => (c.id === active.id ? { ...c, gadgets: onBoard.map(strip), groups: boardGroups.map(stripGroup) } : c)) : s.settings.cockpits;
  let n = 0;
  const gadgets = s.settings.gadgets.flatMap((g) => {
    if (!g.board) return [g];
    if (!g.home && active) return [];
    const home = g.home ?? { x: Math.max(400, window.innerWidth - g.w - 120), y: 48 + 24 * n++ };
    return [{ ...strip(g), x: home.x, y: home.y }];
  });
  // The board's groups close with their cockpit; without one they come to the Fly view with their gadgets.
  // A group popped out from the Fly view goes back where it was.
  const groups = (s.settings.gadgetGroups ?? []).flatMap((g) => (!g.board ? [g] : g.home ? [{ ...stripGroup(g), ...g.home }] : active ? [] : [{ ...stripGroup(g), y: g.y + 48 }]));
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
    if (s.settings.gadgets.some((g) => g.board && g.board !== BOARD_ID)) closeBoardGadgets();
    if (!onBoard.length) return;
    const c = s.settings.cockpits.find((x) => x.id === s.settings.activeCockpit);
    const w = c?.w ?? Math.max(...onBoard.map((g) => g.x + g.w)) + PAD;
    const h = c?.h ?? Math.max(...onBoard.map((g) => g.y + g.h)) + PAD;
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
