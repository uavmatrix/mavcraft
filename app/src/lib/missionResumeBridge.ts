// Feeds live telemetry of the active vehicle to the resume-mission tracker
// (lib/missionResume.ts) in the main window. Quiet while a log is replayed.
import { useLogs } from "./logs";
import { useApp } from "./store";
import { EMPTY, track, useResume } from "./missionResume";

let started = false;

export function startMissionResume() {
  if (started) return;
  started = true;
  useApp.subscribe((s, prev) => {
    if (!s.t || s.t === prev.t || useLogs.getState().replay) return;
    const mode = s.profile?.commands.mission ?? null;
    const key = String(s.t.sysid);
    const store = useResume.getState();
    const rec = store.records[key] ?? EMPTY;
    const next = track(rec, s.t, mode, Date.now());
    if (next !== rec) store.set({ records: { ...store.records, [key]: next } });
  });
}
