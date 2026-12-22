import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: [string, unknown][] = [];
const answers: Record<string, unknown> = {};
vi.mock("./vehicleInvoke", () => ({ invoke: vi.fn() }));

import { liveOptions, problemText, readSrt, saveServer, setLiveSound, splitRtmp, startGoLive, stopGoLive, useGoLive, useGoLivePrefs, validRtmpUrl, validSrtHost } from "./goLive";
import { wirePcm } from "./liveMic";
import { useApp } from "./store";
import { invoke } from "./vehicleInvoke";

describe("addresses", () => {
  it("takes a pasted SRT address apart", () => {
    expect(readSrt("srt://10.0.0.5:9000?mode=caller&streamid=publish%3Acam&passphrase=0123456789&latency=400")).toEqual({
      host: "10.0.0.5:9000",
      streamId: "publish:cam",
      passphrase: "0123456789",
      latencyMs: 400,
    });
    expect(readSrt(" host.example:9000/ ")).toEqual({ host: "host.example:9000" });
  });
  it("checks them", () => {
    expect(["10.0.0.5:9000", "[fd00::1]:9000", "a.b:1"].map(validSrtHost)).toEqual([true, true, true]);
    expect(["10.0.0.5", "a:0", "a:70000", "a b:1", ""].map(validSrtHost)).toEqual([false, false, false, false, false]);
    expect(["rtmp://h/live", "rtmps://h:443/app/", "RTMP://h"].map(validRtmpUrl)).toEqual([true, true, true]);
    expect(["h/live", "https://h/live", "rtmp://", "rtmp://u:p@h/live", "rtmp://h/a b", "rtmp://h/a?token=x"].map(validRtmpUrl)).toEqual([false, false, false, false, false, false]);
  });
  it("finds the key at the end of a whole RTMP address", () => {
    expect(splitRtmp("rtmp://h/live/abc?sig=1")).toEqual({ url: "rtmp://h/live", key: "abc?sig=1" });
    expect(splitRtmp("rtmps://h:443/app/room/abc")).toEqual({ url: "rtmps://h:443/app/room", key: "abc" });
    expect(splitRtmp("rtmp://h/live")).toBeNull();
    expect(splitRtmp("rtmp://h/live/")).toBeNull();
  });
});

describe("starting", () => {
  /** Everything the settings held, as they are saved on every change. */
  const saved: string[] = [];
  useGoLivePrefs.subscribe((p) => saved.push(JSON.stringify(p)));
  beforeEach(() => {
    vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
      calls.push([cmd, args]);
      return (answers[cmd] ?? null) as never;
    });
    stopGoLive();
    useGoLivePrefs.getState().reset();
    calls.length = 0;
    saved.length = 0;
    for (const k of Object.keys(answers)) delete answers[k];
    useApp.setState((s) => ({ settings: { ...s.settings, videoUrl: "udp://0.0.0.0:5600" } }));
  });
  const names = () => calls.map((c) => c[0]);

  it("never puts a key in the options or the saved settings", () => {
    const o = liveOptions({ ...useGoLivePrefs.defaults, service: "srt", srtHost: "h:9000" }, null);
    expect(o).toEqual({ service: "srt", url: "srt://h:9000", latencyMs: 200, tap: null, sound: null });
    expect(Object.keys(useGoLivePrefs.defaults).join()).not.toMatch(/key|pass|secret|streamId/i);
  });

  it("asks for the key before anything is sent", async () => {
    await startGoLive();
    expect(names()).not.toContain("live_start");
    expect(useGoLive.getState()).toMatchObject({ running: false, starting: false, error: "Enter the stream key first" });
  });

  it("moves the key of a whole address to the keychain, and waits for it", async () => {
    answers.live_secret_has = "keychain";
    useGoLivePrefs.getState().set({ service: "rtmp", content: "video" });
    void saveServer("rtmp", "rtmp://h/live/abc");
    await startGoLive();
    expect(saved.join()).not.toContain("abc");
    expect(calls).toContainEqual(["live_secret_set", { id: "rtmp.key", value: "abc" }]);
    expect(useGoLivePrefs.getState().rtmpUrl).toBe("rtmp://h/live");
    expect(calls.at(-1)).toEqual(["live_start", { opts: { service: "rtmp", url: "rtmp://h/live", latencyMs: 200, tap: "udp://0.0.0.0:5600", sound: "udp://0.0.0.0:5600" } }]);
    expect(useGoLive.getState().running).toBe(true);
  });

  it("waits for every secret of a pasted SRT address", async () => {
    useGoLivePrefs.getState().set({ service: "srt", content: "video" });
    void saveServer("srt", "srt://h:9000?streamid=cam&passphrase=0123456789");
    await startGoLive();
    expect(names().filter((n) => /set|start/.test(n))).toEqual(["live_secret_set", "live_secret_set", "live_start"]);
    expect(saved.join()).not.toMatch(/0123456789|cam/);
  });

  it("a start cancelled by stopping can't end the next one", async () => {
    answers.live_secret_has = "keychain";
    useGoLivePrefs.getState().set({ content: "video" });
    let slow = () => {};
    vi.mocked(invoke).mockImplementation(async (cmd: string) => {
      calls.push([cmd, null]);
      if (cmd === "live_start" && names().filter((n) => n === cmd).length === 1) await new Promise<void>((r) => (slow = r));
      return (answers[cmd] ?? null) as never;
    });
    const first = startGoLive();
    await vi.waitFor(() => expect(names()).toContain("live_start"));
    stopGoLive();
    const second = startGoLive();
    await Promise.resolve();
    slow();
    await Promise.all([first, second]);
    expect(names().filter((n) => /start|stop/.test(n)).slice(-3)).toEqual(["live_start", "live_stop", "live_start"]);
    expect(useGoLive.getState().running).toBe(true);
  });

  it("video only: stops at a source it can't send, and says when frames stay away", async () => {
    vi.useFakeTimers();
    answers.live_secret_has = "keychain";
    useGoLivePrefs.getState().set({ content: "video" });
    await startGoLive();
    answers.live_status = { frames: 5, width: 1, height: 1, state: "live", error: null, sent: 1, dropped: 0, slow: false, reconnects: 0, rttMs: null, resent: null };
    await vi.advanceTimersByTimeAsync(2100);
    expect(useGoLive.getState().noVideo).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(useGoLive.getState().noVideo).toBe(true);
    useApp.setState((s) => ({ settings: { ...s.settings, videoUrl: "capture:cam" } }));
    await vi.advanceTimersByTimeAsync(1100);
    expect(useGoLive.getState()).toMatchObject({ running: false, error: "Video only needs an RTSP or RTP/UDP stream playing in the main view." });
    vi.useRealTimers();
  });

  it("stopping while it starts leaves nothing running", async () => {
    answers.live_secret_has = "keychain";
    useGoLivePrefs.getState().set({ content: "video" });
    const start = startGoLive();
    stopGoLive();
    await start;
    expect(useGoLive.getState()).toMatchObject({ running: false, starting: false });
    expect(names().lastIndexOf("live_stop")).toBeGreaterThan(names().lastIndexOf("live_start"));
  });

  it("shows why the server refused and stops, and only then", async () => {
    vi.useFakeTimers();
    answers.live_secret_has = "keychain";
    useGoLivePrefs.getState().set({ content: "video" });
    await startGoLive();
    const st = { frames: 1, width: 1, height: 1, sent: 1, dropped: 0, slow: false, reconnects: 0, rttMs: null, resent: null };
    answers.live_status = { ...st, state: "retrying", error: { code: "dns", detail: null } };
    await vi.advanceTimersByTimeAsync(5000);
    expect(useGoLive.getState()).toMatchObject({ running: true, since: 0 });
    answers.live_status = { ...st, state: "failed", error: { code: "key", detail: "BadName" } };
    await vi.advanceTimersByTimeAsync(1100);
    expect(useGoLive.getState()).toMatchObject({ running: false, error: "The server refused the stream. Check the stream key (BadName)" });
    vi.useRealTimers();
  });

  it("follows the main video to another stream", async () => {
    vi.useFakeTimers();
    answers.live_secret_has = "keychain";
    useGoLivePrefs.getState().set({ content: "video" });
    await startGoLive();
    answers.live_status = { frames: 1, width: 1, height: 1, state: "live", error: null, sent: 1, dropped: 0, slow: false, reconnects: 0, rttMs: null, resent: null };
    answers.live_retap = true;
    useApp.setState((s) => ({ settings: { ...s.settings, videoUrl: "udp://0.0.0.0:5602" } }));
    await vi.advanceTimersByTimeAsync(3100);
    expect(calls.filter((c) => c[0] === "live_retap")).toEqual([["live_retap", { url: "udp://0.0.0.0:5602" }]]);
    expect(useGoLive.getState().since).toBeGreaterThan(0);
    vi.useRealTimers();
  });

  it("sends the main video's sound and follows it, and turns it off at once", async () => {
    vi.useFakeTimers();
    answers.live_secret_has = "keychain";
    useGoLivePrefs.getState().set({ content: "video" });
    await startGoLive();
    const sounds = () => calls.filter((c) => c[0] === "live_sound").map((c) => (c[1] as { url: string | null }).url);
    answers.live_status = { frames: 1, width: 1, height: 1, state: "live", error: null, sent: 1, dropped: 0, slow: false, reconnects: 0, rttMs: null, resent: null, sound: "on" };
    await vi.advanceTimersByTimeAsync(2100);
    expect(sounds()).toEqual([]);
    useApp.setState((s) => ({ settings: { ...s.settings, videoUrl: "rtsp://cam/2" } }));
    await vi.advanceTimersByTimeAsync(1100);
    setLiveSound(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sounds()).toEqual(["rtsp://cam/2", null]);
    await vi.advanceTimersByTimeAsync(2100);
    setLiveSound(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sounds()).toEqual(["rtsp://cam/2", null, "rtsp://cam/2"]);
    stopGoLive();
    setLiveSound(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(sounds()).toHaveLength(3);
    vi.useRealTimers();
  });

  it("packs a capture device's sound for the core", () => {
    const b = wirePcm(44100, [Float32Array.of(0, 1), Float32Array.of(-1, 0.5)]);
    expect([...b]).toEqual([5, 2, 0x44, 0xac, 0, 0, 0, 0, 0, 0x80, 0xff, 0x7f, 0, 0x40]);
  });

  it("has words for a problem, and shows the code of one it doesn't know", () => {
    expect(problemText({ code: "tls", detail: "expired" })).toBe("The server's certificate can't be trusted (expired)");
    expect(problemText({ code: "new", detail: null })).toBe("new");
  });
});
