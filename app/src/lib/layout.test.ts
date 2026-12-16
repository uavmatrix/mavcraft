import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, inTauri: false }));

import { parseLayout } from "./layout";
import { videoWindowLabel, videoWindowUrl } from "./video";

describe("saved layout", () => {
  it("keeps known values and drops the rest", () => {
    const raw = JSON.stringify({
      view: "plan",
      drawer: "video",
      drawerPinned: true,
      setupPage: "radio",
      toolsPage: "logs",
      videoWindows: ["rtsp://10.0.0.2/cam", "rtsp://10.0.0.2/cam", 5, ""],
      hudWindow: true,
      mapWindow: true,
    });
    expect(parseLayout(raw)).toEqual({
      view: "plan",
      drawer: "video",
      drawerPinned: true,
      setupPage: "radio",
      toolsPage: "logs",
      videoWindows: ["rtsp://10.0.0.2/cam"],
      hudWindow: true,
      mapWindow: true,
    });
  });

  it("keeps the pages open in their own windows, once each, and drops unknown ones", () => {
    const raw = JSON.stringify({ pageWindows: ["setup:tuning", "tools:inspector", "params", "setup:tuning", "tools:nope", "setup:nope", "fly", 3] });
    expect(parseLayout(raw)).toEqual({ pageWindows: ["setup:tuning", "tools:inspector", "params"] });
  });

  it("drops a map window flag that isn't true or false", () => {
    expect(parseLayout(JSON.stringify({ mapWindow: "yes" }))).toEqual({});
    expect(parseLayout(JSON.stringify({ mapWindow: false }))).toEqual({ mapWindow: false });
  });

  it("ignores unknown views, drawers and pages", () => {
    expect(parseLayout(JSON.stringify({ view: "nope", drawer: "nope", toolsPage: "nope", drawerPinned: "yes" }))).toEqual({});
  });

  it("keeps a closed drawer", () => {
    expect(parseLayout(JSON.stringify({ drawer: null }))).toEqual({ drawer: null });
  });

  it("keeps an open drawer on each side", () => {
    expect(parseLayout(JSON.stringify({ drawer: "map", appDrawer: "logs", appDrawerPinned: true }))).toEqual({ drawer: "map", appDrawer: "logs", appDrawerPinned: true });
  });

  it("only takes each side's own drawers", () => {
    expect(parseLayout(JSON.stringify({ drawer: "app", appDrawer: "vehicle" }))).toEqual({});
  });

  it("moves an app drawer saved on the right to the left rail", () => {
    expect(parseLayout(JSON.stringify({ drawer: "logs", drawerPinned: true }))).toEqual({ drawer: null, drawerPinned: false, appDrawer: "logs", appDrawerPinned: true });
  });

  it("keeps Connections on the right", () => {
    expect(parseLayout(JSON.stringify({ drawer: "link", drawerPinned: true }))).toEqual({ drawer: "link", drawerPinned: true });
  });

  it("moves Connections saved on the left to the right", () => {
    expect(parseLayout(JSON.stringify({ drawer: null, appDrawer: "link", appDrawerPinned: true }))).toEqual({ drawer: "link", appDrawer: null, appDrawerPinned: false, drawerPinned: true });
    expect(parseLayout(JSON.stringify({ drawer: "map", appDrawer: "link" }))).toEqual({ drawer: "map", appDrawer: null, appDrawerPinned: false });
  });

  it("survives a missing or broken save", () => {
    expect(parseLayout(null)).toEqual({});
    expect(parseLayout("{not json")).toEqual({});
    expect(parseLayout("42")).toEqual({});
  });
});

describe("stream window labels", () => {
  it("are stable and give the stream back", () => {
    const url = "rtsp://user@192.168.1.10:8554/live?ch=1&é";
    const label = videoWindowLabel(url);
    expect(label).toMatch(/^video-[0-9a-f]+$/);
    expect(videoWindowLabel(url)).toBe(label);
    expect(videoWindowUrl(label)).toBe(url);
  });

  it("are not confused with other windows", () => {
    expect(videoWindowUrl("main")).toBeNull();
    expect(videoWindowUrl("hud-1")).toBeNull();
    expect(videoWindowUrl("video-abc")).toBeNull();
    expect(videoWindowUrl("video-mf1f3-1")).toBeNull();
  });
});
