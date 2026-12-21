import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, onCoreEvent: () => () => {}, subscribeFleet: () => () => {} }));

import { DEFAULT_SETTINGS, useApp } from "./store";
import { PALETTE, useFleet } from "./fleet";
import { useUavlink } from "./uavlink";
import type { FleetVehicle, UavLink } from "./core";
import { hostOf, NO_VEHICLE, setVideoName, setVideoVehicle, streamAddress, videoOwner, videoTitle } from "./videoOwner";
import { sourceName } from "./video";

const df3 = "3".repeat(64);
const df1 = "1".repeat(64);
const cam3 = "udp://127.0.0.1:63964";
const cam1 = "udp://127.0.0.1:63970";

const vehicle = (sysid: number, link: string, active = false) => ({ sysid, link, active, class: "copter" }) as unknown as FleetVehicle;
const link = (id: string, videoUrls: string[]) => ({ id, access: "granted", videoUrls, camerasActive: videoUrls.map(() => true) }) as unknown as UavLink;

beforeEach(() => {
  useApp.setState({ settings: { ...DEFAULT_SETTINGS, uavcastDrones: [{ id: df3, name: "", boardName: "DF3" }, { id: df1, name: "", boardName: "DF1" }] }, videoSenders: {} } as never);
  useUavlink.setState({ links: [link(df3, [cam3]), link(df1, [cam1, "udp://127.0.0.1:63971"])] });
  useFleet.setState({ vehicles: [vehicle(1, `uavlink:${df3}`, true), vehicle(2, `uavlink:${df1}`)] });
});

describe("which vehicle a video comes from", () => {
  it("names a direct link camera by its drone and camera", () => {
    expect(videoOwner(cam3)).toMatchObject({ sysid: 1, name: "DF3", how: "link" });
    expect(videoTitle(cam3)).toBe("DF3 · Camera 1");
    expect(videoTitle("udp://127.0.0.1:63971")).toBe("DF1 · Camera 2");
    expect(sourceName(cam1).text).toBe("DF1 · Camera 1");
  });

  it("gives each vehicle its fleet colour, or the one the user picked", () => {
    expect(videoOwner(cam3)?.color).toBe(PALETTE[0]);
    expect(videoOwner(cam1)?.color).toBe(PALETTE[1]);
    useApp.getState().setSettings({ vehicleMeta: { 2: { color: "#123456" } } });
    expect(videoOwner(cam1)?.color).toBe("#123456");
  });

  it("uses the name the user gave the connection", () => {
    useApp.getState().setSettings({ uavcastDrones: [{ id: df3, name: "Survey quad", boardName: "DF3" }] });
    expect(videoTitle(cam3)).toBe("Survey quad · Camera 1");
  });

  it("names the drone before its vehicle has joined the fleet", () => {
    useFleet.setState({ vehicles: [] });
    expect(videoOwner(cam1)).toMatchObject({ sysid: null, name: "DF1", color: null });
  });

  it("matches a stream to the vehicle whose link has the same address", () => {
    useFleet.setState({ vehicles: [vehicle(5, "tcpout:192.168.1.20:5760"), vehicle(6, "udpout:192.168.1.21:14550")] });
    expect(videoOwner("rtsp://192.168.1.21:8554/cam")).toMatchObject({ sysid: 6, how: "address" });
    expect(videoOwner("udp://0.0.0.0:5600?from=192.168.1.20")).toMatchObject({ sysid: 5 });
    // A shared port: by the sender shown now.
    useApp.setState({ videoSenders: { "udp://0.0.0.0:5600": { port: 5600, shown: "192.168.1.21:40000", sources: [] } } } as never);
    expect(videoOwner("udp://0.0.0.0:5600")).toMatchObject({ sysid: 6 });
    expect(videoTitle("udp://0.0.0.0:5600")).toMatch(/6 · UDP 5600$/);
    expect(videoOwner("rtsp://10.9.9.9/cam")).toBeNull();
  });

  it("takes the only vehicle for a stream with nothing else to go by", () => {
    useFleet.setState({ vehicles: [vehicle(7, "udpin:0.0.0.0:14550")] });
    expect(videoOwner("udp://0.0.0.0:5600")).toMatchObject({ sysid: 7, how: "only" });
    expect(videoOwner("capture:?id=x&name=Cam")).toBeNull();
    // The user can still say which vehicle a capture device shows.
    setVideoVehicle("capture:?id=x&name=Cam", 7);
    expect(videoOwner("capture:?id=x&name=Cam")).toMatchObject({ sysid: 7, how: "user" });
  });

  it("follows the user's pick, also none, and keeps names of link cameras across new ports", () => {
    setVideoVehicle("udp://0.0.0.0:5600", 2);
    expect(videoOwner("udp://0.0.0.0:5600")).toMatchObject({ sysid: 2, how: "user" });
    expect(videoOwner("udp://0.0.0.0:5600", { ignorePick: true })).toBeNull();
    setVideoVehicle("udp://0.0.0.0:5600", NO_VEHICLE);
    expect(videoOwner("udp://0.0.0.0:5600")).toBeNull();
    setVideoVehicle("udp://0.0.0.0:5600", null);
    expect(useApp.getState().settings.videoVehicle).toEqual({});

    setVideoName(cam1, "Belly cam");
    expect(videoTitle(cam1)).toBe("DF1 · Belly cam");
    // The link opens again on new local ports: the name stays with the camera.
    useUavlink.setState({ links: [link(df1, ["udp://127.0.0.1:50001"])] });
    expect(videoTitle("udp://127.0.0.1:50001")).toBe("DF1 · Belly cam");
    setVideoName("udp://127.0.0.1:50001", " ");
    expect(videoTitle("udp://127.0.0.1:50001")).toBe("DF1 · Camera 1");
  });
});

describe("stream addresses", () => {
  it("leaves out any-address and loopback", () => {
    expect(hostOf("rtsp://user:pw@10.0.0.5:8554/cam")).toBe("10.0.0.5");
    expect(hostOf("udp://0.0.0.0:5600")).toBeNull();
    expect(hostOf("udp://127.0.0.1:5600")).toBeNull();
    expect(hostOf("serial:/dev/ttyUSB0:57600")).toBeNull();
    expect(hostOf("tcpout:10.0.0.7:5760")).toBe("10.0.0.7");
    expect(hostOf("udpout:[fd00::5]:14550")).toBe("fd00::5");
    expect(hostOf("udpin:0.0.0.0:14550")).toBeNull();
    expect(hostOf("uavlink:abc")).toBeNull();
    expect(streamAddress("udp://0.0.0.0:5600?from=10.1.1.1:5000")).toBe("10.1.1.1");
  });
});

describe("names of a vehicle's streams without a camera name", () => {
  it("tells RTSP and MJPEG streams apart by their path", () => {
    useFleet.setState({ vehicles: [vehicle(7, "udpin:0.0.0.0:14550")] });
    useApp.getState().setSettings({ vehicleMeta: { 7: { name: "Survey" } } });
    expect(videoTitle("rtsp://127.0.0.1:8554/opus")).toBe("Survey · RTSP opus");
    expect(videoTitle("rtsp://user:pw@10.0.0.5:8554/live/sub?x=1")).toBe("Survey · RTSP sub");
    expect(videoTitle("rtsp://10.0.0.5:8554/")).toBe("Survey · RTSP 10.0.0.5:8554");
    expect(videoTitle("http://10.0.0.5:8080/video")).toBe("Survey · MJPEG video");
    expect(videoTitle("udp://0.0.0.0:5600")).toBe("Survey · UDP 5600");
    // Several RTSP streams of one vehicle no longer share one name.
    expect(videoTitle("rtsp://127.0.0.1:8554/pcmu")).not.toBe(videoTitle("rtsp://127.0.0.1:8554/aac"));
  });
});
