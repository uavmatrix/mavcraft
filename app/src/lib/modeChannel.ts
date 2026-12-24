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

type Mode = { custom_mode: number; name: string };

/** Modes only some builds have, so they are not in the vehicle's mode list. */
const BUILD_MODES: Record<string, Mode[]> = {
  copter: [{ custom_mode: 28, name: "TURTLE" }],
  plane: [{ custom_mode: 26, name: "AUTOLAND" }],
};

/**
 * The modes a switch position can hold: the vehicle's own, Autoland where the
 * firmware has it (it brings the AUTOLAND_ parameters along; a QuadPlane
 * refuses the mode), and the one that is set already, so that it has a name.
 */
export function switchModes(cls: string | null | undefined, modes: Mode[], params: Record<string, { value: number }>, now: number | undefined): Mode[] {
  const autoland = "AUTOLAND_WP_ALT" in params && !params.Q_ENABLE?.value;
  const more = (BUILD_MODES[cls ?? ""] ?? []).filter((m) => m.custom_mode === now || (m.name === "AUTOLAND" && autoland));
  return [...modes, ...more.filter((m) => !modes.some((o) => o.custom_mode === m.custom_mode))];
}
