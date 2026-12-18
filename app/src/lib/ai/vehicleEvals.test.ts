// "why can't I arm Egeland?" with four UAVcast drones: the assistant must
// know every drone by the name MavCraft shows, see which messages came from
// which drone, say plainly when a drone isn't connected, and only offer to
// show another drone (nothing reaches a vehicle). Played through the whole
// loop with a scripted model, from the app's real stores (context.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { snapshot } from "./context";
import { contextNote, systemPrompt } from "./prompt";
import { runTool } from "./tools";
import { setFleetDirectory, setVehicleShower, showVehicle, type Directory, type DirectoryVehicle } from "../fleetDirectory";
import { useApp } from "../store";
import type { StatusText, Telemetry } from "../core";

const veh = (sysid: number, name: string, over: Partial<DirectoryVehicle> = {}): DirectoryVehicle => ({
  sysid,
  compid: 1,
  name,
  aliases: [],
  link: `uavlink:${sysid}`,
  linkLabel: `UAVcast · ${name}`,
  active: false,
  health: "ok",
  ageMs: 200,
  firmware: "ardupilot",
  class: "copter",
  armed: false,
  airborne: false,
  mode: "STABILIZE",
  sim: false,
  highLatency: false,
  batteryRemaining: 90,
  gpsFix: 3,
  gpsSats: 14,
  hasPosition: true,
  lat: 58.1,
  lon: 7.9,
  altRel: 0,
  ...over,
});

const share = { params: true, settings: false, messages: true, telemetry: false, mission: false, logs: false };

/** Texts as the store has them: the shown drone's plain, other drones' with `from` and their name in front. */
const own = (text: string, severity = 3): StatusText => ({ severity, text, t_ms: 1 });
const other = (sysid: number, name: string, text: string, severity = 3): StatusText => ({ severity, text: `${name}: ${text}`, t_ms: 1, from: { sysid, text } });

function scripted(rounds: { name: string; input: Record<string, unknown> }[][]) {
  let i = 0;
  const results: unknown[] = [];
  const bodies: { system: string; messages: { role: string; content: unknown }[] }[] = [];
  const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
    const b = body as { system: string; messages: { role: string; content: unknown }[] };
    bodies.push(b);
    const last = b.messages[b.messages.length - 1];
    if (Array.isArray(last.content)) for (const c of last.content as { type: string; content: string }[]) if (c.type === "tool_result") results.push(JSON.parse(c.content));
    const round = rounds[i++];
    if (!round) return { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" };
    return { content: round.map((c, n) => ({ type: "tool_use", id: `t${i}_${n}`, name: c.name, input: c.input })), stop_reason: "tool_use" };
  });
  return { send, results, bodies };
}

const meta = { language: "en", view: "fly" };
let dir: Directory;

beforeEach(() => {
  calls.length = 0;
  dir = {
    vehicles: [veh(4, "David PI5", { active: true }), veh(1, "DF3", { firmware: "px4", flavor: "acfly" }), veh(3, "Egeland", { class: "plane", aliases: ["DF1"] })],
    links: [
      { url: "uavlink:4", name: "David PI5", label: "UAVcast · David PI5", open: true },
      { url: "uavlink:1", name: "DF3", label: "UAVcast · DF3", open: true },
      { url: "uavlink:3", name: "Egeland", label: "UAVcast · Egeland", open: true },
      { url: "uavlink:9", name: "Hangar", label: "UAVcast · Hangar", open: true },
    ],
    vehicleNames: {},
    fleets: [],
  };
  setFleetDirectory(() => dir);
  useApp.setState({
    t: { sysid: 4, compid: 1, firmware: "ardupilot", class: "copter", armed: false, mode: "STABILIZE" } as unknown as Telemetry,
    linkUrl: "uavlink:4",
    params: {},
    messages: [own("PreArm: Battery 1 below minimum arming voltage"), other(3, "Egeland", "PreArm: Throttle below failsafe"), other(3, "Egeland", "PreArm: Hardware safety switch"), own("PreArm: Compass not calibrated")],
  });
});

afterEach(() => setFleetDirectory(() => ({ vehicles: [], links: [], vehicleNames: {}, fleets: [] })));

describe("eval: 'why can't I arm Egeland?' with four UAVcast drones", () => {
  it("knows Egeland by name, reads only its own PreArm messages, and offers to show it", async () => {
    const m = scripted([
      [
        { name: "get_vehicle", input: { vehicle: "egeland" } },
        { name: "recent_messages", input: { vehicle: "Egeland" } },
      ],
      [{ name: "show_vehicle", input: { vehicle: "Egeland" } }],
    ]);
    const r = await converse("anthropic", "m", "", [], "why can't I arm Egeland?", () => snapshot(share), m.send, meta);
    const [veh, msgs, show] = m.results as [Record<string, unknown>, { vehicle: string; messages: { vehicle: string; text: string }[] }, { card: boolean }];
    // The question arrives with every drone's name, so "Egeland" is known at once.
    const first = JSON.stringify(m.bodies[0].messages[0].content);
    expect(first).toContain('Shown vehicle: \\"David PI5\\" (system 4)');
    expect(first).toMatch(/Connected drones: .*\\"Egeland\\" \(system 3\)/);
    expect(first).toMatch(/Known but not connected: \\"Hangar\\"/);
    // Egeland is a connected plane, not the shown drone.
    expect(veh).toMatchObject({ name: "Egeland", sysid: 3, state: "online", shown: false, class: "plane", link: "UAVcast · Egeland" });
    expect(veh.note).toMatch(/connected but not the shown vehicle \(David PI5\)/);
    // Only Egeland's own texts, without the name repeated in front.
    expect(msgs.vehicle).toBe("Egeland");
    expect(msgs.messages.map((x) => x.text)).toEqual(["PreArm: Throttle below failsafe", "PreArm: Hardware safety switch"]);
    expect(msgs.messages.every((x) => x.vehicle === "Egeland")).toBe(true);
    // A button that shows Egeland; nothing was sent to any drone.
    expect(show.card).toBe(true);
    expect(r.proposals).toEqual([{ kind: "vehicle", sysid: 3, name: "Egeland", link: "uavlink:3" }]);
    expect(calls).toEqual([]);
    const shower = vi.fn(async () => true);
    setVehicleShower(shower);
    expect(await showVehicle(3)).toBe(true);
    expect(shower).toHaveBeenCalledWith(3);
    expect(calls).toEqual([]);
  });

  it("finds a drone's texts even after many newer texts from other drones", () => {
    const flood = Array.from({ length: 150 }, (_, i) => own(`EKF3 IMU${i % 2} is using GPS`, 6));
    useApp.setState({ messages: [other(3, "Egeland", "PreArm: Throttle below failsafe"), ...flood] });
    const r = runTool("recent_messages", { vehicle: "Egeland", limit: 5 }, snapshot(share)).content as { messages: { text: string }[] };
    expect(r.messages.map((x) => x.text)).toEqual(["PreArm: Throttle below failsafe"]);
  });

  it("without a name, every message says which drone it came from", () => {
    const list = runTool("recent_messages", {}, snapshot(share)).content as { vehicle: string; text: string }[];
    expect(list.map((x) => `${x.vehicle}: ${x.text}`)).toEqual([
      "David PI5: PreArm: Battery 1 below minimum arming voltage",
      "Egeland: PreArm: Throttle below failsafe",
      "Egeland: PreArm: Hardware safety switch",
      "David PI5: PreArm: Compass not calibrated",
    ]);
  });

  it("says plainly when Egeland is known but not connected, instead of 'I can't see it'", () => {
    dir = { ...dir, vehicles: dir.vehicles.filter((v) => v.sysid !== 3), links: dir.links.map((l) => (l.url === "uavlink:3" ? { ...l, open: false } : l)) };
    useApp.setState({ messages: [own("PreArm: Compass not calibrated")] });
    const ctx = snapshot(share);
    const v = runTool("get_vehicle", { vehicle: "EGELAND" }, ctx).content as Record<string, unknown>;
    expect(v).toMatchObject({ name: "Egeland", state: "not_connected", sysid: null });
    expect(v.note).toMatch(/not connected now.*Connections drawer/);
    expect(runTool("recent_messages", { vehicle: "Egeland" }, ctx).content).toMatchObject({ messages: [], note: expect.stringMatching(/not connected/) });
    expect(runTool("show_vehicle", { vehicle: "Egeland" }, ctx)).toMatchObject({ isError: true });
    expect(contextNote(ctx, "en", "fly")).toMatch(/Known but not connected: .*"Egeland"/);
  });

  it("an open link with no drone heard, and an unknown name, are told apart", () => {
    const ctx = snapshot(share);
    expect(runTool("get_vehicle", { vehicle: "hangar" }, ctx).content).toMatchObject({ state: "no_vehicle_heard", note: expect.stringMatching(/no vehicle has been heard/) });
    const none = runTool("get_vehicle", { vehicle: "Bergen" }, ctx);
    expect(none.isError).toBe(true);
    expect((none.content as { known: { name: string }[] }).known.map((k) => k.name)).toEqual(["David PI5", "DF3", "Egeland", "Hangar"]);
  });

  it("list_vehicles names the shown drone and each drone's state", () => {
    const l = runTool("list_vehicles", {}, snapshot(share)).content as { shown: string; connected: number; vehicles: { name: string; state: string }[] };
    expect(l.shown).toBe("David PI5");
    expect(l.connected).toBe(3);
    expect(l.vehicles.map((v) => `${v.name}=${v.state}`)).toEqual(["David PI5=online", "DF3=online", "Egeland=online", "Hangar=no_vehicle_heard"]);
  });

  it("the standing instructions say to look drones up by name and never claim one can't be seen", () => {
    const p = systemPrompt();
    expect(p).toMatch(/Never say you can't see a drone before checking list_vehicles/);
    expect(p).toMatch(/Only blame a drone for its own messages/);
    expect(p).toMatch(/offer show_vehicle/);
  });
});
