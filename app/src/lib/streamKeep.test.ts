import { beforeEach, describe, expect, it, vi } from "vitest";
import { useResumed } from "./resumed";
import { core } from "./core";
import { useApp } from "./store";
import { keptRecording, openStream, type StreamIo } from "./streamKeep";
import { setMinimized, stopVideo } from "./video";

const url = "udp://0.0.0.0:5600";
const wire = (kind: number, body: unknown) => {
  const b = new TextEncoder().encode(JSON.stringify(body));
  const out = new Uint8Array(b.length + 1);
  out[0] = kind;
  out.set(b, 1);
  return out.buffer;
};
const config = wire(0, { codec: "avc1.42c01f" });
const playing = wire(2, { code: "video.playing" });
const frame = new Uint8Array([1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 9]).buffer;

/** A core that hands out ids and lets the test send messages to the newest stream. */
function fakeCore() {
  let id = 0;
  const feeds: ((b: ArrayBuffer) => void)[] = [];
  const io = {
    start: vi.fn(async (_url: string, onMessage: (b: ArrayBuffer) => void) => (feeds.push(onMessage), ++id)),
    stop: vi.fn(async () => "/v/a.mp4"),
    audio: vi.fn(async () => {}),
  } satisfies StreamIo;
  return { io, send: (b: ArrayBuffer) => feeds[feeds.length - 1](b) };
}
const flush = () => new Promise((r) => setTimeout(r));
const record = () => useApp.getState().set({ recording: { [url]: { since: 1, path: "/v/a.mp4" } } });
const setup = async () => {
  const core = fakeCore();
  const got: ArrayBuffer[] = [];
  const view = openStream(url, (b) => got.push(b), false, core.io);
  await flush();
  core.send(config);
  core.send(playing);
  return { ...core, got, view };
};

describe("a recording camera whose view goes away", () => {
  beforeEach(async () => {
    useApp.getState().set({ recording: {}, detached: [] });
    useApp.getState().setSettings({ videoUrl: url, videoAutoStart: true, videoTiles: [], minimized: [] });
    await flush();
  });

  it("goes on in the same stream, and the next view takes it over", async () => {
    const { io, send, got, view } = await setup();
    record();
    setMinimized("mainPanel", true);
    view.close();
    await flush();
    expect(keptRecording(url)).toBe(true);
    expect(io.stop).not.toHaveBeenCalled();
    expect(useApp.getState().recording[url]).toBeTruthy();
    send(frame);
    expect(got).toEqual([config, playing]);

    const next: ArrayBuffer[] = [];
    const again = openStream(url, (b) => next.push(b), true, io);
    expect(io.start).toHaveBeenCalledTimes(1);
    expect(await again.started).toBe(1);
    // What a new decoder needs first, then the frames.
    send(frame);
    expect(next).toEqual([config, playing, frame]);
    expect(io.audio).toHaveBeenLastCalledWith(1, true);
    expect(keptRecording(url)).toBe(false);
    useApp.getState().set({ recording: {} });
    again.close();
  });

  it("stops at once without a recording", async () => {
    const { io, view } = await setup();
    view.close();
    expect(io.stop).toHaveBeenCalledWith(1);
    expect(keptRecording(url)).toBe(false);
  });

  it("ends when the recording is stopped, the video is stopped, or the camera moves to its own window", async () => {
    const ways = [
      () => useApp.getState().set({ recording: {} }),
      () => stopVideo(),
      () => useApp.getState().set({ detached: [url] }),
    ];
    for (const way of ways) {
      useApp.getState().set({ detached: [] });
      useApp.getState().setSettings({ videoAutoStart: true });
      const { io, view } = await setup();
      record();
      view.close();
      expect(keptRecording(url)).toBe(true);
      way();
      await flush();
      expect(io.stop).toHaveBeenCalledWith(1);
      expect(keptRecording(url)).toBe(false);
      expect(useApp.getState().recording).toEqual({});
    }
  });

  it("ends when the file can't be written, and when the core stops the stream", async () => {
    for (const code of ["video.recordError", "video.tooMany"]) {
      const { send, view } = await setup();
      record();
      view.close();
      send(wire(2, { code }));
      await flush();
      expect(keptRecording(url)).toBe(false);
      expect(useApp.getState().recording).toEqual({});
    }
  });

  it("clears the recording when its file can't be written, whoever has the stream", async () => {
    const { send, got, view } = await setup();
    record();
    send(wire(2, { code: "video.recordError", detail: "disk full" }));
    expect(useApp.getState().recording).toEqual({});
    expect(useApp.getState().recordFailed).toBe(true);
    // Reported here once: a view or an off-screen stream has nothing to add.
    expect(got).toEqual([config, playing]);
    view.close();
  });

  it("ends when closed for good", async () => {
    const { io, view } = await setup();
    record();
    view.close(true);
    expect(io.stop).toHaveBeenCalledWith(1);
    expect(keptRecording(url)).toBe(false);
  });

  it("starts over and records on when the app comes back from the background", async () => {
    const recordCall = vi.spyOn(core, "videoRecord").mockResolvedValue("/v/b.mp4");
    const { io, view } = await setup();
    record();
    view.close();
    useResumed.setState({ times: 1 });
    expect(io.stop).toHaveBeenCalledWith(1);
    await flush();
    await flush();
    expect(io.start).toHaveBeenCalledTimes(2);
    expect(recordCall).toHaveBeenCalledWith(2, true, expect.anything(), null);
    expect(useApp.getState().recording[url]?.path).toBe("/v/b.mp4");
    expect(keptRecording(url)).toBe(true);
    useApp.getState().set({ recording: {} });
    await flush();
    expect(io.stop).toHaveBeenCalledWith(2);
    recordCall.mockRestore();
  });
});
