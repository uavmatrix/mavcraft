// Sends an action button's command. Availability and the confirmation level
// are checked again here, at the moment of sending, against the vehicle on the
// link now: the vehicle may have changed since the button was drawn.
import i18n from "../i18n";
import { core } from "./core";
import { run } from "./actions";
import { guard } from "./safety";
import { useApp } from "./store";
import { runPlan, useFleet } from "./fleet";
import { planAction } from "./fleetPlan";
import { availability, confirmAtLeast, effectiveConfirm, relayTarget, safetyAction, type ActionButton, type Avail, type ButtonAction, type ButtonCtx, type Confirm } from "./actionButtons";

/** Why a button is off, in words. */
export function whyText(av: Avail): string {
  if (av.ok) return "";
  const vars = av.why === "otherVehicle" ? { was: kindName(String(av.vars?.was)), now: kindName(String(av.vars?.now)) } : av.vars;
  return i18n.t(`gadget.btn.why.${av.why}`, vars ?? {});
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
    case "speed": {
      // Only the active vehicle: a button acts on the vehicle on the link.
      // Sent as a fleet job so the result (accepted or refused) is reported.
      const v = useFleet.getState().vehicles.filter((x) => x.sysid === s.t?.sysid);
      return () => runPlan(planAction("changeSpeed", v, { speed: a.speed }), true);
    }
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
  const av = availability(b.action, ctx, b.for);
  if (!av.ok) {
    s.toast("warn", whyText(av));
    return false;
  }
  const relayOn = s.t?.relay_on ?? 0;
  const need = effectiveConfirm(b, ctx);
  const covered = need !== "none" && confirmAtLeast(confirmedWith, need);
  return guard(safetyAction(b.action, ctx, relayOn), command(b.action, relayOn), covered);
}
