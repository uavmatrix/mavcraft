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
import { addToFly, openPage, putInPlan, useApplied } from "./apply";
import { claimPanelRequest, panelRequestDone, usePanelRequest } from "../panelRequest";
import { systemPrompt } from "./prompt";
import { snapshot } from "./context";
import { searchFeatures } from "./knowledge";
import { ACFLY_DOCS } from "./acflyDocs";
import { runTool, type AiContext, type Proposal } from "./tools";
import { settingRows } from "./settingStores";
import type { PlanContext } from "./missionPlan";
import { PLAN_VEHICLES, SURVEY_DEFAULTS } from "../survey";
import { DEFAULT_MODEL } from "../missionStats";
import { useApp } from "../store";
import { useTools } from "../tools";
import { placeSurvey, useSurvey, useSurveyPrefs } from "../surveyState";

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
    vehicle: { id: "udp:14550#1:1", name: "Copter 1", sysid: 1, firmware: "px4", flavor: "acfly", class: "copter", armed: false, mode: "POSCTL", release: null, board: null },
    params: {
      Sf_RtSpeed: { name: "Sf_RtSpeed", value: 300, ptype: 9, index: 0 },
      MFunc_Bt1AF1: { name: "MFunc_Bt1AF1", value: 1, ptype: 1, index: 1 },
      Sf_Mystery: { name: "Sf_Mystery", value: 2, ptype: 9, index: 2 },
    },
    defaults: {},
    docs: ACFLY_DOCS,
    messages: [],
    vehicles: [],
    vehicleLinks: {},
    telemetry: null,
    appSettings: settingRows(),
    settingsIndex: [{ drawer: "map", label: "Dark map" }],
    modes: ACFLY_MODES,
    plan: plan(),
    panels: [],
    share: { params: true, settings: true, messages: true, telemetry: false, mission: true, logs: true },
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
    const p = systemPrompt();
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
    // The survey card had other settings on from last time: it must describe the survey now in the plan, or it
    // says "Follow terrain" over rows that all fly at one height.
    useSurveyPrefs.getState().set({ terrainFollow: true, split: true, pattern: "spiral" });
    expect(putInPlan(p)).toBe("ok");
    const s = useApp.getState();
    expect(s.mission).toEqual(p.draft.items);
    expect(useSurvey.getState().block).toEqual(p.draft.survey!.block);
    expect(useSurveyPrefs.getState()).toMatchObject({ terrainFollow: false, split: false, alt: 60 });
    expect(placeSurvey(s.mission, useSurvey.getState().shape!, useSurveyPrefs.getState(), acfly().plan!.for!, useSurvey.getState().block, []).mission).toEqual(s.mission);
    expect(putInPlan(p)).toBe("done");
    expect(s.view).toBe("plan");
    expect(s.missionDirty).toBe(true);
    expect(s.mission.filter((it) => it.command === 16 && it.seq > 0).every((it) => it.z === 60)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("isn't put into the plan of another kind of vehicle picked since, with none connected", () => {
    useApp.setState({ t: null, vehicleSeen: false, mission: [] } as never);
    const copter = PLAN_VEHICLES.find((v) => v.id === "ap-copter")!.v;
    const p = runTool("propose_mission", { center: "home", survey: { kind: "grid", size_m: 150 }, why: "" }, acfly({ vehicle: null, plan: plan({ for: copter }) })).proposal as Extract<Proposal, { kind: "mission" }>;
    useSurveyPrefs.getState().set({ planFor: "ap-plane" });
    expect(putInPlan(p)).toBe("otherVehicle");
    useSurveyPrefs.getState().set({ planFor: "ap-copter" });
    expect(putInPlan(p)).toBe("ok");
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
    const share = { params: true, settings: true, messages: true, telemetry: false, mission: false, logs: false };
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

/** An ArduPilot copter with an unused output 10 (a release servo), on UDP. */
function copter(over: Partial<AiContext> = {}): AiContext {
  return acfly({
    vehicle: { id: "udp:14550#1:1", name: "Copter 1", sysid: 1, firmware: "ardupilot", class: "copter", armed: false, mode: "LOITER", release: "Copter-4.6", board: null },
    params: {
      SERVO10_FUNCTION: { name: "SERVO10_FUNCTION", value: 0, ptype: 4, index: 0 },
      SERVO1_FUNCTION: { name: "SERVO1_FUNCTION", value: 33, ptype: 4, index: 1 },
      SERVO11_FUNCTION: { name: "SERVO11_FUNCTION", value: 6, ptype: 4, index: 2 },
    },
    docs: {},
    modes: ["STABILIZE", "LOITER", "RTL", "LAND", "AUTO"].map((name) => ({ name, label: name })),
    plan: plan({ for: { firmware: "ardupilot", family: "multirotor", vtol: false } }),
    ...over,
  });
}

const DROP_Q = "i need to set up a button in flight map that will drop a load at a specific point, use channel 10";

describe(`eval: '${DROP_Q}'`, () => {
  beforeEach(() => {
    usePanelRequest.setState({ request: null, edit: null, added: [] });
    useApplied.setState({ done: [] });
  });

  it("prepares a Drop load button on servo 10 for the Fly view and a mission that drops at a waypoint; adding the button sends nothing", async () => {
    const m = scripted([
      [
        { name: "find_settings", input: { query: "control panel button servo drop load" } },
        { name: "find_params", input: { query: "SERVO10_" } },
      ],
      [{ name: "propose_button", input: { label: "Drop load", action: { type: "servo", channel: 10, pwm: 1900 }, toggle_back: { pwm: 1100, label: "Reload" }, panel_title: "Payload", why: "Releases the load on servo 10" } }],
      [{ name: "plan_context", input: {} }],
      [{ name: "propose_mission", input: { center: "map", offsets: [{ north_m: 0, east_m: 0, hold_s: 3, servo: { channel: 10, pwm: 1900 } }], why: "Drops the load on arrival at the point" } }],
    ]);
    const r = await converse("anthropic", "m", "", [], DROP_Q, () => copter(), m.send, meta);
    const [found, , button] = m.results as [{ features: { id: string; where: string; how: string }[] }, unknown, { note: string; button: { confirm: string; does: string[] }; panel: string }];
    // The search finds the Control panel, with how to add one and that the assistant can prepare a button.
    expect(found.features.map((f) => f.id)).toContain("fly.actionButtons");
    expect(found.features.find((f) => f.id === "fly.actionButtons")!.where).toBe("Fly view › Gadget › Control panel");
    // The model is told the truth: nothing added until the user presses the card's button.
    expect(button.note).toMatch(/Nothing is added yet/);
    expect(button.note).toMatch(/never that you added it/);
    expect(button.button).toMatchObject({ label: "Drop load", confirm: "hold", does: ["Servo 10 (Disabled) → 1900 µs", "Next press: Servo 10 (Disabled) → 1100 µs (Reload)"] });
    expect(button.panel).toBe('new panel "Payload"');

    const [bp, mp] = r.proposals as [Extract<Proposal, { kind: "button" }>, Extract<Proposal, { kind: "mission" }>];
    expect(bp).toMatchObject({ kind: "button", vehicle: "udp:14550#1:1", title: "Payload", warnings: [] });
    expect(bp.button).toMatchObject({ label: "Drop load", action: { type: "servo", channel: 10, pwm: 1900 }, toggle: { action: { type: "servo", channel: 10, pwm: 1100 }, label: "Reload" }, confirm: "hold" });

    // "At a specific point": the drop waypoint holds 3 s; DO_SET_SERVO 10 → 1900 follows a repeat of that
    // point, because ArduPilot runs DO rows as soon as the NAV row before them starts. So the servo moves
    // only after arrival and the hold, never on the way there.
    expect(mp.kind).toBe("mission");
    const cmds = mp.draft.items.map((it) => it.command);
    expect(cmds).toEqual([16, 22, 16, 16, 183, 20]);
    const [, , drop, again, servo] = mp.draft.items;
    expect(drop.param1).toBe(3);
    expect(again).toMatchObject({ command: 16, x: drop.x, y: drop.y, z: drop.z, param1: 0 });
    expect(servo).toMatchObject({ command: 183, frame: 2, param1: 10, param2: 1900 });
    expect(mp.draft.summary.servo).toEqual([{ channel: 10, pwm: 1900, after_wp: 2 }]);
    expect(mp.draft.warnings).not.toContain("servoInUse");
    expect(mp.draft.warnings).toContain("dropDelay");
    expect(calls).toEqual([]);

    // Add to Fly view: only for the vehicle it was checked against.
    expect(addToFly(bp)).toBe("otherVehicle");
    expect(usePanelRequest.getState().request).toBeNull();
    useApp.setState({ t: { sysid: 1, compid: 1 } as never, linkUrl: "udp:14550", view: "plan" } as never);
    // No gadgets on the phone layout: refused, not shown as added.
    expect(addToFly(bp, true)).toBe("phone");
    expect(usePanelRequest.getState().request).toBeNull();
    expect(addToFly(bp)).toBe("ok");
    // The Fly view's gadget layer gets the button (new id) for a new "Payload" panel, and the view switches to Fly.
    const req = usePanelRequest.getState().request!;
    expect(req.title).toBe("Payload");
    expect(req.into).toBeUndefined();
    expect(req.button).toMatchObject({ label: "Drop load", action: { type: "servo", channel: 10, pwm: 1900 } });
    expect(req.button.id).not.toBe(bp.button.id);
    expect(useApp.getState().view).toBe("fly");
    // While it is on its way, a second card waits.
    expect(addToFly(bp)).toBe("busy");
    // The Fly view claims it once (a replayed effect gets nothing) and reports it added; only then is the card done.
    expect(usePanelRequest.getState().added).toEqual([]);
    const claimed = claimPanelRequest()!;
    expect(claimPanelRequest()).toBeNull();
    panelRequestDone(claimed, claimed.button.id);
    expect(usePanelRequest.getState()).toMatchObject({ added: [bp], edit: claimed.button.id });
    // Adding a button sends nothing: it acts only when pressed, with its confirmation.
    expect(calls).toEqual([]);
  });

  it("adds to an open Control panel when asked, and refuses a panel that isn't open", () => {
    const ctx = copter({ panels: [{ id: "g1", title: "Payload", buttons: ["Camera"] }] });
    const r = runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 1900 }, panel: "g1", why: "" }, ctx);
    expect(r.proposal).toMatchObject({ kind: "button", into: { id: "g1", title: "Payload" } });
    expect(runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 1900 }, panel: "Payload", why: "" }, ctx).proposal).toMatchObject({ into: { id: "g1" } });
    expect(runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 1900 }, panel: "nope", why: "" }, ctx).isError).toBe(true);
    // find_settings tells the model which panels are open.
    expect(runTool("find_settings", { query: "buttons" }, ctx).content).toMatchObject({ panels: [{ id: "g1", title: "Payload" }] });
  });

  it("shares panel titles and button labels only with the settings share", () => {
    const g = { id: "g1", kind: "buttons", field: "", x: 0, y: 0, w: 100, h: 60, title: "Payload", buttons: [{ id: "b1", action: { type: "camera" }, label: "Snap" }] };
    useApp.setState((s) => ({ settings: { ...s.settings, gadgets: [g] } }) as never);
    const on = { params: true, settings: true, messages: true, telemetry: false, mission: false, logs: false };
    expect(snapshot(on).panels).toEqual([{ id: "g1", title: "Payload", buttons: ["Snap"] }]);
    expect(snapshot({ ...on, settings: false }).panels).toEqual([]);
    useApp.setState((s) => ({ settings: { ...s.settings, gadgets: [] } }) as never);
  });

  it("never puts a button on a motor output, flags an output used by another function, and refuses servos on PX4/ACFLY", () => {
    const motor = runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 1, pwm: 1900 }, why: "" }, copter());
    expect(motor.isError).toBe(true);
    expect((motor.content as { error: string }).error).toMatch(/drives that output for flight/);
    const inUse = runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 11, pwm: 1900 }, why: "" }, copter());
    expect(inUse.proposal).toMatchObject({ warnings: ["servoInUse"] });
    expect((inUse.content as { hints: string[] }).hints[0]).toMatch(/propose_param_change SERVO11_FUNCTION 0/);
    const ac = runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 1900 }, why: "" }, acfly());
    expect(ac.isError).toBe(true);
    expect((ac.content as { error: string }).error).toMatch(/ArduPilot only; this vehicle is ACFLY/);
    // Missions: the same output checks.
    expect(runTool("propose_mission", { offsets: [{ north_m: 0, east_m: 0, servo: { channel: 1, pwm: 1900 } }], why: "" }, copter()).isError).toBe(true);
    const busy = runTool("propose_mission", { offsets: [{ north_m: 0, east_m: 0, servo: { channel: 11, pwm: 1900 } }], why: "" }, copter());
    expect((busy.proposal as Extract<Proposal, { kind: "mission" }>).draft.warnings).toContain("servoInUse");
    expect((busy.content as { hints: string[] }).hints[0]).toMatch(/SERVO11_FUNCTION 0/);
    // Missions: DO_SET_SERVO only for ArduPilot, with a valid channel and PWM.
    expect(runTool("propose_mission", { offsets: [{ north_m: 0, east_m: 0, servo: { channel: 10, pwm: 1900 } }], why: "" }, acfly()).isError).toBe(true);
    expect(runTool("propose_mission", { offsets: [{ north_m: 0, east_m: 0, servo: { channel: 20, pwm: 1900 } }], why: "" }, copter()).isError).toBe(true);
    expect(runTool("propose_mission", { offsets: [{ north_m: 0, east_m: 0, servo: { channel: 10, pwm: 5000 } }], why: "" }, copter()).isError).toBe(true);
  });

  it("checks modes, values and the confirmation floor", () => {
    expect(runTool("propose_button", { label: "Cruise", action: { type: "mode", mode: "CRUISE" }, why: "" }, copter()).isError).toBe(true);
    expect(runTool("propose_button", { label: "Loiter", action: { type: "mode", mode: "loiter" }, why: "" }, copter()).proposal).toMatchObject({ button: { action: { type: "mode", mode: "LOITER" } } });
    expect(runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 9000 }, why: "" }, copter()).isError).toBe(true);
    expect(runTool("propose_button", { label: "", action: { type: "rtl" }, why: "" }, copter()).isError).toBe(true);
    // An output button asks for at least a press-and-hold, whatever the model asked for, unless a slide.
    for (const confirm of ["none", "click", "hold"]) expect(runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 1900 }, confirm, why: "" }, copter()).proposal).toMatchObject({ button: { confirm: "hold" } });
    // Never shown below what the action always needs: Start mission needs a second click.
    expect(runTool("propose_button", { label: "Go", action: { type: "mission" }, confirm: "none", why: "" }, copter()).proposal).toMatchObject({ button: { confirm: "click" } });
    expect(runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 1900 }, confirm: "slide", why: "" }, copter()).proposal).toMatchObject({ button: { confirm: "slide" } });
    // Without a vehicle it still prepares the button, and says it binds to the vehicle connected later.
    expect(runTool("propose_button", { label: "Drop", action: { type: "servo", channel: 10, pwm: 1900 }, why: "" }, copter({ vehicle: null })).proposal).toMatchObject({ vehicle: null, warnings: ["noVehicle"] });
  });

  it("tells the model to word answers truthfully, and open_page says it only opens", () => {
    const p = systemPrompt();
    expect(p).toMatch(/never say you added, created, set up or changed anything/);
    expect(p).toMatch(/propose_button/);
    expect(p).toMatch(/'Channel 10' means servo output 10/);
    expect((runTool("open_page", { id: "fly.actionButtons" }, copter()).content as { note: string }).note).toMatch(/Nothing was added or changed/);
  });
});
