// The user's warning rules on a real flight: ArduCopter SITL flies the survey
// grid (crates/mavcraft-core/tests/ardupilot_sitl_survey.rs records its
// telemetry and fleet row every 250 ms, the rules' tick, from before arming to
// after landing). Each rule runs on the values the app reads for the vehicle
// you fly and, separately, for another fleet vehicle, and must fire when the
// flight says it should. Skips unless MAVCRAFT_FLIGHT_TRACE names the folder
// with flight-trace.json.
import { describe, expect, it, vi } from "vitest";

vi.mock("./speech", () => ({ beep: vi.fn(), say: vi.fn() }));
vi.mock("./windowBridge", () => ({ shareToast: vi.fn() }));

import type { FleetVehicle, Telemetry } from "./core";
import { evaluateRules, newRule, type Firing, type RuleState, type Sample, type WarnRule } from "./warnRules";
import { activeSample, fleetSample, thresholdShown } from "./warnRulesBridge";

// The UI's tsconfig has no Node types; reach Node through globalThis and a dynamic import.
const dir = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.MAVCRAFT_FLIGHT_TRACE;
const fsModule: string = "node:fs";

interface Tick {
  ms: number;
  t: Telemetry;
  fleet: FleetVehicle | null;
}

let trace: Tick[] | null = null;
async function load(): Promise<Tick[]> {
  if (trace) return trace;
  const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync: (p: string, enc: string) => string };
  trace = JSON.parse(fs.readFileSync(`${dir}/flight-trace.json`, "utf8")) as Tick[];
  return trace;
}

interface Fired extends Firing {
  ms: number;
}

/** Run the rules over the flight, as the app does every tick. */
function run(ticks: Tick[], rules: WarnRule[], sample: (k: Tick) => Sample | null): Fired[] {
  const state: RuleState = new Map();
  const out: Fired[] = [];
  for (const k of ticks) {
    const s = sample(k);
    for (const f of evaluateRules(rules, s ? [s] : [], state, k.ms, thresholdShown)) out.push({ ...f, ms: k.ms });
  }
  return out;
}

const asActive = (k: Tick) => activeSample(k.t);
const asFleet = (k: Tick) => (k.fleet ? fleetSample(k.fleet) : null);

/** When the flight first meets a condition, ms. */
const first = (ticks: Tick[], f: (t: Telemetry) => boolean) => ticks.find((k) => f(k.t))?.ms ?? NaN;

describe.skipIf(!dir)("warning rules on an ArduCopter SITL flight", () => {
  it("has a whole flight to work on", async () => {
    const ticks = await load();
    expect(ticks.length).toBeGreaterThan(300);
    expect(ticks[0].t.armed).toBe(false);
    expect(ticks.at(-1)!.t.armed).toBe(false);
    expect(ticks.some((k) => k.t.armed && k.t.alt_rel > 25)).toBe(true);
    expect(ticks.every((k) => k.fleet && k.fleet.sysid === k.t.sysid)).toBe(true);
  });

  for (const [who, sample] of [
    ["the vehicle you fly", asActive],
    ["another fleet vehicle", asFleet],
  ] as const) {
    describe(who, () => {
      it("fires a height rule once, after it held for its time", async () => {
        const ticks = await load();
        const r = newRule({ id: "high", key: "alt_rel", cmp: "gt", value: 25, holdS: 2, repeatS: 0, armedOnly: true, vehicle: "all" });
        const fired = run(ticks, [r], sample);
        expect(fired).toHaveLength(1);
        const above = first(ticks, (t) => t.alt_rel > 25);
        // Held 2 s, read every 250 ms (and the fleet row can lag a tick).
        expect(fired[0].ms - above).toBeGreaterThanOrEqual(1750);
        expect(fired[0].ms - above).toBeLessThan(3000);
        expect(fired[0].value).toBeGreaterThan(25);
        expect(fired[0].repeat).toBe(false);
      });

      it("repeats every 30 s by default while the condition lasts", async () => {
        const ticks = await load();
        const r = newRule({ id: "high30", key: "alt_rel", cmp: "gt", value: 25, armedOnly: true, vehicle: "all" });
        const fired = run(ticks, [r], sample);
        const above = ticks.filter((k) => k.t.alt_rel > 25);
        const span = above.at(-1)!.ms - above[0].ms;
        // One when it has held 2 s, then one every 30 s (a tick either way at the edges).
        const want = Math.floor((span - 2000) / 30_000) + 1;
        expect(fired.length).toBeGreaterThanOrEqual(Math.max(2, want - 1));
        expect(fired.length).toBeLessThanOrEqual(want + 1);
        expect(fired.slice(1).every((f) => f.repeat)).toBe(true);
        for (let i = 1; i < fired.length; i++) expect(fired[i].ms - fired[i - 1].ms).toBeGreaterThanOrEqual(30_000);
      });

      it("never fires a rule the flight doesn't meet", async () => {
        const ticks = await load();
        const rules = [
          newRule({ id: "sats", key: "gps_sats", cmp: "lt", value: 6, vehicle: "all" }),
          newRule({ id: "fast", key: "groundspeed", cmp: "gt", value: 20, vehicle: "all" }),
        ];
        expect(run(ticks, rules, sample)).toEqual([]);
      });

      it("keeps an armed-only rule quiet on the ground, where the same rule without it fires", async () => {
        const ticks = await load();
        // On the ground before arming: low, and disarmed.
        const ground = ticks.slice(0, ticks.findIndex((k) => k.t.armed));
        expect(ground.length).toBeGreaterThan(20);
        const low = { key: "alt_rel", cmp: "lt" as const, value: 1, holdS: 1, repeatS: 0, vehicle: "all" as const };
        expect(run(ground, [newRule({ ...low, id: "low", armedOnly: true })], sample)).toEqual([]);
        expect(run(ground, [newRule({ ...low, id: "low", armedOnly: false })], sample)).toHaveLength(1);
      });

      it("fires a battery rule when the remaining charge drops below it", async () => {
        const ticks = await load();
        const r = newRule({ id: "batt", key: "battery_remaining", cmp: "lt", value: 90, holdS: 0, repeatS: 0, vehicle: "all" });
        const fired = run(ticks, [r], sample);
        expect(fired).toHaveLength(1);
        const below = first(ticks, (t) => t.battery_remaining >= 0 && t.battery_remaining < 90);
        expect(Math.abs(fired[0].ms - below)).toBeLessThanOrEqual(500);
        expect(fired[0].value).toBeLessThan(90);
      });

      it("repeats a speed rule while the copter flies the lanes, and only then", async () => {
        const ticks = await load();
        const r = newRule({ id: "speed", key: "groundspeed", cmp: "gt", value: 4, holdS: 1, repeatS: 10, vehicle: "all" });
        const fired = run(ticks, [r], sample);
        const fast = ticks.filter((k) => k.t.groundspeed > 4);
        expect(fired.length).toBeGreaterThanOrEqual(3);
        // Every firing is while the copter is fast, never on the ground.
        for (const f of fired) {
          const k = ticks.find((x) => x.ms === f.ms)!;
          expect(k.t.armed).toBe(true);
          expect(k.t.alt_rel).toBeGreaterThan(20);
        }
        expect(fired[0].ms).toBeGreaterThanOrEqual(fast[0].ms);
        expect(fired.at(-1)!.ms).toBeLessThanOrEqual(fast.at(-1)!.ms + 500);
      });

      it("fires a distance rule going out and is clear again once home", async () => {
        const ticks = await load();
        const r = newRule({ id: "far", key: "dist_to_home", cmp: "gt", value: 50, repeatS: 0, vehicle: "all" });
        const state: RuleState = new Map();
        let n = 0;
        for (const k of ticks) {
          const s = sample(k);
          n += evaluateRules([r], s ? [s] : [], state, k.ms, thresholdShown).length;
        }
        expect(n).toBeGreaterThanOrEqual(1);
        // Back home and landed: the episode is over, so the next trip fires anew.
        expect(state.get(`far@${ticks[0].t.sysid}`)?.fired).toBeNull();
      });
    });
  }

  it("reads the same values for the vehicle you fly and from its fleet row", async () => {
    const ticks = await load();
    for (const key of ["alt_rel", "groundspeed", "battery_remaining", "dist_to_home", "gps_sats"]) {
      let same = 0;
      for (const k of ticks) {
        const a = activeSample(k.t).read(key);
        const f = fleetSample(k.fleet!).read(key);
        const missing = Number.isNaN(a) || Number.isNaN(f);
        if (missing ? Number.isNaN(a) && Number.isNaN(f) : Math.abs(a - f) < 0.5) same++;
      }
      // Every value is known on this flight.
      expect(ticks.every((k) => Number.isFinite(activeSample(k.t).read(key))), key).toBe(true);
      // The fleet row is a separate snapshot; allow a few ticks where it lags.
      expect(same / ticks.length, key).toBeGreaterThan(0.95);
    }
  });
});
