import { createInstance } from "i18next";
import { expect } from "vitest";
import enCatalog from "../../../src/locales/en.json";
import type { Translator } from "../../../src/i18n.js";

const wrap = (node: object): object =>
  Object.fromEntries(
    Object.entries(node).map(([k, v]) => [k, typeof v === "string" ? `⟦${v}⟧` : wrap(v)]),
  );

const i18n = createInstance();
void i18n.init({
  resources: { en: { translation: wrap(enCatalog) } },
  lng: "en",
  initAsync: false,
  interpolation: { escapeValue: false },
});

/** English with every catalog string wrapped in ⟦…⟧, placeholders still filled. */
export const fakeT: Translator = i18n.getFixedT("en");

/** No letters outside ⟦…⟧ except hidden markers, HTML, code spans, link targets and `allowed`. */
export function expectAllTranslated(output: string, allowed: string[] = []): void {
  expect(output).toContain("⟦");
  let rest = output;
  // Innermost first: a translated value can sit inside a translated sentence.
  for (let prev = ""; prev !== rest; ) {
    prev = rest;
    rest = rest.replace(/⟦[^⟦⟧]*⟧/g, " ");
  }
  rest = rest
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?[a-z][^<>]*>/gi, " ")
    .replace(/```\w*/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\]\([^)\n]*\)/g, " ");
  for (const data of [...allowed].sort((a, b) => b.length - a.length)) rest = rest.split(data).join(" ");
  expect(rest.match(/\p{L}+/gu) ?? []).toEqual([]);
}
