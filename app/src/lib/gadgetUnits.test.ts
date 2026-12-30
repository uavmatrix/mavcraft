import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { core } from "./core";
import { exportCockpit, importCockpit } from "./gadgetBoard";
import { limitsIn, startGadgetUnits, tidy } from "./gadgetUnits";
import { useApp, type GadgetCfg } from "./store";
import { UNIT_PRESETS, useUnits } from "./units";

const g = (over: Partial<GadgetCfg>): GadgetCfg => ({ id: "a", kind: "readout", field: "alt_rel", x: 0, y: 0, w: 150, h: 76, ...over });
const { metric, imperial, aviation } = UNIT_PRESETS;

describe("a gadget's own limits when the units are switched", () => {
  let stop = () => {};
  beforeEach(() => {
    useUnits.getState().reset();
    stop = startGadgetUnits();
  });
  afterEach(() => {
    stop();
    useUnits.getState().reset();
    useApp.getState().setSettings({ gadgets: [], cockpits: [] });
    vi.restoreAllMocks();
  });
  const first = () => useApp.getState().settings.gadgets[0];

  it("keep their height: 120 m is 393.7 ft, and 120 m again", () => {
    useApp.getState().setSettings({
      gadgets: [g({ min: 0, max: 200, warn: 100, crit: 120 })],
      cockpits: [{ id: "c", name: "C", w: 1, h: 1, gadgets: [g({ crit: 120 })] }],
    });
    useUnits.getState().set(imperial);
    expect(first()).toMatchObject({ min: 0, max: 656.2, warn: 328.1, crit: 393.7 });
    expect(useApp.getState().settings.cockpits[0].gadgets[0].crit).toBe(393.7);
    useUnits.getState().set({ alt: "m" });
    expect(first()).toMatchObject({ min: 0, max: 200, warn: 100, crit: 120 });
    // Undo of a reset goes the same way.
    useUnits.getState().set(aviation);
    useUnits.getState().reset();
    expect(first().crit).toBe(120);
  });

  it("changes a gauge's colour bands too, and leaves out what has no such unit", () => {
    const gauge = g({ kind: "gauge", field: "groundspeed", inst: { bands: [{ from: 20, to: 40, color: "red" }] } });
    expect(limitsIn(gauge, metric, { ...metric, speed: "km/h" }).inst!.bands).toEqual([{ from: 72, to: 144, color: "red" }]);
    // Another quantity's unit, a value without one, a gadget without limits, the radar's range in metres.
    expect(limitsIn(gauge, metric, { ...metric, alt: "ft" })).toBe(gauge);
    for (const x of [g({ field: "battery_voltage", crit: 21 }), g({}), g({ kind: "proximity", field: "", max: 10 })]) expect(limitsIn(x, metric, imperial)).toBe(x);
  });

  it("gives back the number that was typed", () => {
    for (const v of [3, 7.5, 28, 34, 120, 1234, -8]) {
      for (const [field, to] of [["alt_rel", imperial], ["groundspeed", imperial], ["groundspeed", aviation], ["climb", imperial]] as const) {
        const there = limitsIn(g({ field, crit: v }), metric, to);
        expect(limitsIn(there, to, metric).crit, `${field} ${v}`).toBe(v);
      }
    }
    // Degrees don't share a zero.
    const f = { ...metric, temp: "F" } as typeof metric;
    for (const v of [-40, -4, 0, 1, 10, 32, 33.5, 140]) for (const [a, b] of [[f, metric], [metric, f]]) {
      const there = limitsIn(g({ field: "", crit: v }), a, b);
      expect(limitsIn(there, b, a).crit, `${v}`).toBe(v);
    }
    expect(tidy(0)).toBe(0);
  });

  it("reads a cockpit file in the units it was saved in", async () => {
    let file = "";
    vi.spyOn(core, "jsonSave").mockImplementation(async (_n, text) => void (file = text) as never);
    vi.spyOn(core, "jsonOpen").mockImplementation(async () => file);
    useApp.getState().setSettings({ cockpits: [{ id: "c", name: "C", w: 1, h: 1, gadgets: [g({ crit: 120 })] }] });
    await exportCockpit("c");
    useUnits.getState().set(imperial);
    await importCockpit();
    expect(useApp.getState().settings.cockpits.map((c) => c.gadgets[0].crit)).toEqual([393.7, 393.7]);
    // A broken band is left for the import to sort out.
    file = JSON.stringify({ ...JSON.parse(file), gadgets: [g({ kind: "gauge", crit: 120, inst: { bands: [null, { from: 1, to: 2, color: "red" }] as never } })] });
    await expect(importCockpit()).resolves.toBeTruthy();
    // An older file doesn't say: taken as it is.
    file = JSON.stringify({ ...JSON.parse(file), units: undefined });
    await importCockpit();
    expect(useApp.getState().settings.cockpits[3].gadgets[0].crit).toBe(120);
  });
});
