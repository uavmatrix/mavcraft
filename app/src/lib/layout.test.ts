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
    });
    expect(parseLayout(raw)).toEqual({
      view: "plan",
      drawer: "video",
      drawerPinned: true,
      setupPage: "radio",
      toolsPage: "logs",
      videoWindows: ["rtsp://10.0.0.2/cam"],
      hudWindow: true,
    });
  });

  it("ignores unknown views, drawers and pages", () => {
    expect(parseLayout(JSON.stringify({ view: "nope", drawer: "nope", toolsPage: "nope", drawerPinned: "yes" }))).toEqual({});
  });

  it("keeps a closed drawer", () => {
    expect(parseLayout(JSON.stringify({ drawer: null }))).toEqual({ drawer: null });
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
