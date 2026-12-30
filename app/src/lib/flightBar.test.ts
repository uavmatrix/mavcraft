import { beforeEach, describe, expect, it } from "vitest";
import type { ActionButton } from "./actionButtons";
import type { VehicleProfile } from "./core";
import type { GadgetCfg } from "./store";
import { alsoOnKey, cleanEntry, defaultEntries, entriesFor, groupOf, missingBuiltins, moveEntry, newEntry, resetGroup, setEntries, showsFor, stepTo, typedStep, builtinConfirm, confirmsFor, flightButtonConfirm, useFlightBar, type BarEntry } from "./flightBar";
import { useUnits } from "./units";

const prof = (cls: string, vtol = "no") => ({ kind: { firmware: "ardupilot", class: cls, vtol } }) as unknown as VehicleProfile;

describe("flight controls gadget", () => {
  beforeEach(() => useFlightBar.getState().reset());

  it("keeps one list per kind of vehicle", () => {
    expect(groupOf(prof("copter"))).toBe("copter");
    expect(groupOf(prof("plane"))).toBe("plane");
    expect(groupOf(prof("plane", "yes"))).toBe("vtol");
    expect(groupOf(prof("boat"))).toBe("rover");
    expect(groupOf(prof("sub"))).toBe("sub");
    expect(groupOf(null)).toBe("other");
    setEntries("copter", [newEntry("speed")]);
    const p = useFlightBar.getState();
    expect(entriesFor(p, "copter").map((e) => e.builtin)).toEqual(["speed"]);
    expect(entriesFor(p, "plane")).toEqual(defaultEntries());
    resetGroup("copter");
    expect(entriesFor(useFlightBar.getState(), "copter")).toEqual(defaultEntries());
  });

  it("finds the other buttons on a key, on control panels and in Flight controls", () => {
    const btn = (id: string, key?: string): ActionButton => ({ id, action: { type: "rtl" }, key });
    const entry = (id: string, key?: string): BarEntry => ({ id, button: btn(id, key), show: "always" });
    const gadgets = [
      { kind: "buttons", buttons: [btn("p1", "R"), btn("p2", "L")] },
      { kind: "flight" },
      { kind: "flight", flightLayouts: { copter: [entry("o1", "R")] } },
    ] as unknown as GadgetCfg[];
    const layouts = { copter: [entry("f1", "R"), entry("f2")], plane: [entry("f3", "R")] };
    const ids = (id: string, key: string | undefined, group: "copter" | "plane" | "rover") => alsoOnKey({ id, key }, gadgets, layouts, group).map((b) => b.id);
    expect(ids("p1", "R", "copter")).toEqual(["f1", "o1"]);
    expect(ids("f1", "R", "copter")).toEqual(["p1", "o1"]);
    // Only the lists of the vehicle there is now, and only a key that is set.
    expect(ids("p1", "R", "plane")).toEqual(["f3"]);
    expect(ids("p1", "R", "rover")).toEqual([]);
    expect(ids("p2", undefined, "copter")).toEqual([]);
    // Shared lists nobody shows press nothing.
    expect(alsoOnKey({ id: "p1", key: "R" }, [], layouts, "copter")).toEqual([]);
  });

  it("starts with every built-in, and offers only the missing ones", () => {
    expect(defaultEntries().map((e) => e.builtin)).toEqual(["pause", "alt", "speed", "vtolTransition", "loiter", "abortLanding", "parachute", "delivery"]);
    expect(missingBuiltins([newEntry("alt")])).toEqual(["pause", "speed", "vtolTransition", "loiter", "abortLanding", "parachute", "delivery"]);
  });

  it("shows always, only while armed or only while flying", () => {
    const parked = { armed: false, airborne: false };
    const armed = { armed: true, airborne: false };
    const flying = { armed: true, airborne: true };
    expect(showsFor("always", [parked])).toBe(true);
    expect(showsFor("armed", [parked])).toBe(false);
    expect(showsFor("armed", [parked, armed])).toBe(true);
    expect(showsFor("flying", [armed])).toBe(false);
    expect(showsFor("flying", [flying])).toBe(true);
  });

  it("drops broken or unknown entries, duplicates and bad steps from storage", () => {
    const saved = [
      { id: "alt", builtin: "alt", show: "armed", press: "step", step: 10 },
      { id: "alt2", builtin: "alt", show: "armed" },
      { id: "x", builtin: "warp", show: "always" },
      { id: "speed", builtin: "speed", show: "sometimes", press: "step", step: 9999 },
      { id: "b1", button: { id: "b1", action: { type: "rtl" }, icon: "nope", color: "#ff0000" }, show: "flying" },
      { id: "b2", button: { id: "b2", action: { type: "selfDestruct" } }, show: "always" },
      { id: "b1", builtin: "pause", show: "always" },
      null,
    ] as unknown as BarEntry[];
    const list = entriesFor({ placed: true, layouts: { copter: saved } }, "copter");
    expect(list).toEqual([
      { id: "alt", builtin: "alt", show: "armed", press: "step", step: 10 },
      { id: "speed", builtin: "speed", show: "always" },
      { id: "b1", button: { id: "b1", action: { type: "rtl" }, color: "#ff0000" }, show: "flying" },
    ]);
    expect(cleanEntry({ id: "p", builtin: "pause", show: "armed", press: "step", step: 5 })).toEqual({ id: "p", builtin: "pause", show: "armed" });
    expect(cleanEntry({ id: "a", builtin: "alt", show: "always", size: { w: 90, face: "icon", cols: 0 } })).toEqual({ id: "a", builtin: "alt", show: "always", size: { w: 90, face: "icon" } });
  });

  it("never lets the parachute release go with less than a hold or a slide", () => {
    expect(builtinConfirm({ builtin: "parachute" })).toBe("slide");
    expect(builtinConfirm({ builtin: "parachute", confirm: "none" })).toBe("slide");
    expect(builtinConfirm({ builtin: "parachute", confirm: "click" })).toBe("slide");
    expect(builtinConfirm({ builtin: "parachute", confirm: "hold" })).toBe("hold");
    expect(cleanEntry({ id: "parachute", builtin: "parachute", show: "always", confirm: "none" })).toEqual({ id: "parachute", builtin: "parachute", show: "always" });
    expect(confirmsFor("parachute")).toEqual(["hold", "slide"]);
  });

  it("moves an entry to a new place", () => {
    const l = defaultEntries();
    expect(moveEntry(l, 0, 2).map((e) => e.id)).toEqual(["alt", "speed", "pause", "vtolTransition", "loiter", "abortLanding", "parachute", "delivery"]);
    expect(moveEntry(l, 5, 0).map((e) => e.id)).toEqual(["abortLanding", "pause", "alt", "speed", "vtolTransition", "loiter", "parachute", "delivery"]);
    expect(moveEntry(l, 9, 0)).toBe(l);
  });

  it("steps from the current value, never to or below the floor", () => {
    expect(stepTo(50, 10, 1)).toBe(60);
    expect(stepTo(5, -10, 1)).toBeNull();
    expect(stepTo(1.5, -1, 0)).toBe(0.5);
    expect(stepTo(0.4, -0.5, 0)).toBeNull();
  });

  it("asks for a second click on anything that sends at once, unless set otherwise", () => {
    expect(builtinConfirm({ builtin: "pause" })).toBe("click");
    expect(builtinConfirm({ builtin: "abortLanding", confirm: "slide" })).toBe("slide");
    expect(builtinConfirm({ builtin: "speed", press: "step" })).toBe("click");
    // Pickers and previews confirm by themselves.
    expect(builtinConfirm({ builtin: "speed" })).toBe("none");
    expect(builtinConfirm({ builtin: "alt", press: "step", confirm: "slide" })).toBe("none");
    expect(cleanEntry({ id: "p", builtin: "pause", show: "always", confirm: "none" })).toEqual({ id: "p", builtin: "pause", show: "always", confirm: "none" });
    expect(cleanEntry({ id: "p", builtin: "pause", show: "always", confirm: "bogus" as never })).toEqual({ id: "p", builtin: "pause", show: "always" });
    expect(cleanEntry({ id: "a", builtin: "alt", show: "always", confirm: "slide" })).toEqual({ id: "a", builtin: "alt", show: "always" });
    for (const t of ["rtl", "land", "hold", "mission", "takeoff", "speed", "mode"] as const) expect(flightButtonConfirm(t)).toBe("click");
    expect(flightButtonConfirm("camera")).toBeUndefined();
  });
});

describe("extra Flight controls rows", () => {
  it("start empty when they keep their own lists", () => {
    expect(entriesFor({ layouts: {} }, "copter", true)).toEqual([]);
    expect(entriesFor({ layouts: {} }, "copter").length).toBeGreaterThan(0);
  });

  it("keeps the step button while a step that is too big is typed", () => {
    useUnits.getState().reset();
    const at = (b: "alt" | "speed", text: string) => typedStep(b, text);
    // 1640 ft is just within the 500 m a step may be; one digit more isn't.
    useUnits.getState().set({ alt: "ft" });
    expect(at("alt", "1640")).toBeCloseTo(499.87, 2);
    expect(at("alt", "16400")).toBeNull();
    useUnits.getState().reset();
    expect(at("alt", "-25")).toBe(-25);
    for (const text of ["501", "0", "", "-", "x"]) expect(at("alt", text), text).toBeNull();
    // Whatever is typed, the entry stays a step button.
    for (const text of ["5", "50", "500", "5000", "50000"]) {
      const step = typedStep("alt", text) ?? 10;
      expect(cleanEntry({ id: "alt", builtin: "alt", show: "always", press: "step", step })?.press, text).toBe("step");
    }
  });
});
