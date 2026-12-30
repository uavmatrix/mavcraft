// Driver plugins (kind = "driver"): WebAssembly the core runs on one port the
// pilot assigns on the plugin's page (src-tauri/plugin_drivers.rs). This is
// the page's side: each driver's state, its values as they come, and the
// port, Start and Stop. Its numbers also reach gadgets and Status through the
// raw field catalog (driverKeys.ts).
import { create } from "zustand";
import i18n from "../i18n";
import { inTauri } from "./core";
import { invoke } from "./vehicleInvoke";
import { driverValues, driverValuesChanged } from "./driverKeys";
import { driverValueName, pluginName, usePlugins, type DriverPort, type Manifest, type PluginsState } from "./plugins";

export type DriverState = "stopped" | "starting" | "running" | "retrying" | "failed" | "held";
/** Why a driver that should run doesn't (src-tauri/plugin_drivers.rs). */
export type HeldReason = "off" | "notDriver" | "notGranted" | "unverified" | "noPort" | "portInUse" | "desktop";

export interface DriverAssignment {
  /** Serial port name, a UDP port or host:port, or a TCP host:port. */
  address: string;
  baud?: number | null;
  /** Started by the pilot. */
  on: boolean;
}

export type DriverValueNow = number | string | null;

export interface DriverStatus {
  id: string;
  state: DriverState;
  assignment: DriverAssignment;
  error: string | null;
  held: HeldReason | null;
  attempts: number;
  retryMs: number | null;
  /** Values published per second. */
  rate: number;
  values: Record<string, DriverValueNow>;
  logs: string[];
}

interface DriverStore {
  status: Record<string, DriverStatus>;
  /** Counts changes to the drivers' value names and units (plugin list, language). */
  namesRev: number;
  set: (p: Partial<DriverStore>) => void;
}

export const useDrivers = create<DriverStore>((set) => ({ status: {}, namesRev: 0, set: (p) => set(p) }));

/** Common serial speeds offered on a driver's page. */
export const BAUDS = [4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

/** A driver with no status yet: stopped, no port. */
export function emptyStatus(id: string): DriverStatus {
  return { id, state: "stopped", assignment: { address: "", baud: null, on: false }, error: null, held: null, attempts: 0, retryMs: null, rate: 0, values: {}, logs: [] };
}

function put(st: DriverStatus) {
  const s = useDrivers.getState();
  s.set({ status: { ...s.status, [st.id]: st } });
}

/** The serial speed in use: the pilot's, else the manifest's, else 115200. */
export const baudOf = (m: Manifest, st: DriverStatus | undefined) => st?.assignment.baud ?? m.driver?.baud ?? 115200;

export async function assignPort(id: string, address: string, baud: number | null) {
  put(await invoke<DriverStatus>("plugin_driver_assign", { id, address, baud }));
}
export async function startDriver(id: string) {
  put(await invoke<DriverStatus>("plugin_driver_start", { id }));
}
export async function stopDriver(id: string) {
  put(await invoke<DriverStatus>("plugin_driver_stop", { id }));
}

/** The names and units of every installed driver's values, for Status, gadgets and labels. */
export function registerDriverValues(st: PluginsState | null, lang = i18n.language) {
  driverValues.clear();
  for (const p of st?.installed ?? []) {
    const m = p.manifest;
    if (m?.kind !== "driver" || !m.driver) continue;
    for (const v of m.driver.values) {
      if (v.kind === "text") continue;
      driverValues.set(`${m.id}/${v.id}`, { plugin: m.id, pluginName: pluginName(m, lang), name: driverValueName(m, v, lang), unit: v.unit ?? "" });
    }
  }  driverValuesChanged();
  useDrivers.setState((s) => ({ namesRev: s.namesRev + 1 }));
}

/** What a driver's address field asks for. */
export const addressHint = (port: DriverPort) => (port === "udp" ? "14600 · 192.168.1.20:5000" : port === "tcp" ? "192.168.1.20:9000" : "");

/** Every running driver's values, `<plugin id>/<value id>` → value, for UI plugins with telemetry.read. */
export function deviceValues(): Record<string, DriverValueNow> {
  const out: Record<string, DriverValueNow> = {};
  for (const st of Object.values(useDrivers.getState().status)) {
    if (st.state !== "running") continue;
    for (const [k, v] of Object.entries(st.values)) out[`${st.id}/${k}`] = v;
  }
  return out;
}

let started = false;
/** Load the drivers' state and follow it (every window: Status and gadgets name their values). */
export function startDrivers() {
  if (started) return;
  started = true;
  registerDriverValues(usePlugins.getState().state);
  usePlugins.subscribe((s, prev) => {
    if (s.state === prev.state) return;
    registerDriverValues(s.state);
    // A removed plugin's driver is gone: no status, no values left behind.
    if (!s.state) return;
    const ids = new Set(s.state.installed.map((p) => p.id));
    const status = useDrivers.getState().status;
    const kept = Object.fromEntries(Object.entries(status).filter(([id]) => ids.has(id)));
    if (Object.keys(kept).length !== Object.keys(status).length) useDrivers.getState().set({ status: kept });
  });
  i18n.on("languageChanged", (lng) => registerDriverValues(usePlugins.getState().state, lng));
  if (!inTauri) return;
  void follow();
}

/** Listen first, then ask for the state: nothing is missed, and what events brought in the meantime (newer) is kept. */
export async function follow() {
  try {
    const { listen } = await import("@tauri-apps/api/event");
    await Promise.all([
      listen<DriverStatus>("plugin-driver", (e) => put(e.payload)),
      listen<{ id: string; values: Record<string, DriverValueNow>; rate: number }>("plugin-driver-values", (e) => {
        // A driver whose state hasn't come yet: the answer below brings it, with its values.
        // Making one up here would keep a running driver "stopped, no port" in this window.
        const cur = useDrivers.getState().status[e.payload.id];
        if (cur) put({ ...cur, values: e.payload.values, rate: e.payload.rate });
      }),
    ]);
    const list = await invoke<DriverStatus[]>("plugin_drivers_status");
    const now = useDrivers.getState().status;
    useDrivers.getState().set({ status: { ...Object.fromEntries(list.map((x) => [x.id, x])), ...now } });
  } catch {
    // Not in the app (tests, browser preview): no drivers.
  }
}
