// The Plan view's delivery mission (delivery.fixture.json: payload place,
// gripper, winch with the gripper, servo) written to ArduCopter SITL, read
// back, and passed through a .plan and a .waypoints file: each drop must
// still be found as one delivery, as written, so the table groups it, every
// map draws its package marker and the card can open it again.
// crates/mavcraft-core/tests/ardupilot_sitl_delivery.rs writes the dump.
// Skips unless MAVCRAFT_DELIVERY_DUMP names its folder.
import { describe, expect, it } from "vitest";
import type { MissionItem } from "./core";
import { deliveryBlocks, findDeliveries } from "./delivery";

const dir = (globalThis as unknown as { process?: { env: Record<string, string | undefined> } }).process?.env.MAVCRAFT_DELIVERY_DUMP;
const fsModule: string = "node:fs";

interface Dump {
  written: MissionItem[];
  readBack: MissionItem[];
  planFile: MissionItem[];
  waypointsFile: MissionItem[];
}

describe.skipIf(!dir)("deliveries read back from ArduCopter SITL", () => {
  for (const which of ["readBack", "planFile", "waypointsFile"] as const) {
    it(`finds every delivery in the ${which} mission, as written`, async () => {
      const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync: (p: string, enc: string) => string };
      const d = JSON.parse(fs.readFileSync(`${dir}/delivery-mission.json`, "utf8")) as Dump;
      const want = findDeliveries(d.written);
      expect(want.map((f) => f.delivery.method)).toEqual(["place", "gripper", "winch", "servo"]);
      const got = deliveryBlocks(d[which]);
      console.log(which, got.map((f) => `${f.delivery.method} rows ${f.start}-${f.start + f.count - 1}`).join(", "));
      expect(got.map((f) => [f.start, f.count, f.delivery.method, f.delivery.after])).toEqual(want.map((f) => [f.start, f.count, f.delivery.method, f.delivery.after]));
      got.forEach((f, k) => {
        const w = want[k].delivery;
        expect(f.delivery.at.lat).toBeCloseTo(w.at.lat, 6);
        expect(f.delivery.at.lon).toBeCloseTo(w.at.lon, 6);
        expect(f.delivery.cruiseAlt).toBeCloseTo(w.cruiseAlt, 2);
        expect(f.delivery.dropAlt).toBeCloseTo(w.dropAlt, 2);
        expect(f.delivery.maxDescent).toBeCloseTo(w.maxDescent, 2);
        expect(f.delivery.settle).toBe(w.settle);
        expect(f.delivery.wait).toBe(w.wait);
        expect(f.delivery.servo).toEqual(w.method === "servo" ? w.servo : f.delivery.servo);
        expect(f.delivery.winch).toEqual(w.method === "winch" ? w.winch : f.delivery.winch);
      });
    });
  }
});
