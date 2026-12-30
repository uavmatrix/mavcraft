import { describe, expect, it } from "vitest";
import { FEATURES } from "./knowledge";
import { SETUP_PAGES } from "../setupPages";
import { TOOLS_PAGES } from "../tools";
import type { Telemetry } from "../core";
import { useApp, type DrawerId } from "../store";
import { snapshot } from "./context";
import en from "../../locales/en.json";
import { APP_TABS, FLIGHT_TABS } from "../../components/Drawers";
import { TOPICS } from "./troubleshoot";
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

  const groups = Object.values(en.setup.groups).map((g) => g.replace(/ \(.*/, ""));
  const pages = { Setup: Object.values(en.setup.pages), Tools: Object.values(en.tools.pages) };
  // The name, then the end of the text, punctuation or a bracket: "Compass motor" is not the Compass page.
  const names = (text: string, labels: string[]) => labels.some((l) => text.startsWith(l) && /^($|[^\w\s/]| \()/.test(text.slice(l.length)));
  /** The "Setup > Group > Page", "Setup > Page" and "Tools > Page" paths in a text that the app doesn't have. */
  const wrongPaths = (text: string) =>
    [...text.matchAll(/(Setup|Tools) [>›] [^"]{0,60}/g)]
      .map(([path]) => path)
      .filter((path) => {
        const [view, first, second] = path.split(/ [>›] /);
        const inGroup = second !== undefined && view === "Setup" && groups.includes(first);
        return !names(inGroup ? second : first, pages[view as "Setup" | "Tools"]);
      });

  it("names Setup and Tools pages as the app does, where the app has them", () => {
    expect(wrongPaths("(Setup > Compass motor interference)")).toHaveLength(1);
    expect(wrongPaths("Setup > SiK radio")).toHaveLength(1);
    expect(wrongPaths("Setup › Sensors › Compass/motor, Setup > Radio: bars, Tools › Logs (also the drawer)")).toEqual([]);
    expect(wrongPaths(JSON.stringify([FEATURES, TOPICS]))).toEqual([]);
  });

  it("names rail tabs that the rail has", () => {
    const label = (id: DrawerId) => en.drawer[id as keyof typeof en.drawer];
    const wrong = FEATURES.map((f) => f.where).filter((where) => {
      const [rail, name] = where.split(" › ");
      const tabs = rail === "Right rail" ? FLIGHT_TABS : rail === "Left rail" ? APP_TABS : null;
      return tabs && !tabs.some((t) => label(t.id) === name);
    });
    expect(wrong).toEqual([]);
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
