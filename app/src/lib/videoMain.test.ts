import { beforeEach, describe, expect, it, vi } from "vitest";

const detect = vi.fn();
vi.mock("./core", () => ({ core: { videoDetect: (...a: unknown[]) => detect(...a) } }));

import { useApp } from "./store";
import { detectVideo, makeMain } from "./video";

const cam = (url: string) => ({ url, kind: "rtsp", name: url } as never);
const tiles = () => useApp.getState().settings.videoTiles.map((t) => t.url);

describe("three streams at once keep their own windows", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({
      videoAuto: true,
      videoAutoStart: true,
      videoUrl: "rtsp://a",
      videoTiles: [
        { url: "rtsp://b", x: 12, y: 12, w: 360 },
        { url: "rtsp://c", x: 12, y: 230, w: 360 },
      ],
      minimized: [],
      videoDismissed: [],
      videoMaxStreams: 3,
    } as never);
    useApp.setState({ videoSources: [] } as never);
  });

  it("repeated detection does not change the main stream or the tiles", async () => {
    detect.mockResolvedValue([cam("rtsp://a"), cam("rtsp://b"), cam("rtsp://c"), cam("rtsp://d")]);
    for (let i = 0; i < 5; i++) await detectVideo(true);
    expect(useApp.getState().settings.videoUrl).toBe("rtsp://a");
    expect(tiles()).toEqual(["rtsp://b", "rtsp://c"]);
  });

  it("making a tile the main stream swaps only the two streams involved", () => {
    makeMain("rtsp://b");
    expect(useApp.getState().settings.videoUrl).toBe("rtsp://b");
    expect(tiles()).toEqual(["rtsp://a", "rtsp://c"]);
  });
});

describe("a stream into an empty Fly panel keeps the stream limit", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.setState({ detached: [] } as never);
    // Panel stopped, three cards: the main window is full at three.
    useApp.getState().setSettings({
      videoAutoStart: false,
      videoUrl: "rtsp://a",
      videoTiles: [
        { url: "rtsp://b", x: 12, y: 12, w: 360 },
        { url: "rtsp://c", x: 12, y: 230, w: 360 },
        { url: "rtsp://d", x: 12, y: 430, w: 360 },
      ],
      minimized: [],
      videoMaxStreams: 3,
    } as never);
  });

  it("refuses a new stream (camera button, HUD menu, drawer Show) instead of going over", () => {
    expect(makeMain("rtsp://e")).toBe(false);
    expect(useApp.getState().settings.videoAutoStart).toBe(false);
    expect(useApp.getState().settings.videoUrl).toBe("rtsp://a");
    expect(useApp.getState().toasts.at(-1)?.text).toMatch(/3/);
  });

  it("still moves a card into the panel: the count stays the same", () => {
    expect(makeMain("rtsp://c")).toBe(true);
    expect(useApp.getState().settings.videoUrl).toBe("rtsp://c");
    expect(useApp.getState().settings.videoAutoStart).toBe(true);
    expect(tiles()).toEqual(["rtsp://b", "rtsp://d"]);
  });

  it("replaces the panel's stream when one plays there", () => {
    useApp.getState().setSettings({ videoAutoStart: true, videoTiles: [{ url: "rtsp://b", x: 12, y: 12, w: 360 }, { url: "rtsp://c", x: 12, y: 230, w: 360 }] } as never);
    expect(makeMain("rtsp://e")).toBe(true);
    expect(useApp.getState().settings.videoUrl).toBe("rtsp://e");
  });
});
