// The core's airport and airspace store, seen from the UI: area queries, the
// status for the Map drawer, and a "changed" counter that layers and the Plan
// check watch to query again. In the browser preview (no Tauri) the queries
// answer from data set with setPreviewData().
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { inTauri } from "./core";
import { fleetLive } from "./fleet";
import type { Airport, Airspace } from "./airspace";

export type Bbox = [number, number, number, number];

export interface AirspaceStatus {
  loaded: boolean;
  hasKey: boolean;
  fetching: boolean;
  updatingAirports: boolean;
  /** Why the last openAIP fetch failed: "key" (openAIP says the key is
   *  missing or unknown), "blocked" (openAIP refused the request itself),
   *  "rate", "offline", "server", "data" or "other". */
  errorKind?: string | null;
  /** The HTTP status and openAIP's message, or the network error. */
  lastError: string | null;
  airports?: number;
  airports_updated?: number | null;
  /** openAIP countries kept. */
  countries?: number;
  openaip_airspace?: number;
  imported?: { name: string; count: number }[];
}

interface DataState {
  /** Bumped whenever the core's data changes. */
  rev: number;
  status: AirspaceStatus | null;
}

export const useAirspaceData = create<DataState>(() => ({ rev: 0, status: null }));

let preview: { airspace: Airspace[]; airports: Airport[] } = { airspace: [], airports: [] };

/** Browser preview and tests: answer queries from this data. */
export function setPreviewData(airspace: Airspace[], airports: Airport[]) {
  preview = { airspace, airports };
  useAirspaceData.setState((s) => ({ rev: s.rev + 1, status: { loaded: true, hasKey: true, fetching: false, updatingAirports: false, lastError: null, airports: airports.length, countries: 1, openaip_airspace: airspace.length, imported: [] } }));
}

const touches = (a: Bbox, b: Bbox) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

export async function refreshStatus() {
  if (!inTauri) return;
  const status = await invoke<AirspaceStatus>("airspace_status").catch(() => null);
  useAirspaceData.setState({ status });
}

let started = false;
/** Listen for the core's changes (once). */
export function startAirspaceData() {
  if (started || !inTauri) return;
  started = true;
  void refreshStatus();
  void listen("airspace:changed", () => {
    useAirspaceData.setState((s) => ({ rev: s.rev + 1 }));
    void refreshStatus();
  });
}

/** `strict`: a failed query throws instead of answering "none" (the assistant must not call that clear). */
export async function queryAirspace(bbox: Bbox, fetch: boolean, strict = false): Promise<Airspace[]> {
  if (!inTauri) return preview.airspace.filter((a) => touches(a.bbox, bbox));
  startAirspaceData();
  // Each vehicle's country is fetched too, even off screen.
  const points = fetch ? fleetLive.vehicles.filter((v) => v.lat || v.lon).map((v) => [v.lat, v.lon]) : [];
  const q = invoke<Airspace[]>("airspace_query", { bbox, fetch, points });
  return strict ? q : q.catch(() => []);
}

export async function queryAirports(bbox: Bbox, minRank: number, strict = false): Promise<Airport[]> {
  const rank = (k: Airport["kind"]) => (k === "large" ? 3 : k === "medium" ? 2 : k === "small" ? 1 : 0);
  if (!inTauri) return preview.airports.filter((a) => rank(a.kind) >= minRank && a.lat >= bbox[0] && a.lat <= bbox[2] && a.lon >= bbox[1] && a.lon <= bbox[3]);
  startAirspaceData();
  const q = invoke<Airport[]>("airports_query", { bbox, minRank });
  return strict ? q : q.catch(() => []);
}

let airportTry = { at: 0, wait: 0 };
/** Download the airport list when there is none yet. A failed download
 *  (no internet) is tried again later, waiting longer each time (1 min to
 *  30 min), since airspace needs the list to know the countries in view. */
export function ensureAirports(now = Date.now()) {
  const st = useAirspaceData.getState().status;
  if (!inTauri || !st?.loaded || st.updatingAirports || (st.airports ?? 0) > 0) return;
  if (now - airportTry.at < airportTry.wait) return;
  airportTry = { at: now, wait: Math.min(Math.max(airportTry.wait * 2, 60_000), 30 * 60_000) };
  void invoke("airports_update").catch(() => {});
}
