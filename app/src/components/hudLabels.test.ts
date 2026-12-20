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
