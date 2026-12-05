import { beforeEach, describe, expect, it, vi } from "vitest";

const detect = vi.fn();
vi.mock("./core", () => ({ core: { videoDetect: (...a: unknown[]) => detect(...a) } }));

import { useApp } from "./store";
import { detectVideo, offeredCamera, removeVideoTile } from "./video";

const cam = (url: string) => ({ url, kind: "rtsp", name: url } as never);

describe("new cameras while a stream plays", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({ videoAuto: true, videoAutoStart: true, videoUrl: "rtsp://main", videoTiles: [], videoDismissed: [] } as never);
    useApp.setState({ videoSources: [], videoDismissed: [] } as never);
  });

  it("shows a newly found camera as a tile without a prompt", async () => {
    detect.mockResolvedValue([cam("rtsp://main"), cam("rtsp://second")]);
    await detectVideo(false);
    expect(useApp.getState().settings.videoTiles.map((t) => t.url)).toEqual(["rtsp://second"]);
    expect(offeredCamera()).toBeNull();
  });

  it("offers a closed camera again instead of re-showing it", async () => {
    detect.mockResolvedValue([cam("rtsp://main"), cam("rtsp://second")]);
    await detectVideo(false);
    removeVideoTile("rtsp://second");
    await detectVideo(false);
    expect(useApp.getState().settings.videoTiles).toEqual([]);
    expect(offeredCamera()).toBe("rtsp://second");
  });

  it("does not auto-show when auto-detect is off", async () => {
    useApp.getState().setSettings({ videoAuto: false } as never);
    detect.mockResolvedValue([cam("rtsp://main"), cam("rtsp://second")]);
    await detectVideo(false);
    expect(useApp.getState().settings.videoTiles).toEqual([]);
  });

  it("respects the stream limit", async () => {
    useApp.getState().setSettings({ videoTiles: [{ url: "rtsp://t1", x: 0, y: 0, w: 360 }, { url: "rtsp://t2", x: 0, y: 0, w: 360 }] } as never);
    detect.mockResolvedValue([cam("rtsp://main"), cam("rtsp://t1"), cam("rtsp://t2"), cam("rtsp://third")]);
    await detectVideo(false);
    expect(useApp.getState().settings.videoTiles.map((t) => t.url)).toEqual(["rtsp://t1", "rtsp://t2"]);
  });
});

describe("settings saved from another window", () => {
  it("a stale window does not bring back a closed tile", () => {
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) });
    const tile = { url: "rtsp://second", x: 12, y: 12, w: 360 };
    // This window still has the tile in memory; the other window has closed it and saved.
    useApp.setState({ settings: { ...useApp.getState().settings, videoTiles: [tile] } } as never);
    mem.set("mavcraft.settings", JSON.stringify({ ...useApp.getState().settings, videoTiles: [] }));
    useApp.getState().setSettings({ mainView: "video" } as never);
    expect(useApp.getState().settings.videoTiles).toEqual([]);
    expect(JSON.parse(mem.get("mavcraft.settings")!).mainView).toBe("video");
  });
});

describe("found cameras survive Stop", () => {
  it("still offers a found camera after the main stream is stopped", async () => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({ videoAuto: true, videoAutoStart: false, videoUrl: "rtsp://a", videoTiles: [], videoDismissed: [] } as never);
    useApp.setState({ videoSources: [] } as never);
    detect.mockResolvedValue([cam("rtsp://a"), cam("rtsp://b")]);
    await detectVideo(false);
    expect(offeredCamera()).toBe("rtsp://a");
  });
});
