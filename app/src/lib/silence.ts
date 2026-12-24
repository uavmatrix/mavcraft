// Silence a message for a while: right-click a pop-up, a row or an Active now
// card in Messages and pick how long. While silenced, that text from that
// vehicle doesn't pop up, beep or speak; it is still listed in Messages.
//
// Any message can be silenced for up to an hour or "this flight". Safety
// alarms (emergency/alert severity, failsafes, fence, crash, leak, low
// battery…) are the exception while their vehicle is armed: then only for
// SAFETY_MAX_MIN, so a pilot can't lose a real emergency for an hour by a
// stray click in flight. A safety alarm silenced on the bench (disarmed)
// ends as soon as that vehicle arms.
import { useEffect, useState } from "react";
import i18n from "../i18n";
import { useMessagePrefs, type Silence } from "./messageLog";
import { isolate } from "./bidi";

/** Minutes offered (plus "this flight"). */
export const SILENCE_MINUTES = [1, 5, 15, 30, 60] as const;
/** The longest a safety alarm can be silenced while its vehicle is armed. */
export const SAFETY_MAX_MIN = 5;
/** "This flight" still ends after this long if the vehicle never disarms. */
export const FLIGHT_CAP_MS = 6 * 3600_000;

const SAFETY_RE =
  /fail-?safe|\bfence\b|crash|leak|collision|parachute|emergency|battery\s+(?:critical|low)|low\s+battery|thrust\s+loss|potential\s+thrust|motor\s+(?:fail|lost)|ekf.*(?:fail|variance)|gps\s+glitch|terrain|stall|traffic|\bsos\b/i;
/**
 * Bench nags some autopilots send at emergency/alert severity, over and over,
 * that are a sensor check rather than an alarm ("Abnormal heading, check yaw
 * angle!"): ordinary warnings unless they also name a failsafe-like cause.
 */
const ORDINARY_RE = /abnormal\s+heading|check\s+yaw/i;

/**
 * MavCraft's own low battery alerts, in the language they are given in:
 * SAFETY_RE only knows the English words. (Battery critical, fence and traffic
 * alerts have alert severity in any language.)
 */
const isLowBattery = (text: string) =>
  ["batteryLowPct", "batteryLowVolts"].some((k) => silenceKey(text) === silenceKey(i18n.t(`alerts.say.${k}`, { pct: 1, volts: "1.1" })));

/** Is this a safety alarm (MAVLink emergency/alert, or failsafe-like text)? */
export function isSafety(severity: number, text: string): boolean {
  if (SAFETY_RE.test(text) || isLowBattery(text)) return true;
  return severity <= 1 && !ORDINARY_RE.test(text);
}

/** Whether "Mute always" is offered: never for a safety alarm, unless it is already muted (to undo it). */
export function mayMute(severity: number, text: string, muted: boolean): boolean {
  return muted || !isSafety(severity, text);
}

/**
 * The longest this message can be silenced, in minutes (Infinity: no limit,
 * "this flight" too). Only a safety alarm from an armed vehicle is limited.
 */
export function maxMinutes(severity: number, text: string, armed = false): number {
  return armed && isSafety(severity, text) ? SAFETY_MAX_MIN : Infinity;
}

// Armed state per vehicle in this window: noteArmed() (main window) and
// watchArmed() (every window, lib/armedWatch.ts) keep it current.
const armedNow = new Map<number, boolean>();

/** Record a vehicle's armed state for isArmed() (does not end any silence). */
export function seeArmed(sysid: number, armed: boolean) {
  armedNow.set(sysid, armed);
}

/** Is this vehicle armed (any vehicle, for null)? */
export function isArmed(sysid: number | null): boolean {
  if (sysid === null) return [...armedNow.values()].some(Boolean);
  return !!armedNow.get(sysid);
}

/** Should a safety alarm pop up even with pop-ups turned off? Yes, while its vehicle is armed. */
export function mustPopUp(severity: number, text: string, sysid: number | null): boolean {
  return isSafety(severity, text) && isArmed(sysid);
}

/**
 * The key a silence matches on: numbers don't count, so "Battery critical,
 * 9 percent" stays silenced when it becomes 8 percent.
 */
export function silenceKey(text: string): string {
  return text
    .trim()
    .replace(/[-+]?\d+(?:[.,]\d+)?/g, "#")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const valid = (s: unknown): s is Silence =>
  !!s && typeof (s as Silence).text === "string" && typeof (s as Silence).until === "number" && ((s as Silence).sysid === null || typeof (s as Silence).sysid === "number");

/** The silences still running. */
export function activeSilences(now = Date.now(), list: Silence[] = useMessagePrefs.getState().silenced): Silence[] {
  return (Array.isArray(list) ? list : []).filter((s) => valid(s) && s.until > now);
}

/** The silence that covers this text from this vehicle, if any. */
export function findSilence(text: string, sysid: number | null, now = Date.now(), list?: Silence[]): Silence | undefined {
  const k = silenceKey(text);
  return activeSilences(now, list).find((s) => (s.sysid === null || s.sysid === sysid) && silenceKey(s.text) === k);
}

export type SilenceFor = { min: number } | { flight: true };

/** Is this choice allowed under a limit from maxMinutes()? Limited messages get no "this flight". */
export function allowed(choice: SilenceFor, max: number): boolean {
  if ("flight" in choice) return max === Infinity;
  return choice.min > 0 && choice.min <= max;
}

/** The choices the menu offers. */
export function choices(max: number): SilenceFor[] {
  const all: SilenceFor[] = [...SILENCE_MINUTES.map((min) => ({ min })), { flight: true }];
  return all.filter((c) => allowed(c, max));
}

/**
 * Silence a text (replaces an earlier silence of the same text and vehicle).
 * `armed`: its vehicle is armed now (limits safety alarms). Returns the
 * silence, or null if not allowed.
 */
export function silence(text: string, sysid: number | null, severity: number, choice: SilenceFor, now = Date.now(), armed = isArmed(sysid)): Silence | null {
  const max = maxMinutes(severity, text, armed);
  const safety = isSafety(severity, text);
  if (!allowed(choice, max)) return null;
  const until = "flight" in choice ? now + FLIGHT_CAP_MS : now + choice.min * 60_000;
  const s: Silence = {
    text,
    sysid,
    until,
    ...("flight" in choice ? { flight: true } : {}),
    ...(safety ? { safety: true } : {}),
    // A safety alarm silenced on the bench must come back once the vehicle arms.
    ...(safety && !armed ? { untilArmed: true } : {}),
  };
  const k = silenceKey(text);
  const rest = activeSilences(now).filter((x) => !(x.sysid === sysid && silenceKey(x.text) === k));
  useMessagePrefs.getState().set({ silenced: [...rest, s] });
  return s;
}

/** End a silence (and every other one of the same text and vehicle). */
export function unsilence(s: Pick<Silence, "text" | "sysid">, now = Date.now()) {
  const k = silenceKey(s.text);
  useMessagePrefs.getState().set({ silenced: activeSilences(now).filter((x) => !(x.sysid === s.sysid && silenceKey(x.text) === k)) });
}

/** End every silence of a text that covers this vehicle (a row's Unsilence). */
export function unsilenceText(text: string, sysid: number | null, now = Date.now()) {
  const k = silenceKey(text);
  useMessagePrefs.getState().set({ silenced: activeSilences(now).filter((x) => !(silenceKey(x.text) === k && (x.sysid === null || x.sysid === sysid))) });
}

export function unsilenceAll() {
  useMessagePrefs.getState().set({ silenced: [] });
}

/** A vehicle disarmed: its "this flight" silences end (and ones for every vehicle). */
export function endFlight(sysid: number, now = Date.now()) {
  const list = activeSilences(now);
  const left = list.filter((s) => !(s.flight && (s.sysid === null || s.sysid === sysid)));
  if (left.length !== list.length || list.length !== useMessagePrefs.getState().silenced.length) useMessagePrefs.getState().set({ silenced: left });
}

/** A vehicle armed: safety alarms silenced while it was disarmed come back. */
export function endBench(sysid: number, now = Date.now()) {
  const list = activeSilences(now);
  const left = list.filter((s) => !(s.untilArmed && (s.sysid === null || s.sysid === sysid)));
  if (left.length !== list.length) useMessagePrefs.getState().set({ silenced: left });
}

/**
 * Watch every vehicle's armed state (the fleet list, not only the active one):
 * one that disarms ends its "this flight" silences, one that arms ends the
 * safety alarms silenced on the bench. Returns the next state.
 */
export function noteArmed(prev: Map<number, boolean>, vehicles: { sysid: number; armed: boolean }[], now = Date.now()): Map<number, boolean> {
  // Keep vehicles missing from this list (link closed, dropped out): one that comes
  // back disarmed after an armed flight still ends its "this flight" silences.
  const next = new Map(prev);
  for (const v of vehicles) {
    if (prev.get(v.sysid) && !v.armed) endFlight(v.sysid, now);
    if (!prev.get(v.sysid) && v.armed) endBench(v.sysid, now);
    next.set(v.sysid, v.armed);
    seeArmed(v.sysid, v.armed);
  }
  return next;
}

/**
 * On start: a "this flight" silence saved last time may belong to a flight
 * whose disarm the app never saw, so it doesn't carry over to a new session.
 */
export function dropFlightSilences(now = Date.now()) {
  const list = activeSilences(now);
  const left = list.filter((s) => !s.flight);
  if (left.length !== useMessagePrefs.getState().silenced.length) useMessagePrefs.getState().set({ silenced: left });
}

/** Time left as "45 s", "4 min", "1 h 5 min". */
export function leftText(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return isolate(`${s} s`);
  const m = Math.ceil(s / 60);
  if (m < 60) return isolate(`${m} min`);
  const h = Math.floor(m / 60);
  return m % 60 ? isolate(`${h} h ${m % 60} min`) : `${h} h`;
}

/** Running silences, re-rendered every second while there are any (for time left). */
export function useSilences(): { list: Silence[]; now: number } {
  const raw = useMessagePrefs((p) => p.silenced);
  const [now, setNow] = useState(() => Date.now());
  // Only unexpired ones keep the clock running: it stops once the last one runs out.
  const any = activeSilences(now, raw).length > 0;
  useEffect(() => {
    if (!any) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [any]);
  return { list: activeSilences(now, raw), now };
}
