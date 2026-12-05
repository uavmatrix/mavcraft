import { describe, expect, it } from "vitest";
import { parseSources, statusOnlySink, type VideoStatus } from "./videoSink";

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
