// Names and colours of the flight modes on the graph and the timeline.
import type { VehicleClass } from "../../../lib/core";
import { modeLabel } from "../../../lib/modeName";
import type { LogInfo } from "../../../lib/review";

const PALETTE = ["#38bdf8", "#a3e635", "#f97316", "#e879f9", "#facc15", "#2dd4bf", "#f87171", "#818cf8", "#fb7185", "#34d399", "#fbbf24", "#60a5fa"];

const assigned = new Map<string, string>();

/** A steady colour per mode name: modes get the palette in the order first seen, so neighbours differ. */
export function modeColor(name: string): string {
  let c = assigned.get(name);
  if (!c) {
    c = PALETTE[assigned.size % PALETTE.length];
    assigned.set(name, c);
  }
  return c;
}

/** A mode's name as the rest of the app shows it for the kind of vehicle that made the log. */
export const modeName = (name: string, info: Pick<LogInfo, "format" | "vehicle"> | null): string =>
  modeLabel(name, info && { firmware: info.format === "ulog" ? "px4" : "ardupilot", class: info.vehicle as VehicleClass });
