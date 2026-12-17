// "Needs arming first": Takeoff, or a switch to TAKEOFF / AUTO / MISSION, on a
// disarmed vehicle is accepted by the autopilot and then nothing happens. Instead
// of that silent nothing, the app asks once: arm and take off (or arm and start
// the mission) in one slide, with the arming checks in view. If the vehicle
// refuses, its own reason stays on screen. Which modes wait for arming comes from
// the core (`Commands.takeoff_mode`, `Commands.mission`), never guessed here.
import { create } from "zustand";
import i18n from "../i18n";
import { core } from "./core";
import { waitsForArming, type ArmIntent } from "./armIntent";
import { errorText, run } from "./actions";
import { guard } from "./safety";
import { makeActive, useFleet, vehicleName } from "./fleet";
import type { ActionKind } from "./fleetPlan";
import { useApp } from "./store";

export { waitsForArming, type ArmIntent } from "./armIntent";

export interface ArmFirstAsk {
  intent: ArmIntent;
  /** The mode the operator picked, when the ask came from a mode change. */
  mode?: string;
  /** Takeoff height above home, m. */
  alt: number;
  /** The vehicle the ask is about: a switch to another closes it. */
  sysid: number;
}

interface ArmFirstState {
  ask: ArmFirstAsk | null;
  busy: boolean;
  /** Why the last try failed, in the vehicle's words when it gave them. */
  error: string | null;
  /** The ask was for the active vehicle (direct commands); otherwise fleet jobs. */
  forActive: boolean;
}

export const useArmFirst = create<ArmFirstState>(() => ({ ask: null, busy: false, error: null, forActive: true }));

/**
 * Open the "Needs arming first" dialog, for the active vehicle unless `sysid`
 * names another vehicle of the fleet.
 */
export function openArmFirst(a: Omit<ArmFirstAsk, "alt" | "sysid"> & { alt?: number; sysid?: number }) {
  const s = useApp.getState();
  const sysid = a.sysid ?? s.t?.sysid;
  if (!sysid) return;
  // A helicopter refuses to arm with its motor interlock on, and won't take
  // off until the interlock is on and the rotor has run up: one slide can't do both.
  if (a.intent === "takeoff" && isHeli(sysid)) {
    s.toast("warn", i18n.t("armFirst.heliTakeoff"));
    return;
  }
  useArmFirst.setState({ ask: { alt: s.settings.takeoffAlt, ...a, sysid }, busy: false, error: null, forActive: s.t?.sysid === sysid });
}

/** Whether vehicle `sysid` is a traditional helicopter (from the core's kind). */
export function isHeli(sysid: number): boolean {
  if (isActive(sysid)) {
    const k = useApp.getState().profile?.kind;
    if (k) return !!k.heli;
  }
  return !!useFleet.getState().vehicles.find((v) => v.sysid === sysid)?.heli;
}

/** Whether `sysid` is the vehicle on the link (the active one): its commands go the direct way. */
export function isActive(sysid: number): boolean {
  return useApp.getState().t?.sysid === sysid;
}

/**
 * What arming would start when `action` goes to one disarmed fleet vehicle
 * (Takeoff, Start mission, or a mode that waits for arming), or null.
 * Every way to command a vehicle (drawer, right-click menu, Ctrl+K, buttons)
 * comes here or through `changeMode`, so they all ask the same way.
 */
export function armFirstFor(action: ActionKind, sysid: number, mode?: string): ArmIntent | null {
  const v = useFleet.getState().vehicles.find((x) => x.sysid === sysid);
  const active = isActive(sysid);
  const armed = active ? (useApp.getState().t?.armed ?? v?.armed) : v?.armed;
  if (armed !== false) return null;
  const cmds = active ? (useApp.getState().profile?.commands ?? v?.commands) : v?.commands;
  if (action === "takeoff") return cmds?.takeoff || (v?.class === "plane" && v.vtol === "unknown") ? "takeoff" : null;
  if (action === "startMission") return cmds?.mission ? "mission" : null;
  if (action === "mode" && mode) return waitsForArming(cmds, mode);
  return null;
}

export function closeArmFirst() {
  useArmFirst.setState({ ask: null, busy: false, error: null });
}

/** The active vehicle is known, on the ground and disarmed. */
function disarmed(): boolean {
  const t = useApp.getState().t;
  return !!t && !t.armed;
}

/**
 * Whether the active vehicle is armed, waiting up to `ms` for the heartbeat
 * to show it (a button sequence that just armed it). No vehicle: true, so the
 * command goes out and the core answers.
 */
export async function armedSoon(ms = 1500): Promise<boolean> {
  const end = performance.now() + ms;
  for (;;) {
    const t = useApp.getState().t;
    if (!t || t.armed) return true;
    if (performance.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Change the active vehicle's mode, the way every mode button does: through
 * `guard()`. A mode that only starts once armed (TAKEOFF, AUTO) on a disarmed
 * vehicle opens "Needs arming first" instead.
 */
export function changeMode(mode: string): Promise<boolean> {
  const s = useApp.getState();
  const intent = waitsForArming(s.profile?.commands, mode);
  if (intent && disarmed()) {
    openArmFirst({ intent, mode });
    return Promise.resolve(false);
  }
  return guard({ kind: "mode", mode }, () => run(core.setMode(mode)));
}

/** Takeoff on the active vehicle: asks "arm and take off" first while it is disarmed. */
export function takeoffOrArm(alt: number): Promise<boolean> {
  if (disarmed()) {
    openArmFirst({ intent: "takeoff", alt });
    return Promise.resolve(false);
  }
  return guard({ kind: "takeoff", alt }, () => run(core.takeoff(alt), "actions.takingOff", { alt }));
}

/** Start mission on the active vehicle: asks "arm and start" first while it is disarmed. */
export function missionOrArm(): Promise<boolean> {
  if (disarmed()) {
    openArmFirst({ intent: "mission" });
    return Promise.resolve(false);
  }
  return guard({ kind: "mission" }, () => run(core.startMission(), "actions.missionStarted"));
}

/**
 * The slide: arm, then take off or start the mission. The slide is the
 * confirmation. On a refusal the dialog stays open with the vehicle's reason.
 */
export async function armFirstGo(): Promise<boolean> {
  const st = useArmFirst.getState();
  const a = st.ask;
  if (!a || st.busy) return false;
  useArmFirst.setState({ busy: true, error: null });
  if (!(await toTarget(a))) return false;
  try {
    const sent =
      a.intent === "takeoff"
        ? await guard({ kind: "takeoff", alt: a.alt }, () => core.armAndTakeoff(a.alt), true)
        : await guard({ kind: "mission" }, () => core.armAndStartMission(), true);
    if (!sent) {
      useArmFirst.setState({ busy: false });
      return false;
    }
    closeArmFirst();
    useApp.getState().toast("ok", i18n.t(a.intent === "takeoff" ? "armFirst.done.takeoff" : "armFirst.done.mission", { alt: a.alt }));
    return true;
  } catch (e) {
    useArmFirst.setState({ busy: false, error: errorText(e) });
    return false;
  }
}

/** Resolves true once the app's telemetry is for `sysid` (false after `ms`). */
function activeSoon(sysid: number, ms = 3000): Promise<boolean> {
  if (isActive(sysid)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => (unsub(), resolve(isActive(sysid))), ms);
    const unsub = useApp.subscribe((s) => {
      if (s.t?.sysid !== sysid) return;
      clearTimeout(timer);
      unsub();
      resolve(true);
    });
  });
}

/**
 * Another vehicle of the fleet: make it the active one first, so the slide
 * runs the very same checked commands as for the active vehicle (one
 * arm-and-takeoff / arm-and-start-mission, its own armed and link state in
 * the safety guard). False, with the reason in the dialog, when it can't be.
 */
async function toTarget(a: ArmFirstAsk): Promise<boolean> {
  if (useArmFirst.getState().forActive || isActive(a.sysid)) return true;
  // The core switches at once; the telemetry the guard and the dialog read follows a moment later.
  const ok = (await makeActive(a.sysid)) && (await activeSoon(a.sysid));
  if (ok) useArmFirst.setState({ forActive: true });
  else useArmFirst.setState({ busy: false, error: i18n.t("armFirst.switchFailed", { name: vehicleName(a.sysid) }) });
  return ok;
}

/**
 * "Only switch mode": what the operator asked for, then a clear note that
 * nothing will happen until the vehicle is armed.
 */
export async function armFirstOnlyMode(): Promise<boolean> {
  const a = useArmFirst.getState().ask;
  if (!a?.mode) return false;
  const mode = a.mode;
  if (!(await toTarget(a))) return false;
  closeArmFirst();
  let accepted = false;
  await guard({ kind: "mode", mode }, async () => (accepted = (await run(core.setMode(mode).then(() => true))) === true));
  if (accepted && disarmed()) noteDisarmedMode(mode);
  return accepted;
}

/** Say that a mode was accepted but the disarmed vehicle won't do anything yet. */
export function noteDisarmedMode(mode: string) {
  useApp.getState().toast("warn", i18n.t("armFirst.disarmedMode", { mode: i18n.t(`mode.${mode}`, { defaultValue: mode }) }));
}
