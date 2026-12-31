import { createInstance } from "i18next";
import { expect } from "vitest";
import enCatalog from "../../../src/locales/en.json";
import type { Translator } from "../../../src/i18n.js";

const wrap = (node: object): object =>
  Object.fromEntries(
    Object.entries(node).map(([k, v]) => [k, typeof v === "string" ? `⟦${v.replace(/\{\{[^}]+\}\}/g, "⟧$&⟦")}⟧` : wrap(v)]),
  );

const i18n = createInstance();
void i18n.init({
  resources: { en: { translation: wrap(enCatalog) } },
  lng: "en",
  initAsync: false,
  interpolation: { escapeValue: false },
});

/** English with catalog text wrapped in ⟦…⟧ and placeholder values left outside, so they get checked too. */
export const fakeT: Translator = i18n.getFixedT("en");

/** A second language, marked ⟪…⟫, for telling two translated outputs apart. */
export const otherT = ((...args: Parameters<Translator>) =>
  (fakeT(...args) as string).replace(/⟦/g, "⟪").replace(/⟧/g, "⟫")) as Translator;

/** No letters outside ⟦…⟧ except hidden markers, HTML, code spans, link targets and `allowed`. */
export function expectAllTranslated(output: string, allowed: string[] = []): void {
  expect(output).toContain("⟦");
  const rest0 = output.replace(/⟦[^⟦⟧]*⟧/g, " ");
  let rest = rest0
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?[a-z][^<>]*>/gi, " ")
    .replace(/```\w*/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\]\([^)\n]*\)/g, " ");
  for (const data of [...allowed].sort((a, b) => b.length - a.length)) rest = rest.split(data).join(" ");
  expect(rest.match(/\p{L}+/gu) ?? []).toEqual([]);
}
