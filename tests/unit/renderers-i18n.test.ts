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
import { renderDepBlock } from "../../src/dep-scanner.js";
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
import { formatIssuesForWalkthrough } from "../../src/issues.js";
import { formatReviewBody } from "../../src/review-body.js";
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
    const data = ["sum", "modified", "desc", "diagram", "@bob", "verse"];
    expectAllTranslated(formatWalkthrough(result, config, fakeT), data);
    expectAllTranslated(
      formatWalkthrough({ summary: "sum", fileDescriptions: [], cohorts: [{ label: "cohort", files: ["a"], summary: "desc", theme: "theme" }] }, {}, fakeT),
      ["sum", "cohort", "desc", "theme"],
    );
    expectAllTranslated(formatPRSummary(result, fakeT), ["sum", "desc"]);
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
