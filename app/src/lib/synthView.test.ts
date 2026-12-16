import { describe, expect, it } from "vitest";
import { cameraAxes, hudPitch, hudScale, isSynthView, matchHud, servoTilt, SYNTH_VIEW, vfovOf, type Vec3 } from "./synthView";

const close = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));
const D = Math.PI / 180;

describe("cameraAxes", () => {
  it("looks north, level, up is up", () => {
    const { forward, up } = cameraAxes(0, 0, 0, 0);
    close(forward, [0, 1, 0]);
    close(up, [0, 0, 1]);
  });

  it("follows the heading", () => {
    close(cameraAxes(90, 0, 0, 0).forward, [1, 0, 0]);
    close(cameraAxes(180, 0, 0, 0).forward, [0, -1, 0]);
  });

  it("nose up looks up", () => {
    const { forward, up } = cameraAxes(0, 30 * D, 0, 0);
    close(forward, [0, Math.cos(30 * D), Math.sin(30 * D)]);
    close(up, [0, -Math.sin(30 * D), Math.cos(30 * D)]);
  });

  it("a down-tilted camera adds to the pitch when wings are level", () => {
    close(cameraAxes(0, 10 * D, 0, -40).forward, cameraAxes(0, -30 * D, 0, 0).forward);
  });

  it("rolling right tips the camera's up to the right", () => {
    const { forward, up } = cameraAxes(0, 0, 30 * D, 0);
    close(forward, [0, 1, 0]);
    close(up, [Math.sin(30 * D), 0, Math.cos(30 * D)]);
  });

  it("a tilt while banked swings the view sideways, not straight down", () => {
    // 90° right bank, camera tilted 90° down (along the body z): it looks out to the left, west.
    const f = cameraAxes(0, 0, 90 * D, -90).forward;
    close(f, [-1, 0, 0]);
  });

  it("a stabilised gimbal ignores roll and pitch and turns with its yaw", () => {
    const { forward, up } = cameraAxes(0, 20 * D, 40 * D, -45, true, 90);
    close(forward, [Math.cos(45 * D), 0, -Math.sin(45 * D)]);
    expect(up[2]).toBeGreaterThan(0);
    expect(up[1]).toBeCloseTo(0, 6);
  });

  it("axes stay unit length and square to each other", () => {
    const { forward: f, up: u } = cameraAxes(123, 0.3, -0.7, -25);
    expect(Math.hypot(...f)).toBeCloseTo(1, 9);
    expect(Math.hypot(...u)).toBeCloseTo(1, 9);
    expect(f[0] * u[0] + f[1] * u[1] + f[2] * u[2]).toBeCloseTo(0, 9);
  });
});

describe("field of view", () => {
  it("matches the HUD ladder: degrees across the view", () => {
    const { pxPerDeg, horizonDy } = hudScale(560, 360);
    expect(pxPerDeg).toBeCloseTo(5.2);
    expect(horizonDy).toBeCloseTo(8);
    const m = matchHud(560, 360);
    expect(m.extra).toBeCloseTo(16);
    // Focal length = the HUD's pixels per radian.
    const f = 188 / Math.tan(((m.vfov / 2) * Math.PI) / 180);
    expect(f).toBeCloseTo((5.2 * 180) / Math.PI, 6);
  });

  // Where the terrain camera draws the horizon (px from the view centre, which
  // sits on the HUD's horizon point) versus where the HUD draws it.
  for (const [w, h] of [
    [560, 360],
    [1514, 682],
    [560, 720],
    [380, 900],
  ]) {
    it(`horizon on the HUD's at any pitch, ${w}×${h}`, () => {
      const { pxPerDeg } = hudScale(w, h);
      const m = matchHud(w, h);
      const f = (h + m.extra) / 2 / Math.tan(((m.vfov / 2) * Math.PI) / 180);
      for (const deg of [-60, -30, -20, -5, 0, 7, 20, 45, 80]) {
        const cam = hudPitch((deg * Math.PI) / 180);
        expect(f * Math.tan(cam)).toBeCloseTo(deg * pxPerDeg, 6);
      }
    });
  }

  it("the camera's own pitch follows the vehicle's", () => {
    expect(hudPitch(0)).toBe(0);
    expect(hudPitch(0.1)).toBeCloseTo(0.0997, 4);
    expect(hudPitch(-0.5)).toBeLessThan(0);
  });

  it("scales with the smaller side", () => {
    // Wide: the height decides, so the vertical fov stays the same.
    expect(matchHud(1120, 360).vfov).toBeCloseTo(matchHud(560, 360).vfov);
    // Tall: the width decides, more degrees fit vertically.
    expect(matchHud(560, 720).vfov).toBeGreaterThan(matchHud(560, 360).vfov);
  });

  it("horizontal to vertical", () => {
    expect(vfovOf(90, 1)).toBeCloseTo(90);
    expect(vfovOf(90, 16 / 9)).toBeCloseTo(58.7, 1);
  });
});

describe("servoTilt", () => {
  const p = { pwmLow: 1000, pwmHigh: 2000, tiltAtLow: -90, tiltAtHigh: 0 };
  it("maps between the two points and clamps", () => {
    expect(servoTilt(1000, p)).toBe(-90);
    expect(servoTilt(1500, p)).toBe(-45);
    expect(servoTilt(2000, p)).toBe(0);
    expect(servoTilt(2100, p)).toBe(0);
    expect(servoTilt(900, p)).toBe(-90);
  });
  it("works with reversed servos", () => {
    expect(servoTilt(1250, { ...p, pwmLow: 2000, pwmHigh: 1000 })).toBe(-22.5);
  });
  it("no signal is no tilt", () => {
    expect(servoTilt(0, p)).toBeNull();
    expect(servoTilt(undefined, p)).toBeNull();
    expect(servoTilt(1500, { ...p, pwmHigh: 1000 })).toBeNull();
  });
});

it("knows its own url", () => {
  expect(isSynthView(SYNTH_VIEW)).toBe(true);
  expect(isSynthView("rtsp://x")).toBe(false);
});
