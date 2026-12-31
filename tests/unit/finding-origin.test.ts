import { describe, expect, it } from "vitest";
import { findingSource } from "../../src/finding-source.js";
import { extractFindingMeta } from "../../src/learnings.js";
import { runPatternChecks } from "../../src/pattern-checks.js";
import { runSafetyScanners } from "../../src/safety-scanner.js";
import type { FileChange, ReviewComment } from "../../src/types.js";

const base: ReviewComment = {
  path: "a.ts", line: 1, side: "RIGHT", type: "issue", severity: "minor",
  fingerprint: "fp", body: "Texto en español sin ninguna marca.",
};

function added(line: string): FileChange[] {
  return [{ filename: "src/a.ts", status: "modified", patch: `@@ -1 +1 @@\n+${line}`, additions: 1, deletions: 0 }];
}

describe("findingSource reads tags, not body text", () => {
  it.each([
    [{ staticSource: "eslint" }, "eslint"],
    [{ staticSource: "tsc", safetyScanner: true }, "tsc"],
    [{ safetyScanner: true, patternSource: "builtin" }, "safety"],
    [{ patternSource: "builtin" }, "builtin"],
    [{ patternSource: "custom" }, "custom"],
    [{}, "ai"],
  ] as const)("%o is %s", (tags, expected) => {
    expect(findingSource({ ...base, ...tags })).toBe(expected);
  });

  it("does not guess from an AI finding that quotes a footer", () => {
    expect(findingSource({ ...base, body: "DiffSentry's safety scanner, Project anti-pattern" })).toBe("ai");
  });

  it("classifies every safety-scanner finding as safety", () => {
    // A secret and a merge marker take different code paths in the scanner.
    const found = [
      ...runSafetyScanners(added('const k = "AKIAIOSFODNN7ABCDEFG";')),
      ...runSafetyScanners(added("<<<<<<< HEAD")),
    ];
    expect(found.length).toBeGreaterThanOrEqual(2);
    expect(found.map(findingSource)).toEqual(found.map(() => "safety"));
  });
});

describe("extractFindingMeta on a built-in finding", () => {
  it("takes the title but no rule from today's English footer", () => {
    const [finding] = runPatternChecks(added("const o = Object.assign({}, a);"), {});
    expect(finding.body).toContain("built-in pattern check");
    const meta = extractFindingMeta(finding.body);
    expect(meta.title).toBe(finding.title);
    expect(meta.rule).toBeUndefined();
  });

  it("takes the title but no rule from a translated footer", () => {
    const body = "**Copia innecesaria.**\n\n_Comprobación integrada de DiffSentry: desactívela con `reviews.builtin_patterns: false`._";
    expect(extractFindingMeta(body)).toEqual({ title: "Copia innecesaria." });
  });
});
