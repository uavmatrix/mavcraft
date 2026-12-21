// ArduPilot's RC flight mode switch: which parameters hold it, and on which channels it can be.

/** Rover calls them MODE1-6 and MODE_CH; Sub has no mode switch (it uses joystick buttons). */
export function modeParams(cls: string | null | undefined): { prefix: string | null; chParam: string } {
  if (cls === "rover" || cls === "boat") return { prefix: "MODE", chParam: "MODE_CH" };
  if (cls === "sub" || cls === "other" || !cls) return { prefix: null, chParam: "FLTMODE_CH" };
  return { prefix: "FLTMODE", chParam: "FLTMODE_CH" };
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The values the mode channel parameter takes: 0 is off. Copter starts at 5 and ends at 15, Plane and Rover take all 16. */
export function modeChannels(cls: string | null | undefined): number[] {
  return cls === "plane" || cls === "rover" || cls === "boat" ? range(0, 16) : [0, ...range(5, 15)];
}
