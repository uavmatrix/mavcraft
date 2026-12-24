import { afterEach, describe, expect, it, vi } from "vitest";
import { closeFromOutside } from "./closeFromOutside";

afterEach(() => vi.unstubAllGlobals());

describe("closing a panel from outside", () => {
  const done: string[] = [];
  const field = { blur: () => done.push("saved") };
  const panel = (inside: boolean) => ({ contains: (x: unknown) => inside && x === field }) as unknown as HTMLElement;
  const press = (p: HTMLElement | null) => {
    done.length = 0;
    vi.stubGlobal("document", { activeElement: field });
    closeFromOutside(p, () => done.push("closed"));
    return [...done];
  };

  it("leaves the field typed in first, so it saves before it is gone", () => {
    expect(press(panel(true))).toEqual(["saved", "closed"]);
  });

  it("leaves a field somewhere else alone", () => {
    expect(press(panel(false))).toEqual(["closed"]);
    expect(press(null)).toEqual(["closed"]);
  });
});
