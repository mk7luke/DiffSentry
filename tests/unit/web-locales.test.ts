import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { catalogProblems } from "./helpers/catalog.js";

const dir = path.resolve(__dirname, "../../web/src/locales");
const load = (file: string) => JSON.parse(readFileSync(path.join(dir, file), "utf8"));

describe("dashboard locale catalogs", () => {
  it("match en.json", () => {
    const others = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "en.json");
    const problems = others.flatMap((f) =>
      catalogProblems(load("en.json"), load(f), path.basename(f, ".json")).map((p) => `${f}: ${p}`),
    );
    expect(problems).toEqual([]);
  });
});

// <Trans> closes a void element at once, so a tag named like one loses its text and link.
const VOID_TAG = /<\/?(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)\b[^>]*>/gi;

describe("dashboard <Trans> tags", () => {
  it.each(readdirSync(dir).filter((f) => f.endsWith(".json")))("are not named after a void element in %s", (file) => {
    const tags = JSON.stringify(load(file)).match(VOID_TAG) ?? [];
    expect(tags.filter((tag) => tag !== "<br/>")).toEqual([]);
  });
});

describe("catalogProblems on formatted counts", () => {
  it("lets a single-number form leave out {{count, number}}", () => {
    const n = "{{count, number}} matches";
    const en = { a: { n_one: n, n_other: n } };
    expect(catalogProblems(en, { a: { n_one: "one match", n_other: n } }, "en")).toEqual([]);
    expect(catalogProblems(en, { a: { n_one: n, n_other: "matches" } }, "en")).toEqual(["placeholders differ in a.n_other"]);
  });
});

describe("catalogProblems on code tags", () => {
  it.each(["code", "kbd", "mono"])("rejects translated text inside <%s>", (tag) => {
    const a = `Set <${tag}>admin</${tag}>.`;
    expect(catalogProblems({ a }, { a: a.replace("Set", "Usa") }, "es")).toEqual([]);
    expect(catalogProblems({ a }, { a: a.replace("admin", "jefe") }, "es")).toEqual(["code tags differ in a"]);
  });
});

describe("catalogProblems on <Trans> tags", () => {
  it.each([
    ["Read <docs>the docs</docs>.", "Lee <docs>la guía</docs>.", "Lee <enlace>la guía</enlace>."],
    ["Read <1>the docs</1>.", "Lee <1>la guía</1>.", "Lee <1>la guía."],
  ])("compares %s", (a, good, bad) => {
    expect(catalogProblems({ a }, { a: good }, "es")).toEqual([]);
    expect(catalogProblems({ a }, { a: bad }, "es")).toEqual(["HTML tags differ in a"]);
  });
});
