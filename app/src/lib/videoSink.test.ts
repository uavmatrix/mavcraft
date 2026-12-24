import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanGpuName, parseSources, statusOnlySink, type DecoderInUse, type VideoStatus } from "./videoSink";

const status = (code: string, detail: string | null) => {
  const json = new TextEncoder().encode(JSON.stringify({ type: "status", code, detail }));
  const b = new Uint8Array(json.length + 1);
  b[0] = 2;
  b.set(json, 1);
  return b.buffer;
};

describe("video senders", () => {
  it("reads the senders of a UDP port", () => {
    const d = JSON.stringify({ port: 5600, shown: "10.144.150.100", sources: ["10.144.150.100", "172.25.30.89"] });
    expect(parseSources(d)).toEqual({ port: 5600, shown: "10.144.150.100", sources: ["10.144.150.100", "172.25.30.89"] });
  });
  it("has nothing to say when one sender is left, or the detail is bad", () => {
    expect(parseSources(JSON.stringify({ port: 5600, shown: "10.0.0.1", sources: ["10.0.0.1"] }))).toBeNull();
    expect(parseSources("nonsense")).toBeNull();
    expect(parseSources(null)).toBeNull();
  });
  it("passes the senders on without touching playback state", () => {
    const seen: VideoStatus[] = [];
    const sink = statusOnlySink((s) => seen.push(s));
    sink.push(status("video.sources", "{}"));
    sink.push(status("video.waiting", null));
    expect(seen.map((s) => s.code)).toEqual(["video.sources"]);
  });
});

describe("decoder errors", () => {
  /** A stand-in for WebCodecs' VideoDecoder: a chunk whose first data byte is 0xee fails. */
  class FakeDecoder {
    static made: FakeDecoder[] = [];
    state: "unconfigured" | "configured" | "closed" = "unconfigured";
    decodeQueueSize = 0;
    hw?: string;
    decoded = 0;
    constructor(private cb: { output: (f: unknown) => void; error: (e: Error) => void }) {
      FakeDecoder.made.push(this);
    }
    static async isConfigSupported(c: VideoDecoderConfig) {
      return { supported: true, config: c };
    }
    configure(c: VideoDecoderConfig) {
      this.state = "configured";
      this.hw = c.hardwareAcceleration;
    }
    decode(chunk: { bytes: Uint8Array }) {
      if (chunk.bytes[0] === 0xee) {
        this.state = "closed";
        this.cb.error(new Error("Decoding error."));
        return;
      }
      this.decoded++;
      this.cb.output({ displayWidth: 2, displayHeight: 2, close() {} });
    }
    close() {
      this.state = "closed";
    }
  }
  class FakeChunk {
    bytes: Uint8Array;
    constructor(init: { data: Uint8Array }) {
      this.bytes = init.data;
    }
  }

  const config = () => {
    const json = new TextEncoder().encode(JSON.stringify({ type: "config", codec: "avc1.42c01f", description: [1], width: 2, height: 2 }));
    const b = new Uint8Array(json.length + 1);
    b[0] = 0;
    b.set(json, 1);
    return b.buffer;
  };
  const frame = (key: boolean, bad = false) => {
    const b = new Uint8Array(12);
    b[0] = 1;
    b[1] = key ? 1 : 0;
    b[10] = bad ? 0xee : 0x65;
    return b.buffer;
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  async function setup() {
    vi.resetModules();
    FakeDecoder.made = [];
    vi.stubGlobal("VideoDecoder", FakeDecoder);
    vi.stubGlobal("EncodedVideoChunk", FakeChunk);
    vi.stubGlobal("window", { VideoDecoder: FakeDecoder });
    const { createVideoSink } = await import("./videoSink");
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement;
    const seen: string[] = [];
    const logs: string[] = [];
    let software = 0;
    const decoders: (DecoderInUse | null)[] = [];
    const sink = createVideoSink(canvas, (s) => seen.push(s.code), { onLog: (m) => logs.push(m), onSoftware: () => software++, onDecoder: (d) => decoders.push(d) });
    sink.push(config());
    await tick();
    return { sink, seen, logs, software: () => software, decoders };
  }

  afterEach(() => vi.unstubAllGlobals());

  it("sets the decoder up again after an error and plays from the next keyframe", async () => {
    const { sink, seen, logs } = await setup();
    sink.push(frame(true));
    sink.push(frame(true, true)); // a damaged keyframe kills the hardware decoder
    expect(seen).toContain("video.decodeError");
    expect(logs[0]).toMatch(/hardware decoder failed/);
    await tick();
    const fresh = FakeDecoder.made.at(-1)!;
    expect(FakeDecoder.made.length).toBe(2);
    expect(fresh.state).toBe("configured");
    sink.push(frame(false)); // waits for a keyframe
    expect(fresh.decoded).toBe(0);
    sink.push(frame(true));
    sink.push(frame(false));
    expect(fresh.decoded).toBe(2);
    expect(seen.at(-1)).toBe("video.playing");
  });

  it("hands sound to the audio player and keeps playing through sound statuses", async () => {
    vi.resetModules();
    vi.stubGlobal("VideoDecoder", FakeDecoder);
    vi.stubGlobal("EncodedVideoChunk", FakeChunk);
    vi.stubGlobal("window", { VideoDecoder: FakeDecoder });
    const { createVideoSink } = await import("./videoSink");
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage() {} }) } as unknown as HTMLCanvasElement;
    const seen: string[] = [];
    const audio: number[] = [];
    const sink = createVideoSink(canvas, (st) => seen.push(st.code), { onAudio: (b) => audio.push(b[0]) });
    sink.push(config());
    await tick();
    sink.push(frame(true));
    sink.push(new Uint8Array([3, ...new TextEncoder().encode("{}")]).buffer);
    sink.push(new Uint8Array([4, 0, 0, 0, 0, 0, 0, 0, 0, 0xfc]).buffer);
    sink.push(status("audio.available", "opus"));
    sink.push(frame(false));
    expect(audio).toEqual([3, 4]);
    // The sound status passes through: the stream stays playing.
    expect(seen).toEqual(["video.playing", "audio.available"]);
  });

  it("says which decoder is in use, and why it moved to software", async () => {
    const { sink, decoders } = await setup();
    expect(sink.decoderInUse()).toEqual({ hardware: true, why: "auto", codec: "avc1.42c01f" });
    for (let i = 0; i < 3; i++) {
      sink.push(frame(true));
      sink.push(frame(true, true));
      await tick();
    }
    expect(sink.decoderInUse()).toEqual({ hardware: false, why: "hwErrors", codec: "avc1.42c01f", error: "Decoding error." });
    // Set-ups again with the same decoder aren't news.
    expect(decoders.length).toBe(2);
    sink.reconfigure();
    await tick();
    expect(sink.decoderInUse()?.why).toBe("auto");
    sink.close();
    expect(decoders.at(-1)).toBeNull();
  });

  it("moves to the software decoder when the hardware one keeps failing", async () => {
    const { sink, software } = await setup();
    expect(FakeDecoder.made[0].hw).toBe("prefer-hardware");
    for (let i = 0; i < 3; i++) {
      sink.push(frame(true));
      sink.push(frame(true, true));
      await tick();
    }
    expect(software()).toBe(1);
    expect(FakeDecoder.made.at(-1)!.hw).toBe("prefer-software");
    sink.push(frame(true));
    expect(FakeDecoder.made.at(-1)!.decoded).toBe(1);
  });

  it("gives up setting up a decoder that fails without ever showing a picture", async () => {
    const { sink } = await setup();
    for (let i = 0; i < 10; i++) {
      sink.push(frame(true, true));
      await tick();
    }
    // The first decoder plus at most five set-ups again.
    expect(FakeDecoder.made.length).toBeLessThanOrEqual(6);
    // Given up: no decoder is reported as in use.
    expect(sink.decoderInUse()).toBeNull();
  });
});

describe("graphics card name", () => {
  it("reads the card from the WebGL renderer string", () => {
    expect(cleanGpuName("ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002503) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe("NVIDIA GeForce RTX 3060");
    expect(cleanGpuName("ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe("Intel UHD Graphics 620");
    expect(cleanGpuName("ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)")).toBe("AMD Radeon Graphics");
    expect(cleanGpuName("ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)")).toBe("Apple M1");
    expect(cleanGpuName("Mesa Intel(R) UHD Graphics 630 (CFL GT2)")).toBe("Mesa Intel UHD Graphics 630 (CFL GT2)");
  });
  it("gives no name for software renderers", () => {
    expect(cleanGpuName("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)")).toBeNull();
    expect(cleanGpuName("llvmpipe (LLVM 15.0.7, 256 bits)")).toBeNull();
    expect(cleanGpuName("")).toBeNull();
    // WebKit's stand-in name, given on Linux too.
    expect(cleanGpuName("Apple GPU")).toBeNull();
  });
});

describe("MJPEG", () => {
  const message = (kind: number, body: Uint8Array) => {
    const b = new Uint8Array(body.length + 1);
    b[0] = kind;
    b.set(body, 1);
    return b.buffer;
  };
  const config = () => message(0, new TextEncoder().encode(JSON.stringify({ type: "config", codec: "mjpeg", description: [], width: 0, height: 0 })));
  /** A picture named by its one data byte. */
  const picture = (n: number) => message(1, new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, 0, n]));
  const tick = () => new Promise((r) => setTimeout(r, 0));
  afterEach(() => vi.unstubAllGlobals());

  /** `createImageBitmap` that decodes when told to; picture 0xee is damaged. */
  async function setup() {
    vi.resetModules();
    // No WebCodecs: MJPEG plays without it.
    vi.stubGlobal("window", {});
    const jobs: { n: number; finish: () => void }[] = [];
    vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
      const n = new Uint8Array(await blob.arrayBuffer())[0];
      await new Promise<void>((r) => jobs.push({ n, finish: r }));
      if (n === 0xee) throw new Error("damaged");
      return { width: 640, height: 360, n, close() {} };
    });
    const drawn: number[] = [];
    const canvas = { width: 1, height: 1, getContext: () => ({ drawImage: (i: { n: number }) => drawn.push(i.n) }) };
    const { createVideoSink } = await import("./videoSink");
    const seen: string[] = [];
    const sink = createVideoSink(canvas as unknown as HTMLCanvasElement, (s) => seen.push(s.code));
    sink.push(config());
    const finish = async () => {
      await tick();
      jobs[jobs.length - 1].finish();
      await tick();
      await tick();
    };
    return { sink, seen, drawn, canvas, jobs, finish };
  }

  it("draws the pictures, and says when they stop and come back", async () => {
    const { sink, seen, drawn, canvas, finish } = await setup();
    sink.push(status("video.playing", null));
    sink.push(picture(1));
    await finish();
    expect(canvas).toMatchObject({ width: 640, height: 360 });
    sink.push(status("video.retrying", "no video for a few seconds, reconnecting"));
    sink.push(config());
    sink.push(picture(2));
    await finish();
    expect(drawn).toEqual([1, 2]);
    expect(seen).toEqual(["video.waitingKey", "video.playing", "video.retrying", "video.playing"]);
    expect(sink.takeFrameCount()).toBe(2);
  });

  it("stays lost when a picture from before the drop is decoded late", async () => {
    const { sink, seen, drawn, finish } = await setup();
    sink.push(picture(1));
    sink.push(picture(2));
    sink.push(status("video.retrying", null));
    await finish();
    expect(drawn).toEqual([]);
    expect(seen).toEqual(["video.retrying"]);
  });

  it("skips to the newest picture when decoding is slow, and over damaged ones", async () => {
    const { sink, drawn, jobs, finish } = await setup();
    for (const n of [1, 2, 3]) sink.push(picture(n));
    await finish();
    await finish();
    expect(drawn).toEqual([1, 3]);
    expect(jobs).toHaveLength(2);
    expect(sink.takeStats().skipped).toBe(1);
    sink.push(picture(0xee));
    await finish();
    sink.push(picture(4));
    await finish();
    expect(drawn).toEqual([1, 3, 4]);
  });

  it("draws nothing once closed", async () => {
    const { sink, seen, drawn, finish } = await setup();
    sink.push(picture(1));
    sink.close();
    await finish();
    expect(drawn).toEqual([]);
    expect(seen).toEqual([]);
  });
});
