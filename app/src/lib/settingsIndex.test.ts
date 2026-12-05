import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { SETTINGS_INDEX } from "./settingsIndex";

describe("settings the palette jumps to", () => {
  it("each has an English label", () => {
    const missing = SETTINGS_INDEX.filter((e) => !i18n.exists(e.key, { lng: "en" })).map((e) => e.key);
    expect(missing).toEqual([]);
  });

  it("lists each setting once", () => {
    const keys = SETTINGS_INDEX.map((e) => e.key);
    expect(keys.length).toBe(new Set(keys).size);
  });
});
