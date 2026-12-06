import { describe, expect, it } from "vitest";
import en from "../locales/en.json";
import { DEFAULT_TELE_FIELDS, TELE_FIELDS } from "./teleStrip";

describe("telemetry strip values", () => {
  it("shows every value by default, in order", () => {
    expect(DEFAULT_TELE_FIELDS).toEqual(TELE_FIELDS.map((f) => f.key));
    expect(new Set(DEFAULT_TELE_FIELDS).size).toBe(TELE_FIELDS.length);
  });

  it("has an English label for every value and the chip", () => {
    const tele = (en as unknown as Record<string, Record<string, string>>).tele;
    for (const f of TELE_FIELDS) {
      const short = f.label.replace(/^tele\./, "");
      expect(tele[short], f.label).toBeTruthy();
    }
    expect(tele.chip).toBeTruthy();
  });
});
