import { beforeEach, describe, expect, it, vi } from "vitest";

let probing: Promise<never[]> = Promise.resolve([]);
vi.mock("./core", () => ({ core: { videoDetect: () => probing } }));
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

import { captureUrl, withFormat } from "./capture";
import { useApp } from "./store";
import { detachVideo, detectVideo, findCaptureDevices, replaceStream, showAsCard, showInPanel, showInWindow, showVideoUnderHud, stopEverywhere, videoPlaces, videoWindowLabel } from "./video";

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

describe("another format for a USB camera", () => {
  const url = "capture:?id=1&name=Cam";
  const next = `${url}&w=1280&h=720&fps=30`;
  const aim = { sysid: 1, gimbal: null, camera: null, fov: null };

  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    open.clear();
    closed.length = 0;
    useApp.getState().setSettings({
      videoAutoStart: true,
      videoUrl: url,
      videoTiles: [],
      videoNames: { [url]: "Belly cam", other: "Nose" },
      videoVehicle: { [url]: 0 },
      videoAspect: { [url]: 1.5 },
      videoTapAim: { [url]: aim },
      videoWindowHudFor: {},
      videoStats: ["other", url],
      videoAudio: [url],
      minimized: ["telemetry"],
    } as never);
    useApp.setState({ detached: [] } as never);
  });

  it("keeps the camera's name, vehicle, aim, stats and sound", async () => {
    await replaceStream(url, next);
    expect(st()).toMatchObject({
      videoUrl: next,
      videoNames: { [next]: "Belly cam", other: "Nose" },
      videoVehicle: { [next]: 0 },
      videoAspect: { [next]: 1.5 },
      videoTapAim: { [next]: aim },
      videoStats: ["other", next],
      videoAudio: [next],
      minimized: ["telemetry"],
    });
    expect(JSON.stringify([st().videoNames, st().videoStats])).not.toContain(`"${url}"`);
  });

  it("doesn't bring back what the other format had from before", async () => {
    useApp.getState().setSettings({
      videoNames: { [next]: "Old" },
      videoVehicle: { [next]: 2 },
      videoTapAim: { [next]: aim },
      videoStats: [next],
      videoAudio: [next],
    } as never);
    await replaceStream(url, next);
    expect(st()).toMatchObject({ videoNames: {}, videoVehicle: {}, videoTapAim: {}, videoStats: [], videoAudio: [] });
    expect([st().videoNames, st().videoTapAim]).toEqual([{}, {}]);
  });

  it("opens the camera's own window again with it, not a second copy in the main window", async () => {
    await detachVideo(url, true);
    await replaceStream(url, next);
    expect(closed).toEqual([videoWindowLabel(url)]);
    expect([...open]).toEqual([videoWindowLabel(next)]);
    expect(useApp.getState().detached).toContain(next);
    expect(st().videoWindowHudFor[next]).toBe(true);
  });

  it("keeps the camera's one row in the list, as playing, in the picked format", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => null, enumerateDevices: async () => [{ kind: "videoinput", deviceId: "grab", label: "Grabber" }] } });
    const plain = captureUrl({ id: "grab", name: "Grabber" });
    const small = withFormat(plain, { w: 640, h: 480, fps: 30 });
    const rows = () => useApp.getState().videoSources.map((v) => v.url);
    useApp.getState().setSettings({ videoAutoStart: true, videoUrl: plain, videoTiles: [] } as never);
    useApp.setState({ videoSources: [], videoDetecting: false } as never);
    await findCaptureDevices();
    expect(rows()).toEqual([plain]);
    await replaceStream(plain, small);
    expect(rows()).toEqual([small]);
    await detectVideo(false);
    expect(rows()).toEqual([small]);
    await findCaptureDevices();
    expect(rows()).toEqual([small]);
    expect(videoPlaces(rows()[0])).toEqual(["panel"]);
    // Another format picked while the network is still probed.
    let done = (_: never[]) => {};
    probing = new Promise((r) => (done = r));
    const looking = detectVideo(false);
    await new Promise((r) => setTimeout(r, 0));
    await replaceStream(small, plain);
    done([]);
    await looking;
    expect(rows()).toEqual([plain]);
  });
});
