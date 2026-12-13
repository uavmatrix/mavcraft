import { describe, expect, it, vi } from "vitest";
import { pictureOf, videoViewUrls } from "./hudOutput";
import { keepStream, keptStreams, type KeepIo } from "./shareKeep";

// Node has no DOM: the picture checks only need the class to exist.
(globalThis as { HTMLVideoElement?: unknown }).HTMLVideoElement ??= class {};

const settings = (over: Partial<Parameters<typeof keptStreams>[0]> = {}) => ({
  videoUrl: "udp://0.0.0.0:5600",
  videoAutoStart: true,
  videoTiles: [] as { url: string; x: number; y: number; w: number }[],
  minimized: [] as string[],
  mainView: "map" as "map" | "video",
  ...over,
});
const tile = (url: string) => ({ url, x: 0, y: 0, w: 320 });

describe("share video off the Fly page", () => {
  it("keeps the streams Fly shows, main first, at most three", () => {
    const s = settings({ videoTiles: [tile("rtsp://a/1"), tile("rtsp://b/2"), tile("rtsp://c/3")] });
    expect(keptStreams(s as never, [])).toEqual(["udp://0.0.0.0:5600", "rtsp://a/1", "rtsp://b/2"]);
  });

  it("leaves out minimized, popped-out and stopped streams, like the share does on Fly", () => {
    const s = settings({ videoTiles: [tile("rtsp://a/1"), tile("rtsp://b/2")], minimized: ["mainPanel", "rtsp://a/1"] });
    expect(keptStreams(s as never, [])).toEqual(["rtsp://b/2"]);
    expect(keptStreams(settings() as never, ["udp://0.0.0.0:5600"])).toEqual([]);
    expect(keptStreams(settings({ videoAutoStart: false }) as never, [])).toEqual([]);
  });

  it("keeps the main video when it fills the view even with the panel minimized, and no tiles on a phone", () => {
    const s = settings({ minimized: ["mainPanel"], videoTiles: [tile("rtsp://a/1")] });
    expect(keptStreams({ ...s, mainView: "video" } as never, [])).toEqual(["udp://0.0.0.0:5600", "rtsp://a/1"]);
    expect(keptStreams(s as never, [], { mapDetached: true })).toEqual(["udp://0.0.0.0:5600", "rtsp://a/1"]);
    expect(keptStreams(settings({ videoTiles: [tile("rtsp://a/1")] }) as never, [], { phone: true })).toEqual(["udp://0.0.0.0:5600"]);
  });

  it("only keeps streams that can be decoded with no view (not MJPEG, demo, capture or terrain)", () => {
    const s = settings({
      videoUrl: "http://cam/mjpeg",
      videoTiles: [tile("demo:camera-2"), tile("capture:0"), tile("synthetic:terrain"), tile("udp://0.0.0.0:5601")],
    });
    expect(keptStreams(s as never, [])).toEqual(["udp://0.0.0.0:5601"]);
  });

  it("runs a kept stream off screen and offers its picture once it plays, then stops it", async () => {
    let status: (s: { code: string }) => void = () => {};
    const pushed: ArrayBuffer[] = [];
    let feed: (b: ArrayBuffer) => void = () => {};
    const canvas = { width: 1280, height: 720 } as HTMLCanvasElement;
    const io: KeepIo = {
      canvas: () => canvas,
      sink: (_c, onStatus) => {
        status = onStatus;
        return { push: (b) => pushed.push(b), close: vi.fn() };
      },
      start: async (_url, onMessage) => {
        feed = onMessage;
        return 7;
      },
      stop: vi.fn(async () => null),
    };
    const url = "udp://0.0.0.0:5600";
    const stop = keepStream(url, io);
    await Promise.resolve();
    // Registered like a view on screen, so the share keeps sending it.
    expect(videoViewUrls()).toContain(url);
    expect(pictureOf(url)).toBeNull();
    status({ code: "video.playing" });
    expect(pictureOf(url)).toBe(canvas);
    feed(new ArrayBuffer(4));
    expect(pushed).toHaveLength(1);
    // Stats and sender notices arrive while playing and don't stop the picture.
    status({ code: "video.stats" });
    status({ code: "video.sources" });
    expect(pictureOf(url)).toBe(canvas);
    status({ code: "video.stalled" });
    expect(pictureOf(url)).toBeNull();
    stop();
    expect(videoViewUrls()).not.toContain(url);
    expect(io.stop).toHaveBeenCalledWith(7);
    feed(new ArrayBuffer(4));
    expect(pushed).toHaveLength(1);
  });
});
