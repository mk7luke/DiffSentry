import { randomUUID } from "node:crypto";
import type { Confidence, ReviewComment, ReviewResult } from "./types.js";
import {
  AI_AGENT_PROMPT_PREAMBLE,
  renderAiAgentPromptBlock,
  renderSuggestionBlock,
  stripAiAgentPromptPreamble,
} from "./ai/parse.js";
import { en, type Translator } from "./i18n.js";

export type ReviewBodyMeta = {
  profile: string;
  owner: string;
  repo: string;
  baseSha?: string;
  headSha: string;
  baseBranch: string;
  headBranch: string;
  filesProcessed: string[];
  filesIgnoredByPathFilter?: Array<{ path: string; reason: string }>;
  filesAutoIgnored?: Array<{ path: string; reason: string }>;
  filesNoReviewableChanges?: string[];
  filesSkippedTrivial?: string[];
  filesSkippedSimilar?: string[];
  /** Files whose patch was truncated to fit the large-diff size budget (still reviewed, partially). */
  filesTruncatedForSize?: string[];
  /** Files dropped entirely from the model prompt to fit the large-diff size budget (NOT reviewed). */
  filesSkippedForSize?: string[];
  configUsed?: string;
  plan?: string;
  botName: string;
  /** When set, this is an incremental review and lastReviewedSha was the previous head. */
  incrementalFromSha?: string;
  /** Whether a walkthrough comment carries the prose summary for this PR. Only
   *  `false` brings the narrative paragraph back into the review body — see
   *  formatReviewBody. Undefined means "assume one was posted", which is the
   *  default configuration and keeps every existing caller's rendering. */
  walkthroughPosted?: boolean;
};

export const REVIEW_BODY_MARKER = "<!-- This is an auto-generated comment by DiffSentry for review status -->";

/**
 * Bucket logic: only critical/major bugs and security findings are
 * "actionable". Everything else (refactor suggestions, nitpicks,
 * documentation hints, minor issues) goes into the Nitpicks collapse.
 * Mirrors CodeRabbit's "Actionable comments posted" semantics.
 */
export function isNitpick(c: ReviewComment): boolean {
  if (c.type === "nitpick" || c.type === "suggestion" || c.type === "documentation") {
    return true;
  }
  if (c.severity === "trivial" || c.severity === "minor") return true;
  return false;
}

/**
 * The two flavours of `prLevel` finding, distinguished by whether a `path`
 * survived. Both carry line 0 and are excluded from inline posting.
 *
 * - FILE-level (`path` set): the finding belongs to a specific file but not to
 *   one changed line — the model said so outright (a `prLevelComments` entry or
 *   a drift finding carrying a `path`), or it named a line we couldn't anchor to
 *   the diff (the demotion path in ai/parse.ts). GitHub can host these as real,
 *   resolvable file-scoped review threads (`subjectType: FILE`), so they are
 *   posted as threads on the review rather than rendered into its body.
 * - BODY-level (`path` empty): no file to attach to at all — the diff versus the
 *   PR description, or a concern spanning the whole change. GitHub has nowhere
 *   to hang a thread, so these are the only findings that must live as prose in
 *   the review body.
 */
export function isFileLevelFinding(c: ReviewComment): boolean {
  return c.prLevel === true && !!c.path && c.line === 0;
}

export function isPrBodyFinding(c: ReviewComment): boolean {
  return c.prLevel === true && !c.path;
}

/**
 * A file-level finding that landed there because GitHub could not host it on a
 * line, not because the model scoped it to the file. The two are
 * indistinguishable once both are `prLevel` + `path`, and they mean opposite
 * things to a reader: one is "this concerns the file as a whole", the other is
 * "this concerns a specific line we could not reach". Only the second belongs
 * in the outside-diff callout. See ReviewComment.outsideDiff.
 */
export function isOutsideDiffFinding(c: ReviewComment): boolean {
  return isFileLevelFinding(c) && c.outsideDiff !== undefined;
}

/**
 * Under `reviews.profile: quiet`, the findings held back from the inline stream.
 * Only critical and major findings keep an inline thread; everything else —
 * including a finding carrying no severity at all — moves to the review body's
 * `🟡 Other comments` bucket. Deliberately stricter than {@link isNitpick},
 * which also sorts on `type`: quiet is a promise about what will interrupt you
 * in the file view, and "major refactor suggestion" still interrupts.
 *
 * PR-level and file-level findings are exempt: they have no inline thread to
 * withhold, so holding them back would only hide them.
 */
export function isQuietOverflow(c: ReviewComment): boolean {
  if (c.prLevel) return false;
  return !(c.severity === "critical" || c.severity === "major");
}

/** Confidence with the documented default applied (see ai/prompt.ts: an omitted
 *  confidence means the model was sure enough not to qualify the finding). */
export function confidenceOf(c: ReviewComment): Confidence {
  return c.confidence ?? "high";
}

/**
 * Whether a finding is actionable AND lands somewhere the reader can act on it.
 *
 * Inline and file-level findings become resolvable threads, so being actionable
 * is enough. Body-level findings are unresolvable prose in the review summary —
 * the one place noise cannot be dismissed — so they must additionally be
 * high-confidence to claim that space. A medium/low-confidence body finding
 * still renders, but in a collapsed block and without inflating the count.
 *
 * Single source of truth for both the "Actionable comments posted" count and the
 * REQUEST_CHANGES invariant, so the number in the header and the verdict can
 * never disagree about what counts.
 */
export function isVisiblyActionable(c: ReviewComment): boolean {
  if (isNitpick(c)) return false;
  if (isPrBodyFinding(c)) return confidenceOf(c) === "high";
  return true;
}

/**
 * A REQUEST_CHANGES verdict must be backed by at least one finding the reader
 * can actually see and act on. When every backing finding was dropped by
 * line-anchoring/verification, demoted into a collapsed low-confidence block, or
 * the model requested changes while describing the problem only in the summary,
 * return COMMENT so the verdict and the visible findings never contradict each
 * other. Pure and one-directional: only ever relaxes a block, never creates one.
 */
export function reconcileApproval(
  approval: ReviewResult["approval"],
  comments: ReviewComment[],
  requestChangesWorkflow = true,
): ReviewResult["approval"] {
  if (approval !== "REQUEST_CHANGES") return approval;
  if (!requestChangesWorkflow) return "COMMENT";
  if (!comments.some(isVisiblyActionable)) return "COMMENT";
  return approval;
}

function fileHeading(path: string, count: number): string {
  return `<details>\n<summary>${path} (${count})</summary><blockquote>\n`;
}

function renderNitpickEntry(c: ReviewComment, t: Translator): string {
  const title = (c.displayTitle ?? c.title)?.trim() || c.body.split("\n")[0].slice(0, 120);
  const lines: string[] = [];
  lines.push(t("reviewBody.nitpickEntry", { line: c.line, title: title.replace(/\*\*/g, "") }));
  if (c.body && c.body.trim()) {
    lines.push("");
    lines.push(c.body.trim());
  }
  if (c.suggestion && c.suggestion.trim()) {
    const lang = c.suggestionLanguage === "diff" ? "diff" : "suggestion";
    lines.push("");
    lines.push(renderSuggestionBlock(c.suggestion, lang, t("comment.suggestedFix"), t));
  }
  if (c.aiAgentPrompt && c.aiAgentPrompt.trim()) {
    lines.push("");
    lines.push(renderAiAgentPromptBlock(c.aiAgentPrompt, t));
  }
  return lines.join("\n");
}

/**
 * Body-level findings with nowhere to hang a thread — the diff contradicts the
 * PR description, a claimed change is missing, a concern spans the whole change.
 * Without this section they'd be invisible: the review would read as "changes
 * requested / 0 actionable comments" with the substance only hinted at in the
 * summary. Each comment's `body` is already the fully-formatted standalone block
 * (type/severity header, title, prose, agent prompt), so we render it directly.
 *
 * Deliberately narrow, and a last resort: a finding reaches here only after
 * failing to name any changed file, since one that names a file becomes a
 * resolvable thread instead. This is the only DiffSentry output a reader cannot
 * resolve, reply to, or collapse — it reprints in full on every subsequent
 * review — so entry is gated on high confidence by isVisiblyActionable.
 * Everything else goes to renderUncertainPrLevelSection below.
 */
function renderPrLevelSection(prLevel: ReviewComment[], t: Translator): string {
  if (prLevel.length === 0) return "";
  const blocks = prLevel.map((c) => c.body.trim()).join("\n\n---\n\n");
  return [
    t("reviewBody.prLevelHeading", { count: prLevel.length }),
    "",
    t("reviewBody.prLevelNote"),
    "",
    blocks,
  ].join("\n");
}

/**
 * Body-level findings the model itself flagged as medium/low confidence. They're
 * hypotheses that depend on intent the model can't see, so they're worth
 * surfacing but not worth the top of the review: collapsed, and excluded from
 * the actionable count. Same treatment the nitpick collapse gives uncertain
 * inline findings.
 */
function renderUncertainPrLevelSection(prLevel: ReviewComment[], t: Translator): string {
  if (prLevel.length === 0) return "";
  const blocks = prLevel.map((c) => c.body.trim()).join("\n\n---\n\n");
  return [
    `<details>`,
    `<summary>${t("reviewBody.uncertainSummary", { count: prLevel.length })}</summary><blockquote>`,
    "",
    t("reviewBody.uncertainNote"),
    "",
    blocks,
    "",
    `</blockquote></details>`,
  ].join("\n");
}

/**
 * One collapse, grouped into a per-file sub-collapse. Shared by the nitpick
 * bucket and the quiet-mode overflow bucket so the two read identically: a
 * reader who has opened one already knows how the other is laid out.
 */
function renderBucketSection(comments: ReviewComment[], summary: string, t: Translator): string {
  if (comments.length === 0) return "";

  const byFile = new Map<string, ReviewComment[]>();
  for (const c of comments) {
    const arr = byFile.get(c.path) ?? [];
    arr.push(c);
    byFile.set(c.path, arr);
  }

  const fileBlocks: string[] = [];
  for (const [path, group] of byFile) {
    const block: string[] = [];
    block.push(fileHeading(path, group.length));
    for (const c of group) {
      block.push(renderNitpickEntry(c, t));
      block.push("");
    }
    block.push("</blockquote></details>");
    fileBlocks.push(block.join("\n"));
  }

  return [
    `<details>`,
    `<summary>${summary}</summary><blockquote>`,
    "",
    fileBlocks.join("\n"),
    "",
    `</blockquote></details>`,
  ].join("\n");
}

function renderNitpicksSection(nitpicks: ReviewComment[], t: Translator): string {
  return renderBucketSection(nitpicks, t("reviewBody.nitpicksSummary", { count: nitpicks.length }), t);
}

/**
 * The quiet-profile overflow bucket, transcribed from the one captured review
 * body that uses it (`tests/e2e/reference/2026-09/coderabbit/review-summary.md`):
 * a `> [!NOTE]` explaining why the inline stream is short, then a single
 * `🟡 Other comments (N)` collapse holding everything that was held back.
 *
 * The note is not decoration. Without it a quiet review looks like a review
 * that found nothing, which is the one way this profile could do harm.
 */
function renderQuietOverflowSection(overflow: ReviewComment[], t: Translator): string {
  if (overflow.length === 0) return "";
  return [
    t("reviewBody.quietNote"),
    "",
    renderBucketSection(overflow, t("reviewBody.otherSummary", { count: overflow.length }), t),
  ].join("\n");
}

/**
 * Findings that named a line DiffSentry could not anchor to the diff, promoted
 * to the top of the review body as a flat list.
 *
 * DiffSentry posts each of these as a real file-scoped review thread, which
 * CodeRabbit does not — so reprinting the finding here (the shape backlog row
 * A10 records) would say everything twice, the thing formatReviewBody exists to
 * avoid. What the row is actually buying is severity, title and location at
 * zero clicks, and a flat list delivers that better than a collapse does: it is
 * promoted out of the `<details>` entirely rather than into a `<summary>`.
 */
function renderOutsideDiffCallout(outside: ReviewComment[], t: Translator): string {
  if (outside.length === 0) return "";
  const rows = outside.map((c) => {
    // Every finding that reaches this callout is demoted here specifically
    // because it was rated critical/major (see the two `outsideDiff:` call
    // sites in ai/parse.ts, both gated on that severity check) — so this row
    // is never actually unrated today. But the type still allows
    // `severity` to be absent, and A10's promise is severity, title and
    // location at zero clicks; a future call site that breaks the invariant
    // should not silently drop a third of that promise. Render a neutral
    // marker rather than nothing.
    const severity = `${c.severity ? SEVERITY_PREVIEW[c.severity] : "⚪"} ${t(`severity.${c.severity ?? "unrated"}`)}`;
    const title = ((c.displayTitle ?? c.title)?.trim() || c.body.split("\n")[0].slice(0, 120)).replace(/\*\*/g, "");
    const claimed = c.outsideDiff?.claimedLine;
    const where = claimed !== null && claimed !== undefined ? `${c.path}:${claimed}` : c.path;
    return `> * _${severity}_ · ${title} · \`${where}\``;
  });
  return [
    t("reviewBody.outsideIntro"),
    ">",
    t("reviewBody.outsideHeading", { count: outside.length }),
    ">",
    ...rows,
    ">",
    t("reviewBody.outsideOutro"),
  ].join("\n");
}

/** Severity glyph in a one-line preview; the label beside it comes from the same
 *  catalog keys as the inline header, so the two surfaces never disagree. */
const SEVERITY_PREVIEW: Record<NonNullable<ReviewComment["severity"]>, string> = {
  critical: "🔴",
  major: "🟠",
  minor: "🟡",
  trivial: "🔵",
};

function renderBulkAiPrompt(comments: ReviewComment[], t: Translator): string {
  const withPrompts = comments.filter((c) => c.aiAgentPrompt && c.aiAgentPrompt.trim());
  if (withPrompts.length === 0) return "";

  const byFile = new Map<string, ReviewComment[]>();
  for (const c of withPrompts) {
    const arr = byFile.get(c.path) ?? [];
    arr.push(c);
    byFile.set(c.path, arr);
  }

  // This is the largest attacker-controlled payload DiffSentry emits — every
  // finding on the PR concatenated into one prompt — so it carries the same
  // hardened preamble as the per-finding blocks, once at the top. Each bullet
  // is stripped of its own copy: both sides go through `ai/parse.ts`, so the
  // preamble here and the pattern that removes it there cannot drift apart.
  const sections: string[] = [AI_AGENT_PROMPT_PREAMBLE, ""];
  for (const [path, items] of byFile) {
    sections.push(`In \`${path}\`:`);
    for (const c of items) {
      const oneLine = stripAiAgentPromptPreamble(c.aiAgentPrompt ?? "");
      sections.push(`- Line ${c.line}: ${oneLine}`);
    }
    sections.push("");
  }

  return [
    `<details>`,
    `<summary>${t("reviewBody.bulkPromptSummary")}</summary>`,
    "",
    "```text",
    sections.join("\n").trim(),
    "```",
    "",
    `</details>`,
  ].join("\n");
}

/**
 * The review body's autofix block. Both of its checkboxes route to the autofix
 * command; they differ only in where the fixes land.
 *
 * The second one ("Create a new PR with the fixes") was rendered for months
 * with nothing behind it: its UUID appeared nowhere else in `src/`, there was
 * no `pulls.create` in the tree, and no handler read a review body at all. A
 * user who ticked it got no fixes, no PR and no error. Both boxes now carry the
 * routing the dispatcher reads (`src/webhook/dispatch.ts`, `pull_request_review`
 * `edited`) and both destinations exist (`src/stacked-pr.ts`).
 *
 * The visible labels are byte-identical to the corpus
 * (`tests/e2e/reference/2026-09/coderabbit/review-summary.md:110-111`) and are
 * unchanged. `action`/`delivery` live in the HTML comment, which is where
 * CodeRabbit keeps its own checkbox routing.
 */
function renderAutofixSection(t: Translator): string {
  const box = (delivery: "branch" | "stacked", label: string) =>
    `- [ ] <!-- ${JSON.stringify({ checkboxId: randomUUID(), action: "autofix", delivery })} --> ${label}`;
  return [
    `<details>`,
    `<summary>${t("reviewBody.autofixSummary")}</summary>`,
    "",
    t("reviewBody.autofixIntro"),
    "",
    box("branch", t("reviewBody.autofixBranch")),
    box("stacked", t("reviewBody.autofixStacked")),
    "",
    `</details>`,
  ].join("\n");
}

function renderFileList(summary: string, items: string[] | undefined): string {
  if (!items || items.length === 0) return "";
  const bullets = items.map((p) => `* \`${p}\``).join("\n");
  return [
    `<details>`,
    `<summary>${summary}</summary>`,
    "",
    bullets,
    "",
    `</details>`,
  ].join("\n");
}

function renderReviewInfo(meta: ReviewBodyMeta, runId: string, t: Translator): string {
  const config = [
    t("reviewBody.configUsed", { config: meta.configUsed ?? t("reviewBody.defaults") }),
    t("reviewBody.profile", { profile: meta.profile.toUpperCase() }),
    meta.plan ? t("reviewBody.plan", { plan: meta.plan }) : "",
    t("reviewBody.runId", { runId }),
  ]
    .filter(Boolean)
    .join("\n\n");

  const commitLink = (sha: string) =>
    `[\`${sha.slice(0, 7)}\`](https://github.com/${meta.owner}/${meta.repo}/commit/${sha})`;
  const commits = meta.incrementalFromSha
    ? t("reviewBody.incrementalCommits", { from: commitLink(meta.incrementalFromSha), to: commitLink(meta.headSha) })
    : meta.baseSha
    ? t("reviewBody.baseCommits", { from: commitLink(meta.baseSha), to: commitLink(meta.headSha) })
    : t("reviewBody.headCommits", { head: commitLink(meta.headSha) });

  const ignored = (meta.filesIgnoredByPathFilter ?? []).map((it) =>
    t("reviewBody.excludedBy", { path: it.path, reason: it.reason }),
  );
  const list = (
    key:
      | "filesProcessed"
      | "filesNoChanges"
      | "filesTrivial"
      | "filesSimilar"
      | "filesTruncated"
      | "filesTooLarge",
    items: string[] | undefined,
  ) => renderFileList(t(`reviewBody.${key}`, { count: items?.length ?? 0 }), items);

  // Optional file-list blocks return "" when the list is empty — drop those
  // entries (only those entries) so we don't emit double blank lines. The
  // OTHER blank lines in this array are load-bearing: GitHub's markdown
  // parser only parses content inside <details> when it's preceded by a
  // blank line after <summary>. Without them, [text](url) renders literally.
  const sections = [
    `<details>`,
    `<summary>${t("reviewBody.infoSummary")}</summary>`,
    "",
    `<details>`,
    `<summary>${t("reviewBody.runConfigSummary")}</summary>`,
    "",
    config,
    "",
    `</details>`,
    "",
    `<details>`,
    `<summary>${t("reviewBody.commitsSummary")}</summary>`,
    "",
    commits,
    "",
    `</details>`,
    "",
    ignored.length === 0
      ? ""
      : [
          `<details>`,
          `<summary>${t("reviewBody.filesIgnored", { count: ignored.length })}</summary>`,
          "",
          ignored.join("\n"),
          "",
          `</details>`,
        ].join("\n"),
    list("filesProcessed", meta.filesProcessed),
    list("filesNoChanges", meta.filesNoReviewableChanges),
    list("filesTrivial", meta.filesSkippedTrivial),
    list("filesSimilar", meta.filesSkippedSimilar),
    list("filesTruncated", meta.filesTruncatedForSize),
    list("filesTooLarge", meta.filesSkippedForSize),
    `</details>`,
  ];
  // Stitch with single newlines but interleave blank lines between non-empty
  // file-list blocks so each one keeps its own <summary>-then-blank pattern.
  const out: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (s === "" && out[out.length - 1] === "") continue; // collapse double blanks
    out.push(s);
  }
  return out.join("\n");
}

export function formatReviewBody(
  result: ReviewResult,
  meta: ReviewBodyMeta,
  t: Translator = en,
): string {
  // Buckets, by where each finding ends up in the rendered PR.
  //
  //   inline    → resolvable line threads (posted by submitReview)
  //   fileLevel → resolvable file threads (posted by submitReview); NOT rendered
  //               here, or they'd say everything twice
  //   prBody    → prose in this body; the only unresolvable channel, so it's
  //               split by confidence: high gets its own section, the rest
  //               collapses
  //
  // The "posted" count spans everything visibly actionable across all three, so
  // a blocking review whose only finding is unanchored still reads honestly
  // instead of "Actionable comments posted: 0".
  const fileLevel = result.comments.filter(isFileLevelFinding);
  const outsideDiff = result.comments.filter(isOutsideDiffFinding);
  const prBody = result.comments.filter(isPrBodyFinding);
  const inline = result.comments.filter((c) => !c.prLevel);
  // Under the quiet profile the overflow findings are NOT posted inline (the
  // reviewer tags them, submitReview skips them), so this body is the only
  // place they appear. They are excluded from the nitpick collapse to keep
  // them from being listed twice.
  const quietOverflow = inline.filter((c) => c.quietOverflow);
  const nitpicks = inline.filter((c) => !c.quietOverflow && isNitpick(c));
  const prBodyProminent = prBody.filter(isVisiblyActionable);
  const prBodyUncertain = prBody.filter((c) => !isVisiblyActionable(c));
  const actionableCount = [...inline, ...fileLevel, ...prBody].filter(isVisiblyActionable).length;
  const runId = randomUUID();

  const sections: string[] = [];

  // Parse failure: lead with the honest banner so the review never reads as a
  // clean pass. The flag is threaded straight from ReviewResult (set in
  // parse.ts when JSON extraction fails). With no AI inline comments, a silent
  // body would read as approval, so the gap is explicit and promises a retry.
  if (result.parseFailed) {
    sections.push(t("reviewBody.parseFailed", { botName: meta.botName }));
  }

  sections.push(t("reviewBody.actionable", { count: actionableCount }));

  // The review body goes from its header straight into structured blocks.
  //
  // CodeRabbit has opened this way since April — 0 of 25 September review
  // bodies carry a narrative paragraph. DiffSentry opened 18 of 23 with one.
  // This is the densest surface either bot posts and the first one a reader
  // lands on, so a paragraph in front of the structured blocks costs a scroll
  // on every review; and the walkthrough comment already carries a 1-2 sentence
  // prose summary on 10 of 10 PRs, which is the right home for narrative.
  //
  // So the paragraph moves rather than disappears — which is only true while a
  // walkthrough is actually posted. With `reviews.walkthrough.enabled: false`
  // there is no other narrative on the PR at all, so the paragraph stays.
  //
  // It is also suppressed on the parse-failure path when there are no findings:
  // the synthesized text reads as "no actionable findings", which contradicts
  // the banner above it.
  const suppressSummary = result.parseFailed && result.comments.length === 0;
  if (meta.walkthroughPosted === false && !suppressSummary && result.summary?.trim()) {
    sections.push(result.summary.trim());
  }

  // Above every collapse: the findings that wanted a line and could not get
  // one. A reader who stops here has still seen what fell outside the diff.
  const outsideDiffBlock = renderOutsideDiffCallout(outsideDiff, t);
  if (outsideDiffBlock) sections.push(outsideDiffBlock);

  const prLevelBlock = renderPrLevelSection(prBodyProminent, t);
  if (prLevelBlock) sections.push(prLevelBlock);

  const quietBlock = renderQuietOverflowSection(quietOverflow, t);
  if (quietBlock) sections.push(quietBlock);

  const nitpicksBlock = renderNitpicksSection(nitpicks, t);
  if (nitpicksBlock) sections.push(nitpicksBlock);

  const uncertainBlock = renderUncertainPrLevelSection(prBodyUncertain, t);
  if (uncertainBlock) sections.push(uncertainBlock);

  // Only inline comments feed the bulk agent prompt — its entries are keyed by
  // `path`/`line`, which PR-level findings don't have (their agent prompt is
  // already shown inline in the PR-level section above).
  const bulkPrompt = renderBulkAiPrompt(inline, t);
  if (bulkPrompt) sections.push(bulkPrompt);

  if (result.comments.length > 0) {
    sections.push(renderAutofixSection(t));
  }

  sections.push("---");
  sections.push(renderReviewInfo(meta, runId, t));
  sections.push(REVIEW_BODY_MARKER);

  return sections.join("\n\n");
}
