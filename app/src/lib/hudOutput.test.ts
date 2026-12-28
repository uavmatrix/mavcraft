import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./vehicleInvoke", () => ({ invoke: vi.fn(async (cmd: string) => (cmd === "hud_out_stop" ? [] : null)) }));

import { encoderCodecs, fitRect, outputSize, restAfter, rtspUrls, setHudVideoSource, shownSize, startHudOutput, startOptions, stopHudOutput, useHudOut, useHudOutPrefs, validTarget, wireConfig, wireFrame } from "./hudOutput";
import { useApp } from "./store";

describe("hud output", () => {
  it("sizes the frame to the video's shape, even numbers, 16:9 without video", () => {
    expect(outputSize(1920, 1080, 720)).toEqual({ w: 1280, h: 720 });
    expect(outputSize(640, 480, 480)).toEqual({ w: 640, h: 480 });
    expect(outputSize(0, 0, 1080)).toEqual({ w: 1920, h: 1080 });
    // Odd shapes round to even pixels.
    expect(outputSize(1000, 750, 481).w % 2).toBe(0);
    // A very wide picture never makes a frame wider than 16:9.
    expect(outputSize(4000, 1000, 720).w).toBe(1280);
  });

  it("leaves the window alone after a slow frame", () => {
    expect(restAfter(5)).toBe(0);
    // 100 ms of drawing gets at least three times that for the app.
    expect(restAfter(100)).toBeGreaterThan(300);
  });

  it("letterboxes the video into the frame", () => {
    expect(fitRect(1280, 720, 1280, 720)).toEqual({ x: 0, y: 0, w: 1280, h: 720 });
    const r = fitRect(640, 480, 1280, 720);
    expect(r.h).toBe(720);
    expect(r.w).toBe(960);
    expect(r.x).toBe(160);
  });

  it("sends the picture in the shape picked for its stream", () => {
    vi.stubGlobal("HTMLVideoElement", class {});
    const app = useApp.getState();
    const { videoUrl, videoAspect } = app.settings;
    const pal = { width: 720, height: 480 } as HTMLCanvasElement;
    app.setSettings({ videoUrl: "udp://0.0.0.0:5600", videoAspect: { "udp://0.0.0.0:5600": 4 / 3, "rtsp://cam/2": 16 / 9 } });
    expect(outputSize(...shownSize(pal), 480)).toEqual({ w: 640, h: 480 });
    expect(shownSize(pal, "rtsp://cam/2")[0]).toBeCloseTo(853.3, 1);
    expect(shownSize(pal, "rtsp://cam/3")).toEqual([720, 480]);
    // The main view can show another stream than the main one in the settings.
    const main = () => pal;
    setHudVideoSource("rtsp://cam/2", main, true);
    expect(shownSize(pal)[0]).toBeCloseTo(853.3, 1);
    setHudVideoSource("rtsp://cam/2", null, true, main);
    app.setSettings({ videoUrl, videoAspect });
    vi.unstubAllGlobals();
  });

  it("asks for a level that fits the frame", () => {
    expect(encoderCodecs(1280, 720)[0]).toBe("avc1.64001f");
    expect(encoderCodecs(1920, 1080)[0]).toBe("avc1.640028");
    expect(encoderCodecs(1920, 1080)).toContain("avc1.42e028");
  });

  it("builds RTSP links for this computer or its networks", () => {
    expect(rtspUrls(8554, "/hud/", false, ["192.168.1.5"])).toEqual(["rtsp://127.0.0.1:8554/hud"]);
    expect(rtspUrls(8554, "hud", true, ["192.168.1.5", "fd00::1"])).toEqual(["rtsp://192.168.1.5:8554/hud", "rtsp://[fd00::1]:8554/hud"]);
    expect(rtspUrls(9000, "hud", true, [])).toEqual(["rtsp://127.0.0.1:9000/hud"]);
  });

  it("checks the UDP target", () => {
    expect(validTarget("127.0.0.1:5700")).toBe(true);
    expect(validTarget(" gcs.local:5600 ")).toBe(true);
    expect(validTarget("[::1]:5600")).toBe(true);
    expect(validTarget("127.0.0.1")).toBe(false);
    expect(validTarget("127.0.0.1:0")).toBe(false);
    expect(validTarget("127.0.0.1:70000")).toBe(false);
  });

  it("passes only what is turned on to the core", () => {
    const p = { ...useHudOutPrefs.defaults, udp: true, rtsp: false, record: true };
    expect(startOptions(p, null, "mkv", 1024)).toEqual({ udp: "127.0.0.1:5700", rtsp: null, record: "mkv", maxMb: 1024, tap: null });
    const q = { ...useHudOutPrefs.defaults, rtspLan: true };
    expect(startOptions(q, "udp://0.0.0.0:5600", "mp4", 5)).toEqual({ udp: null, rtsp: { port: 8554, lan: true, path: "hud" }, record: null, maxMb: null, tap: "udp://0.0.0.0:5600" });
  });

  it("speaks the video channel's binary form", () => {
    const c = wireConfig("avc1.64001f", new Uint8Array([1, 2, 3]), 1280, 720);
    expect(c[0]).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(c.slice(1)))).toEqual({ codec: "avc1.64001f", description: [1, 2, 3], width: 1280, height: 720 });
    const f = wireFrame(true, 1_234_567, new Uint8Array([9, 8]));
    expect([...f.slice(0, 2)]).toEqual([1, 1]);
    expect(new DataView(f.buffer).getBigInt64(2, true)).toBe(1_234_567n);
    expect([...f.slice(10)]).toEqual([9, 8]);
  });
});

describe("video only, when its view goes", () => {
  const url = "udp://0.0.0.0:5600";
  const get = () => null;
  beforeEach(() => vi.useFakeTimers());
  afterEach(async () => {
    await stopHudOutput();
    setHudVideoSource(url, null, false, get);
    vi.useRealTimers();
  });
  const startOnFly = async () => {
    setHudVideoSource(url, get, true);
    useHudOutPrefs.getState().set({ content: "video", rtsp: true });
    await startHudOutput();
    expect(useHudOut.getState().running).toBe(true);
    // Another page than Fly opens: the main view goes.
    setHudVideoSource(url, null, true, get);
  };

  it("goes on while the stream is kept running off screen", async () => {
    await startOnFly();
    setHudVideoSource(url, get, false);
    await vi.advanceTimersByTimeAsync(8000);
    expect(useHudOut.getState()).toMatchObject({ running: true, error: null });
  });

  it("stops once the stream runs nowhere", async () => {
    await startOnFly();
    await vi.advanceTimersByTimeAsync(8000);
    expect(useHudOut.getState().running).toBe(false);
    expect(useHudOut.getState().error).toBeTruthy();
  });
});
