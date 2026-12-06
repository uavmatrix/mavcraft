import { describe, expect, it } from "vitest";
import { boxStyle, cleanLook, fgAt, labelColor, lookForAll, valueScale } from "./gadgetLook";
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
