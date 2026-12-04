import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import branding from "./branding.json";
import en from "./locales/en.json";

// Settings areas keep their strings in their own file, locales/en/<area>.json,
// reached as t("<area>.<key>"). That keeps one big file from collecting every
// change.
const areas = import.meta.glob<{ default: Record<string, unknown> }>("./locales/en/*.json", { eager: true });
const enAll: Record<string, unknown> = { ...en };
for (const [path, mod] of Object.entries(areas)) {
  const name = path.slice(path.lastIndexOf("/") + 1, -".json".length);
  enAll[name] = mod.default;
}

// English only for now; every UI string still goes through t() so adding a
// language is a new file in ./locales.
void i18n.use(initReactI18next).init({
  resources: { en: { translation: enAll } },
  lng: "en",
  fallbackLng: "en",
  interpolation: { escapeValue: false, defaultVariables: { appName: branding.name } },
  returnNull: false,
});

export default i18n;
