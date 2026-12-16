import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {}, onCoreEvent: () => () => {}, subscribeFleet: () => () => {} }));

import { DEFAULT_SETTINGS, useApp } from "./store";
import { useFleet } from "./fleet";
import { useUavlink } from "./uavlink";
import { useLogs } from "./logs";
import type { FleetVehicle, UavLink } from "./core";
import { cameraFor, followActive, resetVideoFollow, startVideoFollow } from "./videoFollow";

const dfA = "a".repeat(64);
const dfB = "b".repeat(64);
const dfC = "c".repeat(64);
const camA = "udp://127.0.0.1:63964";
const camB1 = "udp://127.0.0.1:63970";
const camB2 = "udp://127.0.0.1:63971";

const vehicle = (sysid: number, link: string, active = false) => ({ sysid, link, active, class: "copter" }) as unknown as FleetVehicle;
const link = (id: string, videoUrls: string[]) => ({ id, access: "granted", videoUrls, camerasActive: videoUrls.map(() => true) }) as unknown as UavLink;
const setActive = (sysid: number) => useFleet.setState({ vehicles: useFleet.getState().vehicles.map((v) => ({ ...v, active: v.sysid === sysid })) });
const main = () => useApp.getState().settings.videoUrl;

let stop: () => void = () => {};

beforeEach(() => {
  stop();
  resetVideoFollow();
  useLogs.setState({ replay: null } as never);
  useApp.setState({
    settings: { ...DEFAULT_SETTINGS, videoUrl: camA, videoAutoStart: true, uavcastDrones: [{ id: dfA, name: "", boardName: "DF1" }, { id: dfB, name: "", boardName: "DF3" }, { id: dfC, name: "", boardName: "PI5" }] },
    videoSenders: {},
    videoSources: [],
    detached: [],
    recording: {},
  } as never);
  useUavlink.setState({ links: [link(dfA, [camA]), link(dfB, [camB1, camB2]), link(dfC, [])] });
  useFleet.setState({ vehicles: [vehicle(1, `uavlink:${dfA}`, true), vehicle(2, `uavlink:${dfB}`), vehicle(3, `uavlink:${dfC}`)] });
  stop = startVideoFollow();
});

describe("the main video follows the active vehicle", () => {
  it("switches to the new active vehicle's camera", () => {
    setActive(2);
    expect(main()).toBe(camB1);
    setActive(1);
    expect(main()).toBe(camA);
  });

  it("comes back on the camera last shown for that vehicle", () => {
    setActive(2);
    useApp.getState().setSettings({ videoUrl: camB2 });
    setActive(1);
    expect(main()).toBe(camA);
    setActive(2);
    expect(main()).toBe(camB2);
  });

  it("keeps the old video when the new vehicle has no camera", () => {
    expect(cameraFor(3)).toBeNull();
    setActive(3);
    expect(main()).toBe(camA);
  });

  it("swaps a tile showing the new vehicle's camera with the main stream", () => {
    useApp.getState().setSettings({ videoTiles: [{ url: camB1, x: 0, y: 0, w: 360 }] });
    setActive(2);
    expect(main()).toBe(camB1);
    expect(useApp.getState().settings.videoTiles.map((t) => t.url)).toEqual([camA]);
  });

  it("switches away from a drone whose vehicle isn't in the fleet", () => {
    useFleet.setState({ vehicles: [vehicle(2, `uavlink:${dfB}`), vehicle(3, `uavlink:${dfC}`, true)] });
    expect(followActive(2)).toBe(true);
    expect(main()).toBe(camB1);
  });

  it("leaves video the user stopped, streams of no known vehicle, and the setting off alone", () => {
    useApp.getState().setSettings({ videoAutoStart: false });
    setActive(2);
    expect(main()).toBe(camA);
    expect(useApp.getState().settings.videoAutoStart).toBe(false);

    setActive(1);
    useApp.getState().setSettings({ videoAutoStart: true, videoUrl: "rtsp://10.9.9.9/cam" });
    setActive(2);
    expect(main()).toBe("rtsp://10.9.9.9/cam");

    setActive(1);
    useApp.getState().setSettings({ videoUrl: camA, videoFollowsActive: false });
    setActive(2);
    expect(main()).toBe(camA);
  });

  it("doesn't switch during a log replay", () => {
    useLogs.setState({ replay: {} } as never);
    setActive(2);
    expect(main()).toBe(camA);
  });

  it("skips a camera open in its own window and leaves a main stream in one alone", () => {
    useApp.setState({ detached: [camB1] } as never);
    setActive(2);
    expect(main()).toBe(camB2);
    setActive(1);
    useApp.setState({ detached: [camB2] } as never);
    useApp.getState().setSettings({ videoUrl: camB2 });
    setActive(3);
    setActive(1);
    expect(main()).toBe(camB2);
  });

  it("never replaces a capture device, even one tied to a vehicle", () => {
    const cap = "capture:abc";
    useApp.getState().setSettings({ videoUrl: cap, videoVehicle: { [cap]: 1 } });
    setActive(2);
    expect(main()).toBe(cap);
  });

  it("doesn't split a recording", () => {
    useApp.setState({ recording: { [camA]: { since: 1, path: "x" } } } as never);
    setActive(2);
    expect(main()).toBe(camA);
  });

  it("remembers a camera after it has left the recent list", () => {
    const own = "rtsp://192.168.1.20/cam";
    useFleet.setState({ vehicles: [vehicle(1, `uavlink:${dfA}`, true), vehicle(4, "tcpout:192.168.1.20:5760")] });
    setActive(4);
    useApp.getState().setSettings({ videoUrl: own, recentVideo: [] });
    setActive(1);
    expect(main()).toBe(camA);
    setActive(4);
    expect(main()).toBe(own);
  });

  it("switches once the new vehicle's cameras turn up, unless the user picked a stream first", () => {
    useUavlink.setState({ links: [link(dfA, [camA]), link(dfB, [])] });
    setActive(2);
    expect(main()).toBe(camA);
    useUavlink.setState({ links: [link(dfA, [camA]), link(dfB, [camB1])] });
    expect(main()).toBe(camB1);

    setActive(1);
    useUavlink.setState({ links: [link(dfA, [camA]), link(dfB, [])] });
    setActive(2);
    useApp.getState().setSettings({ videoUrl: "rtsp://10.9.9.9/cam" });
    useUavlink.setState({ links: [link(dfA, [camA]), link(dfB, [camB1])] });
    expect(main()).toBe("rtsp://10.9.9.9/cam");
  });

  it("notes the main camera when its vehicle joins later", () => {
    useFleet.setState({ vehicles: [vehicle(3, `uavlink:${dfC}`, true)] });
    useApp.getState().setSettings({ videoUrl: camB2 });
    useFleet.setState({ vehicles: [vehicle(3, `uavlink:${dfC}`, true), vehicle(2, `uavlink:${dfB}`)] });
    useFleet.setState({ vehicles: [vehicle(1, `uavlink:${dfA}`), vehicle(2, `uavlink:${dfB}`, true), vehicle(3, `uavlink:${dfC}`)] });
    setActive(1);
    expect(main()).toBe(camA);
    setActive(2);
    expect(main()).toBe(camB2);
  });
});
