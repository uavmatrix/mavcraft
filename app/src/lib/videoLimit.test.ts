import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {} }));
const closed: string[] = [];
const emitted: unknown[] = [];
vi.mock("@tauri-apps/api/webviewWindow", () => ({ WebviewWindow: { getByLabel: async (l: string) => ({ close: async () => void closed.push(l) }) } }));
vi.mock("@tauri-apps/api/event", () => ({ emit: async (_e: string, p: unknown) => void emitted.push(p) }));

import { useApp } from "./store";
import { useUavlink } from "./uavlink";
import { core } from "./core";
import { addVideoTile, coreStreamLimit, detectVideo, dockVideo, DEFAULT_MAX_STREAMS, maxStreams, offeredCameras, roomForStream, STREAMS_CEILING, videoWindowLabel, videoWindowUrl } from "./video";

const tiles = () => useApp.getState().settings.videoTiles.map((t) => t.url);

describe("stream limit over every window", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({
      videoAutoStart: true,
      videoUrl: "rtsp://a",
      videoTiles: [
        { url: "rtsp://b", x: 12, y: 12, w: 360 },
        { url: "rtsp://c", x: 12, y: 230, w: 360 },
      ],
      minimized: [],
      videoDismissed: [],
      videoMaxStreams: DEFAULT_MAX_STREAMS,
    } as never);
    useApp.setState({ detached: [], videoSources: [] } as never);
  });

  it("defaults to six and keeps the setting within 1..ceiling", () => {
    expect(maxStreams()).toBe(6);
    expect(maxStreams({ videoMaxStreams: 0 })).toBe(1);
    expect(maxStreams({ videoMaxStreams: 99 })).toBe(STREAMS_CEILING);
    expect(maxStreams({ videoMaxStreams: undefined as never })).toBe(DEFAULT_MAX_STREAMS);
  });

  it("a fourth camera now docks as a card instead of being refused", () => {
    expect(addVideoTile("rtsp://d")).toBe(true);
    expect(tiles()).toEqual(["rtsp://b", "rtsp://c", "rtsp://d"]);
  });

  it("only the main window's own streams count; pop-outs have no limit", () => {
    // b is a tile popped out (keeps its place here); x and y were opened in windows of their own.
    useApp.setState({ detached: ["rtsp://b", "rtsp://x", "rtsp://y"] } as never);
    useApp.getState().setSettings({ videoMaxStreams: 4 });
    expect(addVideoTile("rtsp://d")).toBe(true);
    expect(addVideoTile("rtsp://e")).toBe(false);
    expect(offeredCameras()).toEqual([]);
    // The popped-out tile still has its place to come back to.
    expect(roomForStream("rtsp://b")).toBe(true);
    // A stream from its own window needs a free place.
    expect(roomForStream("rtsp://x")).toBe(false);
  });

  it("Put in main window refuses a popped-out tile when the limit was lowered, and says so to the pop-out", async () => {
    closed.length = 0;
    emitted.length = 0;
    useApp.setState({ detached: ["rtsp://c"] } as never);
    useApp.getState().setSettings({ videoMaxStreams: 2 });
    await dockVideo("rtsp://c");
    expect(closed).toEqual([]);
    expect(emitted).toEqual([{ url: "rtsp://c", n: 2 }]);
  });

  it("Put in main window restores a minimized Fly panel it lands in", async () => {
    closed.length = 0;
    useApp.getState().setSettings({ videoUrl: "", videoAutoStart: false, videoTiles: [], minimized: ["mainPanel"] } as never);
    useApp.setState({ detached: ["rtsp://z"] } as never);
    await dockVideo("rtsp://z");
    const st = useApp.getState().settings;
    expect(st.videoUrl).toBe("rtsp://z");
    expect(st.minimized).toEqual([]);
    expect(closed.length).toBe(1);
  });
});

describe("a lowered limit", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({
      videoAutoStart: true,
      videoUrl: "rtsp://a",
      videoTiles: [
        { url: "rtsp://b", x: 12, y: 12, w: 360 },
        { url: "rtsp://c", x: 12, y: 230, w: 360 },
        { url: "rtsp://d", x: 12, y: 430, w: 360 },
      ],
      minimized: [],
      videoMaxStreams: 6,
    } as never);
    useApp.setState({ detached: [] } as never);
  });

  it("keeps the streams on screen playing: the core gets at least their number", () => {
    expect(coreStreamLimit()).toBe(6);
    useApp.getState().setSettings({ videoMaxStreams: 2 });
    expect(coreStreamLimit()).toBe(4);
    // New streams wait until enough are closed.
    expect(addVideoTile("rtsp://e")).toBe(false);
    useApp.getState().setSettings({ videoTiles: [] } as never);
    expect(coreStreamLimit()).toBe(2);
  });
});

describe("auto-start after connecting", () => {
  it("doesn't start a stream into the empty panel when the cards fill the limit", async () => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({
      videoAuto: true,
      videoAutoStart: false,
      videoUrl: "",
      videoTiles: [
        { url: "rtsp://b", x: 12, y: 12, w: 360 },
        { url: "rtsp://c", x: 12, y: 230, w: 360 },
      ],
      minimized: [],
      videoMaxStreams: 2,
    } as never);
    useApp.setState({ detached: [], videoSources: [] } as never);
    (core as { videoDetect?: unknown }).videoDetect = async () => [{ url: "rtsp://z", kind: "rtsp", from: null }];
    await detectVideo(true);
    expect(useApp.getState().settings.videoAutoStart).toBe(false);
    expect(coreStreamLimit()).toBe(2);
  });
});

describe("direct link cameras that go back where they were", () => {
  it("don't start in the empty Fly panel before their places are restored", async () => {
    vi.stubGlobal("document", { querySelector: () => null });
    const id = "e".repeat(64);
    const cams = ["udp://127.0.0.1:41001", "udp://127.0.0.1:41002"];
    useApp.getState().setSettings({
      videoAuto: true,
      videoAutoStart: false,
      videoUrl: "",
      videoTiles: [],
      minimized: [],
      videoMaxStreams: 6,
      linkVideoRestore: [{ id, n: 1, place: "main" }],
    } as never);
    useApp.setState({ detached: [], videoSources: [], videoDetecting: false } as never);
    (core as { videoDetect?: unknown }).videoDetect = async () => cams.map((url, i) => ({ url, kind: "uavcast", from: String(i + 1) }));
    // The link isn't known here yet, then it is but its places are still to come back.
    useUavlink.setState({ links: [] });
    await detectVideo(true);
    expect(useApp.getState().settings.videoAutoStart).toBe(false);
    useUavlink.setState({ links: [{ id, access: "granted", videoUrls: cams, camerasActive: [true, true] }] } as never);
    await detectVideo(true);
    expect(useApp.getState().settings.videoAutoStart).toBe(false);
    expect(tiles()).toEqual([]);
  });

  it("don't start in the Fly panel once they are back in a card, and keep their window's label across ports", async () => {
    const id = "f".repeat(64);
    const cams = ["udp://127.0.0.1:42001"];
    useUavlink.setState({ links: [{ id, access: "granted", videoUrls: cams, camerasActive: [true] }] } as never);
    useApp.getState().setSettings({
      videoAuto: true,
      videoAutoStart: false,
      videoUrl: "",
      videoTiles: [{ url: cams[0], x: 5, y: 5, w: 300 }],
      linkVideoRestore: [],
      linkVideoCams: [{ url: "udp://127.0.0.1:39999", id, n: 0 }],
    } as never);
    useApp.setState({ detached: [], videoSources: [], videoDetecting: false } as never);
    (core as { videoDetect?: unknown }).videoDetect = async () => [{ url: cams[0], kind: "uavcast", from: "1" }];
    await detectVideo(true);
    expect(useApp.getState().settings.videoAutoStart).toBe(false);

    const label = videoWindowLabel(cams[0]);
    expect(label).toBe(`video-cam-${id}-0`);
    // The same window on the last run's port, and back to the URL it shows now.
    expect(videoWindowLabel("udp://127.0.0.1:39999")).toBe(label);
    expect(videoWindowUrl(label)).toBe(cams[0]);
    useUavlink.setState({ links: [] });
    expect(videoWindowUrl(label)).toBe("udp://127.0.0.1:39999");
    expect(videoWindowUrl(videoWindowLabel("rtsp://10.0.0.5/cam"))).toBe("rtsp://10.0.0.5/cam");
  });
});

describe("cameras shown once on their own", () => {
  beforeEach(() => {
    vi.stubGlobal("document", { querySelector: () => null });
    useApp.getState().setSettings({
      videoAuto: true,
      videoAutoStart: true,
      videoUrl: "rtsp://a",
      videoTiles: [],
      minimized: [],
      videoMaxStreams: 6,
      videoAutoShown: [],
    } as never);
    useApp.setState({ detached: [], videoSources: [], videoDetecting: false } as never);
    (core as { videoDetect?: unknown }).videoDetect = async () => [
      { url: "rtsp://a", kind: "rtsp", from: null },
      { url: "rtsp://y", kind: "rtsp", from: null },
    ];
  });

  it("shows a new camera as a card once, and remembers that in the settings", async () => {
    await detectVideo(false);
    expect(tiles()).toEqual(["rtsp://y"]);
    expect(useApp.getState().settings.videoAutoShown).toEqual(["rtsp://a", "rtsp://y"]);
    // Closed by the user: the next look doesn't bring it back.
    useApp.getState().setSettings({ videoTiles: [] });
    await detectVideo(false);
    expect(tiles()).toEqual([]);
  });

  it("a camera closed before a restart stays closed (the list is saved), but can still be added by hand", async () => {
    // What the settings hold after a restart: no tile, the camera shown once before.
    useApp.getState().setSettings({ videoAutoShown: ["rtsp://y", "rtsp://a"] });
    await detectVideo(false);
    expect(tiles()).toEqual([]);
    expect(addVideoTile("rtsp://y", true)).toBe(true);
    expect(tiles()).toEqual(["rtsp://y"]);
  });

  it("a camera with no room yet (stream limit) gets its card once there is room", async () => {
    useApp.getState().setSettings({ videoMaxStreams: 1 } as never);
    await detectVideo(false);
    expect(tiles()).toEqual([]);
    expect(useApp.getState().settings.videoAutoShown).toEqual(["rtsp://a"]);
    useApp.getState().setSettings({ videoMaxStreams: 2 } as never);
    await detectVideo(false);
    expect(tiles()).toEqual(["rtsp://y"]);
    expect(useApp.getState().settings.videoAutoShown).toEqual(["rtsp://y", "rtsp://a"]);
  });

  it("a camera found while only cards play and they fill the limit waits for room too", async () => {
    useApp.getState().setSettings({ videoAutoStart: false, videoMaxStreams: 1, videoTiles: [{ url: "rtsp://b", x: 0, y: 0, w: 300 }] } as never);
    (core as { videoDetect?: unknown }).videoDetect = async () => [{ url: "rtsp://y", kind: "rtsp", from: null }];
    await detectVideo(false);
    expect(useApp.getState().settings.videoAutoShown).toEqual([]);
    // Room again, and the Fly panel plays: now it gets its card.
    useApp.getState().setSettings({ videoAutoStart: true, videoMaxStreams: 3 } as never);
    await detectVideo(false);
    expect(tiles()).toEqual(["rtsp://b", "rtsp://y"]);
  });

  it("knows a direct link camera by drone and number, as its local port changes on every run", async () => {
    const id = "d".repeat(64);
    const link = (urls: string[]) => ({ links: [{ id, access: "granted", videoUrls: urls, camerasActive: urls.map(() => true) }] }) as never;
    const found = (urls: string[]) => async () => urls.map((url, i) => ({ url, kind: "uavcast", from: String(i + 1) }));
    // Not known to this window yet: wait for the next look.
    useUavlink.setState({ links: [] });
    (core as { videoDetect?: unknown }).videoDetect = found(["udp://127.0.0.1:40001", "udp://127.0.0.1:40002"]);
    await detectVideo(false);
    expect(tiles()).toEqual([]);
    expect(useApp.getState().settings.videoAutoShown).toEqual([]);

    useUavlink.setState(link(["udp://127.0.0.1:40001", "udp://127.0.0.1:40002"]));
    await detectVideo(false);
    expect(tiles()).toEqual(["udp://127.0.0.1:40001", "udp://127.0.0.1:40002"]);
    expect(useApp.getState().settings.videoAutoShown).toEqual([`${id}#1`, `${id}#2`]);

    // Camera 2 closed; next run, new ports: camera 2 stays closed.
    useApp.getState().setSettings({ videoTiles: [] });
    useUavlink.setState(link(["udp://127.0.0.1:50001", "udp://127.0.0.1:50002"]));
    (core as { videoDetect?: unknown }).videoDetect = found(["udp://127.0.0.1:50001", "udp://127.0.0.1:50002"]);
    await detectVideo(false);
    expect(tiles()).toEqual([]);
  });
});
