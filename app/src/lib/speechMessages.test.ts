// Ava saying drone messages: the drone's name first, offline use, and a slow,
// failing or missing voice service. Nothing may wait for the network.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spoken: string[] = [];
const synth = vi.hoisted(() => {
  const s = {
    queue: [] as { text: string; onend?: () => void }[],
    speak(u: { text: string; onend?: () => void }) {
      s.queue.push(u);
      // The system voice finishes at once.
      queueMicrotask(() => u.onend?.());
    },
    cancel: () => {},
    getVoices: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (globalThis as Record<string, unknown>).speechSynthesis = s;
  (globalThis as Record<string, unknown>).SpeechSynthesisUtterance = class {
    onend?: () => void;
    onerror?: () => void;
    volume = 1;
    rate = 1;
    voice: unknown = null;
    constructor(public text: string) {}
  };
  return s;
});

const played: string[][] = [];
vi.mock("./voice/player", () => ({
  playLine: vi.fn(async (_p: unknown, files: string[]) => {
    played.push(files);
    return true;
  }),
  stopClips: vi.fn(),
  clipsGen: () => 0,
}));

/** The core's voice_online_clip: bytes kept on disk, and what the service does. */
const core = vi.hoisted(() => ({
  disk: new Map<string, ArrayBuffer>(),
  service: "ok" as "ok" | "offline" | "slow" | "busy",
  calls: [] as { text: string; lang: string; fetch: boolean }[],
}));
vi.mock("./vehicleInvoke", () => ({
  invoke: vi.fn(async (cmd: string, a: { text: string; lang: string; fetch: boolean }) => {
    if (cmd !== "voice_online_clip") throw new Error(cmd);
    core.calls.push(a);
    const key = `${a.lang}|${a.text.toLowerCase()}`;
    const kept = core.disk.get(key);
    if (kept) return kept;
    if (!a.fetch) return new ArrayBuffer(0);
    if (core.service === "slow") return new Promise(() => {}); // never answers
    if (core.service !== "ok") throw new Error(core.service === "offline" ? "offline: no route" : "HTTP 503");
    // The service takes a moment (longer than settle()).
    await new Promise((r) => setTimeout(r, 40));
    const b = new Uint8Array([1, 2, 3]).buffer;
    core.disk.set(key, b);
    return b;
  }),
}));

import { useAlerts } from "./alerts";
import { addPack, removePacks } from "./voice/clips";
import { setPatterns } from "./voice/messages";
import { resetOnline } from "./voice/online";
import { sayLine } from "./speech";

const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  spoken.length = 0;
  played.length = 0;
  synth.queue.length = 0;
  core.calls.length = 0;
  core.disk.clear();
  core.service = "ok";
  resetOnline();
  removePacks("builtin");
  addPack({
    source: "builtin",
    index: { format: 1, lang: "en", voice: "ava", name: "Ava", clips: { prearm: "c/prearm", "waiting for rc": "c/wait", gps: "c/gps", 1: "c/1", "bad fix": "c/badfix" } },
    read: async () => new ArrayBuffer(0),
  });
  setPatterns([["PreArm: ", 2], ["GPS ", 1, ": ", 2]]);
  useAlerts.getState().set({ speech: true, natural: true, voiceLang: "en", onlineVoice: true });
});

const said = () => synth.queue.map((u) => u.text);

describe("drone messages in Ava's voice", () => {
  it("says 'David PI5, PreArm: Waiting for RC': name by the system voice the first time, the rest by Ava", async () => {
    sayLine("PreArm: Waiting for RC", true, "David PI5");
    await settle();
    expect(said()).toEqual(["David PI5"]);
    expect(played).toEqual([["c/prearm", "c/wait"]]);
    // The name was fetched in the background, for next time.
    expect(core.calls).toContainEqual({ text: "David PI5", lang: "en", fetch: true });
  });

  it("the next time, Ava says the name too (kept clip), with no system voice", async () => {
    sayLine("PreArm: Waiting for RC", true, "David PI5");
    await settle();
    await settle();
    await settle();
    synth.queue.length = 0;
    played.length = 0;
    sayLine("PreArm: GPS 1: Bad fix", true, "David PI5");
    await settle();
    expect(said()).toEqual([]);
    expect(played).toEqual([["online:david pi5", "c/prearm", "c/gps", "c/1", "c/badfix"]]);
  });

  it("offline after a restart: a name fetched before comes from this computer", async () => {
    core.disk.set("en|david pi5", new Uint8Array([9]).buffer);
    core.service = "offline";
    sayLine("PreArm: Waiting for RC", false, "David PI5");
    await settle();
    expect(said()).toEqual([]);
    expect(played[0][0]).toBe("online:david pi5");
    expect(core.calls.every((c) => !c.fetch)).toBe(true);
  });

  it("a slow service never holds a line back", async () => {
    core.service = "slow";
    sayLine("PreArm: Waiting for RC", true, "Plane 2");
    sayLine("PreArm: GPS 1: Bad fix", true, "Plane 2");
    await settle();
    expect(said()).toEqual(["Plane 2", "Plane 2"]);
    expect(played).toHaveLength(2);
    // One request for the name, not one per line.
    expect(core.calls.filter((c) => c.fetch)).toHaveLength(1);
  });

  it("offline or a failing service: the system voice says it, and it isn't asked again for a while", async () => {
    for (const s of ["offline", "busy"] as const) {
      resetOnline();
      core.calls.length = 0;
      core.service = s;
      sayLine("PreArm: Waiting for RC", true, "Rover 3");
      await settle();
      sayLine("PreArm: Waiting for RC", true, "Rover 3");
      await settle();
      expect(core.calls.filter((c) => c.fetch)).toHaveLength(1);
    }
    expect(played.length).toBeGreaterThan(0);
  });

  it("with Record new names off, nothing is sent", async () => {
    useAlerts.getState().set({ onlineVoice: false });
    sayLine("PreArm: Waiting for RC", true, "David PI5");
    sayLine("Lua: hello pilot", true);
    await settle();
    expect(core.calls.some((c) => c.fetch)).toBe(false);
    expect(said()).toEqual(["David PI5", "Lua: hello pilot"]);
  });

  it("an unknown message: system voice now, recorded for next time only when it has no numbers", async () => {
    sayLine("Lua: hello pilot", false);
    sayLine("Lua: altitude 123", false);
    await settle();
    expect(said()).toEqual(["Lua: hello pilot", "Lua: altitude 123"]);
    const fetched = core.calls.filter((c) => c.fetch).map((c) => c.text);
    expect(fetched).toEqual(["Lua: hello pilot"]);
    await settle();
    await settle();
    synth.queue.length = 0;
    sayLine("Lua: hello pilot", false);
    await settle();
    expect(said()).toEqual([]);
    expect(played.at(-1)).toEqual(["online:lua: hello pilot"]);
  });

  it("the system voice only, when the natural voice is off", async () => {
    useAlerts.getState().set({ natural: false });
    sayLine("PreArm: Waiting for RC", true, "David PI5");
    await settle();
    expect(said()).toEqual(["David PI5: PreArm: Waiting for RC"]);
    expect(core.calls).toEqual([]);
  });
});
