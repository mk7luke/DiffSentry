import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseReviewResponse } from "../../../src/ai/parse.js";
import { translatorFor } from "../../../src/i18n.js";
import { REVIEW_BODY_MARKER } from "../../../src/review-body.js";
import { Reviewer } from "../../../src/reviewer.js";
import type { Config, PRContext, RepoConfig } from "../../../src/types.js";

/** Something a person reads on GitHub: a comment, review, thread, status or description. */
export interface Post {
  repo: string;
  kind: string;
  body: string;
}

const b64 = (s: string) => Buffer.from(s).toString("base64");
const apiError = (status: number, message: string) => Object.assign(new Error(message), { status });

const FINDINGS = {
  summary: "review-summary-x",
  approval: "COMMENT",
  comments: [
    { path: "src/a.ts", line: 2, title: "title-x", body: "body-x", type: "issue", severity: "major", confidence: "high" },
    { path: "src/a.ts", line: 3, title: "title-y", body: "body-y", type: "nitpick", severity: "trivial", confidence: "high" },
  ],
};

/** Names that come from GitHub, the model or the config, so they stay as they are in any language. */
export const DATA = [
  "review-summary-x", "title-x", "body-x", "title-y", "body-y", "walk-x", "desc-x", "answer-x", "related-x",
  "user-x", "owner-x", "subject-x", "pr-title-x", "comment-x", "reason-x", "status-x", "status-desc-x", "focus-x",
  "note-x", "diffsentry", "o/xx", "src/a.ts", "feat/x", ".diffsentry.yaml", "CHILL", "ℹ", "NOTE", "WARNING", "IMPORTANT", "CAUTION",
];

/**
 * A Reviewer over the real GitHub client, with only Octokit and the model faked, so `posts`
 * holds exactly what would reach GitHub. `yaml` maps a repo name to its `.diffsentry.yaml`.
 */
export function harness(opts: {
  yaml?: Record<string, string>;
  files?: { filename: string; patch?: string }[];
  issueBody?: string;
  reviewThreads?: unknown[];
  /** Answer for the thread judge. */
  verdict?: string;
  ai?: Record<string, unknown>;
  /** Replaces single Octokit methods, keyed like `pulls.create`. */
  octokit?: Record<string, (params: any) => unknown>;
} = {}) {
  const posts: Post[] = [];
  const calls: string[] = [];
  const configLoads: string[] = [];
  const post = (repo: string, kind: string, body: string | undefined) => {
    calls.push(`${repo}:${kind}`);
    if (body !== undefined) posts.push({ repo, kind, body });
  };
  const files = (opts.files ?? [{ filename: "src/a.ts", patch: "@@ -1,1 +1,3 @@\n one\n+two\n+three" }])
    .map((f) => ({ status: "modified", additions: 2, deletions: 0, ...f }));
  const user = { login: "user-x", type: "User" };
  const at = "2026-01-02T03:04:05Z";

  const methods: Record<string, (p: any) => unknown> = {
    "repos.getContent": (p) => {
      if (p.path !== ".diffsentry.yaml") {
        if (p.path === "src/a.ts") return { type: "file", sha: "s", encoding: "base64", content: b64("old") };
        throw apiError(404, "Not Found");
      }
      configLoads.push(p.repo);
      const yaml = opts.yaml?.[p.repo];
      if (yaml === undefined) throw apiError(404, "Not Found");
      return { type: "file", content: b64(yaml) };
    },
    "repos.get": () => ({ default_branch: "main" }),
    "repos.getCommit": () => ({ files: [] }),
    "repos.getCombinedStatusForRef": () => ({
      statuses: [{ context: "status-x", state: "success", description: "status-desc-x", updated_at: at }],
    }),
    "repos.createCommitStatus": (p) => post(p.repo, `status:${p.context}`, p.description),
    "repos.createOrUpdateFileContents": () => ({ commit: { sha: "cafebabe0000" } }),
    "git.getRef": () => ({ object: { sha: "1111111111" } }),
    "git.createRef": () => ({}),
    "git.getTree": () => ({ tree: [] }),
    "checks.listForRef": () => [],
    "users.getByUsername": () => ({ type: "User" }),
    "issues.get": () => ({
      title: "issue-title-x", body: opts.issueBody ?? "A long enough issue body to summarise.", state: "open",
      labels: [], user, html_url: "url-x",
    }),
    "issues.listComments": () => [{ id: 9, user, body: "comment-x", created_at: at }],
    "issues.createComment": (p) => {
      post(p.repo, "comment", p.body);
      return { id: posts.length };
    },
    "issues.updateComment": (p) => post(p.repo, "comment", p.body),
    "pulls.get": () => ({
      title: "pr-title-x", body: "", created_at: at, closed_at: at, draft: false, labels: [], user,
      base: { ref: "main", sha: "2222222", repo: { default_branch: "main" } },
      head: { ref: "feat/x", sha: "3333333333" },
    }),
    "pulls.list": (p) => (p.state === "open" ? [{ number: 8, title: "related-x", html_url: "url-x", state: "open" }] : []),
    "pulls.listFiles": () => files,
    "pulls.listCommits": () => [{ sha: "4444444444", commit: { message: "subject-x", author: { name: "user-x", date: at } } }],
    "pulls.listReviews": () => [
      { id: 1, user, state: "APPROVED", submitted_at: at, body: "" },
      { id: 2, user: { login: "diffsentry[bot]", type: "Bot" }, state: "CHANGES_REQUESTED", submitted_at: at, body: REVIEW_BODY_MARKER },
      { id: 3, user: { login: "diffsentry[bot]", type: "Bot" }, state: "COMMENTED", submitted_at: at, body: REVIEW_BODY_MARKER },
    ],
    "pulls.listReviewComments": () => [{ user, path: "src/a.ts", line: 2, body: "comment-x", created_at: at }],
    "pulls.getReviewComment": () => ({
      user: { login: "diffsentry[bot]", type: "Bot" }, body: "body-x", path: "src/a.ts", line: 2,
    }),
    "pulls.createReplyForReviewComment": (p) => post(p.repo, "threadReply", p.body),
    "pulls.createReviewComment": (p) => post(p.repo, "reviewThread", p.body),
    "pulls.createReview": (p) => {
      post(p.repo, "review", p.body);
      for (const c of p.comments ?? []) post(p.repo, "reviewThread", c.body);
    },
    "pulls.dismissReview": (p) => post(p.repo, "dismissal", p.message),
    "pulls.updateReview": (p) => post(p.repo, "review", p.body),
    "pulls.update": (p) => post(p.repo, "description", p.body),
    "pulls.create": (p) => {
      post(p.repo, "stackedPr", p.body);
      return { number: 77, html_url: "url-x" };
    },
    graphql: () => undefined,
    ...opts.octokit,
  };

  const octokit: any = {
    graphql: async (query: string, v: any) => {
      await methods.graphql({ query, ...v });
      if (query.includes("states:[PENDING]")) return { repository: { pullRequest: { id: v.repo, reviews: { nodes: [] } } } };
      if (query.includes("addPullRequestReviewThread(")) return post(v.review, "reviewThread", v.body);
      if (query.includes("submitPullRequestReview(")) return post(v.review, "review", v.body);
      if (query.includes("addPullRequestReview(")) return { addPullRequestReview: { pullRequestReview: { id: v.pr } } };
      if (query.includes("reviewThreads(")) {
        const block = { pageInfo: { hasNextPage: false }, nodes: opts.reviewThreads ?? [] };
        return { repository: { pullRequest: { reviewThreads: block } } };
      }
      return {};
    },
    paginate: async (fn: (p: any) => Promise<any>, params: any, map?: (r: any, done: () => void) => any) => {
      const response = await fn(params);
      return map ? map(response, () => {}) : response.data;
    },
  };
  for (const name of Object.keys(methods).filter((n) => n.includes("."))) {
    const [area, method] = name.split(".");
    (octokit[area] ??= {})[method] = async (p: any) => ({ data: await methods[name](p) });
  }

  const learningsDir = fs.mkdtempSync(path.join(os.tmpdir(), "diffsentry-i18n-"));
  const reviewer = new Reviewer({
    botName: "diffsentry", aiProvider: "anthropic", anthropicApiKey: "k", anthropicModel: "m", openaiModel: "",
    localAiModel: "", maxFilesPerReview: 50, ignoredPatterns: ["*.lock"], learningsDir,
    aiRequestTimeoutMs: 1000, primaryAiTimeoutMs: 1000, slashCommands: true, bareSlashCommands: true,
  } as unknown as Config);
  const internals = reviewer as unknown as { github: { getInstallationOctokit: unknown }; ai: unknown };
  internals.github.getInstallationOctokit = async () => octokit;
  internals.ai = {
    review: async (context: PRContext, config?: RepoConfig) =>
      parseReviewResponse(JSON.stringify(FINDINGS), context, undefined, translatorFor(config?.language)),
    generateWalkthrough: async () => ({ summary: "walk-x", fileDescriptions: [] }),
    chat: async (_c: PRContext, message: string) =>
      message.startsWith("You are judging") ? (opts.verdict ?? "NO") : "answer-x",
    chatIssue: async () => "answer-x",
    // Read by the finding verifier (which keeps findings it can't parse) and the learning synthesis.
    complete: async () => "note-x",
    ...opts.ai,
  };

  return { reviewer, posts, calls, configLoads, cleanup: () => fs.rmSync(learningsDir, { recursive: true, force: true }) };
}
