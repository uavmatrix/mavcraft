import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {} }));
const videoMock = vi.hoisted(() => ({
  attachVideo: vi.fn(async (_url: string) => {}),
  detachVideo: vi.fn(async (_url: string, _hud?: boolean) => {}),
  videoWindowGone: vi.fn(async (_url: string) => {}),
  videoWindowOpen: vi.fn(async (_url: string) => true),
}));
vi.mock("./video", () => videoMock);

import { DEFAULT_SETTINGS, useApp } from "./store";
import { forgetDrone, keepLinkCamPlace, linkCamPending, parseConnectQr, isStaleLinkVideo, learnBoardNames, linkCameraLabel, rememberDrone, tidyLinkVideo, useUavlink, nextUdpPort, watchUavlinks } from "./uavlink";
import { core, type UavLink } from "./core";
import { linkName, setLinkName } from "./linkNames";
import { MAX_FLEET_LINKS } from "./savedFleets";

const a = "a".repeat(64);
const b = "b".repeat(64);

describe("forgetting a drone", () => {
  it("also stops connecting to it on startup", () => {
    rememberDrone(a, "A");
    useApp.getState().setSettings({ lastLink: `uavlink:${a}`, recentLinks: [`uavlink:${a}`] });
    forgetDrone(a);
    const s = useApp.getState().settings;
    expect(s.lastLink).toBe(DEFAULT_SETTINGS.lastLink);
    expect(s.recentLinks).toEqual([]);
    expect(s.uavcastDrones.some((d) => d.id === a)).toBe(false);
  });

  it("leaves the startup link alone when it is another drone", () => {
    rememberDrone(a, "A");
    useApp.getState().setSettings({ lastLink: `uavlink:${b}` });
    forgetDrone(a);
    expect(useApp.getState().settings.lastLink).toBe(`uavlink:${b}`);
  });
});

describe("a fleet of many UAVcast drones", () => {
  it("keeps every drone's name", () => {
    const ids = Array.from({ length: MAX_FLEET_LINKS }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    useApp.setState({ settings: { ...DEFAULT_SETTINGS } });
    ids.forEach((id, i) => rememberDrone(id, `Quad ${i + 1}`));
    expect(ids.map((id) => linkName(`uavlink:${id}`))).toEqual(ids.map((_, i) => `Quad ${i + 1}`));
    // Named by their own board name, and by renaming the row.
    useApp.setState({ settings: { ...DEFAULT_SETTINGS } });
    learnBoardNames(ids.map((id, i) => ({ id, droneName: `DF${i + 1}` }) as UavLink));
    expect(linkName(`uavlink:${ids[0]}`)).toBe("DF1");
    useApp.setState({ settings: { ...DEFAULT_SETTINGS } });
    ids.forEach((id, i) => setLinkName(`uavlink:${id}`, `Row ${i + 1}`));
    expect(linkName(`uavlink:${ids[0]}`)).toBe("Row 1");
    useApp.setState({ settings: { ...DEFAULT_SETTINGS } });
  });
});

describe("direct link cameras in source lists", () => {
  it("are named by drone and number, and old local ports are hidden", () => {
    rememberDrone(b, "Egeland");
    const cam = "udp://127.0.0.1:57801";
    const old = "udp://127.0.0.1:62061";
    useApp.getState().setSettings({ linkVideoUrls: [cam, old] });
    useUavlink.setState({ links: [{ id: b, videoUrls: [cam], camerasActive: [true] } as unknown as UavLink] });
    expect(linkCameraLabel(cam)).toContain("Egeland");
    expect(linkCameraLabel("udp://0.0.0.0:5600")).toBeNull();
    expect(isStaleLinkVideo(old)).toBe(true);
    expect(isStaleLinkVideo(cam)).toBe(false);
    expect(isStaleLinkVideo("udp://127.0.0.1:5600")).toBe(false);
    // From a link before these were remembered: a system-picked local port.
    expect(isStaleLinkVideo("udp://127.0.0.1:54759")).toBe(true);
    // Linux hands out ports from 32768.
    expect(isStaleLinkVideo("udp://127.0.0.1:38211")).toBe(true);
    expect(isStaleLinkVideo("udp://127.0.0.1:14550")).toBe(false);
  });
});

describe("direct link video", () => {
  const link = (videoUrls: string[], camerasActive: boolean[]) =>
    ({ id: b, access: "granted", videoUrls, camerasActive }) as unknown as UavLink;

  it("drops views of local ports from an earlier run at startup", () => {
    useUavlink.setState({ links: [] });
    useApp.getState().setSettings({
      linkVideoUrls: ["udp://127.0.0.1:49675"],
      videoTiles: [
        { url: "udp://127.0.0.1:49675", x: 0, y: 0, w: 360 },
        { url: "rtsp://10.0.0.9:8554/cam", x: 0, y: 0, w: 360 },
      ],
      minimized: ["udp://127.0.0.1:49675"],
    });
    tidyLinkVideo([]);
    const s = useApp.getState().settings;
    expect(s.videoTiles.map((v) => v.url)).toEqual(["rtsp://10.0.0.9:8554/cam"]);
    expect(s.minimized).toEqual([]);
  });

  it("plays the link's only camera in the HUD, not in a view of its own", () => {
    const cam = "udp://127.0.0.1:51750";
    const cams = [cam, "udp://127.0.0.1:51751", "udp://127.0.0.1:51752"];
    useApp.getState().setSettings({
      videoAuto: true,
      videoAutoStart: true,
      videoUrl: "rtsp://10.0.0.77:8554/camera",
      videoTiles: [{ url: cam, x: 0, y: 0, w: 360 }],
    });
    // Not arriving yet: nothing changes.
    useUavlink.setState({ links: [link(cams, [false, false, false])] });
    tidyLinkVideo(useUavlink.getState().links);
    expect(useApp.getState().settings.videoUrl).toBe("rtsp://10.0.0.77:8554/camera");

    useUavlink.setState({ links: [link(cams, [true, false, false])] });
    tidyLinkVideo(useUavlink.getState().links);
    let s = useApp.getState().settings;
    expect(s.videoUrl).toBe(cam);
    expect(s.videoAutoStart).toBe(true);
    expect(s.videoTiles).toEqual([]);

    // Once per link: a stream the user picks afterwards stays.
    useApp.getState().setSettings({ videoUrl: "udp://0.0.0.0:5600" });
    tidyLinkVideo(useUavlink.getState().links);
    s = useApp.getState().settings;
    expect(s.videoUrl).toBe("udp://0.0.0.0:5600");
  });
});

describe("closing the last direct link", () => {
  it("takes its camera views away and stops the HUD's video from it", async () => {
    const cams = ["udp://127.0.0.1:44346", "udp://127.0.0.1:52744"];
    const open = { id: b, access: "granted", videoUrls: cams, camerasActive: [true, true] } as unknown as UavLink;
    let links = [open];
    (core as unknown as { uavlinkInfo: () => Promise<{ links: UavLink[] }> }).uavlinkInfo = () => Promise.resolve({ links });
    useApp.getState().setSettings({
      linkVideoUrls: cams,
      videoAuto: true,
      videoAutoStart: true,
      videoUrl: cams[0],
      videoTiles: [
        { url: cams[1], x: 0, y: 0, w: 360 },
        { url: "rtsp://10.0.0.9:8554/cam", x: 0, y: 0, w: 360 },
      ],
    });
    watchUavlinks(true);
    await vi.waitFor(() => expect(useUavlink.getState().links).toHaveLength(1));
    // Still open: nothing changes.
    expect(useApp.getState().settings.videoTiles).toHaveLength(2);

    // Disconnect all: polling stops with the last link.
    links = [];
    watchUavlinks(false);
    const s = useApp.getState().settings;
    expect(s.videoTiles.map((v) => v.url)).toEqual(["rtsp://10.0.0.9:8554/cam"]);
    expect(s.videoAutoStart).toBe(false);
  });

  it("leaves the HUD's own stream alone, even on a high local port", () => {
    useUavlink.setState({ links: [] });
    for (const url of ["udp://0.0.0.0:5600", "udp://127.0.0.1:55000"]) {
      useApp.getState().setSettings({ linkVideoUrls: [], videoAutoStart: true, videoUrl: url });
      tidyLinkVideo([]);
      expect(useApp.getState().settings.videoAutoStart).toBe(true);
    }
  });
});

describe("direct link cameras after a restart", () => {
  const c = "c".repeat(64);
  const old = ["udp://127.0.0.1:41001", "udp://127.0.0.1:41002", "udp://127.0.0.1:41003"];
  const now = ["udp://127.0.0.1:52001", "udp://127.0.0.1:52002", "udp://127.0.0.1:52003"];
  const granted = (videoUrls: string[]) => ({ id: c, access: "granted", videoUrls, camerasActive: videoUrls.map(() => false) }) as unknown as UavLink;

  it("come back in the same places on the drone's new local ports", () => {
    useUavlink.setState({ links: [] });
    // What the last run saved: camera 2 in the Fly panel, camera 1 in a minimized card, camera 3 in a card.
    useApp.getState().setSettings({
      videoAuto: true,
      linkVideoUrls: old,
      linkVideoCams: old.map((url, n) => ({ url, id: c, n })),
      linkVideoRestore: [],
      videoAutoStart: true,
      videoUrl: old[1],
      videoTiles: [
        { url: old[0], x: 40, y: 300, w: 320 },
        { url: old[2], x: 400, y: 20, w: 360 },
        { url: "rtsp://10.0.0.9:8554/cam", x: 0, y: 0, w: 360 },
      ],
      minimized: [old[0]],
    });
    // Startup, before any link opens: the old ports go, their places are noted.
    tidyLinkVideo([]);
    let s = useApp.getState().settings;
    expect(s.videoTiles.map((v) => v.url)).toEqual(["rtsp://10.0.0.9:8554/cam"]);
    expect(s.videoAutoStart).toBe(false);
    expect(s.linkVideoRestore).toHaveLength(3);

    // The drone's link opens, with new ports.
    useUavlink.setState({ links: [granted(now)] });
    tidyLinkVideo(useUavlink.getState().links);
    s = useApp.getState().settings;
    expect(s.videoUrl).toBe(now[1]);
    expect(s.videoAutoStart).toBe(true);
    expect(s.videoTiles).toEqual([
      { url: "rtsp://10.0.0.9:8554/cam", x: 0, y: 0, w: 360 },
      { url: now[0], x: 40, y: 300, w: 320 },
      { url: now[2], x: 400, y: 20, w: 360 },
    ]);
    expect(s.minimized).toEqual([now[0]]);
    expect(s.linkVideoRestore).toEqual([]);

    // Its first camera arriving doesn't take the Fly panel back from camera 2.
    useUavlink.setState({ links: [{ ...granted(now), camerasActive: [true, true, true] }] });
    tidyLinkVideo(useUavlink.getState().links);
    expect(useApp.getState().settings.videoUrl).toBe(now[1]);
  });

  it("a restored card keeps its camera out of the HUD, and a closed link's windows are noted", () => {
    useUavlink.setState({ links: [] });
    useApp.getState().setSettings({
      videoAuto: true,
      videoAutoStart: false,
      videoUrl: "",
      videoTiles: [],
      minimized: [],
      linkVideoCams: now.map((url, n) => ({ url, id: c, n })),
      linkVideoRestore: [{ id: c, n: 0, place: "tile", x: 5, y: 6, w: 300 }],
    });
    const fresh = ["udp://127.0.0.1:53001", "udp://127.0.0.1:53002"];
    useUavlink.setState({ links: [{ ...granted(fresh), camerasActive: [true, true] }] });
    tidyLinkVideo(useUavlink.getState().links);
    tidyLinkVideo(useUavlink.getState().links);
    let s = useApp.getState().settings;
    expect(s.videoTiles.map((v) => v.url)).toEqual([fresh[0]]);
    // Not moved into the Fly panel by the first-camera handoff.
    expect(s.videoAutoStart).toBe(false);

    // The link closes while camera 2 is in its own window: noted, to open again with the link.
    useApp.getState().setSettings({ linkVideoCams: fresh.map((url, n) => ({ url, id: c, n })), linkVideoUrls: fresh, videoWindowHudFor: { [fresh[1]]: true } });
    useApp.setState({ detached: [fresh[1]] } as never);
    useUavlink.setState({ links: [] });
    tidyLinkVideo([]);
    s = useApp.getState().settings;
    expect(s.linkVideoRestore).toEqual(
      expect.arrayContaining([
        { id: c, n: 1, place: "window", hud: true },
        { id: c, n: 0, place: "tile", x: 5, y: 6, w: 300, min: false },
      ]),
    );
    useApp.setState({ detached: [] } as never);
  });

  it("skip a camera the drone no longer has, and forget a forgotten drone's", () => {
    useApp.getState().setSettings({
      videoTiles: [],
      minimized: [],
      videoAutoStart: false,
      linkVideoRestore: [{ id: c, n: 2, place: "tile", x: 1, y: 2, w: 300 }],
    });
    useUavlink.setState({ links: [granted(now.slice(0, 2))] });
    tidyLinkVideo(useUavlink.getState().links);
    let s = useApp.getState().settings;
    expect(s.videoTiles).toEqual([]);
    expect(s.linkVideoRestore).toEqual([]);

    useUavlink.setState({ links: [] });
    useApp.getState().setSettings({ linkVideoCams: [{ url: old[0], id: c, n: 0 }] });
    expect(keepLinkCamPlace(old[0], { place: "window" })).toBe(true);
    expect(keepLinkCamPlace("udp://0.0.0.0:5600", { place: "window" })).toBe(false);
    forgetDrone(c);
    s = useApp.getState().settings;
    expect(s.linkVideoRestore).toEqual([]);
  });

  const flush = () => new Promise((r) => setTimeout(r, 0));
  const windowSetup = (urls: string[]) => {
    useApp.getState().setSettings({
      videoTiles: [],
      minimized: [],
      videoAuto: true,
      videoAutoStart: true,
      videoUrl: "rtsp://10.0.0.9/own",
      linkVideoCams: urls.map((url, n) => ({ url, id: c, n })),
      linkVideoRestore: [{ id: c, n: 1, place: "window", hud: true }],
    });
    useApp.setState({ detached: [] } as never);
    videoMock.detachVideo.mockClear();
    videoMock.attachVideo.mockClear();
    videoMock.videoWindowGone.mockClear();
  };

  it("keep a window waiting when the link closes before it opens", async () => {
    const fresh = ["udp://127.0.0.1:54001", "udp://127.0.0.1:54002"];
    windowSetup(fresh);
    // Disconnect all while the old window is still closing.
    videoMock.videoWindowGone.mockImplementationOnce(async () => {
      useUavlink.setState({ links: [] });
    });
    useUavlink.setState({ links: [granted(fresh)] });
    tidyLinkVideo(useUavlink.getState().links);
    // Noted until the window is open.
    expect(useApp.getState().settings.linkVideoRestore).toEqual([{ id: c, n: 1, place: "window", hud: true }]);
    await vi.waitFor(() => expect(videoMock.videoWindowGone).toHaveBeenCalled());
    await flush();
    expect(videoMock.detachVideo).not.toHaveBeenCalled();
    expect(useApp.getState().settings.linkVideoRestore).toEqual([{ id: c, n: 1, place: "window", hud: true }]);

    // The drone's next link opens it there.
    const next = ["udp://127.0.0.1:55001", "udp://127.0.0.1:55002"];
    useUavlink.setState({ links: [granted(next)] });
    tidyLinkVideo(useUavlink.getState().links);
    await vi.waitFor(() => expect(videoMock.detachVideo).toHaveBeenCalledWith(next[1], true));
    await flush();
    expect(useApp.getState().settings.linkVideoRestore).toEqual([]);
  });

  it("open the window on the new port when the link comes back on other ports while it waits", async () => {
    const fresh = ["udp://127.0.0.1:57001", "udp://127.0.0.1:57002"];
    const next = ["udp://127.0.0.1:58001", "udp://127.0.0.1:58002"];
    windowSetup(fresh);
    videoMock.videoWindowGone.mockImplementationOnce(async () => {
      // The link drops and opens again at once, its first camera already sending.
      useUavlink.setState({ links: [] });
      tidyLinkVideo([]);
      useUavlink.setState({ links: [{ ...granted(next), camerasActive: [true, true] }] });
      tidyLinkVideo(useUavlink.getState().links);
    });
    useUavlink.setState({ links: [granted(fresh)] });
    tidyLinkVideo(useUavlink.getState().links);
    await vi.waitFor(() => expect(videoMock.detachVideo).toHaveBeenCalled());
    await flush();
    expect(videoMock.detachVideo).toHaveBeenCalledTimes(1);
    expect(videoMock.detachVideo).toHaveBeenCalledWith(next[1], true);
    const s = useApp.getState().settings;
    expect(s.linkVideoRestore).toEqual([]);
    // The first-camera handoff left the user's own stream in the Fly panel.
    expect(s.videoUrl).toBe("rtsp://10.0.0.9/own");
  });

  it("forget a window whose drone is forgotten while it waits", async () => {
    const fresh = ["udp://127.0.0.1:56001", "udp://127.0.0.1:56002"];
    windowSetup(fresh);
    // Disconnect, then Forget, while the old window is still closing.
    videoMock.videoWindowGone.mockImplementationOnce(async () => {
      useUavlink.setState({ links: [] });
      forgetDrone(c);
    });
    useUavlink.setState({ links: [granted(fresh)] });
    tidyLinkVideo(useUavlink.getState().links);
    await vi.waitFor(() => expect(videoMock.videoWindowGone).toHaveBeenCalled());
    await flush();
    expect(videoMock.detachVideo).not.toHaveBeenCalled();
    expect(useApp.getState().settings.linkVideoRestore).toEqual([]);
  });

  it("close a window whose drone is forgotten while it opens", async () => {
    const fresh = ["udp://127.0.0.1:59001", "udp://127.0.0.1:59002"];
    windowSetup(fresh);
    // Forgotten while the window opens; the link still shows until the next poll.
    videoMock.detachVideo.mockImplementationOnce(async () => forgetDrone(c));
    useUavlink.setState({ links: [granted(fresh)] });
    tidyLinkVideo(useUavlink.getState().links);
    await vi.waitFor(() => expect(videoMock.attachVideo).toHaveBeenCalledWith(fresh[1]));
    expect(useApp.getState().settings.linkVideoRestore).toEqual([]);
  });

  it("keep a window's place when its window fails to open", async () => {
    const fresh = ["udp://127.0.0.1:59101", "udp://127.0.0.1:59102"];
    windowSetup(fresh);
    videoMock.videoWindowOpen.mockClear();
    videoMock.videoWindowOpen.mockImplementationOnce(async () => false);
    useUavlink.setState({ links: [granted(fresh)] });
    tidyLinkVideo(useUavlink.getState().links);
    await vi.waitFor(() => expect(videoMock.videoWindowOpen).toHaveBeenCalled());
    await flush();
    // Noted for a later link, and not tried again at once.
    expect(useApp.getState().settings.linkVideoRestore).toEqual([{ id: c, n: 1, place: "window", hud: true }]);
    expect(videoMock.detachVideo).toHaveBeenCalledTimes(1);
    expect(videoMock.attachVideo).not.toHaveBeenCalled();
    // The next poll, same link and port: not tried again.
    tidyLinkVideo(useUavlink.getState().links);
    await flush();
    expect(videoMock.detachVideo).toHaveBeenCalledTimes(1);
    // Nor does it hold the drone's other cameras back from showing.
    expect(linkCamPending(fresh[0])).toBe(false);
    // The link comes back on other ports: tried there.
    const next = ["udp://127.0.0.1:59201", "udp://127.0.0.1:59202"];
    useUavlink.setState({ links: [granted(next)] });
    tidyLinkVideo(useUavlink.getState().links);
    await vi.waitFor(() => expect(videoMock.detachVideo).toHaveBeenCalledWith(next[1], true));
    await flush();
    expect(useApp.getState().settings.linkVideoRestore).toEqual([]);
    useUavlink.setState({ links: [] });
    useApp.getState().setSettings({ linkVideoRestore: [] });
  });

  it("don't note a forgotten drone's window again when a poll sees its link gone while it opens", async () => {
    const fresh = ["udp://127.0.0.1:59301", "udp://127.0.0.1:59302"];
    windowSetup(fresh);
    useApp.getState().setSettings({ linkVideoUrls: fresh });
    videoMock.detachVideo.mockImplementationOnce(async (url: string) => {
      // The window is on the list; the drone is forgotten and a poll sees its link gone.
      useApp.setState({ detached: [url] } as never);
      forgetDrone(c);
      useUavlink.setState({ links: [] });
      tidyLinkVideo([]);
    });
    useUavlink.setState({ links: [granted(fresh)] });
    tidyLinkVideo(useUavlink.getState().links);
    await vi.waitFor(() => expect(videoMock.attachVideo).toHaveBeenCalledWith(fresh[1]));
    await flush();
    expect(useApp.getState().settings.linkVideoRestore).toEqual([]);
    expect(keepLinkCamPlace(fresh[1], { place: "window" })).toBe(false);
    // Added back: its cameras' places are noted again.
    rememberDrone(c, "C");
    expect(keepLinkCamPlace(fresh[1], { place: "window" })).toBe(true);
    useApp.getState().setSettings({ linkVideoRestore: [] });
    useApp.setState({ detached: [] } as never);
  });
});

describe("nextUdpPort", () => {
  it("skips the ports open links listen on", () => {
    expect(nextUdpPort([])).toBe("14551");
    expect(nextUdpPort(["udpin:0.0.0.0:14550", "udpin:0.0.0.0:14551", "uavlink:ab", "tcpout:1.2.3.4:14552"])).toBe("14552");
    expect(nextUdpPort(["udpin:0.0.0.0:14551", "udpin:0.0.0.0:14552"])).toBe("14553");
  });
});

describe("drone QR code", () => {
  const id = "a".repeat(32) + "0123456789abcdef".repeat(2);
  it("reads the Connect ID and board name", () => {
    expect(parseConnectQr(`uavcast-link:${id.toUpperCase()}?name=DF3`)).toEqual({ id, name: "DF3" });
    expect(parseConnectQr(`uavcast-link:${id}`)).toEqual({ id, name: "" });
    expect(parseConnectQr(` ${id} `)).toEqual({ id, name: "" });
  });
  it("refuses anything else", () => {
    expect(parseConnectQr("https://example.com")).toBeNull();
    expect(parseConnectQr(`uavcast-link:${id}x`)).toBeNull();
  });
});

describe("sound of a direct link camera", () => {
  it("stays on when the drone's link comes back on new local ports", async () => {
    const d = "d".repeat(64);
    const old = ["udp://127.0.0.1:41000", "udp://127.0.0.1:41003"];
    const fresh = ["udp://127.0.0.1:42000", "udp://127.0.0.1:42003"];
    useApp.getState().setSettings({
      linkVideoUrls: old,
      linkVideoCams: old.map((url, n) => ({ url, id: d, n })),
      // Sound on for camera 2 only, and for a stream that isn't the drone's.
      videoAudio: ["rtsp://10.0.0.9:8554/cam", old[1]],
    });
    const links = [{ id: d, access: "granted", videoUrls: fresh, camerasActive: [true, true] } as unknown as UavLink];
    (core as unknown as { uavlinkInfo: () => Promise<{ links: UavLink[] }> }).uavlinkInfo = () => Promise.resolve({ links });
    watchUavlinks(true);
    await vi.waitFor(() => expect(useApp.getState().settings.videoAudio).toContain(fresh[1]));
    watchUavlinks(false);
    expect(useApp.getState().settings.videoAudio).toEqual(["rtsp://10.0.0.9:8554/cam", fresh[1]]);
  });

  it("comes back with a camera that returns to a port it had before", async () => {
    const d = "e".repeat(64);
    const first = "udp://127.0.0.1:41100";
    const second = "udp://127.0.0.1:42100";
    useApp.getState().setSettings({
      linkVideoUrls: [second, first],
      // Both ports are known for camera 1; sound was on at the second.
      linkVideoCams: [
        { url: second, id: d, n: 0 },
        { url: first, id: d, n: 0 },
      ],
      videoAudio: [second],
    });
    const links = [{ id: d, access: "granted", videoUrls: [first], camerasActive: [true] } as unknown as UavLink];
    (core as unknown as { uavlinkInfo: () => Promise<{ links: UavLink[] }> }).uavlinkInfo = () => Promise.resolve({ links });
    watchUavlinks(true);
    await vi.waitFor(() => expect(useApp.getState().settings.videoAudio).toEqual([first]));
    watchUavlinks(false);
  });
});
