// Every translation key the code asks for must exist in English, so a missing
// string shows as text, not as a raw key like "safety.speedJump.title".
import { describe, expect, it } from "vitest";
import base from "./en.json";

type Tree = { [k: string]: unknown };

// English as the app loads it: en.json plus each en/<area>.json under its own name.
const areas = import.meta.glob<{ default: Tree }>("./en/*.json", { eager: true });
const en: Tree = { ...(base as Tree) };
for (const [path, mod] of Object.entries(areas)) {
  en[path.split("/").pop()!.slice(0, -".json".length)] = mod.default;
}

function leaf(key: string): unknown {
  let node: unknown = en;
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Tree)[part];
  }
  return node;
}

// A key has English when it, or its plural forms, holds something. Lists and
// objects count too (returnObjects).
function hasText(key: string): boolean {
  return [key, `${key}_one`, `${key}_other`, `${key}_zero`].some((k) => {
    const v = leaf(k);
    return v !== undefined && v !== null && v !== "";
  });
}

// Keys already used in code without English text when this check was added.
// They render as raw keys today. Add English for one, then delete it here; the
// last test fails if a listed key gets its text, so this list only shrinks.
const KNOWN_MISSING = new Set<string>([]);

const sources = import.meta.glob<string>("../**/*.{ts,tsx}", { eager: true, query: "?raw", import: "default" });

// Literal keys passed to t("…") or t('…'). Keys built at run time (with ${…}) are
// not checked here. Calls with a defaultValue fall back on purpose and are skipped.
const CALL = /\bt\(\s*(["'])([A-Za-z][\w-]*(?:\.[\w-]+)*)\1/g;

describe("translation keys", () => {
  it("has English text for every literal t() key in the app", () => {
    const missing: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      if (file.endsWith("i18nKeys.test.ts")) continue;
      for (const m of text.matchAll(CALL)) {
        const key = m[2];
        const lineEnd = text.indexOf("\n", m.index!);
        if (/defaultValue/.test(text.slice(m.index!, lineEnd < 0 ? undefined : lineEnd))) continue;
        if (!hasText(key) && !KNOWN_MISSING.has(key)) missing.push(`${key}  (${file.replace(/^\.\.\//, "")})`);
      }
    }
    expect(missing, missing.join("\n")).toEqual([]);
  });

  it("lists in KNOWN_MISSING only keys that still have no English text", () => {
    const fixed = [...KNOWN_MISSING].filter((key) => hasText(key));
    expect(fixed, "remove these from KNOWN_MISSING").toEqual([]);
  });

  it("has title, body and ok in English for every confirm dialog key", () => {
    const safety = import.meta.glob<string>("../lib/safety.ts", { eager: true, query: "?raw", import: "default" });
    const text = Object.values(safety)[0];
    const keys = new Set([...text.matchAll(/key:\s*"([A-Za-z]\w*)"/g)].map((m) => m[1]));
    const missing: string[] = [];
    for (const key of keys) {
      for (const part of ["title", "body", "ok"]) {
        if (typeof leaf(`safety.${key}.${part}`) !== "string") missing.push(`safety.${key}.${part}`);
      }
    }
    expect(missing, missing.join("\n")).toEqual([]);
  });
});
