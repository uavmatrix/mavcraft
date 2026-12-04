// The gadget board: gadgets popped out of the Fly view into their own window
// (for a second monitor). More gadgets can be added there. Closing the window
// returns every gadget on it to the Fly view.
import i18n from "../i18n";
import { useApp, type GadgetCfg } from "./store";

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

/** Move a gadget to the board window, opening it at the gadget's size if needed. */
export async function popOutGadget(id: string) {
  const s = useApp.getState();
  const g = s.settings.gadgets.find((x) => x.id === id);
  if (!g) return;
  const existing = await boardWindow();
  const onBoard = s.settings.gadgets.filter((x) => x.board === BOARD_ID);
  // A new board holds just this gadget; an open one gets it below the others.
  const y = existing ? Math.max(BAR, ...onBoard.map((x) => x.y + x.h + PAD)) : BAR;
  const moved: GadgetCfg = { ...g, board: BOARD_ID, home: { x: g.x, y: g.y }, x: PAD, y };
  s.setSettings({ gadgets: s.settings.gadgets.map((x) => (x.id === id ? moved : x)) });
  if (existing) {
    await existing.setFocus();
    return;
  }
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const pos = s.settings.gadgetBoardPos;
  const w = new WebviewWindow(LABEL, {
    url: `index.html#gadgets=${BOARD_ID}`,
    title: i18n.t("gadget.board"),
    width: g.w + PAD * 2,
    height: g.h + BAR + PAD,
    minWidth: 160,
    minHeight: 120,
    ...(pos ? { x: pos.x, y: pos.y } : {}),
  });
  watching = true;
  void w.once("tauri://destroyed", () => {
    watching = false;
    returnGadgets();
  });
  void w.once("tauri://error", (e) => {
    watching = false;
    returnGadgets();
    useApp.getState().toast("error", String(e.payload));
  });
}

/** Bring every board gadget back to the Fly view, where it was before. */
function returnGadgets() {
  const s = useApp.getState();
  let n = 0;
  const gadgets = s.settings.gadgets.map((g) => {
    if (!g.board) return g;
    // Gadgets made on the board have no home: stack them near the top right.
    const home = g.home ?? { x: Math.max(400, window.innerWidth - g.w - 120), y: 48 + 24 * n++ };
    return { ...g, board: undefined, home: undefined, x: home.x, y: home.y };
  });
  s.setSettings({ gadgets });
}

/** Main window: return the gadgets when the board closes. Also tidies up after a crash. */
export async function watchBoard() {
  if (BOARD || watching) return;
  const existing = await boardWindow().catch(() => null);
  if (!existing) {
    // No board open (e.g. the app was closed with it open): nothing may stay hidden.
    if (useApp.getState().settings.gadgets.some((g) => g.board)) returnGadgets();
    return;
  }
  watching = true;
  void existing.once("tauri://destroyed", () => {
    watching = false;
    returnGadgets();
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
