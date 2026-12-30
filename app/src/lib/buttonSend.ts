// Sends an action button's command. Availability and the confirmation level
// are checked again here, at the moment of sending, against the vehicle on the
// link now: the vehicle may have changed since the button was drawn.
import { armedSoon, openArmFirst, waitsForArming } from "./armFirst";
import i18n from "../i18n";
import { fmtAlt } from "./units";
import { core } from "./core";
import { run } from "./actions";
import { guard } from "./safety";
import { useApp } from "./store";
import { runPlanQuiet, runQuiet, useFleet } from "./fleet";
import { planAction } from "./fleetPlan";
import {
  availability,
  buttonAvailability,
  confirmAtLeast,
  effectiveConfirm,
  nextAction,
  pressActions,
  relayTarget,
  safetyAction,
  toggleOn,
  type ActionButton,
  type Avail,
  type ButtonAction,
  type ButtonCtx,
  type Confirm,
} from "./actionButtons";
import { blockingRule, OP_SIGN, shownUnit, sourceIndex, sourceKind, toShown, type Cond } from "./buttonRules";
import { field, fieldLabel, fmtValue } from "./fields";
import { modeLabelOf } from "./modeLabel";

/** Why a button is off, in words. */
export function whyText(av: Avail): string {
  if (av.ok) return "";
  const vars =
    av.why === "otherVehicle"
      ? { was: kindName(String(av.vars?.was)), now: kindName(String(av.vars?.now)) }
      : av.why === "rule" || av.why === "ruleUnknown"
        ? { rule: condText(av.vars?.cond as Cond) }
        : av.vars;
  return i18n.t(`gadget.btn.why.${av.why}`, vars ?? {});
}

/** The value a rule reads, in words: "Servo 9", "Altitude". */
export function sourceText(v: string): string {
  const k = sourceKind(v);
  if (k === "field") return fieldLabel(i18n.t, v);
  if (k === "armed" || k === "mode") return i18n.t(`gadget.btn.rule.src.${k}`);
  return i18n.t(`gadget.btn.rule.of.${k}`, { n: sourceIndex(v) });
}

/** A rule in words: "servo 9 > 1800 µs", "not armed", "mode is Loiter". */
export function condText(c: Cond | undefined): string {
  if (!c) return "";
  const k = sourceKind(c.v);
  const yes = (c.op === "eq") === (c.x === 1);
  if (k === "armed") return i18n.t(yes ? "gadget.btn.rule.armed" : "gadget.btn.rule.notArmed");
  if (k === "relay") return i18n.t(yes ? "gadget.btn.rule.relayOn" : "gadget.btn.rule.relayOff", { n: sourceIndex(c.v) });
  if (k === "mode") return i18n.t(c.op === "eq" ? "gadget.btn.rule.modeIs" : "gadget.btn.rule.modeIsNot", { mode: modeLabelOf(String(c.x)) });
  const unit = k === "servo" || k === "rc" ? "µs" : shownUnit(c.v);
  const x = typeof c.x === "number" ? (k === "field" ? fmtValue(toShown(c.v, c.x), field(c.v).decimals) : fmtValue(c.x, 0)) : c.x;
  return `${sourceText(c.v)} ${OP_SIGN[c.op]} ${x}${unit ? ` ${unit}` : ""}`;
}

/** "ArduPilot Plane (QuadPlane)" for a kindKey. */
export function kindName(key: string): string {
  const [fw, cls, vtol] = key.split("/");
  const name = `${i18n.t(`firmware.${fw}`)} ${i18n.t(`vehicleClass.${cls}`)}`;
  return vtol ? i18n.t("gadget.btn.kindVtol", { name }) : name;
}

/** The rules' view of the vehicle on the link, from the app store. */
export function buttonCtx(s = useApp.getState()): ButtonCtx {
  return {
    seen: s.vehicleSeen,
    profile: s.profile,
    armed: s.t?.armed ?? false,
    speeds: s.t,
    servoFn: (ch) => s.params[`SERVO${ch}_FUNCTION`]?.value,
  };
}

/** Resolves true once the vehicle accepted the command; false (after an error toast) when it refused or failed. */
const ok = () => true as const;
const sent = (p: Promise<true | undefined>) => p.then((r) => r === true);

/** Sends the action to the vehicle on the link at the moment it is called. */
function command(a: ButtonAction): Promise<boolean> {
  const s = useApp.getState();
  switch (a.type) {
    case "rtl":
      return sent(run(core.rtl().then(ok)));
    case "land":
      return sent(run(core.land().then(ok)));
    case "hold": {
      // The core's own hold mode for this vehicle (LOITER, HOLD, ...).
      const mode = s.profile?.commands.hold;
      return mode ? sent(run(core.setMode(mode).then(ok))) : Promise.resolve(false);
    }
    // Disarmed, these are asked about in sendOne ("arm and …") and never get here.
    case "mission":
      return sent(run(core.startMission().then(ok), "actions.missionStarted"));
    case "takeoff":
      return sent(run(core.takeoff(a.alt).then(ok), "actions.takingOff", { alt: fmtAlt(a.alt) }));
    case "speed": {
      // Only the active vehicle: a button acts on the vehicle on the link.
      // Sent as a fleet job so the result (accepted or refused) is reported.
      const plan = planAction("changeSpeed", useFleet.getState().vehicles.filter((x) => x.sysid === s.t?.sysid), { speed: a.speed });
      return plan.sends ? runPlanQuiet(plan).then((took) => took.length > 0) : Promise.resolve(false);
    }
    case "arm":
      return sent(run(core.arm(true).then(ok), "actions.armed"));
    case "disarm":
      return sent(run(core.arm(false).then(ok), "actions.disarmed"));
    case "mode":
      return sent(run(core.setMode(a.mode).then(ok)));
    case "servo":
      return sent(run(core.setServo(a.channel, a.pwm).then(ok)));
    case "relay":
      return sent(run(core.setRelay(a.instance, relayTarget(a, s.t?.relay_on ?? 0)).then(ok)));
    case "aux":
      return sent(run(core.auxFunction(a.fn, a.position).then(ok)));
    case "camera": {
      const sysid = s.t?.sysid;
      return sysid ? sent(run(runQuiet("triggerCamera", { kind: "triggerCamera" }, [sysid]).then((r) => r[sysid] === "done" || undefined))) : Promise.resolve(false);
    }
  }
}

/** Which vehicle is on the link: a press, and every step of a sequence, goes to the one it started on. */
export const vehicleId = (s: Pick<ReturnType<typeof useApp.getState>, "vehicleSeen" | "t"> = useApp.getState()) => (s.vehicleSeen && s.t ? `${s.t.sysid}/${s.t.compid}` : null);

/**
 * Why the action may not be sent right now, or null: the vehicle changed, the
 * button no longer fits it, an Off when rule holds, or the sequence was stopped.
 * Checked before asking and again after `guard()`'s dialog, just before sending.
 */
function blockedNow(b: ActionButton, a: ButtonAction, vehicle: string | null, stopped = () => false): string | null {
  const s = useApp.getState();
  if (stopped()) return i18n.t("gadget.btn.seq.stoppedShort");
  if (vehicleId(s) !== vehicle) return i18n.t("gadget.btn.why.vehicleChanged");
  const av = availability(a, buttonCtx(s), b.for);
  if (!av.ok) return whyText(av);
  const rule = blockingRule(b.offWhen, s.t);
  if (rule && !(rule.unknown && a.type === "disarm")) return whyText({ ok: false, why: rule.unknown ? "ruleUnknown" : "rule", vars: { cond: rule.cond } });
  return null;
}

/**
 * Send the button's command. `confirmedWith` is the confirmation the operator
 * gave on the button (slide or second click); when it covers what the action
 * needs now, `guard` doesn't ask again, otherwise it asks in its dialog.
 * `startedOn` is the vehicle (vehicleId) that confirmation began on: it never
 * completes for another one. Returns false when nothing was sent.
 */
export async function sendButton(b: ActionButton, confirmedWith: Confirm, startedOn?: string | null): Promise<boolean> {
  const s = useApp.getState();
  if (startedOn !== undefined && vehicleId(s) !== startedOn) {
    s.toast("warn", `${i18n.t("gadget.btn.notSent")}: ${i18n.t("gadget.btn.why.vehicleChanged")}`);
    return false;
  }
  const ctx = buttonCtx(s);
  const on = buttonOn(b);
  const av = buttonAvailability(b, ctx, s.t, on);
  if (!av.ok) {
    s.toast("warn", whyText(av));
    return false;
  }
  if (b.steps?.length && !b.toggle) return runSequence(b, confirmedWith);
  const { action, second } = nextAction(b, on);
  const done = await sendOne(b, action, confirmedWith, vehicleId(s));
  if (done && b.toggle) lastOn.set(b.id, !second);
  return done;
}

/**
 * One action of a button. `guard()` may ask first; whatever changed while it
 * asked (vehicle, rules, a stop) is checked again just before sending. True
 * only when the vehicle accepted the command.
 */
async function sendOne(b: ActionButton, a: ButtonAction, confirmedWith: Confirm, vehicle: string | null, stopped?: () => boolean): Promise<boolean> {
  const s = useApp.getState();
  const ctx = buttonCtx(s);
  const need = effectiveConfirm({ action: a, confirm: b.confirm }, ctx);
  const covered = need !== "none" && confirmAtLeast(confirmedWith, need);
  let accepted = false;
  await guard(
    safetyAction(a, ctx, s.t?.relay_on ?? 0),
    async () => {
      // Takeoff and Start mission do nothing while disarmed. A sequence that
      // just armed it may not show it yet: wait a moment, then check
      // everything again (vehicle, rules, stop) before sending or asking.
      // A mode that waits for arming (TAKEOFF, AUTO, MISSION) asks the same way.
      const waits = a.type === "mode" ? waitsForArming(useApp.getState().profile?.commands, a.mode) : null;
      const needsArm = a.type === "takeoff" || a.type === "mission" || waits !== null;
      const armed = needsArm ? await armedSoon() : true;
      const why = blockedNow(b, a, vehicle, stopped);
      if (why) return useApp.getState().toast("warn", `${i18n.t("gadget.btn.notSent")}: ${why}`);
      if (!armed) return openArmFirst(a.type === "takeoff" ? { intent: "takeoff", alt: a.alt } : a.type === "mode" && waits ? { intent: waits, mode: a.mode } : { intent: "mission" });
      accepted = await command(a);
    },
    covered,
  );
  return accepted;
}

// ------------------------------------------------------------ toggles

/** A toggle's last press, for actions the vehicle reports nothing about (in memory: after a restart the first action comes first). */
const lastOn = new Map<string, boolean>();

/** Whether a toggle's first action is in effect now. */
export function buttonOn(b: ActionButton, s = useApp.getState()): boolean {
  return b.toggle ? toggleOn(b, s.profile, s.t, lastOn.get(b.id)) : false;
}
export const lastPress = (id: string) => lastOn.get(id);

// ------------------------------------------------------------ sequences

/** Sequences running now, by button id: the step being waited for or sent (0-based). */
const running = new Map<string, { step: number; stop: () => void }>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
export function onRunning(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}
/** The step a sequence is on, or -1 when it isn't running. */
export const runningStep = (id: string) => running.get(id)?.step ?? -1;
/** Stop a running sequence before its next step. */
export function stopSequence(id: string) {
  running.get(id)?.stop();
}

/**
 * Send every step in order, each after its wait. Before each step the button
 * is checked again (rules, vehicle, confirmation for the state the vehicle is
 * in then): anything that no longer fits stops the sequence and says why.
 */
async function runSequence(b: ActionButton, confirmedWith: Confirm): Promise<boolean> {
  if (running.has(b.id)) return false;
  const steps = pressActions(b, false);
  const waits = [0, ...(b.steps ?? []).map((st) => st.wait)];
  let stopped = false;
  let wake: (() => void) | null = null;
  // Every step goes to the vehicle the first one went to.
  const vehicle = vehicleId();
  const stop = () => {
    stopped = true;
    wake?.();
  };
  try {
    for (let i = 0; i < steps.length; i++) {
      running.set(b.id, { step: i, stop });
      changed();
      if (waits[i] > 0)
        await new Promise<void>((res) => {
          const id = setTimeout(res, waits[i] * 1000);
          wake = () => (clearTimeout(id), res());
        });
      if (stopped) {
        useApp.getState().toast("info", i18n.t("gadget.btn.seq.stopped", { n: i + 1 }));
        return false;
      }
      const why = blockedNow(b, steps[i], vehicle);
      if (why) {
        useApp.getState().toast("warn", i18n.t("gadget.btn.seq.failed", { n: i + 1, why }));
        return false;
      }
      // A refused or failed step (already shown as an error) stops the rest.
      if (!(await sendOne(b, steps[i], confirmedWith, vehicle, () => stopped))) {
        if (i < steps.length - 1) useApp.getState().toast("warn", i18n.t("gadget.btn.seq.stopped", { n: i + 2 }));
        return false;
      }
    }
    return true;
  } finally {
    running.delete(b.id);
    changed();
  }
}
