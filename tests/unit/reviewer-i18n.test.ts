import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// Persistence off before the reviewer's storage import chain runs.
const ORIGINAL_DB_PATH = process.env.DB_PATH;
process.env.DB_PATH = "";

vi.mock("../../src/i18n.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/i18n.js")>();
  const { fakeT, otherT } = await import("./helpers/fake-t.js");
  const fakes: Record<string, unknown> = { xx: fakeT, yy: otherT };
  return { ...actual, translatorFor: (l: unknown) => fakes[l as string] ?? actual.translatorFor(l) };
});

import { AiTimeoutError } from "../../src/ai/timeout.js";
import { expectAllTranslated } from "./helpers/fake-t.js";
import { DATA, harness, type Post } from "./helpers/reviewer-harness.js";

afterAll(() => {
  if (ORIGINAL_DB_PATH === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = ORIGINAL_DB_PATH;
});

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((c) => c()));

type Options = Parameters<typeof harness>[0] & {};
function setup(opts: Options = {}, config = "") {
  const h = harness({ yaml: { xx: `language: xx\n${config}`, yy: "language: yy\n" }, ...opts });
  cleanups.push(h.cleanup);
  let n = 0;
  return {
    ...h,
    review: (mode: "full" | "incremental" = "full", repo = "xx", pr = 1) => h.reviewer.handlePullRequest(1, "o", repo, pr, mode),
    // A fresh number each time: pause state is kept per PR and per issue.
    command: (text: string, kind: "issue" | "review_thread" = "issue") => h.reviewer.handleComment(1, "o", "xx", 100 + n++, text, 5, kind),
    issueCommand: (text: string, issue = 200 + n++) => h.reviewer.handleIssueComment(1, "o", "xx", issue, text, 5),
  };
}

// Not DiffSentry's words: the prompt for coding agents, the config `configuration` prints, ids and times.
const QUOTED = /<details>\s*<summary>[^<]*🤖[\s\S]*?<\/details>|```yaml[\s\S]*?```|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d\d-\d\d \d\d:\d\dZ|diffsentry\/simplify\/[\w-]+/g;

function expectTranslated(posts: Post[], allowed: string[] = []) {
  expect(posts.length).toBeGreaterThan(0);
  for (const p of posts) expectAllTranslated(p.body.replace(QUOTED, ""), [...DATA, ...allowed]);
}

const fail = (status: number, message = "reason-x") => () => {
  throw Object.assign(new Error(message), { status });
};
const EDITS = JSON.stringify([{ path: "src/a.ts", content: "new" }]);
const THREAD = {
  id: "T", isResolved: false, path: "src/a.ts",
  comments: { nodes: [{ databaseId: 5, body: "b", author: { login: "diffsentry", __typename: "Bot" } }] },
};

describe("a review in a repo with a language", () => {
  it("translates every post, starting with the in-progress comment and status", async () => {
    for (const mode of ["full", "incremental"] as const) {
      const h = setup();
      await h.review(mode);
      expect(h.posts[0].body).toContain(":eyes:");
      expect(h.posts[1].kind).toBe("status:DiffSentry");
      for (const kind of ["comment", "description", "dismissal", "review", "reviewThread"]) {
        expect(h.posts.map((p) => p.kind)).toContain(kind);
      }
      expectTranslated(h.posts);
    }
  });

  it("translates every verdict and the backup-provider note", async () => {
    for (const approval of ["APPROVE", "COMMENT", "REQUEST_CHANGES"]) {
      const comments = [{ path: "src/a.ts", line: 2, side: "RIGHT", body: "body-x", title: "title-x", type: "issue", severity: "critical" }];
      const h = setup(
        { ai: { review: async () => ({ summary: "review-summary-x", approval, servedBy: "backup", comments: approval === "REQUEST_CHANGES" ? comments : [] }) } },
        "reviews:\n  request_changes_workflow: true\n",
      );
      await h.review();
      // This fake writes the thread body itself; the review around it is ours.
      expectTranslated(h.posts.filter((p) => p.kind !== "reviewThread"));
    }
  });

  it("translates the comment that says why nothing was reviewed", async () => {
    const files = [
      ...Array.from({ length: 51 }, (_, i) => ({ filename: `f${i}.lock`, patch: "@@ -1 +1 @@\n+x" })),
      { filename: "gen/a.ts", patch: "@@ -1 +1 @@\n+x" },
      { filename: "b.ts", patch: "" },
    ];
    for (const mode of ["full", "incremental"] as const) {
      const h = setup({ files }, "reviews:\n  path_filters: ['!gen/**']\n");
      await h.review(mode);
      expect(h.posts.filter((p) => p.kind === "comment").at(-1)!.body.match(/<details>/g)).toHaveLength(3);
      expectTranslated(h.posts);
    }
  });

  it("translates the auto-pause notice", async () => {
    const h = setup({}, "reviews:\n  auto_review:\n    auto_pause_after_reviewed_commits: 1\n");
    await h.review("full", "xx", 50);
    const before = h.posts.length;
    await h.review("full", "xx", 50);
    expect(h.posts).toHaveLength(before + 1);
    expectTranslated(h.posts);
  });

  it("translates what the GitHub client adds when a thread can't be posted", async () => {
    const oneRejected = setup({ octokit: { graphql: (p) => (p.query.includes("addPullRequestReviewThread(") && p.line === 2 ? fail(422)() : undefined) } });
    await oneRejected.review();
    expect(oneRejected.posts.find((p) => p.kind === "review" && p.body.includes("🔎"))).toBeDefined();
    expectTranslated(oneRejected.posts);

    const degraded: string[] = [];
    const summaryOnly = setup({ octokit: { graphql: fail(500), "pulls.createReview": (p) => (p.comments ? fail(422)() : degraded.push(p.body)) } });
    await summaryOnly.review();
    expect(degraded).toHaveLength(1);
    expectTranslated([{ repo: "xx", kind: "review", body: degraded[0] }]);
  });

  it("reports a failure in the repo's language, or in English when no config was loaded", async () => {
    for (const error of [new Error("reason-x"), new AiTimeoutError("p", "o", 1)]) {
      const h = setup({ ai: { review: async () => { throw error; } } });
      await expect(h.review()).rejects.toThrow();
      expect(h.posts.at(-1)!.body).toContain(":warning:");
      expectTranslated(h.posts);
    }

    const early = setup({ octokit: { "pulls.listFiles": fail(500) } });
    await expect(early.review()).rejects.toThrow();
    expect(early.posts.map((p) => p.body)).toEqual([
      "<!-- DiffSentry Status -->\n> :warning: **DiffSentry** couldn't finish this review — reason-x. Please re-trigger with `@diffsentry review`.",
    ]);
  });

  it("does not mix languages when two reviews run at once", async () => {
    // Both reviews stop at each of these points until the other gets there too.
    const barrier = () => {
      const waiting: (() => void)[] = [];
      return () => new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length === 2) waiting.splice(0).forEach((go) => go());
      });
    };
    const [duringModelCall, beforeWalkthrough, beforeReview] = [barrier(), barrier(), barrier()];
    const h = setup({
      octokit: {
        "repos.getCommit": async () => (await beforeWalkthrough(), { files: [] }),
        "pulls.dismissReview": async () => beforeReview(),
      },
      ai: { generateWalkthrough: async () => (await duringModelCall(), { summary: "walk-x", fileDescriptions: [] }) },
    });
    await Promise.all([h.review("full", "xx"), h.review("full", "yy")]);

    const order = h.posts.map((p) => p.repo);
    expect(order.indexOf("yy")).toBeLessThan(order.lastIndexOf("xx"));
    expect(order.indexOf("xx")).toBeLessThan(order.lastIndexOf("yy"));
    const of = (repo: string) => h.posts.filter((p) => p.repo === repo);
    expect(of("xx").length).toBe(of("yy").length);
    for (const p of of("xx")) expect(p.body).not.toMatch(/[⟪⟫]/);
    for (const p of of("yy")) expect(p.body).not.toMatch(/[⟦⟧]/);
    expectTranslated(of("xx"));
    expectTranslated(of("yy").map((p) => ({ ...p, body: p.body.replace(/⟪/g, "⟦").replace(/⟫/g, "⟧") })), ["o/yy"]);
  });
});

describe("model calls that follow the repo's language", () => {
  function recordChat(opts: Options = {}, config = "") {
    const chats: { message: string; language: unknown }[] = [];
    const chat = async (_c: unknown, message: string, repoConfig?: { language?: unknown }) => {
      chats.push({ message, language: repoConfig?.language });
      return "answer-x";
    };
    return { chats, ...setup({ ...opts, ai: { chat } }, config) };
  }

  it("custom checks and drift detection", async () => {
    const h = recordChat(
      {
        octokit: {
          "pulls.get": () => ({
            title: "pr-title-x", body: "A description long enough to be compared with the diff.", labels: [],
            user: { login: "user-x", type: "User" }, base: { ref: "main", sha: "2", repo: { default_branch: "main" } },
            head: { ref: "feat/x", sha: "3333333333" },
          }),
        },
      },
      "reviews:\n  pre_merge_checks:\n    custom_checks:\n      - name: check-x\n        mode: warning\n        instructions: look\n",
    );
    await h.review();
    const languageOf = (start: string) => h.chats.filter((c) => c.message.startsWith(start)).map((c) => c.language);
    expect(languageOf('Pre-merge check "check-x"')).toEqual(["xx"]);
    expect(languageOf("Compare the PR description")).toEqual(["xx"]);
  });

  it("automatic release notes, prompt and fixed text", async () => {
    const h = recordChat({}, "release_notes:\n  auto: true\n");
    await h.reviewer.reconsiderAutoReleaseNotes(1, "o", "xx", 1);
    expect(h.chats.map((c) => c.language)).toEqual(["xx"]);
    expect(h.posts).toHaveLength(1);
    expectTranslated(h.posts, ["3333333"]);
  });
});

describe("commands in a repo with a language", () => {
  const commands = [
    "help", "pause", "resume", "resolve", "summary", "configuration", "learn", "learn note-x", "bench", "changelog",
    "release-notes", "diff 8", "diff zz", "rewrite", "why?", "tldr", "tour", "ship", "rubber-duck", "timeline", "eli5",
    "5why", "5why focus-x", "generate docstrings", "generate tests", "simplify", "autofix",
  ];
  // `summary` rewrites the description too; `configuration` lists setting values.
  const data = ["anthropic", "xx", "zz", "APPROVED", "CHANGES_REQUESTED", "COMMENTED", "success", "bot"];

  it.each(commands)("@bot %s: translated replies from a single config read", async (command) => {
    const h = setup();
    await h.command(`@diffsentry ${command}`);
    expectTranslated(h.posts, data);
    expect(h.configLoads).toHaveLength(1);
  });

  it("acknowledges a review, then reviews", async () => {
    for (const command of ["review", "full review"]) {
      const h = setup();
      await h.command(`@diffsentry ${command}`);
      expect(h.posts[0].body).toContain("✅");
      expect(h.posts.length).toBeGreaterThan(5);
      expectTranslated(h.posts);
    }
  });

  it("unknown commands and errors", async () => {
    const h = setup({ octokit: { "pulls.listFiles": fail(404) } });
    await h.command("/diffsentry nope");
    await h.command("@diffsentry tldr");
    await h.command("@diffsentry diff 8");
    expect(h.posts).toHaveLength(3);
    expectTranslated(h.posts, ["nope", "help"]);
  });

  it("replies in a review thread", async () => {
    for (const refused of [false, true]) {
      const h = setup({
        verdict: "YES", reviewThreads: [THREAD],
        octokit: { graphql: (p) => (refused && p.query.includes("resolveReviewThread") ? fail(403)() : undefined) },
      });
      await h.command("@diffsentry why?", "review_thread");
      expect(h.posts).toHaveLength(1);
      expect(h.configLoads).toHaveLength(1);
      expectTranslated(h.posts);
    }
    const learnt = setup({ ai: { complete: async () => JSON.stringify({ content: "note-x", path: "src/**" }) } });
    await learnt.command("@diffsentry learn note-x", "review_thread");
    expectTranslated(learnt.posts, ["src/**", "/dashboard/repo/o/xx#learnings"]);
  });

  it("rewriting the title and description", async () => {
    const answer = (text: string) => ({ chat: async () => text });
    const good = JSON.stringify({ title: "title-x", body: "body-x" });
    for (const opts of [
      { ai: answer(good) }, { ai: answer("{}") }, { ai: answer(good), octokit: { "pulls.update": fail(422) } },
      { ai: answer(good), octokit: { "pulls.update": () => { throw {}; } } },
    ]) {
      const h = setup(opts);
      await h.command("@diffsentry rewrite");
      expectTranslated(h.posts.filter((p) => p.kind === "comment"));
    }
  });

  it("the ship check's owner blocker and the timeline of a merged PR", async () => {
    const h = setup({
      octokit: {
        "repos.getContent": (p) => {
          const text = p.path === ".diffsentry.yaml" ? "language: xx" : "* @owner-x";
          return { type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") };
        },
        "pulls.get": () => ({
          title: "pr-title-x", created_at: "2026-01-01T00:00:00Z", merged_at: "2026-01-02T00:00:00Z", labels: [],
          base: { ref: "main", sha: "1", repo: { default_branch: "main" } }, head: { ref: "feat/x", sha: "2" },
        }),
      },
    });
    await h.command("@diffsentry ship");
    await h.command("@diffsentry timeline");
    expect(h.posts[0].body).toContain("@owner-x");
    expectTranslated(h.posts, data);
  });

  it("finishing touches: the receipt, the stacked PR and every way delivery fails", async () => {
    const ai = { chat: async () => EDITS };
    for (const kind of ["generate docstrings", "generate tests", "simplify", "autofix"]) {
      const h = setup({ ai });
      await h.command(`@diffsentry ${kind}`);
      await h.command(`@diffsentry ${kind} --stacked`);
      expect(h.posts.map((p) => p.kind)).toEqual(["comment", "comment", "comment", "stackedPr", "comment"]);
      expectTranslated(h.posts, ["url-x", "cafebab"]);
    }
    for (const method of ["git.getRef", "git.createRef", "repos.createOrUpdateFileContents", "pulls.create"]) {
      const h = setup({ ai, octokit: { [method]: fail(403) } });
      await h.command("@diffsentry simplify --stacked");
      await h.command("@diffsentry simplify --branch");
      expect(h.posts[1].body).toContain("[!WARNING]");
      expectTranslated(h.posts, ["HTTP 403", "cafebab"]);
    }
    const unread = setup({ octokit: { "pulls.listReviewComments": fail(500) } });
    await unread.command("@diffsentry autofix");
    expectTranslated(unread.posts);
  });
});

describe("the config read never gets in a command's way", () => {
  it("is skipped when the comment holds no command", async () => {
    const h = setup();
    await h.command("just talking");
    await h.issueCommand("just talking");
    expect(h.configLoads).toEqual([]);
    expect(h.posts).toEqual([]);
  });

  it("falls back to English when it fails", async () => {
    const h = setup({ octokit: { "repos.getContent": fail(500) } });
    await h.command("@diffsentry resume");
    await h.issueCommand("@diffsentry resume");
    expect(h.posts[0].body).toContain("> ## Reviews resumed");
    expect(h.posts[1].body).toContain("> ## DiffSentry resumed");
  });

  it("still replies in English when GitHub refuses the client for the read", async () => {
    const h = setup();
    const { github } = h.reviewer as unknown as { github: { getInstallationOctokit: () => Promise<unknown> } };
    // Only the first call fails; the reply gets a working client.
    vi.spyOn(github, "getInstallationOctokit").mockRejectedValueOnce(new Error("reason-x"));
    await h.command("@diffsentry help");
    expect(h.configLoads).toEqual([]);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].body).toContain("## DiffSentry Commands");
  });

  it("pauses before the read finishes", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const h = setup({ octokit: { "repos.getContent": async () => { await held; return {}; } } });
    const pausing = h.reviewer.handleComment(1, "o", "xx", 77, "@diffsentry pause", 5);
    expect(h.reviewer.isPaused("o", "xx", 77)).toBe(true);
    release();
    await pausing;
    expect(h.posts).toHaveLength(1);
  });
});

describe("issues in a repo with a language", () => {
  it("translates the automatic summary and the request for more detail", async () => {
    for (const issueBody of [undefined, "short"]) {
      const h = setup({ issueBody });
      await h.reviewer.handleIssueOpened(1, "o", "xx", 3);
      expect(h.posts).toHaveLength(1);
      expectTranslated(h.posts);
    }
  });

  it.each(["help", "pause", "resume", "summary", "configuration", "learn", "learn note-x", "plan", "plan focus-x", ""])(
    "@bot %s: translated replies from a single config read",
    async (command) => {
      const h = setup();
      await h.issueCommand(`@diffsentry ${command}`);
      expectTranslated(h.posts, ["anthropic", "xx"]);
      expect(h.configLoads).toHaveLength(1);
    },
  );

  it("translates the paused notice, unknown commands and errors", async () => {
    const h = setup({ ai: { chatIssue: async () => { throw new Error("boom"); } } });
    await h.issueCommand("@diffsentry pause", 90);
    await h.issueCommand("@diffsentry summary", 90);
    await h.issueCommand("/diffsentry nope");
    await h.issueCommand("@diffsentry why?");
    expect(h.posts).toHaveLength(4);
    expectTranslated(h.posts, ["nope", "help"]);
  });
});

describe("the review status outside a review", () => {
  it("is translated when the threads were resolved by hand", async () => {
    const h = setup({
      reviewThreads: [{ ...THREAD, isResolved: true }],
      octokit: { "repos.getCombinedStatusForRef": () => ({ statuses: [{ context: "DiffSentry", state: "failure" }] }) },
    });
    await h.reviewer.syncReviewCommitStatus(1, "o", "xx", 1);
    expect(h.posts.map((p) => p.kind)).toEqual(["status:DiffSentry"]);
    expectTranslated(h.posts);
  });
});
