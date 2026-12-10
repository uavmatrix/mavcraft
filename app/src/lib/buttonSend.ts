// Sends an action button's command. Availability and the confirmation level
// are checked again here, at the moment of sending, against the vehicle on the
// link now: the vehicle may have changed since the button was drawn.
import i18n from "../i18n";
import { core } from "./core";
import { run } from "./actions";
import { guard } from "./safety";
import { useApp } from "./store";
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
import { blockingRule, OP_SIGN, sourceIndex, sourceKind, type Cond } from "./buttonRules";
import { field, fieldLabel, fmtValue } from "./fields";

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
  if (k === "mode") return i18n.t(c.op === "eq" ? "gadget.btn.rule.modeIs" : "gadget.btn.rule.modeIsNot", { mode: i18n.t(`mode.${c.x}`, { defaultValue: String(c.x) }) });
  const unit = k === "servo" || k === "rc" ? "µs" : field(c.v).unit;
  const x = typeof c.x === "number" ? fmtValue(c.x, k === "field" ? field(c.v).decimals : 0) : c.x;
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
    servoFn: (ch) => s.params[`SERVO${ch}_FUNCTION`]?.value,
  };
}

function command(a: ButtonAction, relayOn: number): () => Promise<unknown> {
  const s = useApp.getState();
  switch (a.type) {
    case "rtl":
      return () => run(core.rtl());
    case "land":
      return () => run(core.land());
    case "hold": {
      // The core's own hold mode for this vehicle (LOITER, HOLD, ...).
      const mode = s.profile?.commands.hold;
      return () => (mode ? run(core.setMode(mode)) : Promise.resolve());
    }
    case "mission":
      return () => run(core.startMission(), "actions.missionStarted");
    case "takeoff":
      return () => run(core.takeoff(a.alt), "actions.takingOff", { alt: a.alt });
    case "arm":
      return () => run(core.arm(true), "actions.armed");
    case "disarm":
      return () => run(core.arm(false), "actions.disarmed");
    case "mode":
      return () => run(core.setMode(a.mode));
    case "servo":
      return () => run(core.setServo(a.channel, a.pwm));
    case "relay":
      return () => run(core.setRelay(a.instance, relayTarget(a, relayOn)));
    case "aux":
      return () => run(core.auxFunction(a.fn, a.position));
    case "camera": {
      const sysid = s.t?.sysid;
      return () => (sysid ? run(core.fleetRun({ kind: "triggerCamera" }, [sysid])) : Promise.resolve());
    }
  }
}

/**
 * Send the button's command. `confirmedWith` is the confirmation the operator
 * gave on the button (slide or second click); when it covers what the action
 * needs now, `guard` doesn't ask again, otherwise it asks in its dialog.
 * Returns false when nothing was sent.
 */
export async function sendButton(b: ActionButton, confirmedWith: Confirm): Promise<boolean> {
  const s = useApp.getState();
  const ctx = buttonCtx(s);
  const on = buttonOn(b);
  const av = buttonAvailability(b, ctx, s.t, on);
  if (!av.ok) {
    s.toast("warn", whyText(av));
    return false;
  }
  if (b.steps?.length && !b.toggle) return runSequence(b, confirmedWith);
  const { action, second } = nextAction(b, on);
  const sent = await sendOne(b, action, confirmedWith);
  if (sent && b.toggle) lastOn.set(b.id, !second);
  return sent;
}

/** One action of a button, checked against the vehicle on the link at this moment. */
async function sendOne(b: ActionButton, a: ButtonAction, confirmedWith: Confirm): Promise<boolean> {
  const s = useApp.getState();
  const ctx = buttonCtx(s);
  const relayOn = s.t?.relay_on ?? 0;
  const need = effectiveConfirm({ action: a, confirm: b.confirm }, ctx);
  const covered = need !== "none" && confirmAtLeast(confirmedWith, need);
  return guard(safetyAction(a, ctx, relayOn), command(a, relayOn), covered);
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
      const s = useApp.getState();
      const ctx = buttonCtx(s);
      const av = availability(steps[i], ctx, b.for);
      const rule = blockingRule(b.offWhen, s.t);
      const why = !av.ok ? whyText(av) : rule ? whyText({ ok: false, why: rule.unknown ? "ruleUnknown" : "rule", vars: { cond: rule.cond } }) : null;
      if (why) {
        s.toast("warn", i18n.t("gadget.btn.seq.failed", { n: i + 1, why }));
        return false;
      }
      if (!(await sendOne(b, steps[i], confirmedWith))) return false;
    }
    return true;
  } finally {
    running.delete(b.id);
    changed();
  }
}
