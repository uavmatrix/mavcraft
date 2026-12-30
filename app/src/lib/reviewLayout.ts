// How Log review is laid out: which panels show, how big each is, and full
// screen. Remembered between runs (full screen isn't).
import { create } from "zustand";
import { inTauri } from "./core";
import { POPOUT } from "./popout";
import { definePrefs } from "./prefs";

/** What the page shows: every panel that is switched on, or one on its own. */
export type ReviewView = "both" | "graph" | "map";

export interface ReviewLayout {
  view: ReviewView;
  /** Panels of the "both" view. */
  fields: boolean;
  map: boolean;
  messages: boolean;
  /** The map and messages sit under the graph instead of beside it. */
  below: boolean;
  /** Events drawn on the graph. */
  marks: boolean;
  /** Parameter changes drawn on the graph and the timeline. */
  paramMarks: boolean;
  /** Width of the field list, px. */
  fieldsW: number;
  /** The map and messages' share of the page, beside and under the graph. */
  side: number;
  sideBelow: number;
  /** The map's share of its side, the rest is messages. */
  mapPart: number;
  mapPartBelow: number;
}

export const useReviewLayout = definePrefs<ReviewLayout>("reviewLayout", {
  view: "both",
  fields: true,
  map: true,
  messages: true,
  below: false,
  marks: true,
  paramMarks: true,
  fieldsW: 230,
  side: 0.34,
  sideBelow: 0.4,
  mapPart: 0.6,
  mapPartBelow: 0.6,
});

export const FIELDS_MIN = 170;
export const FIELDS_MAX = 480;

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** A share of the page that leaves both sides usable. */
export const clampShare = (v: number) => clamp(v, 0.12, 0.88);

/** Narrower than this the page can't hold the field list, the graph and the map beside each other, px. */
const NARROW = 700;
/** Lower than this the graph would have no height left over a map, px. */
const FLAT = 420;

/** What a page of this size has room for: `forced` is where the map goes when there is no choice (a phone). */
export function roomFor(width: number, height: number): { narrow: boolean; forced: "below" | "beside" | null } {
  const narrow = width < NARROW;
  // A phone held sideways is narrow and low: beside the graph is the only place left.
  return { narrow, forced: !narrow ? null : height < FLAT ? "beside" : "below" };
}

export interface Shown {
  graph: boolean;
  fields: boolean;
  map: boolean;
  messages: boolean;
}

/** The panels on the page. */
export function shownPanels(l: Pick<ReviewLayout, "view" | "fields" | "map" | "messages">): Shown {
  if (l.view === "graph") return { graph: true, fields: false, map: false, messages: false };
  if (l.view === "map") return { graph: false, fields: false, map: true, messages: false };
  return { graph: true, fields: l.fields, map: l.map, messages: l.messages };
}

/** Show or hide one panel, keeping the others as they are on the page now. */
export function togglePanel(l: Pick<ReviewLayout, "view" | "fields" | "map" | "messages">, panel: "fields" | "map" | "messages"): Partial<ReviewLayout> {
  const now = shownPanels(l);
  // From the map on its own the graph comes back with it: the map panel can't be switched off there.
  if (l.view === "map" && panel === "map") return { view: "both", fields: false, map: false, messages: false };
  return { view: "both", fields: now.fields, map: now.map, messages: now.messages, [panel]: !now[panel] };
}

/** "Graph and map" picked: back to every panel as it was, with the map even if it had been switched off. */
export function showBoth(l: Pick<ReviewLayout, "map" | "messages">): Partial<ReviewLayout> {
  return { view: "both", map: l.map || !l.messages };
}

/** Something is to be seen in the graph: bring it back when only the map shows. */
export function showGraph() {
  const l = useReviewLayout.getState();
  if (l.view === "map") l.set(showBoth(l));
}

interface Full {
  /** Log review covers the whole window. */
  on: boolean;
}
export const useReviewFull = create<Full>(() => ({ on: false }));

/** This window was made full screen by Log review, so leaving puts it back. */
let madeFull = false;

/** Cover the whole screen with Log review, or go back. */
export async function setReviewFull(on: boolean) {
  if (useReviewFull.getState().on === on) return;
  useReviewFull.setState({ on });
  if (!inTauri) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const w = getCurrentWindow();
    // A pop-out shows the page alone already: only its window goes full screen.
    if (POPOUT) return await w.setFullscreen(on);
    if (on) {
      if (await w.isFullscreen()) return;
      madeFull = true;
      await w.setFullscreen(true);
      // Left again before the window got there.
      if (!useReviewFull.getState().on) {
        madeFull = false;
        await w.setFullscreen(false);
      }
    } else if (madeFull) {
      madeFull = false;
      await w.setFullscreen(false);
    }
  } catch {
    /* no full screen here (phones): the page still covers the window */
  }
}

/** A pop-out has its own keys for full screen (lib/windowKeys.ts): follow what its window does. */
export function followPopoutFull(): () => void {
  if (!POPOUT || !inTauri) return () => {};
  const look = async () => {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    useReviewFull.setState({ on: await getCurrentWindow().isFullscreen() });
  };
  const check = () => void look().catch(() => {});
  check();
  window.addEventListener("resize", check);
  return () => window.removeEventListener("resize", check);
}
