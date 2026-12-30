import { describe, expect, it } from "vitest";
import { beamBearing, busy, followingSysid, groundUsable, pointingError, settingsFrom, sourceFrom, stopText, trackerState, useFollowPrefs } from "./follow";
import type { FollowOverview, FollowStatus, GroundStatus, TrackerView } from "./core";
import en from "../locales/en/follow.json";

const defaults = useFollowPrefs.defaults;

const tracker = (p: Partial<TrackerView> = {}): TrackerView => ({
  sysid: 2,
  compid: 1,
  link: "udp:14550",
  ageMs: 200,
  lost: false,
  mode: "AUTO",
  armed: true,
  yaw: 90,
  pitch: 10,
  wantBearing: 92,
  wantPitch: 12,
  distance: 80,
  yawError: 2,
  pitchError: 1,
  hasPosition: true,
  lat: -35,
  lon: 149,
  target: 1,
  targetChosen: false,
  forwarded: 0,
  forwardAgeMs: null,
  servoOut: [],
  waiting: [],
  ...p,
});

const follow = (f: Record<string, unknown>): FollowStatus => ({ sysid: 1, settings: null, target: null, distance: null, sent: 0, ...f }) as FollowStatus;

describe("sourceFrom", () => {
  it("is null when off or incomplete", () => {
    expect(sourceFrom(defaults)).toBeNull();
    expect(sourceFrom({ ...defaults, source: "serial" })).toBeNull();
    expect(sourceFrom({ ...defaults, source: "tcp", tcpHost: " " })).toBeNull();
    expect(sourceFrom({ ...defaults, source: "udp", udpPort: 70000 })).toBeNull();
  });
  it("builds each source", () => {
    expect(sourceFrom({ ...defaults, source: "serial", serialPort: "/dev/ttyUSB0" })).toEqual({ kind: "serial", port: "/dev/ttyUSB0", baud: 9600 });
    expect(sourceFrom({ ...defaults, source: "tcp", tcpHost: " phone.local " })).toEqual({ kind: "tcp", host: "phone.local", port: 50000 });
    expect(sourceFrom({ ...defaults, source: "udp" })).toEqual({ kind: "udp", port: 10110 });
    expect(sourceFrom({ ...defaults, source: "device" })).toEqual({ kind: "device" });
  });
  it("passes the follow settings through", () => {
    expect(settingsFrom(defaults)).toEqual({ placement: "behind", distance: 10, height: 20, faceMe: true, lostAfter: 3 });
  });
});

describe("ground and follow state", () => {
  const g = (ageMs: number | null): GroundStatus =>
    ({ state: "ok", source: { kind: "udp", port: 10110 }, sentences: 5, badChecksum: 0, fix: ageMs === null ? null : { lat: 0, lon: 0, altMsl: 0, quality: "fix3d", sats: 9, hdop: 1, accuracy: null, speed: 0, course: null, ageMs } }) as GroundStatus;
  it("needs a fresh fix", () => {
    expect(groundUsable(g(null), 3)).toBe(false);
    expect(groundUsable(g(2500), 3)).toBe(true);
    expect(groundUsable(g(3500), 3)).toBe(false);
  });
  it("knows who is following", () => {
    expect(followingSysid(follow({ state: "following", sysid: 4 }))).toBe(4);
    expect(followingSysid(follow({ state: "starting", sysid: 4 }))).toBe(4);
    expect(followingSysid(follow({ state: "stopped", reason: "user" }))).toBeNull();
  });
  it("polls fast only while something is on", () => {
    const o: FollowOverview = { ground: { ...g(null), state: "off", source: null }, follow: follow({ state: "off", sysid: null }), trackers: [] };
    expect(busy(o)).toBe(false);
    expect(busy({ ...o, trackers: [tracker()] })).toBe(true);
    expect(busy({ ...o, follow: follow({ state: "following" }) })).toBe(true);
  });
});

describe("stopText", () => {
  it("is null unless stopped", () => {
    expect(stopText(follow({ state: "following" }))).toBeNull();
  });
  it("names the hold mode when the vehicle was switched", () => {
    expect(stopText(follow({ state: "stopped", reason: "positionLost", hold: "BRAKE" }))).toEqual({ key: "positionLostHold", vars: { mode: "BRAKE" } });
    expect(stopText(follow({ state: "stopped", reason: "positionLost", hold: null }))).toEqual({ key: "positionLost", vars: { mode: null } });
    expect(stopText(follow({ state: "stopped", reason: "tooFar", hold: "LOITER" }))?.key).toBe("tooFarHold");
    expect(stopText(follow({ state: "stopped", reason: "modeChanged", mode: "LOITER" }))).toEqual({ key: "modeChanged", vars: { mode: "LOITER" } });
  });
  it("names the command that took over", () => {
    expect(stopText(follow({ state: "stopped", reason: "otherCommand", command: "flyTo" }))).toEqual({ key: "otherCommand", vars: { command: "flyTo" } });
  });
  it("has a string for every reason", () => {
    for (const reason of ["user", "modeChanged", "otherCommand", "disarmed", "positionLost", "tooFar", "vehicleLost", "vehicleChanged", "error"]) {
      for (const hold of [null, "BRAKE"]) {
        const s = stopText(follow({ state: "stopped", reason, hold, mode: "X", detail: "d" }));
        expect(en.stop[s!.key as keyof typeof en.stop], reason).toBeTruthy();
      }
    }
  });
});

describe("trackers", () => {
  it("reports one state word", () => {
    expect(trackerState(tracker({ lost: true }))).toBe("lost");
    expect(trackerState(tracker({ mode: "STOP" }))).toBe("stopped");
    expect(trackerState(tracker({ target: null }))).toBe("noTarget");
    expect(trackerState(tracker())).toBe("tracking");
    expect(trackerState(tracker({ forwardAgeMs: 500 }))).toBe("tracking");
    expect(trackerState(tracker({ forwardAgeMs: 8000 }))).toBe("searching");
    expect(trackerState(tracker({ distance: null }))).toBe("searching");
  });
  it("takes the larger pointing error", () => {
    expect(pointingError(tracker({ yawError: 3, pitchError: 7 }))).toBe(7);
    expect(pointingError(tracker({ yawError: null, pitchError: null }))).toBeNull();
  });
  it("draws the beam from the tracker's yaw, else towards the vehicle", () => {
    expect(beamBearing(tracker({ yaw: 45 }), null)).toBe(45);
    expect(beamBearing(tracker({ yaw: null, lat: 0, lon: 0 }), { lat: 1, lon: 0 })).toBeCloseTo(0, 5);
    expect(beamBearing(tracker({ yaw: null, hasPosition: false }), { lat: 1, lon: 0 })).toBeNull();
  });
});
