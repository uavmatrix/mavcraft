import { describe, expect, it } from "vitest";
import { addSample, codecLabel, codecShort, emptyStreamStats, health, HISTORY, rateLabel, resolutionLabel, sparkPath, uptimeLabel } from "./videoStats";
import { emptyDecodeStats, parseNetStats, type DecodeStats, type NetStats } from "./videoSink";

const dec = (p: Partial<DecodeStats> = {}): DecodeStats => ({
  ...emptyDecodeStats(),
  received: 30,
  drawn: 30,
  bytes: 500_000,
  codec: "avc1.64001f",
  width: 1280,
  height: 720,
  hardware: true,
  ...p,
});
const net = (p: Partial<NetStats> = {}): NetStats => ({ transport: "udp", from: "10.0.0.5:5600", secs: 1, packets: 400, lost: 0, bytes: 525_000, jitterMs: 2, ...p });

describe("video stats", () => {
  it("reads the core's report", () => {
    expect(parseNetStats('{"transport":"udp","from":"1.2.3.4:5600","secs":1.0,"packets":10,"lost":1,"bytes":900,"jitterMs":1.5}')).toEqual({
      transport: "udp",
      from: "1.2.3.4:5600",
      secs: 1,
      packets: 10,
      lost: 1,
      bytes: 900,
      jitterMs: 1.5,
    });
    expect(parseNetStats('{"transport":"rtsp/tcp","secs":1,"lost":0,"bytes":5}')?.packets).toBeUndefined();
    expect(parseNetStats("nope")).toBeNull();
    expect(parseNetStats('{"transport":"udp","secs":0}')).toBeNull();
  });

  it("merges network and decoder numbers", () => {
    const s = addSample(emptyStreamStats(), dec(), net({ lost: 4, packets: 396 }), 0.2);
    const x = s.history[0];
    expect(x.fps).toBe(30);
    expect(x.mbps).toBeCloseTo(4.2);
    expect(x.lossPct).toBeCloseTo(1);
    expect(x.jitterMs).toBe(2);
    expect(s.lostTotal).toBe(4);
    expect(s.from).toBe("10.0.0.5:5600");
    expect(s.netStale).toBe(false);
  });

  it("falls back to the decoder's bytes when the network report is old", () => {
    const s = addSample(emptyStreamStats(), dec(), net({ lost: 9 }), 5);
    expect(s.history[0].mbps).toBeCloseTo(4);
    expect(s.history[0].lossPct).toBeNull();
    expect(s.lostTotal).toBe(0);
    expect(s.netStale).toBe(true);
  });

  it("keeps a minute of history", () => {
    let s = emptyStreamStats();
    for (let i = 0; i < HISTORY + 10; i++) s = addSample(s, dec(), net(), 0.1);
    expect(s.history).toHaveLength(HISTORY);
    expect(s.uptime).toBe(HISTORY + 10);
  });

  it("grades the stream", () => {
    const run = (d: Partial<DecodeStats>, n: Partial<NetStats>) => {
      let s = emptyStreamStats();
      for (let i = 0; i < 3; i++) s = addSample(s, dec(d), net(n), 0.1);
      return health(s);
    };
    expect(health(emptyStreamStats())).toBe("idle");
    expect(run({}, {})).toBe("good");
    expect(run({}, { lost: 4, packets: 396 })).toBe("fair");
    expect(run({}, { jitterMs: 45 })).toBe("fair");
    expect(run({}, { lost: 40, packets: 360 })).toBe("poor");
    expect(run({ drawn: 15 }, {})).toBe("poor");
    expect(run({ errors: 1 }, {})).toBe("poor");
    expect(run({ drawn: 0, received: 0, bytes: 0 }, { bytes: 0, packets: 0 })).toBe("idle");
  });

  it("names resolutions and codecs the way people say them", () => {
    expect(resolutionLabel(1920, 1080)).toBe("1080p");
    expect(resolutionLabel(1920, 1088)).toBe("1080p");
    expect(resolutionLabel(1280, 720)).toBe("720p");
    expect(resolutionLabel(3840, 2160)).toBe("4K");
    expect(resolutionLabel(1280, 800)).toBe("1280×800");
    expect(resolutionLabel(0, 0)).toBe("–");
    expect(codecLabel("avc1.64001f")).toBe("H.264 High 3.1");
    expect(codecLabel("avc1.4d0028")).toBe("H.264 Main 4");
    expect(codecLabel("avc1.42e01e")).toBe("H.264 Constrained Baseline 3");
    expect(codecLabel("hvc1.1.6.L120.B0")).toBe("H.265 Main 4");
    expect(codecLabel("hvc1.2.4.L153.B0")).toBe("H.265 Main 10 5.1");
    expect(codecLabel(null)).toBe("–");
    expect(codecShort("avc1.64001f")).toBe("H.264");
    expect(codecShort("hev1.1.6.L93")).toBe("H.265");
  });

  it("formats rates, time and sparklines", () => {
    expect(rateLabel(4.234)).toEqual({ value: "4.2", unit: "Mbit/s" });
    expect(rateLabel(12.6)).toEqual({ value: "13", unit: "Mbit/s" });
    expect(rateLabel(0.35)).toEqual({ value: "350", unit: "kbit/s" });
    expect(uptimeLabel(42)).toBe("0:42");
    expect(uptimeLabel(3725)).toBe("1:02:05");
    expect(sparkPath([], 60, 16)).toBe("");
    const d = sparkPath([1, 2, null, 2], 59, 16);
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d).not.toContain("NaN");
  });
});
