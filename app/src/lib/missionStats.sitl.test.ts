// The Plan view's predicted flight time against a real flight: ArduCopter SITL
// flies the survey grid from survey.fixture.json to its RTL landing
// (crates/mavcraft-core/tests/ardupilot_sitl_survey.rs writes the flight time,
// average current, the mission and the copter's parameters). Skips unless
// MAVCRAFT_MISSION_STATS_DUMP names the folder with survey-flight.json.
import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { batteryEstimate, missionStats, vehicleSpeeds } from "./missionStats";

// The UI's tsconfig has no Node types; reach Node through globalThis and a dynamic import.
const dir = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.MAVCRAFT_MISSION_STATS_DUMP;
const fsModule: string = "node:fs";

interface Flight {
  mission: MissionItem[];
  startAlt: number;
  seconds: number;
  amps: number;
  params: Record<string, number>;
}

describe.skipIf(!dir)("mission stats on ArduCopter SITL", () => {
  it("predicts the survey's flight time within 10 %", async () => {
    const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync: (p: string, enc: string) => string };
    const f = JSON.parse(fs.readFileSync(`${dir}/survey-flight.json`, "utf8")) as Flight;
    const params = Object.fromEntries(Object.entries(f.params).map(([k, value]) => [k, { value }]));
    const v = vehicleSpeeds(params, "ardupilot", "copter");
    expect(v.cruise).not.toBeNull();
    const s = missionStats(f.mission, { ...v.model, cruise: v.cruise! }, { startAlt: f.startAlt })!;
    console.log(`predicted ${s.time.total.toFixed(1)} s, flown ${f.seconds.toFixed(1)} s`, s.time);
    expect(s.end).toBe("rtl");
    expect(Math.abs(s.time.total - f.seconds) / f.seconds).toBeLessThan(0.1);

    // With the flight's own average current, the estimate matches what it used.
    const b = batteryEstimate(s.time.total, { capacity: params.BATT_CAPACITY?.value ?? null, startPct: 100, amps: f.amps, lowMah: null, critMah: null })!;
    expect(b.usedMah).toBeGreaterThan(0);
    expect(Math.abs(b.usedMah - (f.amps * f.seconds) / 3.6) / b.usedMah).toBeLessThan(0.1);
  });
});
