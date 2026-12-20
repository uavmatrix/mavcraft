import { describe, expect, it } from "vitest";
import i18n from "../i18n";

describe("gadget group screen reader label", () => {
  it("counts its gadgets in singular and plural", async () => {
    await i18n.changeLanguage("en");
    expect(i18n.t("gadgetGroup.aria", { name: "G", count: 1 })).toBe("G, group of 1 gadget. Right-click for options");
    expect(i18n.t("gadgetGroup.aria", { name: "G", count: 3 })).toBe("G, group of 3 gadgets. Right-click for options");
    await i18n.changeLanguage("ru");
    expect(i18n.t("gadgetGroup.aria", { name: "G", count: 5 })).toContain("из 5 гаджетов");
    await i18n.changeLanguage("en");
  });
});
