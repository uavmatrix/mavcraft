// ArduSub in the UI: which vehicle is a sub, its modes on the mode bar, the
// screen controls (lights, gain, camera tilt, target depth), and the leak
// alarm's mute. What the sub reports and how a control reaches it is the
// core's (crates/mavcraft-core/src/sub.rs); this is presentation only.
import { create } from "zustand";
import i18n from "../i18n";
import { core, type SubButton, type SubTelemetry, type Telemetry } from "./core";
import { run } from "./actions";
import { useApp } from "./store";
import { beep } from "./speech";
import { useLogs } from "./logs";
import { guard } from "./safety";

/** The sub part of the telemetry when the vehicle is an ArduSub, else null. */
export function subOf(t: Telemetry | null | undefined): SubTelemetry | null {
  return t && t.class === "sub" && t.firmware === "ardupilot" && t.sub ? t.sub : null;
}

export const isSub = (t: Telemetry | null | undefined) => !!subOf(t);

/**
 * Whether the Dive card shows on the Fly view: with a sub, and while no
 * vehicle is known yet (it waits for its sub, saying so). Hidden while
 * another kind of vehicle is active, such as a copter that took the sub's
 * place on the same id; it stays in the layout and comes back with a sub.
 */
export const diveCardShown = (t: Telemetry | null | undefined) => !t?.class || isSub(t);

/** The sub reports no lights output (no servo on its lights function): the lights buttons change nothing.
 *  Unknown (null) until the sub's Lights1 value itself has arrived. */
export const noLights = (s: SubTelemetry | null | undefined) => s?.has_lights1 === false;

/** Modes on the sub mode bar, in the order a pilot steps through them. SURFACE is its own button. */
export const SUB_BAR_MODES = ["MANUAL", "STABILIZE", "ALT_HOLD", "POSHOLD", "SURFTRAK"] as const;

/** A sub mode's name as pilots know it ("Depth hold" for ALT_HOLD). */
export function subModeLabel(mode: string): string {
  const key = `sub.mode.${mode}`;
  return i18n.exists(key) ? i18n.t(key) : mode;
}

/** The on-video sub controls fit only on a big HUD (the main view, not the small panel). */
export const controlsFit = (w: number, h: number) => w >= 620 && h >= 380;
/** Room the on-video controls take at the bottom, px: HUD text there moves up by this. */
export const CONTROLS_H = 78;

/** How far one press of the Dive card's −/+ moves the target depth, m. */
export const DEPTH_STEP = 0.5;

/** The depth to hold after a −/+ press: from the target (or the depth), never above the surface. */
export function nextTarget(s: SubTelemetry, delta: number): number {
  const from = s.has_target ? s.target_depth : s.depth;
  return Math.max(0, Math.round((from + delta) * 10) / 10);
}

/** 0..1 as a whole percentage. */
export const pct = (v: number) => `${Math.round(Math.max(0, Math.min(1, v)) * 100)}`;

/**
 * The lights level ArduSub reports (Lights1, 0..1), or null when it is no
 * level at all. ArduSub works it out from the lights output's PWM, and that
 * output is 0 when nothing drives it: no output set to the lights (RCIN9),
 * or no MANUAL_CONTROL in the last RC_OVERRIDE_TIME. Then it says -1.375.
 */
export function lightsLevel(v: number | null | undefined): number | null {
  return v !== null && v !== undefined && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
}

/** Tether turns since arming, signed ("+1.5"). */
export function fmtTurns(turns: number): string {
  const r = Math.round(turns * 2) / 2;
  return `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r).toFixed(1)}`;
}

/**
 * The depth tape's bottom band: where the sea floor is, as a depth, when a
 * downward rangefinder sees it.
 */
export function floorDepth(s: SubTelemetry): number | null {
  return s.has_bottom && s.has_depth ? s.depth + s.bottom : null;
}

/** Press a sub button from the screen; a refusal (no button mapped...) shows as a toast. */
export function press(button: SubButton): Promise<number | undefined> {
  return run(core.subButton(button));
}

/** One −/+ step of the target depth (Depth hold only). */
export function stepDepth(delta: number): Promise<void | undefined> {
  const s = subOf(useApp.getState().t);
  if (!s) return Promise.resolve(undefined);
  const to = nextTarget(s, delta);
  const from = s.has_target ? s.target_depth : s.depth;
  return guard({ kind: "depth", to, now: from }, () => run(core.subSetDepth(to))).then(() => undefined);
}

// ----------------------------------------------------------------- leak alarm

interface LeakState {
  /** The leak (by when it started) the pilot muted. */
  mutedSince: number | null;
}

export const useLeak = create<LeakState>(() => ({ mutedSince: null }));

/** Silence this leak's repeating tone (a new leak sounds again). */
export function muteLeak(s: SubTelemetry) {
  useLeak.setState({ mutedSince: s.leak_since_ms });
}

export const leakMuted = (s: SubTelemetry, muted: number | null) => muted !== null && muted === s.leak_since_ms;

/** ArduSub's leak report ("Leak Detected", repeated every 20 s). */
export const isLeakText = (text: string) => text.trim().toLowerCase() === "leak detected";

/**
 * Whether a "Leak Detected" message should stay silent: the pilot muted the
 * leak alarm on the active sub. The message itself is still listed.
 */
export function leakTextSilenced(text: string): boolean {
  if (!isLeakText(text)) return false;
  const s = subOf(useApp.getState().t);
  return !!s && s.leak && leakMuted(s, useLeak.getState().mutedSince);
}

/** "00:00:06" */
export function fmtClock(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = Math.floor(s % 60);
  return [h, m, x].map((v) => String(v).padStart(2, "0")).join(":");
}

// ----------------------------------------------------------------- dive history

/** One sample of the dive graph: depth, the held target and the floor (NaN when not known). */
export interface DiveSample {
  depth: number;
  target: number;
  floor: number;
}

/** The dive graph covers this many seconds, one sample a second. */
export const DIVE_SPAN_S = 300;

export const useDive = create<{ samples: DiveSample[] }>(() => ({ samples: [] }));

/** Add one sample, keeping the last `DIVE_SPAN_S`. */
export function pushSample(list: DiveSample[], s: SubTelemetry): DiveSample[] {
  const next = list.length >= DIVE_SPAN_S ? list.slice(list.length - DIVE_SPAN_S + 1) : list.slice();
  next.push({ depth: s.depth, target: s.has_target ? s.target_depth : NaN, floor: floorDepth(s) ?? NaN });
  return next;
}

/** The graph's depth range: everything shown fits, at least 2 m tall, surface-anchored when near it. */
export function graphRange(samples: DiveSample[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const x of samples) {
    for (const v of [x.depth, x.target, x.floor]) {
      if (Number.isFinite(v)) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
    }
  }
  if (!Number.isFinite(lo)) return [0, 2];
  const pad = Math.max(0.3, (hi - lo) * 0.1);
  lo = Math.max(0, lo - pad);
  hi = Math.max(hi + pad, lo + 2);
  return [lo, hi];
}

/** How often the leak tone repeats until muted, ms. */
export const LEAK_TONE_MS = 5000;

/**
 * While a sub is connected: sample the dive graph each second, and repeat
 * the critical tone while a leak is on and not muted (the first "Leak
 * Detected" is already spoken like any critical text). Pop-out windows pass
 * `sound` false: they only draw the graph, the main window sounds the alarm.
 * Returns the stop.
 */
export function startSubWatch(sound = true): () => void {
  let last = 0;
  let lastSys = 0;
  const id = setInterval(() => {
    const t = useApp.getState().t;
    const s = subOf(t);
    if (!s || !t) return;
    // A different vehicle starts a new graph.
    if (t.sysid !== lastSys) {
      lastSys = t.sysid;
      useDive.setState({ samples: [] });
    }
    if (s.has_depth) useDive.setState({ samples: pushSample(useDive.getState().samples, s) });
    const now = Date.now();
    // A replayed log is history: it draws the graph but sounds no alarm.
    if (!sound || useLogs.getState().replay) return;
    if (s.leak && !leakMuted(s, useLeak.getState().mutedSince) && now - last >= LEAK_TONE_MS) {
      last = now;
      beep("crit");
    }
  }, 1000);
  return () => clearInterval(id);
}
