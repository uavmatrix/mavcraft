import { describe, expect, it } from "vitest";
import { fenceRings, isSharing, missionPoints, timeLeft, type ShareInfo } from "./share";
import type { MissionItem } from "./core";

const item = (seq: number, command: number, x: number, y: number, z = 30, frame = 3): MissionItem => ({
  seq,
  frame,
  command,
  param1: 0,
  param2: 0,
  param3: 0,
  param4: 0,
  x,
  y,
  z,
});

describe("share", () => {
  it("leaves home (item 0) and items without a place out of the mission", () => {
    const pts = missionPoints([item(0, 16, 59.1, 10.1, 0, 0), item(1, 22, 0, 0), item(2, 16, 59.2, 10.2, 40), item(3, 20, 0, 0)]);
    expect(pts).toEqual([{ seq: 2, lat: 59.2, lon: 10.2, alt: 40 }]);
  });

  it("turns fence circles into rings around their centre", () => {
    const [poly, circle] = fenceRings([
      { kind: "polygon", inclusion: true, radius: 0, points: [{ lat: 1, lon: 2 }, { lat: 1, lon: 3 }, { lat: 2, lon: 3 }] },
      { kind: "circle", inclusion: false, radius: 100, points: [{ lat: 60, lon: 10 }] },
    ]);
    expect(poly.ring).toEqual([[1, 2], [1, 3], [2, 3]]);
    expect(circle.inclusion).toBe(false);
    expect(circle.ring).toHaveLength(36);
    for (const [lat, lon] of circle.ring) {
      const dy = (lat - 60) * 111_320;
      const dx = (lon - 10) * 111_320 * Math.cos((60 * Math.PI) / 180);
      expect(Math.hypot(dx, dy)).toBeCloseTo(100, 0);
    }
  });

  it("says time left in short words", () => {
    expect(timeLeft(1000, 960)).toBe("40 s");
    expect(timeLeft(1000 + 12 * 60, 1000)).toBe("12 m");
    expect(timeLeft(1000 + 2 * 3600 + 47 * 60, 1000)).toBe("2 h 47 m");
    expect(timeLeft(10, 1000)).toBe("0 s");
  });

  it("is sharing only while the link has not ended", () => {
    const info: ShareInfo = { active: true, link: "x", keep: false, status: { live: true, viewers: 0, expiresAt: 0, ended: null, problem: null } };
    expect(isSharing(info)).toBe(true);
    expect(isSharing({ ...info, status: { ...info.status, ended: "expired" } })).toBe(false);
    expect(isSharing(null)).toBe(false);
  });
});

import { framePayload, wantVideo, wireConfigs } from "./shareVideo";

describe("wantVideo", () => {
  it("encodes only while sharing, with Video on, and someone watching", () => {
    expect(wantVideo(true, true, 1)).toBe(true);
    expect(wantVideo(true, true, 0)).toBe(false);
    expect(wantVideo(true, false, 3)).toBe(false);
    expect(wantVideo(false, true, 3)).toBe(false);
  });
});

import { pickStreams, streamPlan } from "./shareVideo";

describe("shared video streams", () => {
  it("shares what is on screen, main first, at most three", () => {
    expect(pickStreams(["main", "t1"], ["t1", "main", "pop", "x"])).toEqual(["main", "t1", "pop"]);
    expect(pickStreams(["gone"], ["a"])).toEqual(["a"]);
    expect(pickStreams([], [])).toEqual([]);
  });
  it("one stream at 720p, more at 480p within ~2 Mbit/s", () => {
    expect(streamPlan(1).height).toBe(720);
    expect(streamPlan(3).height).toBe(480);
    expect(streamPlan(3).kbps * 3).toBeLessThanOrEqual(2000);
  });
});

import { autoStep, qualityLevel } from "./shareVideo";

describe("share video quality", () => {
  it("maps picks to steps and keeps the relay limit", () => {
    expect(qualityLevel("high")).toBe(0);
    expect(qualityLevel("auto")).toBe(1);
    expect(qualityLevel("low")).toBe(2);
    expect(streamPlan(1, 0).height).toBe(1080);
    expect(streamPlan(3, 0).kbps * 3).toBeLessThanOrEqual(3600);
    expect(streamPlan(1, 9).height).toBe(360);
  });
  it("auto steps down when behind and back up after a calm while", () => {
    expect(autoStep(1, true, 4)).toEqual({ level: 2, good: 0 });
    expect(autoStep(3, true, 0).level).toBe(3);
    let s = { level: 3, good: 0 };
    for (let i = 0; i < 15; i++) s = autoStep(s.level, false, s.good);
    expect(s.level).toBe(2);
    expect(autoStep(1, false, 20).level).toBe(1);
  });
});

import { describe as describeStream } from "./shareVideo";

describe("shared stream names", () => {
  it("never sends a raw URL as a name", () => {
    expect(describeStream("rtsp://user:secret@10.0.0.5/live?token=abc", 1).name).toBe("Camera 2");
  });
});

describe("shared video framing (v3)", () => {
  it("numbers frames little-endian after the stream byte, with the AVC data after", () => {
    const d = framePayload(2, 0x1234, 3, (avc) => avc.set([7, 8, 9]));
    expect(Array.from(d)).toEqual([2, 0x34, 0x12, 7, 8, 9]);
  });
  it("wraps the 16-bit number", () => {
    expect(Array.from(framePayload(0, 0xffff, 0, () => {}))).toEqual([0, 0xff, 0xff]);
    expect(Array.from(framePayload(0, (0xffff + 1) & 0xffff, 0, () => {}))).toEqual([0, 0, 0]);
  });
  it("marks the config as v3", () => {
    const b = wireConfigs([null]);
    expect(b[0]).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(b.subarray(1)))).toEqual({ v: 3, streams: [null] });
  });
});
