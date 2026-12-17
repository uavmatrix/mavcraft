import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {} }));

import { DEFAULT_SETTINGS, useApp } from "./store";
import { forgetDrone, parseConnectQr, isStaleLinkVideo, linkCameraLabel, rememberDrone, tidyLinkVideo, useUavlink, nextUdpPort, watchUavlinks } from "./uavlink";
import { core, type UavLink } from "./core";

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
