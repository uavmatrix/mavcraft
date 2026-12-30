// Ava saying drone messages: the drone's name first, offline use, and a slow,
// failing or missing voice service. Nothing may wait for the network.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const spoken: string[] = [];
const synth = vi.hoisted(() => {
  const s = {
    queue: [] as { text: string; lang: string; onend?: () => void }[],
    speak(u: { text: string; lang: string; onend?: () => void }) {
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
    lang = "";
    volume = 1;
    rate = 1;
    voice: unknown = null;
    constructor(public text: string) {}
  };
  return s;
});

const played: string[][] = [];
/** How long a played line lasts. */
const clip = vi.hoisted(() => ({ ms: 0 }));
vi.mock("./voice/player", () => ({
  playLine: vi.fn(async (_p: unknown, files: string[]) => {
    played.push(files);
    if (clip.ms) await new Promise((r) => setTimeout(r, clip.ms));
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

import i18n from "../i18n";
import { useAlerts } from "./alerts";
import { addPack, removePacks } from "./voice/clips";
import { setPatterns } from "./voice/messages";
import { resetOnline } from "./voice/online";
import { sayAlert, sayLine, stopSpeaking } from "./speech";

const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  spoken.length = 0;
  played.length = 0;
  synth.queue.length = 0;
  core.calls.length = 0;
  core.disk.clear();
  core.service = "ok";
  clip.ms = 0;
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
  it("says 'Field PI5, PreArm: Waiting for RC': name by the system voice the first time, the rest by Ava", async () => {
    sayLine("PreArm: Waiting for RC", true, "Field PI5");
    await settle();
    expect(said()).toEqual(["Field PI5"]);
    expect(played).toEqual([["c/prearm", "c/wait"]]);
    // The name was fetched in the background, for next time.
    expect(core.calls).toContainEqual({ text: "Field PI5", lang: "en", fetch: true });
  });

  it("the next time, Ava says the name too (kept clip), with no system voice", async () => {
    sayLine("PreArm: Waiting for RC", true, "Field PI5");
    await settle();
    await settle();
    await settle();
    synth.queue.length = 0;
    played.length = 0;
    sayLine("PreArm: GPS 1: Bad fix", true, "Field PI5");
    await settle();
    expect(said()).toEqual([]);
    expect(played).toEqual([["online:field pi5", "c/prearm", "c/gps", "c/1", "c/badfix"]]);
  });

  it("offline after a restart: a name fetched before comes from this computer", async () => {
    core.disk.set("en|field pi5", new Uint8Array([9]).buffer);
    core.service = "offline";
    sayLine("PreArm: Waiting for RC", false, "Field PI5");
    await settle();
    expect(said()).toEqual([]);
    expect(played[0][0]).toBe("online:field pi5");
    expect(core.calls.every((c) => !c.fetch)).toBe(true);
  });

  it("a slow service never holds a line back", async () => {
    core.service = "slow";
    sayLine("PreArm: Waiting for RC", false, "Plane 2");
    sayLine("PreArm: GPS 1: Bad fix", false, "Plane 2");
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
    sayLine("PreArm: Waiting for RC", false, "Field PI5");
    sayLine("Lua: hello pilot", false);
    await settle();
    expect(core.calls.some((c) => c.fetch)).toBe(false);
    expect(said()).toEqual(["Field PI5", "Lua: hello pilot"]);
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
    sayLine("PreArm: Waiting for RC", true, "Field PI5");
    await settle();
    expect(said()).toEqual(["Field PI5: PreArm: Waiting for RC"]);
    expect(core.calls).toEqual([]);
  });

  it("muting drops lines still being prepared: nothing plays after it", async () => {
    sayLine("PreArm: Waiting for RC", false, "Field PI5");
    sayLine("PreArm: GPS 1: Bad fix", false);
    useAlerts.getState().set({ speech: false });
    stopSpeaking();
    await settle();
    await settle();
    expect(played).toEqual([]);
    expect(said()).toEqual([]);
  });

  it("an urgent line cuts in: lines waiting their turn are dropped", async () => {
    clip.ms = 30;
    sayLine("PreArm: GPS 1: Bad fix", false);
    sayLine("PreArm: GPS 1: Bad fix", false, "Plane 2");
    sayLine("PreArm: Waiting for RC", true);
    await settle();
    await settle();
    await settle();
    expect(played).toEqual([["c/prearm", "c/wait"]]);
  });

  it("two drones' lines never overlap: the next name waits until Ava has said the message", async () => {
    clip.ms = 30;
    sayLine("PreArm: Waiting for RC", false, "Plane 2");
    sayLine("PreArm: GPS 1: Bad fix", false, "Rover 3");
    await settle();
    // Plane 2's message is playing: Rover 3's name isn't said yet.
    expect(said()).toEqual(["Plane 2"]);
    expect(played).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(said()).toEqual(["Plane 2", "Rover 3"]);
    await new Promise((r) => setTimeout(r, 40));
    expect(played).toHaveLength(2);
  });

  it("a name is kept for the pack that says the message (English for autopilot text)", async () => {
    addPack({
      source: "test-da",
      index: { format: 1, lang: "da", voice: "ava", name: "Ava", clips: { hej: "da/hej" } },
      read: async () => new ArrayBuffer(0),
    });
    useAlerts.getState().set({ voiceLang: "da" });
    core.disk.set("en|field pi5", new Uint8Array([9]).buffer);
    sayLine("PreArm: Waiting for RC", false, "Field PI5");
    await settle();
    expect(said()).toEqual([]);
    expect(played).toEqual([["online:field pi5", "c/prearm", "c/wait"]]);
    removePacks("test-da");
  });
});

describe("the system voice's language", () => {
  const langs = () => synth.queue.map((u) => [u.text, u.lang]);
  beforeAll(async () => {
    await i18n.changeLanguage("de");
  });
  afterAll(async () => {
    await i18n.changeLanguage("en");
  });

  it("is English for an autopilot's message in a German app", async () => {
    core.service = "offline";
    sayLine("Winch: line is slack at 12 m", true); // nothing Ava can say
    await settle();
    useAlerts.getState().set({ natural: false });
    sayLine("Compass not calibrated", true);
    sayLine("Compass not calibrated", true, "Feld 5");
    expect(langs()).toEqual([
      ["Winch: line is slack at 12 m", "en"],
      ["Compass not calibrated", "en"],
      // The drone's name is the pilot's own word.
      ["Feld 5", ""],
      ["Compass not calibrated", "en"],
    ]);
  });

  it("is the app's for the pilot's own warnings and messages in another alphabet", () => {
    useAlerts.getState().set({ natural: false });
    sayLine("Akku bald leer", true, undefined, true);
    sayLine("电池电压低", true);
    expect(langs()).toEqual([["Akku bald leer", ""], ["电池电压低", ""]]);
  });

  it("is the alert's own when Ava has no pack for the app's language", () => {
    // Ava speaks English here, but this pack has no clips for the alert.
    sayAlert("linkLost", () => ({}), true);
    expect(langs()).toEqual([["Link lost", "en"]]);
  });
});
