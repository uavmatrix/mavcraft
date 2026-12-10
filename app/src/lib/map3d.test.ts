import { describe, expect, it } from "vitest";
import { cameraOffset, currentUsage, geoidOffset, keyTestUrl, maskKey, monthKey, nearLimit, needsKey, pilotView, replacesTerrain, testKey, tiltDeg } from "./map3d";

describe("3D settings", () => {
  it("knows which key a source needs", () => {
    expect(needsKey("aws")).toBeNull();
    expect(needsKey("none")).toBeNull();
    expect(needsKey("cesium")).toBe("cesium");
    expect(needsKey("osm")).toBe("cesium");
    expect(needsKey("google")).toBe("google");
    expect(needsKey("maptiler")).toBe("maptiler");
    expect(replacesTerrain("google")).toBe(true);
    expect(replacesTerrain("osm")).toBe(false);
  });

  it("masks keys", () => {
    expect(maskKey("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9Q2c")).toBe("eyJhbGci••••••••••Q2c");
    expect(maskKey("short")).toBe("•••••");
  });

  it("tests a key against the service", async () => {
    expect(keyTestUrl("cesium", "a b")).toContain("access_token=a%20b");
    expect(keyTestUrl("google", "k")).toContain("3dtiles/root.json?key=k");
    const answer = (status: number) => (async () => new Response("", { status })) as typeof fetch;
    expect(await testKey("google", "k", answer(200))).toBe("ok");
    expect(await testKey("google", "k", answer(403))).toBe("bad");
    expect(await testKey("cesium", "k", answer(401))).toBe("bad");
    expect(await testKey("cesium", "k", answer(503))).toBe("offline");
    expect(await testKey("cesium", "k", (async () => Promise.reject(new Error("net"))) as typeof fetch)).toBe("offline");
  });

  it("starts each month at zero use", () => {
    const now = new Date(2026, 11, 10);
    expect(monthKey(now)).toBe("2026-12");
    expect(currentUsage({ month: "2026-12", google: 5, ion: 2 }, now).google).toBe(5);
    expect(currentUsage({ month: "2026-11", google: 5, ion: 2 }, now)).toEqual({ month: "2026-12", google: 0, ion: 0 });
    expect(nearLimit(799, 1000)).toBe(false);
    expect(nearLimit(800, 1000)).toBe(true);
    expect(nearLimit(5, 0)).toBe(false);
  });

  it("finds the geoid offset only for plausible pairs", () => {
    expect(geoidOffset(140, 100)).toBe(40);
    expect(geoidOffset(-20, 10)).toBe(-30);
    expect(geoidOffset(500, 100)).toBeNull();
    expect(geoidOffset(null, 100)).toBeNull();
    expect(geoidOffset(100, undefined)).toBeNull();
  });

  it("places the camera per mode", () => {
    expect(cameraOffset("free", 90, 10)).toBeNull();
    expect(cameraOffset("follow", 90, 10)).toBeNull();
    const chase = cameraOffset("chase", 90, 10)!;
    expect(chase.heading).toBe(90);
    expect(chase.pitch).toBeLessThan(0);
    expect(cameraOffset("chase", 90, 100)!.range).toBe(220);
    expect(cameraOffset("top", 123, 0)!.heading).toBe(0);
    expect(pilotView(45, 0)).toEqual({ heading: 45, pitch: -8 });
    expect(pilotView(0, -90).pitch).toBe(-60);
    expect(tiltDeg(-Math.PI / 2)).toBe(0);
    expect(tiltDeg(-Math.PI / 4)).toBe(45);
  });
});
