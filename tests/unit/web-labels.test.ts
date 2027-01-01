import { readFileSync } from "node:fs";
import path from "node:path";
import { createInstance } from "i18next";
import { expect, it } from "vitest";
import { parseImpactRange } from "../../src/api/impact-range.js";
import { impactRangeLabel } from "../../web/src/lib/labels.js";

const en = JSON.parse(readFileSync(path.resolve(__dirname, "../../web/src/locales/en.json"), "utf8"));
const i18n = createInstance();
void i18n.init({ lng: "en", resources: { en: { translation: en } }, initAsync: false });
const t = i18n.t as unknown as Parameters<typeof impactRangeLabel>[0];
const range = (r: { days: number | null; label: string }) => ({ ...r, since: null, until: "" });

// "365" and "365d" are both 365 days, with different labels.
it.each(["7d", "14d", "30d", "90d", "180d", "365d", "all", "max", "1", "45", "365", "900", ""])(
  "keeps the API's English for range %j",
  (raw) => {
    const r = range(parseImpactRange(raw));
    expect(impactRangeLabel(t, r, "rangeLabel")).toBe(r.label);
    expect(impactRangeLabel(t, r, "rangeInline")).toBe(r.label.toLowerCase());
  },
);

it("takes known ranges from the catalog and shows an unknown one as it is", () => {
  const keyOnly = ((key: string) => key) as unknown as typeof t;
  const label = (r: { days: number | null; label: string }) => impactRangeLabel(keyOnly, range(r), "rangeLabel");
  expect(["30d", "365d", "365", "all"].map((raw) => label(parseImpactRange(raw)))).toEqual([
    "impact.rangeLabel.days", "impact.rangeLabel.year", "impact.rangeLabel.days", "impact.rangeLabel.all",
  ]);
  expect(label({ days: 90, label: "This quarter" })).toBe("This quarter");
});
