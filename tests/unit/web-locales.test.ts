import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { catalogProblems } from "./helpers/web-catalog.js";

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

describe("catalogProblems", () => {
  const en = { a: { hi: "Hi {{name}}", n_one: "1 file", n_other: "{{count}} files" } };

  it("allows missing keys", () => {
    expect(catalogProblems(en, {}, "es")).toEqual([]);
    expect(catalogProblems(en, { a: { hi: "Hola {{ name }}" } }, "es")).toEqual([]);
  });

  it("reports an unknown key", () => {
    expect(catalogProblems(en, { a: { bye: "Bye" } }, "es")).toEqual(["unknown key a.bye"]);
  });

  it("reports a changed placeholder", () => {
    expect(catalogProblems(en, { a: { hi: "Hola {{nombre}}" } }, "es")).toEqual(["placeholders differ in a.hi"]);
  });

  it.each([
    ["code spans", "Set `key: false`.", "Pon `key: false`.", "Pon `clave: false`."],
    ["tags", "Read <link>the docs</link>.", "Lee <link>la guía</link>.", "Lee <enlace>la guía</enlace>."],
    ["tags", "Read <1>the docs</1>.", "Lee <1>la guía</1>.", "Lee <1>la guía."],
  ])("reports changed %s", (what, a, good, bad) => {
    expect(catalogProblems({ a }, { a: good }, "es")).toEqual([]);
    expect(catalogProblems({ a }, { a: bad }, "es")).toEqual([`${what} differ in a`]);
  });

  it("asks for every plural form of the language once one is there", () => {
    const n = "{{count}} f";
    expect(catalogProblems(en, { a: { n_one: n, n_few: n, n_many: n, n_other: n } }, "ru")).toEqual([]);
    expect(catalogProblems(en, { a: { n_one: n, n_other: n } }, "ru").sort()).toEqual([
      "missing plural form a.n_few", "missing plural form a.n_many",
    ]);
    expect(catalogProblems(en, { a: { n_other: n } }, "zh-CN")).toEqual([]);
    expect(catalogProblems(en, { a: { n_one: n } }, "zh-CN")).toEqual(["missing plural form a.n_other"]);
  });

  it("lets a form leave out the number only when it stands for one number", () => {
    const n = "{{count}} f";
    expect(catalogProblems(en, { a: { n_one: "a file", n_other: n } }, "en")).toEqual([]);
    const arabic = { n_zero: "none", n_one: "a file", n_two: "a pair", n_few: n, n_many: n, n_other: n };
    expect(catalogProblems(en, { a: arabic }, "ar")).toEqual([]);
    // Russian `one` is also 21, 31, ...
    expect(catalogProblems(en, { a: { n_one: "a file", n_few: n, n_many: n, n_other: n } }, "ru")).toEqual(["placeholders differ in a.n_one"]);
    expect(catalogProblems(en, { a: { n_other: "files" } }, "zh-CN")).toEqual(["placeholders differ in a.n_other"]);
    expect(catalogProblems(en, { a: { n_one: "{{total}}", n_other: n } }, "en")).toEqual(["placeholders differ in a.n_one"]);
    const grouped = "{{count, number}} f";
    expect(catalogProblems({ n_one: grouped, n_other: grouped }, { n_one: "a file", n_other: grouped }, "en")).toEqual([]);
  });
});
