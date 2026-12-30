// The mission's airspace check, shared by the Plan toolbar chip and the AI
// assistant's mission drafts: the airspace shown on the map and the airport
// rings, against the path the mission flies.
import { checkMission, missionBbox, missionPath, nearAirports, samplePath, shown, useAirspacePrefs, type Conflict, type NearAirport } from "./airspace";
import { queryAirports, queryAirspace } from "./airspaceData";
import { homeAmsl, withVehicleHome } from "./homeItem";
import { isNavWithPosition, newWaypoint } from "./mission";
import { groundElevation, quickGround } from "./offline";
import { rallyTaken } from "./returnTo";
import { landsLevel, returnFlight } from "./terrainProfile";
import type { MissionItem } from "./core";

export interface AirspaceResult {
  conflicts: Conflict[];
  near: NearAirport[];
  /** False when nothing was checked: the check or the airspace layer is off, or the data couldn't be read. */
  checked: boolean;
}

/** How long the check waits for the ground along the route. */
const RELIEF_MS = 5000;

/**
 * Airspace the mission enters and airports it passes near. `strict`: a data
 * error gives checked: false instead of an empty (clear-looking) result.
 */
export async function checkMissionAirspace(mission: MissionItem[], strict = false): Promise<AirspaceResult> {
  const items = withVehicleHome(mission);
  const p = useAirspacePrefs.getState();
  const ret = returnFlight();
  // The rally points its Return rows end at belong to the area it flies over.
  const rally = rallyTaken(items, ret?.to);
  const area = [...items, ...rally.map((r) => newWaypoint(1, r.lat, r.lon, r.alt))];
  const bbox = missionBbox(area, 1000);
  if (!p.planCheck || !bbox || items.length < 2) return { conflicts: [], near: [], checked: false };
  let airspace: Awaited<ReturnType<typeof queryAirspace>>;
  let airports: Awaited<ReturnType<typeof queryAirports>>;
  try {
    [airspace, airports] = await Promise.all([
      p.show ? queryAirspace(bbox, p.autoFetch, strict) : Promise.resolve([]),
      p.airports && p.ringKm ? queryAirports(missionBbox(area, p.ringKm * 1000 + 1000)!, 1, strict) : Promise.resolve([]),
    ]);
  } catch {
    return { conflicts: [], near: [], checked: false };
  }
  // Ground under the rows that have a position (and home), and under those rally points, for floors measured from the ground.
  const ground = new Map<string, number | null>();
  const key = (lat: number, lon: number) => `${lat.toFixed(6)},${lon.toFixed(6)}`;
  const spots = items.filter((it, i) => (i === 0 || isNavWithPosition(it)) && (it.x !== 0 || it.y !== 0)).map((it) => ({ lat: it.x, lon: it.y }));
  await Promise.all([...spots, ...rally].map(async (p) => ground.set(key(p.lat, p.lon), await groundElevation(p.lat, p.lon).catch(() => null))));
  const path = missionPath(items, homeAmsl(items), (lat, lon) => ground.get(key(lat, lon)) ?? null, { ret, level: landsLevel() });
  // The hills and valleys on the way. Only their shape counts, so not from Kartverket, which would be asked for every point.
  // A map tile that is slow to come doesn't hold the answer back: then the ground is as even as between the rows.
  const relief = airspace.length ? await Promise.race([Promise.all(samplePath(path).map((s) => quickGround(s.lat, s.lon).catch(() => null))), new Promise<undefined>((r) => setTimeout(() => r(undefined), RELIEF_MS))]) : undefined;
  return { conflicts: checkMission(path, airspace, (a) => shown(a, p), relief), near: nearAirports(path, airports, p.ringKm), checked: p.show };
}

