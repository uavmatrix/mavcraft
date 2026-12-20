import { beforeEach, describe, expect, it, vi } from "vitest";

const detect = vi.fn();
vi.mock("./core", () => ({ core: { videoDetect: (...a: unknown[]) => detect(...a) } }));
const opened = vi.fn();
/** Windows already open, by label: what `getByLabel` finds. */
const openWindows = new Map<string, { setFocus: () => Promise<void>; once: (e: string, f: () => void) => Promise<() => void> }>();
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = async (label: string) => openWindows.get(label) ?? null;
    constructor(label: string, opts: unknown) {
      opened(label, opts);
    }
    once = async () => () => {};
  },
}));

import { useApp } from "./store";
import { detachMainPanel, detachVideo, detectVideo, mainPanelOut, videoWindowLabel, offeredCamera, setVideoWindowHud, showVideoUnderHud, videoWindowHasHud, openSenderWindow, removeVideoTile, senderOf, senderUrl, sourceName } from "./video";
import { windowTitle } from "./windowTitle";
import { hudBeat } from "./hudGuard";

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
    useApp.getState().setSettings({ videoMaxStreams: 3, videoTiles: [{ url: "rtsp://t1", x: 0, y: 0, w: 360 }, { url: "rtsp://t2", x: 0, y: 0, w: 360 }] } as never);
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

describe("one sender per view", () => {
  it("builds and reads a sender URL", () => {
    const u = senderUrl("udp://0.0.0.0:5600", "192.168.196.81");
    expect(u).toBe("udp://0.0.0.0:5600?from=192.168.196.81");
    expect(senderOf(u)).toEqual({ sender: "192.168.196.81", port: 5600 });
    expect(senderUrl("udp://0.0.0.0:5600?from=1.2.3.4", "10.0.0.2:40000")).toBe("udp://0.0.0.0:5600?from=10.0.0.2:40000");
    expect(senderOf("udp://0.0.0.0:5600")).toBeNull();
    expect(senderOf("rtsp://10.0.0.5:8554/cam?from=x")).toBeNull();
  });

  it("names a sender URL by sender and port", () => {
    expect(sourceName("udp://0.0.0.0:5601?from=172.24.207.146")).toEqual({ text: "172.24.207.146 · port 5601", named: true });
  });

  it("moves the port's view on to another sender when the one it shows gets a window", async () => {
    const url = "udp://0.0.0.0:5600";
    useApp.setState({ videoSenders: { [url]: { port: 5600, shown: "10.0.0.1", sources: ["10.0.0.1", "10.0.0.2"] } } } as never);
    openSenderWindow(url, "10.0.0.1");
    expect(useApp.getState().settings.videoSource[url]).toBe("10.0.0.2");
    await vi.waitFor(() => expect(opened).toHaveBeenCalled());
    const [, opts] = opened.mock.calls[0] as [string, { url: string; title: string }];
    expect(opts.url).toBe(`index.html#video=${encodeURIComponent("udp://0.0.0.0:5600?from=10.0.0.1")}`);
    expect(opts.title).toBe(windowTitle("10.0.0.1 · port 5600"));
  });
});

describe("Show from the HUD panel", () => {
  const start = async (over: string, extra: object = {}) => {
    useApp.getState().setSettings({ videoAutoStart: false, videoUrl: "rtsp://main", videoTiles: [], hudOverVideo: over } as never);
    useApp.setState({ hudDetached: false, ...extra } as never);
    await showVideoUnderHud("rtsp://main");
    return useApp.getState();
  };

  it("puts the HUD over the video when the overlay was off", async () => {
    const s = await start("off");
    expect(s.settings.videoAutoStart).toBe(true);
    expect(s.settings.hudOverVideo).toBe("full");
  });

  it("keeps a minimal overlay as it is", async () => {
    expect((await start("minimal")).settings.hudOverVideo).toBe("minimal");
  });

  it("leaves the overlay off while the HUD has its own window", async () => {
    expect((await start("off", { hudDetached: true })).settings.hudOverVideo).toBe("off");
  });

  it("does not touch the overlay when switching a playing stream", async () => {
    useApp.getState().setSettings({ videoAutoStart: true, videoUrl: "rtsp://main", videoTiles: [], hudOverVideo: "off" } as never);
    useApp.setState({ hudDetached: false } as never);
    await showVideoUnderHud("rtsp://other");
    expect(useApp.getState().settings.hudOverVideo).toBe("off");
    expect(useApp.getState().settings.videoUrl).toBe("rtsp://other");
  });
});

describe("popping out the Fly panel", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({ videoAutoStart: true, videoUrl: "rtsp://main", videoWindowHud: false, videoWindowHudFor: {} } as never);
    useApp.setState({ detached: [] } as never);
  });

  it("opens the video with the HUD over it when the panel shows the HUD", async () => {
    useApp.getState().setSettings({ hudOverVideo: "full" });
    await detachMainPanel();
    const s = useApp.getState();
    expect(s.detached).toContain("rtsp://main");
    expect(videoWindowHasHud("rtsp://main")).toBe(true);
    // The panel stays until the window has its HUD on screen, then steps aside: its window shows the same thing.
    expect(mainPanelOut(s)).toBe(false);
    hudBeat(videoWindowLabel("rtsp://main"));
    expect(mainPanelOut(useApp.getState())).toBe(true);
  });

  it("takes the HUD along even when the panel shows it in a panel of its own", async () => {
    useApp.getState().setSettings({ hudOverVideo: "off" });
    await detachMainPanel();
    expect(videoWindowHasHud("rtsp://main")).toBe(true);
    hudBeat(videoWindowLabel("rtsp://main"));
    expect(mainPanelOut(useApp.getState())).toBe(true);
  });

  it("video only leaves the HUD in the main view", async () => {
    await detachVideo("rtsp://main", false);
    expect(useApp.getState().detached).toContain("rtsp://main");
    expect(mainPanelOut(useApp.getState())).toBe(false);
  });

  it("a window opened without a choice keeps the look it opened with", async () => {
    await detachVideo("rtsp://tile", undefined);
    expect(useApp.getState().settings.videoWindowHudFor["rtsp://tile"]).toBe(false);
    useApp.getState().setSettings({ hudOverVideo: "full" });
    await detachMainPanel();
    // The panel's pop-out doesn't change the other window, nor the default for new ones.
    expect(videoWindowHasHud("rtsp://tile")).toBe(false);
    expect(useApp.getState().settings.videoWindowHud).toBe(false);
  });

  it("takes back a stream window that is still open after this page was loaded again", async () => {
    const listeners = new Map<string, () => void>();
    const label = videoWindowLabel("rtsp://kept");
    openWindows.set(label, {
      setFocus: async () => {},
      once: async (e, f) => {
        listeners.set(e, f);
        return () => {};
      },
    });
    opened.mockClear();
    await detachVideo("rtsp://kept", false);
    openWindows.delete(label);
    // Not opened again, but known as out, so this window doesn't show the stream too.
    expect(opened).not.toHaveBeenCalled();
    expect(useApp.getState().detached).toContain("rtsp://kept");
    // Closing it still brings the stream back.
    listeners.get("tauri://destroyed")?.();
    expect(useApp.getState().detached).not.toContain("rtsp://kept");
  });

  it("keeps each window's choice, and the last one for new windows", () => {
    setVideoWindowHud("rtsp://a", true);
    setVideoWindowHud("rtsp://b", false);
    expect(videoWindowHasHud("rtsp://a")).toBe(true);
    expect(videoWindowHasHud("rtsp://b")).toBe(false);
    expect(videoWindowHasHud("rtsp://new")).toBe(false);
    for (let i = 0; i < 30; i++) setVideoWindowHud(`rtsp://${i}`, true);
    expect(Object.keys(useApp.getState().settings.videoWindowHudFor)).toHaveLength(20);
  });
});

describe("playing cameras stay in the found list", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({ videoAuto: false, videoAutoStart: true, videoUrl: "udp://0.0.0.0:5600", videoTiles: [], videoDismissed: [] } as never);
    useApp.setState({ videoSources: [], detached: [] } as never);
  });

  it("keeps a found camera that plays now, though its port can't be probed", async () => {
    useApp.setState({ videoSources: [{ url: "udp://0.0.0.0:5600", kind: "udp", from: "10.0.0.5" }, { url: "udp://0.0.0.0:5601", kind: "udp", from: "10.0.0.6" }] } as never);
    useApp.getState().setSettings({ videoTiles: [{ url: "udp://0.0.0.0:5601", x: 0, y: 0, w: 360 }] } as never);
    detect.mockResolvedValue([cam("udp://0.0.0.0:5602")]);
    await detectVideo(false);
    expect(useApp.getState().videoSources.map((v) => v.url)).toEqual(["udp://0.0.0.0:5600", "udp://0.0.0.0:5601", "udp://0.0.0.0:5602"]);
    expect(useApp.getState().videoSources[0].from).toBe("10.0.0.5");
  });

  it("drops a camera that is gone and not on screen", async () => {
    useApp.setState({ videoSources: [{ url: "udp://0.0.0.0:5601", kind: "udp", from: null }] } as never);
    detect.mockResolvedValue([]);
    await detectVideo(false);
    expect(useApp.getState().videoSources.map((v) => v.url)).toEqual(["udp://0.0.0.0:5600"]);
  });

  it("lists a probed port that plays in its own window after a restart", async () => {
    useApp.getState().setSettings({ videoAutoStart: false } as never);
    useApp.setState({ detached: ["udp://0.0.0.0:5602", "rtsp://cam/x"] } as never);
    detect.mockResolvedValue([]);
    await detectVideo(false);
    expect(useApp.getState().videoSources).toEqual([{ url: "udp://0.0.0.0:5602", kind: "udp", from: null }]);
  });
});
