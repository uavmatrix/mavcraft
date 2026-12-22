import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {} }));
const open = new Set<string>();
const closed: string[] = [];
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = async (l: string) => (open.has(l) ? { close: async () => void (closed.push(l), open.delete(l)), setFocus: async () => {} } : null);
    constructor(label: string) {
      open.add(label);
    }
    once = async () => () => {};
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: async () => {} }));

import { useApp } from "./store";
import { showAsCard, showInPanel, showInWindow, showVideoUnderHud, stopEverywhere, videoPlaces, videoWindowLabel } from "./video";

const st = () => useApp.getState().settings;
const tiles = () => st().videoTiles.map((t) => t.url);

describe("where a found camera plays, and moving it", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    open.clear();
    closed.length = 0;
    useApp.getState().setSettings({
      videoAutoStart: false,
      videoUrl: "",
      videoTiles: [],
      minimized: [],
      mainView: "map",
      hudOverVideo: "full",
      videoDismissed: [],
      videoMaxStreams: 6,
    } as never);
    useApp.setState({ detached: [], videoSources: [] } as never);
  });

  it("with every video closed, Add as a card makes a card, not the panel's stream", () => {
    void showAsCard("rtsp://a");
    expect(tiles()).toEqual(["rtsp://a"]);
    expect(st().videoAutoStart).toBe(false);
    expect(videoPlaces("rtsp://a")).toEqual(["card"]);
  });

  it("Show in the HUD panel turns a card into the panel's stream", async () => {
    void showAsCard("rtsp://a");
    await showInPanel("rtsp://a");
    expect(tiles()).toEqual([]);
    expect(st().videoUrl).toBe("rtsp://a");
    expect(videoPlaces("rtsp://a")).toEqual(["panel"]);
  });

  it("opens a camera that plays nowhere in its own window", async () => {
    await showInWindow("rtsp://a");
    expect(open.has(videoWindowLabel("rtsp://a"))).toBe(true);
    expect(videoPlaces("rtsp://a")).toEqual(["window"]);
    expect(tiles()).toEqual([]);
  });

  it("a camera in its own window comes back as a card", async () => {
    await showInWindow("rtsp://a");
    await showAsCard("rtsp://a");
    expect(tiles()).toEqual(["rtsp://a"]);
    expect(closed).toEqual([videoWindowLabel("rtsp://a")]);
  });

  it("a camera in its own window comes back under the HUD", async () => {
    await showInWindow("rtsp://a");
    await showInPanel("rtsp://a");
    expect(st().videoUrl).toBe("rtsp://a");
    expect(closed).toEqual([videoWindowLabel("rtsp://a")]);
  });

  it("refuses a card past the main window's limit", () => {
    useApp.getState().setSettings({ videoMaxStreams: 1, videoTiles: [{ url: "rtsp://b", x: 0, y: 0, w: 360 }] } as never);
    void showAsCard("rtsp://a");
    expect(tiles()).toEqual(["rtsp://b"]);
  });

  it("Show in the HUD panel refuses a new stream past the limit when the panel is off", async () => {
    useApp.getState().setSettings({ videoMaxStreams: 1, videoTiles: [{ url: "rtsp://b", x: 0, y: 0, w: 360 }] } as never);
    await showInPanel("rtsp://a");
    expect(st().videoAutoStart).toBe(false);
  });

  it("Stop ends it wherever it plays", async () => {
    void showAsCard("rtsp://a");
    await stopEverywhere("rtsp://a");
    expect(tiles()).toEqual([]);
    await showInWindow("rtsp://b");
    await stopEverywhere("rtsp://b");
    expect(closed).toEqual([videoWindowLabel("rtsp://b")]);
  });

  it("the panel's stream popped out comes back as a card when asked for a card", async () => {
    useApp.getState().setSettings({ videoAutoStart: true, videoUrl: "rtsp://a" } as never);
    await showInWindow("rtsp://a");
    await showAsCard("rtsp://a");
    expect(tiles()).toEqual(["rtsp://a"]);
    expect(st().videoAutoStart).toBe(false);
    expect(closed).toEqual([videoWindowLabel("rtsp://a")]);
  });

  it("Show in the HUD panel restores a minimized panel", async () => {
    useApp.getState().setSettings({ minimized: ["mainPanel"] } as never);
    await showInPanel("rtsp://a");
    expect(st().minimized).toEqual([]);
  });

  it("starting video in a minimized HUD brings the HUD back with the video under it", async () => {
    useApp.getState().setSettings({ minimized: ["mainPanel", "telemetry"], hudOverVideo: "off" } as never);
    await showInPanel("rtsp://a");
    expect(st().minimized).toEqual(["telemetry"]);
    expect(st().hudOverVideo).toBe("full");
    expect(videoPlaces("rtsp://a")).toEqual(["panel"]);
  });

  it("making a card the main video brings a minimized HUD back", () => {
    useApp.getState().setSettings({ videoAutoStart: true, videoUrl: "rtsp://a", minimized: ["mainPanel"] } as never);
    void showAsCard("rtsp://b");
    void showVideoUnderHud("rtsp://b");
    expect(st().videoUrl).toBe("rtsp://b");
    expect(tiles()).toEqual(["rtsp://a"]);
    expect(st().minimized).toEqual([]);
  });

  it("leaves a hidden map hidden while the video is the big view", async () => {
    useApp.getState().setSettings({ minimized: ["mainPanel"], mainView: "video" } as never);
    await showInPanel("rtsp://a");
    expect(st().minimized).toEqual(["mainPanel"]);
  });
});
