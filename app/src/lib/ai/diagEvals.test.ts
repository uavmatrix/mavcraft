// Diagnosis evals: the questions pilots ask when something went wrong,
// played through the whole loop with a scripted model against what real
// ArduPilot SITL flights logged (Copter 4.6.2: a normal flight, a battery
// failsafe that turned it home, and a motor that quit at 24 m). The fixtures
// are the digests src-tauri hands the assistant for those logs (made with
// `MAVCRAFT_DIGEST_LOG=… cargo test -p mavcraft-core --lib review::digest::print`).
// The tools must put the evidence a good answer needs in front of the model,
// read only logs MavCraft knows, and never touch the vehicle.
import { describe, expect, it, vi } from "vitest";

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
import { runLogTool, pickLog, type LogSource } from "./logTools";
import { runTool, type AiContext, type AiHealth } from "./tools";
import { systemPrompt } from "./prompt";
import { featureById } from "./knowledge";
import { TOPICS, searchTopics } from "./troubleshoot";
import type { AiLogFile } from "../core";
import normal from "./fixtures/sitl-normal.digest.json";
import battery from "./fixtures/sitl-battery.digest.json";
import crash from "./fixtures/sitl-crash.digest.json";
import crashMoment from "./fixtures/sitl-crash.moment64.json";
import vibration from "./fixtures/sitl-vibration.digest.json";

const LOGS = "/home/pilot/Documents/MavCraft GCS/Logs";
const FILES: AiLogFile[] = [
  { path: `${LOGS}/2026-12-17 21-40-02.tlog`, name: "2026-12-17 21-40-02.tlog", kind: "tlog", size: 2_400_000, modified_us: 1.7663e15, start_us: 1.7663e15, duration_s: 330 },
  { path: `${LOGS}/00000003.BIN`, name: "00000003.BIN", kind: "bin", size: 22_425_600, modified_us: 1.7663e15, start_us: 1.7663e15, duration_s: 319 },
  { path: `${LOGS}/00000002.BIN`, name: "00000002.BIN", kind: "bin", size: 7_860_224, modified_us: 1.7662e15, start_us: 1.7662e15, duration_s: 133 },
  { path: `${LOGS}/00000001.BIN`, name: "00000001.BIN", kind: "bin", size: 9_052_160, modified_us: 1.7661e15, start_us: 1.7661e15, duration_s: 133 },
];
const DIGESTS: Record<string, unknown> = { "00000003.BIN": crash, "00000002.BIN": battery, "00000001.BIN": normal };

function source(over: Partial<LogSource> = {}) {
  const read: string[] = [];
  const src: LogSource = {
    library: async () => FILES,
    summary: async (p) => ({ report: p.endsWith("3.BIN") ? "fail" : "pass", worst: p.endsWith("3.BIN") ? "errors" : null, flight_s: 100, firmware: "ArduCopter V4.6.2", vehicle: "copter" }),
    digest: async (p) => {
      read.push(p);
      const d = DIGESTS[p.split("/").pop()!];
      if (!d) throw { code: "aiLog", detail: "not in fixtures" };
      return d;
    },
    query: async (p, q) => {
      read.push(`${p}?${q.what}`);
      if (q.what === "window" && p.endsWith("3.BIN")) return crashMoment;
      if (q.what === "params") return { total: 2, params: { BATT_LOW_MAH: 880, BATT_FS_LOW_ACT: 2 } };
      return { error: "not in fixtures" };
    },
    appLog: async () => [
      "21:40:01 INFO mavcraft::link: opening udp:0.0.0.0:14550",
      "21:40:05 WARN app::video: hardware decoder error, falling back to software",
      "21:41:12 ERROR mavcraft::link: serial COM5: Access is denied (another program has the port open)",
      "21:41:13 INFO mavcraft::params: 1243 parameters",
    ],
    ...over,
  };
  return { src, read };
}

function health(over: Partial<AiHealth> = {}): AiHealth {
  return {
    canArm: false,
    checks: [
      { component: "magnetometer", level: "error", text: "Compasses inconsistent", params: [] },
      { component: "gps", level: "error", text: "High GPS HDOP", params: ["GPS_HDOP_GOOD"] },
    ],
    sensorsBad: ["mag2"],
    sensorsOff: [],
    ekf: { flags: 0x1ff, velocity: 0.12, posHoriz: 0.2, posVert: 0.1, compass: 0.85 },
    vibration: { x: 4, y: 5, z: 9 },
    gps: { fix: 3, sats: 7, hdop: 2.3 },
    battery: { voltage: 16.4, current: 0.8, remaining: 98 },
    link: { lossPct: 0.4, msgsPerS: 88 },
    ...over,
  };
}

function ctx(over: Partial<AiContext> = {}): AiContext {
  return {
    vehicle: { id: "udp:14550#1:1", name: "DF3", sysid: 1, firmware: "ardupilot", class: "copter", armed: false, mode: "LOITER", release: "Copter-4.6", board: null },
    params: {},
    defaults: {},
    docs: null,
    messages: [{ severity: 3, text: "PreArm: Compasses inconsistent", sysid: 1 }],
    vehicles: [],
    vehicleLinks: {},
    telemetry: null,
    appSettings: [],
    settingsIndex: [],
    modes: [],
    plan: null,
    panels: [],
    health: health(),
    reviewLog: null,
    share: { params: true, settings: true, messages: true, telemetry: false, mission: true, logs: true },
    ...over,
  };
}

/** A scripted Anthropic model: plays its tool rounds, then answers. */
function scripted(rounds: { name: string; input: Record<string, unknown> }[][]) {
  let i = 0;
  const results: unknown[] = [];
  const bodies: unknown[] = [];
  const send = vi.fn(async (_p: string, _u: string, body: unknown) => {
    bodies.push(body);
    const msgs = (body as { messages: { role: string; content: unknown }[] }).messages;
    const last = msgs[msgs.length - 1];
    if (Array.isArray(last.content)) for (const c of last.content as { type: string; content: string }[]) if (c.type === "tool_result") results.push(JSON.parse(c.content));
    const round = rounds[i++];
    if (!round) return { content: [{ type: "text", text: "Here is what happened." }], stop_reason: "end_turn" };
    return { content: round.map((c, n) => ({ type: "tool_use", id: `t${i}_${n}`, name: c.name, input: c.input })), stop_reason: "tool_use" };
  });
  return { send, results, bodies };
}

/** What read_log returns (the parts the evals look at). */
interface Digest {
  armed: number[][];
  flightTimeS: number;
  modes: { mode: string; t0: number; t1: number }[];
  events: { t?: number; what: string; level?: string }[];
  report: { checks: { id: string; status: string; reason: string }[] };
  vitals: Record<string, { p95?: number; max: number }>;
  ending: { verdict: string; incident?: { t: number; mode: string | null }; flags?: string[] };
  attitudeTracking?: { roll: { rmsErrorDeg: number } };
}
const D = (x: unknown) => x as Digest;

describe("eval: 'why did my drone crash?' (motor quit at 24 m)", () => {
  it("finds the newest onboard log, and the digest names the incident, the thrust loss and the motor that went to full output", async () => {
    const { src, read } = source();
    const m = scripted([
      [{ name: "list_logs", input: {} }],
      [{ name: "read_log", input: { log: "latest" } }],
      [{ name: "log_moment", input: { log: "latest", t: 64, before: 10, after: 5 } }],
    ]);
    const r = await converse("anthropic", "m", "", [], "why did my drone crash?", () => ctx(), m.send, { language: "en", view: "fly", logs: src });
    expect(r.looked).toEqual(["list_logs", "read_log", "log_moment"]);
    const [list, digest, moment] = m.results as [{ logs: { name: string; report?: string; path: string }[]; note: string }, Digest & { log: string }, typeof crashMoment];
    // The library, newest first, with the report's verdict, never a track.
    expect(list.logs.map((l) => l.name)).toEqual(FILES.map((f) => f.name));
    expect(list.logs[1]).toMatchObject({ report: "fail", worstCheck: "errors" });
    expect(JSON.stringify(list)).not.toMatch(/track/);
    // "latest" is the newest onboard log, not the newer telemetry log.
    expect(read[0]).toBe(`${LOGS}/00000003.BIN`);
    expect(digest.log).toBe("00000003.BIN");
    // The evidence: an abnormal ending, when it went wrong, and the autopilot's own thrust-loss report.
    expect(digest.ending.verdict).toMatch(/^abnormal/);
    expect(digest.ending.incident).toMatchObject({ t: expect.any(Number), mode: "GUIDED" });
    expect(digest.ending.incident!.t).toBeGreaterThan(60);
    expect(digest.ending.incident!.t).toBeLessThan(70);
    expect((digest.ending.flags ?? []).join(" ")).toMatch(/THRUST LOSS/);
    expect(digest.events.some((e) => /THRUST_LOSS_CHECK/.test(e.what))).toBe(true);
    // Before the incident everything was fine: tracking was good until the roll, battery fine.
    expect(digest.report.checks.find((c) => c.id === "battery")!.status).toBe("pass");
    // The moment shows it: one output at full (1950), the opposite one dropped, throttle at 1.0, pitch past -60.
    const v = moment.vitals as Record<string, (number | null)[]>;
    const out = Object.entries(v).filter(([k]) => k.startsWith("output"));
    expect(out.some(([, row]) => row.slice(-2).every((x) => x !== null && x >= 1940))).toBe(true);
    expect(out.some(([, row]) => row.slice(-2).every((x) => x !== null && x <= 1200))).toBe(true);
    expect(v["throttle_out (0-1)"].slice(-2)).toEqual([1, 1]);
    expect(Math.min(...(v["pitch (deg)"].filter((x) => x !== null) as number[]))).toBeLessThan(-60);
    // Nothing reached the vehicle.
    expect(calls).toEqual([]);
  });
});

describe("eval: 'why did it come home by itself?' (battery failsafe)", () => {
  it("shows the failsafe event, the RTL that followed, and the thresholds that were set", async () => {
    const { src } = source();
    const m = scripted([
      [{ name: "read_log", input: { log: "00000002.BIN" } }],
      [{ name: "log_params", input: { log: "00000002.BIN", query: "BATT" } }],
      [{ name: "troubleshoot", input: { query: "came back home by itself RTL" } }],
    ]);
    await converse("anthropic", "m", "", [], "why did it come home by itself?", () => ctx(), m.send, { language: "en", view: "fly", logs: src });
    const [digest, params, notes] = m.results as [Digest, { params: Record<string, number> }, { topics: { title: string; params?: string[] }[] }];
    const fs = digest.events.find((e) => /FAILSAFE_BATT/.test(e.what))!;
    expect(fs.what).toMatch(/battery failsafe/);
    const rtl = digest.modes.find((x) => x.mode === "RTL")!;
    expect(Math.abs(rtl.t0 - fs.t!)).toBeLessThan(1);
    expect(digest.events.some((e) => /Battery 1 is low/.test(e.what))).toBe(true);
    expect(digest.ending.verdict).toBe("normal: landed and disarmed");
    expect(params.params.BATT_FS_LOW_ACT).toBe(2);
    expect(notes.topics[0].title).toMatch(/Unexpected RTL/);
  });
});

describe("eval: 'is my vibration OK?' (shaking frame, ~34 m/s/s)", () => {
  it("says it's high, on all axes, with the numbers and the vibration notes", () => {
    const d = D(vibration);
    const check = d.report.checks.find((c) => c.id === "vibration")!;
    expect(check).toMatchObject({ status: "warn", reason: "high" });
    for (const axis of ["vibe_x", "vibe_y", "vibe_z"] as const) expect(d.vitals[axis].p95!).toBeGreaterThan(30);
    // Not yet bad enough to show in the attitude: the warning comes from the vibration itself.
    expect(d.attitudeTracking!.roll.rmsErrorDeg).toBeLessThan(2);
    const notes = runTool("troubleshoot", { query: "is my vibration ok" }, ctx()).content as { topics: { title: string; check: string[]; params?: string[] }[] };
    expect(notes.topics[0].title).toMatch(/vibration/i);
    expect(notes.topics[0].check.join(" ")).toMatch(/30 is the warning line/);
  });
});

describe("eval: 'check my last flight' (normal flight)", () => {
  it("calls a normal flight normal: landed and disarmed, no incident, good tracking", () => {
    const d = D(normal);
    expect(d.ending.verdict).toBe("normal: landed and disarmed");
    expect(d.ending.incident).toBeUndefined();
    expect(d.attitudeTracking!.roll.rmsErrorDeg).toBeLessThan(2);
    expect(d.armed.length).toBe(1);
    expect(d.flightTimeS).toBeGreaterThan(60);
    // The GPS had no fix before arming: that is not a GPS loss in flight.
    expect(d.report.checks.find((c) => c.id === "gps")!.status).toBe("pass");
  });
});

describe("eval: 'why can't I arm DF3?' (live)", () => {
  it("gives the arming reasons, the bad sensor and the numbers, then the compass notes and pages", async () => {
    const m = scripted([[{ name: "vehicle_health", input: {} }], [{ name: "troubleshoot", input: { query: "PreArm: Compasses inconsistent" } }]]);
    await converse("anthropic", "m", "", [], "why can't I arm DF3?", () => ctx(), m.send, { language: "en", view: "fly", logs: source().src });
    const [h, notes] = m.results as [AiHealth & { vehicle: string; notes: string[] }, { topics: { title: string; pages: { id: string }[]; causes: string[] }[] }];
    expect(h.vehicle).toBe("DF3");
    expect(h.canArm).toBe(false);
    expect(h.checks.map((c) => c.text)).toEqual(["Compasses inconsistent", "High GPS HDOP"]);
    expect(h.sensorsBad).toEqual(["mag2"]);
    expect(h.notes.join(" ")).toMatch(/test ratios/);
    expect(notes.topics[0].title).toMatch(/Compass/);
    expect(notes.topics[0].causes.join(" ")).toMatch(/orientation/);
    expect(notes.topics[0].pages.map((p) => p.id)).toContain("setup.compass");
    expect(calls).toEqual([]);
  });
});

describe("eval: 'the video froze and it won't connect on COM5'", () => {
  it("reads MavCraft's own log, only the problems", async () => {
    const r = await runLogTool("app_log", { problems_only: true }, ctx(), source().src);
    const c = r.content as { lines: string[] };
    expect(c.lines).toHaveLength(2);
    expect(c.lines[0]).toMatch(/hardware decoder/);
    expect(c.lines[1]).toMatch(/Access is denied/);
  });
});

describe("log tools stay within MavCraft's logs", () => {
  it("only reads logs from the library or the one open in Log review", () => {
    expect(pickLog("/etc/passwd", FILES, null)).toHaveProperty("error");
    expect(pickLog("../../.ssh/id_rsa", FILES, null)).toHaveProperty("error");
    expect(pickLog("00000002", FILES, null)).toEqual({ path: `${LOGS}/00000002.BIN`, name: "00000002.BIN" });
    expect(pickLog("open", FILES, null)).toHaveProperty("error");
    expect(pickLog("open", FILES, "/x/flight.ulg")).toEqual({ path: "/x/flight.ulg", name: "flight.ulg" });
    expect(pickLog("latest", [], null)).toHaveProperty("error");
    // Only telemetry logs: the newest of them.
    expect(pickLog("latest", FILES.slice(0, 1), null)).toEqual({ path: FILES[0].path, name: FILES[0].name });
  });

  it("refuses without the logs share, and the tools aren't even offered", async () => {
    const off = ctx({ share: { ...ctx().share, logs: false } });
    expect((await runLogTool("read_log", { log: "latest" }, off, source().src)).isError).toBe(true);
    const m = scripted([]);
    await converse("anthropic", "m", "", [], "hi", () => off, m.send, { language: "en", view: "fly", logs: source().src });
    const names = (m.bodies[0] as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(names).not.toContain("read_log");
    expect(names).not.toContain("app_log");
    expect(names).toContain("troubleshoot");
  });

  it("turns a failing read into a tool error the model can read", async () => {
    const { src } = source({ digest: async () => Promise.reject({ code: "aiLog", detail: "unknown log format" }) });
    const r = await runLogTool("read_log", { log: "latest" }, ctx(), src);
    expect(r.isError).toBe(true);
    expect(r.content).toEqual({ error: "could not read it: unknown log format" });
  });
});

describe("troubleshooting notes", () => {
  it("find the right topic for what pilots and autopilots say", () => {
    const top = (q: string, ap: "ardupilot" | "px4" | null = "ardupilot") => searchTopics(q, ap, 1)[0]?.id;
    expect(top("PreArm: Compasses inconsistent")).toBe("compass");
    expect(top("why did it crash")).toBe("crash");
    expect(top("it keeps toilet bowling in loiter")).toBe("toilet-bowl");
    expect(top("my copter wobbles, how do I tune it")).toBe("tuning");
    expect(top("high vibration clipping")).toBe("vibration");
    expect(top("PreArm: Need Position Estimate")).toBe("gps");
    expect(top("Battery failsafe")).toBe("unexpected-rtl");
    expect(top("flips over on takeoff")).toBe("flips-takeoff");
    expect(top("video is black")).toBe("video");
    expect(top("won't connect no heartbeat")).toBe("link");
  });

  it("only point at pages that exist", () => {
    for (const t of TOPICS) for (const id of t.pages ?? []) expect(featureById(id)?.open, `${t.id} -> ${id}`).toBeTruthy();
  });

  it("are a read tool for every vehicle", () => {
    const r = runTool("troubleshoot", { query: "won't arm" }, ctx());
    expect((r.content as { topics: { title: string }[] }).topics[0].title).toMatch(/won't arm/);
    expect(r.proposal).toBeUndefined();
  });
});

describe("the prompt tells the model how to diagnose", () => {
  it("names the diagnosis tools and asks for evidence", () => {
    const p = systemPrompt();
    for (const tool of ["vehicle_health", "read_log", "log_moment", "log_values", "app_log", "troubleshoot"]) expect(p).toContain(tool);
    expect(p).toMatch(/never invent a value/i);
  });
});
