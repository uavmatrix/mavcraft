import { describe, expect, it, vi } from "vitest";

vi.mock("./core", () => ({ core: {} }));

import { DEFAULT_SETTINGS, useApp } from "./store";
import { forgetDrone, isStaleLinkVideo, linkCameraLabel, rememberDrone, useUavlink } from "./uavlink";
import type { UavLink } from "./core";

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
  });
});
