import { createHash } from "node:crypto";
import { minimatch } from "minimatch";
import type {
  AntiPattern,
  CommentSeverity,
  CommentType,
  FileChange,
  RepoConfig,
  ReviewComment,
} from "./types.js";
import { renderInlineCommentBody } from "./ai/parse.js";
import { en, type Translator } from "./i18n.js";
import type enCatalog from "./locales/en.json";

/**
 * Built-in performance / footgun heuristics. Tight regexes only — false
 * positives are a trust killer. Each entry produces an inline review
 * comment when matched on an added line.
 */
type BuiltinPattern = Required<Pick<AntiPattern, "name" | "pattern" | "severity" | "type" | "message" | "advice">> & {
  path?: string;
  key: keyof typeof enCatalog.patterns.builtin;
};

/** The rule's English text, which its fingerprint, AI prompt and stored name use. */
const builtin = (key: BuiltinPattern["key"]) => ({
  key,
  name: en(`patterns.builtin.${key}.name`),
  message: en(`patterns.builtin.${key}.message`),
  advice: en(`patterns.builtin.${key}.advice`),
});

const BUILTIN_PATTERNS: BuiltinPattern[] = [
  {
    ...builtin("forEachAsync"),
    // arr.forEach(async (...) => ...)   .forEach(async function ...)
    pattern: "\\.forEach\\s*\\(\\s*async\\b",
    severity: "major",
    type: "issue",
  },
  {
    ...builtin("jsonDeepClone"),
    pattern: "JSON\\.parse\\s*\\(\\s*JSON\\.stringify\\s*\\(",
    severity: "minor",
    type: "suggestion",
  },
  {
    ...builtin("execTemplate"),
    pattern: "child_process\\.exec(?:Sync|File|FileSync)?\\s*\\(\\s*`",
    severity: "critical",
    type: "security",
  },
  {
    ...builtin("unstoredInterval"),
    // bare expression statement, not assigned anywhere
    pattern: "(?:^|[^=\\w.$])setInterval\\s*\\(",
    severity: "minor",
    type: "suggestion",
  },
  {
    ...builtin("variableRegExp"),
    pattern: "new\\s+RegExp\\s*\\(\\s*[A-Za-z_$][\\w$]*\\s*[,)]",
    severity: "minor",
    type: "suggestion",
  },
  {
    ...builtin("randomId"),
    // Detect the common ID-generation idioms: Math.random().toString(...)
    // or Math.random() * 1eN — both shape randomness into token-like output.
    pattern: "Math\\.random\\s*\\(\\s*\\)\\s*(?:\\.toString|\\*\\s*1e)",
    severity: "major",
    type: "security",
  },
  {
    ...builtin("stringTimer"),
    pattern: "(setTimeout|setInterval)\\s*\\(\\s*['\"`]",
    severity: "major",
    type: "security",
  },
  {
    ...builtin("openCors"),
    // app.use(cors()) or cors({ origin: "*" }) or origin: true
    pattern:
      "(?:app\\.use\\s*\\(\\s*cors\\s*\\(\\s*\\)|cors\\s*\\(\\s*\\{[^}]*origin\\s*:\\s*(?:['\"]\\*['\"]|true))",
    severity: "major",
    type: "security",
  },
  {
    ...builtin("objectAssign"),
    pattern: "Object\\.assign\\s*\\(\\s*\\{\\s*\\}\\s*,",
    severity: "trivial",
    type: "nitpick",
  },

  // ─── Accessibility (JSX/TSX) ──────────────────────────────────
  {
    ...builtin("imgAlt"),
    pattern: "<img(?![^>]*\\salt\\s*=)[^>]*/?>",
    severity: "minor",
    type: "issue",
  },
  {
    ...builtin("buttonName"),
    // <button>...</button> with no text content AND no aria-label/aria-labelledby
    pattern: "<button(?![^>]*\\b(?:aria-label|aria-labelledby)\\s*=)[^>]*>\\s*<\\/button>",
    severity: "minor",
    type: "issue",
  },
  {
    ...builtin("clickNonInteractive"),
    // <div onClick=... or <span onClick=... lacking role/keyboard handlers
    pattern: "<(?:div|span)(?![^>]*\\brole\\s*=)[^>]*\\bonClick\\s*=",
    severity: "minor",
    type: "issue",
  },

  // ─── i18n / localization ──────────────────────────────────────
  {
    ...builtin("hardcodedString"),
    // >Plain English< inside JSX, not wrapped in {t(...)} or {i18n.*}
    // Heuristic: > ... < containing 2+ words and a lowercase letter,
    // not interpolated and not whitespace-only.
    pattern: ">\\s*[A-Z][A-Za-z][A-Za-z0-9 ,!\\?'-]{8,}\\s*<",
    severity: "minor",
    type: "documentation",
    path: "**/*.{tsx,jsx}",
  },
];

function fpFor(path: string, line: number, ruleName: string): string {
  return createHash("sha1")
    .update(`${path}:${line}:pattern:${ruleName}`)
    .digest("hex")
    .slice(0, 12);
}

function compile(rule: { pattern: string; flags?: string }): RegExp | null {
  try {
    return new RegExp(rule.pattern, rule.flags ?? "");
  } catch {
    return null;
  }
}

/**
 * Validate a regex (and optional flags) without running it. Used by the API so
 * a bad rule is rejected at author time instead of silently dropped at review
 * time. Returns the error message on failure.
 */
export function validatePattern(pattern: string, flags?: string): { ok: boolean; error?: string } {
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { ok: false, error: "Pattern must be a non-empty string." };
  }
  try {
    new RegExp(pattern, flags ?? "");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Invalid regular expression." };
  }
}

// Where a compiled pattern came from. "builtin" = shipped heuristic; "config" =
// a `.diffsentry.yaml` anti_pattern; "custom" = an admin-authored command-center
// rule. The last two both record as source='custom' but render distinct footers.
type PatternOrigin = "builtin" | "config" | "custom";

/** An admin custom rule carries its DB id so recorded hits can be tied back to
 * the exact rule (the stable analytics key), never matched by name. */
export type EngineCustomRule = AntiPattern & { id?: number };

type CompiledPattern = {
  rule: AntiPattern & { severity: CommentSeverity; type: CommentType };
  regex: RegExp;
  origin: PatternOrigin;
  /** Set only for shipped heuristics, whose text the catalog can translate. */
  builtinKey?: BuiltinPattern["key"];
  /** Set only for admin-authored custom rules. */
  customRuleId?: number;
};

function compileUserPattern(r: AntiPattern, origin: PatternOrigin, customRuleId?: number): CompiledPattern | null {
  const rx = compile(r);
  if (!rx) return null;
  return {
    rule: {
      ...r,
      severity: (r.severity ?? "minor") as CommentSeverity,
      type: (r.type ?? "suggestion") as CommentType,
    },
    regex: rx,
    origin,
    customRuleId,
  };
}

function buildPatterns(
  repoConfig: RepoConfig | undefined,
  customRules: EngineCustomRule[] = [],
): CompiledPattern[] {
  const out: CompiledPattern[] = [];
  const builtinEnabled = repoConfig?.reviews?.builtin_patterns !== false;
  if (builtinEnabled) {
    for (const r of BUILTIN_PATTERNS) {
      const rx = compile({ pattern: r.pattern });
      if (!rx) continue;
      out.push({
        rule: { ...r, severity: r.severity, type: r.type },
        regex: rx,
        origin: "builtin",
        builtinKey: r.key,
      });
    }
  }
  for (const r of repoConfig?.reviews?.anti_patterns ?? []) {
    const c = compileUserPattern(r, "config");
    if (c) out.push(c);
  }
  // Admin-authored rules from the command center (already filtered to enabled +
  // applicable scope by the DAO). They compose with built-ins and file rules.
  for (const r of customRules) {
    const c = compileUserPattern(r, "custom", r.id);
    if (c) out.push(c);
  }
  return out;
}

export function runPatternChecks(
  files: FileChange[],
  repoConfig: RepoConfig | undefined,
  customRules: EngineCustomRule[] = [],
  t: Translator = en,
): ReviewComment[] {
  const patterns = buildPatterns(repoConfig, customRules);
  if (patterns.length === 0) return [];

  const comments: ReviewComment[] = [];

  for (const f of files) {
    if (!f.patch) continue;
    const applicable = patterns.filter((p) => !p.rule.path || minimatch(f.filename, p.rule.path));
    if (applicable.length === 0) continue;

    let rightLine = 0;
    for (const raw of f.patch.split("\n")) {
      const hunk = raw.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      if (hunk) {
        rightLine = parseInt(hunk[1], 10);
        continue;
      }
      if (raw.startsWith("---") || raw.startsWith("+++")) continue;
      if (raw.startsWith("-")) continue;
      const isAdded = raw.startsWith("+");
      const content = raw.startsWith("+") || raw.startsWith(" ") ? raw.slice(1) : raw;

      if (isAdded) {
        for (const p of applicable) {
          // A compiled regex is reused across every line, so a `g`/`y`-flagged
          // rule (allowed on custom rules) carries lastIndex forward and would
          // intermittently skip matching lines. Reset before each test — same as
          // the live tester (testPattern) does.
          p.regex.lastIndex = 0;
          if (p.regex.test(content)) {
            const title = p.rule.name;
            const key = p.builtinKey;
            const displayTitle = key ? t(`patterns.builtin.${key}.name`) : title;
            const message = key ? t(`patterns.builtin.${key}.message`) : p.rule.message;
            const advice = key ? t(`patterns.builtin.${key}.advice`) : p.rule.advice;
            const bodyParts: string[] = [];
            if (message) bodyParts.push(message);
            if (advice) bodyParts.push(t("patterns.suggestedFix", { advice }));
            bodyParts.push(
              p.origin === "builtin"
                ? t("patterns.footerBuiltin")
                : p.origin === "custom"
                  ? t("patterns.footerCustom")
                  : t("patterns.footerConfig"),
            );
            const body = bodyParts.join("\n\n");
            const aiAgentPrompt =
              `In ${f.filename} at line ${rightLine}, the line matches the "${p.rule.name}" anti-pattern. ` +
              `${p.rule.advice ?? p.rule.message ?? "Address the flagged pattern."}`;
            const fingerprint = fpFor(f.filename, rightLine, p.rule.name);
            comments.push({
              path: f.filename,
              line: rightLine,
              side: "RIGHT",
              type: p.rule.type,
              severity: p.rule.severity,
              title,
              displayTitle,
              aiAgentPrompt,
              fingerprint,
              patternSource: p.origin === "builtin" ? "builtin" : "custom",
              customRuleId: p.customRuleId,
              body: renderInlineCommentBody({
                title: displayTitle,
                t,
                body,
                type: p.rule.type,
                severity: p.rule.severity,
                aiAgentPrompt,
                fingerprint,
              }),
            });
          }
        }
      }
      rightLine++;
    }
  }

  return comments;
}

// ─── Live rule tester (no persistence) ─────────────────────────────

export interface PatternTestInput {
  pattern: string;
  flags?: string;
  /** Optional minimatch glob — when set, matching only runs if `filename` fits. */
  path?: string;
}

export interface PatternTestMatch {
  /** 1-based line number within the pasted snippet. */
  line: number;
  /** The full source line (leading diff "+" stripped). */
  text: string;
  /** The exact substring the regex matched. */
  match: string;
}

export interface PatternTestResult {
  /** False when the regex failed to compile (`error` carries why). */
  ok: boolean;
  error?: string;
  /** False when a path glob is set and `filename` doesn't satisfy it. */
  applies: boolean;
  matches: PatternTestMatch[];
}

/** Hard cap so a pathological rule + huge paste can't balloon the response. */
const MAX_TEST_MATCHES = 200;

/**
 * Run a candidate rule against a pasted snippet without touching the database.
 * Mirrors runPatternChecks' per-line semantics: each line is treated as an
 * added line (a leading "+" is tolerated so a raw diff can be pasted), and the
 * optional path glob is honored against `filename`. Returns every matching line
 * (capped) plus the matched substring, or a compile error.
 */
export function testPattern(input: PatternTestInput, snippet: string, filename?: string): PatternTestResult {
  const regex = compile(input);
  if (!regex) {
    const v = validatePattern(input.pattern, input.flags);
    return { ok: false, error: v.error ?? "Invalid regular expression.", applies: false, matches: [] };
  }
  // Honor the path glob only when a filename is actually supplied: a present
  // filename that fails the glob means the rule wouldn't run on that file, so
  // short-circuit with no matches. With no filename we still run the regex (the
  // tester stays useful) but report applies=false so the UI can hint the glob
  // wasn't exercised — a missing filename must not suppress matches.
  const hasFilenameMismatch = !!input.path && !!filename && !minimatch(filename, input.path);
  if (hasFilenameMismatch) {
    return { ok: true, applies: false, matches: [] };
  }
  const applies = !input.path || !!filename;

  const matches: PatternTestMatch[] = [];
  const lines = snippet.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (matches.length >= MAX_TEST_MATCHES) break;
    const raw = lines[i];
    // Tolerate pasted diffs: skip hunk/headers and removed lines, strip the
    // leading marker so the regex sees the real source.
    if (raw.startsWith("@@") || raw.startsWith("---") || raw.startsWith("+++")) continue;
    if (raw.startsWith("-")) continue;
    const content = raw.startsWith("+") || raw.startsWith(" ") ? raw.slice(1) : raw;
    // Fresh lastIndex per line — a global-flagged regex is stateful otherwise.
    regex.lastIndex = 0;
    const m = regex.exec(content);
    if (m) {
      matches.push({ line: i + 1, text: content, match: m[0] });
    }
  }
  return { ok: true, applies, matches };
}
