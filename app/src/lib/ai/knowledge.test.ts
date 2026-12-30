import { describe, expect, it } from "vitest";
import { FEATURES } from "./knowledge";
import { SETUP_PAGES } from "../setupPages";
import { TOOLS_PAGES } from "../tools";
import type { Telemetry } from "../core";
import { useApp, type DrawerId } from "../store";
import { snapshot } from "./context";
import { MODE_INFO, matchModes, modeRows } from "./modes";

const DRAWERS = ["link", "sim", "vehicle", "outputs", "preflight", "safety", "alerts", "video", "map", "status", "share", "assistant", "logs", "app", "help"] satisfies DrawerId[];

describe("the assistant's app knowledge", () => {
  it("has every Setup page, Tools page and drawer, with a way to open it", () => {
    const opens = FEATURES.map((f) => f.open).filter(Boolean) as Record<string, unknown>[];
    for (const p of SETUP_PAGES) expect(opens.some((o) => o.view === "setup" && o.page === p), `Setup ${p}`).toBe(true);
    for (const p of TOOLS_PAGES.filter((x) => x !== "review")) expect(opens.some((o) => o.view === "tools" && o.page === p), `Tools ${p}`).toBe(true);
    for (const d of DRAWERS) expect(opens.some((o) => o.drawer === d), `drawer ${d}`).toBe(true);
  });

  it("has unique ids and says where and how for each", () => {
    expect(new Set(FEATURES.map((f) => f.id)).size).toBe(FEATURES.length);
    for (const f of FEATURES) {
      expect(f.where.length, f.id).toBeGreaterThan(3);
      expect(f.how.length, f.id).toBeGreaterThan(10);
    }
  });

  it("names no customer brands", () => {
    expect(JSON.stringify(FEATURES)).not.toMatch(/\bFHI\b/i);
  });
});

describe("mode matching", () => {
  const px4 = modeRows(["MANUAL", "ALTCTL", "POSCTL", "MISSION", "HOLD", "RTL", "LAND", "STABILIZED"].map((name) => ({ name, label: name })), false);
  it("matches names and labels exactly", () => {
    expect(matchModes("posctl", px4).exact?.name).toBe("POSCTL");
    expect(matchModes("Return to launch", modeRows([{ name: "RTL", label: "Return to launch" }], false)).exact?.name).toBe("RTL");
  });
  it("maps everyday words to the vehicle's own modes", () => {
    expect(matchModes("cruise mode", px4).likely[0].name).toBe("POSCTL");
    expect(matchModes("position hold", px4).likely[0].name).toBe("POSCTL");
    expect(matchModes("come back home", px4).likely[0].name).toBe("RTL");
    expect(matchModes("altitude hold", px4).likely[0].name).toBe("ALTCTL");
  });
  it("gives ACFLY mode-switch values", () => {
    const rows = modeRows([{ name: "POSCTL", label: "Position" }, { name: "MISSION", label: "Mission" }], true);
    expect(rows.map((r) => r.acflySwitchValue)).toEqual([2, 22]);
  });
  it("knows a sub's modes by the names the app shows", () => {
    const names = ["STABILIZE", "ACRO", "ALT_HOLD", "AUTO", "GUIDED", "CIRCLE", "SURFACE", "POSHOLD", "MANUAL", "MOTOR_DETECT", "SURFTRAK"];
    const before = useApp.getState();
    useApp.setState({ t: { sysid: 1, compid: 1, firmware: "ardupilot", class: "sub" } as Telemetry, modes: names.map((name, i) => ({ name, custom_mode: i, settable: true })) as typeof before.modes });
    const { modes } = snapshot({ params: false, telemetry: false, messages: false, mission: false, settings: false, logs: false });
    useApp.setState({ t: before.t, modes: before.modes });
    const rows = modeRows(modes, false, "sub");
    expect(matchModes("depth hold", rows).exact?.name).toBe("ALT_HOLD");
    expect(matchModes("hold the distance to the bottom", rows).likely.map((r) => r.name)).toContain("SURFTRAK");
    expect(matchModes("go up to the surface", rows).likely[0].name).toBe("SURFACE");
    expect(rows.filter((r) => !r.what)).toEqual([]);
    expect(rows.find((r) => r.name === "ALT_HOLD")?.what).not.toMatch(/altitude|wind/);
  });
  it("describes the common modes", () => {
    for (const n of ["LOITER", "POSCTL", "CRUISE", "RTL", "AUTO", "MISSION", "ALT_HOLD", "ALTCTL"]) expect(MODE_INFO[n], n).toBeTruthy();
  });
});
