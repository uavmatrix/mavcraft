import { describe, expect, it } from "vitest";
import { captureError, captureUrl, constraints, isCapture, parseCapture, withFormat } from "./capture";

describe("capture device URLs", () => {
  it("round-trips id, name and format", () => {
    const url = captureUrl({ id: "a/b+c", name: "USB Video: HDMI & Co" }, { w: 1920, h: 1080, fps: 60 });
    expect(isCapture(url)).toBe(true);
    expect(parseCapture(url)).toEqual({ id: "a/b+c", name: "USB Video: HDMI & Co", w: 1920, h: 1080, fps: 60 });
  });

  it("defaults to no fixed format", () => {
    expect(parseCapture(captureUrl({ id: "x", name: "Cam" }))).toEqual({ id: "x", name: "Cam", w: 0, h: 0, fps: 0 });
    expect(parseCapture("udp://0.0.0.0:5600")).toBeNull();
  });

  it("changes or clears the format", () => {
    const url = captureUrl({ id: "x", name: "Cam" });
    const fixed = withFormat(url, { w: 720, h: 576, fps: 25 });
    expect(parseCapture(fixed)).toMatchObject({ id: "x", w: 720, h: 576, fps: 25 });
    expect(withFormat(fixed, null)).toBe(url);
  });

  it("asks for the picked format, or up to 1080p30, on the exact device", () => {
    const c = parseCapture(captureUrl({ id: "x", name: "Cam" }))!;
    const v = constraints(c, "dev1").video as MediaTrackConstraints;
    expect(v.deviceId).toEqual({ exact: "dev1" });
    expect(v.width).toEqual({ ideal: 1920 });
    expect(v.frameRate).toEqual({ ideal: 30 });
    expect(constraints(c, "dev1").audio).toBe(false);
  });

  it("names why a device didn't open", () => {
    expect(captureError({ name: "NotAllowedError" })).toBe("video.capture.denied");
    expect(captureError({ name: "NotReadableError" })).toBe("video.capture.busy");
    expect(captureError({ name: "OverconstrainedError" })).toBe("video.capture.notFound");
    expect(captureError(new Error("x"))).toBe("video.capture.failed");
  });
});
