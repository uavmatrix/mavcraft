import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import branding from "./branding.json";
import en from "./locales/en.json";
import de from "./locales/de.json";
import fi from "./locales/fi.json";
import fil from "./locales/fil.json";
import fr from "./locales/fr.json";
import hi from "./locales/hi.json";
import id from "./locales/id.json";
import ja from "./locales/ja.json";
import ko from "./locales/ko.json";
import sv from "./locales/sv.json";
import da from "./locales/da.json";
import cs from "./locales/cs.json";
import he from "./locales/he.json";
import ar from "./locales/ar.json";
import el from "./locales/el.json";
import hu from "./locales/hu.json";
import nb from "./locales/nb.json";
import ro from "./locales/ro.json";
import sk from "./locales/sk.json";
import bg from "./locales/bg.json";
import hr from "./locales/hr.json";
import srLatn from "./locales/sr-Latn.json";
import lt from "./locales/lt.json";
import ms from "./locales/ms.json";
import th from "./locales/th.json";
import uk from "./locales/uk.json";
import vi from "./locales/vi.json";
import es from "./locales/es.json";
import it from "./locales/it.json";
import nl from "./locales/nl.json";
import pl from "./locales/pl.json";
import pt from "./locales/pt.json";
import ru from "./locales/ru.json";
import tr from "./locales/tr.json";
import zhHans from "./locales/zh-Hans.json";
import zhHant from "./locales/zh-Hant.json";
import { isolate, setRtl } from "./lib/bidi";
import { isMobile } from "./lib/device";
import { LANGUAGE_KEY, LANGUAGES, initialLanguage, isLangCode, isRtl, type LangCode } from "./lib/language";
import { forTouch } from "./lib/touchWords";

// Settings areas keep their strings in their own file, locales/<lang>/<area>.json,
// reached as t("<area>.<key>"). That keeps one big file from collecting every
// change.
const areas = import.meta.glob<{ default: Record<string, unknown> }>("./locales/*/*.json", { eager: true });

const roots: Record<LangCode, Record<string, unknown>> = {
  en,
  es,
  fr,
  de,
  it,
  nl,
  pl,
  pt,
  fi,
  ru,
  uk,
  tr,
  hi,
  th,
  vi,
  id,
  ms,
  fil,
  ja,
  ko,
  sv,
  da,
  nb,
  cs,
  sk,
  hu,
  ro,
  bg,
  hr,
  "sr-Latn": srLatn,
  lt,
  el,
  he,
  ar,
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
  return isMobile ? forTouch(code, out) : out;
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

i18n.on("languageChanged", (code) => setRtl(isRtl(code)));
void i18n.use(initReactI18next).init({
  resources: Object.fromEntries(LANGUAGES.map((l) => [l.code, { translation: translationFor(l.code) }])),
  lng: startLang,
  fallbackLng: "en",
  // React escapes HTML itself: `escape` is only used to keep values readable in right-to-left languages.
  interpolation: { escapeValue: true, escape: (v) => isolate(String(v)), defaultVariables: { appName: branding.name } },
  returnNull: false,
});
setHtmlLang(startLang);

function setHtmlLang(code: LangCode) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = code;
  document.documentElement.dir = isRtl(code) ? "rtl" : "ltr";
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
