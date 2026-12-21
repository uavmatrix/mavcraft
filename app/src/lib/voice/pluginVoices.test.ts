import { describe, expect, it } from "vitest";
import { readIndex } from "./pluginVoices";
import { addPack, packFor, removePacks, type PackIndex } from "./clips";

const bytes = (o: unknown) => new TextEncoder().encode(JSON.stringify(o)).buffer as ArrayBuffer;
const pack = (lang: string, source: string) => ({
  index: { format: 1, lang, voice: "v", name: "Ava", clips: {} } as PackIndex,
  source,
  read: async () => new ArrayBuffer(0),
});

describe("plugin voices", () => {
  it("reads a voice.json and drops clip paths that leave the clips folder", () => {
    const i = readIndex(bytes({ format: 1, clips: { armed: "clips/a1.mp3", bad: "../plugin.toml", deep: "clips/a/b.mp3" } }), "de")!;
    expect(i.lang).toBe("de");
    expect(i.clips).toEqual({ armed: "clips/a1.mp3" });
    expect(readIndex(bytes({ format: 2, clips: {} }), "de")).toBeNull();
    expect(readIndex(new TextEncoder().encode("not json").buffer as ArrayBuffer, "de")).toBeNull();
  });

  it("prefers a plugin's voice over the built-in one, and falls back when it stops", () => {
    addPack(pack("en", "builtin"));
    addPack(pack("en", "plugin:x/ava@1.0.0"));
    expect(packFor("en")?.source).toBe("plugin:x/ava@1.0.0");
    removePacks("plugin:x/ava@1.0.0");
    expect(packFor("en")?.source).toBe("builtin");
    expect(packFor("de")).toBeUndefined();
  });
});
