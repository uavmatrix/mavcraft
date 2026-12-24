import { describe, expect, it } from "vitest";
import { LANGUAGES, type LangCode } from "./language";
import { forTouch, TOUCH_KEYS } from "./touchWords";

const files = import.meta.glob<{ default: Record<string, unknown> }>("../locales/**/*.json", { eager: true });

/** A language's texts, put together the way i18n.ts does. */
function tree(code: LangCode): Record<string, unknown> {
  const out: Record<string, unknown> = { ...files[`../locales/${code}.json`].default };
  for (const [path, mod] of Object.entries(files)) {
    const area = path.match(new RegExp(`/${code}/(\\w+)\\.json$`))?.[1];
    if (area) out[area] = mod.default;
  }
  return out;
}
const read = (t: Record<string, unknown>, key: string) => key.split(".").reduce<unknown>((at, p) => (at as Record<string, unknown> | undefined)?.[p], t);

/** Words that only mean a mouse (but Turkish "yükseklik" is a height and "değişiklik" a change). Arabic, Hebrew, Chinese and Ukrainian say "press" for both, so only the right button counts there. */
const MOUSE =
  /click|щрак|spustel|pelės|clic(?!k)|cliqu|(?<!kse|şi)klik|klick|κλικ|клик|щ[её]л[кч]|клац|kattint|tıkla|nhấp|chuột|hiiren|muisknop|praw(?:y|ym)\b|botão direito|правой|правою|क्लिक|คลิก|クリック|클릭|右键|右鍵|أيمن|ימנית/i;

describe("texts on a touch screen", () => {
  it.each(LANGUAGES.map((l) => l.code))("%s: no listed text mentions a click", (code) => {
    const base = tree(code);
    const before = JSON.stringify(base);
    const touch = forTouch(code, base);
    for (const key of TOUCH_KEYS) {
      const [from, to] = [read(base, key), read(touch, key)];
      expect(typeof from, key).toBe("string");
      expect(to, key).not.toMatch(MOUSE);
      const holes = (s: unknown) => String(s).match(/{{\w+}}/g) ?? [];
      expect(holes(to), key).toEqual(holes(from));
    }
    // The desktop keeps its texts, and so does everything not listed.
    expect(JSON.stringify(base)).toBe(before);
    expect(read(touch, "nav.fly")).toBe(read(base, "nav.fly"));
  });

  it("words them as people say it", () => {
    const say = (code: LangCode, key: string) => read(forTouch(code, tree(code)), key);
    expect(say("en", "mapDraw.waypointFirst")).toBe("Tap the map to place the first point");
    expect(say("en", "mapDraw.line.last")).toBe("Tap more points, or double-tap the last one to finish");
    expect(say("en", "gadget.btn.empty")).toBe("Press and hold to add a button");
    expect(say("nb", "gadget.btn.empty")).toBe("Hold inne for å legge til en knapp");
    expect(say("it", "mapDraw.waypointFirst")).toBe("Tocca la mappa per posizionare il primo waypoint");
  });
});
