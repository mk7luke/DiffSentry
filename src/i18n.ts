import { createInstance, type TFunction } from "i18next";
import enCatalog from "./locales/en.json";

declare module "i18next" {
  interface CustomTypeOptions {
    resources: { translation: typeof enCatalog };
  }
}

export type Translator = TFunction;

// Register a new language here.
const resources = {
  en: { translation: enCatalog },
};

const i18n = createInstance();
void i18n.init({
  resources,
  fallbackLng: "en",
  initAsync: false,
  // Output is Markdown for GitHub, not HTML we build from strings.
  interpolation: { escapeValue: false },
});

export const en: Translator = i18n.getFixedT("en");

export function resolveLocale(language: unknown, available: string[] = Object.keys(resources)): string {
  if (typeof language !== "string") return "en";
  const tag = language.trim().toLowerCase();
  const exact = available.find((a) => a.toLowerCase() === tag);
  if (exact) return exact;
  const languageAndScript = (t: string) => {
    const locale = new Intl.Locale(t).maximize();
    return `${locale.language}-${locale.script}`;
  };
  try {
    const wanted = languageAndScript(tag);
    return available.find((a) => languageAndScript(a) === wanted) ?? "en";
  } catch {
    // Free text such as "not a tag!" is a valid `language` setting, just not a catalog.
    return "en";
  }
}

export function translatorFor(language: unknown): Translator {
  return i18n.getFixedT(resolveLocale(language));
}

/** The review prompt carries the instruction as a learning with this id. */
export const LANGUAGE_LEARNING_ID = "__lang__";

export function languageInstruction(language: unknown): string {
  if (typeof language !== "string") return "";
  const name = language.trim().replace(/\s+/g, " ");
  if (!name) return "";
  return `Write all prose in ${name}. Keep JSON keys, required section headings, enum values, code, identifiers, file paths and commands exactly as specified.`;
}
