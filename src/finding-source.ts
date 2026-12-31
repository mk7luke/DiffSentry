import type { ReviewComment } from "./types.js";

/** Which producer emitted a finding. Reads tags only: body text is translatable. */
export function findingSource(c: ReviewComment): "ai" | "safety" | "builtin" | "custom" | "eslint" | "tsc" | "semgrep" {
  return c.staticSource ?? (c.safetyScanner ? "safety" : (c.patternSource ?? "ai"));
}
