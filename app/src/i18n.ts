import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import branding from "./branding.json";
import en from "./locales/en.json";

// English only for now; every UI string still goes through t() so adding a
// language is a new file in ./locales.
void i18n.use(initReactI18next).init({
  resources: { en: { translation: en } },
  lng: "en",
  fallbackLng: "en",
  interpolation: { escapeValue: false, defaultVariables: { appName: branding.name } },
  returnNull: false,
});

export default i18n;
