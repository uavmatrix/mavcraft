// Payload control panel: the active vehicle's gimbals and cameras as the core
// found them (polled while a panel is open), and the pure helpers the panel
// uses. What the vehicle carries and which protocol each part speaks comes
// from the core; the panel never guesses.
import { create } from "zustand";
import { core, inTauri, type CameraView, type GimbalView, type PartRef, type PayloadView } from "./core";
import { errorText } from "./actions";
import { guard } from "./safety";
import { useApp } from "./store";
import { noteAim } from "./aimTurn";

/** How often the panel refreshes the payload state. */
export const POLL_MS = 250;
/** Degrees per second at full deflection of the panel's joystick. */
export const PAD_RATE = 60;
const PAD_DEADZONE = 0.12;

interface PayloadStore {
  view: PayloadView | null;
}

export const usePayload = create<PayloadStore>(() => ({ view: null }));

let users = 0;
let timer: ReturnType<typeof setInterval> | null = null;

async function poll() {
  try {
    const view = await core.payload();
    const prev = usePayload.getState().view;
    // Skip identical answers: no re-render while nothing changes.
    if (!prev || JSON.stringify(prev) !== JSON.stringify(view)) usePayload.setState({ view });
  } catch {
    // No core (browser preview) or the link went away: keep the last view.
  }
}

/** Keep the payload state fresh while at least one panel is open. Returns the stop. */
export function watchPayload(): () => void {
  users++;
  if (!timer && inTauri) {
    void poll();
    timer = setInterval(() => void poll(), POLL_MS);
  }
  return () => {
    users--;
    if (users <= 0 && timer) {
      clearInterval(timer);
      timer = null;
      users = 0;
    }
  };
}

export const sameRef = (a: PartRef | null | undefined, b: PartRef | null | undefined) => !!a && !!b && a.comp === b.comp && a.device === b.device;

export const refOf = (p: PartRef): PartRef => ({ comp: p.comp, device: p.device });

/** The chosen part when it is still there, else the first one. */
export function pick<T extends PartRef>(parts: T[], chosen: PartRef | null | undefined): T | null {
  return parts.find((p) => sameRef(p, chosen)) ?? parts[0] ?? null;
}

/** A recording's length as m:ss, or h:mm:ss past an hour. */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * The panel's joystick: a position in -1..1 (right and up positive) to gimbal
 * rates in degrees per second, with a deadzone and a gentle curve so small
 * moves are fine and full deflection is quick.
 */
export function padRates(x: number, y: number, max = PAD_RATE): { pitch: number; yaw: number } {
  const axis = (v: number) => {
    const a = Math.min(1, Math.abs(v));
    if (a <= PAD_DEADZONE) return 0;
    const n = (a - PAD_DEADZONE) / (1 - PAD_DEADZONE);
    return Math.sign(v) * n * n * max;
  };
  return { pitch: axis(y) || 0, yaw: axis(x) || 0 };
}

/** Where on a pad of the gimbal's range (0..1 from the left and top) it points now. */
export function padSpot(g: GimbalView): { x: number; y: number } | null {
  if (g.pitch === null) return null;
  const span = (lo: number, hi: number, v: number) => (hi > lo ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0.5);
  return {
    x: g.has_yaw && g.yaw !== null ? span(g.yaw_min, g.yaw_max, g.yaw) : 0.5,
    y: 1 - span(g.pitch_min, g.pitch_max, g.pitch),
  };
}

export const clampTo = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** What the camera's record button does now, or null when it can't record. */
export function recordState(c: CameraView | null): "start" | "stop" | null {
  if (!c?.can_video) return null;
  return c.recording ? "stop" : "start";
}

/** Run a payload command through the safety guard; errors become a toast. */
export async function send(f: () => Promise<unknown>): Promise<boolean> {
  try {
    return await guard({ kind: "camera" }, f);
  } catch (e) {
    useApp.getState().toast("error", errorText(e));
    return false;
  }
}

/** A command that turns the active vehicle's gimbal: a slower "Point camera here" must not undo it. */
export const aiming = (f: () => Promise<unknown>) => () => {
  const sysid = useApp.getState().t?.sysid;
  if (sysid) noteAim(sysid);
  return f();
};

/** Streams (slider drags, the joystick): straight out, errors only logged. */
export function stream(f: () => Promise<unknown>) {
  f().catch((e) => console.debug("payload stream", e));
}

/** Panel size for the payload gadget. */
export const PAYLOAD_SIZE = { w: 304, h: 356 };
