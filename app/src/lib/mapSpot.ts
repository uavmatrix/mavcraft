// Where the map draws a vehicle. Its estimated position (GLOBAL_POSITION_INT)
// when it has one. Without it, a flight controller with no GPS fix still often
// knows roughly where it is: the GPS receiver keeps reporting its last known
// position, and a home set earlier is still there. The map shows the vehicle
// at that spot, marked "No GPS" so it can't pass for a live fix. A vehicle
// without any GPS has neither, but has an EKF origin once one is set for it.

/** Where the spot came from: the vehicle's estimate, the GPS without a fix, or home. */
export type SpotSource = "live" | "gps" | "home" | "origin";

export interface SpotInput {
  lat: number;
  lon: number;
  has_position: boolean;
  gps_lat?: number;
  gps_lon?: number;
  has_gps_pos?: boolean;
  home_lat: number;
  home_lon: number;
  has_home: boolean;
  origin_lat?: number;
  origin_lon?: number;
  has_origin?: boolean;
}

export interface MapSpot {
  lat: number;
  lon: number;
  source: SpotSource;
}

const valid = (lat: number, lon: number) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);

/** The vehicle's spot on the map, or null when nothing places it. */
export function mapSpot(v: SpotInput | null | undefined): MapSpot | null {
  if (!v) return null;
  if (v.has_position) return { lat: v.lat, lon: v.lon, source: "live" };
  if (v.has_gps_pos && v.gps_lat !== undefined && v.gps_lon !== undefined && valid(v.gps_lat, v.gps_lon)) return { lat: v.gps_lat, lon: v.gps_lon, source: "gps" };
  if (v.has_home && valid(v.home_lat, v.home_lon)) return { lat: v.home_lat, lon: v.home_lon, source: "home" };
  if (v.has_origin && v.origin_lat !== undefined && v.origin_lon !== undefined && valid(v.origin_lat, v.origin_lon)) return { lat: v.origin_lat, lon: v.origin_lon, source: "origin" };
  return null;
}

/** The i18n key of the "No GPS" note under the icon, or "" for a live position. */
export function spotNoteKey(source: SpotSource): string {
  return source === "gps" ? "map.noGpsLastKnown" : source === "home" ? "map.noGpsAtHome" : source === "origin" ? "map.noGpsAtOrigin" : "";
}

/**
 * Where the map draws home's H. On a Plan map, the plan's own home (its first
 * row, `plan`) when it has a place, as the 3D Plan map does; else, and always
 * on the Fly map, the vehicle's home. Null when neither is known.
 */
export function homeSpot(v: Pick<SpotInput, "home_lat" | "home_lon" | "has_home"> | null | undefined, plan?: { x: number; y: number } | null): { lat: number; lon: number; from: "plan" | "vehicle" } | null {
  if (plan && valid(plan.x, plan.y)) return { lat: plan.x, lon: plan.y, from: "plan" };
  if (v?.has_home && valid(v.home_lat, v.home_lon)) return { lat: v.home_lat, lon: v.home_lon, from: "vehicle" };
  return null;
}
