import { describe, expect, it } from "vitest";
import { build, type PartTag } from "./build";
import { droneModel, type DroneInfo } from "../../lib/droneModel";

const ALL = { MNT1_TYPE: { value: 1 }, ARSPD_TYPE: { value: 1 }, RNGFND1_TYPE: { value: 10 }, CHUTE_ENABLED: { value: 1 } };
const FRAMES: Record<string, DroneInfo> = {
  quad: { class: "copter", mav_type: 2 },
  tri: { class: "copter", mav_type: 15 },
  hexa: { class: "copter", mav_type: 13 },
  octo: { class: "copter", mav_type: 14 },
  heli: { class: "copter", mav_type: 4 },
  plane: { class: "plane", mav_type: 1 },
  vtol: { class: "plane", mav_type: 20, vtol: "yes" as DroneInfo["vtol"] },
  rover: { class: "rover", mav_type: 10 },
  boat: { class: "boat" as DroneInfo["class"], mav_type: 11 },
  sub: { class: "sub", mav_type: 12 },
};

describe("the 3D drone's parts", () => {
  for (const [name, info] of Object.entries(FRAMES))
    it(`${name}: everything a label points at can be clicked on the drone itself`, () => {
      const b = build(droneModel(info, ALL)!, "#f97316");
      const drawn = new Set<string>();
      b.group.traverse((o) => {
        const tag = o.userData.part as PartTag | undefined;
        if (tag && !o.userData.disc) for (const id of [tag].flat()) drawn.add(id);
      });
      expect(Object.keys(b.anchors).filter((id) => !drawn.has(id))).toEqual([]);
      expect(Object.keys(b.anchors).length).toBeGreaterThan(4);
      b.dispose();
    });
});
