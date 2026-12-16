import { describe, expect, it } from "vitest";
import { handoverNote, type JoyStatus } from "./joystick";
import { useApp } from "./store";

const base: JoyStatus = { enabled: true, device: "pad", device_name: "Pad", connected: true, output: "rc_override", focus_paused: false, stopped: null, error: null, vehicle: 1, waiting: null };
const st = (o: Partial<JoyStatus>): JoyStatus => ({ ...base, ...o });

describe("joystick following the active vehicle", () => {
  useApp.getState().setSettings({ vehicleMeta: { 1: { name: "DF3" }, 2: { name: "Plane 2" } } });
  const disarmed = () => false;
  const armed = () => true;

  it("says nothing when nothing changed or it is off", () => {
    expect(handoverNote(base, base, disarmed)).toBeNull();
    expect(handoverNote(st({ enabled: false }), st({ vehicle: 2 }), disarmed)).toBeNull();
    expect(handoverNote(base, st({ enabled: false, vehicle: null }), disarmed)).toBeNull();
  });

  it("names the vehicle it moved to", () => {
    expect(handoverNote(base, st({ vehicle: 2 }), disarmed)).toEqual({ tone: "ok", text: "Joystick now drives Plane 2" });
  });

  it("warns while it waits, and says why", () => {
    const n = handoverNote(base, st({ vehicle: 2, waiting: { code: "armed_needs_confirm" } }), disarmed);
    expect(n?.tone).toBe("warn");
    expect(n?.text).toBe("Joystick moved to Plane 2: Plane 2 is armed. Slide to take control");
    // Then starts driving it.
    expect(handoverNote(st({ vehicle: 2, waiting: { code: "sticks_off" } }), st({ vehicle: 2 }), disarmed)).toEqual({ tone: "ok", text: "Joystick now drives Plane 2" });
  });

  it("warns that an armed vehicle it left is back on its transmitter", () => {
    const n = handoverNote(base, st({ vehicle: 2 }), armed);
    expect(n?.tone).toBe("warn");
    expect(n?.text).toContain("DF3 is back on its RC transmitter.");
    // Never drove it (was still waiting): nothing to hand back.
    expect(handoverNote(st({ waiting: { code: "sticks_off" } }), st({ vehicle: 2 }), armed)?.text).not.toContain("DF3");
  });
});
