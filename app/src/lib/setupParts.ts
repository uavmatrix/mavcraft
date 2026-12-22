// The parts of the drone that Setup's 3D view points at: which page each one
// opens and how it stands. And what is still missing before it can fly.
import type { Anchor } from "../components/drone3d/build";
import type { Firmware } from "./core";
import type { DroneModel } from "./droneModel";
import { pageUsable, type PageState } from "./setupAvailability";
import type { SetupPage } from "./setupPages";
import { stepCheck, type WizardStep } from "./setupWizard";

export interface Part {
  anchor: Anchor;
  page: SetupPage;
  /** done and todo as the vehicle's own parameters show it; plain when they can't tell. */
  state: "done" | "todo" | "off" | "plain";
}

type Params = Record<string, { value: number } | undefined>;

/** Extras are only drawn (and named) when they are switched on. */
const EXTRAS: Anchor[] = ["airspeed", "gimbal", "rangefinder", "parachute"];

export function setupParts(m: DroneModel, states: Record<SetupPage, PageState>, done: Partial<Record<SetupPage, boolean | undefined>>): Part[] {
  const heli = m.kind === "heli";
  const pages: [Anchor, SetupPage][] = [
    ["gps", "compass"],
    ["autopilot", "accel"],
    ["battery", "battery"],
    ["radio", "radio"],
    ["motors", heli ? "heliRotor" : "motors"],
    ["servos", heli ? "heliSwash" : "servos"],
    ["airspeed", "airspeed"],
    ["gimbal", "gimbal"],
    ["rangefinder", "rangefinder"],
    ["parachute", "parachute"],
  ];
  const has = (a: Anchor) => (a === "servos" ? m.kind !== "copter" && m.kind !== "sub" : !EXTRAS.includes(a) || m[a as "gimbal"]);
  // PX4 tests its control surfaces on its Actuators page.
  const open = ([a, p]: [Anchor, SetupPage]): [Anchor, SetupPage] => {
    const s = states[p];
    return a === "servos" && s.kind === "unavailable" && s.goto === "motors" ? [a, "motors"] : [a, p];
  };
  return pages
    .map(open)
    .filter(([a, p]) => has(a) && pageUsable(states[p]))
    .map(([anchor, page]) => ({ anchor, page, state: anchor === "servos" && page === "motors" ? "plain" : states[page].kind === "off" ? "off" : done[page] === true ? "done" : done[page] === false ? "todo" : "plain" }));
}

/** The part a page is about, to point the camera at it. */
export const partOf = (parts: Part[], page: SetupPage): Anchor | null =>
  parts.find((p) => p.page === page)?.anchor ?? (page === "esc" ? (parts.find((p) => p.page === "motors")?.anchor ?? null) : page === "compassmot" ? "gps" : null);

/** The steps the vehicle's parameters show are clearly not done, in the order to do them. */
export const stepsLeft = (steps: WizardStep[], fw: Firmware | null | undefined, params: Params): WizardStep[] => steps.filter((s) => stepCheck(s, fw, params) === false);
