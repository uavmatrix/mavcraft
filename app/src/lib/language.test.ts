import { describe, expect, it } from "vitest";
import { initialLanguage, isLangCode, languageMatches, LANGUAGES, matchLanguage } from "./language";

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
  it("maps every Norwegian tag to Bokmål", () => {
    expect(matchLanguage("nb-NO")).toBe("nb");
    expect(matchLanguage("no")).toBe("nb");
    expect(matchLanguage("nn-NO")).toBe("nb");
  });
  it("matches the newer languages", () => {
    expect(matchLanguage("ar-SA")).toBe("ar");
    expect(matchLanguage("ro-RO")).toBe("ro");
    expect(matchLanguage("hu-HU")).toBe("hu");
    expect(matchLanguage("el-GR")).toBe("el");
    expect(matchLanguage("sk-SK")).toBe("sk");
    expect(matchLanguage("bg-BG")).toBe("bg");
    expect(matchLanguage("hr-HR")).toBe("hr");
    expect(matchLanguage("lt-LT")).toBe("lt");
  });
  it("maps every Serbian tag to Serbian in Latin script", () => {
    expect(matchLanguage("sr-RS")).toBe("sr-Latn");
    expect(matchLanguage("sr-Cyrl-RS")).toBe("sr-Latn");
    expect(matchLanguage("sr-Latn-RS")).toBe("sr-Latn");
    expect(matchLanguage("sh")).toBe("sr-Latn");
  });
  it("returns null for unsupported languages", () => {
    expect(matchLanguage("sw-KE")).toBeNull();
    expect(matchLanguage("la")).toBeNull();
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
    expect(initialLanguage(null, ["sw-KE", "zh-CN", "en-US"])).toBe("zh-Hans");
    expect(initialLanguage(null, ["la-VA", "pt-BR", "en-GB"])).toBe("pt");
    expect(initialLanguage(null, ["sw-KE", "en-GB"])).toBe("en");
  });
  it("falls back to English", () => {
    expect(initialLanguage(null, [])).toBe("en");
    expect(initialLanguage(undefined, undefined)).toBe("en");
    expect(initialLanguage(null, ["sw-KE"])).toBe("en");
  });
  it("recognises every listed code", () => {
    expect(isLangCode("ru")).toBe(true);
    expect(isLangCode("fil")).toBe(true);
    expect(isLangCode("nb")).toBe(true);
    expect(isLangCode("sw")).toBe(false);
  });
});

describe("flags", () => {
  it("has a picture for every language, and no two the same", () => {
    const files = Object.keys(import.meta.glob("../assets/flags/*.svg")).map((f) => f.replace(/^.*\/|\.svg$/g, ""));
    expect(LANGUAGES.map((l) => l.flag).sort()).toEqual(files.sort());
  });
});

describe("languageMatches", () => {
  const find = (code: string) => LANGUAGES.find((l) => l.code === code)!;
  it("matches the native name, the English name and the code", () => {
    expect(languageMatches(find("de"), "deut")).toBe(true);
    expect(languageMatches(find("de"), "german")).toBe(true);
    expect(languageMatches(find("ja"), "japan")).toBe(true);
    expect(languageMatches(find("fil"), "FIL")).toBe(true);
  });
  it("ignores case and surrounding spaces, and an empty search matches all", () => {
    expect(languageMatches(find("fr"), "  FRANÇ ")).toBe(true);
    expect(languageMatches(find("fr"), "")).toBe(true);
    expect(languageMatches(find("fr"), "german")).toBe(false);
  });
});
