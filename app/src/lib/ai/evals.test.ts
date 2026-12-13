// Real questions users asked the assistant, played through the whole loop
// with a scripted model: the tools must hand the model what a good answer
// needs (the right page, the vehicle's own modes, a checked mission), the
// cards must do what they say, and nothing may reach the vehicle. A model
// can still word things badly, but it can no longer be told that a feature
// doesn't exist or be left guessing mode names.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
vi.mock("../core", async (orig) => {
  const real = await orig<typeof import("../core")>();
  const spy = new Proxy({} as Record<string, unknown>, {
    get: (_t, k: string) => (...a: unknown[]) => {
      calls.push(`core.${k}(${JSON.stringify(a)})`);
      return Promise.resolve(null);
    },
  });
  return { ...real, core: spy, inTauri: false };
});

import { converse } from "./agent";
import { openPage, putInPlan } from "./apply";
import { systemPrompt } from "./prompt";
import { searchFeatures } from "./knowledge";
import { ACFLY_DOCS } from "./acflyDocs";
import { runTool, type AiContext, type Proposal } from "./tools";
import { settingRows } from "./settingStores";
import type { PlanContext } from "./missionPlan";
import { SURVEY_DEFAULTS } from "../survey";
import { DEFAULT_MODEL } from "../missionStats";
import { useApp } from "../store";
import { useTools } from "../tools";
import { useSurvey } from "../surveyState";

/** The modes the core gives an ACFLY board (autopilot.rs), as the app labels them. */
const ACFLY_MODES = ["MANUAL", "STABILIZED", "RATTITUDE", "ALTCTL", "POSCTL", "POSCTL_AVOID", "HEADLESS", "HEADLESS_AVOID", "CIRCLE", "HOLD", "MISSION", "RTL", "LAND", "OFFBOARD", "STRIKE"].map((name) => ({
  name,
  label: { ALTCTL: "Altitude", POSCTL: "Position", HOLD: "Hold", MISSION: "Mission", RTL: "Return" }[name] ?? name,
}));
const PLANE_MODES = ["MANUAL", "CIRCLE", "STABILIZE", "FBWA", "FBWB", "CRUISE", "AUTO", "RTL", "LOITER", "TAKEOFF", "GUIDED", "QLOITER"].map((name) => ({ name, label: name }));

const HOME = { lat: 59.91, lon: 10.75 };

function plan(over: Partial<PlanContext> = {}): PlanContext {
  return {
    mission: [],
    home: HOME,
    vehicle: null,
    map: { center: { lat: 59.912, lon: 10.752 }, size: 600 },
    for: { firmware: "px4", family: "multirotor", vtol: false },
    defaultAlt: 30,
    survey: { ...SURVEY_DEFAULTS },
    speeds: { ...DEFAULT_MODEL },
    ...over,
  };
}

/** Bernt's DF3: an ACFLY board, connected over UDP. */
function acfly(over: Partial<AiContext> = {}): AiContext {
  return {
    vehicle: { id: "udp:14550#1:1", sysid: 1, firmware: "px4", flavor: "acfly", class: "copter", armed: false, mode: "POSCTL", release: null, board: null },
    params: {
      Sf_RtSpeed: { name: "Sf_RtSpeed", value: 300, ptype: 9, index: 0 },
      MFunc_Bt1AF1: { name: "MFunc_Bt1AF1", value: 1, ptype: 1, index: 1 },
      Sf_Mystery: { name: "Sf_Mystery", value: 2, ptype: 9, index: 2 },
    },
    defaults: {},
    docs: ACFLY_DOCS,
    messages: [],
    telemetry: null,
    appSettings: settingRows(),
    settingsIndex: [{ drawer: "map", label: "Dark map" }],
    modes: ACFLY_MODES,
    plan: plan(),
    share: { params: true, settings: true, messages: true, telemetry: false, mission: true },
    ...over,
  };
}

/** A scripted Anthropic model: plays its tool rounds, then answers. */
function scripted(rounds: { name: string; input: Record<string, unknown> }[][]) {
  let i = 0;
  const results: unknown[] = [];
  const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
    const msgs = (body as { messages: { role: string; content: unknown }[] }).messages;
    const last = msgs[msgs.length - 1];
    if (Array.isArray(last.content)) for (const c of last.content as { type: string; content: string }[]) if (c.type === "tool_result") results.push(JSON.parse(c.content));
    const round = rounds[i++];
    if (!round) return { content: [{ type: "text", text: "Here is how." }], stop_reason: "end_turn" };
    return { content: round.map((c, n) => ({ type: "tool_use", id: `t${i}_${n}`, name: c.name, input: c.input })), stop_reason: "tool_use" };
  });
  return { send, results };
}

const meta = { language: "en", view: "fly" };

beforeEach(() => {
  calls.length = 0;
  useApp.setState({ mission: [], missionDirty: false, view: "fly", setupPage: "frame", drawer: null, appDrawer: null, t: null });
});

describe("eval: 'how can i set button on joystick to trigger cruise mode?' on an ACFLY drone", () => {
  it("finds Setup › Joystick, explains no Cruise mode exists and offers the closest, and opens the page", async () => {
    const m = scripted([
      [
        { name: "find_settings", input: { query: "joystick button trigger flight mode" } },
        { name: "vehicle_modes", input: { query: "cruise mode" } },
      ],
      [{ name: "open_page", input: { id: "setup.joystick" } }],
    ]);
    const r = await converse("anthropic", "m", "", [], "how can i set button on joystick to trigger cruise mode?", () => acfly(), m.send, meta);
    const [found, modes, opened] = m.results as [
      { features: { id: string; where: string; how: string }[] },
      { exact: string | null; closest: string[]; note: string; modes: { name: string }[]; autopilot: string },
      { where: string },
    ];
    // The page exists, with the path and the Mode action spelled out.
    expect(found.features[0].id).toBe("setup.joystick");
    expect(found.features[0].where).toBe("Setup › Radio › Joystick");
    expect(found.features[0].how).toMatch(/Action: Mode/);
    expect(found.features[0].how).toMatch(/Start sending/);
    // ACFLY has no Cruise: say so, and offer its position-holding modes.
    expect(modes.autopilot).toMatch(/ACFLY/);
    expect(modes.exact).toBeNull();
    expect(modes.note).toMatch(/no mode called "cruise/);
    expect(modes.closest[0]).toBe("POSCTL");
    expect(modes.modes.map((x) => x.name)).toContain("HEADLESS");
    // A button to the page.
    expect(r.proposals).toEqual([{ kind: "page", target: { view: "setup", page: "joystick" }, title: expect.any(String), where: "Setup › Radio › Joystick" }]);
    expect(opened.where).toBe("Setup › Radio › Joystick");
    expect(calls).toEqual([]);

    // The button opens it, and sends nothing.
    expect(openPage(r.proposals[0] as Extract<Proposal, { kind: "page" }>)).toBe(true);
    expect(useApp.getState()).toMatchObject({ view: "setup", setupPage: "joystick" });
    expect(calls).toEqual([]);
  });

  it("tells the model to search before saying a feature is missing, and to check modes", () => {
    const p = systemPrompt(acfly(), "en", "fly");
    expect(p).toMatch(/Never say MavCraft has no such feature unless find_settings found nothing/);
    expect(p).toMatch(/vehicle_modes/);
    expect(p).toMatch(/ACFLY/);
    expect(p).toMatch(/cannot send anything to the flight controller/);
  });

  it("doesn't call a plane's Loiter a hover", () => {
    const r = runTool("vehicle_modes", {}, acfly({ vehicle: { ...acfly().vehicle!, firmware: "ardupilot", flavor: undefined, class: "plane", mode: "FBWA" }, modes: PLANE_MODES }));
    const loiter = (r.content as { modes: { name: string; what: string }[] }).modes.find((x) => x.name === "LOITER")!;
    expect(loiter.what).toMatch(/Circles/);
  });

  it("knows Cruise on a plane", () => {
    const r = runTool("vehicle_modes", { query: "cruise" }, acfly({ vehicle: { ...acfly().vehicle!, firmware: "ardupilot", flavor: undefined, class: "plane", mode: "FBWA" }, modes: PLANE_MODES }));
    expect(r.content).toMatchObject({ exact: "CRUISE" });
  });
});

describe("eval: questions that must land on the right page", () => {
  const cases: [string, string][] = [
    ["how can i set button on joystick to trigger cruise mode?", "setup.joystick"],
    ["map a gamepad button to RTL", "setup.joystick"],
    ["how do I set up the flight mode switch on my transmitter", "setup.modes"],
    ["where do I calibrate the compass", "setup.compass"],
    ["calibrate accelerometer", "setup.accel"],
    ["how do I download the logs from the drone", "tools.logs"],
    ["update the firmware on my flight controller", "tools.firmware"],
    ["add a gauge for servo3 on the map", "fly.gadgets"],
    ["connect to my drone over udp", "drawer.link"],
    ["survey a field for photogrammetry", "plan.survey"],
    ["what happens when RC signal is lost, failsafe", "setup.failsafe"],
    ["set up my sik telemetry radio netid", "tools.radio"],
    ["test the motors", "setup.motors"],
    ["show the on-screen joystick", "fly.vjoy"],
    ["record video from the camera", "drawer.video"],
    ["use offline maps without internet", "plan.offline"],
  ];
  it.each(cases)("%s → %s", (q, id) => {
    const top = searchFeatures(q, "px4", 3).map((f) => f.id);
    expect(top).toContain(id);
  });
});

describe("eval: 'why cant ai create mission points?' → it can now, as unsaved Plan edits", () => {
  it("'survey this field at 60 m' drafts an editable grid on the map centre, checked against airspace", async () => {
    const m = scripted([[{ name: "plan_context", input: {} }], [{ name: "propose_mission", input: { center: "map", survey: { kind: "grid", size_m: 150 }, alt: 60, why: "Grid over the field on the map" } }]]);
    const airspace = vi.fn(async () => ({ conflicts: [], near: [], checked: true }));
    const r = await converse("anthropic", "m", "", [], "survey this field at 60 m", () => acfly(), m.send, { ...meta, checkAirspace: airspace });
    const p = r.proposals[0] as Extract<Proposal, { kind: "mission" }>;
    expect(p.kind).toBe("mission");
    expect(airspace).toHaveBeenCalledOnce();
    const wps = p.draft.items.filter((it) => it.command === 16 && it.seq > 0);
    expect(wps.length).toBeGreaterThanOrEqual(4);
    expect(wps.every((it) => it.z === 60)).toBe(true);
    expect(p.draft.items[0]).toMatchObject({ x: HOME.lat, y: HOME.lon });
    expect(p.draft.items.some((it) => it.command === 22)).toBe(true); // takeoff
    expect(p.draft.items[p.draft.items.length - 1].command).toBe(20); // return
    expect(p.draft.summary.survey?.lanes).toBeGreaterThan(1);
    expect((m.results[1] as { airspace: string }).airspace).toMatch(/clear/);
    expect(calls).toEqual([]);

    // Drafted for the DF3 on udp:14550: not put into another vehicle's plan.
    expect(putInPlan(p)).toBe("otherVehicle");
    useApp.setState({ t: { sysid: 1, compid: 1 } as never, linkUrl: "udp:14550" } as never);
    // Not onto a plan that changed since the draft either.
    useApp.setState({ mission: [{ seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 1, y: 1, z: 0 }] });
    expect(putInPlan(p)).toBe("stale");
    useApp.setState({ mission: [] });
    // Put in Plan: unsaved edits in the Plan view, exactly the rows on the card, still editable as a survey. Nothing is sent.
    expect(putInPlan(p)).toBe("ok");
    const s = useApp.getState();
    expect(s.mission).toEqual(p.draft.items);
    expect(useSurvey.getState().block).toEqual(p.draft.survey!.block);
    expect(putInPlan(p)).toBe("done");
    expect(s.view).toBe("plan");
    expect(s.missionDirty).toBe(true);
    expect(s.mission.filter((it) => it.command === 16 && it.seq > 0).every((it) => it.z === 60)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("'add 5 waypoints around the house' puts 5 points on a circle around home, with takeoff and return", () => {
    const r = runTool("propose_mission", { center: "home", circle: { radius_m: 25, count: 5 }, why: "Around the house" }, acfly());
    const d = (r.proposal as Extract<Proposal, { kind: "mission" }>).draft;
    expect(d.items.map((it) => it.command)).toEqual([16, 22, 16, 16, 16, 16, 16, 20]);
    for (const it of d.items.filter((x) => x.command === 16 && x.seq > 0)) {
      const north = (it.x - HOME.lat) * 111195;
      const east = (it.y - HOME.lon) * 111195 * Math.cos((HOME.lat * Math.PI) / 180);
      expect(Math.hypot(north, east)).toBeCloseTo(25, 0);
      expect(it.z).toBe(30);
    }
    expect(r.content).toMatchObject({ added: 7 });
  });

  it("adds to an existing mission before its return, without a second takeoff", () => {
    const mission = [
      { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 },
      { seq: 1, frame: 3, command: 22, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 20 },
      { seq: 2, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 59.911, y: 10.75, z: 20 },
      { seq: 3, frame: 2, command: 20, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 0, z: 0 },
    ];
    const r = runTool("propose_mission", { offsets: [{ north_m: 50, east_m: 0 }, { north_m: 50, east_m: 50 }], why: "" }, acfly({ plan: plan({ mission }) }));
    const d = (r.proposal as Extract<Proposal, { kind: "mission" }>).draft;
    expect(d.items.map((it) => it.command)).toEqual([16, 22, 16, 16, 16, 20]);
    expect(d.items.map((it) => it.seq)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("refuses points far away (a mix-up of degrees and metres) and missing positions", () => {
    expect(runTool("propose_mission", { offsets: [{ north_m: 59.9, east_m: 10.7 }, { north_m: 60000, east_m: 0 }], why: "" }, acfly()).isError).toBe(true);
    expect(runTool("propose_mission", { center: "vehicle", circle: { radius_m: 20, count: 4 }, why: "" }, acfly()).content).toMatchObject({ error: expect.stringMatching(/not shared/) });
    expect(runTool("propose_mission", { why: "" }, acfly()).isError).toBe(true);
    expect(runTool("propose_mission", { center: "home", survey: { kind: "structure" }, why: "" }, acfly({ plan: plan({ for: { firmware: "ardupilot", family: "plane", vtol: false } }) })).isError).toBe(true);
  });

  it("writes heights above home whatever the app's default frame or the survey panel's frame", () => {
    const terrainPanel = plan({ survey: { ...SURVEY_DEFAULTS, frame: 10 } });
    const g = (runTool("propose_mission", { center: "home", survey: { kind: "grid", size_m: 120 }, alt: 60, why: "" }, acfly({ plan: terrainPanel })).proposal as Extract<Proposal, { kind: "mission" }>).draft;
    expect(g.items.filter((it) => it.command === 16 && it.seq > 0).every((it) => it.frame === 3)).toBe(true);
    const w = (runTool("propose_mission", { center: "home", circle: { radius_m: 20, count: 4 }, why: "" }, acfly()).proposal as Extract<Proposal, { kind: "mission" }>).draft;
    expect(w.items.slice(1).every((it) => it.frame === 3 || it.frame === 2)).toBe(true);
  });

  it("checks every height, per point and structure layers too", () => {
    expect(runTool("propose_mission", { center: "home", offsets: [{ north_m: 10, east_m: 0, alt: -100 }], why: "" }, acfly()).isError).toBe(true);
    expect(runTool("propose_mission", { center: "home", offsets: [{ north_m: 10, east_m: 0, alt: 100000 }], why: "" }, acfly()).isError).toBe(true);
    expect(runTool("propose_mission", { center: "home", survey: { kind: "structure", bottom_alt: -20, top_alt: 30 }, why: "" }, acfly()).isError).toBe(true);
    expect(runTool("propose_mission", { center: "home", survey: { kind: "structure", bottom_alt: 5, top_alt: 30, radius_m: 8 }, why: "" }, acfly()).isError).toBeFalsy();
  });

  it("keeps takeoff and return separate, and puts a new takeoff right after home", () => {
    const mission = [
      { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: HOME.lat, y: HOME.lon, z: 0 },
      { seq: 1, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 59.911, y: 10.75, z: 20 },
    ];
    const w = (runTool("propose_mission", { center: "home", offsets: [{ north_m: 30, east_m: 0 }], why: "" }, acfly({ plan: plan({ mission }) })).proposal as Extract<Proposal, { kind: "mission" }>).draft;
    expect(w.items.map((it) => it.command)).toEqual([16, 22, 16, 16, 20]);
    const noRtl = (runTool("propose_mission", { center: "home", survey: { kind: "grid", size_m: 100 }, rtl: false, why: "" }, acfly({ plan: plan({ mission }) })).proposal as Extract<Proposal, { kind: "mission" }>).draft;
    expect(noRtl.items[1].command).toBe(22);
    expect(noRtl.items.some((it) => it.command === 20)).toBe(false);
    const noTk = (runTool("propose_mission", { center: "home", survey: { kind: "grid", size_m: 100 }, takeoff: false, why: "" }, acfly()).proposal as Extract<Proposal, { kind: "mission" }>).draft;
    expect(noTk.items.some((it) => it.command === 22)).toBe(false);
    expect(noTk.items[noTk.items.length - 1].command).toBe(20);
  });

  it("says when the airspace was not checked, never 'clear'", async () => {
    const m = scripted([[{ name: "propose_mission", input: { center: "home", circle: { radius_m: 20, count: 4 }, why: "" } }]]);
    const r = await converse("anthropic", "m", "", [], "q", () => acfly(), m.send, { ...meta, checkAirspace: async () => ({ conflicts: [], near: [], checked: false }) });
    expect((m.results[0] as { airspace: string }).airspace).toMatch(/NOT checked/);
    expect((r.proposals[0] as Extract<Proposal, { kind: "mission" }>).airspace?.checked).toBe(false);
    const m2 = scripted([[{ name: "propose_mission", input: { center: "home", circle: { radius_m: 20, count: 4 }, why: "" } }]]);
    await converse("anthropic", "m", "", [], "q", () => acfly(), m2.send, { ...meta, checkAirspace: async () => Promise.reject(new Error("no data")) });
    expect((m2.results[0] as { airspace: string }).airspace).toMatch(/NOT checked/);
  });

  it("gives the model points on the equator and prime meridian", () => {
    const mission = [
      { seq: 0, frame: 0, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 0, y: 10, z: 0 },
      { seq: 1, frame: 3, command: 16, param1: 0, param2: 0, param3: 0, param4: 0, x: 0.001, y: 0, z: 20 },
    ];
    const c = runTool("plan_context", {}, acfly({ plan: plan({ mission }) })).content as { mission: { lat?: number; lon?: number }[] };
    expect(c.mission[0]).toMatchObject({ lat: 0, lon: 10 });
    expect(c.mission[1]).toMatchObject({ lat: 0.001, lon: 0 });
  });

  it("needs the mission share", () => {
    const share = { params: true, settings: true, messages: true, telemetry: false, mission: false };
    expect(runTool("propose_mission", { center: "home", circle: { radius_m: 20, count: 4 }, why: "" }, acfly({ share, plan: null })).isError).toBe(true);
  });
});

describe("eval: ACFLY parameters", () => {
  it("explains and checks known ACFLY parameters, and won't guess unknown ones", () => {
    expect(runTool("param_details", { name: "Sf_RtSpeed" }, acfly()).content).toMatchObject({ unit: "cm/s", min: 100, max: 2000 });
    expect(runTool("param_details", { name: "MFunc_Bt1AF1" }, acfly()).content).toMatchObject({ valueName: "Altitude hold (ALTCTL)" });
    expect(runTool("propose_param_change", { name: "Sf_RtSpeed", value: 500, why: "" }, acfly()).proposal).toMatchObject({ kind: "param", name: "Sf_RtSpeed", to: 500, unit: "cm/s" });
    expect(runTool("propose_param_change", { name: "Sf_RtSpeed", value: 5000, why: "" }, acfly()).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "MFunc_Bt1AF2", value: 4, why: "" }, acfly({ params: { ...acfly().params, MFunc_Bt1AF2: { name: "MFunc_Bt1AF2", value: 2, ptype: 1, index: 3 } } })).isError).toBe(true);
    expect(runTool("propose_param_change", { name: "Sf_Mystery", value: 3, why: "" }, acfly()).content).toMatchObject({ error: expect.stringMatching(/no documentation/) });
    expect(runTool("find_params", { query: "return" }, acfly()).content).toMatchObject({ params: expect.arrayContaining([expect.objectContaining({ name: "Sf_RtSpeed" })]) });
  });
});

describe("open_page", () => {
  it("opens Tools pages and drawers too", () => {
    const tp = runTool("open_page", { id: "tools.logs" }, acfly()).proposal as Extract<Proposal, { kind: "page" }>;
    openPage(tp);
    expect(useApp.getState().view).toBe("tools");
    expect(useTools.getState().page).toBe("logs");
    const dp = runTool("open_page", { id: "drawer.link" }, acfly()).proposal as Extract<Proposal, { kind: "page" }>;
    openPage(dp);
    expect(useApp.getState().drawer).toBe("link");
    expect(runTool("open_page", { id: "nope" }, acfly()).isError).toBe(true);
    expect(calls).toEqual([]);
  });
});
