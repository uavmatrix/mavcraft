// Safety rules for commands, shared by every path that can send one (panel,
// top bar, ⌘K, keyboard). The panel's slide-to-arm and confirm buttons are the
// visible form of these rules; other paths ask through `confirmAction`.
import { create } from "zustand";
import { useApp } from "./store";
import { useFleet } from "./fleet";
import { bigJump } from "./speed";
import { fmtAlt, fmtUnit } from "./units";
import i18n from "../i18n";

/**
 * Modes that only make an armed vehicle safer (return, land, hold position).
 * Switching to these while armed is not asked about, so the operator is never
 * slowed down in an emergency.
 */
export const SAFE_MODES: ReadonlySet<string> = new Set([
  "RTL",
  "SMART_RTL",
  "AUTO_RTL",
  "QRTL",
  "LAND",
  "QLAND",
  "PRECLAND",
  "LOITER",
  "QLOITER",
  "BRAKE",
  "HOLD",
  "SURFACE",
]);

/** Modes that can bring the vehicle down: always asked about, as a danger. */
export const DANGER_MODES: ReadonlySet<string> = new Set(["TERMINATION"]);

export type Action =
  | { kind: "arm" }
  | { kind: "disarm" }
  | { kind: "takeoff"; alt: number }
  | { kind: "mission" }
  | { kind: "mode"; mode: string }
  | { kind: "disconnect" }
  | { kind: "switchLink" }
  /** Marking a link as high latency (satellite): the heartbeat no longer goes out on it. */
  | { kind: "satelliteLink" }
  /** Our heartbeat stops, or comes from another system ID (Connections > Ground Station). */
  | { kind: "ownHeartbeat" }
  /** Closing the app: every link ends. */
  | { kind: "quit" }
  | { kind: "safetyOff" }
  | { kind: "rtl" }
  | { kind: "land" }
  /** Abort landing: climb out and fly the landing again. */
  | { kind: "goAround" }
  | { kind: "hold" }
  | { kind: "camera" }
  /** Compass-motor calibration: the vehicle runs its motors from the pilot's throttle. */
  | { kind: "compassMot" }
  /** A servo or relay set by hand; `critical` when it drives motors or control surfaces. */
  | { kind: "output"; what: string; critical: boolean }
  /** An RC aux function; `danger` when it can stop motors, arm or cut sensors. */
  | { kind: "aux"; name: string; danger: boolean }
  /** ADS-B transponder: to standby (stops ADS-B out), or an emergency squawk/status. */
  | { kind: "transponder"; what: "standby" | "emergency"; code?: string }
  /** Many parameters written at once (from a file). */
  | { kind: "params"; count: number }
  /** Follow-me: switches the vehicle to its follow mode and flies it after you. */
  | { kind: "follow"; name: string; mode: string }
  /** Restart Lua scripting: every script stops and starts again, mid-flight if armed. */
  | { kind: "scripts" }
  /** Erase a camera's storage: every picture and video on it is lost. */
  | { kind: "formatStorage"; name: string }
  /** Erase the flight plan a vehicle holds. Disarmed only. */
  | { kind: "eraseMission"; name: string; sysid: number }
  /** Change a running orbit's radius (dragged on the map). */
  | { kind: "orbit"; radius: number }
  /** Stop sending Remote ID operator data (the vehicle stops broadcasting the operator's location). */
  | { kind: "remoteIdOff" }
  /** Change speed to `to` m/s; `now` is the speed of that kind now (m/s), if known. */
  | { kind: "speed"; to: number; now: number | null }
  /** A sub's Depth hold target moved to `to` m deep; `now` is the target (or depth) before. */
  | { kind: "depth"; to: number; now: number }
  /** Mark the stored accel/compass calibration valid (Tools > Vehicle). Disarmed only. */
  | { kind: "forceCal" }
  /** Have the firmware rewrite the bootloader (Tools > Vehicle, two clicks). Disarmed only. */
  | { kind: "bootloader" };

export interface Ask {
  /** i18n key under `safety.` for the question. */
  key: string;
  vars?: Record<string, unknown>;
  danger: boolean;
  /** i18n key under `safety.` for the button that says no (default "Cancel"). */
  no?: string;
  /** It goes over the satellite link: the dialog says the answer is slow. */
  satellite?: boolean;
  /** The drone it is for: the dialog shows it (icon, name, id, type). */
  vehicle?: number;
}

/** Leaving, switching or marking links: changes only this app, so view only allows it. */
const LOCAL: ReadonlySet<Action["kind"]> = new Set(["disconnect", "switchLink", "satelliteLink", "ownHeartbeat", "quit"]);

/** Leaving or marking the links, or writing parameters: not a command over the satellite link. */
const NOT_SENT: ReadonlySet<Action["kind"]> = new Set(["disconnect", "switchLink", "satelliteLink", "ownHeartbeat", "quit", "params"]);

/**
 * `askFor`, for a vehicle heard only over a high latency (satellite) link:
 * every command is confirmed, saying the answer can take a while.
 */
export function askForSatellite(action: Action, armed: boolean): Ask | null {
  const q = askFor(action, armed);
  if (NOT_SENT.has(action.kind)) return q;
  return q ? { ...q, satellite: true } : { key: "satellite", danger: false, satellite: true };
}

/**
 * Whether `action` needs the operator's confirmation, and how to ask.
 * `armed` is the active vehicle's state; `null` means nothing to ask.
 */
export function askFor(action: Action, armed: boolean): Ask | null {
  switch (action.kind) {
    case "arm":
      return { key: "arm", danger: false };
    case "disarm":
      return armed ? { key: "disarm", danger: true } : null;
    case "takeoff":
      return { key: "takeoff", vars: { alt: fmtAlt(action.alt) }, danger: false };
    case "mission":
      return { key: "mission", danger: false };
    case "mode":
      if (DANGER_MODES.has(action.mode)) return { key: "modeDanger", vars: { mode: action.mode }, danger: true };
      if (!armed || SAFE_MODES.has(action.mode)) return null;
      return { key: "modeArmed", vars: { mode: action.mode }, danger: false };
    case "disconnect":
      return armed ? { key: "disconnectArmed", danger: true } : null;
    case "switchLink":
      return armed ? { key: "switchLinkArmed", danger: true } : null;
    // An armed vehicle on that link stops hearing the ground station.
    case "satelliteLink":
      return armed ? { key: "satelliteLinkArmed", danger: true } : null;
    case "ownHeartbeat":
      return armed ? { key: "ownHeartbeatArmed", danger: true } : null;
    case "quit":
      return armed ? { key: "quitArmed", danger: true } : null;
    case "safetyOff":
      return { key: "safetyOff", danger: false };
    // Return, land, go-around and hold only make a vehicle safer; a picture changes nothing.
    case "rtl":
    case "land":
    case "goAround":
    case "hold":
    case "camera":
      return null;
    case "compassMot":
      return { key: "compassMot", danger: true };
    // Both are refused by the core while armed; the bootloader button already
    // takes two clicks. Over a satellite link the shared question still comes.
    case "forceCal":
    case "bootloader":
      return null;
    case "output":
      if (action.critical) return { key: "outputCritical", vars: { what: action.what }, danger: true };
      return armed ? { key: "outputArmed", vars: { what: action.what }, danger: false } : null;
    case "aux":
      if (action.danger) return { key: "auxDanger", vars: { name: action.name }, danger: true };
      return armed ? { key: "auxArmed", vars: { name: action.name }, danger: false } : null;
    case "transponder":
      // Air traffic control and nearby traffic see an emergency at once.
      if (action.what === "emergency") return { key: "xpdrEmergency", vars: { code: action.code ?? "" }, danger: true };
      return armed ? { key: "xpdrStandbyArmed", danger: false } : null;
    case "params":
      return armed ? { key: "paramsArmed", vars: { count: action.count }, danger: true } : null;
    case "follow":
      return { key: "follow", vars: { name: action.name, mode: action.mode }, danger: false };
    case "scripts":
      return armed ? { key: "scriptsArmed", danger: true } : null;
    case "formatStorage":
      return { key: "formatStorage", vars: { name: action.name }, danger: true };
    case "eraseMission":
      return { key: "eraseMission", vars: { name: action.name }, danger: true, vehicle: action.sysid };
    case "remoteIdOff":
      return armed ? { key: "remoteIdOffArmed", danger: true } : null;
    case "orbit":
      return armed ? { key: "orbitRadius", vars: { r: action.radius }, danger: false } : null;
    // Slowing down, or a normal change, goes at once; a big jump up is asked about.
    case "speed":
      return armed && bigJump(action.to, action.now) ? { key: "speedJump", vars: { to: fmtUnit("speed", action.to), from: fmtUnit("speed", action.now ?? 0) }, danger: false } : null;
    // The Dive card's 0.5 m steps go at once; a jump of more than 2 m is asked about.
    case "depth":
      return armed && Math.abs(action.to - action.now) > 2 ? { key: "depthJump", vars: { to: action.to.toFixed(1), from: action.now.toFixed(1) }, danger: false } : null;
  }
}

interface Pending extends Ask {
  resolve: (ok: boolean) => void;
}

export const useConfirm = create<{ pending: Pending | null }>(() => ({ pending: null }));

/** Ask the operator; resolves true on confirm. A newer question cancels an older one. */
export function ask(q: Ask): Promise<boolean> {
  return new Promise((resolve) => {
    useConfirm.getState().pending?.resolve(false);
    useConfirm.setState({ pending: { ...q, resolve } });
  });
}

export function answer(ok: boolean) {
  const p = useConfirm.getState().pending;
  if (!p) return;
  useConfirm.setState({ pending: null });
  p.resolve(ok);
}

/**
 * Run `send` if `action` is allowed: right away when no question is needed,
 * otherwise after the operator confirms. Returns false when they cancel.
 * `confirmed` skips the question for paths that already asked (slide-to-arm).
 */
export async function guarded(action: Action, armed: boolean, send: () => unknown, confirmed = false): Promise<boolean> {
  if (!LOCAL.has(action.kind) && refuseViewOnly()) return false;
  const q = confirmed ? null : askFor(action, armed);
  if (q && !(await ask(q))) return false;
  await send();
  return true;
}

/**
 * View only on this device: nothing that changes the vehicle is sent. Says so
 * in a toast and returns true when the action must stop. The core refuses too
 * (Error::ViewOnly), this only saves the operator a confusing error.
 */
export function refuseViewOnly(): boolean {
  const s = useApp.getState();
  if (!s.settings.viewOnly) return false;
  s.toast("warn", i18n.t("viewOnly.refused"));
  return true;
}

/** Whether the active vehicle is armed right now. */
export function armedNow(): boolean {
  return useApp.getState().t?.armed ?? false;
}

/** `guarded` for the active vehicle: the usual way UI code sends a command. */
export function guard(action: Action, send: () => unknown, confirmed = false): Promise<boolean> {
  if (!LOCAL.has(action.kind) && refuseViewOnly()) return Promise.resolve(false);
  if (useApp.getState().t?.high_latency && !confirmed) {
    return (async () => {
      const q = askForSatellite(action, armedNow());
      if (q && !(await ask(q))) return false;
      await send();
      return true;
    })();
  }
  return guarded(action, armedNow(), send, confirmed);
}

/** Whether any vehicle on the links is armed: the active one or another of the fleet. */
export function anyArmedNow(): boolean {
  return armedNow() || useFleet.getState().vehicles.some((v) => v.armed);
}

/** Leaving the current links (connect elsewhere, demo, replay): asks first while any vehicle is armed. */
export function guardLinkChange(send: () => unknown): Promise<boolean> {
  return guarded({ kind: "switchLink" }, anyArmedNow(), send);
}
