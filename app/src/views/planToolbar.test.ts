import { expect, it } from "vitest";
import plan from "./PlanView.tsx?raw";
import stats from "../components/plan/MissionStats.tsx?raw";

// The table's toolbar is one line. In the smallest window (1024 px, less with a larger interface)
// it has room for its buttons only: Clear plan went out of the window, and the page slid sideways.
it("the Plan toolbar leaves out what doesn't fit in a small window", () => {
  const bar = plan.slice(plan.indexOf("<PlanTools items={items} onLoad={load} onSave={save} showProfile"), plan.indexOf("<StatsSummary"));
  const controls = bar.match(/<(label|select) className="[^"]*"/g) ?? [];
  expect(controls).toHaveLength(3);
  for (const c of controls) expect(c).toContain("max-[1240px]:hidden");
  expect(stats).toMatch(/<span className="max-\[900px\]:hidden">\s*\{" · "\}\s*\{fmtDist\(stats\.distance\)/);
});
