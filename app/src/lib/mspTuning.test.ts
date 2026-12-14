import { describe, expect, it } from "vitest";
import { bfRate, inavBank, pidTerms, tuningNames } from "./mspTuning";

describe("iNav PID bank", () => {
  it("follows pid_type, or the platform on AUTO", () => {
    expect(inavBank("AUTO", "MULTIROTOR")).toBe("mc");
    expect(inavBank("AUTO", "TRICOPTER")).toBe("mc");
    expect(inavBank("AUTO", "AIRPLANE")).toBe("fw");
    expect(inavBank("AUTO", "BOAT")).toBe("fw");
    expect(inavBank("PIFF", "MULTIROTOR")).toBe("fw");
    expect(inavBank("PID", "AIRPLANE")).toBe("mc");
    expect(inavBank("NONE", "MULTIROTOR")).toBe(null);
  });
  it("names the bank's terms", () => {
    expect(pidTerms("inav", "mc").map((t) => t.prefix)).toEqual(["mc_p", "mc_i", "mc_d", "mc_cd"]);
    expect(pidTerms("inav", "fw").at(-1)!.prefix).toBe("fw_ff");
    expect(pidTerms("betaflight", null).map((t) => t.key)).toEqual(["p", "i", "d", "dmax", "f"]);
    expect(tuningNames("betaflight")).toContain("yaw_rate_limit");
    expect(tuningNames("inav")).toContain("mc_cd_yaw");
  });
});

describe("Betaflight rates (fc/rc.c)", () => {
  const r = (type: string, rcRate: number, srate: number, expo: number, limit = 1998) => ({ type, rcRate, srate, expo, limit });
  it("full stick", () => {
    // Betaflight defaults before ACTUAL: rc 100, super 70 -> 200 / 0.3.
    expect(bfRate(r("BETAFLIGHT", 100, 70, 0), 1)).toBeCloseTo(666.67, 1);
    // rc_rate above 2.0 grows by 14.54 per unit.
    expect(bfRate(r("BETAFLIGHT", 250, 0, 0), 1)).toBeCloseTo(200 * (2.5 + 14.54 * 0.5), 3);
    // ACTUAL (the 2026 default: center 7 -> 70°/s, max 67 -> 670°/s).
    expect(bfRate(r("ACTUAL", 7, 67, 54), 1)).toBeCloseTo(670, 6);
    expect(bfRate(r("ACTUAL", 7, 67, 54), 0.01)).toBeCloseTo(0.7, 1);
    expect(bfRate(r("RACEFLIGHT", 37, 80, 50), 1)).toBeCloseTo(370 * 1.8, 6);
    expect(bfRate(r("KISS", 100, 70, 0), 1)).toBeCloseTo(666.67, 1);
    expect(bfRate(r("QUICK", 100, 67, 0), 1)).toBeCloseTo(670, 6);
    expect(bfRate({ ...r("QUICK", 100, 67, 30), quickExpo: true }, 1)).toBeCloseTo(670, 6);
  });
  it("symmetry, limits and the centre", () => {
    expect(bfRate(r("ACTUAL", 7, 67, 54), -1)).toBeCloseTo(-670, 6);
    expect(bfRate(r("BETAFLIGHT", 100, 70, 0, 500), 1)).toBe(500);
    expect(bfRate(r("BETAFLIGHT", 100, 70, 30), 0)).toBe(0);
    expect(bfRate(r("QUICK", 0, 67, 0), 1)).toBe(0);
  });
});
