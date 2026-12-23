// First-run setup wizard: walks a new vehicle through the core Setup pages in
// order (frame, sensors, radio, modes, battery, failsafe, motors, arming).
// Serial ports come before the radio, an optional rangefinder after the battery.
// Planes add their servo outputs, a control surface check, the RTL altitude and
// (last) AUTOTUNE; QuadPlanes add the VTOL
// motors and ESCs, the loop rate, the first hover and VTOL Quicktune (rules
// and their ArduPilot sources in planeSetup.ts).
// It shows the existing pages; this file only decides which steps apply, which
// are done, and remembers per vehicle what was skipped or looked over.
//
// A step is done when the vehicle's parameters prove it ("check" steps, from
// setupStatus.ts), or once the user has gone past it with Next ("review" steps,
// which the parameters can't judge, like flight modes or failsafe actions).
import { create } from "zustand";
import type { Firmware, VehicleClass } from "./core";
import { hardwarePageApplies } from "./hardware";
import { heliFrame, heliPageApplies, heliStatus } from "./heli";
import type { LogbookView } from "./logbook";
import { definePrefs } from "./prefs";
import { asksVtol, escIssues, isQuadPlane, loopRateCheck, rtlParam, servosCheck } from "./planeSetup";
import { rangefinderCheck } from "./rangefinder";
import { hasTilt, primaryOutputs } from "./surfaces";
import { ardupilotStatus, px4Status } from "./setupStatus";

export const WIZARD_STEPS = [
  "vtol",
  "frame",
  "accel",
  "compass",
  "serial",
  "radio",
  "servos",
  "surfaces",
  "modes",
  "battery",
  "rangefinder",
  "failsafe",
  "rtl",
  "heliSwash",
  "heliRotor",
  "heliTail",
  "esc",
  "motors",
  "loopRate",
  "arming",
  "firstHover",
  "quicktune",
  "planeAutotune",
] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

type Params = Record<string, { value: number } | undefined>;

export type Vehicle = { firmware: Firmware | null | undefined; class: VehicleClass | null | undefined; vtol?: string | null; sysid: number };

/** The steps that fit this vehicle, in order. */
export function wizardSteps(v: Vehicle, p: Params): WizardStep[] {
  const fw = v.firmware;
  if (fw !== "ardupilot" && fw !== "px4") return [];
  const has = (n: string) => p[n] !== undefined;
  const quad = isQuadPlane(fw, v.class, p);
  const plane = fw === "ardupilot" && v.class === "plane";
  return WIZARD_STEPS.filter((s) => {
    switch (s) {
      case "vtol":
        // A plane without VTOL: does it take off vertically? (Yes turns Q_ENABLE on.)
        return asksVtol(fw, v.class, p);
      case "servos":
        // A plane's outputs are its control surfaces and motors; copters map motors by frame.
        return plane;
      case "surfaces":
        return plane && (primaryOutputs(p).length > 0 || hasTilt(p));
      case "planeAutotune":
        // Last: it is tuned in flight.
        return plane && has("AUTOTUNE_LEVEL");
      case "serial":
        // Before the radio: many receivers (CRSF, SBUS on a UART) need their port set first.
        return fw === "ardupilot" && hardwarePageApplies("serial", fw, v.class, p);
      case "rangefinder":
        // Optional hardware: Next passes it by when there is none.
        return fw === "ardupilot" && hardwarePageApplies("rangefinder", fw, v.class, p);
      case "rtl":
        return plane && rtlParam(p) !== null;
      case "esc":
        // QuadPlane lift motors: protocol, range and spin (Q_M_*).
        return quad && has("Q_M_PWM_TYPE");
      case "loopRate":
        return quad && has("SCHED_LOOP_RATE");
      case "firstHover":
        return quad;
      case "quicktune":
        // Built-in VTOL Quicktune; some small boards are built without it.
        return quad && has("QWIK_ENABLE");
      case "frame":
        return fw === "px4" ? has("SYS_AUTOSTART") : has("FRAME_CLASS") || v.class !== "copter";
      case "compass":
        // A vehicle with every compass turned off (some balloons, rockets) has nothing to calibrate.
        return fw === "px4" ? true : !has("COMPASS_USE") || p.COMPASS_USE!.value !== 0 || (p.COMPASS_USE2?.value ?? 0) !== 0 || (p.COMPASS_USE3?.value ?? 0) !== 0;
      case "modes":
        // Sub has no mode switch; it uses joystick buttons.
        return fw === "px4" || (v.class !== "sub" && v.class !== "other" && !!v.class);
      case "battery":
        return hardwarePageApplies("battery", fw, v.class, p);
      case "heliSwash":
      case "heliRotor":
      case "heliTail":
        // Traditional helicopters set up swashplate, rotor and tail instead of a motor test.
        return heliPageApplies(s, fw, p);
      case "motors":
        // Motor test spins lift motors: multirotors and QuadPlanes. Heli firmware has none.
        return (v.class === "copter" && !heliFrame(fw, p)) || (v.class === "plane" && v.vtol === "yes");
      default:
        return true;
    }
  });
}

/** What the parameters prove: true done, false clearly not done, undefined can't tell. */
export function stepCheck(step: WizardStep, fw: Firmware | null | undefined, p: Params): boolean | undefined {
  if (fw === "px4") {
    const s = px4Status(p);
    if (step === "battery") return p.BAT1_SOURCE ? p.BAT1_SOURCE.value >= 0 : undefined;
    return step in s ? s[step as keyof typeof s] : undefined;
  }
  if (step === "heliSwash" || step === "heliRotor" || step === "heliTail") return heliStatus(fw, p)[step];
  const s = ardupilotStatus(p);
  switch (step) {
    case "frame":
      // Planes and rovers have no FRAME_CLASS to set; the step is a review.
      return s.frame;
    case "accel":
    case "compass":
    case "radio":
    case "arming":
      return s[step];
    case "battery":
      return p.BATT_MONITOR ? p.BATT_MONITOR.value > 0 : undefined;
    case "servos":
      return servosCheck(p);
    case "esc":
      return escIssues("Q_M_", p).length > 0 ? false : undefined;
    case "loopRate":
      return loopRateCheck(p);
    case "rangefinder":
      return rangefinderCheck(p);
    default:
      return undefined;
  }
}

/** Steps the parameters can judge; the rest are done once looked over. */
export function isCheckStep(step: WizardStep, fw: Firmware | null | undefined): boolean {
  if (fw === "px4") return step === "frame" || step === "accel" || step === "compass" || step === "radio" || step === "modes";
  return (
    step === "frame" ||
    step === "accel" ||
    step === "compass" ||
    step === "radio" ||
    step === "arming" ||
    step === "servos" ||
    step === "esc" ||
    step === "loopRate" ||
    step === "rangefinder" ||
    step.startsWith("heli")
  );
}

/** A failsafe worth a second look: no RC loss action and no low-battery action. */
export function failsafeWarning(fw: Firmware | null | undefined, p: Params): boolean {
  if (fw === "px4") return false;
  const rc = p.FS_THR_ENABLE ?? p.THR_FAILSAFE;
  const batt = p.BATT_FS_LOW_ACT;
  if (!rc && !batt) return false;
  return (rc?.value ?? 0) === 0 && (batt?.value ?? 0) === 0;
}

export type StepState = "done" | "needed" | "skipped" | "todo";

export type VehicleRecord = {
  /** Review steps the user went past with Next. */
  reviewed: WizardStep[];
  skipped: WizardStep[];
  /** The open check steps when the user finished or hid the reminder; it comes back when they change. */
  hidden: string;
};

const EMPTY: VehicleRecord = { reviewed: [], skipped: [], hidden: "" };

/**
 * What a vehicle's record is saved under: its flight controller's serial when
 * the logbook knows it (`aircraft` is its key there, "fc:<serial>"). Every new
 * drone has system id 1, so without the serial the next one would show the
 * steps looked over on the last one as done.
 */
export function vehicleKey(v: Vehicle, aircraft?: string): string {
  if (aircraft?.startsWith("fc:")) return aircraft;
  return `${v.firmware ?? "?"}:${v.class ?? "?"}:${v.sysid}`;
}

export function stepState(step: WizardStep, fw: Firmware | null | undefined, p: Params, rec: VehicleRecord): StepState {
  const check = isCheckStep(step, fw) ? stepCheck(step, fw, p) : undefined;
  if (check === true) return "done";
  if (rec.skipped.includes(step)) return "skipped";
  if (check === false) return "needed";
  // A check step the vehicle can't judge (no such parameter) counts once looked over, like a review step.
  return rec.reviewed.includes(step) ? "done" : "todo";
}

export function progress(steps: WizardStep[], fw: Firmware | null | undefined, p: Params, rec: VehicleRecord) {
  const done = steps.filter((s) => stepState(s, fw, p, rec) === "done").length;
  return { done, total: steps.length };
}

/** Check steps the parameters show are not done and were not skipped: what the top bar reminder is about. */
export function openSteps(steps: WizardStep[], fw: Firmware | null | undefined, p: Params, rec: VehicleRecord): WizardStep[] {
  return steps.filter((s) => stepState(s, fw, p, rec) === "needed");
}

/** Show the quiet "Setup" chip: something is clearly not set up, and the user hasn't hidden this exact set. */
export function shouldRemind(steps: WizardStep[], fw: Firmware | null | undefined, p: Params, rec: VehicleRecord): boolean {
  const open = openSteps(steps, fw, p, rec);
  return open.length > 0 && open.join(",") !== rec.hidden;
}

/** The step after `cur`, or null at the end (then the review). */
export function nextStep(steps: WizardStep[], cur: WizardStep): WizardStep | null {
  const i = steps.indexOf(cur);
  return i < 0 ? (steps[0] ?? null) : (steps[i + 1] ?? null);
}

export function prevStep(steps: WizardStep[], cur: WizardStep | "review"): WizardStep | null {
  if (cur === "review") return steps[steps.length - 1] ?? null;
  const i = steps.indexOf(cur);
  return i > 0 ? steps[i - 1] : null;
}

/** The first step that isn't done, where the wizard opens. */
export function firstOpen(steps: WizardStep[], fw: Firmware | null | undefined, p: Params, rec: VehicleRecord): WizardStep | "review" {
  return steps.find((s) => stepState(s, fw, p, rec) !== "done") ?? "review";
}

// Going forward: Next marks a review step looked over and un-skips it; Skip marks it skipped.
export function markNext(rec: VehicleRecord, step: WizardStep): VehicleRecord {
  return { ...rec, reviewed: rec.reviewed.includes(step) ? rec.reviewed : [...rec.reviewed, step], skipped: rec.skipped.filter((s) => s !== step) };
}

export function markSkip(rec: VehicleRecord, step: WizardStep): VehicleRecord {
  return { ...rec, skipped: rec.skipped.includes(step) ? rec.skipped : [...rec.skipped, step] };
}

/** Finish (or hide the reminder): it stays away until a different step needs doing. */
export function markHidden(rec: VehicleRecord, open: WizardStep[]): VehicleRecord {
  return { ...rec, hidden: open.join(",") };
}

// Saved per vehicle, so a second airframe on the same computer gets its own list.
const saved = definePrefs<{ vehicles: Record<string, VehicleRecord> }>("setupWizard", { vehicles: {} });

export function useWizardRecord(key: string): VehicleRecord {
  return saved((s) => s.vehicles[key]) ?? EMPTY;
}

export function recordFor(key: string): VehicleRecord {
  return { ...EMPTY, ...saved.getState().vehicles[key] };
}

export function updateRecord(key: string, f: (r: VehicleRecord) => VehicleRecord) {
  const all = saved.getState().vehicles;
  const cur = { ...EMPTY, ...all[key] };
  saved.getState().set({ vehicles: { ...all, [key]: f(cur) } });
}

/** Whether Setup shows the wizard, and the review page at its end. */
export const useWizardUi = create<{ on: boolean; review: boolean }>(() => ({ on: false, review: false }));

/**
 * The system id of the vehicle the logbook was asked about after it connected.
 * Until then the logbook may still name the last vehicle with that id, so the
 * wizard neither shows nor changes a record.
 */
export const useIdentified = create<{ sysid: number | null }>(() => ({ sysid: null }));

/** Whether the vehicle's key is its own: asked about, and its serial isn't still on its way. */
export function identified(sysid: number, asked: number | null, asking: number[] | undefined): boolean {
  return asked === sysid && !asking?.includes(sysid);
}

/** The logbook's key of the vehicle on this id. None when it may be the last vehicle's (it never said who it is after a gap). */
export function fleetKey(book: Pick<LogbookView, "fleet" | "unsure"> | null | undefined, sysid: number): string | undefined {
  return book?.unsure.includes(sysid) ? undefined : book?.fleet[String(sysid)];
}
