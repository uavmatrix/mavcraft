import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import branding from "./branding.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import it from "./locales/it.json";
import nl from "./locales/nl.json";
import pl from "./locales/pl.json";
import pt from "./locales/pt.json";
import ru from "./locales/ru.json";
import tr from "./locales/tr.json";
import zhHans from "./locales/zh-Hans.json";
import zhHant from "./locales/zh-Hant.json";
import { LANGUAGE_KEY, LANGUAGES, initialLanguage, isLangCode, type LangCode } from "./lib/language";

// Settings areas keep their strings in their own file, locales/<lang>/<area>.json,
// reached as t("<area>.<key>"). That keeps one big file from collecting every
// change.
const areas = import.meta.glob<{ default: Record<string, unknown> }>("./locales/*/*.json", { eager: true });

const roots: Record<LangCode, Record<string, unknown>> = {
  en,
  es,
  it,
  nl,
  pl,
  pt,
  ru,
  tr,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
};

function translationFor(code: LangCode): Record<string, unknown> {
  const out: Record<string, unknown> = { ...roots[code] };
  for (const [path, mod] of Object.entries(areas)) {
    const parts = path.split("/");
    if (parts[parts.length - 2] !== code) continue;
    out[parts[parts.length - 1].slice(0, -".json".length)] = mod.default;
  }
  return out;
}

function savedLanguage(): string | null {
  try {
    return globalThis.localStorage?.getItem(LANGUAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

// First run: the system language if it has a locale, else English. Once the
// user picks one in Settings, that choice is kept.
const startLang = initialLanguage(savedLanguage(), globalThis.navigator?.languages);

void i18n.use(initReactI18next).init({
  resources: Object.fromEntries(LANGUAGES.map((l) => [l.code, { translation: translationFor(l.code) }])),
  lng: startLang,
  fallbackLng: "en",
  interpolation: { escapeValue: false, defaultVariables: { appName: branding.name } },
  returnNull: false,
});
setHtmlLang(startLang);

function setHtmlLang(code: LangCode) {
  if (typeof document !== "undefined") document.documentElement.lang = code;
}

/** Switch the UI language and remember the choice for next time. */
export function setLanguage(code: LangCode) {
  if (!isLangCode(code)) return;
  try {
    globalThis.localStorage?.setItem(LANGUAGE_KEY, code);
  } catch {
    /* storage unavailable */
  }
  void i18n.changeLanguage(code);
  setHtmlLang(code);
}

export default i18n;
