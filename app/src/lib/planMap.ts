// What the Plan map (2D, or 3D while it is shown) tells the cards that stand
// beside its points: where a point is on screen, and when that changed.
import { create } from "zustand";
import { useApp } from "./store";

type Spot = { x: number; y: number };
export const planMap = {
  /** Where a mission row's pin is, in pixels from the map's top left; null when it has none in view. */
  flat: null as ((seq: number) => Spot | null) | null,
  /** The same for the 3D map, while that is shown. */
  solid: null as ((seq: number) => Spot | null) | null,
  moved: new Set<() => void>(),
};
export const pinOnMap = (seq: number) => (planMap.solid ?? planMap.flat)?.(seq) ?? null;
export const mapMoved = () => {
  for (const f of planMap.moved) f();
};

/** Whether the picked point's settings stand beside it. Clicking a point opens them; placing new ones doesn't. */
export const usePointCard = create<{ open: boolean }>()(() => ({ open: false }));
export function openPoint(seq: number) {
  useApp.getState().set({ selectedWp: seq });
  usePointCard.setState({ open: true });
}
export const closePoint = () => usePointCard.setState({ open: false });
