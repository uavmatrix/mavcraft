import { afterEach, describe, expect, it } from "vitest";
import i18n from "../i18n";
import { locale } from "./locale";

const sources = Object.entries(import.meta.glob(["../**/*.{ts,tsx}", "!../**/*.test.*"], { query: "?raw", import: "default", eager: true })) as [string, string][];

describe("dates and numbers", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("use the app's language and the digits 0-9", async () => {
    await i18n.changeLanguage("ar");
    const text = new Date(2026, 11, 21, 14, 5).toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", hour12: false });
    expect(text).toContain("14:05");
    await i18n.changeLanguage("nb");
    expect(locale()).toBe("nb");
  });

  it("are never formatted in the system's language", () => {
    const wrong = sources.filter(([, src]) => /\.toLocale(Time|Date)?String\((\)|\[\]|undefined|i18n\.language)/.test(src)).map(([f]) => f);
    expect(sources.length).toBeGreaterThan(300);
    expect(wrong).toEqual([]);
  });
});
