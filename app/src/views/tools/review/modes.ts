// Names and colours of the flight modes on the graph and the timeline.
import i18n from "../../../i18n";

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

export const modeName = (name: string): string => i18n.t(`mode.${name}`, { defaultValue: name });
