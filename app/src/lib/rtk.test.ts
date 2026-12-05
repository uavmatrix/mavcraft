import { describe, expect, it } from "vitest";
import { fixKind, isStale, rateText, rtcmKind, sortMountpoints, sourceFrom, useRtkPrefs } from "./rtk";
import type { Mountpoint, RtkStatus } from "./core";

const defaults = useRtkPrefs.defaults;

describe("sourceFrom", () => {
  it("needs a host and a mountpoint for NTRIP", () => {
    expect(sourceFrom({ ...defaults, host: "", mountpoint: "M" })).toBeNull();
    expect(sourceFrom({ ...defaults, host: "caster", mountpoint: " " })).toBeNull();
    expect(sourceFrom({ ...defaults, host: " caster.example ", mountpoint: "/MOUNT", username: " me " })).toEqual({
      kind: "ntrip",
      host: "caster.example",
      port: 2101,
      mountpoint: "MOUNT",
      username: "me",
      version: "2",
      sendPosition: true,
    });
  });

  it("builds a serial base with its setup", () => {
    expect(sourceFrom({ ...defaults, kind: "serial", serialPort: "" })).toBeNull();
    expect(sourceFrom({ ...defaults, kind: "serial", serialPort: "COM4", surveyMinS: 0, surveyAccM: 0 })).toEqual({
      kind: "serial",
      port: "COM4",
      baud: 115200,
      base: { mode: "surveyIn", minDurationS: 1, accuracyM: 0.01 },
    });
    // A fixed base needs a real position.
    expect(sourceFrom({ ...defaults, kind: "serial", serialPort: "COM4", baseMode: "fixed" })).toBeNull();
    expect(sourceFrom({ ...defaults, kind: "serial", serialPort: "COM4", baseMode: "fixed", fixedLat: 59.9, fixedLon: 10.7, fixedHeightM: 80 })?.kind).toBe("serial");
    expect(sourceFrom({ ...defaults, kind: "serial", serialPort: "/dev/ttyACM0", baseMode: "keep" })).toMatchObject({ base: { mode: "keep" } });
  });
});

describe("helpers", () => {
  it("groups fix types", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 8].map(fixKind)).toEqual(["none", "none", "fix", "fix", "dgps", "float", "fixed", "fixed"]);
  });

  it("names RTCM messages", () => {
    expect(rtcmKind(1005).key).toBe("station");
    expect(rtcmKind(1077)).toEqual({ key: "msm", gnss: "gps", msm: 7 });
    expect(rtcmKind(1124)).toEqual({ key: "msm", gnss: "beidou", msm: 4 });
    expect(rtcmKind(1230).key).toBe("bias");
    expect(rtcmKind(1080).key).toBe("other");
    expect(rtcmKind(999).key).toBe("other");
  });

  it("formats rates", () => {
    expect(rateText(0)).toBe("0 B/s");
    expect(rateText(640.4)).toBe("640 B/s");
    expect(rateText(1530)).toBe("1.5 kB/s");
  });

  it("sorts mountpoints nearest first", () => {
    const m = (name: string, lat: number, lon: number) => ({ name, lat, lon }) as Mountpoint;
    const out = sortMountpoints([m("FAR", 60, 5), m("NOPOS", 0, 0), m("NEAR", 59.91, 10.76)], [59.9, 10.75]);
    expect(out.map((x) => x.name)).toEqual(["NEAR", "FAR", "NOPOS"]);
    expect(out[0].distM).toBeLessThan(2000);
    expect(out[2].distM).toBeNull();
    expect(sortMountpoints([m("B", 1, 1), m("A", 1, 1)], null).map((x) => x.name)).toEqual(["A", "B"]);
  });

  it("calls a quiet stream stale", () => {
    const s = { state: "streaming", ageMs: 6000 } as RtkStatus;
    expect(isStale(s)).toBe(true);
    expect(isStale({ ...s, ageMs: 900 })).toBe(false);
    expect(isStale({ ...s, state: "waiting" })).toBe(false);
  });
});
