import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { gpsFixNames, hudLabels } from "./Hud";

describe("HUD GPS fix names", () => {
  it("come from the UI language, with a dash for no data", async () => {
    await i18n.changeLanguage("en");
    expect(hudLabels(i18n.t, []).fix).toEqual(["—", "No fix", "2D", "3D", "DGPS", "RTK float", "RTK fixed", "Static", "PPP"]);
    await i18n.changeLanguage("de");
    const de = gpsFixNames(i18n.t);
    expect(de[0]).toBe("—");
    expect(de[1]).toBe("Kein Fix");
    expect(de[7]).toBe("Statisch");
    await i18n.changeLanguage("en");
  });
});

describe("HUD labels in a right-to-left language", () => {
  it("are kept apart from the numbers beside them", async () => {
    await i18n.changeLanguage("ar");
    const L = hudLabels(i18n.t, ["alt_rel"]);
    for (const text of [L.home, L.bat, L.bat2, L.wind, L.user.alt_rel]) expect(text).toMatch(/^\u2068.+\u2069$/);
    await i18n.changeLanguage("en");
    expect(hudLabels(i18n.t, []).home).toBe("Home");
  });
});
