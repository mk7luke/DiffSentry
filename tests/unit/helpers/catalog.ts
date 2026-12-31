type Catalog = { [key: string]: string | Catalog };

const PLURAL = /_(zero|one|two|few|many|other)$/;

function flatten(catalog: Catalog, prefix = ""): [string, string][] {
  return Object.entries(catalog).flatMap(([k, v]): [string, string][] =>
    typeof v === "string" ? [[prefix + k, v]] : flatten(v, `${prefix}${k}.`),
  );
}

const matches = (s: string, pattern: RegExp) =>
  [...new Set(Array.from(s.matchAll(pattern), (m) => m[1]))].sort().join("\n");

const placeholders = (s: string, key: string) => {
  const names = matches(s, /\{\{\s*(.*?)\s*\}\}/g).split("\n");
  // Some languages say "one file" or "a pair of files" without the number.
  return names.filter((n) => !(n === "count" && /_(zero|one|two)$/.test(key))).join();
};

// Commands and config keys live in code spans and are literal in every language.
const codeSpans = (s: string) => matches(s, /(`[^`\n]*`)/g);

export function catalogProblems(en: Catalog, other: Catalog): string[] {
  const english = new Map(flatten(en));
  const byBase = new Map<string, string>();
  for (const [key, value] of english) {
    const base = key.replace(PLURAL, "");
    // English `_one` may spell out "1", so plural forms are compared to `_other`.
    if (!byBase.has(base) || key.endsWith("_other")) byBase.set(base, value);
  }
  return flatten(other).flatMap(([key, value]) => {
    const source = byBase.get(key.replace(PLURAL, ""));
    if (source === undefined) return [`unknown key ${key}`];
    return [
      ...(placeholders(source, key) === placeholders(value, key) ? [] : [`placeholders differ in ${key}`]),
      ...(codeSpans(source) === codeSpans(value) ? [] : [`code spans differ in ${key}`]),
    ];
  });
}
