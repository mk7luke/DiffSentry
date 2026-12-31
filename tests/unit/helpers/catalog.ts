type Catalog = { [key: string]: string | Catalog };

const PLURAL = /_(zero|one|two|few|many|other)$/;

function flatten(catalog: Catalog, prefix = ""): [string, string][] {
  return Object.entries(catalog).flatMap(([k, v]): [string, string][] =>
    typeof v === "string" ? [[prefix + k, v]] : flatten(v, `${prefix}${k}.`),
  );
}

const placeholders = (s: string) =>
  [...new Set(Array.from(s.matchAll(/\{\{\s*(.*?)\s*\}\}/g), (m) => m[1]))].sort().join();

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
    return placeholders(source) === placeholders(value) ? [] : [`placeholders differ in ${key}`];
  });
}
