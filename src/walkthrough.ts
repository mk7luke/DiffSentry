import type { WalkthroughResult, WalkthroughConfig } from "./types.js";
import { en, type Translator } from "./i18n.js";

/** HTML comment marker used to find and upsert the walkthrough comment on a
 * PR. Single source of truth — both the reviewer (which posts the comment)
 * and the webhook dispatcher (which routes checkbox clicks) match against it,
 * so the string must not be duplicated or drift apart. */
export const WALKTHROUGH_MARKER = "<!-- DiffSentry Walkthrough -->";

const EFFORT_WORDS = {
  1: "trivial",
  2: "simple",
  3: "moderate",
  4: "complex",
  5: "veryComplex",
} as const;

const DEFAULT_EFFORT_MINUTES: Record<number, number> = {
  1: 5,
  2: 15,
  3: 30,
  4: 60,
  5: 120,
};

function formatEffortLine(t: Translator, level: number, minutes?: number): string {
  const clamped = Math.max(1, Math.min(5, Math.round(level)));
  const word = t(`walkthrough.effortWords.${EFFORT_WORDS[clamped as keyof typeof EFFORT_WORDS] ?? "moderate"}`);
  const mins = minutes && minutes > 0 ? minutes : DEFAULT_EFFORT_MINUTES[clamped];
  return t("walkthrough.effort", { level: clamped, word, count: mins });
}

/** The cohort table's header reads `Layer / File(s)`, replacing `Cohort` — a
 *  ride-along rename with no user value of its own, carried so the parity rubric
 *  holds one vocabulary (backlog row A13). The grouping above it is the change
 *  that matters. */

/**
 * Make model-authored prose safe to drop into a Markdown table cell.
 *
 * Escaping `|` alone is not enough: a backslash already in the text pairs with
 * the one we add, so `a\|b` becomes `a\\|b` — an escaped backslash followed by a
 * *bare* pipe, which ends the cell early. Escape the backslashes first, then the
 * pipes. A cell also cannot hold a raw newline, so fold any line break into a
 * space rather than letting it terminate the row.
 *
 * The text is derived from the diff, so it is attacker-influenceable: a PR can
 * carry content that steers the model into emitting either character.
 */
function escapeTableCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function cohortRow(c: { label: string; files: string[]; summary: string }, t: Translator): string {
  const files = c.files.map((f) => `\`${f}\``).join(t("common.listSeparator"));
  const cell = `**${escapeTableCell(c.label)}** <br> ${files}`;
  return `|${cell}|${escapeTableCell(c.summary)}|`;
}

const FILE_STATUSES = ["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"] as const;

// The model reports the status, so it can be a word we don't know.
function drawnStatus(status: string, t: Translator): string {
  const known = FILE_STATUSES.find((s) => s === status);
  return known ? t(`walkthrough.fileStatus.${known}`) : status;
}

/**
 * The changes table(s), grouped by theme.
 *
 * One table listing every cohort is fine on a five-file PR and unreadable on a
 * fifty-file one, which is exactly where a walkthrough earns its place. The
 * September corpus renders 19 tables across 14 walkthroughs, each under a bold
 * theme line (`**Server-recorded ride timing**`), with the cohorts as its rows.
 *
 * Themes are model-supplied and optional. Cohorts are grouped in
 * first-appearance order so the model's own ordering survives, and cohorts with
 * no theme collect into a single untitled table — byte-for-byte the rendering
 * this function produced before themes existed.
 */
function renderChangesTable(result: WalkthroughResult, t: Translator): string | null {
  const cohorts = result.cohorts;
  if (cohorts && cohorts.length > 0) {
    const groups = new Map<string, typeof cohorts>();
    for (const c of cohorts) {
      const key = c.theme?.trim() || "";
      const bucket = groups.get(key);
      if (bucket) bucket.push(c);
      else groups.set(key, [c]);
    }
    const tables = Array.from(groups.entries()).map(([theme, members]) => {
      const rows = members.map((c) => cohortRow(c, t)).join("\n");
      const table = `${t("walkthrough.cohortTableHeader")}\n${rows}`;
      return theme ? `**${theme}**\n\n${table}` : table;
    });
    return `${t("walkthrough.changesHeading")}\n\n${tables.join("\n\n")}`;
  }

  if (result.fileDescriptions.length > 0) {
    const header = t("walkthrough.fileTableHeader");
    const rows = result.fileDescriptions.map(
      (f) => `| \`${f.filename}\` | ${drawnStatus(f.status, t)} | ${f.changeDescription} |`,
    );
    const table = `${header}\n${rows.join("\n")}`;
    if (result.fileDescriptions.length > 10) {
      return `${t("walkthrough.changesHeading")}\n\n<details>\n<summary>${t("walkthrough.changedFiles", { count: result.fileDescriptions.length })}</summary>\n\n${table}\n\n</details>`;
    }
    return `${t("walkthrough.changesHeading")}\n\n${table}`;
  }

  return null;
}

/**
 * Render the inner body of the walkthrough (no collapse wrapper). The
 * caller wraps in `<details>` and may inject extra sections (related PRs,
 * linked issues) before wrapping.
 */
export function formatWalkthroughInner(
  result: WalkthroughResult,
  config: WalkthroughConfig,
  t: Translator = en,
): string {
  const sections: string[] = [];

  sections.push(t("walkthrough.section", { summary: result.summary }));

  if (config.changed_files_summary !== false) {
    const changes = renderChangesTable(result, t);
    if (changes) sections.push(changes);
  }

  const diagrams =
    result.sequenceDiagrams && result.sequenceDiagrams.length > 0
      ? result.sequenceDiagrams
      : result.sequenceDiagram
      ? [result.sequenceDiagram]
      : [];
  if (config.sequence_diagrams && diagrams.length > 0) {
    const blocks = diagrams.map((d) => `\`\`\`mermaid\n${d}\n\`\`\``).join("\n\n");
    sections.push(`${t("walkthrough.sequenceDiagrams")}\n\n${blocks}`);
  }

  // The change-assessment pair: what kind of change this is, and what reading
  // it costs. `**Change:**` is model-supplied and optional — a model that omits
  // it (or names a value outside the enum, which the parser drops) leaves the
  // effort line standing alone rather than printing a gap.
  if (result.changeType) {
    sections.push(t("walkthrough.changeType", { type: t(`walkthrough.changeTypes.${result.changeType}`) }));
  }

  if (config.estimate_effort && result.effortEstimate !== undefined) {
    sections.push(formatEffortLine(t, result.effortEstimate, result.effortMinutes));
  }

  if (config.suggested_labels && result.suggestedLabels?.length) {
    const labels = result.suggestedLabels.map((l) => `\`${l}\``).join(t("common.listSeparator"));
    sections.push(t("walkthrough.suggestedLabels", { labels }));
  }

  if (config.suggested_reviewers && result.suggestedReviewers?.length) {
    const reviewers = result.suggestedReviewers
      .map((r) => (r.startsWith("@") ? r : `@${r}`))
      .join(t("common.listSeparator"));
    sections.push(t("reviewers.suggested", { names: reviewers }));
  }

  if (config.poem && result.poem) {
    sections.push(t("walkthrough.poem", { poem: result.poem }));
  }

  return sections.join("\n\n");
}

/**
 * Wrap an arbitrary inner block in the walkthrough <details> collapse
 * (or return as-is when collapse is disabled).
 */
export function wrapWalkthroughCollapse(inner: string, collapse: boolean, t: Translator = en): string {
  if (!collapse) return inner;
  return t("walkthrough.collapse", { inner });
}

/**
 * Backward-compatible single-call form (no extra inner sections).
 */
export function formatWalkthrough(
  result: WalkthroughResult,
  config: WalkthroughConfig,
  t: Translator = en,
): string {
  return wrapWalkthroughCollapse(formatWalkthroughInner(result, config, t), config.collapse !== false, t);
}

// ─── formatPRSummary ──────────────────────────────────────────

export function formatPRSummary(result: WalkthroughResult, t: Translator = en): string {
  const rows = result.fileDescriptions
    .map((f) => `| \`${f.filename}\` | ${f.changeDescription} |`)
    .join("\n");

  const table =
    result.fileDescriptions.length > 0
      ? `\n${t("walkthrough.prSummaryTableHeader")}${rows ? "\n" + rows : ""}`
      : "";

  return `<!-- DiffSentry Summary -->\n${t("walkthrough.prSummaryHeading")}\n\n${result.summary}\n${table}\n<!-- End DiffSentry Summary -->`;
}

// ─── injectSummaryIntoPRBody ──────────────────────────────────

const SUMMARY_START = "<!-- DiffSentry Summary -->";
const SUMMARY_END = "<!-- End DiffSentry Summary -->";

/**
 * Offsets at which `marker` sits alone on its own line — how formatPRSummary
 * writes it, and never how prose mentions it (`\`<!-- ... -->\`` mid-sentence).
 */
function ownLineOccurrences(body: string, marker: string): number[] {
  const out: number[] = [];
  for (let i = body.indexOf(marker); i !== -1; i = body.indexOf(marker, i + 1)) {
    const atLineStart = i === 0 || body[i - 1] === "\n";
    const after = i + marker.length;
    const atLineEnd = after === body.length || body[after] === "\n" || body[after] === "\r";
    if (atLineStart && atLineEnd) out.push(i);
  }
  return out;
}

export function injectSummaryIntoPRBody(
  existingBody: string,
  summary: string,
): string {
  // Both markers must sit on their own line, and we pair the LAST end marker
  // with the nearest start marker before it. Plain `indexOf` on the raw body
  // anchored the splice on the first *textual* match anywhere — so a
  // description that merely quoted the marker in prose had everything from
  // that sentence to the end of the real block deleted. PR #132 did exactly
  // that to itself, losing 3189 bytes of its own description; the author never
  // saw an edit, only a shorter page. Re-reading the live body first (see
  // GitHubClient.upsertSummaryInPRDescription) does not help — the loss
  // happens here, in the merge.
  const ends = ownLineOccurrences(existingBody, SUMMARY_END);
  const endIdx = ends.length > 0 ? ends[ends.length - 1] : -1;
  const startIdx =
    endIdx === -1
      ? -1
      : ownLineOccurrences(existingBody, SUMMARY_START)
          .filter((i) => i < endIdx)
          .pop() ?? -1;

  if (startIdx !== -1 && endIdx !== -1) {
    const before = existingBody.slice(0, startIdx);
    const after = existingBody.slice(endIdx + SUMMARY_END.length);
    return before + summary + after;
  }

  if (existingBody.trim().length === 0) {
    return summary;
  }

  return `${existingBody}\n\n---\n\n${summary}`;
}
