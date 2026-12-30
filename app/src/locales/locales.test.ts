// Every UI string English has must exist in every other language. A PR that
// adds English text without translating it fails here, so no language ever
// falls back to English for new text.
import { describe, expect, it } from "vitest";
import { LANGUAGES } from "../lib/language";

const roots = import.meta.glob<string>("./*.json", { eager: true, query: "?raw", import: "default" });
const areas = import.meta.glob<string>("./*/*.json", { eager: true, query: "?raw", import: "default" });

const PLURAL = /_(zero|one|two|few|many|other)$/;

type Leaves = Map<string, unknown>;

function flatten(v: unknown, prefix: string, out: Leaves) {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, child] of Object.entries(v)) flatten(child, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out.set(prefix, v);
  }
}

/** Keys that appear twice in the same JSON object: JSON.parse keeps only the last one. */
function duplicateKeys(text: string): string[] {
  const dups: string[] = [];
  const stack: { keys: Set<string>; isObject: boolean; expectKey: boolean }[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.isObject && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) dups.push(key);
        top.keys.add(key);
        top.expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === "{") stack.push({ keys: new Set(), isObject: true, expectKey: true });
    else if (c === "[") stack.push({ keys: new Set(), isObject: false, expectKey: false });
    else if (c === "}" || c === "]") stack.pop();
    else if (c === ",") {
      const top = stack[stack.length - 1];
      if (top?.isObject) top.expectKey = true;
    }
    i++;
  }
  return dups;
}

function load(code: string): { leaves: Leaves; dups: string[] } {
  const leaves: Leaves = new Map();
  const dups: string[] = [];
  const root = roots[`./${code}.json`];
  if (root !== undefined) {
    flatten(JSON.parse(root), "", leaves);
    dups.push(...duplicateKeys(root).map((k) => `${code}.json: ${k}`));
  }
  for (const [path, text] of Object.entries(areas)) {
    const [, dir, file] = path.split("/");
    if (dir !== code) continue;
    const area = file.slice(0, -".json".length);
    // An area file replaces a root key of the same name (see i18n.ts).
    for (const k of [...leaves.keys()]) if (k === area || k.startsWith(`${area}.`)) leaves.delete(k);
    flatten(JSON.parse(text), area, leaves);
    dups.push(...duplicateKeys(text).map((k) => `${code}/${file}: ${k}`));
  }
  return { leaves, dups };
}

// Placeholders the code always passes for a key although the English text doesn't use them.
const ALSO_PASSED: Record<string, string[]> = {
  "status.f.batTemp": ["{{n}}"], // battery number, lib/status.ts
};

const placeholders = (s: string) => new Set(s.match(/\{\{\s*[\w.]+\s*\}\}/g)?.map((p) => p.replace(/\s/g, "")) ?? []);

const en = load("en").leaves;

/** The keys a language must have: every English key, with plural groups expanded to that language's plural forms. */
function requiredKeys(code: string): Map<string, string> {
  const need = new Map<string, string>(); // key -> English key it comes from
  const cats = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
  const groups = new Set<string>();
  for (const k of en.keys()) {
    const m = k.match(PLURAL);
    // A plural group always has an _other form; "fw_dfu_many" alone is just a name.
    if (!m || !en.has(`${k.slice(0, -m[0].length)}_other`)) {
      need.set(k, k);
      continue;
    }
    const base = k.slice(0, -m[0].length);
    if (groups.has(base)) continue;
    groups.add(base);
    for (const c of cats) need.set(`${base}_${c}`, en.has(`${base}_${c}`) ? `${base}_${c}` : `${base}_other`);
    // i18next uses _zero for count 0 in every language, so an English _zero text needs a translation too.
    if (en.has(`${base}_zero`)) need.set(`${base}_zero`, `${base}_zero`);
  }
  return need;
}

describe("locales", () => {
  it("have no duplicate keys", () => {
    const dups = LANGUAGES.flatMap((l) => load(l.code).dups);
    expect(dups).toEqual([]);
  });

  // When an English text gains a file type or a stream format, the translations have to say so too:
  // people read there which files and streams MavCraft takes.
  it("name the same file types and stream formats as the English", () => {
    const FORMATS = /(?<![\w.])\.[a-z][a-z0-9]{1,6}\b|\b(?:MPEG-TS|MJPEG|RTP)\b/g;
    const missing: string[] = [];
    for (const { code } of LANGUAGES) {
      if (code === "en") continue;
      const { leaves } = load(code);
      for (const [key, want] of en) {
        const got = leaves.get(key);
        if (typeof want !== "string" || typeof got !== "string") continue;
        for (const f of new Set(want.match(FORMATS) ?? [])) if (!got.includes(f)) missing.push(`${code} ${key}: ${f}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("say how much of an EU or UK operator number is broadcast", () => {
    for (const { code } of LANGUAGES) {
      const { leaves } = load(code);
      for (const key of ["remoteId.setup.operatorIdHelp.eu", "remoteId.setup.operatorIdHelp.other"]) {
        expect(leaves.get(key), `${code} ${key}`).toContain("16");
      }
    }
  });

  for (const { code, name } of LANGUAGES) {
    if (code === "en") continue;
    it(`${name} (${code}) has every English string`, () => {
      const { leaves } = load(code);
      const missing: string[] = [];
      const badType: string[] = [];
      const badPlaceholder: string[] = [];
      for (const [key, enKey] of requiredKeys(code)) {
        const want = en.get(enKey);
        if (!leaves.has(key)) {
          missing.push(key);
          continue;
        }
        const got = leaves.get(key);
        if (typeof want === "string") {
          if (typeof got !== "string") badType.push(key);
          else {
            // A translation may drop {{count}} in a singular form ("one file"), but never invents a placeholder.
            const allowed = placeholders(want);
            for (const p of ALSO_PASSED[enKey] ?? []) allowed.add(p);
            if (PLURAL.test(key)) allowed.add("{{count}}"); // plural forms always get count
            for (const p of placeholders(got)) if (!allowed.has(p)) badPlaceholder.push(`${key}: ${p}`);
          }
        } else if (Array.isArray(want)) {
          if (!Array.isArray(got) || got.length !== want.length) badType.push(key);
        }
      }
      const hint = `Add these keys to app/src/locales/${code}.json or app/src/locales/${code}/<area>.json, translated.`;
      expect(missing, `${missing.length} strings missing in ${name}. ${hint}`).toEqual([]);
      expect(badType, `wrong value type in ${name}`).toEqual([]);
      expect(badPlaceholder, `${name} uses placeholders English doesn't have`).toEqual([]);
    });
  }

  // "Tools › Logs" in a help text must use the name the tab or drawer has on screen in that language.
  it("name tabs and drawers in menu paths as the screen does", () => {
    const wrong: string[] = [];
    const labels = [...en].filter(([k, v]) => /^(nav|drawer)\.\w+$/.test(k) && typeof v === "string") as [string, string][];
    for (const { code } of LANGUAGES) {
      if (code === "en") continue;
      const { leaves } = load(code);
      for (const [key, text] of en) {
        const got = leaves.get(key);
        // Chapters on ardupilot.org ("Plane › Quicktune") aren't places in the app.
        if (typeof text !== "string" || typeof got !== "string" || !text.includes("›") || text.includes("ardupilot.org")) continue;
        const enParts = text.split("›");
        const parts = got.split("›");
        // A translation that words the path differently can't be compared piece by piece.
        if (enParts.length !== parts.length) continue;
        enParts.slice(0, -1).forEach((part, i) => {
          const hit = labels.filter(([, v]) => new RegExp(`(^|\\W)${v}$`).test(part.trimEnd())).sort((a, b) => b[1].length - a[1].length)[0];
          if (!hit) return;
          const want = String(leaves.get(hit[0]));
          const said = parts[i].replace(/[\s"”»“’]+$/, "");
          if (!said.toLowerCase().endsWith(want.toLowerCase())) wrong.push(`${code} ${key}: "${said.slice(-30).trim()} ›" should be "${want} ›"`);
        });
        // The last place has the rest of the sentence behind it: compared where punctuation ends its name.
        const last = enParts[enParts.length - 1].trimStart();
        const end = labels.filter(([, v]) => last.startsWith(v) && /^($|[.,;:!?()"”])/.test(last.slice(v.length))).sort((a, b) => b[1].length - a[1].length)[0];
        if (!end) continue;
        const want = String(leaves.get(end[0]));
        const said = parts[parts.length - 1].trimStart();
        if (!said.toLowerCase().startsWith(want.toLowerCase())) wrong.push(`${code} ${key}: "› ${said.slice(0, 30).trim()}" should be "› ${want}"`);
      }
    }
    expect(wrong).toEqual([]);
  });

  // The mode picker lists every mode of one autopilot side by side: two of them with one name can't be told apart.
  const MODE_LISTS: Record<string, string[]> = {
    "ArduPilot copter": ["STABILIZE", "ACRO", "ALT_HOLD", "AUTO", "GUIDED", "LOITER", "RTL", "CIRCLE", "LAND", "DRIFT", "SPORT", "FLIP", "AUTOTUNE", "POSHOLD", "BRAKE", "THROW", "AVOID_ADSB", "GUIDED_NOGPS", "SMART_RTL", "FLOWHOLD", "FOLLOW", "ZIGZAG", "SYSTEMID", "AUTOROTATE", "AUTO_RTL"],
    "ArduPilot plane": ["MANUAL", "CIRCLE", "STABILIZE", "TRAINING", "ACRO", "FBWA", "FBWB", "CRUISE", "AUTOTUNE", "AUTO", "RTL", "LOITER", "TAKEOFF", "AVOID_ADSB", "GUIDED", "QSTABILIZE", "QHOVER", "QLOITER", "QLAND", "QRTL", "QAUTOTUNE", "QACRO", "THERMAL", "LOITER_ALT_QLAND"],
    "ArduPilot rover": ["MANUAL", "ACRO", "STEERING", "HOLD", "LOITER", "FOLLOW", "SIMPLE", "DOCK", "CIRCLE", "AUTO", "RTL", "SMART_RTL", "GUIDED"],
    PX4: ["MANUAL", "ALTCTL", "POSCTL", "POSCTL_SLOW", "MISSION", "HOLD", "RTL", "ACRO", "OFFBOARD", "STABILIZED", "TAKEOFF", "LAND", "FOLLOW_TARGET", "PRECLAND", "ORBIT", "VTOL_TAKEOFF", "TERMINATION", "ALTITUDE_CRUISE"],
  };
  it("give the modes of one autopilot different names, also from Hold", () => {
    const same: string[] = [];
    for (const { code } of LANGUAGES) {
      const { leaves } = load(code);
      for (const [who, modes] of Object.entries(MODE_LISTS)) {
        const seen = new Map<string, string>();
        // Hold is also a flight button beside the modes, whatever the autopilot.
        for (const m of new Set([...modes, "HOLD"])) {
          const name = String(leaves.get(`mode.${m}`)).toLowerCase();
          const other = seen.get(name);
          if (other) same.push(`${code}, ${who}: ${other} and ${m} are both "${name}"`);
          else seen.set(name, m);
        }
      }
    }
    expect(same).toEqual([]);
  });

  // Finnish once showed an armed drone with its word for "disarmed", and had
  // both words swapped in another place.
  it("tell an armed drone from a disarmed one", () => {
    const wrong: string[] = [];
    for (const { code } of LANGUAGES) {
      const { leaves } = load(code);
      const word = (k: string) => String(leaves.get(k)).toLowerCase();
      const armed = ["actions.armed", "fleet.armedShort", "fleet.what.armed", "status.armedYes"];
      const disarmed = ["actions.disarmed", "fleet.disarmedShort", "fleet.what.disarmed", "status.armedNo"];
      for (const a of armed)
        for (const d of disarmed) if (word(a).includes(word(d))) wrong.push(`${code}: ${a} "${word(a)}" says ${d} "${word(d)}"`);
    }
    expect(wrong).toEqual([]);
  });
});
