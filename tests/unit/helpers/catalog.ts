type Catalog = { [key: string]: string | Catalog };

const PLURAL = /_(zero|one|two|few|many|other)$/;

function flatten(catalog: Catalog, prefix = ""): [string, string][] {
  return Object.entries(catalog).flatMap(([k, v]): [string, string][] =>
    typeof v === "string" ? [[prefix + k, v]] : flatten(v, `${prefix}${k}.`),
  );
}

const matches = (s: string, pattern: RegExp) =>
  [...new Set(Array.from(s.matchAll(pattern), (m) => m[1]))].sort().join("\n");

const placeholders = (s: string) => matches(s, /\{\{\s*(.*?)\s*\}\}/g);
const withoutCount = (names: string) => names.split("\n").filter((n) => n.split(",")[0] !== "count").join("\n");

// Markup and code that is literal in every language.
const LITERALS = {
  "code spans": /(`[^`\n]*`)/g,
  "code tags": /(<(code|kbd|mono)>[^<]*<\/\2>)/g,
  "alert markers": /(\[!\w+\])/g,
  // Includes the dashboard's <Trans> tags, which may be numbered.
  "HTML tags": /(<\/?[a-z\d][^<>]*>)/gi,
  "table separators": /^(\|[ :|-]*-[ :|-]*)$/gm,
};

/** Forms that stand for a single number, so "one file" is right without it. Russian `one` also covers 21. */
function singleNumberForms(rules: Intl.PluralRules): Set<string> {
  const uses = new Map<string, number>();
  for (let n = 0; n <= 200; n++) {
    const form = rules.select(n);
    uses.set(form, (uses.get(form) ?? 0) + 1);
  }
  return new Set([...uses].filter(([, count]) => count === 1).map(([form]) => form));
}

export function catalogProblems(en: Catalog, other: Catalog, locale: string): string[] {
  // i18next looks a language up by its canonical tag, so pt-br.json would never be used.
  const canonical = Intl.getCanonicalLocales(locale)[0];
  const misnamed = locale === canonical ? [] : [`file name should be ${canonical}.json`];
  const english = new Map(flatten(en));
  const byBase = new Map<string, string>();
  for (const [key, value] of english) {
    const base = key.replace(PLURAL, "");
    // English `_one` may spell out "1", so plural forms are compared to `_other`.
    if (!byBase.has(base) || key.endsWith("_other")) byBase.set(base, value);
  }
  const rules = new Intl.PluralRules(locale);
  const single = singleNumberForms(rules);
  const translated = new Map(flatten(other));
  const pluralBases = new Set([...translated.keys()].filter((k) => PLURAL.test(k)).map((k) => k.replace(PLURAL, "")));
  const missing = [...pluralBases]
    .filter((base) => byBase.has(base))
    .flatMap((base) => rules.resolvedOptions().pluralCategories.map((form) => `${base}_${form}`))
    .filter((key) => !translated.has(key))
    .map((key) => `missing plural form ${key}`);
  const differing = [...translated].flatMap(([key, value]) => {
    const source = byBase.get(key.replace(PLURAL, ""));
    if (source === undefined) return [`unknown key ${key}`];
    const names = single.has(PLURAL.exec(key)?.[1] ?? "") ? (s: string) => withoutCount(placeholders(s)) : placeholders;
    return [
      ...(names(source) === names(value) ? [] : [`placeholders differ in ${key}`]),
      ...Object.entries(LITERALS)
        .filter(([, pattern]) => matches(source, pattern) !== matches(value, pattern))
        .map(([what]) => `${what} differ in ${key}`),
    ];
  });
  return [...misnamed, ...missing, ...differing];
}
