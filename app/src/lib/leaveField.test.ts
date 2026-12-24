import { afterEach, describe, expect, it, vi } from "vitest";
import { leaveField } from "./leaveField";

const drawers = import.meta.glob<string>("../components/Drawers.tsx", { query: "?raw", import: "default", eager: true });

afterEach(() => vi.unstubAllGlobals());

describe("closing a panel from outside", () => {
  it("leaves the field typed in, so it saves, and only one inside the panel", () => {
    const field = { blur: vi.fn() };
    vi.stubGlobal("document", { activeElement: field });
    leaveField({ contains: () => false } as unknown as HTMLElement);
    leaveField(null);
    expect(field.blur).not.toHaveBeenCalled();
    leaveField({ contains: (x: unknown) => x === field } as unknown as HTMLElement);
    expect(field.blur).toHaveBeenCalledOnce();
  });

  it("is what a drawer does when a press outside closes it", () => {
    const src = Object.values(drawers)[0];
    const onDown = src.slice(src.indexOf("const onDown = "), src.indexOf('window.addEventListener("pointerdown", onDown)'));
    expect(onDown).toMatch(/leaveField\(el\);\s*set\(/);
  });
});
