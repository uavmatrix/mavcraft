// Feeds live telemetry of the active vehicle to the resume-mission tracker
// (lib/missionResume.ts) in the main window. Quiet while a log is replayed.
// Once a stopped vehicle is on the ground (disarmed), it reads the vehicle's
// mission and keeps its fingerprint with the offer, so the offer only stands
// for that mission. Not in the air: a mission download holds the link's
// transaction lock, which would delay a Land pressed right after.
import { core } from "./core";
import { useLogs } from "./logs";
import { useApp } from "./store";
import { EMPTY, track, useResume, type ResumeRecord } from "./missionResume";

let started = false;

function save(key: string, rec: ResumeRecord) {
  const store = useResume.getState();
  store.set({ records: { ...store.records, [key]: rec } });
}

/** Read the mission the vehicle stopped with and keep its fingerprint on the offer. */
const capturing = new Set<string>();

async function capture(key: string, sysid: number, at: number) {
  if (capturing.has(key)) return;
  capturing.add(key);
  try {
    const items = await core.missionDownload();
    const fp = await core.missionFingerprint(items);
    const rec = useResume.getState().records[key];
    // Still the same stop on the same vehicle.
    if (rec && rec.at === at && rec.fp === null && useApp.getState().t?.sysid === sysid) save(key, { ...rec, fp });
  } catch {
    /* the card reads it again when it shows */
  } finally {
    capturing.delete(key);
  }
}

export function startMissionResume() {
  if (started) return;
  started = true;
  useApp.subscribe((s, prev) => {
    if (!s.t || s.t === prev.t || useLogs.getState().replay) return;
    const mode = s.profile?.commands.mission ?? null;
    const key = String(s.t.sysid);
    const rec = useResume.getState().records[key] ?? EMPTY;
    const next = track(rec, s.t, mode, Date.now());
    if (next !== rec) save(key, next);
    const landed = !s.t.armed && (next !== rec || prev.t?.armed === true);
    if (landed && next.stoppedAt !== null && next.fp === null) void capture(key, s.t.sysid, next.at);
  });
}
