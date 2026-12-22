// When a Fly view is minimized it slides into its chip in the left navigation,
// and the first few times a note beside the chip says where it went. Only a
// person's Minimize does this: views that start hidden, or that a reconnecting
// camera restores hidden, just show their chip.
import { create } from "zustand";
import { definePrefs } from "./prefs";

/** How many times the note shows before the slide alone is enough. */
export const HINT_TIMES = 3;
/** The note goes by itself after this long. */
export const HINT_MS = 8000;

/** The slide from the view's place into its chip. */
export const SLIDE_MS = 320;

export type Box = { x: number; y: number; w: number; h: number };

/** How many times the note has been shown (HINT_TIMES after "Got it"). */
export const useHintSeen = definePrefs("hiddenHint", { seen: 0 });

type Hint = {
  /** The view on its way to (or just arrived in) the navigation; null when idle. */
  id: string | null;
  /** Where it was on screen. */
  from: Box | null;
  /** The note shows for this view. */
  note: boolean;
  /** Counts up, so minimizing the same view again starts over. */
  n: number;
  /** When it was minimized (performance.now): coming back to Fly later doesn't slide again. */
  at: number;
};

export const useHiddenHint = create<Hint>(() => ({ id: null, from: null, note: false, n: 0, at: 0 }));
let timer: ReturnType<typeof setTimeout> | undefined;

/** The view's place on screen, or null when it isn't drawn. */
function boxOf(id: string): Box | null {
  if (typeof document === "undefined") return null;
  const el = [...document.querySelectorAll<HTMLElement>("[data-fly-view]")].find((e) => e.dataset.flyView === id);
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
}

/** Call before the view is hidden. A view that isn't on screen has nothing to point out. */
export function startHiddenHint(id: string, from: Box | null = boxOf(id)) {
  if (!from) return;
  const { seen, set } = useHintSeen.getState();
  const note = seen < HINT_TIMES;
  if (note) set({ seen: seen + 1 });
  useHiddenHint.setState((s) => ({ id, from, note, n: s.n + 1, at: performance.now() }));
  clearTimeout(timer);
  timer = setTimeout(() => endHiddenHint(), note ? HINT_MS : SLIDE_MS + 1000);
}

/** The view is back (or, with no id, its time ran out or the window changed size). */
export function endHiddenHint(id?: string) {
  const s = useHiddenHint.getState();
  if (s.id !== null && (id === undefined || s.id === id)) useHiddenHint.setState({ id: null, from: null, note: false });
}

/** "Got it": never show the note again. */
export function dismissHiddenHint() {
  useHintSeen.getState().set({ seen: HINT_TIMES });
  endHiddenHint();
}
