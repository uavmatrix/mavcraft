// The active vehicle's flight modes as the mode pickers offer them: the
// core's table for its kind, less the modes this very frame can't fly (a
// traditional heli refuses Throw and Flip; see pilotModes).
import { useMemo } from "react";
import { useApp } from "./store";
import { isHeli, pilotModes } from "./heli";
import type { FlightMode } from "./core";

export function useFlightModes(): FlightMode[] {
  const modes = useApp((s) => s.modes);
  const heli = useApp((s) => isHeli(s.t?.firmware, s.t?.mav_type, s.params));
  return useMemo(() => pilotModes(modes, heli), [modes, heli]);
}
