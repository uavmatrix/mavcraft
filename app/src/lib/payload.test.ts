import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { CameraView, GimbalView } from "./core";
import { core } from "./core";
import { fmtDuration, padRates, padSpot, pick, recordState, send } from "./payload";
import { useConfirm } from "./safety";
import { useApp } from "./store";

const gimbal = (over: Partial<GimbalView> = {}): GimbalView => ({
  comp: 1,
  device: 1,
  protocol: "v2",
  pitch_min: -90,
  pitch_max: 30,
  yaw_min: -160,
  yaw_max: 160,
  has_pitch: true,
  has_yaw: true,
  can_retract: true,
  can_neutral: true,
  can_lock: true,
  pitch: null,
  yaw: null,
  locked: false,
  retracted: false,
  controller: null,
  ...over,
});

const camera = (over: Partial<CameraView> = {}): CameraView => ({
  comp: 100,
  device: 0,
  protocol: "v2",
  name: "",
  can_photo: true,
  can_video: true,
  has_modes: false,
  can_zoom: false,
  can_focus: false,
  mode: null,
  zoom: null,
  recording: false,
  recording_ms: 0,
  images: -1,
  settings: "none",
  storage: [],
  hfov: null,
  vfov: null,
  can_track_point: false,
  can_track_rect: false,
  can_track_geo: false,
  tracking: { requested: null, image: null, geo: null },
  ...over,
});

beforeEach(() => {
  invoke.mockClear();
  useConfirm.setState({ pending: null });
  useApp.setState({ toasts: [] } as never);
});

describe("payload helpers", () => {
  it("formats recording time", () => {
    expect(fmtDuration(0)).toBe("0:00");
    expect(fmtDuration(65_400)).toBe("1:05");
    expect(fmtDuration(3_723_000)).toBe("1:02:03");
    expect(fmtDuration(-5)).toBe("0:00");
  });

  it("turns the pad into rates with a deadzone and a curve", () => {
    expect(padRates(0, 0)).toEqual({ pitch: 0, yaw: 0 });
    expect(padRates(0.1, -0.1)).toEqual({ pitch: 0, yaw: 0 });
    expect(padRates(1, -1)).toEqual({ pitch: -60, yaw: 60 });
    // Past full deflection is full deflection.
    expect(padRates(2, 0).yaw).toBe(60);
    const half = padRates(0.56, 0).yaw;
    expect(half).toBeGreaterThan(0);
    expect(half).toBeLessThan(30);
  });

  it("places the gimbal on its range", () => {
    expect(padSpot(gimbal())).toBeNull();
    expect(padSpot(gimbal({ pitch: 30, yaw: -160 }))).toEqual({ x: 0, y: 0 });
    expect(padSpot(gimbal({ pitch: -90, yaw: 160 }))).toEqual({ x: 1, y: 1 });
    // Pitch only: centred left to right.
    expect(padSpot(gimbal({ pitch: -30, has_yaw: false }))).toEqual({ x: 0.5, y: 0.5 });
  });

  it("keeps the chosen part while it is there", () => {
    const a = gimbal({ comp: 1, device: 1 });
    const b = gimbal({ comp: 154, device: 154 });
    expect(pick([a, b], { comp: 154, device: 154 })).toBe(b);
    expect(pick([a, b], { comp: 9, device: 9 })).toBe(a);
    expect(pick([], null)).toBeNull();
  });

  it("only offers recording to cameras that record", () => {
    expect(recordState(null)).toBeNull();
    expect(recordState(camera({ can_video: false }))).toBeNull();
    expect(recordState(camera())).toBe("start");
    expect(recordState(camera({ recording: true }))).toBe("stop");
  });
});

describe("payload commands", () => {
  it("go out without asking, even while armed", async () => {
    useApp.setState({ t: { sysid: 1, armed: true } } as never);
    const ref = { comp: 1, device: 1 };
    expect(await send(() => core.gimbalPoint(ref, -90, 0, false, true))).toBe(true);
    expect(useConfirm.getState().pending).toBeNull();
    expect(invoke).toHaveBeenCalledWith("gimbal_point", { part: ref, pitch: -90, yaw: 0, lock: false, wait: true });
  });

  it("show the core's refusal", async () => {
    invoke.mockRejectedValueOnce({ code: "not_for_vehicle", detail: "gimbal" });
    expect(await send(() => core.cameraPhoto({ comp: 1, device: 0 }))).toBe(false);
    expect(useApp.getState().toasts.length).toBe(1);
  });
});
