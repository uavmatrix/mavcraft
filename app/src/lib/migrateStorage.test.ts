import { describe, expect, it } from "vitest";
import { migrateStorage } from "./migrateStorage";

function fake(init: Record<string, string>): Storage {
  const m = new Map(Object.entries(init));
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

describe("migrateStorage", () => {
  it("moves mavrix.* keys to oxide.* and keeps newer values", () => {
    const s = fake({ "mavrix.settings": "old", "mavrix.logs": "L", "oxide.logs": "new", other: "x" });
    migrateStorage(s);
    expect(s.getItem("oxide.settings")).toBe("old");
    expect(s.getItem("oxide.logs")).toBe("new");
    expect(s.getItem("mavrix.settings")).toBeNull();
    expect(s.getItem("mavrix.logs")).toBeNull();
    expect(s.getItem("other")).toBe("x");
  });
});
