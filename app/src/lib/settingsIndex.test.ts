import { describe, expect, it } from "vitest";
import i18n from "../i18n";
import { LANGUAGES } from "./language";
import { SETTINGS_INDEX, closedFolds, inFold } from "./settingsIndex";

describe("settings the palette jumps to", () => {
  it("each has an English label", () => {
    const missing = SETTINGS_INDEX.filter((e) => !i18n.exists(e.key, { lng: "en" })).map((e) => e.key);
    expect(missing).toEqual([]);
  });

  it("lists each setting once", () => {
    const keys = SETTINGS_INDEX.map((e) => e.key);
    expect(keys.length).toBe(new Set(keys).size);
  });

  it("names the section of every label that another setting in the drawer shares, in any language", () => {
    const unclear: string[] = [];
    for (const { code } of LANGUAGES) {
      const label = (key: string) => i18n.t(key, { lng: code }).trim();
      for (const e of SETTINGS_INDEX) {
        const same = SETTINGS_INDEX.filter((o) => o.drawer === e.drawer && label(o.key) === label(e.key));
        // One of them may be the section title that comes first; the others need a section.
        if (same.length > 1 && same.filter((o) => !o.fold).length > 1) unclear.push(`${code}: ${e.key}`);
      }
    }
    expect(unclear).toEqual([]);
  });

  it("knows Battery low is also an announcement", () => {
    expect(i18n.t("alerts.sayBattery", { lng: "en" })).toBe(i18n.t("alerts.battLowPct", { lng: "en" }));
    expect(SETTINGS_INDEX.find((e) => e.key === "alerts.battLowPct")?.fold).toBe("alerts.thresholds");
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

describe("inFold", () => {
  type Fake = { name: string; dataset: Record<string, string>; parentElement: Fake | null; closest: () => Fake | null; hasAttribute: (a: string) => boolean };
  const node = (name: string, parent: Fake | null, dataset: Record<string, string> = {}, title = false): Fake => {
    const n: Fake = {
      name,
      dataset,
      parentElement: parent,
      hasAttribute: (a) => title && a === "data-fold-title",
      closest: () => {
        for (let x: Fake | null = n; x; x = x.parentElement) if (x.dataset.fold !== undefined) return x;
        return null;
      },
    };
    return n;
  };
  const pick = (els: Fake[], fold?: string) => inFold(els as unknown as HTMLElement[], fold).map((x) => (x as unknown as Fake).name);
  const announce = node("announce", null, { fold: "alerts.announce" });
  const thresholds = node("thresholds", null, { fold: "alerts.thresholds" });
  const voice = node("voice", null, { fold: "alerts.voice" });

  it("picks the row in the section that was meant", () => {
    const both = [node("say", node("row", announce)), node("limit", node("row", thresholds))];
    expect(pick(both, "alerts.thresholds")).toEqual(["limit"]);
    expect(pick(both)).toEqual(["say", "limit"]);
  });

  it("picks a row over the title of its own section, and the title when it is the only match", () => {
    const title = node("title", voice, {}, true);
    expect(pick([title, node("row", voice)], "alerts.voice")).toEqual(["row"]);
    expect(pick([title], "alerts.voice")).toEqual(["title"]);
  });

  it("falls back to any match where the drawer has no such section", () => {
    expect(pick([node("row", null)], "alerts.voice")).toEqual(["row"]);
  });
});
