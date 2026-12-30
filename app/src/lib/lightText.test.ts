import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>("../**/*.tsx", { query: "?raw", import: "default", eager: true });

// These draw on the video or on their own dark plate in both themes.
const ON_DARK = ["VideoStats", "HeightProfile"];

// The palest step of each Tailwind colour that still has 3:1 on white; 500 for the ones not named here.
const FIRST_READABLE: Record<string, number> = { yellow: 700, lime: 700, amber: 600, orange: 600, green: 600, emerald: 600, teal: 600, cyan: 600, sky: 600 };

/** Luminance of a colour laid over white with that opacity (0 to 1). */
const luminance = (hex: string, opacity: number) => {
  const [r, g, b] = [1, 3, 5].map((i) => 1 - opacity + (opacity * parseInt(hex.slice(i, i + 2), 16)) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

/** The fixed text colours in a source that can't be read on white: under 3:1. */
const pale = (src: string) =>
  [...src.matchAll(/([a-z-]+:)*text-(?:\[(#[0-9a-fA-F]{6})\]|([a-z]+)-(\d{2,3}))(?:\/(\d+))?(?![\w/-])/g)]
    .filter(([cls, , hex, name, step, opacity]) => {
      if (cls.startsWith("dark:")) return false;
      if (hex) return 1.05 / (luminance(hex, Number(opacity ?? 100) / 100) + 0.05) < 3;
      return Number(step) < (FIRST_READABLE[name] ?? 500);
    })
    .map(([cls]) => cls);

describe("text colours in the light theme", () => {
  it("knows a pale colour from a readable one", () => {
    expect(pale("text-yellow-500 text-green-500 text-sky-300/80 text-[#facc15]/90 text-[#ef4444]/40 hover:text-amber-400")).toHaveLength(6);
    expect(pale("text-sky-700 text-red-500 text-[#a16207] dark:text-[#facc15] dark:text-sky-300 text-white")).toEqual([]);
  });

  it("no pale fixed text colour without a darker one for the light theme", () => {
    const files = Object.keys(sources);
    // A renamed file must take its entry along.
    expect(ON_DARK.filter((f) => !files.some((p) => p.endsWith(`/${f}.tsx`)))).toEqual([]);
    const bad = files.filter((p) => !ON_DARK.some((f) => p.endsWith(`/${f}.tsx`))).flatMap((p) => pale(sources[p]).map((c) => `${p}: ${c}`));
    expect(bad).toEqual([]);
  });
});
