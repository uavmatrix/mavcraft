import { beforeEach, describe, expect, it } from "vitest";
import { useMap3d } from "./map3d";
import { mapView, startDraft, useOffline } from "./offline";
import { useApp } from "./store";

describe("drawing an offline area", () => {
  beforeEach(() => {
    useOffline.setState({ draft: null });
    useMap3d.setState({ fly: false, plan: false });
    useApp.setState({ view: "fly", mapDetached: false, drawer: "map", drawerPinned: false });
  });

  it("shows the 2D map, where the area is drawn, and goes back to 3D after", () => {
    useMap3d.setState({ fly: true, plan: true });
    startDraft("A");
    expect(useMap3d.getState()).toMatchObject({ fly: false, plan: true });
    useOffline.getState().set({ draft: null });
    expect(useMap3d.getState()).toMatchObject({ fly: true, plan: true });
  });

  it("leaves a 2D map in 2D", () => {
    useApp.setState({ view: "plan" });
    startDraft("A");
    useOffline.getState().set({ draft: null });
    expect(useMap3d.getState()).toMatchObject({ fly: false, plan: false });
  });

  it("goes to a page with a map, the Plan page while the Fly map has its own window", () => {
    useApp.setState({ view: "setup" });
    startDraft("A");
    expect(useApp.getState().view).toBe("fly");
    useApp.setState({ mapDetached: true });
    startDraft("B");
    expect(useApp.getState().view).toBe("plan");
  });

  it("starts in the middle of the view", () => {
    mapView.bounds = { north: 61, south: 60, east: 11, west: 10 };
    startDraft("A");
    const b = useOffline.getState().draft!.bounds;
    expect([b.north, b.south, b.east, b.west].map((v) => Math.round(v * 10) / 10)).toEqual([60.8, 60.2, 10.8, 10.2]);
  });
});
