import { describe, expect, it } from "vitest";
import plist from "../../src-tauri/Info.ios.plist?raw";
import { LANGUAGES } from "./language";

// The App Store lists the languages the iPhone and iPad app has an .lproj folder for.
const files = import.meta.glob<string>("../../src-tauri/gen/apple/Localization/*.lproj/InfoPlist.strings", { query: "?raw", import: "default", eager: true });
const byLanguage = Object.fromEntries(Object.entries(files).map(([path, text]) => [path.split("/").at(-2)!.replace(".lproj", ""), text]));

const english = Object.fromEntries([...plist.matchAll(/<key>(\w+UsageDescription)<\/key>\s*<string>([^<]+)<\/string>/g)].map((m) => [m[1], m[2]]));

function texts(lang: string): Record<string, string> {
  const lines = byLanguage[lang].trim().split("\n");
  return Object.fromEntries(
    lines.map((line) => {
      const m = /^"(\w+)" = "([^"\\]+)";$/.exec(line);
      if (!m) throw new Error(`${lang}: can't read ${line}`);
      return [m[1], m[2]];
    }),
  );
}

describe("languages of the iPhone and iPad app", () => {
  it("are the languages of the UI", () => {
    expect(Object.keys(byLanguage).sort()).toEqual(LANGUAGES.map((l) => l.code as string).sort());
  });

  it("have the English permission texts of Info.ios.plist", () => {
    expect(Object.keys(english).length).toBeGreaterThan(0);
    expect(texts("en")).toEqual(english);
  });

  it.each(LANGUAGES.map((l) => l.code).filter((c) => c !== "en"))("%s has every permission text, translated", (lang) => {
    const t = texts(lang);
    expect(Object.keys(t).sort()).toEqual(Object.keys(english).sort());
    for (const [key, text] of Object.entries(t)) expect(text, key).not.toBe(english[key]);
  });
});
