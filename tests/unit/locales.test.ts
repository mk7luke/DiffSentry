import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { catalogProblems } from "./helpers/catalog.js";

const dir = path.resolve(__dirname, "../../src/locales");
const load = (file: string) => JSON.parse(readFileSync(path.join(dir, file), "utf8"));

describe("locale catalogs", () => {
  it("match en.json keys and placeholders", () => {
    const others = readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "en.json");
    const problems = others.flatMap((f) =>
      catalogProblems(load("en.json"), load(f)).map((p) => `${f}: ${p}`),
    );
    expect(problems).toEqual([]);
  });
});

describe("catalogProblems", () => {
  const en = { a: { hi: "Hi {{name}}", n_one: "1 file", n_other: "{{count}} files" } };

  it("allows missing keys and other plural suffixes", () => {
    expect(catalogProblems(en, { a: { n_few: "{{ count }} f", n_other: "{{count}} f" } })).toEqual([]);
  });

  it("reports an unknown key", () => {
    expect(catalogProblems(en, { a: { bye: "Bye" } })).toEqual(["unknown key a.bye"]);
  });

  it("reports a changed placeholder", () => {
    expect(catalogProblems(en, { a: { hi: "Hola {{nombre}}" } })).toEqual(["placeholders differ in a.hi"]);
  });
});
