// Runs the alert rules on live telemetry in the main window: speaks, beeps
// and shows toasts. Quiet while a log is replayed.
import i18n from "../i18n";
import { evaluate, initialState, isUnitVar, useAlerts, type Alert } from "./alerts";
import { useLogs } from "./logs";
import { beep, say } from "./speech";
import { useApp } from "./store";
import { prefs as unitPrefs, toDisplay, unitOf } from "./units";

/** Text to speak for an alert, units said as words. */
export function alertText(a: Pick<Alert, "key" | "vars">): string {
  const vars: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(a.vars ?? {})) vars[k] = isUnitVar(k) ? i18n.t(`alerts.unitWords.${v}`, { defaultValue: String(v) }) : v;
  return i18n.t(`alerts.say.${a.key}`, vars);
}

export function emit(a: Alert) {
  const text = alertText(a);
  if (a.level === "warn" || a.level === "crit") beep(a.level);
  say(text, a.level === "crit");
  if (a.toast) useApp.getState().toast(a.level === "crit" ? "error" : a.level === "warn" ? "warn" : "info", text);
}

let started = false;
const trafficSaid = new Map<string, number>();

export function startAlerts() {
  if (started) return;
  started = true;
  let state = initialState();
  let lastSys = 0;
  useApp.subscribe((s, prev) => {
    if (useLogs.getState().replay) return;
    const p = useAlerts.getState();
    // a new vehicle starts from scratch
    if (s.t && s.t.sysid !== lastSys) {
      lastSys = s.t.sysid;
      state = initialState();
    }
    if (s.t && s.t !== prev.t) for (const a of evaluate(state, s.t, p, performance.now())) emit(a);
    // link to the vehicle lost and back
    if (s.vehicleLost !== prev.vehicleLost && p.sayLink && s.connected) {
      emit({ id: "link", level: s.vehicleLost ? "crit" : "info", key: s.vehicleLost ? "linkLost" : "linkBack" });
    }
    // ADS-B: a new warning (not advisories), once per aircraft and minute
    const th = s.trafficThreat;
    if (p.sayTraffic && th && th !== prev.trafficThreat && th.threat === "warning") {
      const now = performance.now();
      if (now - (trafficSaid.get(th.icao) ?? -Infinity) > 60_000) {
        trafficSaid.set(th.icao, now);
        const u = unitPrefs();
        emit({
          id: "traffic",
          level: "crit",
          key: th.dist === null ? "trafficNear" : "traffic",
          vars: { dist: th.dist === null ? "" : Math.round(toDisplay("dist", th.dist, u)), unit: unitOf("dist", u) },
        });
      }
    }
    // critical autopilot messages, said as written
    if (p.sayCritical && s.messages !== prev.messages && s.messages.length) {
      const m = s.messages[s.messages.length - 1];
      if (m !== prev.messages[prev.messages.length - 1] && m.severity <= 2) {
        beep("crit");
        say(m.text, true);
      }
    }
  });
}
