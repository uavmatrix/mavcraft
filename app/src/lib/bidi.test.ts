import { afterEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { arrow, isolate } from "./bidi";
import { fmtUnit, UNIT_PRESETS } from "./units";

const island = (s: string) => `\u2066${s}\u2069`;

describe("values in right-to-left text", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("changes nothing in left-to-right languages", async () => {
    await i18n.changeLanguage("nb");
    expect(isolate("+86 m")).toBe("+86 m");
    expect(fmtUnit("alt", -5, 1, UNIT_PRESETS.metric)).toBe("-5.0 m");
    expect(arrow()).toBe("→");
    expect(i18n.t("fleet.impact.mode", { from: "Loiter", to: "RTL" })).toBe("Loiter → RTL");
  });

  it.each(["ar", "he"])("keeps signs, units and arrows in reading order in %s", async (lang) => {
    await i18n.changeLanguage(lang);
    expect(isolate("+86 m")).toBe(island("+86 m"));
    expect(isolate(isolate("+86 m"))).toBe(island("+86 m"));
    expect(isolate("12")).toBe("12");
    expect(isolate("طائرة 1")).toBe("طائرة 1");
    expect(fmtUnit("alt", -5, 1, UNIT_PRESETS.metric)).toBe(island("-5.0 m"));
    expect(arrow()).toContain("←");
    expect(i18n.t("fleet.impact.mode", { from: "Loiter", to: "-5" })).toContain(`${island("Loiter")} ← ${island("-5")}`);
    // The HUD puts the age in place of this marker itself.
    expect(i18n.t("hud.staleAge", { s: "\u0001" })).not.toContain("\u2066");
  });

  it("does not escape HTML in names", () => {
    expect(i18n.t("fleet.impact.mode", { from: "A & B", to: "<C>" })).toBe("A & B → <C>");
  });
});
