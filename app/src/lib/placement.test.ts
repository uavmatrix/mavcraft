import { describe, expect, it } from "vitest";
import { GAP, VERTICAL, anchorRect, belowCards, clampInto, clearArea, freeSpot, hits, leastCovering, liftAbove, nearestFree, solve, type Rect } from "./placement";

// A 1200 x 700 Fly view (log strip already taken off).
const view = { w: 1200, h: 700 };
const hud: Rect = { x: 10, y: 10, w: 380, h: 278 };
const tile = (x: number, y: number): Rect => ({ x, y, w: 360, h: 226.5 });

describe("hits", () => {
  it("sees overlap and too-close neighbours, but not ones exactly a gap apart", () => {
    expect(hits(hud, tile(10, 10))).toBe(true);
    expect(hits(hud, tile(10, 290), 8)).toBe(true); // 2 px apart
    expect(hits(hud, tile(10, 296), 8)).toBe(false); // exactly 8 px apart
    expect(hits(hud, tile(600, 10), 8)).toBe(false);
  });
});

describe("nearestFree", () => {
  it("keeps a spot that is already free", () => {
    expect(nearestFree(tile(600, 40), [hud], view)).toEqual(tile(600, 40));
  });
  it("puts a new video tile under the HUD instead of on top of it (the reported bug)", () => {
    const r = nearestFree(tile(10, 10), [hud], view, 8, VERTICAL);
    expect(r).toEqual(tile(10, 296));
    expect(hits(r, hud, 8)).toBe(false);
  });
  it("stacks a second tile under the first, then beside the HUD once the column is full", () => {
    const first = nearestFree(tile(10, 10), [hud], view, 8, VERTICAL);
    const second = nearestFree(tile(10, 10), [hud, first], view, 8, VERTICAL);
    // 296 + 226.5 + 8 + 226.5 > 700: no room below, so it goes beside.
    expect(second.y + second.h).toBeLessThanOrEqual(view.h);
    for (const o of [hud, first]) expect(hits(second, o, 8)).toBe(false);
    expect(second.x).toBe(hud.x + hud.w + 8);
  });
  it("keeps items inside the view", () => {
    const r = nearestFree(tile(1100, 650), [], view);
    expect(r.x + r.w).toBeLessThanOrEqual(view.w);
    expect(r.y + r.h).toBeLessThanOrEqual(view.h);
  });
  it("moves a card out from under an open drawer", () => {
    const drawer: Rect = { x: 860, y: 0, w: 340, h: 700 };
    const gadget: Rect = { x: 1000, y: 48, w: 150, h: 90 };
    const r = nearestFree(gadget, [drawer], view);
    expect(r).toEqual({ ...gadget, x: 860 - 8 - 150 });
  });
  it("lifts a bottom item over a neighbour rather than sliding it sideways", () => {
    const strip: Rect = { x: 10, y: 656, w: 520, h: 34 };
    const legend: Rect = { x: 10, y: 648, w: 300, h: 24 };
    const r = nearestFree(legend, [strip], view, 6, VERTICAL);
    expect(r).toEqual({ ...legend, y: 656 - 6 - 24 });
  });
  it("stays at its own spot when nothing is free", () => {
    const big: Rect = { x: 0, y: 0, w: 1200, h: 650 };
    expect(freeSpot({ x: 40, y: 40, w: 300, h: 100 }, [big], view)).toBeNull();
    expect(nearestFree({ x: 40, y: 40, w: 300, h: 100 }, [big], view)).toEqual({ x: 40, y: 40, w: 300, h: 100 });
  });
});

describe("solve", () => {
  it("lets earlier items keep their spot and moves later ones", () => {
    const out = solve(
      [
        { key: "tile", want: tile(10, 10), order: 30, bias: VERTICAL },
        { key: "hud", want: hud, order: 10 },
      ],
      [],
      view,
    );
    expect(out.hud).toEqual(hud);
    expect(hits(out.tile, out.hud, 8)).toBe(false);
  });
  it("moves the HUD under the minimized-view chips docked in its corner", () => {
    const chips = { key: "minimizedChips", want: { x: 60, y: 12, w: 220, h: 28 }, order: 5 };
    const out = solve([chips, { key: "hud", want: hud, order: 10, bias: VERTICAL }], [], view);
    expect(out.minimizedChips).toEqual(chips.want);
    expect(out.hud).toEqual({ ...hud, y: 12 + 28 + 8 });
  });
  it("returns items to their saved spot once the blocker is gone", () => {
    const items = [{ key: "hud", want: hud, order: 10 }];
    const leftDrawer = { key: "drawer:left", rect: { x: 0, y: 0, w: 340, h: 700 } };
    expect(solve(items, [leftDrawer], view).hud.x).toBe(348);
    expect(solve(items, [], view).hud).toEqual(hud);
  });
  it("moves only the items that opt in for transient blockers such as toasts", () => {
    const toast = { key: "toasts", rect: { x: 450, y: 650, w: 300, h: 40 }, transient: true };
    const bar = { key: "bar", want: { x: 500, y: 660, w: 200, h: 30 }, order: 90, bias: VERTICAL, dodgeTransient: true };
    const card = { key: "card", want: { x: 500, y: 600, w: 200, h: 60 }, order: 70 };
    const out = solve([bar, card], [toast], view);
    expect(out.card).toEqual(card.want);
    expect(hits(out.bar, toast.rect, 8)).toBe(false);
    expect(hits(out.bar, out.card, 8)).toBe(false);
  });
  it("keeps a card that finds no room out from under a drawer", () => {
    const drawer = { key: "drawer:left", rect: { x: 0, y: 0, w: 340, h: 400 } };
    const small = { w: 800, h: 400 };
    const out = solve(
      [
        { key: "hud", want: { ...hud, h: 380 }, order: 10 },
        { key: "tile", want: tile(10, 10), order: 30 },
      ],
      [drawer],
      small,
    );
    expect(out.hud.x).toBe(348);
    expect(hits(out.tile, drawer.rect)).toBe(false);
  });
  it("never overlaps anything after the window shrinks", () => {
    const items = [
      { key: "hud", want: hud, order: 10 },
      { key: "t1", want: tile(10, 296), order: 30 },
      { key: "t2", want: tile(398, 10), order: 31 },
      { key: "strip", want: { x: 10, y: 656, w: 520, h: 34 }, order: 50, bias: VERTICAL },
    ];
    const small = { w: 900, h: 600 };
    const out = solve(items, [{ key: "mapButtons", rect: { x: 860, y: 470, w: 30, h: 102 } }], small);
    const rects = Object.values(out);
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(small.w);
      expect(r.y + r.h).toBeLessThanOrEqual(small.h);
    }
    // Everything still fits, so nothing overlaps.
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) expect(hits(rects[i], rects[j])).toBe(false);
  });
});

describe("no room left", () => {
  // A crowded view: the Fly panel and cards fill it, so a card that turns up has no free spot.
  const small = { w: 760, h: 480 };
  const panel = { key: "mainPanel", want: { x: 10, y: 10, w: 380, h: 250 }, order: 10 };
  const cards = [
    { key: "tile:a", want: tile(398, 10), order: 30 },
    { key: "tile:b", want: tile(10, 250), order: 30 },
    { key: "tile:c", want: tile(398, 244), order: 30 },
  ];
  const area = (a: Rect, b: Rect) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

  it("doesn't pile new cards on one spot", () => {
    const extra = [
      { key: "tile:d", want: tile(10, 10), order: 30 },
      { key: "tile:e", want: tile(10, 10), order: 30 },
    ];
    const out = solve([panel, ...cards, ...extra], [], small);
    expect(out["tile:d"]).not.toEqual(out["tile:e"]);
  });

  it("doesn't hide one card exactly under another in a narrow view either", () => {
    const narrow = { w: 360, h: 400 };
    const three = ["a", "b", "c"].map((k) => ({ key: `tile:${k}`, want: tile(0, 0), order: 30 }));
    const out = solve(three, [], narrow);
    const rects = three.map((t) => out[t.key]);
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) expect(rects[i]).not.toEqual(rects[j]);
  });

  it("covers a card rather than the Fly panel", () => {
    const out = solve([panel, ...cards, { key: "tile:d", want: tile(10, 10), order: 30 }], [], small);
    const covered = area(out["tile:d"], out.mainPanel);
    const coveredCards = cards.reduce((n, c) => n + area(out["tile:d"], out[c.key]), 0);
    expect(covered).toBeLessThan(coveredCards);
    expect(covered).toBeLessThan(area(tile(10, 10), panel.want));
  });

  it("an item drawn under a card minds its own title bar, one drawn over it the card's", () => {
    // A small card in the middle; a wide item that can't miss it.
    const card = { rect: { x: 150, y: 60, w: 100, h: 60 }, weight: 1, layer: 650 };
    const want = { x: 0, y: 50, w: 400, h: 150 };
    const box = { w: 400, h: 200 };
    // Under the card (a gadget under a video tile): its own title bar stays out from under the card,
    // ending at the card's top edge, the nearest such spot to the wanted y.
    expect(leastCovering(want, [], [card], box, 8, undefined, { weight: 1, layer: 600 }).y).toBe(32);
    // Over it: the card is hidden either way, so it stays nearest its wanted spot.
    expect(leastCovering(want, [], [card], box, 8, undefined, { weight: 1, layer: 700 }).y).toBe(50);
  });

  it("still keeps out from under a drawer", () => {
    const drawer = { key: "drawer", rect: { x: 560, y: 0, w: 200, h: 480 } };
    const out = solve([panel, ...cards, { key: "tile:d", want: tile(10, 10), order: 30 }], [drawer], small);
    expect(hits(out["tile:d"], drawer.rect)).toBe(false);
  });
});

describe("anchors", () => {
  it("turns edge distances into a spot", () => {
    expect(anchorRect({ left: 10, bottom: 10 }, 500, 34, view)).toEqual({ x: 10, y: 656, w: 500, h: 34 });
    expect(anchorRect({ right: 64, bottom: 24 }, 148, 148, view)).toEqual({ x: 988, y: 528, w: 148, h: 148 });
    expect(anchorRect({ cx: true, bottom: 20 }, 200, 30, view).x).toBe(500);
  });
  it("clamps into the view", () => {
    expect(clampInto({ x: -5, y: 900, w: 100, h: 50 }, view)).toEqual({ x: 0, y: 650, w: 100, h: 50 });
  });
});

describe("belowCards", () => {
  // A 300 px banner centred in a 1000 px view spans x 350..650.
  it("stays at the top when nothing is in the way", () => {
    expect(belowCards([{ x: 0, y: 0, w: 200, h: 100 }], 1000, 800, 300, 30, 8)).toBe(8);
  });
  it("goes below a card it would cover, and below the next one under it", () => {
    const flight = { x: 400, y: 8, w: 320, h: 34 };
    expect(belowCards([flight], 1000, 800, 300, 30, 8)).toBe(50);
    const under = { x: 600, y: 52, w: 100, h: 40 };
    expect(belowCards([under, flight], 1000, 800, 300, 30, 8)).toBe(100);
  });
  it("ignores cards lower down", () => {
    expect(belowCards([{ x: 400, y: 300, w: 200, h: 100 }], 1000, 800, 300, 30, 8)).toBe(8);
  });

  it("stays at the top when there is no room below the cards", () => {
    const cards = [{ x: 400, y: 8, w: 200, h: 34 }, { x: 300, y: 50, w: 400, h: 302 }];
    expect(belowCards(cards, 1000, 360, 300, 30, 8)).toBe(8);
    expect(belowCards(cards, 1000, 800, 300, 30, 8)).toBe(360);
  });
});

describe("clearArea", () => {
  const view = { w: 1350, h: 680 };
  it("is the whole view with nothing over it", () => {
    expect(clearArea([], view, 560, 360)).toEqual({ x: 0, y: 0, w: 1350, h: 680 });
  });
  it("steps past a card in the top left corner and a strip along the bottom", () => {
    const map = { x: 10, y: 10, w: 380, h: 250 };
    const strip = { x: 10, y: 625, w: 512, h: 45 };
    const r = clearArea([map, strip], view, 560, 360);
    expect([map, strip].some((c) => hits(r, c))).toBe(false);
    // Beside the card, above the strip: still most of the view's height.
    expect(r).toEqual({ x: 398, y: 0, w: 952, h: 617 });
  });
  it("keeps clear of the corner buttons along the top", () => {
    const buttons = { x: 1130, y: 10, w: 210, h: 30 };
    const r = clearArea([buttons], view, 560, 360);
    expect(hits(r, buttons)).toBe(false);
    // Under them, full width: nearly as big as beside them, and not cut short on the right.
    expect(r).toEqual({ x: 0, y: 48, w: 1350, h: 632 });
  });
  it("gives up when the clear part would be too small to read", () => {
    const cards = [
      { x: 0, y: 0, w: 600, h: 680 },
      { x: 760, y: 0, w: 590, h: 680 },
    ];
    expect(clearArea(cards, view, 560, 360)).toEqual({ x: 0, y: 0, w: 1350, h: 680 });
  });
});

describe("liftAbove", () => {
  // The sub's mode bar along the bottom of a 900 px tall view.
  const bar = { x: 400, y: 840, w: 460, h: 34 };
  it("rises above a bar in its way", () => {
    // A 30 px pop-up centred over the bar, its bottom at 870.
    expect(liftAbove([bar], 560, 700, 30, 870)).toBe(870 - (840 - GAP));
  });
  it("stays put when nothing is in its way", () => {
    expect(liftAbove([bar], 50, 200, 30, 870)).toBe(0);
    expect(liftAbove([{ ...bar, y: 500 }], 560, 700, 30, 870)).toBe(0);
    expect(liftAbove([], 560, 700, 30, 870)).toBe(0);
  });
  it("rises past cards stacked above each other", () => {
    const above = { x: 500, y: 790, w: 100, h: 44 };
    expect(liftAbove([bar, above], 560, 700, 30, 870)).toBe(870 - (790 - GAP));
  });
  it("stays put rather than leave the top of the view", () => {
    expect(liftAbove([bar], 560, 700, 835, 870)).toBe(0);
  });
});
