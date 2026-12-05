import { describe, expect, it } from "vitest";
import { initialLanguage, isLangCode, matchLanguage } from "./language";

describe("matchLanguage", () => {
  it("maps Taiwan, Hong Kong and Macau to Traditional", () => {
    expect(matchLanguage("zh-TW")).toBe("zh-Hant");
    expect(matchLanguage("zh-HK")).toBe("zh-Hant");
    expect(matchLanguage("zh-MO")).toBe("zh-Hant");
    expect(matchLanguage("zh-Hant-TW")).toBe("zh-Hant");
  });
  it("maps mainland, Singapore and Hans tags to Simplified", () => {
    expect(matchLanguage("zh-CN")).toBe("zh-Hans");
    expect(matchLanguage("zh-SG")).toBe("zh-Hans");
    expect(matchLanguage("zh-Hans")).toBe("zh-Hans");
    expect(matchLanguage("zh")).toBe("zh-Hans");
  });
  it("matches the other languages on their primary subtag", () => {
    expect(matchLanguage("es-MX")).toBe("es");
    expect(matchLanguage("it-IT")).toBe("it");
    expect(matchLanguage("nl-BE")).toBe("nl");
    expect(matchLanguage("pl")).toBe("pl");
    expect(matchLanguage("pt-BR")).toBe("pt");
    expect(matchLanguage("pt_PT")).toBe("pt");
    expect(matchLanguage("ru-RU")).toBe("ru");
    expect(matchLanguage("tr-TR")).toBe("tr");
    expect(matchLanguage("en-US")).toBe("en");
  });
  it("returns null for unsupported languages", () => {
    expect(matchLanguage("fr-FR")).toBeNull();
    expect(matchLanguage("de")).toBeNull();
    expect(matchLanguage("")).toBeNull();
    expect(matchLanguage(undefined)).toBeNull();
  });
});

describe("initialLanguage", () => {
  it("uses the saved choice over the system language", () => {
    expect(initialLanguage("en", ["zh-TW"])).toBe("en");
    expect(initialLanguage("zh-Hans", ["en-US"])).toBe("zh-Hans");
    expect(initialLanguage("tr", ["pl-PL"])).toBe("tr");
  });
  it("ignores a saved value that is not a language", () => {
    expect(initialLanguage("xx", ["zh-TW"])).toBe("zh-Hant");
  });
  it("picks the first system language with a locale", () => {
    expect(initialLanguage(null, ["fr-FR", "zh-CN", "en-US"])).toBe("zh-Hans");
    expect(initialLanguage(null, ["de-DE", "pt-BR", "en-GB"])).toBe("pt");
    expect(initialLanguage(null, ["fr-FR", "en-GB"])).toBe("en");
  });
  it("falls back to English", () => {
    expect(initialLanguage(null, [])).toBe("en");
    expect(initialLanguage(undefined, undefined)).toBe("en");
    expect(initialLanguage(null, ["de-DE"])).toBe("en");
  });
  it("recognises every listed code", () => {
    expect(isLangCode("ru")).toBe(true);
    expect(isLangCode("de")).toBe(false);
  });
});
