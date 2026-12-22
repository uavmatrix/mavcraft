// What a failsafe setting makes the vehicle do, as the end of the sentence
// "the drone will ...". ArduPilot's own names ("Enabled always RTL",
// "CIRCLE/no change(if already in AUTO|GUIDED|LOITER)") are settings, not
// sentences. Strings under failsafeTable.do.<word>. Pure (tested).
import type { VehicleClass } from "./core";

type Kind = "copter" | "plane" | "rover" | "sub";
type Words = Record<number, string>;

const COPTER_LOST: Words = { 0: "nothing", 1: "rtl", 2: "removed", 3: "land", 4: "smartRtl", 5: "smartLand", 6: "autoLand", 7: "brakeLand" };
const WORDS: Record<Kind, Record<string, Words>> = {
  copter: {
    BATT: { 0: "warn", 1: "land", 2: "rtl", 3: "smartRtl", 4: "smartLand", 5: "terminate", 6: "autoLand", 7: "brakeLand" },
    FS_THR_ENABLE: COPTER_LOST,
    // The numbers differ from the radio's: 2 is gone, 3 to 5 are moved by one.
    FS_GCS_ENABLE: { 0: "nothing", 1: "rtl", 2: "removed", 3: "smartRtl", 4: "smartLand", 5: "land", 6: "autoLand", 7: "brakeLand" },
    FS_EKF_ACTION: { 0: "warn", 1: "land", 2: "altHold", 3: "landAlways" },
    FENCE_ACTION: { 0: "warn", 1: "rtlLand", 2: "land", 3: "smartRtl", 4: "brakeLand", 5: "smartLand" },
  },
  plane: {
    BATT: { 0: "warn", 1: "rtl", 2: "land", 3: "terminate", 4: "qland", 5: "parachute", 6: "loiterQland" },
    FS_SHORT_ACTN: { 0: "circleUnless", 1: "circle", 2: "fbwa", 3: "nothing", 4: "fbwb" },
    FS_LONG_ACTN: { 0: "goOn", 1: "rtl", 2: "glide", 3: "parachute", 4: "auto" },
    FENCE_ACTION: { 0: "warn", 1: "rtl", 6: "guided", 7: "guidedThrottle" },
  },
  rover: {
    BATT: { 0: "warn", 1: "rtl", 2: "hold", 3: "smartRtlOnly", 4: "smartHold", 5: "terminate" },
    // Only whether it is watched: FS_ACTION says what happens.
    FS_THR_ENABLE: { 0: "nothing", 1: "asBelow", 2: "asBelowUnless" },
    FS_GCS_ENABLE: { 0: "nothing", 1: "asBelow", 2: "asBelowUnless" },
    FS_ACTION: { 0: "nothing", 1: "rtl", 2: "hold", 3: "smartRtl", 4: "smartHold", 5: "terminate" },
    FS_EKF_ACTION: { 0: "nothing", 1: "hold", 2: "warn" },
    FENCE_ACTION: { 0: "warn", 1: "rtlHold", 2: "hold", 3: "smartRtl", 4: "smartHold" },
  },
  sub: {
    BATT: { 0: "warn", 2: "disarm", 3: "surface" },
    FS_GCS_ENABLE: { 0: "nothing", 1: "warn", 2: "disarm", 3: "depthHold", 4: "surface" },
    FS_EKF_ACTION: { 0: "nothing", 1: "warn", 2: "disarm" },
  },
};

const kindOf = (cls: VehicleClass | null | undefined): Kind | null => (cls === "copter" || cls === "plane" || cls === "rover" || cls === "sub" ? cls : cls === "boat" ? "rover" : null);

/** The word for what value `v` of an ArduPilot failsafe parameter does; null when it isn't known here. */
export function failsafeWord(cls: VehicleClass | null | undefined, name: string, v: number): string | null {
  const kind = kindOf(cls);
  return (kind && WORDS[kind][/^BATT\d?_FS_/.test(name) ? "BATT" : name]?.[v]) || null;
}

/** Every choice known here, for while the vehicle's own list isn't at hand (no internet). */
function allChoices(cls: VehicleClass | null | undefined, name: string): { v: number; label: string }[] {
  return Array.from({ length: 10 }, (_, v) => ({ v, label: String(v) })).filter((o) => failsafeWord(cls, name, o.v));
}

/** PX4's own names are modes ("Return mode") and read well; only what it does nothing for is called "Disabled". */
export const px4Word = (name: string, v: number): string | null => (v === 0 ? (name === "COM_LOW_BAT_ACT" ? "warn" : "nothing") : name === "GF_ACTION" && v === 1 ? "warn" : null);

/**
 * The choices of a failsafe setting in words, `say` giving the text of each.
 * One that isn't known here keeps the vehicle's own name for it, and one the
 * firmware no longer takes (it then refuses to arm) is only listed while set.
 */
export function failsafeChoices(cls: VehicleClass | null | undefined, name: string, options: { v: number; label: string }[], now: number | undefined, say: (word: string) => string): { v: number; label: string }[] {
  return (options.length ? options : allChoices(cls, name)).flatMap((o) => {
    const word = failsafeWord(cls, name, o.v);
    if (word === "removed" && o.v !== now) return [];
    return [word ? { v: o.v, label: say(word) } : o];
  });
}
