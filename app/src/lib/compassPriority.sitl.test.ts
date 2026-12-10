// The compass priority list and its writes on parameters from real ArduCopter
// SITL (three simulated compasses plus three more it finds but can't use).
// crates/mavcraft-core/tests/ardupilot_sitl_compass.rs writes the files at
// each stage and makes exactly the writes checked here. Skips unless
// MAVCRAFT_COMPASS_DUMP names the folder they are in.
import { describe, expect, it } from "vitest";
import { compassOrder, moveEntry, priorityWrites, sensorName } from "./compassPriority";

// The UI's tsconfig has no Node types; reach Node through globalThis and a dynamic import.
const dir = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.MAVCRAFT_COMPASS_DUMP;
const fsModule: string = "node:fs";
const load = async (f: string) => {
  const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync: (p: string, enc: string) => string };
  const raw = JSON.parse(fs.readFileSync(`${dir}/${f}`, "utf8")) as Record<string, number>;
  return Object.fromEntries(Object.entries(raw).map(([k, value]) => [k, { value }]));
};

describe.skipIf(!dir)("compass priority on ArduCopter SITL", () => {
  it("lists the three compasses in order, then the ones it can't use", async () => {
    const p = await load("before.json");
    const o = compassOrder(p)!;
    expect(o.rebootNeeded).toBe(false);
    expect(o.entries.slice(0, 3).map((e) => e.state)).toEqual(["ok", "ok", "ok"]);
    expect(o.entries.length).toBeGreaterThan(3);
    expect(o.entries.slice(3).every((e) => e.state === "spare")).toBe(true);
    expect(o.entries.map((e) => e.id).slice(0, 3)).toEqual([1, 2, 3].map((k) => p[`COMPASS_PRIO${k}_ID`].value));
    // SITL's first compass is a DroneCAN one; the other two are SPI chips.
    expect(o.entries[0].dev.bus).toBe("dronecan");
    expect(o.entries[0].external).toBe(true);
    expect(sensorName(o.entries[1].dev)).toBe("LSM303D");
    expect(sensorName(o.entries[2].dev)).toBe("AK8963");
  });

  it("writes the swap the SITL test made, and asks for a reboot until it is done", async () => {
    const p = await load("before.json");
    const [a, b] = [p.COMPASS_PRIO1_ID.value, p.COMPASS_PRIO2_ID.value];
    expect(priorityWrites(p, moveEntry(compassOrder(p)!.entries, 1, 0))).toEqual([
      ["COMPASS_PRIO1_ID", b],
      ["COMPASS_PRIO2_ID", a],
    ]);
    const pending = compassOrder(await load("pending.json"))!;
    expect(pending.entries.slice(0, 3).map((e) => e.id)).toEqual([b, a, p.COMPASS_PRIO3_ID.value]);
    expect(pending.rebootNeeded).toBe(true);
  });

  it("shows the new order after the reboot, each compass with its own settings", async () => {
    const before = compassOrder(await load("before.json"))!.entries;
    const o = compassOrder(await load("swapped.json"))!;
    expect(o.rebootNeeded).toBe(false);
    const top = o.entries.slice(0, 3);
    expect(top.map((e) => e.id)).toEqual([before[1].id, before[0].id, before[2].id]);
    expect(top.map((e) => e.external)).toEqual([before[1].external, before[0].external, before[2].external]);
    expect(top.every((e) => e.state === "ok")).toBe(true);
  });

  it("flags a compass that isn't there, and Remove brings the left-over one back", async () => {
    const p = await load("missing.json");
    const swapped = compassOrder(await load("swapped.json"))!.entries;
    const o = compassOrder(p)!;
    expect(o.entries[2].state).toBe("missing");
    expect(o.rebootNeeded).toBe(false);
    // The real third compass is now first of the unused ones.
    expect(o.entries[3]).toMatchObject({ id: swapped[2].id, state: "spare" });
    // Remove: the page's writes are the ones the SITL test made.
    const w = priorityWrites(p, o.entries.filter((e) => e.state !== "missing"));
    expect(w).toEqual([["COMPASS_PRIO3_ID", swapped[2].id]]);

    const r = compassOrder(await load("removed.json"))!;
    expect(r.entries.slice(0, 3).map((e) => e.id)).toEqual(swapped.slice(0, 3).map((e) => e.id));
    expect(r.entries.every((e) => e.state !== "missing")).toBe(true);
    expect(r.rebootNeeded).toBe(false);
  });
});
