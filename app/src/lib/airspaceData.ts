// The core's airport and airspace store, seen from the UI: area queries, the
// status for the Map drawer, and a "changed" counter that layers and the Plan
// check watch to query again. In the browser preview (no Tauri) the queries
// answer from data set with setPreviewData().
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import { inTauri } from "./core";
import type { Airport, Airspace } from "./airspace";

export type Bbox = [number, number, number, number];

export interface AirspaceStatus {
  loaded: boolean;
  hasKey: boolean;
  fetching: boolean;
  updatingAirports: boolean;
  /** "key": openAIP refused the key; anything else is a network or server error. */
  lastError: string | null;
  airports?: number;
  airports_updated?: number | null;
  cells?: number;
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
  useAirspaceData.setState((s) => ({ rev: s.rev + 1, status: { loaded: true, hasKey: true, fetching: false, updatingAirports: false, lastError: null, airports: airports.length, cells: 1, openaip_airspace: airspace.length, imported: [] } }));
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

export async function queryAirspace(bbox: Bbox, fetch: boolean): Promise<Airspace[]> {
  if (!inTauri) return preview.airspace.filter((a) => touches(a.bbox, bbox));
  startAirspaceData();
  return invoke<Airspace[]>("airspace_query", { bbox, fetch }).catch(() => []);
}

export async function queryAirports(bbox: Bbox, minRank: number): Promise<Airport[]> {
  const rank = (k: Airport["kind"]) => (k === "large" ? 3 : k === "medium" ? 2 : k === "small" ? 1 : 0);
  if (!inTauri) return preview.airports.filter((a) => rank(a.kind) >= minRank && a.lat >= bbox[0] && a.lat <= bbox[2] && a.lon >= bbox[1] && a.lon <= bbox[3]);
  startAirspaceData();
  return invoke<Airport[]>("airports_query", { bbox, minRank }).catch(() => []);
}

let autoAirports = false;
/** Download the airport list once per run when there is none yet. */
export function ensureAirports() {
  const st = useAirspaceData.getState().status;
  if (autoAirports || !inTauri || !st?.loaded || st.updatingAirports || (st.airports ?? 0) > 0) return;
  autoAirports = true;
  void invoke("airports_update").catch(() => {});
}
