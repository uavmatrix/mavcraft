// The motor test and Setup's 3D drone, joined: the page says which motor it
// spins and lets a click on the drone's motor do the same as its button.
import { create } from "zustand";

export const useMotorStage = create<{
  active: number | null;
  spin: ((test: number) => void) | null;
  /** The 3D drone stands beside the page, so the page needs no drawing of its own. */
  beside: boolean;
}>(() => ({ active: null, spin: null, beside: false }));
