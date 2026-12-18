import { describe, expect, it } from "vitest";
import { boxAttrs, boxStyle, cleanLook, fgAt, labelColor, labelScale, lookForAll, partScale, valueScale } from "./gadgetLook";
import type { GadgetCfg } from "./store";

describe("gadget look", () => {
  it("keeps the built-in look when nothing is set", () => {
    const s = boxStyle(undefined);
    expect(s.background).toBe("color-mix(in oklch, var(--panel) 82%, transparent)");
    expect(s.backdropFilter).toBe("blur(6px)");
    expect(s.borderColor).toBeUndefined();
    expect(s.boxShadow).toBeUndefined();
    expect(labelColor(undefined)).toBeUndefined();
    expect(valueScale(undefined)).toBe(1);
  });

  it("sets no text variables or switches on an untouched gadget", () => {
    const s = boxStyle(undefined) as Record<string, unknown>;
    expect(Object.keys(s).filter((k) => k.startsWith("--gl"))).toEqual([]);
    expect(Object.values(boxAttrs(undefined, "battery")).every((v) => v === undefined)).toBe(true);
  });

  it("multiplies every text part by All text", () => {
    const l = { textScale: 150, labelScale: 80, valueScale: 200 };
    expect(partScale(l, "labelScale")).toBeCloseTo(1.2);
    expect(valueScale(l)).toBeCloseTo(3);
    expect(labelScale({ textScale: 50 })).toBeCloseTo(0.5);
    const s = boxStyle(l) as Record<string, unknown>;
    expect(s["--gl-label"]).toBeCloseTo(1.2);
    expect(s["--gl-value"]).toBeCloseTo(3);
    expect(s["--gl-title"]).toBeCloseTo(1.5);
    expect(s["--gl-detail"]).toBeCloseTo(1.5);
  });

  it("switches on only the text rules that were changed", () => {
    const a = boxAttrs({ titleAlpha: 90, valueWeight: 700, valueFont: "sans", valueTint: true, outline: true }, "battery");
    expect(a["data-gl-tc"]).toBe("");
    expect(a["data-gl-lc"]).toBeUndefined();
    expect(a["data-gl-vw"]).toBe("");
    expect(a["data-gl-font"]).toBe("sans");
    expect(a["data-gl-tint"]).toBe("");
    expect(a["data-gl-outline"]).toBe("");
    // Value gadgets outline their whole content instead.
    expect(boxAttrs({ outline: true }, "readout")["data-gl-outline"]).toBeUndefined();
    expect((boxStyle({ titleAlpha: 90 }) as Record<string, unknown>)["--gl-title-c"]).toBe(fgAt(90));
  });

  it("draws a clear background without blur, border or shadow", () => {
    const s = boxStyle({ bg: 0, border: false, shadow: false }) as Record<string, unknown>;
    expect(s.background).toBe("color-mix(in oklch, var(--panel) 0%, transparent)");
    expect(s.backdropFilter).toBe("none");
    expect(s.borderColor).toBe("transparent");
    expect(s.boxShadow).toBe("none");
    expect(s["--primary"]).toBeUndefined();
  });

  it("scopes the accent colour to the gadget", () => {
    const s = boxStyle({ accent: "cyan" }) as Record<string, unknown>;
    expect(s["--primary"]).toMatch(/^oklch/);
  });

  it("stores only what differs from the default", () => {
    expect(cleanLook({ textScale: 100, valueTint: false })).toBeUndefined();
    // A picked weight or font is kept: unset means each part's own style.
    expect(cleanLook({ valueWeight: 600, valueFont: "mono" })).toEqual({ valueWeight: 600, valueFont: "mono" });
    expect(cleanLook({ bg: 82, blur: true, accent: "theme" })).toBeUndefined();
    expect(cleanLook({ bg: 40, label: true, axisAlpha: 90 })).toEqual({ bg: 40, axisAlpha: 90 });
  });

  it("clamps brightness", () => {
    expect(fgAt(140)).toContain("100%");
    expect(fgAt(-5)).toContain(" 0%");
  });

  it("applies one look to every gadget", () => {
    const g = (id: string, kind: GadgetCfg["kind"]): GadgetCfg => ({ id, kind, field: "", x: 0, y: 0, w: 10, h: 10 });
    const out = lookForAll([g("a", "dial"), g("b", "quick")], { bg: 30 });
    expect(out.map((o) => o.look)).toEqual([{ bg: 30 }, { bg: 30 }]);
  });
});
