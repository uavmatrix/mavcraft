import { expect, it } from "vitest";
import { ago, took } from "./ago";

const now = new Date(2026, 11, 22, 15, 0).getTime();
const h = 3_600_000;
it.each([
  [0, "now"],
  [-5 * h, "now"],
  [5 * 60_000, "5 minutes ago"],
  [3 * h, "3 hours ago"],
  [20 * h, "yesterday"],
  [47 * h, "2 days ago"],
  [8 * 24 * h, "last week"],
  [70 * 24 * h, "2 months ago"],
  [800 * 24 * h, "2 years ago"],
])("%i ms is %s", (d, text) => expect(ago(now - d, now, "en")).toBe(text));
it("speaks the app's language", () => expect(ago(now - 3 * h, now, "nb")).toBe("for 3 timer siden"));
it.each([
  [2280, "38 min"],
  [4320, "1 hr 12 min"],
  [7200, "2 hr"],
  [20, "<1 min"],
])("%i s took %s", (s, text) => expect(took(s, "en")).toBe(text));
