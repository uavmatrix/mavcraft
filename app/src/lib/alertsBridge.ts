// Runs the alert rules on live telemetry in the main window: speaks, beeps
// and shows toasts. Quiet while a log is replayed.
import i18n from "../i18n";
import type { TFunction } from "i18next";
import { evaluate, initialState, isUnitVar, stateForVehicle, useAlerts, type Alert, type AlertState } from "./alerts";
import { useLogs } from "./logs";
import { beep, sayAlert, sayLine } from "./speech";
import { startPluginVoices } from "./voice/pluginVoices";
import { loadBuiltin, spokenMode } from "./voice/clips";
import { useApp } from "./store";
import { isMuted, logItemFor } from "./messageLog";
import { dropFlightSilences, endFlight, findSilence, noteArmed } from "./silence";
import { useFleet } from "./fleet";
import { leakTextSilenced } from "./sub";
import { shareToast } from "./windowBridge";
import { prefs as unitPrefs, toDisplay, unitOf } from "./units";

/** Text to speak for an alert, units said as words. */
export function alertText(a: Pick<Alert, "key" | "vars">): string {
  return i18n.t(`alerts.say.${a.key}`, unitWords(a));
}

type T = TFunction;

function unitWords(a: Pick<Alert, "vars">, t: T = i18n.t): Record<string, string | number> {
  const vars: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(a.vars ?? {})) vars[k] = isUnitVar(k) ? t(`alerts.unitWords.${v}`, { defaultValue: String(v) }) : v;
  return vars;
}

/** An alert's values as said aloud in `t`'s language: unit words, and modes by name ("Altitude hold", not ALT_HOLD). */
export function spokenVars(a: Pick<Alert, "key" | "vars">, t: T = i18n.t): Record<string, string | number> {
  const vars = unitWords(a, t);
  if (a.key === "mode" && typeof vars.mode === "string") vars.mode = spokenMode(vars.mode);
  return vars;
}

export function emit(a: Alert) {
  const text = alertText(a);
  const sysid = useApp.getState().t?.sysid ?? null;
  // Muted, or silenced from its pop-up or row: still listed in Messages, but quiet.
  const quiet = isMuted(text) || !!findSilence(text, sysid);
  if (!quiet && (a.level === "warn" || a.level === "crit")) beep(a.level);
  if (!quiet) {
    sayAlert(a.key, (t) => spokenVars(a, t), a.level === "crit");
  }
  if (a.toast) {
    const kind = a.level === "crit" ? "error" : a.level === "warn" ? "warn" : "info";
    // A critical alert (battery critical, link lost, traffic) is MAVLink "alert" (1): a safety
    // alarm in any language, so it can only be silenced briefly.
    const severity = a.level === "crit" ? 1 : undefined;
    // Warnings and worse (battery, GPS lost, weak link, too high/far) are alarms in any language.
    const alarm = a.level !== "info";
    useApp.getState().toast(kind, text, { source: "alert", sysid, alarm, ...(a.id === "battery" ? { battery: true } : {}), ...(severity !== undefined ? { severity } : {}) });
    // Pop-outs (a HUD on its own monitor) show it too.
    if (!quiet) shareToast(kind, text, { sysid, severity, alarm });
  }
}

let started = false;
const trafficSaid = new Map<string, number>();
const textSaid = new Map<string, number>();

export function startAlerts() {
  if (started) return;
  started = true;
  void loadBuiltin();
  startPluginVoices();
  let state = initialState();
  const states = new Map<number, AlertState>();
  let lastSys = 0;
  // "This flight" silences end when their vehicle disarms, whichever vehicle is active.
  dropFlightSilences();
  let armed = new Map<number, boolean>();
  useFleet.subscribe((f, prev) => {
    if (f.vehicles !== prev.vehicles) {
      armed = noteArmed(armed, f.vehicles);
      // A drone that left (closed, forgotten, every link closed) starts
      // afresh if it or another drone with its id comes back.
      const here = new Set(f.vehicles.map((v) => v.sysid));
      for (const id of [...states.keys()]) if (!here.has(id)) states.delete(id);
      if (!here.has(lastSys)) lastSys = 0;
    }
  });
  useApp.subscribe((s, prev) => {
    if (useLogs.getState().replay) return;
    const p = useAlerts.getState();
    // Another drone became active: its own state, so alerts already given
    // for it (battery low) aren't repeated on every switch back to it.
    // (Id 0: telemetry not yet named for a drone; nothing to say.)
    if (s.t && s.t.sysid && s.t.sysid !== lastSys) {
      lastSys = s.t.sysid;
      state = stateForVehicle(states, s.t.sysid);
    }
    // Disarmed: "this flight" silences end.
    if (prev.t?.armed && s.t && !s.t.armed && s.t.sysid === prev.t.sysid) endFlight(s.t.sysid);
    if (s.t && s.t.sysid && s.t !== prev.t) for (const a of evaluate(state, s.t, p, performance.now())) emit(a);
    // link to the vehicle lost and back
    // A lost vehicle that was then closed or forgotten (vehicleSeen goes false
    // with it) didn't come back: say nothing.
    const leftWhileLost = !s.vehicleLost && !s.vehicleSeen && prev.vehicleSeen;
    if (s.vehicleLost !== prev.vehicleLost && p.sayLink && s.connected && !leftWhileLost) {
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
    // autopilot messages, said as written: every new one at or above the
    // chosen severity; the same text again within 15 s is skipped
    if (p.sayCritical && s.messages !== prev.messages && s.messages.length) {
      const before = new Set(prev.messages);
      const now = performance.now();
      const fresh = s.messages.filter((m) => !before.has(m));
      // A bulk load (the backlog on connect) is history, not news.
      for (const m of fresh.length > 5 ? [] : fresh) {
        if (m.severity > p.statusSeverity) continue;
        if (isMuted(m.from ? m.from.text : m.text)) continue;
        if (findSilence(m.from ? m.from.text : m.text, logItemFor(m)?.sysid ?? m.from?.sysid ?? s.t?.sysid ?? null)) continue;
        // The pilot muted the leak alarm: its repeats stay listed but silent.
        if (leakTextSilenced(m.text)) continue;
        if (now - (textSaid.get(m.text) ?? -Infinity) < 15_000) continue;
        textSaid.set(m.text, now);
        if (textSaid.size > 200) textSaid.clear();
        const crit = m.severity <= 2;
        if (crit) beep("crit");
        else if (m.severity <= 4) beep("warn");
        // Another drone's message ("David PI5: PreArm: ..."): its name, then the message.
        const name = m.from && m.text.endsWith(m.from.text) ? m.text.slice(0, m.text.length - m.from.text.length).replace(/[:\s]+$/, "") : "";
        if (m.from && name) sayLine(m.from.text, crit, name);
        else sayLine(m.text, crit);
      }
    }
  });
}
