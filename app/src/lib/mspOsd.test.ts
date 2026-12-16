import { describe, expect, it } from "vitest";
import { VISIBLE, humanize, isVisible, osdGrid, place, posX, posY, tag } from "./mspOsd";

describe("MSP OSD", () => {
  it("packs positions like INAV (00vb yyyy yyxx xxxx)", () => {
    const p = 3 | (5 << 6) | VISIBLE | 0x1000;
    expect([posX(p), posY(p), isVisible(p)]).toEqual([3, 5, true]);
    const q = place(p, 10, 2, false);
    expect([posX(q), posY(q), isVisible(q), q & 0x1000]).toEqual([10, 2, false, 0x1000]);
    expect(place(0, 1, 1, true)).toBe(0x2041);
  });

  it("sizes the grid per video system", () => {
    expect(osdGrid("AUTO")).toEqual({ cols: 30, rows: 16 });
    expect(osdGrid("NTSC")).toEqual({ cols: 30, rows: 13 });
    expect(osdGrid("HDZERO")).toEqual({ cols: 50, rows: 18 });
    expect(osdGrid("DJIWTF")).toEqual({ cols: 60, rows: 22 });
    expect(osdGrid("DJI_NATIVE")).toEqual({ cols: 53, rows: 20 });
    expect(osdGrid("BF43COMPAT")).toEqual({ cols: 30, rows: 16 });
  });

  it("names and tags items", () => {
    expect(humanize("ALTITUDE_MSL")).toBe("Altitude MSL");
    expect(humanize("GPS_SATS")).toBe("GPS sats");
    expect(tag("ALTITUDE")).toBe("ALTIT");
    expect(tag("MAIN_BATT_VOLTAGE")).toBe("MAIBATVOL");
  });
});
