// The mission (and the geofence and rally points) in every pop-out window,
// not just the map window: a HUD or video window draws the mission markers in
// its synthetic vision, a gadget board's gadgets read the plan. The plan lives
// in the main window, so each pop-out says hello once and the main window
// sends it the plan then and after every change, until the window closes.
// The map window has its own fuller exchange (lib/mapWindow.ts).
import type { MissionItem } from "./core";
import { useGeo, type FenceZone, type RallyPoint } from "./geofence";
import { MAIN_LABEL } from "./popout";
import { useApp } from "./store";

const HELLO = "mavcraft://mission-hello";
const STATE = "mavcraft://mission-state";
/** Main window (started or loaded again): pop-outs already open say hello again. */
const ASK = "mavcraft://mission-ask";

export interface MissionShare {
  mission?: MissionItem[];
  zones?: FenceZone[];
  rally?: RallyPoint[];
}

/** What a pop-out gets: the plan, fence and rally points as they are now. */
export function missionNow(): Required<MissionShare> {
  const { zones, rally } = useGeo.getState();
  return { mission: useApp.getState().mission, zones, rally };
}

/** Pop-out: take what the main window sent. */
export function applyMissionShare(p: MissionShare) {
  if (!p || typeof p !== "object") return;
  if (Array.isArray(p.mission)) useApp.getState().set({ mission: p.mission });
  if (Array.isArray(p.zones)) useGeo.getState().set({ zones: p.zones });
  if (Array.isArray(p.rally)) useGeo.getState().set({ rally: p.rally });
}

/** Main window: send the plan to each pop-out that asks, and every change after. */
export async function serveMission() {
  const { emit, emitTo, listen } = await import("@tauri-apps/api/event");
  const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const joined = new Set<string>();
  const send = (label: string, p: MissionShare) => void emitTo(label, STATE, p).catch(() => {});
  await listen<{ label?: unknown }>(HELLO, (e) => {
    const label = e.payload?.label;
    if (typeof label !== "string" || !label || label === MAIN_LABEL) return;
    send(label, missionNow());
    if (joined.has(label)) return;
    joined.add(label);
    // Forget it when it closes (a window opened again says hello again).
    void WebviewWindow.getByLabel(label)
      .then((w) => w?.once("tauri://destroyed", () => joined.delete(label)))
      .catch(() => {});
  });
  useApp.subscribe((s, p) => {
    if (s.mission !== p.mission) for (const l of joined) send(l, { mission: s.mission });
  });
  useGeo.subscribe((s, p) => {
    if (s.zones !== p.zones || s.rally !== p.rally) for (const l of joined) send(l, { zones: s.zones, rally: s.rally });
  });
  await emit(ASK).catch(() => {});
}

/** Pop-out: ask the main window for the plan and keep taking its changes. */
export async function joinMission() {
  const { emitTo, listen } = await import("@tauri-apps/api/event");
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const hello = () => emitTo(MAIN_LABEL, HELLO, { label: getCurrentWindow().label }).catch(() => {});
  await listen<MissionShare>(STATE, (e) => applyMissionShare(e.payload));
  await listen(ASK, () => void hello());
  await hello();
}
