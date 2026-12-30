import { describe, expect, it } from "vitest";
import { answer, askFor, askForSatellite, guarded, useConfirm } from "./safety";

describe("askFor", () => {
  it("always asks before arming, takeoff and mission start", () => {
    expect(askFor({ kind: "arm" }, false)).not.toBeNull();
    expect(askFor({ kind: "takeoff", alt: 10 }, true)).not.toBeNull();
    expect(askFor({ kind: "mission" }, true)).not.toBeNull();
  });

  it("asks before disarming only when armed, as a danger", () => {
    expect(askFor({ kind: "disarm" }, false)).toBeNull();
    expect(askFor({ kind: "disarm" }, true)?.danger).toBe(true);
  });

  it("lets safe modes through while armed, asks for the rest", () => {
    for (const m of ["RTL", "LAND", "LOITER", "BRAKE", "HOLD", "SMART_RTL", "QRTL"]) {
      expect(askFor({ kind: "mode", mode: m }, true)).toBeNull();
    }
    expect(askFor({ kind: "mode", mode: "STABILIZE" }, true)?.key).toBe("modeArmed");
    expect(askFor({ kind: "mode", mode: "ACRO" }, true)).not.toBeNull();
    expect(askFor({ kind: "mode", mode: "STABILIZE" }, false)).toBeNull();
  });

  it("always asks before flight termination", () => {
    expect(askFor({ kind: "mode", mode: "TERMINATION" }, false)?.danger).toBe(true);
  });

  it("asks before dropping the link to an armed vehicle", () => {
    expect(askFor({ kind: "disconnect" }, false)).toBeNull();
    expect(askFor({ kind: "disconnect" }, true)?.danger).toBe(true);
    expect(askFor({ kind: "switchLink" }, true)?.danger).toBe(true);
  });

  it("asks before taking the heartbeat off the link of an armed vehicle", () => {
    expect(askFor({ kind: "satelliteLink" }, false)).toBeNull();
    expect(askFor({ kind: "satelliteLink" }, true)).toEqual({ key: "satelliteLinkArmed", danger: true });
    // Marking a link is not a command that goes over the satellite link.
    expect(askForSatellite({ kind: "satelliteLink" }, true)?.satellite).toBeUndefined();
  });

  it("asks before an armed vehicle stops hearing our heartbeat", () => {
    expect(askFor({ kind: "ownHeartbeat" }, false)).toBeNull();
    expect(askFor({ kind: "ownHeartbeat" }, true)).toEqual({ key: "ownHeartbeatArmed", danger: true });
    expect(askForSatellite({ kind: "ownHeartbeat" }, true)?.satellite).toBeUndefined();
  });

  it("asks before the app closes on an armed vehicle", () => {
    expect(askFor({ kind: "quit" }, false)).toBeNull();
    expect(askFor({ kind: "quit" }, true)).toEqual({ key: "quitArmed", danger: true });
    // Nothing is sent, so a satellite link adds no note, and view only doesn't stop it.
    expect(askForSatellite({ kind: "quit" }, true)?.satellite).toBeUndefined();
  });

  it("asks before writing a parameter file to an armed vehicle", () => {
    expect(askFor({ kind: "params", count: 5 }, false)).toBeNull();
    expect(askFor({ kind: "params", count: 5 }, true)).toMatchObject({ key: "paramsArmed", danger: true });
  });
});

describe("change speed", () => {
  it("goes at once, but asks about a big jump up while armed", () => {
    expect(askFor({ kind: "speed", to: 8, now: 6 }, true)).toBeNull();
    expect(askFor({ kind: "speed", to: 3, now: 15 }, true)).toBeNull();
    expect(askFor({ kind: "speed", to: 25, now: 5 }, true)?.key).toBe("speedJump");
    expect(askFor({ kind: "depth", to: 3.5, now: 3 }, true)).toBeNull();
    expect(askFor({ kind: "depth", to: 8, now: 3 }, true)?.key).toBe("depthJump");
    expect(askFor({ kind: "depth", to: 8, now: 3 }, false)).toBeNull();
    expect(askFor({ kind: "speed", to: 25, now: 5 }, false)).toBeNull();
    expect(askFor({ kind: "speed", to: 25, now: null }, true)).toBeNull();
  });
});

describe("guarded", () => {
  it("sends only after confirmation", async () => {
    let sent = 0;
    const p = guarded({ kind: "arm" }, false, () => sent++);
    expect(useConfirm.getState().pending?.key).toBe("arm");
    expect(sent).toBe(0);
    answer(true);
    expect(await p).toBe(true);
    expect(sent).toBe(1);
  });

  it("does not send when cancelled", async () => {
    let sent = 0;
    const p = guarded({ kind: "mode", mode: "ACRO" }, true, () => sent++);
    answer(false);
    expect(await p).toBe(false);
    expect(sent).toBe(0);
  });

  it("sends right away when nothing needs asking", async () => {
    let sent = 0;
    expect(await guarded({ kind: "mode", mode: "RTL" }, true, () => sent++)).toBe(true);
    expect(sent).toBe(1);
    expect(useConfirm.getState().pending).toBeNull();
  });
});

describe("over a satellite link", () => {
  it("confirms every command and says the answer is slow", () => {
    expect(askForSatellite({ kind: "rtl" }, true)).toEqual({ key: "satellite", danger: false, satellite: true });
    expect(askForSatellite({ kind: "mode", mode: "AUTO" }, true)).toMatchObject({ key: "modeArmed", satellite: true });
    expect(askForSatellite({ kind: "disarm" }, true)).toMatchObject({ key: "disarm", danger: true, satellite: true });
  });

  it("leaves link changes as they are", () => {
    expect(askForSatellite({ kind: "disconnect" }, false)).toBeNull();
    expect(askForSatellite({ kind: "switchLink" }, true)).toMatchObject({ key: "switchLinkArmed" });
    expect(askForSatellite({ kind: "switchLink" }, true)?.satellite).toBeUndefined();
  });
});

describe("view only", () => {
  it("refuses every command but still lets the operator leave the link", async () => {
    const { useApp } = await import("./store");
    const { guard } = await import("./safety");
    useApp.getState().setSettings({ viewOnly: true });
    try {
      let sent = 0;
      const send = () => void sent++;
      expect(await guarded({ kind: "rtl" }, false, send)).toBe(false);
      expect(await guard({ kind: "mode", mode: "LOITER" }, send)).toBe(false);
      expect(await guarded({ kind: "params", count: 3 }, false, send)).toBe(false);
      expect(sent).toBe(0);
      expect(useApp.getState().toasts.at(-1)?.kind).toBe("warn");
      expect(await guarded({ kind: "disconnect" }, false, send)).toBe(true);
      expect(sent).toBe(1);
    } finally {
      useApp.getState().setSettings({ viewOnly: false });
    }
  });
});

describe("takeoff question", () => {
  it("names the height in the user's altitude unit", async () => {
    const { useUnits, UNIT_PRESETS } = await import("./units");
    useUnits.setState(UNIT_PRESETS.imperial);
    try {
      expect(askFor({ kind: "takeoff", alt: 30 }, false)?.vars).toEqual({ alt: "98 ft" });
    } finally {
      useUnits.setState(UNIT_PRESETS.metric);
    }
    expect(askFor({ kind: "takeoff", alt: 30 }, false)?.vars).toEqual({ alt: "30 m" });
  });
});
