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

/** Rejects on failure or after LOAD_TIMEOUT_MS. A file that arrives later is ignored. */
function loadCatalog(locale: string): Promise<typeof en> {
  const timeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error(`Timed out loading language file ${locale}`)), LOAD_TIMEOUT_MS);
  });
  return Promise.race([loaders[pathOf(locale)](), timeout]);
}

async function apply(pref: LangPref): Promise<void> {
  const request = ++latest;
  const locale = resolveLocale(pref === "system" ? navigator.languages : [pref], availableLocales);
  if (!i18n.hasResourceBundle(locale, "translation")) {
    try {
      i18n.addResourceBundle(locale, "translation", await loadCatalog(locale));
    } catch (err) {
      if (request === latest) throw err;
    }
  }
  if (request !== latest) return; // a newer choice was made while this one loaded
  active = pref;
  await i18n.changeLanguage(locale);
}

/** Switch language, then remember it. Rejects, changing nothing, if the language file can't be loaded in time. */
export async function setLangPref(pref: LangPref): Promise<void> {
  await apply(pref);
  if (active === pref) writeStored(LANG_KEY, pref);
}

/**
 * Never rejects. If the language file fails or is slow, this visit stays in English:
 * switching after the first paint would remount the page and lose typed text.
 */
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
  await apply(pref).catch((err) => console.warn("Language file failed to load; using English.", err));
}
