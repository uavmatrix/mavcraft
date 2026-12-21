import { beforeEach, describe, expect, it, vi } from "vitest";

const manifests: unknown[] = [];
vi.mock("../plugins", () => ({
  runningManifests: () => manifests,
  usePlugins: { subscribe: () => () => {}, getState: () => ({ state: null }) },
}));
vi.mock("../vehicleInvoke", () => ({
  invoke: async () => new TextEncoder().encode(JSON.stringify({ format: 1, clips: {} })).buffer,
}));

import { syncPluginVoices } from "./pluginVoices";
import { useAlerts } from "../alerts";

const pack = (lang: string) => ({ id: `voice-${lang}`, version: "1.0.0", voices: [{ id: "ava", name: "Ava", lang, dir: "voice", sample: "voice/sample.mp3" }] });

describe("newly installed voice", () => {
  beforeEach(() => useAlerts.getState().set({ natural: false, voiceLang: "" }));

  it("keeps the pilot's pick at start-up, uses each pack added later, not on an update", async () => {
    manifests.push(pack("sv"));
    await syncPluginVoices(); // start-up: already installed
    expect(useAlerts.getState().voiceLang).toBe("");
    manifests.length = 0;
    await syncPluginVoices(); // removed
    manifests.push(pack("da"));
    await syncPluginVoices(); // installed now: the first one
    expect(useAlerts.getState()).toMatchObject({ natural: true, voiceLang: "da" });
    manifests.push(pack("de"));
    await syncPluginVoices(); // the next one installed is used too
    expect(useAlerts.getState().voiceLang).toBe("de");
    useAlerts.getState().set({ voiceLang: "da" });
    manifests[0] = { ...pack("da"), version: "1.0.1" };
    await syncPluginVoices(); // an update keeps the pick
    expect(useAlerts.getState().voiceLang).toBe("da");
  });
});
