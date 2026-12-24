import { afterEach, describe, expect, it, vi } from "vitest";
import "../i18n";
import { core } from "../lib/core";
import { useApp } from "../lib/store";
import { setParamBit } from "./ParamControls";

afterEach(() => vi.restoreAllMocks());

describe("bits of one parameter", () => {
  it("are all stored when four are pressed before the vehicle answered the first", async () => {
    const put = (value: number) => useApp.setState({ params: { CAN_D1_UC_ESC_BM: { name: "CAN_D1_UC_ESC_BM", value, ptype: 6, index: 0 } } as never });
    put(0);
    const sent: number[] = [];
    vi.spyOn(core, "setParam").mockImplementation(async (_name, v) => {
      sent.push(v);
      await new Promise((r) => setTimeout(r, 5));
      put(v);
      return v;
    });
    await Promise.all([0, 1, 2, 3].map((bit) => setParamBit("CAN_D1_UC_ESC_BM", bit, true, null)));
    expect(sent).toEqual([1, 3, 7, 15]);
  });
});

// A page that works out the new mask from the value on screen loses the bit pressed just before.
describe("bitmask switches", () => {
  const pages = import.meta.glob<string>("../views/{setup,tools}/**/*.tsx", { query: "?raw", import: "default", eager: true });
  it("go through setParamBit", () => {
    expect(Object.keys(pages).length).toBeGreaterThan(20);
    const raw = Object.entries(pages).filter(([, s]) => /(setParam\([^\n]*|write\(\[\[[^\n]*)(\^|\| \(1 <<|& ~)/.test(s));
    expect(raw.map(([f]) => f)).toEqual([]);
  });
});
