import { expect, it } from "vitest";
import { popLeft } from "./planPop";

it("keeps a Plan toolbar list whole on the screen", () => {
  // At its button, where there is room.
  expect(popLeft({ left: 300 }, 320, 1440)).toBe(300);
  // A phone: its button is at the right, so the list starts left of it.
  expect(popLeft({ left: 306 }, 320, 412)).toBe(88);
  // Wider than the screen: from the left edge.
  expect(popLeft({ left: 306 }, 340, 320)).toBe(4);
});
