// Where a page window goes when something on its page opens another page.
//
// A popped-out Setup, Tools or Parameters page (lib/pageWindows.ts) is a
// window of its own. A link on that page to another page (Logs > Review, a
// Setup page's "open Setup > RTK", an autopilot check's parameter, Review's
// "Logs" back button) opens that page in the same window, not in the main
// one. The window shows it until the user goes back to the page the window
// was opened for.
//
// The pages' links are written for the main window (openSetup, openTools,
// set({ view: "params", paramFilter })). In a pop-out that UI state is
// forwarded to the main window (lib/windowBridge.ts); in a page window
// `keepInPageWindow` takes the page part of it first and shows it here.
// Anything else (the Fly or Plan view, a drawer) still goes to the main
// window.
import { create } from "zustand";
import { cancelCalibration, currentCal } from "./calCancel";
import type { MainUi } from "./popout";
import { parsePageKey, type PageRef } from "./pageWindows";
import { isSetupPage } from "./setupPages";

interface PageNavStore {
  /** The page shown, when it is not the one the window was opened for. */
  shown: PageRef | null;
  /** A parameter filter asked for with the Parameters page. */
  paramFilter: string | null;
  /** Bumped on every request, so asking for the same filter again applies it again. */
  seq: number;
}

export const usePageNav = create<PageNavStore>(() => ({ shown: null, paramFilter: null, seq: 0 }));

/** The page this window shows now. */
export const shownPage = (home: PageRef, shown: PageRef | null): PageRef => shown ?? home;

export const samePage = (a: PageRef, b: PageRef) => a.view === b.view && (a.view === "params" || a.view === "messages" || a.page === (b as typeof a).page);

/**
 * Leaving a Setup page while a calibration runs there would take away its
 * Cancel button and Esc: ask first, as leaving Setup in the main window does
 * (lib/calCancel.ts). False when the operator chose to stay.
 */
async function mayLeave(from: PageRef, to: PageRef): Promise<boolean> {
  if (from.view !== "setup" || samePage(from, to) || !currentCal()) return true;
  return cancelCalibration(true);
}

/** Go back to the page the window was opened for. */
export async function backHome(home: PageRef) {
  const { shown } = usePageNav.getState();
  if (shown && !(await mayLeave(shown, home))) return;
  usePageNav.setState({ shown: null, paramFilter: null });
}

interface Split {
  /** The page to show in this window, or null to leave it. */
  go: PageRef | null;
  /** A parameter filter to apply with it. */
  paramFilter: string | null;
  /** What is left for the main window, or null for nothing. */
  rest: MainUi | null;
}

/**
 * Split a forwarded UI change into the page part this page window shows
 * itself and the rest, which still goes to the main window. `current` is the
 * page shown now (for "go to Tools" with no page, and a filter or Setup page
 * on its own). `toolsPage` is the Tools page last asked for in this window.
 */
export function splitForPageWindow(msg: MainUi, current: PageRef, toolsPage: string | null): Split {
  const p = { ...(msg.patch ?? {}) };
  let go: PageRef | null = null;
  let paramFilter: string | null = null;
  if (msg.store === "tools") {
    if (typeof p.page === "string") {
      go = parsePageKey(`tools:${p.page}`);
      if (go) delete p.page;
    }
  } else if (msg.store === "app") {
    const view = p.view;
    const setupPage = isSetupPage(p.setupPage) ? p.setupPage : null;
    if (view === "setup" || (view === undefined && setupPage && current.view === "setup")) {
      const page = setupPage ?? (current.view === "setup" ? current.page : null);
      go = page ? { view: "setup", page } : null;
      if (go) {
        delete p.view;
        delete p.setupPage;
      }
    } else if (view === "tools") {
      const page = toolsPage ?? (current.view === "tools" ? current.page : null);
      go = page ? parsePageKey(`tools:${page}`) : null;
      if (go) delete p.view;
    } else if (view === "params" || (view === undefined && typeof p.paramFilter === "string" && current.view === "params")) {
      go = { view: "params" };
      delete p.view;
    }
    if (go?.view === "params" && typeof p.paramFilter === "string") {
      paramFilter = p.paramFilter;
      delete p.paramFilter;
    }
    // Going to another view drops the Setup page or filter that came with it: it is for that view.
    if (go && go.view !== "setup") delete p.setupPage;
    if (go && go.view !== "params") delete p.paramFilter;
  }
  const rest = Object.keys(p).length ? { store: msg.store, patch: p } : null;
  return { go, paramFilter, rest };
}

let toolsAsked: string | null = null;

/**
 * Page window: show the page part of `msg` here and return what is left for
 * the main window (null for nothing).
 */
export function keepInPageWindow(msg: MainUi, home: PageRef): MainUi | null {
  const s = usePageNav.getState();
  const current = shownPage(home, s.shown);
  const { go, paramFilter, rest } = splitForPageWindow(msg, current, toolsAsked);
  // openTools sets the Tools page, then the view: remember the page for the view that follows.
  if (msg.store === "tools" && go?.view === "tools") {
    toolsAsked = go.page;
    queueMicrotask(() => (toolsAsked = null));
  }
  if (go) {
    const to = go;
    void mayLeave(current, to).then((ok) => {
      if (!ok) return;
      const now = usePageNav.getState();
      usePageNav.setState({
        shown: samePage(to, home) ? null : to,
        paramFilter: paramFilter ?? (to.view === "params" ? now.paramFilter : null),
        seq: now.seq + 1,
      });
    });
  }
  return rest;
}
