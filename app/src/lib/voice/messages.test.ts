// Every message real drones send should be said by Ava alone once the pack
// has the clips gen.py records from messages.json. The fixture holds messages
// from ArduPilot copter + plane SITL runs and common ones from real flights.
import { describe, expect, it } from "vitest";
import { norm, type PackIndex } from "./clips";
import { planMessage, setPatterns, type Part } from "./messages";
import data from "./messages.json";
import phrases from "./phrases.json";
import real from "./__fixtures__/real-messages.json";
import bundled from "../../../public/voices/en/voice.json";

const patterns = data.patterns as Part[][];

/** What voices/gen.py records for English, as clip names = their text. */
function englishPack(): PackIndex {
  const clips: Record<string, string> = {};
  const add = (t: string) => {
    const n = norm(t);
    if (n) clips[n] ??= `clips/${n}.mp3`;
  };
  for (const n of Object.keys(bundled.clips)) add(n);
  for (const p of patterns) {
    if (p.every((x) => typeof x === "string")) add(p.join(""));
    else for (const x of p) if (typeof x === "string") add(x);
  }
  for (const w of data.words) add(w);
  for (const m of Object.values(phrases.modes)) add(m);
  for (let i = 0; i <= 99; i++) add(String(i));
  for (let i = 1; i <= 9; i++) add(String(i * 100)), add(String(i * 1000));
  for (const w of ["point", "thousand", "minus"]) add(w);
  return { format: 1, lang: "en", voice: "ava", name: "Ava", clips };
}

describe("autopilot messages in Ava's voice", () => {
  setPatterns(patterns);
  const pack = englishPack();
  const said = (text: string) => planMessage(pack, "en", text)?.map((f) => f.slice(6, -4));

  it("the pack shipped in the app has every clip it needs (recorded, not assumed)", () => {
    const shipped = bundled as unknown as PackIndex;
    const missing = [...real.sitl, ...real.curated].filter((t) => !planMessage(shipped, "en", t));
    expect(missing).toEqual([]);
  });

  it("says every message seen from ArduPilot SITL and common real ones, all of it", () => {
    const missing = [...real.sitl, ...real.curated].filter((t) => !planMessage(pack, "en", t));
    expect(missing).toEqual([]);
  });

  it("builds a message from its pieces, numbers spoken", () => {
    expect(said("PreArm: Waiting for RC")).toEqual(["prearm", "waiting for rc"]);
    expect(said("PreArm: GPS 1: Bad fix")).toEqual(["prearm", "gps", "1", "bad fix"]);
    expect(said("GPS 1: probing for u-blox at 230400 baud")?.join(" ")).toMatch(/^gps 1 probing for .*200 30 thousand 400 baud$/);
    expect(said("Arm: Land mode not armable")).toEqual(["arm", "land", "mode not armable"]);
    // The sign is said, never dropped.
    expect(said("PreArm: GPS -3: Bad fix")).toEqual(["prearm", "gps", "minus", "3", "bad fix"]);
    expect(said("Battery 1 is low 10.50V used 1500 mAh")?.join(" ")).toContain("point 5 0");
  });

  it("leaves what it can't say whole to another voice", () => {
    for (const t of real.gaps) expect(planMessage(pack, "en", t)).toBeNull();
    expect(planMessage(pack, "en", "Lua: my script says hello")).toBeNull();
    expect(planMessage(pack, "en", "PreArm: some brand new check")).toBeNull();
    expect(planMessage(pack, "en", "Node 0x7F1A offline")).toBeNull();
  });
});
