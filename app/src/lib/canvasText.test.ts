import { describe, expect, it } from "vitest";
import { fillTextCentred, inkCentreOffset, isolateRtl } from "./canvasText";

function fakeCtx(ascent: number, descent: number) {
  const calls: { text: string; x: number; y: number; baseline: string }[] = [];
  const c = {
    font: "600 12px mono",
    textBaseline: "middle",
    measureText: () => ({ actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent }),
    fillText(text: string, x: number, y: number) {
      calls.push({ text, x, y, baseline: this.textBaseline });
    },
  };
  return { c: c as unknown as CanvasRenderingContext2D, calls };
}

describe("canvasText", () => {
  it("puts the baseline half the ink height below the centre", () => {
    expect(inkCentreOffset(9, 0)).toBe(4.5);
    expect(inkCentreOffset(9, 1)).toBe(4);
  });

  it("draws on the alphabetic baseline so the digits' ink is centred, and restores the baseline", () => {
    const { c, calls } = fakeCtx(8.6, 0);
    fillTextCentred(c, "0.0", 50, 100);
    expect(calls).toEqual([{ text: "0.0", x: 50, y: 104.3, baseline: "alphabetic" }]);
    expect(c.textBaseline).toBe("middle");
  });

  it("falls back to the font size when glyph metrics are missing", () => {
    const { c, calls } = fakeCtx(0, 0);
    c.font = "600 20px other";
    fillTextCentred(c, "12", 0, 0);
    expect(calls[0].y).toBeCloseTo(7.2);
  });
});

describe("isolateRtl", () => {
  it("wraps Hebrew and Arabic in isolates and leaves other text alone", () => {
    expect(isolateRtl("סוללה")).toBe("\u200eסוללה\u200e");
    expect(isolateRtl("بطارية 2")).toBe("\u200eبطارية 2\u200e");
    expect(isolateRtl("רוח")).toBe("\u200eרוח\u200e");
    expect(isolateRtl("Akku")).toBe("Akku");
    expect(isolateRtl("电池")).toBe("电池");
    expect(isolateRtl("—")).toBe("—");
  });
});
