import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn(async (..._args: unknown[]) => undefined as unknown);
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { GimbalView, PayloadView, VideoPoint } from "./core";
import { useMapTools, VIDEO_SPOT_KEEP_MS } from "./mapTools";
import { usePayload } from "./payload";
import { useApp } from "./store";
import { locateFrom, spotFrom, videoSpotLabel } from "./videoPoint";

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
  can_retract: false,
  can_neutral: false,
  can_lock: false,
  pitch: -30,
  yaw: 0,
  locked: false,
  retracted: false,
  controller: null,
  ...over,
});

const view = (gimbals: GimbalView[], sysid = 1): PayloadView => ({ sysid, search: "done", gimbals, cameras: [] });
const bind = { sysid: 1, gimbal: null, camera: null, fov: null, tool: "locate" as const };
const point: VideoPoint = { lat: 59.9, lon: 10.7, ground_amsl: 120, dist_m: 69.3, slant_m: 80, bearing: 45, pitch: -30, spread_m: 2.6, ground_offset_m: 0 };

beforeEach(() => {
  invoke.mockReset();
  useApp.getState().setSettings({ videoTapAim: {} });
  useApp.setState({ toasts: [] } as never);
  useMapTools.getState().set({ videoSpot: null, menu: null });
});

describe("locateFrom", () => {
  it("asks the core with the gimbal and field of view, puts the spot on the maps and opens the menu there", async () => {
    usePayload.setState({ view: view([gimbal()]) });
    useApp.getState().setSettings({ videoTapAim: { u: { ...bind, fov: 60 } } });
    invoke.mockImplementation(async (cmd) => (cmd === "video_point" ? { result: "found", ...point } : undefined));
    const spot = await locateFrom("u", 0.5, -0.25, 16 / 9, { x: 300, y: 200 });
    const call = invoke.mock.calls.find((c) => c[0] === "video_point")!;
    expect(call[1]).toMatchObject({ expect: 1, part: { comp: 1, device: 1 }, x: 0.5, y: -0.25, hfov: 60 });
    expect((call[1] as { vfov: number }).vfov).toBeCloseTo(36.0, 0);
    expect(spot).toMatchObject({ lat: 59.9, lon: 10.7, amsl: 120, spread: 2.6, sysid: 1 });
    const s = useMapTools.getState();
    expect(s.videoSpot).toEqual(spot);
    expect(s.menu).toEqual({ x: 300, y: 200, lat: 59.9, lon: 10.7, amsl: 120, video: { spread: 2.6, dist: 69.3 } });
  });

  it("says why when there is no point, and keeps the old spot", async () => {
    usePayload.setState({ view: view([gimbal()]) });
    useApp.getState().setSettings({ videoTapAim: { u: bind } });
    const old = spotFrom(point, 1);
    useMapTools.getState().set({ videoSpot: old });
    invoke.mockImplementation(async (cmd) => (cmd === "video_point" ? { result: "not_found", why: "no_ground" } : undefined));
    expect(await locateFrom("u", 0, -1, 1.5, { x: 0, y: 0 })).toBeNull();
    expect(useApp.getState().toasts.at(-1)?.text).toMatch(/horizon/);
    expect(useMapTools.getState().videoSpot).toEqual(old);
    expect(useMapTools.getState().menu).toBeNull();
  });

  it("asks nothing while another vehicle is shown or the gimbal reports no attitude", async () => {
    useApp.getState().setSettings({ videoTapAim: { u: bind } });
    usePayload.setState({ view: view([gimbal()], 2) });
    expect(await locateFrom("u", 0, 0, 1.5, { x: 0, y: 0 })).toBeNull();
    usePayload.setState({ view: view([gimbal({ pitch: null })]) });
    expect(await locateFrom("u", 0, 0, 1.5, { x: 0, y: 0 })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("video_point", expect.anything());
    expect(useApp.getState().toasts.length).toBe(2);
  });

  it("drops the answer when another vehicle was made active meanwhile", async () => {
    usePayload.setState({ view: view([gimbal()]) });
    useApp.getState().setSettings({ videoTapAim: { u: bind } });
    invoke.mockImplementation(async (cmd) => {
      if (cmd !== "video_point") return undefined;
      usePayload.setState({ view: view([gimbal()], 2) });
      return { result: "found", ...point };
    });
    expect(await locateFrom("u", 0, 0, 1.5, { x: 0, y: 0 })).toBeNull();
    expect(useMapTools.getState().videoSpot).toBeNull();
  });

  it("ignores an older lookup that answers after a newer one", async () => {
    usePayload.setState({ view: view([gimbal()]) });
    useApp.getState().setSettings({ videoTapAim: { u: bind } });
    const answers: ((v: unknown) => void)[] = [];
    invoke.mockImplementation((cmd) => (cmd === "video_point" ? new Promise((res) => answers.push(res)) : Promise.resolve(undefined)));
    const first = locateFrom("u", -0.5, 0, 1.5, { x: 10, y: 10 });
    const second = locateFrom("u", 0.5, 0, 1.5, { x: 20, y: 20 });
    await Promise.resolve();
    answers[1]({ result: "found", ...point, lat: 60 });
    expect(await second).toMatchObject({ lat: 60 });
    answers[0]({ result: "found", ...point, lat: 59 });
    expect(await first).toBeNull();
    expect(useMapTools.getState().videoSpot?.lat).toBe(60);
    expect(useMapTools.getState().menu).toMatchObject({ x: 20, y: 20 });
  });
});

describe("video spot", () => {
  it("label says where it came from and how sure it is", () => {
    expect(videoSpotLabel(spotFrom(point, 1))).toMatch(/video · ±3 m.*\n59\.900000, 10\.700000/s);
    expect(videoSpotLabel(spotFrom({ ...point, spread_m: null }, 1))).not.toMatch(/±/);
  });
  it("is kept for an hour", () => {
    expect(VIDEO_SPOT_KEEP_MS).toBe(3600_000);
  });
});
