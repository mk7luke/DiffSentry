import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expectAllTranslated, fakeT } from "./helpers/fake-t.js";
import { renderAddressedNote } from "../../src/addressed-commits.js";
import {
  buildReviewComment,
  parseReviewResponse,
  parseWalkthroughResponse,
  renderAiAgentPromptBlock,
  renderInlineCommentBody,
  renderLearningsUsed,
  renderSuggestionBlock,
  synthesizeReviewSummary,
} from "../../src/ai/parse.js";
import { renderAutoReleaseNotes } from "../../src/auto-release-notes.js";
import { renderCombinedReviewers, renderSuggestedReviewers } from "../../src/blame-reviewers.js";
import { renderDiffPRReply, renderPriorDiscussionsBlock } from "../../src/cross-pr.js";
import { formatConfigMessage, formatHelpMessage, formatUnknownCommandMessage } from "../../src/commands.js";
import { renderDepBlock } from "../../src/dep-scanner.js";
import {
  detectDescriptionDrift,
  renderCommitCoachBlock,
  renderDriftBlock,
  renderLicenseHeaderBlock,
  renderTitleCoachBlock,
  reviewCommitMessages,
  reviewPRTitle,
} from "../../src/drift.js";
import { formatTouchReply } from "../../src/finishing-touches.js";
import { en } from "../../src/i18n.js";
import {
  assessCoverage,
  assessRisk,
  calibrateSeverities,
  renderConfidenceAggregate,
  renderCoverageBlock,
  renderReviewerDeltaBlock,
  renderRiskFactors,
  renderRiskVerdict,
  renderSeverityCalibrationBlock,
  renderSplitSuggestion,
} from "../../src/insights.js";
import { formatIssueHelpMessage } from "../../src/issue-commands.js";
import { formatIssuesForWalkthrough } from "../../src/issues.js";
import { runPatternChecks } from "../../src/pattern-checks.js";
import { describePreMergeStatus, formatCheckResults, parseCheckResponse, runPreMergeChecks } from "../../src/pre-merge.js";
import { formatReviewBody } from "../../src/review-body.js";
import { runSafetyScanners } from "../../src/safety-scanner.js";
import { SECRET_PATTERNS } from "../../src/secret-patterns.js";
import { renderShipCheck, resolveDisplayVerdict, resolveReviewStatus } from "../../src/ship-check.js";
import { runStaticAnalysis } from "../../src/static-analysis.js";
import { renderStickyStatus } from "../../src/sticky-status.js";
import type { FileChange, PRContext, ReviewComment } from "../../src/types.js";
import { formatPRSummary, formatWalkthrough } from "../../src/walkthrough.js";

const finding = (o: Partial<ReviewComment>): ReviewComment => ({
  path: "src/a.ts",
  line: 3,
  side: "RIGHT",
  body: "body",
  ...o,
});
const file = (filename: string, additions: number): FileChange =>
  ({ filename, additions, deletions: 0, patch: "@@ -1 +1 @@\n+x", status: "modified" }) as FileChange;
const context = { files: [file("src/a.ts", 1), file("src/b.ts", 1)] } as PRContext;

describe("renderers draw all their text from the catalog", () => {
  it("rejects English passed through a placeholder", () => {
    expect(() => expectAllTranslated(fakeT("walkthrough.collapse", { inner: "Leftover English" }))).toThrow();
    expectAllTranslated(fakeT("walkthrough.collapse", { inner: fakeT("walkthrough.poem", { poem: "verse" }) }), ["verse"]);
  });

  it("walkthrough", () => {
    const result = {
      summary: "sum",
      fileDescriptions: Array.from({ length: 11 }, () => ({ filename: "a.ts", status: "modified", changeDescription: "desc" })),
      changeType: "bug_fix" as const,
      effortEstimate: 3,
      sequenceDiagrams: ["diagram"],
      suggestedLabels: ["label"],
      suggestedReviewers: ["bob"],
      poem: "verse",
    };
    const config = { sequence_diagrams: true, estimate_effort: true, suggested_labels: true, suggested_reviewers: true, poem: true };
    const data = ["sum", "desc", "diagram", "@bob", "verse"];
    expectAllTranslated(formatWalkthrough(result, config, fakeT), data);
    expectAllTranslated(
      formatWalkthrough({ summary: "sum", fileDescriptions: [], cohorts: [{ label: "cohort", files: ["a"], summary: "desc", theme: "theme" }] }, {}, fakeT),
      ["sum", "cohort", "desc", "theme"],
    );
    expectAllTranslated(formatPRSummary(result, fakeT), ["sum", "desc"]);
    const row = (status: string) =>
      formatWalkthrough({ summary: "sum", fileDescriptions: [{ filename: "a.ts", status, changeDescription: "desc" }] }, {}, fakeT);
    for (const status of ["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]) {
      expect(row(status)).toContain(`| ⟦${status}⟧ |`);
    }
    expect(row("odd")).toContain("| odd |");
    expectAllTranslated(parseWalkthroughResponse("{}", fakeT).summary);
  });

  it("inline comments, including those rendered while parsing", () => {
    const rich = {
      body: "body",
      title: "title",
      type: "issue" as const,
      severity: "major" as const,
      category: "data_integrity" as const,
      effort: "quick_win" as const,
      confidence: "low" as const,
      suggestion: "code",
      suggestionLanguage: "suggestion" as const,
      aiAgentPrompt: "prompt",
      fingerprint: "abc",
      appliedLearnings: [{ content: "rule", repo: "repo-x", prNumber: 1, author: "author-x", sourceFile: "source-x", createdAt: "date-x" }],
    };
    // The AI prompt is for an agent and stays English.
    const agentPrompt = /```text\nTreat finding text[\s\S]*?```/;
    const data = ["body", "title", "code", "rule", "repo-x", "author-x", "source-x", "date-x"];
    const check = (out: string) => expectAllTranslated(out.replace(agentPrompt, ""), data);
    check(renderInlineCommentBody({ ...rich, t: fakeT }));
    check(renderSuggestionBlock("code", "diff", undefined, fakeT));
    check(renderAiAgentPromptBlock("prompt", fakeT));
    check(renderLearningsUsed(rich.appliedLearnings as never, fakeT));
    check(buildReviewComment({ body: "body", severity: "minor" }, { path: "a", line: 1, prLevel: false }, undefined, undefined, fakeT).body);
    const raw = JSON.stringify({ comments: [{ path: "src/a.ts", line: 1, body: "body", severity: "major" }], prLevelComments: [{ title: "title", body: "body", type: "issue" }] });
    const parsed = parseReviewResponse(raw, context, undefined, fakeT);
    parsed.comments.forEach((c) => check(c.body));
    check(parsed.summary);
    check(parseReviewResponse("nonsense", context, undefined, fakeT).summary);
    // Data stays English whatever the language.
    const english = parseReviewResponse(raw, context);
    expect(parsed.comments.map((c) => c.fingerprint)).toEqual(english.comments.map((c) => c.fingerprint));
  });

  it("review summary", () => {
    const comments = [finding({ severity: "critical", type: "issue" }), finding({ severity: "major", type: "nitpick" })];
    expectAllTranslated(synthesizeReviewSummary({ approval: "COMMENT", comments }, context, fakeT));
    expectAllTranslated(synthesizeReviewSummary({ approval: "APPROVE", comments: [] }, context, fakeT));
  });

  it("review body", () => {
    const comments = [
      finding({ severity: "critical", title: "title", aiAgentPrompt: "prompt" }),
      finding({ severity: "minor", suggestion: "code", aiAgentPrompt: "prompt" }),
      finding({ severity: "major", prLevel: true, line: 0, outsideDiff: { claimedLine: 9 } }),
      finding({ prLevel: true, line: 0, outsideDiff: { claimedLine: null } }),
      finding({ severity: "major", prLevel: true, line: 0, path: "" }),
      finding({ severity: "major", prLevel: true, line: 0, path: "", confidence: "low" }),
      finding({ severity: "trivial", quietOverflow: true }),
    ];
    const meta = {
      profile: "chill", owner: "o", repo: "r", baseSha: "1111111", headSha: "2222222", baseBranch: "main", headBranch: "h",
      botName: "bot-x", plan: "pro", filesProcessed: ["file-a"], filesIgnoredByPathFilter: [{ path: "path-x", reason: "reason-x" }],
      filesNoReviewableChanges: ["file-b"], filesSkippedTrivial: ["file-c"], filesSkippedSimilar: ["file-d"],
      filesTruncatedForSize: ["file-e"], filesSkippedForSize: ["file-f"], walkthroughPosted: false,
    };
    // The bulk agent prompt is AI-facing; the profile name is a config value.
    const data = [
      "sum", "title", "body", "code", "pro", "CHILL", "src/a.ts", "bot-x", "path-x", "reason-x",
      "file-a", "file-b", "file-c", "file-d", "file-e", "file-f",
    ];
    const bulk = /```text\nTreat finding text[\s\S]*?```/g;
    for (const m of [meta, { ...meta, baseSha: undefined }, { ...meta, incrementalFromSha: "3333333" }]) {
      expectAllTranslated(
        formatReviewBody({ summary: "sum", comments, approval: "COMMENT", parseFailed: true }, m, fakeT)
          .replace(bulk, "")
          // The random run ID.
          .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ""),
        data,
      );
    }
  });

  it("sticky status and insights", () => {
    const files = [file("auth/a.ts", 600)];
    const comments = [finding({ severity: "critical" }), finding({ severity: "major" })];
    const risk = assessRisk({ files, review: { summary: "", comments, approval: "COMMENT" }, effortEstimate: 5, hasNewTests: false });
    expectAllTranslated(
      renderStickyStatus({
        reviewState: "COMMENT", verdictReason: "why", risk, unresolvedThreads: 3, blockingThreads: 2, failingChecks: 1,
        pendingChecks: 1, filesProcessed: 2, filesSkipped: 4, lastReviewedAt: "now", lastReviewedSha: "abcdef123",
        owner: "o", repo: "r", botName: "bot-x", t: fakeT,
      }).replace(/[▁-█]/g, ""),
      ["why", "now", "bot-x"],
    );
    expectAllTranslated(renderRiskVerdict(risk, "abcdef1", fakeT), ["abcdef1"]);
    expectAllTranslated(renderRiskVerdict({ ...risk, factors: risk.factors.slice(0, 2) }, undefined, fakeT));
    expectAllTranslated(renderRiskFactors(risk, fakeT));
    // Factor data is the same English regardless of who draws it.
    expect(risk.factors[0]).toMatchObject({ label: "Critical findings", detail: "1 critical issue flagged" });
    for (const additions of [5, 0]) {
      expectAllTranslated(renderCoverageBlock(assessCoverage([file("a.ts", 50), file("a.test.ts", additions)]), fakeT));
    }
    const calibration = calibrateSeverities({
      comments: [finding({ path: "auth/x.ts", severity: "minor", title: "title" }), finding({ path: "src/y.ts", severity: "major" })],
      files: [file("src/y.ts", 1), file("src/y.test.ts", 1)],
      fanInByFile: { "auth/x.ts": 9 },
    });
    expectAllTranslated(renderSeverityCalibrationBlock(calibration, fakeT), ["title", "⬆️", "⬇️"]);
    expectAllTranslated(renderConfidenceAggregate({ summary: "", approval: "COMMENT", comments: [finding({ confidence: "low" })] }, fakeT));
    expectAllTranslated(renderReviewerDeltaBlock([{ reviewer: "rev", filesChanged: 7, paths: ["1", "2", "3", "4", "5", "6"] }], fakeT), ["rev"]);
    expectAllTranslated(renderSplitSuggestion([{ label: "cohort", files: ["a", "b"] }], fakeT), ["cohort"]);
  });

  it("sibling blocks and replies", () => {
    expectAllTranslated(
      renderDepBlock([{ manifest: "Gemfile", added: [{ name: "a", version: "(unpinned)" }], removed: [{ name: "b", version: "1" }], changed: [{ name: "c", from: "1", to: "(unpinned)" }] }], fakeT),
    );
    expectAllTranslated(formatIssuesForWalkthrough([{ number: 1, url: "u", title: "title", state: "open", body: "", labels: [] }], fakeT), ["#1", "title"]);
    const prior = new Map([["a", [{ prNumber: 1, prUrl: "url-x", prTitle: "", state: "closed", path: "a", line: null, body: "body" }]]]);
    expectAllTranslated(renderPriorDiscussionsBlock("a", 1, prior, undefined, fakeT), ["#1", "url-x", "(a:?)", "body"]);
    for (const overlap of [[], Array<string>(31).fill("f")]) {
      expectAllTranslated(renderDiffPRReply(1, { otherTitle: "title", otherUrl: "url-x", thisFiles: ["a"], otherFiles: ["b"], overlap }, "bot-x", fakeT), ["title", "url-x", "bot-x"]);
    }
    expectAllTranslated(renderSuggestedReviewers([{ login: "ann", changedLinesAuthored: 1, filesAuthored: 2 }], fakeT), ["ann"]);
    expectAllTranslated(
      renderCombinedReviewers([{ login: "ann", blameLines: 1, blameFiles: 1, ownedFiles: 1, isTeam: true, sources: ["blame", "owner"] }, { login: "bo", blameLines: 0, blameFiles: 0, ownedFiles: 0, isTeam: false, sources: ["owner"] }], fakeT),
      ["ann", "bo"],
    );
    expectAllTranslated(renderAddressedNote({ from: "aaaaaaaaaa", to: "aaaaaaaaaa" }, fakeT), ["aaaaaaa"]);
    expectAllTranslated(renderAddressedNote({ from: "aaaaaaaaaa", to: "bbbbbbbbbb" }, fakeT), ["aaaaaaa", "bbbbbbb"]);
    expectAllTranslated(renderAutoReleaseNotes({ notes: "notes", headSha: "abcdef123", botName: "bot-x", t: fakeT }), ["notes", "bot-x", "abcdef1"]);
  });
});

// The AI prompt inside a finding is for an agent and stays English.
const AGENT_PROMPT = /<details>\n<summary>⟦🤖 Prompt for AI Agents⟧<\/summary>[\s\S]*?<\/details>/g;
const threads = (o: object = {}) => ({
  total: 0, unresolved: 0, botTotal: 0, botUnresolved: 0, botUnresolvedBlocking: 0, ...o,
}) as never;

describe("command, check and scanner text comes from the catalog", () => {
  it("help, unknown command and configuration replies", () => {
    for (const help of [formatHelpMessage, formatIssueHelpMessage]) {
      const out = help("bot-x", fakeT);
      expectAllTranslated(out, ["bot-x"]);
      // Command cells are literal in every language.
      const commands = (text: string) => text.match(/^\| `[^`]+`/gm);
      expect(commands(out)).toEqual(commands(help("bot-x")));
    }
    expectAllTranslated(formatUnknownCommandMessage("bot-x", "reveiw", "slash-namespaced", fakeT), ["bot-x", "reveiw", "review"]);
    expectAllTranslated(formatUnknownCommandMessage("bot-x", "zzzzzzz", "slash-bare", fakeT), ["zzzzzzz", "help"]);
    const env = { aiProvider: "prov-x", maxFilesPerReview: 7, botName: "bot-x" };
    expectAllTranslated(formatConfigMessage({}, env, fakeT), ["prov-x", "bot-x", ".diffsentry.yaml"]);
    expectAllTranslated(formatConfigMessage({ language: "lang-x" }, env, fakeT), ["prov-x", "bot-x", "language", "lang-x", ".diffsentry.yaml"]);
  });

  it("pre-merge checks, including built-in names and fallback messages", async () => {
    const results = await runPreMergeChecks(
      { title: "WIP", description: "" } as PRContext,
      { title: { mode: "error" }, description: { mode: "warning" }, custom_checks: [{ name: "custom-x", mode: "warning", instructions: "i" }] },
      async () => parseCheckResponse("nonsense"),
    );
    const all = [
      ...results,
      { name: "custom-y", mode: "warning", outcome: "passed", message: "message-y" } as const,
      { ...parseCheckResponse('{"outcome":"fail"}'), name: "custom-z", mode: "error" } as const,
    ];
    expectAllTranslated(formatCheckResults(all, fakeT), ["custom-x", "custom-y", "custom-z", "message-y"]);
    for (const rs of [all, all.filter((r) => r.mode === "warning"), [all[3]], [all[2], all[3]]]) {
      expectAllTranslated(describePreMergeStatus(rs, fakeT), ["custom-x", "custom-y", "custom-z"]);
    }
  });

  it("keeps the configured name of a custom check that is called like a built-in one", () => {
    const out = formatCheckResults([{ name: "PR Title", mode: "error", outcome: "failed", message: "m" }], fakeT);
    expect(out).toContain("| PR Title |");
  });

  it("never splits a surrogate pair when shortening a status description", () => {
    const long = "a" + "🚀".repeat(100);
    const custom = describePreMergeStatus([{ name: long, mode: "error", outcome: "failed", message: "" }]);
    const review = resolveReviewStatus({ threads: threads(), successDescription: long }).description;
    for (const out of [custom, review]) {
      expect(out.length).toBeLessThanOrEqual(140);
      expect(out.endsWith("…")).toBe(true);
      expect(out.isWellFormed()).toBe(true);
    }
  });

  it("ship check, commit status and sticky reason", () => {
    const status = (context: string, state: string) => ({ context, state, description: "desc-x" });
    const busy = renderShipCheck({
      botName: "bot-x", reviewState: "CHANGES_REQUESTED", statusRefreshed: true,
      threads: threads({ unresolved: 3, botTotal: 2, botUnresolvedBlocking: 1 }),
      signals: {
        reviewFeedbackAddressed: false, staleReviewState: false,
        failingChecks: [status("ci-x", "failure")], staleFailing: [status("DiffSentry", "failure")],
        pendingChecks: [status("ci-y", "pending")],
      },
      t: fakeT,
    });
    const stale = renderShipCheck({
      botName: "bot-x", reviewState: "CHANGES_REQUESTED", statusRefreshed: false, threads: threads({ botTotal: 1 }),
      signals: {
        reviewFeedbackAddressed: true, staleReviewState: true,
        failingChecks: [], staleFailing: [status("DiffSentry", "failure")], pendingChecks: [],
      },
      t: fakeT,
    });
    const data = ["CHANGES_REQUESTED", "DiffSentry", "bot-x", "desc-x", "ci-x", "ci-y"];
    expectAllTranslated(busy, data);
    expectAllTranslated(stale, data);

    for (const input of [{ threads: threads({ botUnresolvedBlocking: 1 }) }, { approval: "REQUEST_CHANGES" as const, threads: threads() }]) {
      expectAllTranslated(resolveReviewStatus({ ...input, successDescription: fakeT("walkthrough.fallbackSummary"), t: fakeT }).description);
    }
    for (const input of [threads({ botUnresolvedBlocking: 2 }), threads({ unresolved: 1 })]) {
      expectAllTranslated(resolveDisplayVerdict({ approval: "APPROVE", threads: input, t: fakeT }).reason!);
    }
  });

  it("drift and coach blocks", async () => {
    const short = await detectDescriptionDrift({ context: { description: "" } as PRContext, ai: {} as never });
    expectAllTranslated(renderDriftBlock(short, fakeT), ["ℹ"]);
    expectAllTranslated(renderDriftBlock([{ level: "warning", summary: "sum-x", details: "details-x", confidence: "high" }], fakeT), ["sum-x", "details-x"]);
    const subjects = ["", "wip", "x".repeat(80), "lower case."];
    const commits = subjects.map((message, i) => ({ sha: `${i}abcdef`, message }));
    expectAllTranslated(renderCommitCoachBlock(reviewCommitMessages(commits, fakeT), fakeT), [
      ...commits.map((c) => c.sha.slice(0, 7)), ...subjects.filter(Boolean),
    ]);
    for (const title of ["", "wip", "added " + "y".repeat(90) + "."]) {
      expectAllTranslated(renderTitleCoachBlock(title, reviewPRTitle(title, fakeT), fakeT), [title, "added"].filter(Boolean));
    }
    expectAllTranslated(renderLicenseHeaderBlock(["a.ts"], "header-x", fakeT), ["header-x"]);
  });

  it("finishing-touch replies", () => {
    const base = { filesChanged: 2, failures: [{ path: "path-x", message: "reason-x" }] };
    const data = ["url-x", "reason-x", "path-x", "abcdef", "base-x", "branch-x"];
    for (const kind of ["docstrings", "tests", "simplify", "autofix"] as const) {
      expectAllTranslated(formatTouchReply(kind, { ...base, commitSha: "abcdef123" }, fakeT), data);
      expectAllTranslated(formatTouchReply(kind, { filesChanged: 0, failures: [] }, fakeT));
    }
    expectAllTranslated(formatTouchReply("tests", { ...base, stacked: { url: "url-x", base: "base-x" } as never }, fakeT), data);
    expectAllTranslated(formatTouchReply("tests", { ...base, error: "error-x", orphanBranch: "branch-x" }, fakeT), [...data, "error-x", "WARNING"]);
    expectAllTranslated(
      formatTouchReply("autofix", { filesChanged: 0, failures: [], error: fakeT("touch.autofixUnreadable") }, fakeT),
      ["WARNING"],
    );
  });

  it("scanners translate the drawn body and leave the data alone", () => {
    const added = [
      "const k = 'AKIAABCDEFGHIJKLMNOP';", "<<<<<<< head", "Object.assign({}, a)", "custom-hit",
    ];
    const files = [{ filename: "src/a.ts", patch: `@@ -0,0 +1,4 @@\n${added.map((l) => "+" + l).join("\n")}` } as FileChange];
    const config = { reviews: { anti_patterns: [{ name: "name-c", pattern: "custom-hit", message: "message-c", advice: "advice-c" }] } };
    const scan = (t?: typeof fakeT) => [
      ...runSafetyScanners(files, t),
      ...runPatternChecks(files, config, [{ name: "name-d", pattern: "custom-hit" }], t),
    ];
    const english = scan();
    const fake = scan(fakeT);
    expect(fake).toHaveLength(5);
    const data = (c: ReviewComment) => [c.title, c.fingerprint, c.aiAgentPrompt];
    expect(fake.map(data)).toEqual(english.map(data));
    fake.forEach((c, i) => {
      expect(c.body).not.toBe(english[i].body);
      expectAllTranslated(c.body.replace(AGENT_PROMPT, ""), ["name-c", "message-c", "advice-c", "name-d", ...SECRET_PATTERNS.map((p) => p.id)]);
    });
    // The review body and the calibration table draw titles too.
    const spread = fake.find((c) => c.severity === "trivial")!;
    expect(spread.displayTitle).toContain("⟦");
    const bare = { ...spread, body: "", aiAgentPrompt: undefined };
    const reviewBody = (comment: ReviewComment) => formatReviewBody(
      { summary: "", comments: [comment], approval: "COMMENT" },
      { profile: "chill", owner: "o", repo: "r", headSha: "2222222", botName: "bot-x", filesProcessed: [], filesSkippedSimilar: [], filesSkippedTrivial: [] } as never,
      fakeT,
    );
    const calibration = calibrateSeverities({ comments: [{ ...bare, path: "auth/x.ts" }], files: [], fanInByFile: { "auth/x.ts": 9 } });
    for (const out of [
      reviewBody(bare),
      reviewBody({ ...bare, severity: "major", prLevel: true, line: 0, outsideDiff: { claimedLine: 9 } }),
      renderSeverityCalibrationBlock(calibration, fakeT),
    ]) {
      expect(out).toContain(spread.displayTitle);
    }
    for (const p of SECRET_PATTERNS) expect(en(`safety.secrets.${p.id}` as never)).toBe(p.label);
  });

  it("static analysis wraps tool messages in catalog text", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "i18n-static-"));
    fs.mkdirSync(path.join(dir, "node_modules/.bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "eslint.config.js"), "");
    const output = JSON.stringify([{ filePath: "a.ts", messages: [{ line: 1, ruleId: "rule-x", message: "tool-message" }, { line: 2, ruleId: "rule-y" }] }]);
    fs.writeFileSync(path.join(dir, "node_modules/.bin/eslint"), `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 });
    const run = (t?: typeof fakeT) => runStaticAnalysis({
      files: [{ filename: "a.ts", patch: "@@ -0,0 +1,2 @@\n+a\n+b" }], checkoutDir: dir,
      config: { enabled: true, analyzers: ["eslint"] }, t,
    });
    const [english, fake] = [await run(), await run(fakeT)];
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fake).toHaveLength(2);
    const data = (c: ReviewComment) => [c.title, c.fingerprint, c.aiAgentPrompt];
    expect(fake.map(data)).toEqual(english.map(data));
    fake.forEach((c) => expectAllTranslated(c.body.replace(AGENT_PROMPT, ""), ["ESLint", "rule-x", "rule-y", "tool-message"]));
  });
});
