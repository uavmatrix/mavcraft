import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { cmd: string; args: unknown }[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: unknown) => {
    calls.push({ cmd, args });
    return { ok: true };
  }),
}));

import { _test, forwardJobs } from "./pluginHost";
import { usePlugins, type InstalledPlugin, type Manifest, type PluginsState } from "./plugins";
import { flyingPlugins, grantable, mergePluginJobs, simStatusOf, type PluginJob } from "./pluginFlight";
import type { AgentJob } from "./agentControl";

function manifest(p: Partial<Manifest> = {}): Manifest {
  return {
    id: "dev.example.orbit",
    name: "Orbit",
    version: "1.0.0",
    api: 1,
    kind: "ui",
    author: "a",
    license: "MIT",
    description: "d",
    category: "tools",
    entry: "index.html",
    permissions: ["gadget", "flight.command"],
    net: { domains: [] },
    gadgets: [{ id: "g", name: "G", width: 240, height: 140 }],
    vehicles: [],
    firmware: [],
    ...p,
  } as Manifest;
}

function installed(m: Manifest, p: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return { id: m.id, version: m.version, source: "registry", enabled: true, acked: [...m.permissions], installedAt: 0, manifest: m, problem: null, runs: true, ...p };
}

function state(list: InstalledPlugin[]): PluginsState {
  return { safe: false, allOff: false, allowUnverified: false, api: 1, version: "0.1.0", installed: list, builtins: [] };
}

const posted: unknown[] = [];
const frame = (pluginId: string) => ({ win: { postMessage: (m: unknown) => posted.push(m) } as unknown as Window, ctx: { pluginId, gadget: { id: "g", instance: "i" } }, subs: new Map(), window: { start: 0, n: 0 }, ready: true, queue: [], plan: false, port: null });

function job(id: number, status: AgentJob["status"], version = 1): AgentJob {
  return { id, status, source: "plugin:x", created_ms: id, vehicles: [{ sysid: 1, label: "Sim 1", state: "running" }], step: 0, steps: ["hold"], events: [], version };
}

const PLAN = { vehicles: [1], steps: [{ do: { intent: "hold" } }] };

describe("flight calls in the broker", () => {
  const m = manifest();
  beforeEach(() => {
    calls.length = 0;
    posted.length = 0;
    usePlugins.setState({ state: state([installed(m)]) });
  });

  it("refuses every flight call without the flight.command permission", async () => {
    const other = manifest({ id: "dev.example.view", permissions: ["gadget"] });
    usePlugins.setState({ state: state([installed(other)]) });
    for (const call of ["flight.vehicles", "flight.run", "flight.job", "flight.abort"]) {
      await expect(_test.handle(frame(other.id), call, { plan: PLAN, id: 1 })).rejects.toThrow(/flight\.command/);
    }
    expect(calls).toEqual([]);
  });

  it("refuses when the pilot didn't agree, the plugin is off, or it isn't a UI plugin", async () => {
    usePlugins.setState({ state: state([installed(m, { acked: ["gadget"] })]) });
    await expect(_test.handle(frame(m.id), "flight.run", { plan: PLAN })).rejects.toThrow(/flight\.command/);
    usePlugins.setState({ state: state([installed(m, { runs: false })]) });
    await expect(_test.handle(frame(m.id), "flight.run", { plan: PLAN })).rejects.toThrow();
    const native = manifest({ kind: "native" });
    usePlugins.setState({ state: state([installed(native)]) });
    await expect(_test.handle(frame(m.id), "flight.vehicles", null)).rejects.toThrow(/UI plugins/);
    expect(calls).toEqual([]);
  });

  it("passes plans to the gate in Rust under the frame's own plugin id", async () => {
    await _test.handle(frame(m.id), "flight.run", { plan: PLAN, plugin: "com.someone.else" });
    expect(calls).toEqual([{ cmd: "plugin_flight_run", args: { plugin: m.id, plan: PLAN } }]);
    await _test.handle(frame(m.id), "flight.vehicles", null);
    await _test.handle(frame(m.id), "flight.job", { id: 3 });
    await _test.handle(frame(m.id), "flight.abort", { id: 3 });
    expect(calls.slice(1).map((c) => c.cmd)).toEqual(["plugin_flight_vehicles", "plugin_flight_job", "plugin_flight_abort"]);
    expect(calls.every((c) => (c.args as { plugin: string }).plugin === m.id)).toBe(true);
  });

  it("refuses what isn't a plan or a job id, and has no approve or grant calls", async () => {
    await expect(_test.handle(frame(m.id), "flight.run", { plan: "takeoff" })).rejects.toThrow(/plan/);
    await expect(_test.handle(frame(m.id), "flight.run", { plan: [PLAN] })).rejects.toThrow(/plan/);
    await expect(_test.handle(frame(m.id), "flight.run", { plan: { ...PLAN, pad: "x".repeat(40_000) } })).rejects.toThrow(/32 KB/);
    await expect(_test.handle(frame(m.id), "flight.job", { id: -1 })).rejects.toThrow(/job id/);
    await expect(_test.handle(frame(m.id), "flight.abort", { id: "1" })).rejects.toThrow(/job id/);
    for (const call of ["flight.approve", "flight.grant", "flight.revoke", "flight.mavlink", "flight.mode"]) {
      await expect(_test.handle(frame(m.id), call, { id: 1 })).rejects.toThrow(/unknown call/);
    }
    expect(calls).toEqual([]);
  });

  it("sends each plugin only its own jobs, once per change", () => {
    const mine = frame(m.id);
    const theirs = frame("dev.example.other");
    _test.frames.add(mine);
    _test.frames.add(theirs);
    try {
      _test.sentJobs.clear();
      const pj: PluginJob = { plugin: m.id, job: job(1, "running", 1) };
      forwardJobs([pj]);
      forwardJobs([pj]);
      forwardJobs([{ plugin: "dev.example.other", job: job(1, "running", 1) }]);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ ev: "job", data: { id: 1 } });
    } finally {
      _test.frames.delete(mine);
      _test.frames.delete(theirs);
    }
  });
});

describe("plugin jobs for the pilot", () => {
  it("merges by plugin and id, newer versions winning", () => {
    const a = { plugin: "p", job: job(1, "running", 2) };
    const old = { plugin: "p", job: job(1, "awaiting_approval", 1) };
    const other = { plugin: "q", job: job(1, "done", 1) };
    const merged = mergePluginJobs([a], [old, other]);
    expect(merged).toHaveLength(2);
    expect(merged.find((j) => j.plugin === "p")!.job.status).toBe("running");
  });

  it("keeps every live job however much finished history there is", () => {
    const live = { plugin: "p", job: job(1, "awaiting_approval") };
    const done = Array.from({ length: 150 }, (_, i) => ({ plugin: "p", job: job(i + 2, "done") }));
    const merged = mergePluginJobs([live], done);
    expect(merged).toHaveLength(101);
    expect(merged.some((j) => j.job.id === 1)).toBe(true);
  });

  it("counts live jobs per plugin", () => {
    const m = flyingPlugins([
      { plugin: "p", job: job(1, "running") },
      { plugin: "p", job: job(2, "awaiting_approval") },
      { plugin: "q", job: job(1, "aborted") },
    ]);
    expect(m.get("p")).toBe(2);
    expect(m.has("q")).toBe(false);
  });
});

describe("the broker's rate limit", () => {
  const m = manifest();
  beforeEach(() => {
    calls.length = 0;
    posted.length = 0;
    usePlugins.setState({ state: state([installed(m)]) });
  });
  it("answers calls over the limit at once with the reason", async () => {
    const f = frame(m.id);
    f.window = { start: Date.now(), n: 0 };
    _test.frames.add(f as never);
    try {
      const send = (i: number) => _test.onMessage({ source: f.win, data: { mcp: 1, id: i, call: "flight.job", args: { id: 1 } } } as unknown as MessageEvent);
      for (let i = 1; i <= 60; i++) send(i);
      const answers = posted as { re?: number; ok?: boolean; error?: string }[];
      // The 61st is refused synchronously, before anything else runs.
      send(61);
      const refused = answers.filter((a) => a.re === 61);
      expect(refused).toHaveLength(1);
      expect(refused[0].ok).toBe(false);
      expect(refused[0].error).toMatch(/too many calls/);
      await new Promise((r) => setTimeout(r, 0));
      // Each of the first 60 got its own successful answer.
      for (let i = 1; i <= 60; i++) {
        const a = answers.filter((x) => x.re === i);
        expect(a, `call ${i}`).toHaveLength(1);
        expect(a[0].ok, `call ${i}`).toBe(true);
      }
      expect(calls.length).toBe(60);
    } finally {
      _test.frames.delete(f as never);
    }
  });
});

describe("grants follow the gate's simulator check", () => {
  it("offers grants only on proven simulators", () => {
    expect(grantable("sim")).toBe(true);
    for (const s of ["real", "demo", "checking"] as const) expect(grantable(s)).toBe(false);
  });
  it("treats a vehicle the gate hasn't answered for as being checked", () => {
    const all = { "1@tcp:a": "real" as const, "2@tcp:a": "sim" as const };
    expect(simStatusOf(all, "1@tcp:a")).toBe("real");
    expect(simStatusOf(all, "3@tcp:a")).toBe("checking");
    expect(simStatusOf(undefined, "2@tcp:a")).toBe("checking");
  });
});
