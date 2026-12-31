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

describe("catalogProblems on <Trans> tags", () => {
  it.each([
    ["Read <link>the docs</link>.", "Lee <link>la guía</link>.", "Lee <enlace>la guía</enlace>."],
    ["Read <1>the docs</1>.", "Lee <1>la guía</1>.", "Lee <1>la guía."],
  ])("compares %s", (a, good, bad) => {
    expect(catalogProblems({ a }, { a: good }, "es")).toEqual([]);
    expect(catalogProblems({ a }, { a: bad }, "es")).toEqual(["HTML tags differ in a"]);
  });
});
