import { describe, expect, it } from "vitest";
import { fmtCoord, mgrs, toUtm } from "./coords";

describe("coords", () => {
  it("writes decimal degrees", () => {
    expect(fmtCoord(59.9118, 10.7509, "dec")).toBe("59.911800, 10.750900");
  });
  it("writes degrees, minutes and seconds with hemispheres", () => {
    expect(fmtCoord(59.9118, 10.7509, "dms")).toBe(`59°54'42.48"N 10°45'03.24"E`);
    expect(fmtCoord(-33.5, -70.25, "dms")).toBe(`33°30'00.00"S 70°15'00.00"W`);
  });
  it("carries rounded seconds into minutes", () => {
    expect(fmtCoord(10.9999999, 0, "dms").startsWith(`11°00'00.00"N`)).toBe(true);
    // Every whole minute, as it is read back from typed degrees and minutes.
    for (let m = 0; m < 60; m++) for (const d of [1, 2, 59]) expect(fmtCoord(d + m / 60, 0, "dms")).toBe(`${d}°${String(m).padStart(2, "0")}'00.00"N 0°00'00.00"E`);
  });
  it("MGRS of the Washington Monument matches the USNG reference", () => {
    // USNG reference: 18S UJ 23487 06483 (to the metre, truncation may differ by one).
    expect(mgrs(38.8895, -77.0352)).toMatch(/^18S UJ 2348[67] 06483$/);
  });
  it("uses zone 32 over south-west Norway and the Svalbard zones", () => {
    expect(toUtm(60.39, 5.32)!.zone).toBe(32);
    expect(toUtm(78.22, 15.63)!.zone).toBe(33);
    expect(mgrs(59.9118, 10.7509)!.startsWith("32V NM")).toBe(true);
  });
  it("gives no MGRS near the poles", () => {
    expect(mgrs(85, 10)).toBeNull();
    expect(fmtCoord(-85, 10, "mgrs")).toBe("—");
  });
});
