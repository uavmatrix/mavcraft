import { beforeEach, describe, expect, it } from "vitest";
import { clampShare, roomFor, showBoth, showGraph, shownPanels, togglePanel, useReviewLayout } from "./reviewLayout";

const all = { view: "both", fields: true, map: true, messages: true } as const;

describe("review layout", () => {
  beforeEach(() => useReviewLayout.getState().reset());

  it("shows the graph or the map on its own, and brings the panels back as they were", () => {
    expect(shownPanels({ ...all, view: "graph" })).toEqual({ graph: true, fields: false, map: false, messages: false });
    expect(shownPanels({ ...all, view: "map" })).toEqual({ graph: false, fields: false, map: true, messages: false });
    const mine = { ...all, fields: false };
    expect(shownPanels({ ...mine, view: "graph", ...showBoth(mine) })).toEqual({ graph: true, fields: false, map: true, messages: true });
  });

  it("brings the map back for 'graph and map' when both side panels were off", () => {
    expect(showBoth({ map: false, messages: false }).map).toBe(true);
    // The messages beside the graph were a choice: the map stays off.
    expect(showBoth({ map: false, messages: true }).map).toBe(false);
  });

  it("toggles one panel from what is on the page", () => {
    expect(togglePanel(all, "map")).toEqual({ ...all, map: false });
    // From the graph on its own only the asked-for panel comes.
    expect(togglePanel({ ...all, view: "graph" }, "messages")).toEqual({ view: "both", fields: false, map: false, messages: true });
    // The map can't leave an empty page.
    expect(shownPanels({ ...all, ...togglePanel({ ...all, view: "map" }, "map") }).graph).toBe(true);
  });

  it("brings the graph back when something is to be seen in it", () => {
    useReviewLayout.getState().set({ view: "map" });
    showGraph();
    expect(useReviewLayout.getState().view).toBe("both");
    useReviewLayout.getState().set({ view: "graph" });
    showGraph();
    expect(useReviewLayout.getState().view).toBe("graph");
  });

  it("never lets a panel swallow the other", () => {
    expect(clampShare(-1)).toBeGreaterThan(0.1);
    expect(clampShare(2)).toBeLessThan(0.9);
  });
});

describe("where the map goes", () => {
  it("is up to the operator where there is room", () => {
    expect(roomFor(1300, 800)).toEqual({ narrow: false, forced: null });
    expect(roomFor(830, 330)).toEqual({ narrow: false, forced: null });
  });

  it("is under the graph on a narrow page, but beside it on a phone held sideways", () => {
    expect(roomFor(560, 900)).toEqual({ narrow: true, forced: "below" });
    // 780 x 360 less the bars: under the graph the curves had about 40 px.
    expect(roomFor(680, 322)).toEqual({ narrow: true, forced: "beside" });
  });
});
