import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { SETTINGS_INDEX, closedFolds } from "./settingsIndex";

describe("settings the palette jumps to", () => {
  it("each has an English label", () => {
    const missing = SETTINGS_INDEX.filter((e) => !i18n.exists(e.key, { lng: "en" })).map((e) => e.key);
    expect(missing).toEqual([]);
  });

  it("lists each setting once", () => {
    const keys = SETTINGS_INDEX.map((e) => e.key);
    expect(keys.length).toBe(new Set(keys).size);
  });
});

describe("closedFolds", () => {
  // Just enough of an element for closest("[data-fold]") and parentElement.
  type Fake = { dataset: Record<string, string>; parentElement: Fake | null; closest: (s: string) => Fake | null };
  const node = (parent: Fake | null, dataset: Record<string, string> = {}): Fake => {
    const n: Fake = {
      dataset,
      parentElement: parent,
      closest: () => {
        for (let x: Fake | null = n; x; x = x.parentElement) if (x.dataset.fold !== undefined) return x;
        return null;
      },
    };
    return n;
  };

  it("opens every collapsed section around a nested row, innermost first", () => {
    const outer = node(null, { fold: "link.connect", open: "false" });
    const inner = node(node(outer), { fold: "link.manual", open: "false" });
    const row = node(node(inner));
    expect(closedFolds(row as unknown as Element)).toEqual(["link.manual", "link.connect"]);
  });

  it("skips open sections and rows outside any section", () => {
    const outer = node(null, { fold: "link.connect", open: "true" });
    const inner = node(outer, { fold: "link.manual", open: "false" });
    expect(closedFolds(node(inner) as unknown as Element)).toEqual(["link.manual"]);
    expect(closedFolds(node(null) as unknown as Element)).toEqual([]);
    expect(closedFolds(undefined)).toEqual([]);
  });
});
