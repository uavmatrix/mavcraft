import { describe, expect, it } from "vitest";
import { boxAttrs, boxStyle, btnSizes, cleanBtnSize, ownSizeStyle, packRows, btnStyle, cleanLook, fgAt, fitPatch, flightBtnH, flightOwnH, flightRowH, hasBtnLook, labelColor, labelScale, lookForAll, panelFixedSize, panelTitleH, partScale, valueScale } from "./gadgetLook";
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

describe("button sizes", () => {
  it("keeps the built-in sizes when nothing is set", () => {
    expect(btnSizes(undefined, "flight")).toEqual({ h: null, w: null, padX: 8, gap: 4, inset: 5, radius: 7, border: 1, icon: null, face: "auto" });
    expect(btnStyle(undefined, "flight")).toEqual({});
    expect(btnStyle({ bg: 20 }, "buttons")).toEqual({});
    expect(flightRowH(undefined)).toBe(36);
    expect(panelFixedSize(undefined, 3, 2, true)).toEqual({ w: null, h: null });
  });

  it("sizes a Flight controls row from its buttons", () => {
    expect(flightBtnH({ btnHeight: 40 })).toBe(40);
    expect(flightRowH({ btnHeight: 40, btnInset: 2 })).toBe(44);
    // Stacked faces need room for the icon over the text.
    expect(flightBtnH({ btnFace: "stack" })).toBeGreaterThanOrEqual(40);
    // Too small to be a button: clamped.
    expect(flightBtnH({ btnHeight: 3 })).toBe(12);
    expect(btnStyle({ btnHeight: 40, btnWidth: 90, btnRadius: 0, btnBorder: 2, btnPadX: 12 }, "flight")).toEqual({ height: 40, minWidth: 90, borderRadius: 0, borderWidth: 2, "--ab-px": "12px" });
  });

  it("grows Flight controls buttons with their text", () => {
    // 100 % text: the built-in height, unchanged.
    expect(flightBtnH(undefined)).toBe(26);
    expect(btnStyle({ textScale: 100 }, "flight")).toEqual({});
    // All text 250 %: a 40 px line needs a 50 px button, and the row follows.
    expect(flightBtnH({ textScale: 250 })).toBe(50);
    expect(btnStyle({ textScale: 250 }, "flight")).toEqual({ height: 50 });
    expect(flightRowH({ textScale: 250 })).toBe(60);
    // A set button height still wins over the text.
    expect(flightBtnH({ textScale: 250, btnHeight: 30 })).toBe(30);
    // Stacked: icon over the text.
    expect(flightBtnH({ btnFace: "stack", textScale: 200 })).toBe(13 + 32 + 12);
  });

  it("gives one Flight controls button the height its own text needs", () => {
    expect(flightOwnH(undefined, undefined)).toBe(0);
    expect(flightOwnH({ h: 44 }, undefined)).toBe(44);
    expect(flightOwnH({ text: 250 }, undefined)).toBe(50);
    expect(flightOwnH({ text: 250 }, undefined)).toBe(ownSizeStyle({ text: 250 }, undefined, "flight").height);
    // Not taller than the others: no own height.
    expect(flightOwnH({ text: 90 }, undefined)).toBe(0);
    // The gadget's set button height wins.
    expect(flightOwnH({ text: 250 }, { btnHeight: 30 })).toBe(0);
  });

  it("fits a control panel to set button sizes only", () => {
    const l = { btnHeight: 50, btnGap: 4, btnInset: 6 };
    // 2px: the gadget box's border, outside the content.
    expect(panelFixedSize(l, 3, 2, false)).toEqual({ w: null, h: 2 + 12 + 2 * 50 + 4 });
    expect(panelFixedSize({ ...l, btnWidth: 100 }, 3, 2, true)).toEqual({ w: 2 + 12 + 300 + 8, h: 2 + 12 + 18 + 104 });
    // A bigger title (Title size × All text) gets its room, so the bottom buttons aren't cut.
    expect(panelFixedSize({ ...l, titleScale: 200, textScale: 150 }, 3, 2, true).h).toBe(2 + 12 + 54 + 104);
    expect(panelTitleH({ titleScale: 200 }, false)).toBe(0);
    // Panel height stays the user's when only the flight style keys are set.
    expect(btnStyle(l, "buttons").height).toBeUndefined();
  });

  it("keeps an explicit title or name brightness at the default value", () => {
    // Unset keeps parts that are bright by default bright; 45 % must stay 45 %.
    expect(cleanLook({ titleAlpha: 45, labelAlpha: 45 })).toEqual({ titleAlpha: 45, labelAlpha: 45 });
  });

  it("stores nothing for an auto face and resets cleanly", () => {
    expect(cleanLook({ btnFace: "auto" })).toBeUndefined();
    expect(cleanLook({ btnFace: "icon", btnGap: 0 })).toEqual({ btnFace: "icon", btnGap: 0 });
    expect(hasBtnLook({ bg: 10 })).toBe(false);
    expect(hasBtnLook({ btnGap: 0 })).toBe(true);
    expect(btnSizes({ btnFace: "bogus" as never }, "buttons").face).toBe("auto");
  });
});

describe("one button's own size", () => {
  it("cleans stored sizes", () => {
    expect(cleanBtnSize(undefined)).toBeUndefined();
    expect(cleanBtnSize({ cols: 1, rows: 1, w: 0, text: 100, face: "auto" })).toBeUndefined();
    expect(cleanBtnSize({ cols: 2, rows: 9, w: 5, h: 50.4, icon: 3, text: 20, face: "stack", junk: 1 })).toEqual({ cols: 2, w: 12, h: 50, icon: 6, text: 50, face: "stack" });
    expect(cleanBtnSize({ face: "bogus", w: Number.NaN })).toBeUndefined();
  });

  it("packs spanning buttons into rows like a dense grid", () => {
    expect(packRows([{}, {}, {}, {}], 3)).toBe(2);
    expect(packRows([{ cols: 3 }, {}, {}], 3)).toBe(2);
    // A two-row button leaves a gap beside it that later buttons fill.
    expect(packRows([{ rows: 2 }, {}, {}, {}, {}], 3)).toBe(2);
    // Wider than the panel: cut to the panel's width.
    expect(packRows([{ cols: 8 }, {}], 2)).toBe(2);
    expect(packRows([], 3)).toBe(1);
  });

  it("styles a button over the gadget", () => {
    expect(ownSizeStyle(undefined, undefined, "flight")).toEqual({});
    expect(ownSizeStyle({ w: 80, h: 40, cols: 2 }, undefined, "flight")).toEqual({ width: 80, height: 40 });
    expect(ownSizeStyle({ w: 80, cols: 2, rows: 2 }, undefined, "buttons")).toEqual({ gridColumn: "span 2", gridRow: "span 2" });
    expect(ownSizeStyle({ text: 150 }, { textScale: 200 }, "buttons")).toMatchObject({ "--gl-label": 3, "--gl-value": 3 });
    // The tallest own button sets the row's height.
    expect(flightRowH(undefined, 60)).toBe(70);
    expect(flightRowH(undefined, 10)).toBe(36);
  });
});

describe("fitPatch", () => {
  it("keeps the panel's own size while fitted and gives it back on reset", () => {
    // Button height set: the height fits, the old one is kept aside.
    const fitted = fitPatch({ w: 300, h: 124 }, { w: null, h: 60 });
    expect(fitted).toEqual({ h: 60, fitFrom: { h: 124 } });
    const cfg = { w: 300, h: 60, fitFrom: { h: 124 } };
    expect(fitPatch(cfg, { w: null, h: 60 })).toBeNull();
    // Width resized by hand while fitted: kept; height given back after Reset.
    expect(fitPatch({ ...cfg, w: 340 }, null)).toEqual({ h: 124, fitFrom: undefined });
    expect(fitPatch({ w: 300, h: 124 }, null)).toBeNull();
  });
  it("fits and gives back each side on its own", () => {
    expect(fitPatch({ w: 300, h: 124 }, { w: 200, h: 60 })).toEqual({ w: 200, h: 60, fitFrom: { w: 300, h: 124 } });
    expect(fitPatch({ w: 200, h: 60, fitFrom: { w: 300, h: 124 } }, { w: null, h: 60 })).toEqual({ w: 300, fitFrom: { h: 124 } });
  });
});
