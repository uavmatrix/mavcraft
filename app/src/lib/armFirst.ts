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
}

export const useArmFirst = create<ArmFirstState>(() => ({ ask: null, busy: false, error: null }));

/** Open the "Needs arming first" dialog. */
export function openArmFirst(a: Omit<ArmFirstAsk, "alt" | "sysid"> & { alt?: number }) {
  const s = useApp.getState();
  if (!s.t) return;
  useArmFirst.setState({ ask: { alt: s.settings.takeoffAlt, ...a, sysid: s.t.sysid }, busy: false, error: null });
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

/**
 * "Only switch mode": what the operator asked for, then a clear note that
 * nothing will happen until the vehicle is armed.
 */
export async function armFirstOnlyMode(): Promise<boolean> {
  const a = useArmFirst.getState().ask;
  if (!a?.mode) return false;
  const mode = a.mode;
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
