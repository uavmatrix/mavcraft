import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("../**/*.tsx", { query: "?raw", import: "default", eager: true });

// These draw on the video or on their own dark plate in both themes.
const ON_DARK = ["VideoStats", "HeightProfile"];

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

describe("text colours in the light theme", () => {
  it("no pale fixed text colour without a darker one for the light theme", () => {
    const bad: string[] = [];
    for (const [file, src] of Object.entries(sources)) {
      if (ON_DARK.some((f) => file.endsWith(`/${f}.tsx`))) continue;
      for (const m of src.matchAll(/([a-z-]+:)*text-(\[(#[0-9a-fA-F]{6})\]|(?!white|black)[a-z]+-(\d{2,3}))(?![\w/-])/g)) {
        if (m[0].startsWith("dark:")) continue;
        // Contrast against white: under 3:1 a word can't be read.
        if (m[3] ? 1.05 / (luminance(m[3]) + 0.05) < 3 : Number(m[4]) <= 400) bad.push(`${file}: ${m[0]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
