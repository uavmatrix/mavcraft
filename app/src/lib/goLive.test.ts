import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: [string, unknown][] = [];
const answers: Record<string, unknown> = {};
vi.mock("./vehicleInvoke", () => ({
  invoke: vi.fn(async (cmd: string, args?: unknown) => {
    calls.push([cmd, args]);
    return answers[cmd] ?? null;
  }),
}));

import { liveOptions, problemText, readSrt, splitRtmp, startGoLive, stopGoLive, useGoLive, useGoLivePrefs, validRtmpUrl, validSrtHost } from "./goLive";
import { useApp } from "./store";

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
    expect(["h/live", "https://h/live", "rtmp://", "rtmp://u:p@h/live", "rtmp://h/a b"].map(validRtmpUrl)).toEqual([false, false, false, false, false]);
  });
  it("finds the key at the end of a whole RTMP address", () => {
    expect(splitRtmp("rtmp://h/live/abc?sig=1")).toEqual({ url: "rtmp://h/live", key: "abc?sig=1" });
    expect(splitRtmp("rtmps://h:443/app/room/abc")).toEqual({ url: "rtmps://h:443/app/room", key: "abc" });
    expect(splitRtmp("rtmp://h/live")).toBeNull();
    expect(splitRtmp("rtmp://h/live/")).toBeNull();
  });
});

describe("starting", () => {
  beforeEach(() => {
    stopGoLive();
    useGoLivePrefs.getState().reset();
    calls.length = 0;
    for (const k of Object.keys(answers)) delete answers[k];
    useApp.setState((s) => ({ settings: { ...s.settings, videoUrl: "udp://0.0.0.0:5600" } }));
  });
  const names = () => calls.map((c) => c[0]);

  it("never puts a key in the options or the saved settings", () => {
    const o = liveOptions({ ...useGoLivePrefs.defaults, service: "srt", srtHost: "h:9000" }, null);
    expect(o).toEqual({ service: "srt", url: "srt://h:9000", latencyMs: 200, tap: null });
    expect(Object.keys(useGoLivePrefs.defaults).join()).not.toMatch(/key|pass|secret|streamId/i);
  });

  it("asks for the key before anything is sent", async () => {
    await startGoLive();
    expect(names()).not.toContain("live_start");
    expect(useGoLive.getState()).toMatchObject({ running: false, starting: false, error: "Enter the stream key first" });
  });

  it("moves the key of a whole address to the keychain", async () => {
    useGoLivePrefs.getState().set({ service: "rtmp", rtmpUrl: "rtmp://h/live/abc", content: "video" });
    await startGoLive();
    expect(calls).toContainEqual(["live_secret_set", { id: "rtmp.key", value: "abc" }]);
    expect(useGoLivePrefs.getState().rtmpUrl).toBe("rtmp://h/live");
    expect(calls.at(-1)).toEqual(["live_start", { opts: { service: "rtmp", url: "rtmp://h/live", latencyMs: 200, tap: "udp://0.0.0.0:5600" } }]);
    expect(useGoLive.getState().running).toBe(true);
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

  it("has words for a problem, and shows the code of one it doesn't know", () => {
    expect(problemText({ code: "tls", detail: "expired" })).toBe("The server's certificate can't be trusted (expired)");
    expect(problemText({ code: "new", detail: null })).toBe("new");
  });
});
