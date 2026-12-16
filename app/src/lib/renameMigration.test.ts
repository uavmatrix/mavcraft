import { describe, expect, it } from "vitest";
import { migrateRenamedKeys } from "./renameMigration";

function memStorage(init: Record<string, string>): Storage {
  const m = new Map(Object.entries(init));
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

describe("migrateRenamedKeys", () => {
  it("moves old settings to the new keys once", () => {
    const s = memStorage({ "oxide.settings": "{\"a\":1}", "oxide.units": "{}", other: "x" });
    expect(migrateRenamedKeys(s)).toBe(2);
    expect(s.getItem("mavcraft.settings")).toBe("{\"a\":1}");
    expect(s.getItem("mavcraft.units")).toBe("{}");
    expect(s.getItem("oxide.settings")).toBeNull();
    expect(s.getItem("other")).toBe("x");
    s.setItem("oxide.settings", "late");
    expect(migrateRenamedKeys(s)).toBe(0);
    expect(s.getItem("mavcraft.settings")).toBe("{\"a\":1}");
  });

  it("keeps a value already saved under the new name", () => {
    const s = memStorage({ "oxide.layout": "old", "mavcraft.layout": "new" });
    migrateRenamedKeys(s);
    expect(s.getItem("mavcraft.layout")).toBe("new");
  });
});
