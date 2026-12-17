// What the Vehicle drawer's flight buttons say and show on this vehicle,
// from the core's command meanings (never a copy of them).
import type { VehicleProfile } from "./core";

export interface FlightButtons {
  /** Takeoff and its altitude apply: not on a rover, boat or sub. */
  takeoff: boolean;
  /** The mode the Return button switches to when it isn't plain RTL (SURFACE on a sub), for its label. */
  rtlMode: string | null;
  /** Show the Land button: not where it does the same as Return (a sub surfaces for both). */
  land: boolean;
  /** The mode Land switches to when it doesn't land (HOLD on a rover or boat), for its label. */
  landMode: string | null;
}

const LANDS = ["LAND", "QLAND"];

export function flightButtons(p: VehicleProfile | null | undefined): FlightButtons {
  const c = p?.commands;
  // Until the vehicle is known (or a plane is asked whether it is a QuadPlane) the buttons stay, disabled.
  if (!p || !c?.supported || p.kind.vtol === "unknown") return { takeoff: true, rtlMode: null, land: true, landMode: null };
  const landMode = c.land?.type === "mode" && !LANDS.includes(c.land.mode) ? c.land.mode : null;
  const rtlMode = c.rtl && c.rtl !== "RTL" ? c.rtl : null;
  return {
    takeoff: !!c.takeoff,
    rtlMode,
    land: !(landMode && landMode === c.rtl),
    landMode,
  };
}
