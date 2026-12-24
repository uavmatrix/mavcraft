import { describe, expect, it } from "vitest";

const files = Object.entries(import.meta.glob(["../**/*.tsx", "!../**/*.test.tsx"], { query: "?raw", import: "default", eager: true })) as [string, string][];
const withLine = (hit: (line: string) => boolean) => files.filter(([, src]) => src.split("\n").some(hit)).map(([f]) => f);

// Tailwind's translate and the drag maths are physical; start-*/end-* flip in Arabic and Hebrew.
describe("floating boxes in right-to-left languages", () => {
  it("centre with left-1/2, which a leftward shift goes with", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(withLine((l) => /\bstart-1\/2\b/.test(l) && /(^|[\s"'`])-translate-x-1\/2\b/.test(l))).toEqual([]);
  });
  it("keep their resize grip at the bottom right, the corner the drag moves", () => {
    expect(withLine((l) => l.includes("cursor-nwse-resize") && /\bend-0\b/.test(l))).toEqual([]);
  });
  // The map is always left to right, Plan's tools are not: they stand over the map's right edge then.
  it("map buttons in Plan stay clear of the tools", () => {
    const src = (name: string) => files.find(([f]) => f.endsWith(name))![1].split("\n");
    for (const name of ["/FlyMap.tsx", "/map3d/Map3D.tsx"]) {
      const buttons = src(name).filter((l) => l.includes("ref={buttons}"));
      expect(buttons, name).toHaveLength(1);
      expect(buttons[0], name).toContain("end-[calc(var(--plan-tools-end,0px)+");
    }
    expect(src("/PlanView.tsx").some((l) => l.includes('dir="ltr"') && l.includes("isRtl(i18n.language) ? toolsAtTheRight"))).toBe(true);
  });
});
