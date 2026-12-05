// The HUD draws at display rate and glides towards each 10-25 Hz telemetry
// sample. A HUD that has just mounted (picking a video source, stopping the
// video, popping it out, restoring a minimized panel) must start where the
// vehicle is, not at zero: gliding from level and north made the horizon and
// heading tape swing round every time the video changed.
import { approachDeg360, approachRad } from "./angles";

export interface HudSmooth {
  roll: number;
  pitch: number;
  hdg: number;
  alt: number;
  spd: number;
  /** False until the first sample: that one is taken as is, with no glide. */
  seeded: boolean;
}

export interface HudSample {
  roll: number;
  pitch: number;
  heading: number;
  alt: number;
  spd: number;
}

export function newHudSmooth(): HudSmooth {
  return { roll: 0, pitch: 0, hdg: 0, alt: 0, spd: 0, seeded: false };
}

/** Moves `sm` a fraction `k` towards `s`; the first sample is copied straight in. */
export function stepHudSmooth(sm: HudSmooth, s: HudSample, k: number): void {
  if (!sm.seeded) {
    sm.roll = approachRad(0, s.roll, 1);
    sm.pitch = approachRad(0, s.pitch, 1);
    sm.hdg = approachDeg360(0, s.heading, 1);
    sm.alt = s.alt;
    sm.spd = s.spd;
    sm.seeded = true;
    return;
  }
  // Roll and heading wrap at ±180°: step the short way, or the horizon
  // spins a full turn when the vehicle goes inverted or crosses north.
  sm.roll = approachRad(sm.roll, s.roll, k);
  sm.pitch = approachRad(sm.pitch, s.pitch, k);
  sm.hdg = approachDeg360(sm.hdg, s.heading, k);
  // Switching between home and sea level jumps rather than glides.
  sm.alt = Math.abs(s.alt - sm.alt) > 200 ? s.alt : sm.alt + (s.alt - sm.alt) * k;
  sm.spd += (s.spd - sm.spd) * k;
}
