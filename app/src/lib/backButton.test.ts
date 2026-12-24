import { expect, it } from "vitest";
import { backStep } from "./backButton";

const fly = { closed: false, over: false, drawer: false, messages: false, view: "fly" };

it("Android's Back goes one step back, and leaves the app only from the bare Fly view", () => {
  // Something on top closed: that was the step, whatever else is open.
  expect(backStep({ ...fly, closed: true, drawer: true, view: "setup" })).toBe("stay");
  // A dialog that can't be closed now (a running upload): never go on under it.
  expect(backStep({ ...fly, over: true, view: "setup" })).toBe("stay");
  expect(backStep({ ...fly, drawer: true, view: "plan" })).toBe("drawer");
  expect(backStep({ ...fly, view: "plan" })).toBe("fly");
  expect(backStep({ ...fly, messages: true })).toBe("messages");
  expect(backStep(fly)).toBe("leave");
});
