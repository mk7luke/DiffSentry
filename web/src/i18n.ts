import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";
import { resolveLocale, setCurrentLocale } from "./lib/locale";
import { readStored, writeStored } from "./theme/theme";

declare module "i18next" {
  interface CustomTypeOptions {
    resources: { translation: typeof en };
  }
}

/** A key of locales/en.json, for labels in module-level constants. */
export type { ParseKeys as TKey } from "i18next";

// Adding locales/<tag>.json is all it takes to add a language.
const loaders = import.meta.glob<typeof en>(["./locales/*.json", "!./locales/en.json"], { import: "default" });
const pathOf = (locale: string) => `./locales/${locale}.json`;

export const LANG_KEY = "ds-lang";
export const availableLocales = ["en", ...Object.keys(loaders).map((path) => path.slice("./locales/".length, -".json".length))];
export type LangPref = "system" | (string & {});

const LOAD_TIMEOUT_MS = 3000;

let active: LangPref = "system";
let latest = 0;

/** The choice in effect, which is not the saved one if its file didn't load. */
export function getLangPref(): LangPref {
  return active;
}

async function apply(pref: LangPref): Promise<void> {
  const request = ++latest;
  const locale = resolveLocale(pref === "system" ? navigator.languages : [pref], availableLocales);
  if (!i18n.hasResourceBundle(locale, "translation")) {
    i18n.addResourceBundle(locale, "translation", await loaders[pathOf(locale)]());
  }
  if (request !== latest) return; // a newer choice was made while this one loaded
  active = pref;
  await i18n.changeLanguage(locale);
}

/** Switch language, then remember it. Rejects, changing nothing, if the language file can't be loaded. */
export async function setLangPref(pref: LangPref): Promise<void> {
  await apply(pref);
  if (active === pref) writeStored(LANG_KEY, pref);
}

/** Never rejects: a language that is slow to load replaces English when it arrives; one that fails leaves English. */
export async function initI18n(): Promise<void> {
  i18n.on("languageChanged", (locale) => {
    setCurrentLocale(locale);
    document.documentElement.lang = locale;
  });
  await i18n.use(initReactI18next).init({
    lng: "en",
    fallbackLng: "en",
    resources: { en: { translation: en } },
    interpolation: { escapeValue: false }, // React escapes
  });
  const saved = readStored(LANG_KEY);
  const pref = saved && availableLocales.includes(saved) ? saved : "system";
  if (pref !== "system") active = "en";
  const applied = apply(pref).catch((err) => console.warn("Language file failed to load; using English.", err));
  await Promise.race([applied, new Promise((resolve) => setTimeout(resolve, LOAD_TIMEOUT_MS))]);
}
