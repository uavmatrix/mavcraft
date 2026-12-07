// Size of the vehicle icons on the Fly map: a global default in the Map settings,
// and a per-vehicle choice in the vehicle's right-click menu.

export type IconSize = "s" | "m" | "l" | "xl";
export const ICON_SIZES: IconSize[] = ["s", "m", "l", "xl"];

/** Scale of the icon at each size. Medium is the icon as it has always been drawn. */
export const ICON_SCALE: Record<IconSize, number> = { s: 0.75, m: 1, l: 1.3, xl: 1.6 };

/** A base size in px (for the icon, its ring, its label offset) at this icon size. */
export function iconPx(base: number, size: IconSize): number {
  return Math.round(base * ICON_SCALE[size]);
}
