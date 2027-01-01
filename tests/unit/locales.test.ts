import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { catalogProblems } from "./helpers/catalog.js";

const dir = path.resolve(__dirname, "../../src/locales");
const load = (file: string) => JSON.parse(readFileSync(path.join(dir, file), "utf8"));

describe("locale catalogs", () => {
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

  it("reports a file name that i18next would not find", () => {
    expect(catalogProblems(en, {}, "pt-BR")).toEqual([]);
    expect(catalogProblems(en, {}, "pt-br")).toEqual(["file name should be pt-BR.json"]);
  });

  it("reports an unknown key", () => {
    expect(catalogProblems(en, { a: { bye: "Bye" } }, "es")).toEqual(["unknown key a.bye"]);
  });

  it("reports a changed placeholder", () => {
    expect(catalogProblems(en, { a: { hi: "Hola {{nombre}}" } }, "es")).toEqual(["placeholders differ in a.hi"]);
  });

  it("reports a changed code span", () => {
    const source = { a: "Run `/review` or set `key: false`." };
    expect(catalogProblems(source, { a: "Pon `key: false` o usa `/review`." }, "es")).toEqual([]);
    expect(catalogProblems(source, { a: "Usa `/revisar` o `key: false`." }, "es")).toEqual(["code spans differ in a"]);
  });

  it.each([
    ["alert markers", "> [!NOTE]\n> Paused", "> [!NOTE]\n> En pausa", "> [!NOTA]\n> En pausa"],
    ["HTML tags", "<sub>Paused</sub>", "<sub>En pausa</sub>", "<sub>En pausa<sub>"],
    ["table separators", "| File | Lines |\n|---|---|", "| Archivo | Líneas |\n|---|---|", "| Archivo | Líneas |\n|---|"],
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
    expect(catalogProblems(en, { a: { ...arabic, n_few: "files" } }, "ar")).toEqual(["placeholders differ in a.n_few"]);
    // Russian `one` is also 21, 31, ...
    expect(catalogProblems(en, { a: { n_one: "a file", n_few: n, n_many: n, n_other: n } }, "ru")).toEqual(["placeholders differ in a.n_one"]);
    expect(catalogProblems(en, { a: { n_other: "files" } }, "zh-CN")).toEqual(["placeholders differ in a.n_other"]);
    expect(catalogProblems(en, { a: { n_one: "{{total}}", n_other: n } }, "en")).toEqual(["placeholders differ in a.n_one"]);
  });
});
