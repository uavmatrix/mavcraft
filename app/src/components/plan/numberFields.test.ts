import { describe, expect, it } from "vitest";

const files = import.meta.glob(["../../views/PlanView.tsx", "../SurveyPanel.tsx", "./PointCard.tsx", "./GeoPanel.tsx"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const src = (name: string) => Object.entries(files).find(([f]) => f.endsWith(name))![1];

describe("Plan's number fields", () => {
  // The text is only drawn afresh when the value changes, so a refused number stayed in the field.
  it("show the value in use again when a typed one is refused", () => {
    for (const [file, name] of [["/PlanView.tsx", "NumInput"], ["/SurveyPanel.tsx", "NumBox"]]) {
      const text = src(file).split(`export function ${name}(`)[1];
      const take = text.slice(text.indexOf("const onCommit ="), text.indexOf("const commit ="));
      expect(take, name).toMatch(/setText\(shown\);\n\s+\w+\(/);
    }
  });
  it("take no latitude or longitude that can't exist", () => {
    for (const file of ["/PlanView.tsx", "/PointCard.tsx", "/GeoPanel.tsx"]) {
      const places = src(file).split("\n").filter((l) => l.includes("<NumInput") && l.includes("digits={7}"));
      expect(places.map((l) => /Math\.abs\(v\) <= (\d+) &&/.exec(l)?.[1]), file).toEqual(["90", "180"]);
    }
  });
});
