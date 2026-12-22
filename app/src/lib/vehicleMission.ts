// Shows the mission a vehicle already carries without anyone pressing Read:
// once per vehicle and link, when there is no plan on screen to lose. Only on
// the ground: a mission download holds the link's transaction lock, which in
// the air would delay a Land pressed right after.
import { core, type Telemetry } from "./core";
import { useLogs } from "./logs";
import { readFrom, usePlanOnVehicle } from "./planOnVehicle";
import { useApp } from "./store";

interface Now {
  t: Pick<Telemetry, "armed" | "firmware" | "high_latency" | "mission_total"> | null;
  demo: boolean;
  replay: boolean;
  missionDirty: boolean;
  /** Rows of the plan on screen, home included. */
  rows: number;
  /** Its parameters are in: the link is free again. */
  paramsIn: boolean;
}

export function wantsMission(n: Now): boolean {
  if (!n.t || n.demo || n.replay || n.missionDirty || n.rows > 1 || !n.paramsIn) return false;
  if (n.t.armed || n.t.high_latency) return false;
  if (n.t.firmware !== "ardupilot" && n.t.firmware !== "px4") return false;
  return (n.t.mission_total ?? 0) > 0;
}

const now = (): Now => {
  const s = useApp.getState();
  return { t: s.t, demo: s.demo, replay: !!useLogs.getState().replay, missionDirty: s.missionDirty, rows: s.mission.length, paramsIn: !s.paramProgress && Object.keys(s.params).length > 0 };
};

let started = false;
export function startVehicleMission() {
  if (started) return;
  started = true;
  const asked = new Set<string>();
  useApp.subscribe((s, prev) => {
    if (!s.t || s.t === prev.t) return;
    const { epoch } = usePlanOnVehicle.getState();
    const { sysid } = s.t;
    const key = `${epoch}:${sysid}`;
    if (asked.has(key) || !wantsMission(now())) return;
    asked.add(key);
    void core
      .missionDownload()
      .then((m) => {
        const n = useApp.getState();
        // Planned, connected elsewhere or switched vehicle meanwhile: leave the screen alone.
        if (m.length < 2 || n.missionDirty || n.mission.length > 1 || n.t?.sysid !== sysid || usePlanOnVehicle.getState().epoch !== epoch) return;
        n.set({ mission: m, selectedWp: null });
        readFrom(sysid, m, n.t.mission_id ?? 0, Date.now(), epoch);
      })
      .catch(() => {}); // Read in Plan says why
  });
}
