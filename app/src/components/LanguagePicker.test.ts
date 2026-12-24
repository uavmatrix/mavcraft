import { describe, expect, it, vi } from "vitest";
import { pickerKey } from "./LanguagePicker";

const press = (key: string, active = 0, count = 3) => {
  const e = { key, preventDefault: vi.fn() };
  return { does: pickerKey(e, active, count), taken: e.preventDefault.mock.calls.length > 0 };
};

describe("keys in the language list", () => {
  it("keeps Escape for itself, so the drawer around it stays open", () => {
    expect(press("Escape")).toEqual({ does: "close", taken: true });
  });

  it("moves inside the list and picks", () => {
    expect(press("ArrowDown", 1).does).toBe(2);
    expect(press("ArrowDown", 2).does).toBe(2);
    expect(press("ArrowUp", 0).does).toBe(0);
    expect(press("Enter", 1)).toEqual({ does: "pick", taken: true });
  });

  it("leaves typing alone, and Enter with nothing found", () => {
    expect(press("d")).toEqual({ does: null, taken: false });
    expect(press("Enter", 0, 0)).toEqual({ does: null, taken: false });
    // Down in the empty list first: still nothing to pick.
    expect(press("ArrowDown", 0, 0).does).toBe(0);
  });
});
