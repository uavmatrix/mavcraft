import { expect, it } from "vitest";

// The editor's number fields save when they lose the focus, and one that is
// taken off the page never gets that event.
it("the button editor lets go of its field before a click outside closes it", () => {
  const src = Object.values(import.meta.glob<string>("../components/ButtonPanel.tsx", { query: "?raw", import: "default", eager: true }))[0];
  expect(src).toMatch(/leaveField\(box\.current\);\s*onClose\(\);/);
});
