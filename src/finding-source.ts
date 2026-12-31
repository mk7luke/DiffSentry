import type { ReviewComment } from "./types.js";

export type FindingSource = "ai" | "safety" | "builtin" | "custom" | "eslint" | "tsc" | "semgrep";

/** Which producer emitted a finding. Reads tags only: body text is translatable. */
export function findingSource(c: ReviewComment): FindingSource {
  return c.staticSource ?? (c.safetyScanner ? "safety" : (c.patternSource ?? "ai"));
}
