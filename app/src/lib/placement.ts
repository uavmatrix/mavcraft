// One place decides where everything that floats over the Fly view goes: the
// HUD and video panels, extra video tiles, gadgets, the telemetry strip, the
// heading-line legend and the on-screen joystick.
//
// - Floating items register a wanted spot (their saved spot, or a corner
//   anchor) and their size. The solver places them in order, each at the
//   nearest spot inside the view that is clear of everything placed before it.
// - Blockers are things that never move: the open drawers, the map buttons,
//   the ADS-B panel, the update card. Transient blockers (toasts, the traffic
//   banner) only push items that opt in, such as the joystick bar.
// - A dragged item is shown where the pointer is; on release it settles in the
//   nearest free spot (settle), which is what gets saved. The solver itself is
//   a pure function of the wanted spots, so items return to their saved spot
//   once whatever pushed them away (a drawer, a smaller window) is gone.
import { createContext, useContext, useEffect, useLayoutEffect, useReducer, useRef, type CSSProperties, type RefObject } from "react";
import { create } from "zustand";

export type Rect = { x: number; y: number; w: number; h: number };
export type Bounds = { w: number; h: number };
/** Cost per pixel of moving along each axis. A high `wx` prefers moving up or down. */
export type Bias = { wx: number; wy: number };

/**
 * Who keeps their spot when two items want the same place (lower wins).
 * (minimizedChips is kept for callers; minimized views now sit in the left
 * navigation, outside the Fly view.) The panels come first, so cards added later (video tiles, gadgets) find room around them.
 * The joystick comes last and steps around every readout.
 */
export const ORDER = {
  minimizedChips: 5,
  mainPanel: 10,
  hudPanel: 20,
  fleetPanel: 25,
  videoTile: 30,
  teleStrip: 50,
  headingLegend: 55,
  weatherBar: 56,
  resumeCard: 58,
  flightCard: 60,
  gadget: 70,
  stickBar: 90,
  stickLeft: 91,
  stickRight: 92,
} as const;

/** Space kept between floating items. */
export const GAP = 8;
const EVEN: Bias = { wx: 1, wy: 1 };
/** Prefer stepping up or down past a neighbour over moving sideways. */
export const VERTICAL: Bias = { wx: 4, wy: 1 };

/** Do `a` and `b` overlap, or come closer than `gap`? Touching at exactly `gap` is fine. */
export function hits(a: Rect, b: Rect, gap = 0): boolean {
  return a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
}

/** `r` moved inside the bounds (top-left wins when it is bigger than they are). */
export function clampInto(r: Rect, b: Bounds): Rect {
  return {
    ...r,
    x: Math.max(0, Math.min(r.x, b.w - r.w)),
    y: Math.max(0, Math.min(r.y, b.h - r.h)),
  };
}

/**
 * The spot nearest to `want` (by `bias`-weighted distance) inside `bounds`
 * that is clear of every rect in `taken` by `gap`, or null when there is none.
 */
export function freeSpot(want: Rect, taken: Rect[], bounds: Bounds, gap = GAP, bias: Bias = EVEN): Rect | null {
  const start = clampInto(want, bounds);
  if (!taken.some((t) => hits(start, t, gap))) return start;
  const { w, h } = start;
  const xs = new Set([start.x, 0, bounds.w - w]);
  const ys = new Set([start.y, 0, bounds.h - h]);
  for (const t of taken) {
    xs.add(t.x + t.w + gap);
    xs.add(t.x - gap - w);
    ys.add(t.y + t.h + gap);
    ys.add(t.y - gap - h);
  }
  let best: Rect | null = null;
  let bestCost = Infinity;
  for (const x of xs) {
    if (x < 0 || x + w > bounds.w) continue;
    for (const y of ys) {
      if (y < 0 || y + h > bounds.h) continue;
      const c = { x, y, w, h };
      if (taken.some((t) => hits(c, t, gap))) continue;
      const cost = bias.wx * Math.abs(x - want.x) + bias.wy * Math.abs(y - want.y);
      if (cost < bestCost) {
        best = c;
        bestCost = cost;
      }
    }
  }
  return best;
}

/**
 * Like freeSpot, but when nothing is free (a small window) the item stays at
 * `want`, kept inside the view: where it belongs, rather than somewhere odd.
 */
export function nearestFree(want: Rect, taken: Rect[], bounds: Bounds, gap = GAP, bias: Bias = EVEN): Rect {
  return freeSpot(want, taken, bounds, gap, bias) ?? clampInto(want, bounds);
}

export interface Floating {
  key: string;
  want: Rect;
  /** Lower goes first, and keeps its spot when two items want the same place. */
  order: number;
  bias?: Bias;
  /** Also steps around transient blockers (toasts, banners). */
  dodgeTransient?: boolean;
}
export interface Blocker {
  key: string;
  rect: Rect;
  transient?: boolean;
}

/**
 * Place every item: in order, each at the nearest free spot. When the view is
 * too small for everything, an item that finds no room goes where it covers
 * the least of what is already placed (the panels count more than cards), still
 * clear of drawers and buttons if it can be. Before, it stayed at its own spot:
 * several new cards then piled up on one spot, over the Fly panel.
 */
export function solve(items: Floating[], blockers: Blocker[], bounds: Bounds, gap = GAP): Record<string, Rect> {
  const out: Record<string, Rect> = {};
  const solid = blockers.filter((b) => !b.transient).map((b) => b.rect);
  const all = blockers.map((b) => b.rect);
  const placed: Rect[] = [];
  const others: Covered[] = [];
  for (const it of [...items].sort((a, b) => a.order - b.order || (a.key < b.key ? -1 : 1))) {
    const fixed = it.dodgeTransient ? all : solid;
    // No room among the others: cover as little of them as can be, out from under the drawers and buttons.
    const me = { weight: it.order < ORDER.videoTile ? PANEL_WEIGHT : 1, layer: layerOf(it.order) };
    const r = freeSpot(it.want, [...fixed, ...placed], bounds, gap, it.bias) ?? leastCovering(it.want, fixed, others, bounds, gap, it.bias, me);
    out[it.key] = r;
    placed.push(r);
    others.push({ rect: r, ...me });
  }
  return out;
}

/**
 * Which items draw over which (their z-index classes): video tiles (z-650) and
 * the on-screen joystick (z-650) over gadgets (z-610), over the panels, the
 * telemetry strip and the flight and resume cards (z-600), over the heading
 * legend (z-500).
 */
function layerOf(order: number): number {
  if (order >= ORDER.stickBar) return 650;
  if (order >= ORDER.videoTile && order < ORDER.teleStrip) return 650;
  if (order === ORDER.gadget) return 610;
  if (order === ORDER.headingLegend || order === ORDER.weatherBar) return 500;
  return 600;
}

/** A placed item, for scoring a spot that overlaps it: how much it counts and what it draws over. */
export type Covered = { rect: Rect; weight: number; layer: number };

/** How much more covering a panel (the Fly panel, HUD, fleet) counts than covering a card. */
const PANEL_WEIGHT = 4;

/** A card's title bar, px: covering it hides the card's name and its buttons. */
const TITLE_H = 28;

/** The area `a` and `b` share. */
function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * For an item with no free spot: the spot clear of `fixed` (drawers, buttons)
 * that hides the least, the nearest to `want` among equals. Where it overlaps
 * an item drawn under it, that item is hidden (a panel counts more, a title bar
 * with its name and buttons as much as a panel); where the other is drawn over
 * it, it is this item that is hidden. Two cards that want the same spot no
 * longer land exactly on top of each other. When nothing is clear of `fixed`,
 * as nearestFree.
 */
export function leastCovering(
  want: Rect,
  fixed: Rect[],
  placed: Covered[],
  bounds: Bounds,
  gap = GAP,
  bias: Bias = EVEN,
  me: { weight: number; layer: number } = { weight: 1, layer: Infinity },
): Rect {
  const start = clampInto(want, bounds);
  const { w, h } = start;
  const xs = new Set([start.x, 0, bounds.w - w]);
  const ys = new Set([start.y, 0, bounds.h - h]);
  for (const t of [...fixed, ...placed.map((p) => p.rect)]) {
    xs.add(t.x + t.w + gap);
    xs.add(t.x - gap - w);
    ys.add(t.y + t.h + gap);
    ys.add(t.y - gap - h);
  }
  // Partly over a card: lined up with its edges, or just under its title bar, so it stays readable.
  for (const { rect: t } of placed) {
    xs.add(t.x);
    xs.add(t.x + t.w - w);
    ys.add(t.y);
    ys.add(t.y + t.h - h);
    ys.add(t.y + TITLE_H + gap);
    // Its own title bar just above the card, when it goes under.
    ys.add(t.y - Math.min(h, TITLE_H));
  }
  let best: Rect | null = null;
  let bestCover = Infinity;
  let bestCost = Infinity;
  for (const x of xs) {
    if (x < 0 || x + w > bounds.w) continue;
    for (const y of ys) {
      if (y < 0 || y + h > bounds.h) continue;
      const c = { x, y, w, h };
      if (fixed.some((t) => hits(c, t, gap))) continue;
      let cover = 0;
      for (const p of placed) {
        // Drawn over the other: it is hidden, else this one is. A title bar (name and buttons) counts as much as a panel.
        const [under, over, k] = me.layer >= p.layer ? [p.rect, c, p.weight] : [c, p.rect, me.weight];
        cover += overlapArea(over, under) * k + overlapArea(over, { ...under, h: Math.min(under.h, TITLE_H) }) * (PANEL_WEIGHT - 1);
      }
      const cost = bias.wx * Math.abs(x - want.x) + bias.wy * Math.abs(y - want.y);
      // Rounded, so a sliver less cover doesn't send the item across the view.
      const coverKey = Math.round(cover / 100);
      if (coverKey < bestCover || (coverKey === bestCover && cost < bestCost)) {
        best = c;
        bestCover = coverKey;
        bestCost = cost;
      }
    }
  }
  return best ?? nearestFree(want, fixed, bounds, gap, bias);
}

/**
 * The top of an item w × h centred across a view `viewW` wide, at `top` or
 * just below the cards it would cover there. For banners that don't push
 * cards aside but mustn't hide them either.
 */
export function belowCards(cards: Rect[], viewW: number, viewH: number, w: number, h: number, top: number): number {
  if (!viewW || !w) return top;
  const x = (viewW - w) / 2;
  const first = top;
  for (const r of [...cards].sort((a, b) => a.y - b.y)) {
    if (r.x < x + w && r.x + r.w > x && r.y < top + h && r.y + r.h > top) top = r.y + r.h + GAP;
  }
  // No room below them: stay at the top, over the cards, rather than leave
  // the view. A warning that can't be seen is worse than a covered card.
  return viewH && top + h > viewH ? first : top;
}

/**
 * How far a stack anchored to the bottom must rise to sit above the `cards`
 * in its way: the stack spans `x0`..`x1` across and is `h` tall, its bottom at
 * `bottom` (all in one coordinate system, y down). For pop-ups that must not
 * hide a fixed control bar along the bottom (the sub's mode bar). Returns 0
 * when nothing is in the way, and also when rising would leave the top of
 * `view`: a pop-up that can't be seen is worse than a covered card.
 */
export function liftAbove(cards: Rect[], x0: number, x1: number, h: number, bottom: number, viewTop = 0, gap = GAP): number {
  if (x1 <= x0 || h <= 0) return 0;
  let line = bottom;
  // The highest card in the way decides; one above another moves the stack again.
  for (const r of [...cards].sort((a, b) => b.y + b.h - (a.y + a.h))) {
    if (r.x < x1 && r.x + r.w > x0 && r.y < line && r.y + r.h > line - h) line = r.y - gap;
  }
  return line - h < viewTop ? 0 : bottom - line;
}

/** A spot given by distances from the view's edges, as CSS would. */
export type Anchor = {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
  /** centred across */ cx?: boolean;
};

export function anchorRect(a: Anchor, w: number, h: number, b: Bounds): Rect {
  const x = a.cx ? (b.w - w) / 2 : (a.left ?? (a.right !== undefined ? b.w - a.right - w : 0));
  const y = a.top ?? (a.bottom !== undefined ? b.h - a.bottom - h : 0);
  return { x, y, w, h };
}

// ------------------------------------------------------------ live state

type Item = Omit<Floating, "key">;
type ClientBox = {
  left: number;
  top: number;
  w: number;
  h: number;
  transient?: boolean;
};

interface PlacementState {
  /** The Fly view's top-left corner in window coordinates; null while it is not shown. */
  origin: { left: number; top: number } | null;
  bounds: Bounds;
  items: Record<string, Item>;
  blockers: Record<string, ClientBox>;
  placed: Record<string, Rect>;
}

export const usePlacement = create<PlacementState>(() => ({
  origin: null,
  bounds: { w: 0, h: 0 },
  items: {},
  blockers: {},
  placed: {},
}));

const same = (a: Rect | undefined, b: Rect | undefined) =>
  !!a && !!b && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5;

/** Blockers in Fly-view coordinates. */
export function blockersOf(s: PlacementState, skip?: string): Blocker[] {
  const o = s.origin;
  if (!o) return [];
  return Object.entries(s.blockers)
    .filter(([k]) => k !== skip)
    .map(([key, b]) => ({
      key,
      rect: { x: b.left - o.left, y: b.top - o.top, w: b.w, h: b.h },
      transient: b.transient,
    }));
}

function resolve(s: PlacementState): Record<string, Rect> {
  if (!s.origin || !s.bounds.w) return s.placed;
  const next = solve(
    Object.entries(s.items).map(([key, it]) => ({ key, ...it })),
    blockersOf(s),
    s.bounds,
  );
  // Keep unchanged rects identical, so their items don't re-render.
  let changed = Object.keys(next).length !== Object.keys(s.placed).length;
  for (const k of Object.keys(next)) {
    if (same(next[k], s.placed[k])) next[k] = s.placed[k];
    else changed = true;
  }
  return changed ? next : s.placed;
}

function update(patch: (s: PlacementState) => Partial<PlacementState> | null) {
  const s = usePlacement.getState();
  const p = patch(s);
  if (!p) return;
  const merged = { ...s, ...p };
  usePlacement.setState({ ...p, placed: resolve(merged) });
}

/**
 * Where `key` (a `w`×`h` item) should go if it moved to `want` now: the nearest
 * spot clear of the open drawers, map buttons and every other floating item.
 * Used when an item is dropped after a drag and to find room for a new one.
 * Returns `want` unchanged while the Fly view is not shown.
 */
export function settle(key: string, want: Rect, bias: Bias = EVEN): Rect {
  const s = usePlacement.getState();
  if (!s.origin || !s.bounds.w) return want;
  const others = Object.entries(s.placed)
    .filter(([k]) => k !== key)
    .map(([, r]) => r);
  const solid = blockersOf(s)
    .filter((b) => !b.transient)
    .map((b) => b.rect);
  return freeSpot(want, [...solid, ...others], s.bounds, GAP, bias) ?? nearestFree(want, solid, s.bounds, GAP, bias);
}

/** The Fly view's size, or null while it isn't shown. */
export const placementBounds = (): Bounds | null => {
  const s = usePlacement.getState();
  return s.origin && s.bounds.w ? s.bounds : null;
};

/**
 * False inside a panel (the small map inside the HUD panel, for one), where
 * the map's buttons and legend are not part of the Fly view's layout.
 */
export const PlacementScope = createContext(true);

/**
 * Calls `measure` after every render, on window resize, and when the element
 * (which may mount later than the component) resizes or ends an animation,
 * such as a drawer sliding in.
 */
function useRemeasure(ref: RefObject<HTMLElement | null>, measure: () => void) {
  const fn = useRef(measure);
  fn.current = measure;
  const watched = useRef<{ el: HTMLElement; stop: () => void } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (watched.current?.el !== el) {
      watched.current?.stop();
      watched.current = null;
      if (el) {
        const run = () => fn.current();
        const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(run) : null;
        ro?.observe(el);
        el.addEventListener("animationend", run);
        el.addEventListener("transitionend", run);
        watched.current = {
          el,
          stop: () => {
            ro?.disconnect();
            el.removeEventListener("animationend", run);
            el.removeEventListener("transitionend", run);
          },
        };
      }
    }
    fn.current();
  });
  useEffect(() => {
    const run = () => fn.current();
    window.addEventListener("resize", run);
    return () => {
      window.removeEventListener("resize", run);
      watched.current?.stop();
      watched.current = null;
    };
  }, []);
}

/** The Fly view root. `floor` is the height of the log strip along its bottom. */
export function usePlacementRoot(ref: RefObject<HTMLElement | null>, floor: number) {
  const floorRef = useRef(floor);
  floorRef.current = floor;
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const origin = { left: r.left, top: r.top };
    const bounds = {
      w: el.clientWidth,
      h: Math.max(0, el.clientHeight - floorRef.current),
    };
    update((s) =>
      s.origin &&
      Math.abs(s.origin.left - origin.left) < 0.5 &&
      Math.abs(s.origin.top - origin.top) < 0.5 &&
      Math.abs(s.bounds.w - bounds.w) < 0.5 &&
      Math.abs(s.bounds.h - bounds.h) < 0.5
        ? null
        : { origin, bounds },
    );
  };
  useRemeasure(ref, measure);
  useEffect(() => () => usePlacement.setState({ origin: null, placed: {} }), []);
}

/** Register `ref`'s element as something floating items keep clear of, while it shows. */
export function useBlocker(key: string, ref: RefObject<HTMLElement | null>, opts: { transient?: boolean } = {}) {
  const scoped = useContext(PlacementScope);
  const transient = !!opts.transient;
  const measure = () => {
    const el = ref.current;
    const r = scoped ? el?.getBoundingClientRect() : undefined;
    const box = r && r.width > 0 && r.height > 0 ? { left: r.left, top: r.top, w: r.width, h: r.height, transient } : null;
    update((s) => {
      const old = s.blockers[key];
      if (!box && !old) return null;
      if (box && old && old.transient === transient && same({ x: old.left, y: old.top, w: old.w, h: old.h }, { x: box.left, y: box.top, w: box.w, h: box.h }))
        return null;
      const blockers = { ...s.blockers };
      if (box) blockers[key] = box;
      else delete blockers[key];
      return { blockers };
    });
  };
  useRemeasure(ref, measure);
  useEffect(
    () => () =>
      update((s) => {
        if (!s.blockers[key]) return null;
        const blockers = { ...s.blockers };
        delete blockers[key];
        return { blockers };
      }),
    [key],
  );
}

export interface FloatOpts {
  /** The saved top-left spot, or null to use `anchor`. */
  at?: { x: number; y: number } | null;
  /** The default spot, from the view's edges. */
  anchor?: Anchor;
  /** Fixed size; otherwise the element is measured. */
  size?: { w: number; h?: number };
  order: number;
  bias?: Bias;
  dodgeTransient?: boolean;
  /** Not shown (or not in the Fly view): take no room. */
  off?: boolean;
}

/** CSS for an anchor, for items drawn outside the Fly view's layout. */
export function anchorCss(a: Anchor): CSSProperties {
  const { cx, ...edges } = a;
  return cx ? { ...edges, left: "50%", transform: "translateX(-50%)" } : edges;
}

/**
 * Register a floating item and get the spot to draw it at, in the Fly view's
 * coordinates (left/top). Until the solver has run it returns the wanted spot.
 * Returns null where there is no Fly view layout (another view, or inside a
 * panel): draw it at its saved spot or with anchorCss then.
 */
export function useFloating(key: string, ref: RefObject<HTMLElement | null>, o: FloatOpts): Rect | null {
  const scoped = useContext(PlacementScope);
  const managed = usePlacement((s) => !!s.origin);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const measured = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const bounds = usePlacement((s) => s.bounds);
  const placed = usePlacement((s) => s.placed[key]);
  const on = scoped && managed && !o.off;

  const w = o.size?.w ?? measured.current.w;
  const h = o.size?.h ?? measured.current.h;
  const want = o.at ? { x: o.at.x, y: o.at.y, w, h } : anchorRect(o.anchor ?? { left: 0, top: 0 }, w, h, bounds);

  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const next = { w: el.offsetWidth, h: el.offsetHeight };
    if (Math.abs(next.w - measured.current.w) > 0.5 || Math.abs(next.h - measured.current.h) > 0.5) {
      measured.current = next;
      rerender();
    }
  };
  useRemeasure(ref, measure);

  const ready = on && w > 0 && h > 0;
  const bias = o.bias ?? EVEN;
  useLayoutEffect(() => {
    update((s) => {
      const old = s.items[key];
      if (!ready) {
        if (!old) return null;
        const items = { ...s.items };
        delete items[key];
        return { items };
      }
      if (
        old &&
        same(old.want, want) &&
        old.order === o.order &&
        old.bias?.wx === bias.wx &&
        old.bias?.wy === bias.wy &&
        !!old.dodgeTransient === !!o.dodgeTransient
      )
        return null;
      return {
        items: {
          ...s.items,
          [key]: {
            want,
            order: o.order,
            bias,
            dodgeTransient: o.dodgeTransient,
          },
        },
      };
    });
  });
  useEffect(
    () => () =>
      update((s) => {
        if (!s.items[key]) return null;
        const items = { ...s.items };
        delete items[key];
        return { items };
      }),
    [key],
  );
  if (!scoped || !managed || !bounds.w) return null;
  return ready && placed ? placed : clampInto(want, bounds);
}

/**
 * The part of the view to draw a big instrument in (the HUD as the main
 * view), clear of the floating cards and blockers in `taken`. Of all the
 * rectangles between their edges, those where a `dw` × `dh` design scales up
 * nearly the most (within 10 %) qualify, and the largest of them wins: a
 * little scale is worth giving up for a view that isn't cut short beside a
 * row of buttons. When nothing clear is at least `minShare` of the whole
 * view's scale (too many cards), the whole view: an instrument drawn too
 * small to read is worse than one partly covered.
 */
export function clearArea(taken: Rect[], b: Bounds, dw: number, dh: number, minShare = 0.5, gap = GAP): Rect {
  const whole = { x: 0, y: 0, w: b.w, h: b.h };
  const inside = taken.filter((r) => r.w > 0 && r.h > 0 && r.x < b.w && r.y < b.h && r.x + r.w > 0 && r.y + r.h > 0);
  if (!inside.length || !b.w || !b.h) return whole;
  const scale = (r: Rect) => Math.min(r.w / dw, r.h / dh);
  const lefts = [0, ...inside.map((r) => r.x + r.w + gap)].filter((v) => v < b.w);
  const rights = [b.w, ...inside.map((r) => r.x - gap)].filter((v) => v > 0);
  const tops = [0, ...inside.map((r) => r.y + r.h + gap)].filter((v) => v < b.h);
  const bottoms = [b.h, ...inside.map((r) => r.y - gap)].filter((v) => v > 0);
  const clear: { r: Rect; s: number }[] = [];
  for (const x0 of lefts)
    for (const x1 of rights) {
      if (x1 <= x0) continue;
      for (const y0 of tops)
        for (const y1 of bottoms) {
          if (y1 <= y0) continue;
          const r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
          if (!inside.some((t) => hits(r, t))) clear.push({ r, s: scale(r) });
        }
    }
  // A loop, not Math.max(...): with many cards there can be more candidates than a call takes arguments.
  let top = 0;
  for (const c of clear) if (c.s > top) top = c.s;
  if (!clear.length || top < minShare * scale(whole)) return whole;
  let best = clear[0].r;
  let area = -1;
  for (const c of clear)
    if (c.s >= top * 0.9 && c.r.w * c.r.h > area) {
      best = c.r;
      area = c.r.w * c.r.h;
    }
  return best;
}
