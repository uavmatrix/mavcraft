// Without internet and with nothing stored, no ground height comes. Plan said "Reading terrain…" for ever then, the
// profile strip "Clear of terrain", and Write went through without a word.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import "../../i18n";
import type { MissionItem } from "../../lib/core";
import { useLowLegs } from "../../lib/clearance";
import { useApp } from "../../lib/store";
import { askGroundAgain, computeProfile, groundMissing, sameGround, useGroundRetry } from "../../lib/terrainProfile";

let ground: (lat: number) => number | null = () => null;
vi.mock("../../lib/offline", async (load) => ({ ...(await load<typeof import("../../lib/offline")>()), groundElevation: async (lat: number) => ground(lat) }));
vi.mock("../../views/PlanView", () => ({ NumInput: () => null }));
const { groundHits } = await import("./TerrainCheck");
const { HeightProfile } = await import("./HeightProfile");

const row = (seq: number, o: Partial<MissionItem> = {}): MissionItem => ({ seq, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 48 + seq / 1000, y: 15, z: 30, ...o });
const home = row(0, { frame: 0, z: 200 });
const route = [home, row(1), row(2)];

async function shown(items: MissionItem[]) {
  const profile = await computeProfile(items, 20, async (lat) => ground(lat));
  Object.assign(useLowLegs.getInitialState(), { mission: profile && items, profile, legs: [] });
  Object.assign(useApp.getInitialState(), { mission: items });
  return renderToStaticMarkup(<HeightProfile onSelect={() => {}} onOpen={() => {}} />);
}

describe("a route over ground nobody could read", () => {
  beforeEach(() => void (ground = () => null));
  afterEach(() => vi.unstubAllGlobals());

  it("isn't counted as clear when it is written", async () => {
    vi.stubGlobal("window", globalThis);
    expect(await groundHits(route)).toBeNull();
    // Half of it is known: that half is clear, the rest isn't checked.
    ground = (lat) => (lat < 48.001 ? 200 : null);
    expect(await groundHits(route)).toBeNull();
    ground = () => 200;
    expect(await groundHits(route)).toBe(0);
    ground = (lat) => (lat > 48.0015 ? 300 : 200);
    expect(await groundHits(route)).toBeGreaterThan(0);
  });

  it("isn't missing where there is no route to check", async () => {
    vi.stubGlobal("window", globalThis);
    expect(await groundHits([home, row(1, { command: 178 }), row(2, { command: 206 })])).toBe(0);
  });

  it("is asked for again after a while or once there is internet, until all of it is known", async () => {
    vi.useFakeTimers();
    const online: (() => void)[] = [];
    vi.stubGlobal("window", { setTimeout, clearTimeout, addEventListener: (_: string, f: () => void) => online.push(f), removeEventListener: (_: string, f: () => void) => online.splice(online.indexOf(f), 1) });
    const asked = () => useGroundRetry.getState().n;
    const p = (await computeProfile(route, 20, async () => null))!;
    // Two places wait for the same ground: asked for once.
    const [a, b] = [askGroundAgain(p)!, askGroundAgain(p)!];
    vi.advanceTimersByTime(14_000);
    expect(asked()).toBe(0);
    vi.advanceTimersByTime(2_000);
    expect(asked()).toBe(1);
    a();
    b();
    askGroundAgain(p)!;
    online[0]();
    expect(asked()).toBe(2);
    expect(askGroundAgain((await computeProfile(route, 20, async () => 200))!)).toBeUndefined();
    vi.useRealTimers();
  });

  it("counts the ground under a jump too", async () => {
    const p = (await computeProfile(route, 20, async () => 200))!;
    expect(groundMissing(p)).toBe(false);
    expect(sameGround(p, (await computeProfile(route, 20, async () => 200))!)).toBe(true);
    expect(sameGround(p, (await computeProfile(route, 20, async () => null))!)).toBe(false);
    expect(groundMissing({ ...p, jumps: [{ ...p, ground: p.ground.map(() => null) }] })).toBe(true);
  });

  it("says so in the height profile instead of still reading", async () => {
    expect(await shown(route)).toContain("No ground height for this area");
    // Drawn as far as it is known, and said not to be checked.
    ground = (lat) => (lat < 48.001 ? 200 : null);
    expect(await shown(route)).toMatch(/Couldn.*t check the whole route.*<svg/s);
  });

  it("asks for points when the plan goes nowhere, whatever the ground", async () => {
    ground = () => 200;
    const stay = [home, row(1, { command: 22, x: 0, y: 0 }), row(2, { command: 20, x: 0, y: 0 })];
    expect(await shown(stay)).toContain("once there are two points");
  });
});
