import { randomUUID } from "node:crypto";
import { Config, AIProvider, CodegenDelivery, DiffBudgetConfig, FileChange, PRContext, PriorReviewContext, RepoConfig, ReviewComment } from "./types.js";
import { buildProvider, ProviderSpec } from "./ai/provider-factory.js";
import { FailoverProvider } from "./ai/failover.js";
import { isAiTimeoutError } from "./ai/timeout.js";
import { EMPTY_THREAD_SUMMARY, GitHubClient, REVIEW_STATUS_CONTEXT, type ReviewThreadSummary } from "./github.js";
import { assessShipSignals, renderShipCheck, resolveDisplayVerdict, resolveReviewStatus, type CommitStatusLike, type ThreadGate } from "./ship-check.js";
import { en, translatorFor, type Translator } from "./i18n.js";
import { loadRepoConfig, mergeWithDefaults, shouldReviewPR, isPathIncluded } from "./repo-config.js";
import { WALKTHROUGH_MARKER, formatWalkthrough, formatWalkthroughInner, wrapWalkthroughCollapse, formatPRSummary } from "./walkthrough.js";
import { parseCommand, formatHelpMessage, formatConfigMessage, formatUnknownCommandMessage } from "./commands.js";
import type { SlashOptions } from "./slash-commands.js";
import { parseIssueCommand, formatIssueHelpMessage } from "./issue-commands.js";
import { buildIssueSummaryInstruction, buildIssuePlanInstruction, buildReviewPrompt } from "./ai/prompt.js";
import {
  synthesizeReviewSummary,
  buildReviewComment,
  isRepeatPrLevelFinding,
  prLevelRepeatKeysFor,
  stripFences,
} from "./ai/parse.js";
import { verifyFindings } from "./ai/verify.js";
import { LearningsStore, synthesizeLearning, extractFindingMeta, formatFindingLocation, type FindingContext } from "./learnings.js";
import { parseIssueReferences, fetchLinkedIssues, formatIssuesForWalkthrough } from "./issues.js";
import { runPreMergeChecks, formatCheckResults, getOverallStatus, describePreMergeStatus, buildCheckPrompt, parseCheckResponse } from "./pre-merge.js";
import { generateDocstrings, generateTests, simplifyCode, autofix, formatTouchReply } from "./finishing-touches.js";
import { formatReviewBody, reconcileApproval, isVisiblyActionable, isQuietOverflow } from "./review-body.js";
import { encodeState, encodeStateRef, extractState, replaceState, isTrivialPatch, WalkthroughState } from "./walkthrough-state.js";
import { addressedCommitRange, renderAddressedNote, stampRaisedShas } from "./addressed-commits.js";
import { assessRisk, renderRiskVerdict, renderRiskFactors, assessCoverage, renderCoverageBlock, shouldSuggestSplit, renderSplitSuggestion, renderConfidenceAggregate, computeReviewerDeltas, renderReviewerDeltaBlock, calibrateSeverities, resolveSeverityCalibration, renderSeverityCalibrationBlock, type CalibrationResult } from "./insights.js";
import { suggestReviewersFromBlame, renderSuggestedReviewers, combineReviewers, renderCombinedReviewers } from "./blame-reviewers.js";
import { loadCodeowners, ownersForFiles } from "./codeowners.js";
import { findPriorBotThreadsForPaths, renderPriorDiscussionsBlock, diffWithOtherPR, renderDiffPRReply } from "./cross-pr.js";
import { renderStickyStatus, STICKY_MARKER } from "./sticky-status.js";
import { RELEASE_NOTES_PROMPT, sanitiseReleaseNotes } from "./release-notes.js";
import { assessChecks } from "./checks-state.js";
import {
  AUTO_RELEASE_NOTES_MARKER,
  describesHead,
  isAutoReleaseNotesEnabled,
  renderAutoReleaseNotes,
} from "./auto-release-notes.js";
import { recordRepo, recordPR, recordReview, recordFindings, recordPatternHits, recordIssue, recordIssueAction, getSuppressedFingerprints, listCustomRulesForRepo, deleteReviewJob, getWalkthroughState, saveWalkthroughState } from "./storage/dao.js";
import { applyReactionFeedback } from "./feedback.js";
import { runSafetyScanners } from "./safety-scanner.js";
import { findingSource } from "./finding-source.js";
import { languageInstruction } from "./i18n.js";
import { runPatternChecks } from "./pattern-checks.js";
import { runStaticAnalysis, resolveCheckoutDir, dedupeStaticFindings } from "./static-analysis.js";
import { scanDependencyChanges, renderDepBlock } from "./dep-scanner.js";
import { detectDescriptionDrift, applyDriftToApproval, renderDriftBlock, reviewCommitMessages, renderCommitCoachBlock, reviewPRTitle, renderTitleCoachBlock, scanLicenseHeaders, renderLicenseHeaderBlock } from "./drift.js";
import { createHash } from "node:crypto";
import { logger } from "./logger.js";
import { bus } from "./realtime/bus.js";
import { runWithCostContext, getCostContext, setCostReviewId, flushCostEvents } from "./ai/cost.js";
import { isPauseAll, resolveProfileOverride, resolveMaxFilesOverride } from "./settings/overrides.js";
import { reviewQueue, type ReviewHandle } from "./realtime/queue.js";
import { buildGraphContext } from "./graph-context.js";
import { applyDiffBudget, resolveDiffBudget } from "./ai/diff-budget.js";
import { primaryModelId, readCachedReview, reviewCacheKey, writeCachedReview } from "./ai/review-cache.js";

/** Map a PR chat command to the cost-attribution kind for its AI calls. */
function costKindForCommand(type: string): string {
  switch (type) {
    case "review":
    case "full_review":
      return "review";
    case "summary":
      return "summary";
    case "generate_docstrings":
    case "generate_tests":
    case "simplify":
    case "autofix":
      return "finishing-touch";
    default:
      return "chat";
  }
}

export function normalizePatchForHash(filename: string, patch: string): string {
  // Strip metadata lines, collapse all whitespace, drop blanks so the patch
  // hash survives re-indenting and trivial reflows. Unlike a naive normalize,
  // this is collision-resistant: it preserves each line's add/remove direction
  // (a normalized +/- marker) and folds the filename into the input, so the
  // same text added vs removed — or identical edits in different files — no
  // longer hash to the same value.
  const body = patch
    .split("\n")
    .filter((l) => !l.startsWith("@@") && !l.startsWith("---") && !l.startsWith("+++"))
    .map((l) => {
      const marker = l[0] === "+" ? "+" : l[0] === "-" ? "-" : " ";
      const content = l.replace(/^[+-]/, "").replace(/\s+/g, " ").trim();
      return content.length > 0 ? `${marker}${content}` : "";
    })
    .filter((l) => l.length > 0)
    .join("\n");
  return `${filename}\n${body}`;
}

function patchHash(filename: string, patch: string): string {
  return createHash("sha256").update(normalizePatchForHash(filename, patch)).digest("hex").slice(0, 16);
}

/**
 * Splits the PR's files into the set worth reviewing line-by-line and the sets
 * deliberately skipped (trivial diffs, and — in incremental mode — files whose
 * patch is byte-identical to the last review).
 *
 * `allFiles` is returned alongside deliberately: callers that reason about the
 * PR as a whole rather than about individual lines (description drift, most
 * notably) MUST use it rather than `filesToReview`. Judging a whole-PR
 * description against the incremental slice reports every claim whose code
 * landed in an earlier commit as unsupported.
 */
export function partitionFilesForReview(
  files: FileChange[],
  mode: "full" | "incremental",
  priorFileShas: Record<string, string> | undefined,
): {
  allFiles: FileChange[];
  filesToReview: FileChange[];
  currentFileShas: Record<string, string>;
  filesSkippedSimilar: string[];
  filesSkippedTrivial: string[];
} {
  const currentFileShas: Record<string, string> = {};
  const filesSkippedSimilar: string[] = [];
  const filesSkippedTrivial: string[] = [];
  const filesToReview: FileChange[] = [];

  for (const f of files) {
    const ph = patchHash(f.filename, f.patch);
    currentFileShas[f.filename] = ph;
    if (isTrivialPatch(f.patch)) {
      filesSkippedTrivial.push(f.filename);
      continue;
    }
    if (mode === "incremental" && priorFileShas?.[f.filename] === ph) {
      filesSkippedSimilar.push(f.filename);
      continue;
    }
    filesToReview.push(f);
  }

  return { allFiles: files, filesToReview, currentFileShas, filesSkippedSimilar, filesSkippedTrivial };
}

/**
 * Package the already-reviewed part of an incremental review's PR as read-only
 * prompt context, sized to whatever review budget the delta left unspent.
 *
 * `usedChars` is what the prompt has already committed to (the budgeted delta
 * plus the graph related-context section). Prior context is strictly secondary:
 * it never displaces the diff actually under review, and when there isn't room
 * for even one more file it degrades to naming the files rather than pushing
 * the prompt past `per_review_chars`. Naming alone is most of the value — the
 * false "you never implemented this" finding comes from the model believing
 * those files aren't in the PR at all.
 */
export function buildPriorReviewContext(params: {
  /** Files in this PR already reviewed on an earlier commit. */
  files: FileChange[];
  cfg: DiffBudgetConfig | undefined;
  usedChars: number;
}): PriorReviewContext | undefined {
  const { files, cfg, usedChars } = params;
  if (files.length === 0) return undefined;

  const resolved = resolveDiffBudget(cfg);
  // Budgeting off ⇒ the caller has opted out of size limits entirely; send the
  // patches as-is, exactly as the primary diff is sent.
  if (!resolved.enabled) return { files };

  const headroom = resolved.perReviewChars - usedChars;
  // applyDiffBudget floors its per-review budget at per_file_chars (it never
  // sends an empty diff), so anything below that floor would overshoot rather
  // than trim. Name the files instead.
  if (headroom < resolved.perFileChars) return { files, namesOnly: true };

  return {
    files,
    budget: applyDiffBudget(
      files.map((f) => ({ filename: f.filename, patch: f.patch })),
      { ...cfg, per_review_chars: headroom },
    ),
  };
}

/**
 * Drop inline findings the model raised against a context-only file.
 *
 * The prior-review files are in the prompt to be READ, not reviewed — they were
 * reviewed on an earlier commit and their threads already exist. The prompt says
 * so; this is the deterministic backstop, so a model that comments on them
 * anyway can't turn every push into a re-litigation of the whole branch.
 * PR-level findings are never touched — those are whole-PR by definition, and
 * reasoning about the whole PR is exactly why the context is there. They are
 * matched on the `prLevel` flag, NOT on an empty path: a PR-level finding may
 * now name the file it concerns (a drift finding, or a `prLevelComments` entry
 * with a path), and that file is very often a context-only one — "the README
 * documents a command this compose change doesn't support" is precisely the
 * cross-file claim the prior-review context exists to make possible.
 */
export function dropContextOnlyFindings(
  comments: ReviewComment[],
  prior: PriorReviewContext | undefined,
): ReviewComment[] {
  if (!prior || prior.files.length === 0) return comments;
  const contextOnly = new Set(prior.files.map((f) => f.filename));
  return comments.filter((c) => c.prLevel || !c.path || !contextOnly.has(c.path));
}

/**
 * What DiffSentry says when a review-thread conversation ends the finding.
 *
 * It already decides this and already acts on it — the judge below asks whether
 * the exchange settled the suggestion, then collapses the thread. What it did
 * not do was say so. A thread that folds shut mid-conversation with no word
 * reads as a glitch, and the failure case was worse: when the mutation was
 * refused the thread simply stayed open, looking to the author exactly like one
 * DiffSentry had decided to leave open on purpose.
 *
 * This is NOT the same machinery as the `✅ Addressed in commit(s) …` note.
 * That one is triggered by a push, needs per-finding commit state to say
 * anything, and names commits. This one is triggered by a conversation, needs
 * no persisted state at all, and is a receipt for a mutation just attempted.
 * They share only an outcome. Both strings are transcribed from the captured
 * corpus (`tests/e2e/reference/2026-09/coderabbit/inline.md:982`;
 * `2026-09/drift.md:191` for the failure form).
 */
export const THREAD_RESOLVED_NOTE = "✅ Review thread resolved.";
export const THREAD_RESOLVE_FAILED_NOTE =
  "I couldn't resolve this review thread on the repository platform, so it remains open. Please retry or resolve it manually.";

const WALKTHROUGH_START = "<!-- walkthrough_start -->";
const WALKTHROUGH_END = "<!-- walkthrough_end -->";
const STATUS_MARKER = "<!-- DiffSentry Status -->";

function tipsFooter(botName: string): string {
  return `\n\n---\n\n<sub>Comment \`@${botName} help\` to get the list of available commands and usage tips.</sub>`;
}

/**
 * The four finishing-touch checkboxes, each offering both destinations.
 *
 * Until now every touch offered exactly one: "Push … commit to this branch".
 * CodeRabbit nests two under each — `Create stacked PR` / `Commit on current
 * branch` for docstrings (9/15 walkthroughs), `Create PR with unit tests` /
 * `Commit unit tests in branch \`<name>\`` for tests, `Create PR with
 * simplified code` / `Commit simplified code in branch \`<name>\`` for
 * simplify. Those visible strings are transcribed from the captured corpus
 * (`tests/e2e/reference/2026-09/coderabbit/walkthrough.md:164`, `:171`,
 * `:1667`) and must stay byte-identical to it.
 *
 * Autofix has no corpus finishing-touch form — CodeRabbit's autofix lives in
 * the review body (`renderAutofixSection` in review-body.ts) — so it follows
 * the docstrings shape, which is the corpus's generic pair.
 *
 * Routing lives in the HTML comment beside `checkboxId`, not in the label,
 * because `Create stacked PR` now appears under two different touches and a
 * label match could no longer tell them apart. CodeRabbit puts its own routing
 * (`radioGroupId`) in exactly that place.
 *
 * `radioGroupId` is deliberately NOT emitted. GitHub renders no radio
 * semantics from it — both boxes stay independently tickable whether it is
 * present or not — so the only thing that could honour it is our own parser,
 * and the grouping it would name is the one `action` already names. That is
 * the field exclusivity is keyed on: `newlyCheckedTriggers` in
 * `webhook/checkbox.ts` runs at most one delivery per action, both within a
 * single edit and across edits, reading the pre-edit body to see that a
 * sibling box has already fired. A second key for the same grouping, read by
 * nothing, would be one more affordance declared with nothing behind it —
 * which is the defect this change exists to close.
 */
export function finishingTouchesBlock(headBranch: string): string {
  const branchLabel = headBranch ? `\`${headBranch}\`` : "this branch";
  const box = (action: string, delivery: "branch" | "stacked", label: string) =>
    `- [ ] <!-- ${JSON.stringify({ checkboxId: randomUUID(), action, delivery })} -->   ${label}`;

  const touch = (summary: string, action: string, stacked: string, branch: string) => [
    "<details>",
    `<summary>${summary}</summary>`,
    "",
    box(action, "stacked", stacked),
    box(action, "branch", branch),
    "",
    "</details>",
    "",
  ];

  return [
    "<details>",
    "<summary>✨ Finishing Touches</summary>",
    "",
    ...touch(
      "🧪 Generate unit tests (beta)",
      "generate_tests",
      "Create PR with unit tests",
      `Commit unit tests in branch ${branchLabel}`,
    ),
    ...touch(
      "📝 Generate docstrings (beta)",
      "generate_docstrings",
      "Create stacked PR",
      "Commit on current branch",
    ),
    ...touch(
      "🧹 Simplify (beta)",
      "simplify",
      "Create PR with simplified code",
      `Commit simplified code in branch ${branchLabel}`,
    ),
    ...touch(
      "🪄 Autofix unresolved comments (beta)",
      "autofix",
      "Create stacked PR",
      "Commit on current branch",
    ),
    "</details>",
  ].join("\n");
}

/**
 * The "working on it" line for a finishing touch. Says the destination up
 * front, because the two destinations differ in what they do to the head
 * branch and the user should not have to wait for the receipt to find out
 * which one they picked.
 */
function deliveryAck(what: string, delivery: CodegenDelivery | undefined): string {
  return delivery === "stacked"
    ? `${what}, to deliver as a stacked PR...`
    : `${what}...`;
}

function actionsPerformed(action: string, note?: string): string {
  const inner = note ? `${action}\n\n> ${note}` : action;
  return [
    "<details>",
    "<summary>✅ Actions performed</summary>",
    "",
    inner,
    "",
    "</details>",
    "",
    "<!-- This is an auto-generated reply by DiffSentry -->",
  ].join("\n");
}

function pauseNotice(botName: string, reason: "manual" | "auto", threshold?: number): string {
  const heading = "## Reviews paused";
  const body = reason === "auto" && threshold
    ? `It looks like this branch is under active development. To avoid overwhelming you with review comments, DiffSentry has automatically paused after ${threshold} reviewed commits. You can configure this behavior by changing the \`reviews.auto_review.auto_pause_after_reviewed_commits\` setting.`
    : `Automatic reviews are paused for this PR.`;
  return [
    "> [!NOTE]",
    `> ${heading}`,
    "> ",
    `> ${body}`,
    "> ",
    "> Use the following commands to manage reviews:",
    `> - \`@${botName} resume\` to resume automatic reviews.`,
    `> - \`@${botName} review\` to trigger a single review.`,
  ].join("\n");
}

function resumeNotice(): string {
  return [
    "> [!NOTE]",
    "> ## Reviews resumed",
    "> ",
    "> Automatic reviews have been re-enabled for this PR.",
  ].join("\n");
}

// In-memory state per PR
const pausedPRs = new Set<string>();
const reviewCountByPR = new Map<string, number>();
// In-flight reviews + their lifecycle live in the shared reviewQueue registry
// (src/realtime/queue.ts), which owns the AbortControllers that used to sit in
// a bare `activeReviews` map here and additionally powers the /queue board.

// In-memory state per issue. Separate keyspace from PRs because GitHub uses
// the same number sequence for both — we don't want pausing PR #42 to also
// silence issue #42.
const pausedIssues = new Set<string>();
const ISSUE_SUMMARY_MARKER = "<!-- DiffSentry Issue Summary -->";
const ISSUE_TIPS_MARKER = "<!-- DiffSentry Issue Tips -->";

function prKey(owner: string, repo: string, pullNumber: number): string {
  return `${owner}/${repo}#${pullNumber}`;
}

/**
 * PRs currently having automatic release notes drafted, keyed by PR and head
 * SHA. See `maybePostAutoReleaseNotes` for why an in-memory set is the right
 * half of the idempotency guard and what the other half is.
 */
const autoReleaseNotesInFlight = new Set<string>();

function issueKey(owner: string, repo: string, issueNumber: number): string {
  return `issue:${owner}/${repo}#${issueNumber}`;
}

function issueTipsFooter(botName: string): string {
  return `\n\n---\n\n<sub>Comment \`@${botName} help\` for issue commands. Mention me with a question to get a grounded answer.</sub>`;
}

export class Reviewer {
  private ai: AIProvider;
  private github: GitHubClient;
  private config: Config;
  private learnings: LearningsStore;

  /** Slash-command parsing options derived from server config. */
  private slashOptions(): SlashOptions {
    return { enabled: this.config.slashCommands, bare: this.config.bareSlashCommands };
  }

  constructor(config: Config) {
    this.config = config;
    this.github = new GitHubClient(config);
    this.learnings = new LearningsStore(config.learningsDir);

    const primarySpec: ProviderSpec = {
      provider: config.aiProvider,
      anthropicApiKey: config.anthropicApiKey,
      anthropicModel: config.anthropicModel,
      anthropicBaseUrl: config.anthropicBaseUrl,
      openaiApiKey: config.openaiApiKey,
      openaiModel: config.openaiModel,
      openaiBaseUrl: config.openaiBaseUrl,
      localAiBaseUrl: config.localAiBaseUrl,
      localAiApiKey: config.localAiApiKey,
      localAiModel: config.localAiModel,
      localAiJsonMode: config.localAiJsonMode,
      localAiReasoningEffort: config.localAiReasoningEffort,
      // Short deadline ONLY when there's a backup to fail over to; otherwise the
      // primary keeps the full budget (unchanged behavior).
      timeoutMs: config.backupAiProvider ? config.primaryAiTimeoutMs : config.aiRequestTimeoutMs,
    };
    const primary = buildProvider(primarySpec);

    if (config.backupAiProvider) {
      const backupSpec: ProviderSpec = {
        provider: config.backupAiProvider,
        anthropicApiKey: config.backupAnthropicApiKey,
        anthropicModel: config.backupAnthropicModel ?? config.anthropicModel,
        anthropicBaseUrl: config.backupAnthropicBaseUrl,
        openaiApiKey: config.backupOpenaiApiKey,
        openaiModel: config.backupOpenaiModel ?? config.openaiModel,
        openaiBaseUrl: config.backupOpenaiBaseUrl,
        localAiBaseUrl: config.backupLocalAiBaseUrl,
        localAiApiKey: config.backupLocalAiApiKey,
        localAiModel: config.backupLocalAiModel ?? "",
        localAiJsonMode: config.backupLocalAiJsonMode ?? true,
        localAiReasoningEffort: config.backupLocalAiReasoningEffort,
        timeoutMs: config.aiRequestTimeoutMs,
        // Distinguish a same-type backup in cost/log attribution.
        label: config.backupAiProvider === "openai-compatible" ? "openai-compatible-backup" : undefined,
      };
      const backup = buildProvider(backupSpec);
      this.ai = new FailoverProvider(primary, backup, {
        circuitThreshold: config.backupCircuitThreshold,
        circuitCooldownMs: config.backupCircuitCooldownMs,
      });
      logger.info(
        { primary: config.aiProvider, backup: config.backupAiProvider },
        "AI failover enabled (primary → backup)",
      );
    } else {
      this.ai = primary;
    }
  }

  // ─── Public helper for server.ts (parent-comment lookup) ───
  async getInstallationOctokit(installationId: number) {
    return this.github.getInstallationOctokit(installationId);
  }

  // ─── Diagnostics surface (first-run experience) ──────────────
  /** The provider + model currently in effect (non-secret). */
  aiTarget(): { provider: Config["aiProvider"]; model: string } {
    const provider = this.config.aiProvider;
    const model =
      provider === "anthropic"
        ? this.config.anthropicModel
        : provider === "openai-compatible"
          ? this.config.localAiModel
          : this.config.openaiModel;
    return { provider, model };
  }

  /**
   * Fire a tiny, cheap completion at the configured AI provider to prove it is
   * reachable and the credentials work. Returns timing + a short echo on
   * success, or the error message on failure — never throws.
   */
  async testAiProvider(): Promise<{
    ok: boolean;
    provider: Config["aiProvider"];
    model: string;
    latencyMs: number;
    reply?: string;
    error?: string;
  }> {
    const { provider, model } = this.aiTarget();
    const start = Date.now();
    try {
      const reply = await this.ai.complete(
        "You are a connectivity probe for DiffSentry. Reply with the single word: pong",
        "ping",
        { maxTokens: 16 },
      );
      return { ok: true, provider, model, latencyMs: Date.now() - start, reply: reply.trim().slice(0, 200) };
    } catch (err) {
      return {
        ok: false,
        provider,
        model,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Live GitHub-side diagnostics (installations, webhook health, rate limit). */
  async getGithubDiagnostics() {
    return this.github.getAppDiagnostics();
  }

  // ─── Push-driven auto-resolve (runs even when reviews are paused) ─────
  async autoResolveOnPush(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number
  ): Promise<void> {
    const log = logger.child({ owner, repo, pr: pullNumber });
    try {
      const ctx = await this.github.getPRContext(installationId, owner, repo, pullNumber);
      const changedFiles = ctx.files.map((f) => f.filename);
      if (changedFiles.length === 0) return;

      // One lazy read of the state, shared by the two things that need it: the
      // addressed note, which runs while the threads are still open, and the
      // retirement, which runs once they are closed. Shared so the two see the
      // same snapshot, and lazy so a push that resolves nothing still costs
      // nothing — `addressedNote` is only ever called for a thread about to be
      // closed, so on the common quiet push neither the comment nor the commit
      // list is fetched at all.
      let statePromise: ReturnType<Reviewer["loadWalkthroughStateFor"]> | null = null;
      const loadState = () =>
        (statePromise ??= this.loadWalkthroughStateFor(installationId, owner, repo, pullNumber));

      let notePromise: Promise<((fingerprint: string) => string | null) | undefined> | null = null;
      const addressedNote = async (fingerprint: string): Promise<string | null> => {
        notePromise ??= loadState().then((loaded) =>
          this.buildAddressedNote(installationId, owner, repo, pullNumber, loaded?.state),
        );
        return (await notePromise)?.(fingerprint) ?? null;
      };

      const { resolved, fingerprints, paths } = await this.github.resolveAddressedThreads(
        installationId, owner, repo, pullNumber, changedFiles, { addressedNote }
      );
      if (resolved > 0) {
        log.info({ resolved }, "Push auto-resolve: closed addressed threads");
        // Before the status sync, and awaited: the review pass queued behind
        // this reads the state to build its dedup set and its skip list, and
        // either one left standing would suppress the re-raise of a finding
        // this just closed on nothing but a file having changed.
        await this.retireResolvedThreadState(await loadState(), installationId, owner, repo, pullNumber, fingerprints, paths);
        await this.syncReviewCommitStatus(installationId, owner, repo, pullNumber, { headSha: ctx.headSha });
      }
    } catch (err) {
      log.warn({ err }, "Push auto-resolve failed");
    }
  }

  /**
   * The walkthrough comment and the state it carries, preferring the database
   * row the review pass writes first. Returns null when neither exists — a PR
   * whose walkthrough predates state, or one DiffSentry has never reviewed.
   */
  private async loadWalkthroughStateFor(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<{ comment: { id: number; body: string } | null; state: WalkthroughState } | null> {
    const comment = await this.github
      .findCommentByMarker(installationId, owner, repo, pullNumber, WALKTHROUGH_MARKER)
      .catch(() => null);
    const state = getWalkthroughState(owner, repo, pullNumber) ?? extractState(comment?.body);
    if (!state) return null;
    return { comment, state };
  }

  /**
   * A function from a finding's fingerprint to the `✅ Addressed in commit(s) …`
   * line for the thread carrying it, or undefined when no thread on this PR can
   * produce one.
   *
   * Short-circuits before the commit fetch whenever the state holds no
   * `findingShas` — the field is new, so every PR reviewed before it shipped
   * lands here, and those PRs must cost exactly what they cost yesterday rather
   * than an extra paginated API call per push forever.
   */
  private async buildAddressedNote(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    state: WalkthroughState | undefined,
  ): Promise<((fingerprint: string) => string | null) | undefined> {
    const findingShas = state?.findingShas;
    if (!findingShas || Object.keys(findingShas).length === 0) return undefined;
    let shas: string[];
    try {
      shas = (await this.github.listPRCommits(installationId, owner, repo, pullNumber)).map((c) => c.sha);
    } catch (err) {
      logger.child({ owner, repo, pr: pullNumber }).warn({ err }, "Could not list PR commits for the addressed note");
      return undefined;
    }
    // The push path has no repo config; the review pass left the language in state.
    const t = translatorFor(state.language);
    return (fingerprint: string) => {
      const range = addressedCommitRange(findingShas[fingerprint], shas);
      return range ? renderAddressedNote(range, t) : null;
    };
  }

  /**
   * Forget everything that would keep the next review pass from raising the
   * findings whose threads were just closed.
   *
   * Two records have to go, and dropping only one loses the finding just as
   * completely:
   *   - its `postedFingerprints` entry, or cross-review dedup filters the
   *     re-raise out after the model has made it;
   *   - its file's `fileShas` entry, or `partitionFilesForReview` skips the file
   *     before the model ever looks. That second one bites hardest on the files
   *     this push never touched — and auto-resolve closes threads on those too,
   *     since it works from the PR's whole diff.
   *
   * Only push auto-resolve calls this, and only for threads it closed itself.
   * A resolution by a human is a judgement — "addressed", or "won't fix" — and
   * must stay permanent; auto-resolve carries no such judgement, so the finding
   * has to earn its silence from a fresh look at the code instead.
   *
   * Writes both homes deliberately. The next pass prefers the database row and
   * falls back to the comment blob, so amending only one leaves the other to
   * overrule it — invisibly, and only on the deployments configured the other
   * way. Best-effort throughout: this is bookkeeping, and it must never keep
   * `autoResolveOnPush` from reaching the commit-status sync.
   */
  private async retireResolvedThreadState(
    loaded: { comment: { id: number; body: string } | null; state: WalkthroughState } | null,
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    fingerprints: string[],
    paths: string[],
  ): Promise<void> {
    if (fingerprints.length === 0 && paths.length === 0) return;
    const log = logger.child({ owner, repo, pr: pullNumber });
    try {
      if (!loaded) return;
      const { comment, state: priorState } = loaded;

      const retiringFps = new Set(fingerprints);
      const keptFps = (priorState.postedFingerprints ?? []).filter((fp) => !retiringFps.has(fp));
      const retiringPaths = new Set(paths);
      const keptShas = Object.fromEntries(
        Object.entries(priorState.fileShas ?? {}).filter(([path]) => !retiringPaths.has(path)),
      );
      // The raised-at SHA goes with the fingerprint it belongs to. Left behind,
      // it would be stale the moment the finding is re-raised on a later push:
      // the range would start from the first raise rather than the latest, and
      // name commits the reader already saw the thread survive.
      const keptFindingShas = Object.fromEntries(
        Object.entries(priorState.findingShas ?? {}).filter(([fp]) => !retiringFps.has(fp)),
      );

      const droppedFps = (priorState.postedFingerprints ?? []).length - keptFps.length;
      const droppedShas = Object.keys(priorState.fileShas ?? {}).length - Object.keys(keptShas).length;
      // Nothing recorded for what we closed. Skip the writes rather than churn
      // the walkthrough comment on every push.
      if (droppedFps === 0 && droppedShas === 0) return;

      const nextState: WalkthroughState = {
        ...priorState,
        ...(priorState.postedFingerprints ? { postedFingerprints: keptFps } : {}),
        ...(priorState.fileShas ? { fileShas: keptShas } : {}),
        ...(priorState.findingShas ? { findingShas: keptFindingShas } : {}),
        updatedAt: new Date().toISOString(),
      };
      saveWalkthroughState(owner, repo, pullNumber, nextState);
      if (comment?.body) {
        const nextBody = replaceState(comment.body, nextState);
        if (nextBody !== comment.body) {
          await this.github.upsertComment(
            installationId, owner, repo, pullNumber, nextBody, WALKTHROUGH_MARKER,
          );
        }
      }
      log.info(
        { retiredFingerprints: droppedFps, reopenedFiles: droppedShas },
        "Push auto-resolve: retired the state of the threads it closed",
      );
    } catch (err) {
      log.warn({ err }, "Failed to retire state for auto-resolved threads");
    }
  }

  // ─── Stale review-status refresh ─────────────────────────────
  /**
   * `reviews.thread_gate` and `language` for a repo, read from the default branch
   * like every other config read. Best-effort by design: this only ever chooses between
   * gating and not gating, so an unreadable config falls back to the documented
   * default rather than aborting the status sync.
   */
  private async loadThreadGate(
    installationId: number,
    owner: string,
    repo: string,
  ): Promise<{ gate?: ThreadGate; language?: unknown }> {
    try {
      const octokit = await this.github.getInstallationOctokit(installationId);
      const cfg = mergeWithDefaults(await loadRepoConfig(octokit, owner, repo, "HEAD"));
      // Normalised here, not returned raw: this is the other point config
      // enters (ship normalises its own copy). loadRepoConfig does no schema
      // validation, and the downstream reads default with opposite polarity —
      // `resolveReviewStatus` asks `=== "blocking"` — so a typo like `blockign`
      // arriving raw would silently disable the gate on the webhook path, the
      // most frequent trigger of all.
      return { gate: cfg.reviews?.thread_gate === "off" ? "off" : "blocking", language: cfg.language };
    } catch (err) {
      // Silent fallback would make a mis-set gate indistinguishable from an
      // unreachable config, so leave a trace even though the fallback is safe.
      logger.warn({ err, owner, repo }, "Could not read reviews.thread_gate — using the default gate");
      return {};
    }
  }

  /**
   * Bring the `DiffSentry` commit status in line with the PR's live review
   * threads, in whichever direction that requires.
   *
   * The status is only ever written by a review pass, and resolving a thread
   * doesn't trigger one — so without this the check drifts out of date the
   * moment the threads move. It used to drift in one direction only: it could
   * clear a failure it had written, but nothing could re-red a green check, so
   * `ship` reported open blocking threads and a passing check in the same
   * breath.
   *
   * A `null` current state means we can't see a status for this context on this
   * SHA — no review pass has run, the repo set `reviews.commit_status: false`,
   * or the read itself failed. All three are a no-op, which is how the config is
   * honoured here without a config read, and which fails toward inaction rather
   * than toward a wrong write.
   *
   * Clearing a failure additionally requires that DiffSentry's own threads
   * explain it (`isReviewFeedbackAddressed`). Threads are not a complete proxy
   * for the verdict: a `REQUEST_CHANGES` can rest solely on a PR-level finding
   * that names no file, which never becomes a thread and so never counts toward
   * `botUnresolvedBlocking`. Without this guard, any unrelated sync trigger
   * would recompute `blocking === 0`, flip that PR green, and leave no thread to
   * resolve and no route back short of a fresh review. Reding a green check
   * needs no such guard — an open blocking thread speaks for itself.
   *
   * Best-effort; returns true only when the status was actually changed.
   */
  async syncReviewCommitStatus(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    opts: { headSha?: string; threads?: ReviewThreadSummary; gate?: ThreadGate; t?: Translator } = {},
  ): Promise<boolean> {
    const log = logger.child({ owner, repo, pr: pullNumber });
    try {
      const headSha =
        opts.headSha ?? (await this.github.getHeadSha(installationId, owner, repo, pullNumber));
      if (!headSha) return false;

      const current = await this.github.getCommitStatusState(
        installationId, owner, repo, headSha, REVIEW_STATUS_CONTEXT,
      );
      if (current === null) return false;

      const threads =
        opts.threads ??
        (await this.github.summarizeReviewThreads(installationId, owner, repo, pullNumber));

      // Most callers (the webhook, push auto-resolve, the resolve command) have
      // no repo config in scope, and the webhook can't even pass one — so
      // without this load, `reviews.thread_gate: off` would be silently ignored
      // on every trigger but `ship`. Fully guarded: a config we can't read falls
      // through to the default rather than failing the whole sync.
      // A caller that passes the gate has the config, and passes its language too.
      const loaded: { gate?: ThreadGate; language?: unknown } = opts.gate
        ? { gate: opts.gate }
        : await this.loadThreadGate(installationId, owner, repo);
      const gate = loaded.gate;
      const t = opts.t ?? translatorFor(loaded.language);

      // No approval: this path has no verdict of its own, and re-deriving one
      // from the last review would resurrect a REQUEST_CHANGES whose threads are
      // now resolved — the exact staleness this is here to clear.
      const target = resolveReviewStatus({
        threads,
        successDescription: "All review threads resolved",
        gate,
        t,
      });
      if (target.state === current) return false;

      // See the doc comment. Keyed on `botTotal === 0` specifically — "DiffSentry
      // opened no threads at all", the PR-level-finding case. Testing
      // `isReviewFeedbackAddressed` instead would also refuse to clear while an
      // unresolved *nitpick* is open, which would make the documented rule
      // ("minor and trivial never block") false via this path.
      //
      // Known hole, accepted: on a PR whose failure came from a PR-level finding
      // AND which later acquired thread-bearing findings, `botTotal > 0` and this
      // guard stops applying — so resolving those threads clears a red the
      // PR-level finding still justifies. Closing it would mean reading the last
      // verdict here, which is exactly the staleness the sync exists to clear.
      // A fresh review pass corrects it, since that path does pass `approval`.
      if (target.state === "success" && threads.botTotal === 0) {
        // info, not debug: the other branch info-logs a successful sync, and an
        // operator chasing a stuck red check needs to see the deliberate
        // decision to leave it standing at default log level.
        log.info({ headSha, threads }, "Leaving failure standing — no DiffSentry threads account for it");
        return false;
      }

      await this.github.setCommitStatus(
        installationId, owner, repo, headSha,
        target.state, target.description, REVIEW_STATUS_CONTEXT,
      );
      log.info({ headSha, threads, from: current, to: target.state }, "Synced review commit status");

      // Greening the status is one of the two ways a PR becomes eligible for
      // automatic release notes, and this is the moment it happens — the notes
      // path holds while our own status reads red, and cannot see the flip any
      // other way: the `status` event this very write raises carries our own
      // context, which the dispatcher drops on purpose.
      //
      // The callers that also re-ask directly (the thread-resolution webhook)
      // race this write and may read the stale red; asking again from here is
      // what makes the outcome independent of who wins. Both are cheap when they
      // lose — the in-flight guard and the head marker collapse the duplicate.
      if (target.state === "success") {
        void this.reconsiderAutoReleaseNotes(installationId, owner, repo, pullNumber, headSha)
          .catch((err) => log.warn({ err }, "Failed to reconsider automatic release notes"));
      }
      return true;
    } catch (err) {
      log.warn({ err }, "Failed to sync review commit status");
      return false;
    }
  }

  // ─── Automatic release notes on a green PR ───────────────────────────
  /**
   * Entry point for the `check_suite` and `status` webhooks.
   *
   * The events name a commit, not a pull request: `status` carries no PR
   * reference at all, and a `check_suite` one is empty for forks. So the commit
   * is resolved to the open, non-draft PRs it heads, and each is considered
   * separately. Usually that is one PR and often none: a push to a branch with
   * no PR open still runs CI, and there is nothing to write notes on.
   */
  async handleChecksCompleted(
    installationId: number,
    owner: string,
    repo: string,
    headSha: string,
  ): Promise<void> {
    const pullNumbers = await this.github.findOpenPRsForHeadSha(installationId, owner, repo, headSha);
    if (pullNumbers.length === 0) {
      logger.debug({ owner, repo, sha: headSha }, "No open PR heads this commit, skipping release notes");
      return;
    }
    for (const pullNumber of pullNumbers) {
      await runWithCostContext(
        { owner, repo, number: pullNumber, kind: "chat" },
        () => this.maybePostAutoReleaseNotes(installationId, owner, repo, pullNumber, headSha),
      );
    }
  }

  /**
   * Re-ask the release-notes question for a PR, at its current head.
   *
   * Called for the two gates that are not about CI: the webhook when a review
   * thread is resolved, and the two writers of our own commit status
   * (`writeReviewStatus` when a pass publishes its verdict, and
   * `syncReviewCommitStatus` when it clears a red one) — every moment a hold
   * this app placed on the notes may have just lifted, none of them expressible
   * as a check on a SHA.
   *
   * `headSha` is an optimisation, not a parameter to the decision: callers that
   * already resolved the head pass it so this doesn't re-ask GitHub for a value
   * it just had.
   *
   * Without this the thread gate would be a mute button rather than a delay. On
   * the ordinary PR the checks go green first and the findings are addressed
   * afterwards, so the `check_suite` delivery is spent while threads are still
   * open, and the resolution that finally clears them arrives on an event the
   * release-notes path never sees — the `status` our own sync then writes is
   * dropped by the dispatcher on purpose, precisely so we can't re-read a
   * commit in response to an event we raised (see `isDiffSentryCheck`).
   *
   * So resolution is made a trigger in its own right. Nothing about the decision
   * moves here: `maybePostAutoReleaseNotes` re-reads the checks, the config and
   * the threads, and most deliveries down this path stop at the first gate.
   */
  async reconsiderAutoReleaseNotes(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    knownHeadSha?: string,
  ): Promise<void> {
    const headSha =
      knownHeadSha ?? (await this.github.getHeadSha(installationId, owner, repo, pullNumber));
    if (!headSha) {
      logger.debug({ owner, repo, pr: pullNumber }, "No head SHA for PR, skipping release notes");
      return;
    }
    await runWithCostContext(
      { owner, repo, number: pullNumber, kind: "chat" },
      () => this.maybePostAutoReleaseNotes(installationId, owner, repo, pullNumber, headSha),
    );
  }

  /**
   * Draft and post release notes for a PR whose checks have all gone green,
   * unless something says not to.
   *
   * The gates are ordered by cost, cheapest first, because most deliveries fail
   * one of them and the last two steps are a full file fetch and a model call.
   *
   * Idempotency is the real work here, and it takes two guards because the two
   * failure modes are different shapes. Several suites finishing seconds apart
   * each satisfy "everything is green" independently, and the model call
   * between the decision and the post is long enough that a second delivery
   * lands inside it. So the in-memory set is claimed synchronously, before the
   * first await, and covers overlapping deliveries. It does not survive a
   * restart or a redelivery an hour later, which is what the head marker on the
   * comment is for: it is read back from GitHub, so it holds across process
   * lifetimes and across replicas.
   *
   * What neither guard covers is two replicas passing the comment check in the
   * same instant, which would post twice. That is accepted rather than solved:
   * closing it means a lock in a database this app is designed to run without
   * (`DB_PATH` empty is a supported configuration), to prevent a duplicate
   * comment in a window measured in milliseconds.
   *
   * A later push rewrites the same comment rather than adding one. A new head
   * is genuinely a new set of notes, but a long-lived branch can take twenty
   * pushes, and twenty stacked release-note comments is spam. One comment,
   * always current, is the version of this that stays welcome.
   */
  private async maybePostAutoReleaseNotes(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    headSha: string,
  ): Promise<void> {
    const log = logger.child({ owner, repo, pr: pullNumber, sha: headSha });
    const key = `${prKey(owner, repo, pullNumber)}@${headSha}`;

    if (autoReleaseNotesInFlight.has(key)) {
      log.debug("Automatic release notes already in flight for this commit");
      return;
    }
    autoReleaseNotesInFlight.add(key);

    try {
      const octokit = await this.github.getInstallationOctokit(installationId);

      // Config comes from the default branch, as everywhere else in the app.
      // Worth knowing when testing this: adding `release_notes.auto` in the PR
      // being tested does not switch it on for that PR. It takes effect once
      // merged.
      const repoConfig = mergeWithDefaults(await loadRepoConfig(octokit, owner, repo, "HEAD"));
      if (!isAutoReleaseNotesEnabled(repoConfig)) {
        log.debug("Automatic release notes not enabled for this repo");
        return;
      }

      const existing = await this.github.findCommentByMarker(
        installationId, owner, repo, pullNumber, AUTO_RELEASE_NOTES_MARKER,
      );
      if (describesHead(existing?.body, headSha)) {
        log.debug("Release notes for this commit are already posted");
        return;
      }

      const signals = await this.github.getCheckSignals(installationId, owner, repo, headSha);
      const verdict = assessChecks(signals);
      if (verdict.state !== "passed") {
        log.debug({ verdict }, "Checks are not all green, holding release notes");
        return;
      }

      // A review still in flight has no findings *yet*, which is not the same
      // as having none — and the thread gate below cannot tell the two apart.
      //
      // The two clocks are independent: CI starts when the PR opens and the
      // review starts when the webhook lands, so on any PR whose diff is big
      // enough to slow the model, the checks go green first. Without this the
      // notes post into that window, the thread count reads zero because no
      // thread has been opened, and the findings arrive underneath them.
      //
      // `pending` on our own status is the signal, because the review pass
      // writes it as its first act and replaces it with a verdict as its last.
      // Absence deliberately does *not* hold: no status at all means the review
      // was never going to run for this commit (paused PR, `commit_status:
      // false`, a repo we skipped), and holding on that would be a silent
      // permanent mute rather than a wait. It is read out of `signals`, which is
      // already in hand — `assessChecks` filters our status out of the verdict,
      // it does not drop it from the payload.
      const reviewStatus = signals.statuses.find((s) => s.context === REVIEW_STATUS_CONTEXT)?.state;
      if (reviewStatus === "pending") {
        log.debug("Review is still in progress, holding release notes");
        return;
      }

      // A red verdict of our own holds them too. `assessChecks` leaves this
      // status out of the CI verdict for a reason that does not extend here:
      // excluding it stops a status *we* wrote from tipping the aggregate green
      // and re-entering this path, and reading it only to *hold* adds no such
      // edge — nothing we do in response to red posts anything.
      //
      // It has to be read, because it is the only place a REQUEST_CHANGES that
      // rests on a PR-level finding is visible. Such a finding never becomes a
      // thread, so the thread gate below cannot see it, and notes drafted over it
      // are exactly the "🔴 Changes requested, release notes underneath" pairing
      // this is here to stop.
      //
      // Coming back from red is covered: the two writers of this status,
      // `writeReviewStatus` and `syncReviewCommitStatus`, both re-ask once the
      // write lands.
      if (reviewStatus === "failure" || reviewStatus === "error") {
        log.debug({ reviewStatus }, "Review verdict is not green, holding release notes");
        return;
      }

      // The last gate, and the one the status cannot stand in for: a green
      // verdict means the review found nothing new *this pass*, which says
      // nothing about the threads earlier passes left open. Asking about them
      // directly has no feedback edge of its own — posting a comment raises no
      // thread event.
      //
      // The judgement goes the other way from the status:
      // notes drafted over an open thread describe a PR that is about to change,
      // and land next to the discussion reading like a sign-off on it.
      //
      // Every unresolved thread counts, not just the blocking ones, and not just
      // ours. "Minor and trivial never block" is a rule about the *merge* gate —
      // a nitpick should never stop a PR shipping. Release notes are not a merge
      // gate; they are a summary of a finished PR, and a PR with an open thread
      // of any severity, from anyone, is a PR whose diff still has a pending
      // question against it. Holding is cheap here in a way it isn't there: this
      // is a delay, not a block, and resolving the last thread is itself a
      // trigger, so the notes arrive seconds later.
      const threads = await this.github.summarizeReviewThreads(installationId, owner, repo, pullNumber);
      if (threads.unresolved > 0) {
        log.debug({ threads }, "Review threads are unresolved, holding release notes");
        return;
      }

      const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
      // A push during the checks means those green checks describe a commit
      // that is no longer the PR. Its own suites will report in a moment.
      if (context.headSha !== headSha) {
        log.info({ currentHead: context.headSha }, "PR moved on since the checks passed, skipping");
        return;
      }

      log.info({ checks: verdict.counted }, "All checks passed, drafting release notes");
      const response = await this.ai.chat(context, RELEASE_NOTES_PROMPT, repoConfig);
      await this.github.upsertComment(
        installationId, owner, repo, pullNumber,
        renderAutoReleaseNotes({
          notes: response,
          headSha,
          botName: this.config.botName,
          t: translatorFor(repoConfig.language),
        }),
        AUTO_RELEASE_NOTES_MARKER,
      );
      log.info("Posted automatic release notes");
    } catch (err) {
      log.warn({ err }, "Failed to post automatic release notes");
    } finally {
      autoReleaseNotesInFlight.delete(key);
    }
  }

  /**
   * Shared plumbing for the two places a review pass writes the
   * `DiffSentry` commit status (the empty-diff early-return and the final
   * verdict): fetch live threads, run them through `resolveReviewStatus`,
   * and write the result. Extracted so the two sites can't drift back apart
   * — the empty-diff path hard-coding `success` is exactly the bug this
   * whole change fixes, and duplicated logic is duplicated risk of that
   * regression coming back in only one of the two spots.
   *
   * Those two sites are also the only ways a review pass ends, which is why the
   * automatic release notes are reconsidered from here — see the tail of the
   * method.
   *
   * When the thread fetch fails we write nothing at all, whether or not a
   * verdict is in hand. Falling back to the verdict looks safe for
   * `REQUEST_CHANGES` but is wrong for `APPROVE`/`COMMENT`: a pass that has just
   * posted blocking threads would resolve to `success` off an all-zero summary
   * and green the PR beside its own open criticals — the reported bug by
   * another route. Leaving the SHA's existing status untouched fails closed
   * instead: the `pending` this pass wrote on entry keeps the merge blocked, and
   * `syncReviewCommitStatus` converges on the next thread event, `ship`, or push
   * auto-resolve, since `pending` is not `null` and so passes its guard.
   *
   * `onStatusError` lets each call site keep its own `setCommitStatus` failure
   * handling — the empty-diff site swallows silently, the final-verdict site
   * logs — an asymmetry that predates this extraction and isn't this method's
   * call to change.
   */
  private async writeReviewStatus(
    installationId: number,
    owner: string,
    repo: string,
    headSha: string,
    pullNumber: number,
    opts: {
      approval?: "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
      successDescription: string;
      gate?: ThreadGate;
      t: Translator;
    },
    signal: AbortSignal | undefined,
    onStatusError: (err: unknown) => void,
  ): Promise<void> {
    const log = logger.child({ owner, repo, pr: pullNumber });
    const liveThreads = await this.github
      .summarizeReviewThreads(installationId, owner, repo, pullNumber, signal)
      .catch((err) => {
        // Log the cause here: the caller only sees `null`, and without this a
        // flaky GraphQL outage is indistinguishable from a PR that genuinely
        // has no threads.
        log.warn({ err, headSha }, "Failed to read review threads for the commit status");
        return null;
      });

    if (!liveThreads) {
      log.warn({ headSha }, "Thread read failed — leaving the commit status unchanged rather than guessing");
      return;
    }

    const status = resolveReviewStatus({
      approval: opts.approval,
      threads: liveThreads,
      successDescription: opts.successDescription,
      gate: opts.gate,
      t: opts.t,
    });
    await this.github.setCommitStatus(
      installationId, owner, repo, headSha,
      status.state, status.description, REVIEW_STATUS_CONTEXT, signal
    ).catch(onStatusError);

    // The review has just published its verdict for this commit, clearing the
    // `pending` that holds the automatic release notes. Nothing else can deliver
    // that news: the `status` this very call raises carries our own context, and
    // the dispatcher drops those on purpose so the app can't re-read a commit in
    // response to an event it raised.
    //
    // Not awaited, and deliberately not passed `signal`. Awaiting would hang the
    // tail of the review pass on a model call, and the review's abort signal
    // fires when the PR closes — which has nothing to say about notes already
    // being drafted. `runWithCostContext` forks a fresh store, so this keeps its
    // own attribution rather than inheriting the review's.
    void this.reconsiderAutoReleaseNotes(installationId, owner, repo, pullNumber)
      .catch((err) => log.warn({ err }, "Failed to reconsider automatic release notes"));
  }

  // ─── Abort on PR Close ───────────────────────────────────────
  handlePRClose(owner: string, repo: string, pullNumber: number): void {
    const key = prKey(owner, repo, pullNumber);
    // Aborts the in-flight review (if any) and marks the queue card canceled.
    reviewQueue.cancel(owner, repo, pullNumber);
    // Drop the durable job too: a user-driven cancel/close is deliberate, so
    // boot recovery must NOT resurrect this review. Unconditional (no run_id
    // guard) — operator intent overrides whatever run currently owns the row.
    // No-op when persistence is disabled.
    deleteReviewJob(owner, repo, pullNumber);
    // Clean up state
    pausedPRs.delete(key);
    reviewCountByPR.delete(key);
  }

  // ─── Command-center action surface (used by the JSON API) ────
  // Thin wrappers over the same in-memory state + GitHub client the chat
  // commands use, exposed as public methods so src/api/actions.ts can drive
  // them without reaching into module-level state. See ReviewerActions.

  /** Pause automatic + manual reviews for a PR (mirrors the `pause` command). */
  pauseReviews(owner: string, repo: string, pullNumber: number): void {
    pausedPRs.add(prKey(owner, repo, pullNumber));
  }

  /** Resume reviews and reset the auto-pause counter (mirrors `resume`). */
  resumeReviews(owner: string, repo: string, pullNumber: number): void {
    const key = prKey(owner, repo, pullNumber);
    pausedPRs.delete(key);
    reviewCountByPR.delete(key);
  }

  /** Whether reviews are currently paused for this PR. */
  isPaused(owner: string, repo: string, pullNumber: number): boolean {
    return pausedPRs.has(prKey(owner, repo, pullNumber));
  }

  /** Resolve all DiffSentry review threads on a PR (mirrors the `resolve` command). */
  async resolveThreads(installationId: number, owner: string, repo: string, pullNumber: number): Promise<void> {
    await this.github.resolveAllComments(installationId, owner, repo, pullNumber);
    await this.syncReviewCommitStatus(installationId, owner, repo, pullNumber);
  }

  /** Abort any in-flight review for a PR. Alias of handlePRClose semantics. */
  cancelReview(owner: string, repo: string, pullNumber: number): void {
    this.handlePRClose(owner, repo, pullNumber);
  }

  /** Run a review (full | incremental). Alias of handlePullRequest for the API. */
  triggerReview(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    mode: "full" | "incremental",
  ): Promise<void> {
    return this.handlePullRequest(installationId, owner, repo, pullNumber, mode);
  }

  /**
   * Run a chat command from the dashboard by synthesizing an "@bot <cmd>"
   * comment and routing it through the normal command handler — the same path
   * the webhook and the finishing-touches checkboxes use. The reply lands as a
   * top-level PR comment (the "issue" kind ignores commentId, so the synthetic
   * `0` is harmless). `command` is the raw phrase, e.g. "summary" or
   * "generate tests"; parseCommand maps it to the concrete action.
   */
  async runCommand(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    command: string,
  ): Promise<void> {
    const synthetic = `@${this.config.botName} ${command}`;
    await this.handleComment(installationId, owner, repo, pullNumber, synthetic, 0, "issue");
  }

  // ─── Main PR Review Handler ──────────────────────────────────
  // Public entrypoint: establishes the cost-attribution context (kind=review)
  // for every AI call this review makes, then runs the implementation. Usage is
  // buffered (pending: []) and stamped with the review_id once it's known — see
  // setCostReviewId below.
  async handlePullRequest(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    mode: "full" | "incremental"
  ): Promise<void> {
    return runWithCostContext(
      { owner, repo, number: pullNumber, kind: "review", reviewId: null, pending: [] },
      () => this.handlePullRequestImpl(installationId, owner, repo, pullNumber, mode),
    );
  }

  private async handlePullRequestImpl(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    mode: "full" | "incremental"
  ): Promise<void> {
    const log = logger.child({ owner, repo, pr: pullNumber, mode });
    const key = prKey(owner, repo, pullNumber);

    // Check if paused
    if (pausedPRs.has(key)) {
      log.info("Reviews paused for this PR, skipping");
      return;
    }

    // Global Pause-All kill switch (operator control, persisted in
    // settings_overrides). Honored on every trigger path — webhook, chat
    // `@bot review`, and the dashboard's trigger action all funnel here — so a
    // single switch reliably halts new reviews. No-ops when persistence is off.
    if (isPauseAll()) {
      log.info("Pause-All is active; skipping review");
      return;
    }

    // Register in the queue board as "queued" and take its abort handle. The
    // handle owns the AbortController (cancellation) and drives the live board
    // through queued → running → done | failed | canceled. It is pinned to this
    // attempt, so a superseding review for the same PR can't finalize our card.
    const review: ReviewHandle = reviewQueue.enqueue(owner, repo, pullNumber, mode);
    const signal = review.signal;

    // Lifecycle on the bus (command-center realtime). Emitted once we commit to
    // running — after the pause/abort-state checks above — and balanced by a
    // terminal event in the finally below. Best-effort: never affects review
    // logic or output.
    bus.publish("review.started", { owner, repo, number: pullNumber, mode });
    let reviewOutcome: "finished" | "failed" = "finished";
    let reviewError: string | undefined;

    try {
      // Operator max-files override (repo > global > env default). Resolved
      // before fetching context so the file cap is applied at fetch time.
      const maxFilesOverride = resolveMaxFilesOverride(owner, repo);

      // Fetch PR context first so we have the repo's default branch on hand.
      log.info("Fetching PR context");
      const octokit = await this.github.getInstallationOctokit(installationId, signal);
      const context = await this.github.getPRContext(
        installationId, owner, repo, pullNumber, maxFilesOverride ?? undefined, signal,
      );

      // Load repo config from the default branch — NOT the PR head. This makes
      // the .diffsentry.yaml on the default branch authoritative for every PR,
      // regardless of which (possibly stale) branch the PR was cut from. A
      // config file living only in a feature branch is intentionally ignored.
      log.info("Loading repo configuration");
      const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
      const repoConfig = mergeWithDefaults(rawConfig);
      const t = translatorFor(repoConfig.language);

      // Operator profile override (repo > global default) wins over the
      // .diffsentry.yaml profile. Applied onto repoConfig so it flows through
      // the AI prompt, the rendered review body, and the persisted review row.
      const profileOverride = resolveProfileOverride(owner, repo);
      if (profileOverride) {
        repoConfig.reviews = { ...(repoConfig.reviews ?? {}), profile: profileOverride };
      }

      // Check auto-review controls
      if (!shouldReviewPR(repoConfig, {
        isDraft: context.isDraft,
        labels: context.labels,
        title: context.title,
        author: context.author,
        baseBranch: context.baseBranch,
      })) {
        log.info("PR does not match auto-review criteria, skipping");
        return;
      }

      // Check auto-pause after N commits
      const pauseThreshold = repoConfig.reviews?.auto_review?.auto_pause_after_reviewed_commits;
      if (pauseThreshold && pauseThreshold > 0) {
        const count = reviewCountByPR.get(key) || 0;
        if (count >= pauseThreshold) {
          log.info({ count, threshold: pauseThreshold }, "Auto-paused after N reviewed commits");
          pausedPRs.add(key);
          await this.github.postComment(
            installationId, owner, repo, pullNumber,
            pauseNotice(this.config.botName, "auto", pauseThreshold), signal,
          );
          return;
        }
      }

      // All skip-gates passed — we're committed to reviewing. Flip the board
      // card from queued → running so its live elapsed timer starts ticking.
      review.start("preparing");

      // Post initial "in review" status comment
      const statusBody = STATUS_MARKER + "\n" +
        `> :eyes: **DiffSentry** is reviewing this ${mode === "full" ? "pull request" : "update"}... hang tight.`;
      try {
        await this.github.upsertComment(
          installationId, owner, repo, pullNumber,
          statusBody, STATUS_MARKER, signal
        );
        log.info("Posted in-review status comment");
      } catch (err) {
        log.warn({ err }, "Failed to post in-review status comment");
      }

      // Set pending commit status
      if (repoConfig.reviews?.commit_status !== false) {
        await this.github.setCommitStatus(
          installationId, owner, repo, context.headSha,
          "pending", "Review in progress...", REVIEW_STATUS_CONTEXT, signal
        ).catch((err) => log.warn({ err }, "Failed to set pending commit status"));
      }

      if (signal.aborted) return;

      // Note: push-driven auto-resolve now runs from server.ts on synchronize
      // *before* this gated path, so paused/draft/ignored PRs still resolve
      // addressed threads.

      // Apply path filters from repo config — capture excluded paths for review-info reporting
      const filesIgnoredByPathFilter: Array<{ path: string; reason: string }> = [];
      if (repoConfig.reviews?.path_filters) {
        const filters = repoConfig.reviews.path_filters;
        const next: typeof context.files = [];
        for (const f of context.files) {
          if (isPathIncluded(repoConfig, f.filename)) {
            next.push(f);
          } else {
            const matched = filters.find((p) =>
              p.startsWith("!") && new RegExp("^" + p.slice(1).replace(/\*\*/g, ".*").replace(/\*/g, "[^/]*") + "$").test(f.filename),
            );
            filesIgnoredByPathFilter.push({ path: f.filename, reason: matched ?? "path_filters" });
          }
        }
        context.files = next;
      }

      const filesNoReviewableChanges = context.files
        .filter((f) => !f.patch || f.patch.trim().length === 0)
        .map((f) => f.filename);

      // Recover state from any previously-posted walkthrough comment so the
      // bot can do real incremental reviews after a restart and surface
      // skipped-file lists in the review-info block.
      const priorComment = await this.github
        .findCommentByMarker(installationId, owner, repo, pullNumber, WALKTHROUGH_MARKER)
        .catch(() => null);
      // Prefer the durable DB copy. Fall back to the embedded comment blob,
      // which always carries the full state — so recovery is lossless whether
      // the PR predates this change, DB_PATH="" disables persistence, or the DB
      // row is ever lost/unreadable (getWalkthroughState returns null in each
      // case and we read the equivalent state straight from the comment).
      const priorState =
        getWalkthroughState(owner, repo, pullNumber) ??
        (priorComment ? extractState(priorComment.body) : null);
      const priorFingerprints = new Set(priorState?.postedFingerprints ?? []);
      const priorPrLevelKeys = priorState?.postedPrLevelKeys ?? [];

      // Classify each file against prior state. allReviewableFiles keeps the
      // complete set alive past the trim below — line-level review is rightly
      // incremental, but whole-PR reasoning (description drift) is not.
      const { allFiles: allReviewableFiles, filesToReview, currentFileShas, filesSkippedSimilar, filesSkippedTrivial } =
        partitionFilesForReview(context.files, mode, priorState?.fileShas);

      // Replace context.files with the trimmed set so the AI prompt + review
      // submission only operate on what actually changed.
      context.files = filesToReview;

      if (context.files.length === 0) {
        log.info("No reviewable files in PR, skipping");

        // Distinguish "PR only contains files we deliberately skip (a minified
        // bundle, lockfile, generated output)" from a genuinely empty diff. In
        // the former case, post an info comment naming the skipped files so the
        // PR doesn't just show a green check with no explanation — and so the
        // "…reviewing… hang tight" status comment gets resolved rather than
        // left hanging forever. `filesSkippedSimilar` is excluded on purpose:
        // in incremental mode it means nothing new changed (a true no-op).
        const skippedGroups: Array<{ label: string; files: string[] }> = [
          { label: "Ignored (minified, generated, or lockfile)", files: context.ignoredFiles ?? [] },
          { label: "Excluded by path filters", files: filesIgnoredByPathFilter.map((f) => f.path) },
          { label: "Beyond the max-files-per-review cap", files: context.cappedFiles ?? [] },
          { label: "No reviewable changes", files: filesSkippedTrivial },
        ].filter((g) => g.files.length > 0);

        if (skippedGroups.length > 0) {
          const totalSkipped = skippedGroups.reduce((n, g) => n + g.files.length, 0);
          // Cap each group's rendered list: a monorepo PR touching hundreds of
          // lockfiles / dist artifacts could otherwise blow past GitHub's ~65 KB
          // comment-body limit, making the upsert throw — which would leave the
          // stale "reviewing…" comment in place, the very thing this branch exists
          // to resolve. Overflow is summarised as "…and N more".
          const MAX_FILES_PER_GROUP = 50;
          const body =
            STATUS_MARKER + "\n" +
            `> ⏭️ **DiffSentry** — no reviewable changes. ` +
            `This ${mode === "full" ? "pull request" : "update"} only contains ` +
            `${totalSkipped} file${totalSkipped === 1 ? "" : "s"} DiffSentry skips, ` +
            `so there's nothing to review.\n\n` +
            skippedGroups
              .map((g) => {
                const shown = g.files.slice(0, MAX_FILES_PER_GROUP);
                const overflow = g.files.length - shown.length;
                return (
                  `<details><summary>${g.label} (${g.files.length})</summary>\n\n` +
                  shown.map((f) => `- \`${f}\``).join("\n") +
                  (overflow > 0 ? `\n- …and ${overflow} more` : "") +
                  `\n</details>`
                );
              })
              .join("\n\n");
          try {
            await this.github.upsertComment(
              installationId, owner, repo, pullNumber, body, STATUS_MARKER, signal
            );
            log.info({ totalSkipped }, "Posted no-reviewable-files status comment");
          } catch (err) {
            log.warn({ err }, "Failed to post no-reviewable-files status comment");
          }
        }

        if (repoConfig.reviews?.commit_status !== false) {
          // A "Merge branch 'main' into …" commit produces an empty incremental
          // diff, which is not the same thing as an addressed review. Writing an
          // unconditional `success` here let a branch update erase a real
          // failure, so the status is re-derived from the PR's live threads
          // instead of assumed green.
          await this.writeReviewStatus(
            installationId, owner, repo, context.headSha, pullNumber,
            { successDescription: "No reviewable files", gate: repoConfig.reviews?.thread_gate, t },
            signal,
            () => {},
          );
        }
        return;
      }

      // Load knowledge in parallel: learnings, linked issues
      const repoFullName = `${owner}/${repo}`;
      const filenames = context.files.map((f) => f.filename);

      // Graph-backed context (whole-function bodies + cross-file impact) is
      // built alongside the knowledge loads — it issues its own parallel head-
      // file fetches and a fast local SQLite read, and is fully best-effort, so
      // a missing/stale graph never blocks or slows the review meaningfully.
      const [allLearnings, relevantLearnings, issueNumbers, graphContext] = await Promise.all([
        this.learnings.getLearnings(repoFullName),
        this.learnings.getRelevantLearnings(repoFullName, filenames),
        Promise.resolve(parseIssueReferences(context.description)),
        buildGraphContext({
          files: context.files.map((f) => ({ path: f.filename, patch: f.patch })),
          readHeadFile: (relPath) =>
            this.github.getFileContent(installationId, owner, repo, relPath, context.headSha),
        }).catch((err) => {
          log.debug({ err }, "Graph context build failed");
          return { available: false, files: [], fanInByFile: {}, relatedContextMarkdown: "" };
        }),
      ]);

      // Inject the bounded "Related context" section into the prompt context so
      // every provider's buildReviewPrompt picks it up. Empty string ⇒ no-op,
      // preserving the diff-only prompt when the graph adds nothing.
      if (graphContext.relatedContextMarkdown) {
        context.relatedContext = graphContext.relatedContextMarkdown;
        log.info(
          {
            graphFiles: graphContext.files.filter((f) => f.indexed).length,
            highFanIn: graphContext.files.filter((f) => f.highFanIn).map((f) => f.file),
            relatedChars: graphContext.relatedContextMarkdown.length,
          },
          "Injected code-graph related context into review prompt",
        );
      }

      // Large-diff guard: bound what's sent to the model. Computed AFTER the
      // graph related-context so the per-review budget can reserve room for it
      // (the two together must fit the model window). Truncates oversized file
      // patches (hunk headers + head/tail) and, when the whole diff is too big,
      // keeps higher-risk files and drops lower-risk/larger ones. Attached to
      // context so every provider's prompt builder picks it up; the deterministic
      // scanners below keep operating on the FULL context.files patches.
      const diffBudget = applyDiffBudget(
        context.files.map((f) => ({ filename: f.filename, patch: f.patch })),
        repoConfig.reviews?.diff_budget,
        { relatedContextChars: graphContext.relatedContextMarkdown.length },
      );
      context.diffBudget = diffBudget;
      if (diffBudget.enabled && (diffBudget.filesTruncated.length > 0 || diffBudget.filesOmitted.length > 0)) {
        log.info(
          {
            truncated: diffBudget.filesTruncated.length,
            omitted: diffBudget.filesOmitted.length,
            totalOriginalChars: diffBudget.totalOriginalChars,
            totalSentChars: diffBudget.totalSentChars,
            effectivePerReviewChars: diffBudget.effectivePerReviewChars,
            relatedContextChars: graphContext.relatedContextMarkdown.length,
          },
          "Large-diff budget applied to model prompt",
        );
      }

      // Incremental runs: carry the rest of the PR into the review prompt as
      // read-only context. context.files is the delta, but the title and
      // description below it describe the whole branch — a model given only the
      // slice reads every earlier commit's work as never written and reports
      // the feature as unimplemented (mk7luke/atlas-timeclock#89: a docs-only
      // follow-up commit flipped an approved branch to REQUEST_CHANGES over
      // four files that had been reviewed a week earlier). PR #81 fixed this
      // for the drift pass; the main review call had the same blind spot.
      // Sized against what the delta + related context already spent, so it
      // never displaces the diff actually under review.
      const alreadyReviewedFiles = allReviewableFiles.filter((f) =>
        filesSkippedSimilar.includes(f.filename),
      );
      const priorReview = buildPriorReviewContext({
        files: alreadyReviewedFiles,
        cfg: repoConfig.reviews?.diff_budget,
        usedChars: diffBudget.totalSentChars + graphContext.relatedContextMarkdown.length,
      });
      if (priorReview) {
        context.priorReview = priorReview;
        log.info(
          {
            priorFiles: priorReview.files.length,
            namesOnly: priorReview.namesOnly === true,
            omitted: priorReview.budget?.filesOmitted.length ?? 0,
            sentChars: priorReview.budget?.totalSentChars ?? 0,
          },
          "Attached already-reviewed PR files to the review prompt as context",
        );
      }

      const linkedIssues = issueNumbers.length > 0
        ? await fetchLinkedIssues(octokit, owner, repo, issueNumbers)
        : [];

      if (signal.aborted) return;
      review.phase("reviewing");

      // Build enhanced prompt context by injecting knowledge into the AI prompt
      // (learnings + language preference; linked issues surface separately in
      // the walkthrough's "Linked issues" section)
      const knowledgeLearnings = [...relevantLearnings];

      // Inject language preference
      const instruction = languageInstruction(repoConfig.language);
      if (instruction) {
        knowledgeLearnings.unshift({
          id: "__lang__",
          repo: repoFullName,
          content: instruction,
          createdAt: "",
        });
      }

      // Visibility: surface what got loaded vs what got filtered. If learnings
      // exist for the repo but none reached the prompt (path-glob mismatch),
      // we want that obvious in logs since the user can't see it otherwise.
      if (allLearnings.length > 0) {
        const filteredOut = allLearnings.filter(
          (l) => !relevantLearnings.some((r) => r.id === l.id),
        );
        log.info(
          {
            repo: repoFullName,
            totalLearnings: allLearnings.length,
            appliedLearnings: knowledgeLearnings.length,
            filteredByPath: filteredOut.length,
            filteredPaths: filteredOut.map((l) => l.path).filter(Boolean),
          },
          "Loaded repository learnings for review",
        );
      }

      // Kick off deterministic static analysis (lint / typecheck / SAST) NOW so
      // it runs concurrently with the AI review below — its latency stacks on
      // top of the model call otherwise. Fully best-effort: resolves to [] when
      // disabled, no checkout is available, no analyzer is installed, or any
      // analyzer errors/times out (each tool is independently bounded inside).
      const staticAnalysisPromise = runStaticAnalysis({
        files: context.files.map((f) => ({ filename: f.filename, patch: f.patch })),
        checkoutDir: resolveCheckoutDir(),
        config: repoConfig.reviews?.static_analysis,
        signal,
        logger: log,
        t,
      }).catch((err) => {
        // runStaticAnalysis is already non-throwing; this is belt-and-suspenders
        // so a static-analysis failure can never fail the whole review.
        log.warn({ err }, "Static analysis rejected unexpectedly; continuing AI-only");
        return [] as ReviewComment[];
      });

      // Run walkthrough and review in parallel
      log.info({ fileCount: context.files.length }, "Starting AI review");

      const walkthroughEnabled = repoConfig.reviews?.walkthrough?.enabled !== false;
      const summaryEnabled = repoConfig.reviews?.high_level_summary !== false;

      // The walkthrough describes the pull request AS A WHOLE — it upserts one
      // comment and rewrites the PR-description summary table on every push, so
      // generating it from the incremental slice replaces a whole-PR summary
      // with one covering only the newest commit. Same reason drift gets the
      // full set. Full reviews are untouched: their context already is the
      // whole PR, so they keep the exact prompt (and budget) they had.
      const wholePRBudget =
        alreadyReviewedFiles.length > 0
          ? applyDiffBudget(
              allReviewableFiles.map((f) => ({ filename: f.filename, patch: f.patch })),
              repoConfig.reviews?.diff_budget,
            )
          : null;
      const walkthroughContext: PRContext = wholePRBudget
        ? { ...context, files: allReviewableFiles, diffBudget: wholePRBudget }
        : context;

      // Review result cache. Cross-review dedup already stops the same finding
      // being POSTED twice; it has never stopped it being PAID for twice,
      // because the model call happens long before dedup sees a fingerprint. A
      // rebase, a force-push back to a tree we already reviewed, a
      // revert-and-reapply, a retried pass and an unchanged `full review` all
      // land on the same key here. The walkthrough is deliberately not cached:
      // it is one call against the whole PR, not per-finding work, and it is
      // what a reader looks at first.
      const cacheModel = primaryModelId(this.config);
      const cachePrompt = buildReviewPrompt(context, repoConfig, knowledgeLearnings);
      const cacheKey = reviewCacheKey({
        model: cacheModel,
        system: cachePrompt.system,
        user: cachePrompt.user,
        // Both the raw patch and the budget-truncated one a large PR actually
        // sends; substitution is by literal match, so passing both is harmless.
        patches: [
          ...context.files.map((f) => ({ text: f.patch ?? "", digest: patchHash(f.filename, f.patch ?? "") })),
          ...(context.diffBudget?.files ?? []).map((b) => ({ text: b.patch, digest: patchHash(b.filename, b.patch) })),
        ],
      });
      const cachedReview = readCachedReview(cacheKey);
      if (cachedReview) {
        log.info(
          { key: cacheKey.slice(0, 12), comments: cachedReview.comments.length },
          "Review served from cache — skipping the model call",
        );
      }

      const [reviewResult, walkthroughResult] = await Promise.all([
        cachedReview ?? this.ai.review(context, repoConfig, knowledgeLearnings),
        walkthroughEnabled || summaryEnabled
          ? this.ai.generateWalkthrough(walkthroughContext, repoConfig)
          : Promise.resolve(null),
      ]);

      // Written before anything downstream mutates the result: the cache must
      // hold what the model said, not what this pass went on to filter.
      // A failover answer is skipped so a row always means the primary model.
      if (!cachedReview && reviewResult.servedBy !== "backup") {
        writeCachedReview({ cacheKey, model: cacheModel, context, result: reviewResult });
      }

      // Stash per-file fan-in / impact-radius counts on the review result so
      // downstream passes (e.g. severity calibration) can weight findings in
      // high-blast-radius files without re-querying the graph. Best-effort:
      // absent when the graph was unavailable.
      if (graphContext.available && Object.keys(graphContext.fanInByFile).length > 0) {
        reviewResult.fanInByFile = graphContext.fanInByFile;
      }

      if (signal.aborted) return;

      // Enforce the "context only" contract on the prior-review files before
      // anything else consumes the findings.
      if (context.priorReview) {
        const kept = dropContextOnlyFindings(reviewResult.comments, context.priorReview);
        if (kept.length !== reviewResult.comments.length) {
          log.info(
            { dropped: reviewResult.comments.length - kept.length },
            "Dropped findings raised against already-reviewed context files",
          );
          reviewResult.comments = kept;
        }
      }

      // Second, cheap verification pass over the AI's OWN findings: ask the
      // model to cite the diff line(s) that substantiate each finding and drop
      // the ones it can't. One extra batched call; skipped entirely when the
      // first pass produced no findings. Runs BEFORE safety/pattern findings
      // are merged in below, so deterministic built-in findings are never
      // subject to it. Fails open — a thrown/garbled verifier keeps the
      // original findings rather than silently nuking the review.
      if (reviewResult.comments.length > 0) {
        try {
          const { comments: verified, stats } = await verifyFindings({
            ai: this.ai,
            context,
            comments: reviewResult.comments,
            timeoutMs: this.config.aiRequestTimeoutMs,
            signal,
          });
          reviewResult.comments = verified;
          if (stats.dropped > 0 || stats.unparseable) {
            log.info(stats, "Finding verification pass complete");
          }
        } catch (err) {
          log.warn({ err }, "Finding verification pass errored; keeping unverified findings");
        }
      }

      if (signal.aborted) return;

      // Find related PRs for walkthrough
      let relatedPRsSection = "";
      if (walkthroughEnabled) {
        try {
          const relatedPRs = await this.github.findRelatedPRs(
            installationId, owner, repo, pullNumber, filenames, signal
          );
          if (relatedPRs.length > 0) {
            const bullets = relatedPRs
              .map((pr) => `- [${owner}/${repo}#${pr.number}](${pr.url}) — ${pr.title}`)
              .join("\n");
            relatedPRsSection = `\n\n**Possibly related PRs**\n\n${bullets}`;
          }
        } catch {
          // Best effort
        }
      }

      // Run pre-merge checks ahead of the walkthrough so the result block can
      // be embedded in the walkthrough comment as a sibling <details>.
      //
      // Checks judge the whole PR, not this push's slice: "is every new
      // migration's revision id ≤ 32 chars" has to see the migration added three
      // commits ago. Same full-set context the walkthrough uses, and the files
      // the model can't see are named so it says "inconclusive" instead of
      // failing a check it had no evidence for.
      let preMergeBlock = "";
      let preMergeStatus: "pass" | "warning" | "fail" | null = null;
      let preMergeDescription = "";
      if (repoConfig.reviews?.pre_merge_checks) {
        try {
          const checksContext = walkthroughContext;
          const unavailableFiles = [
            ...(context.ignoredFiles ?? []),
            ...(context.cappedFiles ?? []),
            ...filesIgnoredByPathFilter.map((f) => f.path),
            ...(checksContext.diffBudget?.filesOmitted ?? []),
          ];
          const checkResults = await runPreMergeChecks(
            checksContext,
            repoConfig.reviews.pre_merge_checks,
            async (name, instruction) =>
              parseCheckResponse(
                await this.ai.chat(checksContext, buildCheckPrompt(name, instruction, unavailableFiles)),
              ),
          );
          if (checkResults.length > 0) {
            preMergeBlock = formatCheckResults(checkResults, t);
            preMergeStatus = getOverallStatus(checkResults);
            preMergeDescription = describePreMergeStatus(checkResults, t);
          }
        } catch (err) {
          log.warn({ err }, "Pre-merge checks failed");
        }
      }

      // Run safety scanners (secrets, merge markers) on the diff and merge
      // findings into the review BEFORE risk assessment so they count.
      const safetyFindings = runSafetyScanners(context.files, t);
      if (safetyFindings.length > 0) {
        log.info({ count: safetyFindings.length }, "Safety scanner produced findings");
        reviewResult.comments = [...safetyFindings, ...reviewResult.comments];
        // Any critical safety finding bumps the review to changes-requested
        if (safetyFindings.some((c) => c.severity === "critical")) {
          reviewResult.approval = "REQUEST_CHANGES";
        }
      }

      // Run anti-pattern + built-in heuristic checks. Admin-authored custom
      // rules (global + this repo's scope) compile in alongside the built-ins
      // and the .diffsentry.yaml anti_patterns.
      const patternFindings = runPatternChecks(context.files, repoConfig, listCustomRulesForRepo(owner, repo), t);
      if (patternFindings.length > 0) {
        log.info({ count: patternFindings.length }, "Pattern checks produced findings");
        reviewResult.comments = [...patternFindings, ...reviewResult.comments];
        if (patternFindings.some((c) => c.severity === "critical")) {
          reviewResult.approval = "REQUEST_CHANGES";
        } else if (
          reviewResult.approval === "APPROVE" &&
          patternFindings.some((c) => c.severity === "major")
        ) {
          reviewResult.approval = "COMMENT";
        }
      }

      // Fold in deterministic static-analysis findings (kicked off in parallel
      // above). Dedupe against the already-merged AI + safety + pattern findings
      // using the same path:line fingerprint locality the other producers share,
      // so a line already flagged by a richer finding isn't double-reported.
      const staticFindingsRaw = await staticAnalysisPromise;
      const staticFindings = dedupeStaticFindings(staticFindingsRaw, reviewResult.comments);
      if (staticFindings.length > 0) {
        log.info(
          { produced: staticFindingsRaw.length, merged: staticFindings.length },
          "Static analysis produced findings",
        );
        reviewResult.comments = [...staticFindings, ...reviewResult.comments];
        if (staticFindings.some((c) => c.severity === "critical")) {
          reviewResult.approval = "REQUEST_CHANGES";
        } else if (
          reviewResult.approval === "APPROVE" &&
          staticFindings.some((c) => c.severity === "major")
        ) {
          reviewResult.approval = "COMMENT";
        }
      }

      // Compute insights (risk, coverage, split suggestion) before posting.
      //
      // These describe the PULL REQUEST, not this review pass: they render
      // inside the whole-PR walkthrough and feed the sticky status, and every
      // push replaces them. Computing them from the incremental delta reports
      // the branch wrong — "🔴 production code added with no test changes" for
      // a PR whose tests landed two commits ago, a risk score that resets to
      // near-zero on a one-line follow-up. Same reasoning as the walkthrough
      // and drift: whole-PR questions get the whole PR. Identical to
      // context.files on a full review.
      const wholePRFiles = walkthroughContext.files;
      const coverage = assessCoverage(wholePRFiles);

      // Context-aware severity calibration: nudge each finding's severity to
      // reflect real risk — escalate in high-fan-in (blast-radius) files and in
      // recognized high-risk paths (auth/payment/migrations); de-escalate (and
      // lower confidence) for findings whose source file has a directory-scoped
      // sibling/mirrored test changed in this PR. Reuses the fan-in counts the
      // code-review-graph persisted on the review result. Runs over the FULL
      // merged finding set (AI + safety + pattern) and BEFORE risk assessment so
      // the risk score sees calibrated severities. Mutates reviewResult.comments
      // in place.
      let calibration: CalibrationResult = { adjustments: [], confidenceLowered: 0 };
      try {
        calibration = calibrateSeverities({
          comments: reviewResult.comments,
          files: context.files,
          fanInByFile: reviewResult.fanInByFile,
          weights: resolveSeverityCalibration(repoConfig.reviews?.severity_calibration),
        });
        if (calibration.adjustments.length > 0 || calibration.confidenceLowered > 0) {
          log.info(
            {
              escalated: calibration.adjustments.filter((a) => a.to === "critical" || a.to === "major").length,
              total: calibration.adjustments.length,
              confidenceLowered: calibration.confidenceLowered,
            },
            "Severity calibration applied",
          );
        }
        // Keep the critical → CHANGES_REQUESTED contract consistent after
        // recalibration: a finding calibration *escalated to critical* forces
        // changes, exactly as a critical safety/pattern finding does above.
        // One-directional (we never downgrade an existing REQUEST_CHANGES), so
        // de-escalation can't silently un-block a PR.
        if (
          calibration.adjustments.some((a) => a.to === "critical") &&
          reviewResult.approval !== "REQUEST_CHANGES"
        ) {
          reviewResult.approval = "REQUEST_CHANGES";
        }
      } catch (err) {
        log.warn({ err }, "Severity calibration failed; keeping original severities");
      }

      // Dependency change detection (sync, no AI)
      const depDeltas = scanDependencyChanges(context.files);

      // Commit-message coach (sync, no AI)
      let commitFindings: ReturnType<typeof reviewCommitMessages> = [];
      try {
        const commits = await this.github.listPRCommits(installationId, owner, repo, pullNumber, signal);
        commitFindings = reviewCommitMessages(commits, t);
      } catch (err) {
        log.debug({ err }, "listPRCommits failed");
      }

      // Description drift detection (one extra AI call, best-effort).
      //
      // Drift MUST see the full PR diff, not the incremental slice. The
      // description describes every commit on the branch; comparing it against
      // only the files that changed since the last review manufactures
      // "description claims X with no matching diff" for every claim whose
      // supporting code landed in an earlier commit. That failure mode is
      // silent and worsens with each push, since more files fall into
      // filesSkippedSimilar.
      //
      // The full set needs its own budget: context.diffBudget was computed
      // above against the trimmed set, so reusing it would leave the restored
      // files unbounded and risk overflowing the window (which throws, and the
      // catch below would swallow drift entirely).
      let driftFindings: Awaited<ReturnType<typeof detectDescriptionDrift>> = [];
      try {
        // Same full-set budget the walkthrough used when this is an incremental
        // run (identical inputs, so reusing it just avoids recomputing it).
        const driftBudget =
          wholePRBudget ??
          applyDiffBudget(
            allReviewableFiles.map((f) => ({ filename: f.filename, patch: f.patch })),
            repoConfig.reviews?.diff_budget,
          );
        driftFindings = await detectDescriptionDrift({
          ai: this.ai,
          context: { ...context, files: allReviewableFiles, diffBudget: driftBudget },
          // Files that are part of the PR but whose diffs drift cannot see.
          // Without this the check reports the same false positive for large
          // or ignored files even on a full review.
          unavailableFiles: [
            ...(context.ignoredFiles ?? []),
            ...(context.cappedFiles ?? []),
            ...driftBudget.filesOmitted,
          ],
          repoConfig,
        });
      } catch (err) {
        log.debug({ err }, "Drift detection failed");
      }

      // Fold WARNING-level description drift into first-class PR-level findings.
      // Diff-vs-description discrepancies are the exact class that has no diff
      // LINE to anchor to — but most of them do land on a single file, and when
      // the model names one (validated against the shown diff in drift.ts) the
      // finding is folded with that path so it becomes a resolvable file-scoped
      // thread instead of permanent prose. Only genuinely whole-PR drift keeps
      // `path: ""`. So they belong in the PR-level channel (visible +
      // actionable) rather than buried as an info block in the walkthrough. This
      // also gives the REQUEST_CHANGES invariant below a deterministic backstop.
      // Non-blocking on their own: high-confidence drift bumps APPROVE→COMMENT,
      // but none of it ever forces REQUEST_CHANGES. Info-level drift (incl. the
      // "description too short" sentinel) stays in the walkthrough block.
      // Deduped cross-review by fingerprint and by title similarity alongside
      // every other finding.
      //
      // severity and confidence are orthogonal here and must not be conflated:
      // "major" says drift matters IF real (the drift prompt only emits
      // level: "warning" for meaningful discrepancies), while the model's own
      // confidence says whether it IS real. Only confidence may decide whether a
      // finding claims the prominent, unresolvable section of the review body;
      // pinning it to a constant here hands every drift warning a Major slot at
      // the top of the review regardless of how sure the model was.
      const driftWarnings = driftFindings.filter((f) => f.level === "warning");
      if (driftWarnings.length > 0) {
        for (const f of driftWarnings) {
          // Build through the same normalizer parseReviewResponse uses so
          // PR-level body formatting and title-based fingerprinting stay
          // identical to model-emitted findings.
          reviewResult.comments.push(
            buildReviewComment(
              {
                title: f.summary,
                body: f.details || f.summary,
                type: "issue",
                severity: "major",
                aiAgentPrompt: `Reconcile the PR description with the actual diff. ${f.summary} ${f.details}`.trim(),
                confidence: f.confidence,
              },
              { path: f.path ?? "", line: 0, prLevel: true },
              undefined,
              undefined,
              t,
            ),
          );
        }
        reviewResult.approval = applyDriftToApproval(reviewResult.approval, driftWarnings);
        log.info(
          {
            count: driftWarnings.length,
            highConfidence: driftWarnings.filter((f) => f.confidence === "high").length,
            fileScoped: driftWarnings.filter((f) => f.path).length,
          },
          "Folded description-drift warnings into PR-level findings",
        );
      }
      const risk = assessRisk({
        // Size / high-risk-path factors describe the whole PR; the findings
        // factors come from this pass, which is what the sticky status reports.
        files: wholePRFiles,
        review: reviewResult,
        effortEstimate: walkthroughResult?.effortEstimate,
        hasNewTests: coverage.testAdditions > 0,
      });

      // Suggested reviewers from git blame (best-effort, falls back silently)
      let blameReviewers: Awaited<ReturnType<typeof suggestReviewersFromBlame>> = [];
      if (context.baseSha) {
        try {
          blameReviewers = await suggestReviewersFromBlame({
            octokit,
            owner,
            repo,
            baseSha: context.baseSha,
            files: context.files,
            excludeLogins: [
              context.author ?? "",
              this.config.botName,
              `${this.config.botName}[bot]`,
              "diffsentry[bot]",
            ],
            topN: 3,
          });
        } catch (err) {
          log.debug({ err }, "Blame-based reviewer suggestion failed");
        }
      }

      // CODEOWNERS-aware reviewer routing
      let codeownersOwners: Awaited<ReturnType<typeof ownersForFiles>> = [];
      try {
        const rules = await loadCodeowners(octokit, owner, repo, context.headSha);
        codeownersOwners = ownersForFiles(rules, context.files.map((f) => f.filename), [
          context.author ?? "",
          this.config.botName,
          `${this.config.botName}[bot]`,
        ]);
      } catch (err) {
        log.debug({ err }, "CODEOWNERS load failed");
      }

      // Cross-PR thread memory — find prior bot inline comments on the
      // same paths so we can link them under each new finding.
      let priorByPath: Map<string, Awaited<ReturnType<typeof findPriorBotThreadsForPaths>>> | Awaited<ReturnType<typeof findPriorBotThreadsForPaths>> = new Map();
      try {
        priorByPath = await findPriorBotThreadsForPaths({
          octokit,
          owner,
          repo,
          currentPrNumber: pullNumber,
          paths: context.files.map((f) => f.filename),
          botLogin: `${this.config.botName}[bot]`,
          maxPerPath: 3,
          scanLastN: 25,
        });
      } catch (err) {
        log.debug({ err }, "Cross-PR memory lookup failed");
      }

      // Append prior-discussions footer to each AI/safety/pattern finding
      if (priorByPath instanceof Map && priorByPath.size > 0) {
        for (const c of reviewResult.comments) {
          const tail = renderPriorDiscussionsBlock(c.path, c.line, priorByPath as Map<string, any>, undefined, t);
          if (tail) c.body = c.body + tail;
        }
      }

      // Reviewer-delta block: which non-bot reviewers' work has been
      // invalidated by the latest changes to the files they reviewed.
      let reviewerDeltas: ReturnType<typeof computeReviewerDeltas> = [];
      try {
        const reviews = await octokit.pulls.listReviews({ owner, repo, pull_number: pullNumber });
        const lastByLogin = new Map<string, string>();
        for (const r of reviews.data) {
          if (!r.user || !r.submitted_at) continue;
          if (r.user.type === "Bot") continue;
          lastByLogin.set(r.user.login, r.submitted_at);
        }
        const reviewerLastReviewed = Array.from(lastByLogin.entries()).map(([login, submittedAt]) => ({ login, submittedAt }));

        // For each file, find latest commit timestamp that modified it (within
        // this PR). Batched into as few calls as possible (newest-commit-first
        // with early exit) rather than a per-commit getCommit loop.
        const latestCommitByFile = await this.github.getLatestCommitTimestampByFile(
          installationId, owner, repo, pullNumber,
          context.files.map((f) => f.filename),
          signal,
        );
        const fileMeta = context.files.map((f) => ({ filename: f.filename, latestCommitAt: latestCommitByFile.get(f.filename) }));
        reviewerDeltas = computeReviewerDeltas({
          reviewerLastReviewed,
          files: fileMeta,
          excludeBots: true,
        });
      } catch (err) {
        log.debug({ err }, "Reviewer-delta computation failed");
      }

      // Post walkthrough comment
      if (walkthroughResult && walkthroughEnabled) {
        const walkthroughConfig = repoConfig.reviews?.walkthrough || {};
        let inner = formatWalkthroughInner(walkthroughResult, walkthroughConfig, t);

        // Insight blocks inside the walkthrough collapse. The risk *verdict*
        // is not one of them — it is rendered at top level below, outside the
        // collapse; only the factor table that justifies it belongs in here.
        const riskFactors = renderRiskFactors(risk, t);
        if (riskFactors) inner += "\n\n" + riskFactors;
        const covBlock = renderCoverageBlock(coverage, t);
        if (covBlock) inner += "\n\n" + covBlock;
        const calBlock = renderSeverityCalibrationBlock(calibration, t);
        if (calBlock) inner += "\n\n" + calBlock;
        const depBlock = renderDepBlock(depDeltas, t);
        if (depBlock) inner += "\n\n" + depBlock;
        // Warning-level drift is now surfaced as PR-level findings on the review
        // (see the fold above); render only the remaining info-level drift here
        // so it isn't reported twice.
        const driftBlock = renderDriftBlock(driftFindings.filter((f) => f.level !== "warning"), t);
        if (driftBlock) inner += "\n\n" + driftBlock;
        const coachBlock = renderCommitCoachBlock(commitFindings, t);
        if (coachBlock) inner += "\n\n" + coachBlock;
        const titleFinding = reviewPRTitle(context.title, t);
        const titleBlock = renderTitleCoachBlock(context.title, titleFinding, t);
        if (titleBlock) inner += "\n\n" + titleBlock;
        const licenseOffenders = scanLicenseHeaders(context.files, repoConfig.reviews?.license_header);
        const licenseBlock = renderLicenseHeaderBlock(
          licenseOffenders,
          repoConfig.reviews?.license_header?.required ?? "",
          t,
        );
        if (licenseBlock) inner += "\n\n" + licenseBlock;
        // Single ranked Suggested Reviewers block: blame weight + CODEOWNERS,
        // each row tagged with its source(s). Falls back to the blame-only
        // renderer when CODEOWNERS isn't present.
        const combined = combineReviewers(blameReviewers, codeownersOwners, 5);
        const reviewersBlock = combined.length > 0
          ? renderCombinedReviewers(combined, t)
          : renderSuggestedReviewers(blameReviewers, t);
        if (reviewersBlock) inner += "\n\n" + reviewersBlock;
        const deltaBlock = renderReviewerDeltaBlock(reviewerDeltas, t);
        if (deltaBlock) inner += "\n\n" + deltaBlock;
        const confBlock = renderConfidenceAggregate(reviewResult, t);
        if (confBlock) inner += "\n\n" + confBlock;

        // PR splitting heuristic
        const cohorts = walkthroughResult.cohorts ?? [];
        // "Is this PR too big to review in one go?" is a question about the PR,
        // so it counts every file on the branch — not just this push's.
        const totalLines = wholePRFiles.reduce((s, f) => s + f.additions + f.deletions, 0);
        if (
          cohorts.length > 0 &&
          shouldSuggestSplit({
            cohortCount: cohorts.length,
            effortEstimate: walkthroughResult.effortEstimate,
            fileCount: wholePRFiles.length,
            totalChangedLines: totalLines,
          })
        ) {
          inner += "\n\n" + renderSplitSuggestion(cohorts, t);
        }

        // Append related PRs and linked issues inside the walkthrough collapse
        if (relatedPRsSection) inner += relatedPRsSection;
        if (linkedIssues.length > 0) {
          inner += "\n\n" + formatIssuesForWalkthrough(linkedIssues, t);
        }

        const wrapped = wrapWalkthroughCollapse(inner, walkthroughConfig.collapse !== false, t);

        let walkthroughBody =
          WALKTHROUGH_MARKER + "\n" + WALKTHROUGH_START + "\n\n" + wrapped + "\n\n" + WALKTHROUGH_END;

        // The merge-risk verdict, at top level and outside every <details>, so
        // the one judgement DiffSentry has about the whole PR is readable at
        // zero clicks. See renderRiskVerdict.
        walkthroughBody += "\n\n" + renderRiskVerdict(risk, context.headSha, t);

        // Pre-merge checks block as sibling <details>
        if (preMergeBlock) {
          walkthroughBody +=
            "\n\n<!-- pre_merge_checks_walkthrough_start -->\n\n" +
            preMergeBlock +
            "\n\n<!-- pre_merge_checks_walkthrough_end -->";
        }

        // Finishing touches checkboxes
        walkthroughBody +=
          "\n\n<!-- finishing_touch_checkbox_start -->\n\n" +
          finishingTouchesBlock(context.headBranch) +
          "\n\n<!-- finishing_touch_checkbox_end -->";

        // Tips footer
        walkthroughBody +=
          "\n\n<!-- tips_start -->" + tipsFooter(this.config.botName) + "\n\n<!-- tips_end -->";

        // Internal state blob (base64(gzip(JSON))) for incremental review.
        const riskHistory = (priorState?.riskHistory ?? []).slice(-19);
        riskHistory.push(risk.score);
        const postedFingerprints = Array.from(
          new Set([
            ...(priorState?.postedFingerprints ?? []),
            ...reviewResult.comments.map((c) => c.fingerprint).filter((x): x is string => !!x),
          ]),
        );
        const newState: WalkthroughState = {
          v: 1,
          language: repoConfig.language,
          lastReviewedSha: context.headSha,
          fileShas: { ...(priorState?.fileShas ?? {}), ...currentFileShas },
          postedFingerprints,
          // Dates each finding so push auto-resolve can later name the commits
          // that landed after it was raised. See stampRaisedShas.
          findingShas: stampRaisedShas(priorState?.findingShas, postedFingerprints, context.headSha),
          // Trailing window, most-recent last: a PR-level finding that stopped
          // recurring 50 findings ago is not worth suppressing forever, and the
          // list is compared token-wise (not hashed), so it has to stay bounded.
          //
          // The bound counts KEYS, and a path-scoped finding contributes two
          // (see prLevelRepeatKeysFor), so it is set at 2 × the intended
          // 50-finding depth. That keeps the old retention floor intact for the
          // worst case where every finding is path-scoped; anything less would
          // quietly shorten the window that a purely body-level PR gets today.
          postedPrLevelKeys: Array.from(
            new Set([
              ...(priorState?.postedPrLevelKeys ?? []),
              ...reviewResult.comments
                .filter((c) => c.prLevel)
                .flatMap((c) => prLevelRepeatKeysFor(c)),
            ]),
          ).slice(-100),
          filesProcessed: context.files.map((f) => f.filename),
          filesSkippedSimilar,
          filesSkippedTrivial,
          updatedAt: new Date().toISOString(),
          riskHistory,
        };
        // Persist to the durable store FIRST so the state survives even if the
        // walkthrough comment upsert below fails — the DB is the authoritative
        // copy, not the comment.
        const persisted = saveWalkthroughState(owner, repo, pullNumber, newState);

        // Always embed the FULL state blob in the comment as a complete
        // fallback, so incremental-review semantics survive every recovery path
        // losslessly: a pre-migration PR, a disabled DB (DB_PATH=""), or a
        // lost/unreadable DB row. The comment then carries the same fileShas and
        // postedFingerprints the DB does (re-review skip + cross-review dedup
        // both keep working). When persistence succeeded we additionally embed a
        // small reference recording that the authoritative copy lives in the DB.
        let stateBlock = "\n\n<!-- internal_state_start -->\n";
        if (persisted) {
          stateBlock +=
            encodeStateRef({ v: 1, db: true, owner, repo, number: pullNumber, updatedAt: newState.updatedAt }) + "\n";
        }
        stateBlock += encodeState(newState) + "\n<!-- internal_state_end -->";
        walkthroughBody += stateBlock;

        try {
          await this.github.upsertComment(
            installationId, owner, repo, pullNumber,
            walkthroughBody, WALKTHROUGH_MARKER, signal
          );
          log.info("Walkthrough comment posted");
        } catch (err) {
          // State is already durable in the DB (when enabled), so a failed
          // comment upsert no longer loses incremental-review progress.
          log.warn({ err, statePersisted: persisted }, "Failed to post walkthrough comment");
        }
      }

      // Pre-merge commit status (separate context from main DiffSentry status)
      if (preMergeStatus && repoConfig.reviews?.commit_status !== false) {
        const statusMap = { pass: "success" as const, warning: "success" as const, fail: "failure" as const };
        await this.github.setCommitStatus(
          installationId, owner, repo, context.headSha,
          statusMap[preMergeStatus],
          preMergeDescription,
          "DiffSentry / Pre-Merge", signal
        ).catch(() => {});
      }

      // Inject summary into PR description
      if (walkthroughResult && summaryEnabled) {
        try {
          const prSummary = formatPRSummary(walkthroughResult, t);
          const written = await this.github.upsertSummaryInPRDescription(
            installationId, owner, repo, pullNumber, prSummary, signal,
          );
          if (written) log.info("PR description updated with summary");
        } catch (err) {
          log.warn({ err }, "Failed to update PR description");
        }
      }

      // Auto-apply labels
      if (repoConfig.reviews?.auto_apply_labels && walkthroughResult?.suggestedLabels?.length) {
        await this.github.applyLabels(
          installationId, owner, repo, pullNumber,
          walkthroughResult.suggestedLabels, signal
        );
      }

      // Auto-assign reviewers
      if (repoConfig.reviews?.auto_assign_reviewers && walkthroughResult?.suggestedReviewers?.length) {
        await this.github.assignReviewers(
          installationId, owner, repo, pullNumber,
          walkthroughResult.suggestedReviewers, signal
        );
      }

      // Filter out review comments whose fingerprint was already posted
      // (cross-review dedup). Anthropic + state survive bot restarts.
      // Done here — before summary synthesis and before formatReviewBody —
      // so the synthesized summary's counts match what actually gets posted.
      if (priorFingerprints.size > 0) {
        reviewResult.comments = reviewResult.comments.filter((c) => {
          const fp = c.fingerprint;
          if (fp && priorFingerprints.has(fp)) {
            log.debug({ fp, path: c.path, line: c.line }, "Dropping previously-posted comment");
            return false;
          }
          return true;
        });
      }

      // Second dedup pass, PR-level only. The fingerprint pass above catches a
      // repeat only when the model re-words nothing; a PR-level finding has no
      // path:line to pin its fingerprint, so any re-phrasing between runs slips
      // through and the finding reprints in every review body. Match on title
      // similarity instead. Inline findings never reach here — their fingerprint
      // is already stable, and near-miss matching would be a real dedup risk
      // across the many findings a single file can carry.
      if (priorPrLevelKeys.length > 0) {
        const before = reviewResult.comments.length;
        reviewResult.comments = reviewResult.comments.filter((c) => {
          if (!c.prLevel) return true;
          if (isRepeatPrLevelFinding(c, priorPrLevelKeys)) {
            log.debug({ path: c.path, title: c.title }, "Dropping re-worded PR-level finding posted on an earlier review");
            return false;
          }
          return true;
        });
        const dropped = before - reviewResult.comments.length;
        if (dropped > 0) log.info({ dropped }, "Suppressed re-worded PR-level repeats");
      }

      // Reaction feedback. A 👎 on one of our inline findings is a maintainer
      // telling us about THAT finding, so it suppresses unconditionally — unlike
      // the command-center triage read below, which is a housekeeping state an
      // operator opts into. Both land in the same set because the filter is the
      // same; only the authority differs. Best-effort: a failed read returns an
      // empty set and the pass behaves exactly as it did before reactions were
      // read at all.
      const suppressed = new Set<string>();
      try {
        const threads = await this.github.collectFindingFeedback(installationId, owner, repo, pullNumber, signal);
        const feedback = applyReactionFeedback({
          owner, repo, number: pullNumber, botName: this.config.botName, threads,
        });
        for (const fp of feedback.dismissed) suppressed.add(fp);
      } catch (err) {
        log.warn({ err }, "Reaction feedback pass failed; continuing");
      }

      // Opt-in: suppress findings whose fingerprint a human has dismissed (or
      // currently snoozed) in the command center. Off by default — gated on
      // DIFFSENTRY_SUPPRESS_DISMISSED so triage data never silently changes
      // review output unless an operator explicitly turns it on. The read
      // no-ops gracefully (empty set) when persistence is disabled.
      if (process.env.DIFFSENTRY_SUPPRESS_DISMISSED === "1") {
        for (const fp of getSuppressedFingerprints()) suppressed.add(fp);
      }

      if (suppressed.size > 0) {
        const before = reviewResult.comments.length;
        reviewResult.comments = reviewResult.comments.filter((c) => {
          const fp = c.fingerprint;
          if (fp && suppressed.has(fp)) {
            log.debug({ fp, path: c.path, line: c.line }, "Suppressing dismissed/snoozed finding (triage feedback)");
            return false;
          }
          return true;
        });
        const dropped = before - reviewResult.comments.length;
        if (dropped > 0) log.info({ dropped }, "Suppressed findings via triage/reaction feedback");
      }

      // Quiet profile: hold everything but critical/major out of the inline
      // stream. The findings are kept and still counted — they move to the
      // review body's `🟡 Other comments` bucket (see renderQuietOverflowSection)
      // rather than becoming their own thread in the file view. Done here,
      // after every producer has merged and after dedup/suppression, so the tag
      // sees the final set and the body's count matches what is withheld.
      if ((repoConfig.reviews?.profile ?? "chill") === "quiet") {
        let held = 0;
        for (const c of reviewResult.comments) {
          if (isQuietOverflow(c)) {
            c.quietOverflow = true;
            held++;
          }
        }
        if (held > 0) log.info({ held }, "Quiet profile: findings grouped into the review body instead of posted inline");
      }

      // Invariant: a REQUEST_CHANGES verdict must be backed by at least one
      // actionable finding (inline OR PR-level). When every backing finding was
      // dropped by line-anchoring/verification — or the model blocked while
      // describing the problem only in prose — the review would otherwise read
      // as "changes requested / 0 actionable comments" with nothing to act on
      // (the exact failure this addresses). Downgrade to COMMENT so the verdict
      // and the visible findings never contradict each other. Runs AFTER every
      // producer (AI, safety, pattern, static, calibration, drift) has merged
      // and after cross-review dedup/suppression, so it sees the final set.
      // One-directional: only ever relaxes a block, never creates one. Also
      // honours reviews.request_changes_workflow (default true): when a repo
      // has explicitly opted out of blocking merges, REQUEST_CHANGES is always
      // relaxed to COMMENT regardless of what backs it.
      const requestChangesWorkflow = repoConfig.reviews?.request_changes_workflow !== false;
      const noActionableFinding = !reviewResult.comments.some(isVisiblyActionable);
      const reconciledApproval = reconcileApproval(reviewResult.approval, reviewResult.comments, requestChangesWorkflow);
      if (reconciledApproval !== reviewResult.approval) {
        const reason = !requestChangesWorkflow
          ? "reviews.request_changes_workflow is disabled for this repo"
          : "no actionable finding survived to back the block";
        log.info(
          { from: reviewResult.approval, to: reconciledApproval, totalComments: reviewResult.comments.length, requestChangesWorkflow, noActionableFinding },
          `Downgrading REQUEST_CHANGES → COMMENT: ${reason}`,
        );
        reviewResult.approval = reconciledApproval;
      }

      // If the AI didn't supply a usable summary, regenerate from the
      // final merged comment set so the user sees something meaningful
      // instead of "Review complete (no structured response from AI).".
      // The synthesized text now reflects safety + pattern findings too.
      //
      // The honest "couldn't complete this review" banner for the parseFailed
      // path is rendered by formatReviewBody from the parseFailed flag — we no
      // longer hand-prepend it here, so the flag is the single source of truth
      // and the two can't drift out of sync.
      if (reviewResult.summaryIsFallback) {
        reviewResult.summary = synthesizeReviewSummary(reviewResult, context, t);
      }

      // Compose CodeRabbit-style review body before submission
      const hasYaml = rawConfig && Object.keys(rawConfig).length > 0;
      reviewResult.summary = formatReviewBody(reviewResult, {
        profile: repoConfig.reviews?.profile ?? "chill",
        owner,
        repo,
        baseSha: undefined,
        headSha: context.headSha,
        baseBranch: context.baseBranch,
        headBranch: context.headBranch,
        filesProcessed: context.files.map((f) => f.filename),
        filesIgnoredByPathFilter,
        filesNoReviewableChanges,
        filesSkippedSimilar,
        filesSkippedTrivial,
        filesTruncatedForSize: diffBudget.filesTruncated,
        filesSkippedForSize: diffBudget.filesOmitted,
        incrementalFromSha:
          mode === "incremental" && priorState?.lastReviewedSha
            ? priorState.lastReviewedSha
            : undefined,
        configUsed: hasYaml ? "`.diffsentry.yaml`" : undefined,
        plan: undefined,
        botName: this.config.botName,
        walkthroughPosted: walkthroughEnabled,
      }, t);

      if (reviewResult.servedBy === "backup") {
        reviewResult.summary +=
          "\n\n<sub>ℹ️ The primary review model was unavailable; this review was generated by the configured backup provider.</sub>";
      }

      // Persist this review to SQLite (best-effort; no-op if DB disabled).
      // Done before GitHub submission so an API failure doesn't lose the data.
      recordRepo({ owner, repo, installationId });
      recordPR(context, { state: "open" });
      const reviewId = recordReview({
        ctx: context,
        result: reviewResult,
        risk,
        profile: repoConfig.reviews?.profile ?? "chill",
        filesProcessed: context.files.length,
        filesSkippedSimilar: filesSkippedSimilar.length,
        filesSkippedTrivial: filesSkippedTrivial.length,
      });
      // Stamp the review_id onto the cost events buffered during the AI calls
      // above (the review row didn't exist when they were made) and flush them.
      setCostReviewId(reviewId);
      if (reviewId !== null) {
        recordFindings(reviewId, reviewResult.comments, findingSource);
        recordPatternHits({
          owner,
          repo,
          reviewId,
          hits: [
            ...safetyFindings.map((f) => ({ ruleName: f.title ?? "safety", source: "safety" as const, fingerprint: f.fingerprint })),
            ...patternFindings.map((f) => ({
              ruleName: f.title ?? "pattern",
              source: f.patternSource ?? "builtin",
              fingerprint: f.fingerprint,
              customRuleId: f.customRuleId,
            })),
          ],
        });
      }

      // Surface a severity breakdown on the bus so the alert engine can match
      // rules like "critical finding in repo X". Best-effort: a publish failure
      // (or no subscribers) never affects review output. Emitted only when the
      // review actually produced findings.
      try {
        const sev = (s: string) =>
          reviewResult.comments.filter((c) => (c.severity ?? "").toLowerCase() === s).length;
        const counts = { critical: sev("critical"), major: sev("major"), minor: sev("minor"), nit: sev("nit") };
        const total = reviewResult.comments.length;
        if (total > 0) {
          const worst: "critical" | "major" | "minor" | "nit" | null =
            counts.critical > 0 ? "critical" : counts.major > 0 ? "major" : counts.minor > 0 ? "minor" : counts.nit > 0 ? "nit" : null;
          const sample = worst
            ? reviewResult.comments.find((c) => (c.severity ?? "").toLowerCase() === worst)?.title ?? null
            : null;
          bus.publish("finding.surfaced", { owner, repo, number: pullNumber, total, ...counts, worst, sample });
        }
      } catch (err) {
        log.debug({ err }, "Failed to publish finding.surfaced");
      }

      // Submit the code review
      log.info(
        { commentCount: reviewResult.comments.length, approval: reviewResult.approval },
        "Review complete, submitting to GitHub"
      );
      review.phase("posting review");
      await this.github.submitReview(installationId, context, reviewResult, signal);

      // Upsert the sticky pinned status comment (separate from the
      // walkthrough — short, scannable snapshot of current PR state).
      try {
        let unresolvedThreads = 0;
        let blockingThreads = 0;
        let failingChecks = 0;
        let pendingChecks = 0;
        let liveThreads: ReviewThreadSummary | null = null;
        try {
          // Was a bespoke one-page GraphQL query counting only `isResolved`.
          // `summarizeReviewThreads` returns the same total — it counts every
          // author's unresolved threads too — plus the blocking breakdown the
          // card now shows, and it paginates, so PRs past 100 threads stop
          // silently under-reporting.
          const summary = await this.github.summarizeReviewThreads(installationId, owner, repo, pullNumber, signal);
          liveThreads = summary;
          unresolvedThreads = summary.unresolved;
          // Gated for the same reason Ship Check gates it: under
          // `thread_gate: off` these threads don't gate anything, so labelling
          // them "blocking" on the card would contradict the green check
          // sitting beside it.
          blockingThreads =
            repoConfig.reviews?.thread_gate === "off" ? 0 : summary.botUnresolvedBlocking;
        } catch {
          // best effort
        }
        try {
          const s = await octokit.repos.getCombinedStatusForRef({ owner, repo, ref: context.headSha });
          for (const st of s.data.statuses) {
            if (st.state === "failure" || st.state === "error") failingChecks++;
            else if (st.state === "pending") pendingChecks++;
          }
        } catch {
          // best effort
        }
        // The card's verdict is the PR's, not this pass's. `reviewResult.approval`
        // describes only the diff just read, so a two-file follow-up push that
        // finds nothing returns APPROVE while the criticals from the previous
        // pass are still open — which is how a 🟢 Approved card ended up sitting
        // directly above "Unresolved threads: 2".
        //
        // A failed thread read falls back to the pass's own verdict, matching the
        // zeroes the table shows in that case: with no thread data there is
        // nothing to downgrade *from*, and the alternative — assuming the worst —
        // would paint a red card on a transient GraphQL blip.
        const displayVerdict = resolveDisplayVerdict({
          approval: reviewResult.approval,
          threads: liveThreads ?? EMPTY_THREAD_SUMMARY,
          gate: repoConfig.reviews?.thread_gate,
          t,
        });
        const stickyBody = renderStickyStatus({
          reviewState: displayVerdict.state,
          verdictReason: displayVerdict.reason,
          risk,
          unresolvedThreads,
          blockingThreads,
          failingChecks,
          pendingChecks,
          filesProcessed: context.files.length,
          filesSkipped: filesSkippedSimilar.length + filesSkippedTrivial.length,
          lastReviewedAt: new Date().toISOString().replace("T", " ").slice(0, 16) + "Z",
          lastReviewedSha: context.headSha,
          owner,
          repo,
          botName: this.config.botName,
          riskHistory: (priorState?.riskHistory ?? []).concat(risk.score).slice(-20),
          t,
        });
        await this.github.upsertComment(installationId, owner, repo, pullNumber, stickyBody, STICKY_MARKER, signal);
      } catch (err) {
        log.warn({ err }, "Failed to upsert sticky status comment");
      }

      // Update status comment to show completion
      const approvalEmoji = reviewResult.approval === "APPROVE" ? ":white_check_mark:"
        : reviewResult.approval === "REQUEST_CHANGES" ? ":x:" : ":speech_balloon:";
      const approvalText = reviewResult.approval === "APPROVE" ? "Looks good!"
        : reviewResult.approval === "REQUEST_CHANGES" ? "Changes requested"
        : "Review complete with comments";
      const finalStatusBody = STATUS_MARKER + "\n" +
        `> ${approvalEmoji} **DiffSentry** has completed the review — ${approvalText}`;
      try {
        await this.github.upsertComment(
          installationId, owner, repo, pullNumber,
          finalStatusBody, STATUS_MARKER, signal
        );
      } catch (err) {
        log.warn({ err }, "Failed to update status comment");
      }

      // Set final commit status. Read the threads *now*, after this pass has
      // posted its own — that ordering is guaranteed. `autoResolveOnPush` has
      // also finished: the synchronize dispatcher chains the review behind it
      // rather than beside it, so the threads read here are exactly the ones the
      // PR is left with. Should this ever run without that chaining (a manual
      // `@diffsentry review`, say), auto-resolve calls its own status sync and
      // self-heals, so a narrow miss doesn't leave the status stuck wrong.
      if (repoConfig.reviews?.commit_status !== false) {
        await this.writeReviewStatus(
          installationId, owner, repo, context.headSha, pullNumber,
          {
            approval: reviewResult.approval,
            successDescription:
              reviewResult.approval === "APPROVE" ? "Looks good!" : "Review complete with comments",
            gate: repoConfig.reviews?.thread_gate,
            t,
          },
          signal,
          (err) => log.warn({ err }, "Failed to set commit status"),
        );
      }

      // Track review count for auto-pause
      const currentCount = reviewCountByPR.get(key) || 0;
      reviewCountByPR.set(key, currentCount + 1);

    } catch (err) {
      if (signal.aborted) {
        log.info("Review aborted (PR closed)");
        return;
      }
      reviewOutcome = "failed";
      reviewError = err instanceof Error ? err.message : String(err);
      log.error({ err }, "Review failed");
      // Replace the "is reviewing..." status comment with a visible failure so a
      // hung/timed-out AI call doesn't leave the PR looking like it's still in
      // progress (or, worse, silently succeed with no findings). Best-effort.
      const failedReason = isAiTimeoutError(err)
        ? "the AI request timed out"
        : reviewError;
      const failedStatusBody = STATUS_MARKER + "\n" +
        `> :warning: **DiffSentry** couldn't finish this review — ${failedReason}. Please re-trigger with \`@${this.config.botName} review\`.`;
      await this.github
        .upsertComment(installationId, owner, repo, pullNumber, failedStatusBody, STATUS_MARKER)
        .catch((postErr) => log.warn({ err: postErr }, "Failed to post review-failed status comment"));
      throw err;
    } finally {
      // Flush any cost events still buffered — covers the early-return and error
      // paths where setCostReviewId was never reached (they persist with a null
      // review_id but stay attributable by owner/repo/number).
      flushCostEvents();
      // Resolve the queue card. cancel() may already have finalized it as
      // canceled out-of-band — these calls are no-ops once the card is terminal.
      if (reviewOutcome === "failed") {
        review.fail(reviewError ?? "Review failed");
      } else if (signal.aborted) {
        review.canceled();
      } else {
        review.complete();
      }
      // Always emit a terminal event so subscribers can clear "in progress"
      // state, whether the run completed, was skipped early, was aborted, or
      // failed. An aborted run is reported as finished (it terminated cleanly).
      bus.publish(reviewOutcome === "failed" ? "review.failed" : "review.finished", {
        owner,
        repo,
        number: pullNumber,
        mode,
        error: reviewError,
      });
    }
  }

  // ─── Chat Command Handler ────────────────────────────────────
  // Public entrypoint: run inside an isolated cost context so every AI call this
  // command makes is attributed to this PR. The kind is refined once the command
  // is parsed (chat vs finishing-touch vs …).
  async handleComment(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    commentBody: string,
    commentId: number,
    commentKind: "issue" | "review_thread" = "issue"
  ): Promise<void> {
    return runWithCostContext(
      { owner, repo, number: pullNumber, kind: "chat" },
      () => this.handleCommentImpl(installationId, owner, repo, pullNumber, commentBody, commentId, commentKind),
    );
  }

  private async handleCommentImpl(
    installationId: number,
    owner: string,
    repo: string,
    pullNumber: number,
    commentBody: string,
    commentId: number,
    commentKind: "issue" | "review_thread" = "issue"
  ): Promise<void> {
    const log = logger.child({ owner, repo, pr: pullNumber, commentId, commentKind });
    const key = prKey(owner, repo, pullNumber);

    const command = parseCommand(commentBody, this.config.botName, this.slashOptions());
    if (!command) {
      log.debug("No command found in comment");
      return;
    }

    if (command.type === "unknown_command") {
      log.info({ name: command.name }, "Unknown slash command");
      await this.github.replyToComment(
        installationId, owner, repo, pullNumber, commentId,
        formatUnknownCommandMessage(this.config.botName, command.name, command.syntax, en), commentKind,
      );
      return;
    }

    log.info({ commandType: command.type }, "Processing command");

    // Refine the cost-attribution kind now that the command is known.
    // review/full_review re-enter handlePullRequest, which re-establishes its
    // own kind=review context, so those stay tagged "review".
    const costCtx = getCostContext();
    if (costCtx) costCtx.kind = costKindForCommand(command.type);

    // Local helper so every reply in this handler lands in the right place
    // (inside the review thread when the trigger came from one, otherwise
    // as a top-level issue comment).
    const reply = (body: string): Promise<void> =>
      this.github.replyToComment(installationId, owner, repo, pullNumber, commentId, body, commentKind);

    try {
      switch (command.type) {
        case "help": {
          const helpText = formatHelpMessage(this.config.botName, en);
          await reply( helpText);
          break;
        }

        case "review": {
          await reply(
            actionsPerformed("Review triggered.", "DiffSentry is an incremental review system and does not re-review already reviewed commits."),
          );
          await this.handlePullRequest(installationId, owner, repo, pullNumber, "incremental");
          break;
        }

        case "full_review": {
          await reply(
            actionsPerformed("Full review triggered."),
          );
          await this.handlePullRequest(installationId, owner, repo, pullNumber, "full");
          break;
        }

        case "pause": {
          pausedPRs.add(key);
          await reply(
            pauseNotice(this.config.botName, "manual"),
          );
          break;
        }

        case "resume": {
          pausedPRs.delete(key);
          reviewCountByPR.delete(key); // Reset count on resume
          await reply(
            resumeNotice(),
          );
          break;
        }

        case "resolve": {
          await this.github.resolveAllComments(installationId, owner, repo, pullNumber);
          await reply(
            actionsPerformed("All review comment threads marked as resolved."),
          );
          break;
        }

        case "summary": {
          await reply(
            "Regenerating summary..."
          );
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);

          const walkthroughResult = await this.ai.generateWalkthrough(context, repoConfig);
          const walkthroughConfig = repoConfig.reviews?.walkthrough || {};
          const t = translatorFor(repoConfig.language);
          const walkthroughBody =
            WALKTHROUGH_MARKER + "\n" + formatWalkthrough(walkthroughResult, walkthroughConfig, t);
          await this.github.upsertComment(installationId, owner, repo, pullNumber, walkthroughBody, WALKTHROUGH_MARKER);

          const prSummary = formatPRSummary(walkthroughResult, t);
          await this.github.upsertSummaryInPRDescription(installationId, owner, repo, pullNumber, prSummary);
          break;
        }

        case "configuration": {
          const octokit = await this.github.getInstallationOctokit(installationId);
          const ctxForCfg = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, ctxForCfg.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const configMsg = formatConfigMessage(repoConfig, {
            aiProvider: this.config.aiProvider,
            maxFilesPerReview: this.config.maxFilesPerReview,
            botName: this.config.botName,
          }, translatorFor(repoConfig.language));
          await reply( configMsg);
          break;
        }

        case "learn": {
          const repoFullName = `${owner}/${repo}`;
          const rawNote = command.content?.trim() ?? "";
          if (!rawNote) {
            await reply(`Please provide content to remember: \`@${this.config.botName} learn <text>\`.`);
            break;
          }

          const findingCtx =
            commentKind === "review_thread"
              ? await this.fetchParentFindingContext(installationId, owner, repo, commentId).catch((err) => {
                  log.warn({ err }, "fetchParentFindingContext failed");
                  return null;
                })
              : null;

          let saved: { content: string; path?: string };
          if (findingCtx) {
            const synth = await synthesizeLearning(this.ai, rawNote, findingCtx);
            saved = synth;
          } else {
            saved = { content: rawNote };
          }

          // Provenance, recorded now because it is unrecoverable later: the
          // rendered learning has no back-reference to the thread it came from,
          // and a learning nobody can trace is one nobody can decide to retire.
          const stored = await this.learnings.addLearning(repoFullName, saved.content, saved.path, {
            author: findingCtx?.noteAuthor,
            prNumber: pullNumber,
            sourceFile: findingCtx?.findingLocation ?? findingCtx?.file,
          });
          const scopeLine = stored.path
            ? `Scope: \`${stored.path}\``
            : "Scope: repo-wide";
          const synthNote = findingCtx
            ? `_Rephrased from your note using the finding context. Edit or remove on the [dashboard](/dashboard/repo/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}#learnings)._`
            : "";

          await reply(
            actionsPerformed(
              [
                `Learning saved. I'll apply this in future reviews of **${owner}/${repo}**.`,
                "",
                `> ${stored.content}`,
                "",
                scopeLine,
                synthNote ? "" : null,
                synthNote || null,
              ]
                .filter((l) => l !== null)
                .join("\n"),
            ),
          );
          break;
        }

        // The four finishing touches. Each acknowledges, runs, then reports —
        // and the report comes from one formatter (formatTouchReply) so no
        // branch can drop a failure on the floor. A refused branch creation, a
        // refused pulls.create and a refused file write each produce a message
        // on the PR; the delivery itself never throws.
        case "generate_docstrings": {
          await reply(deliveryAck("Generating docstrings for changed files", command.delivery));
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const result = await generateDocstrings(octokit, context, this.ai, undefined, command.delivery);
          await reply(formatTouchReply("docstrings", result, en));
          break;
        }

        case "generate_tests": {
          await reply(deliveryAck("Generating unit tests for changed files", command.delivery));
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const result = await generateTests(octokit, context, this.ai, undefined, command.delivery);
          await reply(formatTouchReply("tests", result, en));
          break;
        }

        case "simplify": {
          await reply(deliveryAck("Analyzing changed code for simplification opportunities", command.delivery));
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const result = await simplifyCode(octokit, context, this.ai, undefined, command.delivery);
          await reply(formatTouchReply("simplify", result, en));
          break;
        }

        case "autofix": {
          await reply(deliveryAck("Applying fixes from review comments", command.delivery));
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const result = await autofix(octokit, context, this.ai, undefined, command.delivery);
          await reply(formatTouchReply("autofix", result, en));
          break;
        }

        case "bench": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const ask = `Identify the single most performance-sensitive function added or modified in this PR. Then write a self-contained micro-benchmark for it.

Output exactly:
1. A one-paragraph rationale: which function and why it's perf-sensitive.
2. A code block (with language fence) containing a complete benchmark file the user can drop into their repo. Use vitest's \`bench\` API for TS/JS, \`go test -bench\` for Go, \`pytest-benchmark\` for Python, or the idiomatic equivalent for the file's language.
3. A one-line note on how to run it.

Skip the benchmark code if no changed function is plausibly perf-sensitive — say so instead.`;
          const response = await this.ai.chat(context, ask, repoConfig);
          await reply(
            `# 🧪 Bench\n\n${response.trim()}\n\n<sub>Generated by DiffSentry on demand. Re-run with \`@${this.config.botName} bench\`.</sub>`,
          );
          break;
        }

        case "changelog": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const ask = `Write a CHANGELOG.md entry for this PR in the Keep-a-Changelog format. Output a single Markdown code block:

\`\`\`markdown
### Added
- ...
### Changed
- ...
### Fixed
- ...
### Removed
- ...
\`\`\`

Only include sections that have entries. Each bullet is one short past-tense sentence describing user-visible impact (not internal refactors). End with the PR number on the last bullet of each section as \`(#${pullNumber})\` if relevant.`;
          const response = await this.ai.chat(context, ask, repoConfig);
          await reply(
            `# 📓 Changelog Entry\n\n${response.trim()}\n\n<sub>Drop into your CHANGELOG.md. Re-run with \`@${this.config.botName} changelog\`.</sub>`,
          );
          break;
        }

        case "release_notes": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const response = await this.ai.chat(context, RELEASE_NOTES_PROMPT, repoConfig);
          await reply(
            `# Release Notes\n\n${sanitiseReleaseNotes(response)}\n\n<sub>Drafted from the diff on this PR. Re-run with \`@${this.config.botName} release-notes\`.</sub>`,
          );
          break;
        }

        case "diff_pr": {
          const targetNum = parseInt(command.target.replace(/^#/, "").trim(), 10);
          if (!Number.isFinite(targetNum) || targetNum <= 0) {
            await reply(
              `Couldn't parse a PR number from \`${command.target}\`. Try \`@${this.config.botName} diff 42\`.`,
            );
            break;
          }
          const octokit = await this.github.getInstallationOctokit(installationId);
          try {
            const result = await diffWithOtherPR({
              octokit, owner, repo, thisPrNumber: pullNumber, otherPrNumber: targetNum,
            });
            await reply(
              // No repo config is loaded for this command, so it stays English.
              renderDiffPRReply(pullNumber, result, this.config.botName, en),
            );
          } catch (err: any) {
            await reply(
              `Couldn't compare with #${targetNum}: ${err?.message ?? "unknown error"}.`,
            );
          }
          break;
        }

        case "rewrite_description": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const ask = `Propose a clearer replacement for this PR's title and description.

Output ONLY valid JSON (no fences, no prose):
{
  "title": "Imperative-mood title under 72 chars, no trailing period",
  "body": "Multi-paragraph Markdown body. Lead with WHAT, then WHY, then any caveats. Reference filenames in backticks. Include a short bulleted list of changes if it helps."
}`;
          const raw = await this.ai.chat(context, ask, repoConfig);
          const cleaned = stripFences(raw);
          let proposal: { title?: string; body?: string } = {};
          try {
            proposal = JSON.parse(cleaned);
          } catch {
            await reply(
              `Couldn't parse a rewrite from the AI response. Try again, or paste the desired text yourself.`,
            );
            break;
          }
          const newTitle = (proposal.title ?? "").trim();
          const newBody = (proposal.body ?? "").trim();
          if (!newTitle || !newBody) {
            await reply(
              `AI returned an empty title or body — declining to apply.`,
            );
            break;
          }
          try {
            await octokit.pulls.update({ owner, repo, pull_number: pullNumber, title: newTitle, body: newBody });
            await reply(
              `<details>\n<summary>✅ Actions performed</summary>\n\nApplied AI-rewritten title + description.\n\n**New title:** ${newTitle}\n\n</details>\n\n<!-- This is an auto-generated reply by DiffSentry -->`,
            );
          } catch (err: any) {
            await reply(
              `Couldn't apply the rewrite: ${err?.message ?? "unknown error"}.`,
            );
          }
          break;
        }

        case "chat": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const response = await this.ai.chat(context, command.message, repoConfig);

          // The outcome note is appended to the reply rather than posted after
          // it, so the reader gets one comment saying both what DiffSentry
          // thinks and what it did — which is the shape the corpus captures.
          // The cost is that the reply waits on the judge below; one comment
          // that tells the whole truth is worth one model call of latency.
          let outcomeNote: string | null = null;

          // If the user replied inside a bot-started review thread, ask the AI
          // whether the exchange resolves the original suggestion (either by
          // acknowledging it as a false positive or by explaining it's already
          // addressed). If yes, mark the thread resolved.
          if (commentKind === "review_thread") {
            try {
              const thread = await this.github.findThreadByCommentId(
                installationId, owner, repo, pullNumber, commentId
              );
              if (thread && !thread.isResolved) {
                const judgePrompt = [
                  "You are judging whether a review-thread exchange resolves the bot's original suggestion.",
                  "Reply with EXACTLY one token: YES or NO. No explanation, no punctuation.",
                  "",
                  "Resolve (YES) when the human credibly explains why the suggestion is unnecessary, a false positive, ",
                  "out of scope, or already handled — AND the bot's reply agrees / acknowledges / verifies that.",
                  "Do NOT resolve (NO) if the bot pushes back, asks for more info, or the human is just asking a question.",
                  "",
                  "## Original bot suggestion",
                  thread.originalBody || "(unavailable)",
                  "",
                  "## Human reply",
                  command.message,
                  "",
                  "## Bot reply",
                  response,
                ].join("\n");
                // No repo config: the verdict is matched as YES/NO, so `language` must not touch it.
                const verdict = (await this.ai.chat(context, judgePrompt)).trim().toUpperCase();
                if (verdict.startsWith("YES")) {
                  const ok = await this.github.resolveThreadById(
                    installationId, owner, repo, pullNumber, thread.threadId
                  );
                  outcomeNote = ok ? THREAD_RESOLVED_NOTE : THREAD_RESOLVE_FAILED_NOTE;
                  if (ok) {
                    log.info({ threadId: thread.threadId }, "Auto-resolved thread after acknowledged reply");
                    // That may have been the last open thread — if so the
                    // failing review status is now stale, so clear it here
                    // rather than making the author run `ship` to notice.
                    await this.syncReviewCommitStatus(installationId, owner, repo, pullNumber, {
                      headSha: context.headSha,
                    });
                  }
                } else {
                  log.debug({ verdict }, "Judge declined to resolve thread");
                }
              }
            } catch (err) {
              log.warn({ err }, "Thread-reply auto-resolve failed");
            }
          }

          await reply(outcomeNote ? `${response}\n\n${outcomeNote}` : response);
          break;
        }

        case "tldr": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const ask =
            "Write a single plain-English paragraph (3-5 sentences max) describing this PR. " +
            "Lead with WHAT it does, then WHY, then any one notable caveat. " +
            "No headings, no bullet lists, no code blocks. Conversational tone for a busy reviewer.";
          const response = await this.ai.chat(context, ask, repoConfig);
          await reply(
            `## TL;DR\n\n${response.trim()}\n\n<sub>Generated by DiffSentry on demand. Re-run with \`@${this.config.botName} tldr\`.</sub>`,
          );
          break;
        }

        case "tour": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const ask = `You are guiding a reviewer through this PR file by file in the order they should read.

For each changed file (most important first), output one Markdown section:

### N. \`path/to/file\`
**Why this first:** <one sentence>
**What to look at:** <1-3 sentences pointing to specific lines/symbols>

After the per-file sections, end with a **"## Final Check"** section: 1-3 cross-cutting things to verify after reading every file.

Order by priority for review (highest-risk / load-bearing first), not alphabetically.`;
          const response = await this.ai.chat(context, ask, repoConfig);
          await reply(
            `# 🗺️ Code Tour\n\n${response.trim()}\n\n<sub>Suggested reading order from DiffSentry. Re-run with \`@${this.config.botName} tour\`.</sub>`,
          );
          break;
        }

        case "ship": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);

          // Fetch live state across surfaces in parallel
          const [reviews, statusResp, ownerRules, threads] = await Promise.all([
            octokit.pulls.listReviews({ owner, repo, pull_number: pullNumber }),
            octokit.repos.getCombinedStatusForRef({ owner, repo, ref: context.headSha }).catch(() => null as any),
            loadCodeowners(octokit, owner, repo, context.headSha).catch(() => []),
            this.github
              .summarizeReviewThreads(installationId, owner, repo, pullNumber)
              .catch((): ReviewThreadSummary => ({ ...EMPTY_THREAD_SUMMARY })),
          ]);

          // Latest bot review state
          const latestBotReview = [...reviews.data]
            .reverse()
            .find((r) => r.user?.type === "Bot" && r.user?.login?.toLowerCase().startsWith(this.config.botName.toLowerCase()));
          const reviewState = latestBotReview?.state ?? "PENDING";

          const statuses = (statusResp?.data?.statuses ?? []) as CommitStatusLike[];
          // Resolved to a concrete value once, then handed to all three of the
          // triage, the render, and the sync. They must agree: under `off` the
          // sync clears the check, so triage that still called blocking threads
          // real would print a failing check in the comment that just greened
          // it. Passing it explicitly also spares the sync its own config load.
          // Normalised at the one point the config value enters, because the
          // downstream reads default with opposite polarity — resolveReviewStatus
          // asks `=== "blocking"`, triage and render ask `=== "off"`. For the two
          // legal values those are complements, but loadRepoConfig does no schema
          // validation (it yaml.loads and casts), so a typo like `blockign` would
          // read as off to one and on to the others, printing a failing check in
          // the comment that just greened it.
          const gate: ThreadGate = repoConfig.reviews?.thread_gate === "off" ? "off" : "blocking";
          const t = translatorFor(repoConfig.language);
          const signals = assessShipSignals({ reviewState, threads, statuses, gate });

          // Push the corrected verdict back to GitHub so the PR's check list
          // matches this comment — reporting a disagreement here while leaving
          // the check wrong is how `ship` ended up saying "3 unresolved
          // threads" next to a green check. Runs unconditionally now that the
          // sync can red a check as well as clear one; it no-ops when the
          // status already matches.
          const statusRefreshed = await this.syncReviewCommitStatus(
            installationId, owner, repo, pullNumber,
            { headSha: context.headSha, threads, gate, t },
          );

          const extraBlockers: string[] = [];

          // CODEOWNERS gate: if the repo has a CODEOWNERS file and any of
          // the touched files have owners, require at least one APPROVED
          // human review from a matching owner before clearing the gate.
          if (ownerRules.length > 0) {
            const owners = ownersForFiles(ownerRules, context.files.map((f) => f.filename), [
              context.author ?? "",
              this.config.botName,
              `${this.config.botName}[bot]`,
            ]);
            if (owners.length > 0) {
              const ownerSet = new Set(owners.map((o) => o.login.toLowerCase()));
              const ownerApprovals = reviews.data
                .filter((r) => r.state === "APPROVED" && r.user?.login)
                .map((r) => r.user!.login.toLowerCase())
                .filter((login) => ownerSet.has(login));
              if (ownerApprovals.length === 0) {
                extraBlockers.push(
                  `No CODEOWNERS approval yet — needs review from one of: ${owners
                    .slice(0, 5)
                    .map((o) => `@${o.login}`)
                    .join(", ")}.`,
                );
              }
            }
          }

          await reply(
            renderShipCheck({
              botName: this.config.botName,
              reviewState,
              threads,
              signals,
              statusRefreshed,
              extraBlockers,
              gate,
              t,
            }),
          );
          break;
        }

        case "rubber_duck": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const ask = `You are a Socratic rubber-duck reviewer. Pick the 3 most consequential design choices in this PR — one per section. For each, do NOT advocate or judge. Instead, ask 1-2 sharp questions that force the author to defend or reconsider the choice. End with one open-ended question about an aspect that wasn't addressed at all.

Format:

### 🦆 Question 1: <topic in 5-8 words>
> <The question itself, in italics or as a blockquote.>
**What this is probing:** <One sentence on what answer would resolve the doubt.>

### 🦆 Question 2: <topic>
...

### 🦆 Question 3: <topic>
...

### 🦆 The unasked question
> <Open-ended question about something the PR doesn't address but should.>`;
          const response = await this.ai.chat(context, ask, repoConfig);
          await reply(
            `# 🦆 Rubber Duck\n\nPretend I'm a rubber duck. Walk me through your reasoning on these:\n\n${response.trim()}\n\n<sub>Socratic-mode review by DiffSentry. Re-run with \`@${this.config.botName} rubber-duck\`.</sub>`,
          );
          break;
        }

        case "timeline": {
          const octokit = await this.github.getInstallationOctokit(installationId);
          // Fetch the surfaces in parallel
          const [commits, reviews, issueComments, prComments, statusResp, prData] =
            await Promise.all([
              octokit.paginate(octokit.pulls.listCommits, { owner, repo, pull_number: pullNumber, per_page: 100 }),
              octokit.pulls.listReviews({ owner, repo, pull_number: pullNumber }),
              octokit.paginate(octokit.issues.listComments, { owner, repo, issue_number: pullNumber, per_page: 100 }),
              octokit.paginate(octokit.pulls.listReviewComments, { owner, repo, pull_number: pullNumber, per_page: 100 }),
              octokit.repos.getCombinedStatusForRef({ owner, repo, ref: (await octokit.pulls.get({ owner, repo, pull_number: pullNumber })).data.head.sha }).catch(() => null as any),
              octokit.pulls.get({ owner, repo, pull_number: pullNumber }),
            ]);

          type Event = { ts: string; icon: string; line: string };
          const events: Event[] = [];

          events.push({
            ts: prData.data.created_at,
            icon: "🟦",
            line: `PR opened by **${prData.data.user?.login ?? "unknown"}**: _${prData.data.title}_`,
          });

          for (const c of commits) {
            const ts = c.commit?.author?.date ?? c.commit?.committer?.date ?? "";
            const subject = (c.commit?.message ?? "").split("\n")[0];
            events.push({
              ts: ts || prData.data.created_at,
              icon: "🟢",
              line: `Commit \`${c.sha.slice(0, 7)}\` by **${c.commit?.author?.name ?? "?"}**: ${subject}`,
            });
          }

          for (const r of reviews.data) {
            const ts = r.submitted_at ?? "";
            const who = r.user?.login ?? "?";
            const stateIcon = r.state === "APPROVED" ? "✅" : r.state === "CHANGES_REQUESTED" ? "❌" : "💬";
            events.push({ ts, icon: stateIcon, line: `Review **${r.state}** by @${who}` });
          }

          for (const c of issueComments) {
            if (!c.user) continue;
            if (c.user.login?.toLowerCase().includes(this.config.botName.toLowerCase())) continue;
            const summary = (c.body ?? "").split("\n")[0].slice(0, 80);
            events.push({ ts: c.created_at, icon: "💬", line: `Comment by @${c.user.login}: _${summary}_` });
          }

          for (const c of prComments) {
            if (!c.user) continue;
            if (c.user.login?.toLowerCase().includes(this.config.botName.toLowerCase())) continue;
            events.push({
              ts: c.created_at,
              icon: "🔍",
              line: `Inline comment by @${c.user.login} on \`${c.path}:${c.line ?? c.original_line ?? "?"}\``,
            });
          }

          if (prData.data.merged_at) {
            events.push({ ts: prData.data.merged_at, icon: "🟣", line: `Merged by **${prData.data.merged_by?.login ?? "?"}**` });
          } else if (prData.data.closed_at) {
            events.push({ ts: prData.data.closed_at, icon: "⚫", line: `Closed without merge` });
          }

          for (const s of statusResp?.data?.statuses ?? []) {
            const stateIcon = s.state === "success" ? "✅" : s.state === "failure" ? "❌" : s.state === "pending" ? "⏳" : "⚠️";
            events.push({
              ts: s.updated_at ?? "",
              icon: stateIcon,
              line: `Status \`${s.context}\` → **${s.state}**${s.description ? ` — ${s.description}` : ""}`,
            });
          }

          events.sort((a, b) => a.ts.localeCompare(b.ts));

          const lines: string[] = [];
          lines.push(`# 🕒 PR Timeline`);
          lines.push("");
          for (const e of events) {
            const t = e.ts ? new Date(e.ts).toISOString().replace("T", " ").slice(0, 16) + "Z" : "?";
            lines.push(`- \`${t}\` ${e.icon} ${e.line}`);
          }
          lines.push("");
          lines.push(`<sub>${events.length} event(s) reconstructed from GitHub. Re-run with \`@${this.config.botName} timeline\`.</sub>`);

          await reply( lines.join("\n"));
          break;
        }

        case "eli5": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const ask = `Explain this PR as if the reader is intelligent but unfamiliar with the codebase, the language, and the domain. Audience: a stakeholder, designer, or cross-team engineer.

Format:

### What this PR is about
<2-3 plain-English sentences. Use analogies. No jargon.>

### What changes for users / the system
<1-2 sentences on observable impact.>

### Why this approach
<1-2 sentences on the choice. Compare to the obvious alternative.>

### What could still go wrong
<1-2 sentences naming a real risk in plain language.>

Hard rules: no code blocks, no acronyms without expansion, no "leverage"/"utilize"/"orchestrate" jargon. Short sentences.`;
          const response = await this.ai.chat(context, ask, repoConfig);
          await reply(
            `# 🧒 ELI5\n\n${response.trim()}\n\n<sub>Plain-English mode by DiffSentry. Re-run with \`@${this.config.botName} eli5\`.</sub>`,
          );
          break;
        }

        case "five_why": {
          const context = await this.github.getPRContext(installationId, owner, repo, pullNumber);
          const octokit = await this.github.getInstallationOctokit(installationId);
          const rawConfig = await loadRepoConfig(octokit, owner, repo, context.defaultBranch || "HEAD");
          const repoConfig = mergeWithDefaults(rawConfig);
          const target = command.target.trim() || "the most consequential change in this PR";
          const ask = `Apply the Toyota 5-Whys technique to: **${target}**.

Output exactly 5 levels, each one a "Why?" deeper than the last:

**Why 1?** <observation>
- <reasoning>

**Why 2?** <one-level-deeper question>
- <reasoning>

**Why 3?** ...
**Why 4?** ...
**Why 5?** <root-cause hypothesis>

After Why 5, write a single paragraph **"## Root cause"** stating the structural issue or design pressure that shaped the change. Be specific to this PR and codebase, not generic advice.`;
          const response = await this.ai.chat(context, ask, repoConfig);
          await reply(
            `# 🤔 Five Whys: ${target}\n\n${response.trim()}\n\n<sub>Re-run with \`@${this.config.botName} 5why <target>\`.</sub>`,
          );
          break;
        }
      }
    } catch (err) {
      log.error({ err, commandType: command.type }, "Command handling failed");
      try {
        await reply(
          "Sorry, I encountered an error processing your request. Please try again."
        );
      } catch {
        // Give up on error reporting
      }
    }
  }

  // ─── Issue Auto-Summary ──────────────────────────────────────
  async handleIssueOpened(
    installationId: number,
    owner: string,
    repo: string,
    issueNumber: number
  ): Promise<void> {
    // Attribute the auto-summary AI call to this issue (kind=issue).
    return runWithCostContext(
      { owner, repo, number: issueNumber, kind: "issue" },
      () => this.handleIssueOpenedImpl(installationId, owner, repo, issueNumber),
    );
  }

  private async handleIssueOpenedImpl(
    installationId: number,
    owner: string,
    repo: string,
    issueNumber: number
  ): Promise<void> {
    const log = logger.child({ owner, repo, issue: issueNumber, surface: "issue.opened" });

    if (pausedIssues.has(issueKey(owner, repo, issueNumber))) {
      log.info("Issue paused; skipping auto-summary");
      return;
    }

    try {
      const octokit = await this.github.getInstallationOctokit(installationId);
      const issueContext = await this.github.getIssueContext(installationId, owner, repo, issueNumber);

      // Persist the issue as soon as we've fetched it so the dashboard sees it
      // even if we bail (bot author, opt-out, or AI failure further down).
      recordRepo({ owner, repo, installationId });
      recordIssue(issueContext);

      // Skip bot-authored issues — avoids loops if another bot opened the issue.
      if (await this.isAuthorBot(octokit, owner, issueContext.author)) {
        log.info({ author: issueContext.author }, "Issue authored by a bot; skipping auto-summary");
        return;
      }

      // Empty/near-empty issues aren't worth the AI hop. Post a softer prompt
      // asking for more detail instead.
      const trimmed = (issueContext.body || "").trim();
      if (trimmed.length < 20) {
        log.info({ length: trimmed.length }, "Issue body too short; posting prompt for detail");
        const tip = [
          "> [!NOTE]",
          "> ## DiffSentry — needs more detail",
          "> ",
          "> This issue's description is short, so I'll skip auto-summary for now. If you can add:",
          "> - **What you expected to happen**",
          "> - **What actually happened**",
          "> - **Steps to reproduce** (or a link to where the bug shows up)",
          "> ",
          `> …mention \`@${this.config.botName} summary\` and I'll generate a triage summary, or \`@${this.config.botName} plan\` for an implementation plan.`,
          "",
          ISSUE_TIPS_MARKER,
        ].join("\n");
        await this.github.upsertComment(
          installationId, owner, repo, issueNumber, tip, ISSUE_TIPS_MARKER,
        ).catch((err) => log.warn({ err }, "Failed to post short-issue notice"));
        recordIssueAction({ owner, repo, number: issueNumber, action: "needs_detail" });
        return;
      }

      // Load .diffsentry.yaml from the default branch (issues have no head ref).
      const repoConfig = await this.loadIssueRepoConfig(octokit, owner, repo, issueContext.defaultBranch);

      // Respect explicit opt-out without burning the AI call.
      if (repoConfig.issues?.auto_summary?.enabled === false) {
        log.info("Auto-summary disabled in .diffsentry.yaml; skipping");
        return;
      }

      log.info("Generating issue auto-summary");
      const instruction = buildIssueSummaryInstruction();
      const summary = await this.ai.chatIssue(issueContext, instruction, repoConfig);

      const body = [
        ISSUE_SUMMARY_MARKER,
        "<!-- This is an auto-generated issue triage summary by DiffSentry -->",
        "",
        `> :eyes: **DiffSentry** triaged this issue. The breakdown below is regenerable with \`@${this.config.botName} summary\`.`,
        "",
        "<details open>",
        `<summary>📝 Issue triage</summary>`,
        "",
        summary.trim(),
        "",
        "</details>",
        "",
        issueTipsFooter(this.config.botName),
      ].join("\n");

      await this.github.upsertComment(
        installationId, owner, repo, issueNumber, body, ISSUE_SUMMARY_MARKER,
      );
      recordIssueAction({ owner, repo, number: issueNumber, action: "auto_summary", summary });
      log.info("Posted issue auto-summary");
    } catch (err) {
      log.error({ err }, "handleIssueOpened failed");
    }
  }

  // ─── Issue Comment Handler (chat commands on issues) ─────────
  // Public entrypoint: isolated cost context so every AI call is attributed to
  // this issue (kind=issue).
  async handleIssueComment(
    installationId: number,
    owner: string,
    repo: string,
    issueNumber: number,
    commentBody: string,
    commentId: number
  ): Promise<void> {
    return runWithCostContext(
      { owner, repo, number: issueNumber, kind: "issue" },
      () => this.handleIssueCommentImpl(installationId, owner, repo, issueNumber, commentBody, commentId),
    );
  }

  private async handleIssueCommentImpl(
    installationId: number,
    owner: string,
    repo: string,
    issueNumber: number,
    commentBody: string,
    commentId: number
  ): Promise<void> {
    const log = logger.child({ owner, repo, issue: issueNumber, commentId, surface: "issue.comment" });
    const key = issueKey(owner, repo, issueNumber);

    const command = parseIssueCommand(commentBody, this.config.botName, this.slashOptions());
    if (!command) {
      log.debug("No issue command in comment");
      return;
    }
    log.info({ commandType: command.type }, "Processing issue command");

    const reply = (body: string): Promise<void> =>
      this.github.postComment(installationId, owner, repo, issueNumber, body);

    if (command.type === "unknown_command") {
      log.info({ name: command.name }, "Unknown slash command");
      await reply(formatUnknownCommandMessage(this.config.botName, command.name, command.syntax, en));
      return;
    }

    try {
      const octokit = await this.github.getInstallationOctokit(installationId);

      switch (command.type) {
        case "help": {
          await reply(formatIssueHelpMessage(this.config.botName, en));
          recordIssueAction({ owner, repo, number: issueNumber, action: "help" });
          return;
        }

        case "pause": {
          pausedIssues.add(key);
          await reply([
            "> [!NOTE]",
            "> ## DiffSentry paused on this issue",
            "> ",
            "> I won't auto-respond to comments here until you resume.",
            "> ",
            `> Use \`@${this.config.botName} resume\` to re-enable.`,
          ].join("\n"));
          recordIssueAction({ owner, repo, number: issueNumber, action: "paused" });
          return;
        }

        case "resume": {
          pausedIssues.delete(key);
          await reply([
            "> [!NOTE]",
            "> ## DiffSentry resumed",
            "> ",
            "> I'll respond to mentions on this issue again.",
          ].join("\n"));
          recordIssueAction({ owner, repo, number: issueNumber, action: "resumed" });
          return;
        }
      }

      // Anything below this point is a substantive command. If paused, ack
      // briefly so the user knows their mention landed but explain why we
      // aren't doing the heavy work.
      if (pausedIssues.has(key)) {
        await reply(`> [!NOTE]\n> DiffSentry is paused on this issue. \`@${this.config.botName} resume\` to re-enable.`);
        return;
      }

      const issueContext = await this.github.getIssueContext(installationId, owner, repo, issueNumber);
      // Make sure the issue is persisted even if the bot's first contact is a
      // comment rather than the opened webhook (e.g. installs onto a repo
      // with existing issues).
      recordRepo({ owner, repo, installationId });
      recordIssue(issueContext);

      const repoConfig = await this.loadIssueRepoConfig(octokit, owner, repo, issueContext.defaultBranch);

      // Respect chat opt-out for free-form questions, summary, and plan.
      if (repoConfig.issues?.chat?.auto_reply === false && command.type === "chat") {
        log.info("Chat disabled in .diffsentry.yaml; ignoring free-form mention");
        return;
      }

      switch (command.type) {
        case "configuration": {
          await reply(formatConfigMessage(repoConfig, {
            aiProvider: this.config.aiProvider,
            maxFilesPerReview: this.config.maxFilesPerReview,
            botName: this.config.botName,
          }, translatorFor(repoConfig.language)));
          recordIssueAction({ owner, repo, number: issueNumber, action: "config" });
          return;
        }

        case "learn": {
          if (!command.content || command.content.trim().length === 0) {
            await reply(`Please provide content to remember: \`@${this.config.botName} learn <text>\`.`);
            return;
          }
          await this.learnings.addLearning(`${owner}/${repo}`, command.content);
          await reply([
            "<details>",
            "<summary>✅ Actions performed</summary>",
            "",
            `Learning saved. I'll apply this in future reviews of **${owner}/${repo}**.`,
            "",
            `> ${command.content}`,
            "",
            "</details>",
          ].join("\n"));
          recordIssueAction({ owner, repo, number: issueNumber, action: "learn", payload: { content: command.content.slice(0, 1000) } });
          return;
        }

        case "summary": {
          const instruction = buildIssueSummaryInstruction();
          const summary = await this.ai.chatIssue(issueContext, instruction, repoConfig);
          const body = [
            ISSUE_SUMMARY_MARKER,
            "<!-- This is an auto-generated issue triage summary by DiffSentry -->",
            "",
            `> :eyes: **DiffSentry** regenerated the issue triage. Updated below.`,
            "",
            "<details open>",
            "<summary>📝 Issue triage</summary>",
            "",
            summary.trim(),
            "",
            "</details>",
            "",
            issueTipsFooter(this.config.botName),
          ].join("\n");
          await this.github.upsertComment(installationId, owner, repo, issueNumber, body, ISSUE_SUMMARY_MARKER);
          // Drop a small ack so the user knows their command was processed.
          await reply(`> [!NOTE]\n> Issue summary regenerated — see the pinned triage comment.`);
          recordIssueAction({ owner, repo, number: issueNumber, action: "summary_regen", summary });
          return;
        }

        case "plan": {
          const instruction = buildIssuePlanInstruction(command.target);
          const plan = await this.ai.chatIssue(issueContext, instruction, repoConfig);
          const focus = command.target ? ` (focus: ${command.target})` : "";
          const body = [
            "<!-- This is an auto-generated implementation plan by DiffSentry -->",
            "",
            `## 🗺️ Implementation plan${focus}`,
            "",
            plan.trim(),
            "",
            issueTipsFooter(this.config.botName),
          ].join("\n");
          await reply(body);
          recordIssueAction({ owner, repo, number: issueNumber, action: "plan", plan, payload: command.target ? { focus: command.target } : undefined });
          return;
        }

        case "chat": {
          const message = command.message.trim();
          if (!message) {
            await reply(`Mention me followed by a question, or use \`@${this.config.botName} help\` for issue commands.`);
            return;
          }
          const response = await this.ai.chatIssue(issueContext, message, repoConfig);
          await reply([
            response.trim(),
            "",
            "<!-- This is an auto-generated reply by DiffSentry -->",
          ].join("\n"));
          recordIssueAction({ owner, repo, number: issueNumber, action: "chat", payload: { question: message.slice(0, 500) } });
          return;
        }
      }
    } catch (err) {
      log.error({ err, commandType: command.type }, "Issue command handling failed");
      try {
        await reply("Sorry, I encountered an error processing your request. Please try again.");
      } catch {
        // give up
      }
    }
  }

  /**
   * Walk up review-thread parents until we land on the bot's original finding,
   * then extract the file/title/rule we should feed into learning synthesis.
   * Bounded at 5 hops so a chatty thread can't loop us forever.
   */
  private async fetchParentFindingContext(
    installationId: number,
    owner: string,
    repo: string,
    commentId: number,
  ): Promise<FindingContext | null> {
    const octokit = await this.getInstallationOctokit(installationId);
    const botLogin = this.config.botName.toLowerCase();
    let cursor: number | null = commentId;
    let lastSeen: { body?: string; path?: string } | null = null;
    // The first hop is the note itself, so its author is the maintainer doing
    // the teaching. Captured before the walk climbs past it.
    let noteAuthor: string | undefined;
    for (let hop = 0; hop < 5 && cursor !== null; hop++) {
      const cur: Awaited<ReturnType<typeof octokit.pulls.getReviewComment>> =
        await octokit.pulls.getReviewComment({ owner, repo, comment_id: cursor });
      const data = cur.data;
      const author = (data.user?.login ?? "").toLowerCase();
      const isBot = data.user?.type === "Bot" && author.includes(botLogin);
      if (hop === 0 && !isBot) noteAuthor = data.user?.login ?? undefined;
      if (isBot) {
        const meta = extractFindingMeta(data.body);
        return {
          file: data.path ?? lastSeen?.path,
          findingBody: data.body ?? undefined,
          findingTitle: meta.title,
          rule: meta.rule,
          noteAuthor,
          findingLocation: formatFindingLocation(data.path, data.start_line, data.line),
        };
      }
      lastSeen = { body: data.body ?? undefined, path: data.path ?? undefined };
      cursor = data.in_reply_to_id ?? null;
    }
    // Couldn't find a bot ancestor — at least surface the file path so the
    // synthesizer can scope by directory.
    return lastSeen?.path ? { file: lastSeen.path, noteAuthor } : null;
  }

  // ─── Issue Helpers ───────────────────────────────────────────
  private async loadIssueRepoConfig(
    octokit: import("@octokit/rest").Octokit,
    owner: string,
    repo: string,
    defaultBranch: string | undefined
  ): Promise<RepoConfig> {
    const ref = defaultBranch || "HEAD";
    const raw = await loadRepoConfig(octokit, owner, repo, ref);
    return mergeWithDefaults(raw);
  }

  /**
   * Best-effort detection of whether a username belongs to a Bot account.
   * GitHub's webhook payload exposes user.type, but for safety we double-check
   * via the API when the author looks botty (`-bot`, `[bot]` suffixes).
   */
  private async isAuthorBot(
    octokit: import("@octokit/rest").Octokit,
    _owner: string,
    author: string | undefined
  ): Promise<boolean> {
    if (!author) return false;
    const lower = author.toLowerCase();
    if (lower.endsWith("[bot]")) return true;
    if (lower === this.config.botName.toLowerCase() || lower === `${this.config.botName.toLowerCase()}[bot]`) return true;
    try {
      const u = await octokit.users.getByUsername({ username: author });
      return u.data.type === "Bot";
    } catch {
      return false;
    }
  }
}
