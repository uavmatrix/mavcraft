import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionItem } from "./core";
import { destination, distanceM } from "./geo";
import { DEFAULT_MODEL, missionStats, newTrack, type SpeedModel } from "./missionStats";
import { aimAt, aimedFootprint, batteryAt, cameraFov, cameraStates, poseAt, shotsBefore, trackHeadings, yawRule } from "./missionPreview";
import { footprint } from "./mapTools";

const HOME = { lat: -35.363261, lon: 149.16523 };
const item = (command: number, p: Partial<MissionItem> = {}): MissionItem => ({ seq: 0, frame: 3, command, autocontinue: true, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 0, ...p });
const home = () => item(16, { frame: 0, x: HOME.lat, y: HOME.lon, z: 584 });
const at = (north: number, east: number) => {
  const a = destination(HOME.lat, HOME.lon, 0, north);
  const b = destination(a.lat, a.lon, 90, east);
  return { x: b.lat, y: b.lon };
};
const wp = (north: number, east: number, z: number, p: Partial<MissionItem> = {}) => item(16, { ...at(north, east), z, ...p });
const takeoff = (z: number) => item(22, { z });
const rtl = () => item(20, { frame: 2 });
const plain: SpeedModel = { ...DEFAULT_MODEL, cruise: 10, up: 2, down: 1, landHigh: 1, land: 0.5, landSlowAlt: 10, accel: 0, circleAccel: 0, circleRate: Infinity, rtlAlt: null, rtlLoiterS: 0 };
const fromHome = (lat: number, lon: number) => distanceM(HOME.lat, HOME.lon, lat, lon);

function track(items: MissionItem[], m = plain) {
  const tr = newTrack();
  const s = missionStats(items, m, { track: tr })!;
  return { s, tr };
}

describe("flight track", () => {
  it("ends when the stats' flight time ends, at the same place", () => {
    const { s, tr } = track([home(), takeoff(10), wp(100, 0, 10), wp(100, 100, 20), rtl()]);
    const last = tr.points[tr.points.length - 1];
    expect(last.t).toBeCloseTo(s.time.total, 6);
    expect(fromHome(last.lat, last.lon)).toBeLessThan(0.01);
    expect(last.alt).toBe(0);
  });

  it("is where the timing says along each stretch", () => {
    // Takeoff 10 m at 2 m/s (5 s), then 100 m north at 10 m/s (10 s).
    const { tr } = track([home(), takeoff(10), wp(100, 0, 10)]);
    const h = trackHeadings(tr, "nextWp");
    expect(poseAt(tr, h, 2.5)!.alt).toBeCloseTo(5, 6);
    const p = poseAt(tr, h, 10)!;
    expect(distanceM(HOME.lat, HOME.lon, p.lat, p.lon)).toBeCloseTo(50, 0);
    expect(p.alt).toBeCloseTo(10, 6);
    expect(p.seq).toBe(2);
    expect(p.phase).toBe("cruise");
    expect(poseAt(tr, h, 2)!.seq).toBe(1);
  });

  it("names the row flown when a jump repeats it", () => {
    const items = [home(), takeoff(10), wp(100, 0, 10), wp(0, 0, 10), item(177, { frame: 2, param1: 2, param2: 1 })];
    const { tr } = track(items);
    expect(tr.order).toEqual([1, 2, 3, 2, 3]);
    const ks = [...new Set(tr.points.map((p) => p.k))];
    expect(ks).toEqual([0, 1, 2, 3, 4]);
  });

  it("times every picture of a distance trigger along the leg", () => {
    // Trigger every 20 m from the start of a 100 m leg at 10 m/s, after a 5 s climb.
    const items = [home(), takeoff(10), wp(0, 0, 10), item(206, { frame: 2, param1: 20 }), wp(100, 0, 10)];
    const { s, tr } = track(items);
    expect(tr.shots.length).toBe(s.photos);
    expect(tr.shots).toEqual([7, 9, 11, 13, 15].map((v) => expect.closeTo(v, 6)));
    expect(shotsBefore(tr, 10)).toBe(2);
  });

  it("times interval pictures", () => {
    const items = [home(), takeoff(10), item(2000, { frame: 2, param2: 3 }), wp(100, 0, 10)];
    const { s, tr } = track(items);
    expect(tr.shots.length).toBe(s.photos);
  });

  it("flies loiter turns around the circle from its nearest edge", () => {
    const items = [home(), takeoff(10), wp(200, 0, 10), item(18, { ...at(100, 0), z: 10, param1: 1, param3: 30 })];
    const { tr } = track(items);
    const h = trackHeadings(tr, "nextWp");
    const end = tr.points[tr.points.length - 1];
    const c = at(100, 0);
    // Came from the north: the circle starts and ends on its north side.
    expect(distanceM(c.x, c.y, end.lat, end.lon)).toBeCloseTo(30, 0);
    expect(end.lat).toBeGreaterThan(c.x);
    const mid = poseAt(tr, h, (end.t + tr.points.find((p) => p.phase === "hold")!.t) / 2)!;
    expect(distanceM(c.x, c.y, mid.lat, mid.lon)).toBeCloseTo(30, 0);
    expect(mid.lat).toBeLessThan(c.x);
  });
});

describe("headings", () => {
  const items = [home(), takeoff(10), wp(100, 0, 10), wp(100, 100, 10), rtl()];
  it("faces the next waypoint, and holds it during RTL (ArduCopter WP_YAW_BEHAVIOR 2)", () => {
    const { tr } = track(items);
    const h = trackHeadings(tr, "nextWpHoldRtl");
    expect(poseAt(tr, h, 10)!.heading).toBeCloseTo(0, 0);
    expect(poseAt(tr, h, 20)!.heading).toBeCloseTo(90, 0);
    const back = tr.points.findIndex((p) => p.phase === "ret");
    expect(poseAt(tr, h, tr.points[back].t + 1)!.heading).toBeCloseTo(90, 0);
    // Facing the next waypoint without the RTL rule: turns home.
    const h1 = trackHeadings(tr, "nextWp");
    expect(poseAt(tr, h1, tr.points[back].t + 1)!.heading).toBeCloseTo(225, 0);
  });
  it("never turns with WP_YAW_BEHAVIOR 0", () => {
    const { tr } = track(items);
    const h = trackHeadings(tr, "fixed");
    expect(new Set(h.map((v) => Math.round(v)))).toEqual(new Set([0]));
  });
  it("reads the vehicle's rule", () => {
    expect(yawRule({}, "ardupilot", "copter")).toBe("nextWpHoldRtl");
    expect(yawRule({ WP_YAW_BEHAVIOR: { value: 0 } }, "ardupilot", "copter")).toBe("fixed");
    expect(yawRule({ WP_YAW_BEHAVIOR: { value: 3 } }, "ardupilot", "copter")).toBe("course");
    expect(yawRule({}, "px4", "copter")).toBe("nextWp");
    expect(yawRule({ MPC_YAW_MODE: { value: 3 } }, "px4", "copter")).toBe("course");
    expect(yawRule({}, "ardupilot", "plane")).toBe("course");
  });
});

describe("camera", () => {
  const rel = (it: MissionItem) => it.z;
  it("takes DO rows after a navigation row from the next row on", () => {
    const items = [home(), takeoff(10), item(205, { frame: 2, param1: -45, param3: 30 }), wp(100, 0, 10), item(205, { frame: 2, param1: -90 }), wp(0, 0, 10)];
    const order = [1, 2, 3, 4, 5];
    const cs = cameraStates(items, order, rel);
    expect(cs[0].pitch).toBeNull();
    expect(cs[2]).toMatchObject({ pitch: -45, yaw: 30, yawEarth: false });
    expect(cs[4].pitch).toBe(-90);
  });
  it("reads gimbal manager pitch/yaw with its yaw-lock flag and ignores a half-set one", () => {
    const items = [home(), item(1000, { frame: 2, param1: -30, param2: 90, x: 16 }), item(1000, { frame: 2, param1: -60, param2: NaN }), wp(0, 0, 10)];
    const cs = cameraStates(items, [1, 2, 3], rel);
    expect(cs[1]).toMatchObject({ pitch: -30, yaw: 90, yawEarth: true });
    expect(cs[2]).toMatchObject({ pitch: -30, yaw: 90 });
  });
  it("points at the place of an old ROI row whatever its mode, on PX4 only when the mode is a place", () => {
    const items = [home(), item(201, { ...at(0, 100), z: 0 }), wp(0, 0, 50)];
    // Mission Planner writes the mode as 0, and ArduPilot doesn't read it.
    expect(cameraStates(items, [1, 2], rel, "ardupilot")[1].roi).not.toBeNull();
    expect(cameraStates(items, [1, 2], rel)[1].roi).not.toBeNull();
    expect(cameraStates(items, [1, 2], rel, "px4")[1].roi).toBeNull();
    const place = items.map((it) => (it.command === 201 ? { ...it, param1: 3 } : it));
    expect(cameraStates(place, [1, 2], rel, "px4")[1].roi).not.toBeNull();
    // Mode 0 lets go of an earlier target on PX4; INAV doesn't fly the row at all.
    const twice = [...place, ...items.slice(1)];
    expect(cameraStates(twice, [1, 2, 3, 4], rel, "px4")[3].roi).toBeNull();
    expect(cameraStates(place, [1, 2], rel, "inav")[1].roi).toBeNull();
    // No place: the camera is let go.
    const none = [...items, item(201, {}), wp(0, 0, 50)];
    expect(cameraStates(none, [1, 2, 3, 4], rel, "ardupilot")[3].roi).toBeNull();
  });
  it("points at an ROI until ROI none", () => {
    const roi = at(0, 100);
    const items = [home(), item(195, { ...roi, z: 0 }), wp(0, 0, 50), item(197, { frame: 2 }), wp(0, 0, 50)];
    const cs = cameraStates(items, [1, 2, 3, 4], rel);
    expect(cs[1].roi).not.toBeNull();
    expect(cs[3].roi).toBeNull();
    const a = aimAt(cs[1], { lat: HOME.lat, lon: HOME.lon, alt: 100, heading: 0 }, -90);
    expect(a.yaw).toBeCloseTo(90, 0);
    expect(a.pitch).toBeCloseTo(-45, 0);
  });
  it("adds a mount yaw to the nose, keeps a locked one", () => {
    expect(aimAt({ pitch: -20, yaw: 30, yawEarth: false, roi: null }, { lat: 0, lon: 0, alt: 10, heading: 350 }, -90).yaw).toBeCloseTo(20);
    expect(aimAt({ pitch: -20, yaw: 30, yawEarth: true, roi: null }, { lat: 0, lon: 0, alt: 10, heading: 350 }, -90).yaw).toBeCloseTo(30);
    expect(aimAt({ pitch: null, yaw: 0, yawEarth: false, roi: null }, { lat: 0, lon: 0, alt: 10, heading: 0 }, -70).pitch).toBe(-70);
  });
});

describe("footprint", () => {
  it("matches the straight-down footprint", () => {
    const a = aimedFootprint(HOME.lat, HOME.lon, 50, 30, -90, 70, 50)!;
    const b = footprint(HOME.lat, HOME.lon, 50, 30, 70, 50);
    for (let i = 0; i < 4; i++) expect(distanceM(a[i][0], a[i][1], b[i][0], b[i][1])).toBeLessThan(0.01);
  });
  it("reaches further ahead when the camera tilts up", () => {
    const f = aimedFootprint(HOME.lat, HOME.lon, 100, 0, -45, 40, 30)!;
    // Top edge: rays 45 - 15 = 30° below level: 100 / tan 30° ≈ 173 m ahead.
    const topMidLat = (f[0][0] + f[1][0]) / 2;
    expect(distanceM(HOME.lat, HOME.lon, topMidLat, HOME.lon)).toBeCloseTo(100 / Math.tan(Math.PI / 6), -1);
    // Bottom edge: 60° below level.
    const botMidLat = (f[2][0] + f[3][0]) / 2;
    expect(distanceM(HOME.lat, HOME.lon, botMidLat, HOME.lon)).toBeCloseTo(100 / Math.tan(Math.PI / 3), -1);
  });
  it("cuts rays above the horizon at the far edge", () => {
    const f = aimedFootprint(HOME.lat, HOME.lon, 100, 0, 0, 40, 30, 500)!;
    // Cut at 500 m out, measured flat.
    expect(distanceM(HOME.lat, HOME.lon, f[0][0], f[0][1])).toBeCloseTo(500, -1);
    expect(aimedFootprint(HOME.lat, HOME.lon, 0, 0, -90, 40, 30)).toBeNull();
  });
  it("works out the field of view from the sensor", () => {
    const f = cameraFov({ sensorW: 13.2, sensorH: 8.8, focal: 8.8 });
    expect(f.hfov).toBeCloseTo(73.7, 1);
    expect(f.vfov).toBeCloseTo(53.1, 1);
    expect(cameraFov({ sensorW: 13.2, sensorH: 8.8, focal: 8.8 }, true).hfov).toBeCloseTo(53.1, 1);
  });
});

describe("battery", () => {
  it("drains with the flight's average current", () => {
    // 20 A for 180 s = 1000 mAh of 5000.
    expect(batteryAt(180, { capacity: 5000, startPct: 100, amps: 20 })).toBeCloseTo(80);
    expect(batteryAt(180, { capacity: null, startPct: 100, amps: 20 })).toBeNull();
  });
});

describe("preview camera pitch preference", () => {
  /** Load usePreviewPrefs fresh with `saved` as the stored missionPreview prefs. */
  async function prefsWith(saved: object | null) {
    const mem = new Map<string, string>();
    if (saved) mem.set("mavcraft.missionPreview", JSON.stringify(saved));
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => void mem.set(k, v),
      removeItem: (k: string) => void mem.delete(k),
    });
    vi.resetModules();
    const { usePreviewPrefs } = await import("./missionPreview");
    return usePreviewPrefs.getState();
  }
  afterEach(() => vi.unstubAllGlobals());

  it("starts at -15° with nothing saved", async () => {
    expect((await prefsWith(null)).camPitch).toBe(-15);
  });

  it("ignores the old saved pitch (-90 default) but keeps the other settings", async () => {
    const p = await prefsWith({ speed: 30, pitch: -90, camera: false, shots: true });
    expect(p.camPitch).toBe(-15);
    expect(p.speed).toBe(30);
    expect(p.camera).toBe(false);
  });

  it("keeps a pitch the user picked", async () => {
    expect((await prefsWith({ camPitch: -45 })).camPitch).toBe(-45);
  });
});
