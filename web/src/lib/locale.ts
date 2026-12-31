// No package imports here: tests/unit loads this file without web/node_modules.

function matchLocale(wanted: string, available: readonly string[]): string | undefined {
  const exact = available.find((a) => a.toLowerCase() === wanted.toLowerCase());
  if (exact) return exact;
  // Script matters: zh and zh-Hans can read zh-CN, zh-TW can't.
  const languageAndScript = (tag: string) => {
    const locale = new Intl.Locale(tag).maximize();
    return `${locale.language}-${locale.script}`;
  };
  try {
    const target = languageAndScript(wanted);
    return available.find((a) => languageAndScript(a) === target);
  } catch {
    return undefined; // not a language tag
  }
}

/** The first wanted language that is available, else English. */
export function resolveLocale(wanted: readonly string[], available: readonly string[]): string {
  for (const tag of wanted) {
    const match = matchLocale(tag, available);
    if (match) return match;
  }
  return "en";
}

// Kept here, not read from i18next, so lib/format.ts stays free of packages too.
let current = "en";

/** The active language, for `Intl` and `toLocaleString`. */
export function currentLocale(): string {
  return current;
}

/** Called by i18n.ts when the language changes. */
export function setCurrentLocale(locale: string): void {
  current = locale;
}
