import { afterAll, describe, expect, it } from "vitest";

// Persistence off before the reviewer's storage import chain runs.
const ORIGINAL_DB_PATH = process.env.DB_PATH;
process.env.DB_PATH = "";

import { buildChatPrompt, buildIssueChatPrompt, buildWalkthroughPrompt } from "../../src/ai/prompt.js";
import { AnthropicProvider } from "../../src/ai/anthropic.js";
import { OpenAIProvider } from "../../src/ai/openai.js";
import { OpenAICompatibleProvider } from "../../src/ai/openai-compatible.js";
import { detectDescriptionDrift } from "../../src/drift.js";
import { simplifyCode } from "../../src/finishing-touches.js";
import { languageInstruction } from "../../src/i18n.js";
import { Reviewer } from "../../src/reviewer.js";
import type { AIProvider, Config, IssueContext, PRContext, RepoConfig } from "../../src/types.js";

afterAll(() => {
  if (ORIGINAL_DB_PATH === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = ORIGINAL_DB_PATH;
});

const SPANISH: RepoConfig = { language: "Spanish" };
const INSTRUCTION = languageInstruction("Spanish");

const pr: PRContext = {
  owner: "o", repo: "r", pullNumber: 1, title: "t",
  description: "A description long enough to be drift-checked against the diff.",
  baseBranch: "main", headBranch: "feat", headSha: "deadbee", defaultBranch: "main",
  files: [{ filename: "a.ts", status: "modified", patch: "@@ -1 +1 @@\n+x", additions: 1, deletions: 0 }],
};

const issue: IssueContext = {
  owner: "o", repo: "r", issueNumber: 1, title: "t", body: "b", state: "open", labels: [], url: "u", comments: [],
};

describe("prompt builders honour `language`", () => {
  const builders = {
    chat: (c?: RepoConfig) => buildChatPrompt(pr, "why?", c),
    issueChat: (c?: RepoConfig) => buildIssueChatPrompt(issue, "why?", c),
    walkthrough: (c?: RepoConfig) => buildWalkthroughPrompt(pr, c),
  };

  for (const [name, build] of Object.entries(builders)) {
    it(`${name}: adds the instruction only when a language is set`, () => {
      const { system, user } = build(SPANISH);
      expect(system + user).toContain(INSTRUCTION);
      expect(build({})).toEqual(build(undefined));
      expect(build({ language: "  " })).toEqual(build(undefined));
      const plain = build(undefined);
      expect(plain.system + plain.user).not.toContain("Write all prose in");
    });
  }
});

describe("providers forward the repo config to the chat prompt", () => {
  const providers = {
    anthropic: [new AnthropicProvider("k", "m"), { content: [{ type: "text", text: "ok" }], usage: {} }],
    openai: [new OpenAIProvider("k", "gpt-4o"), { choices: [{ message: { content: "ok" } }] }],
    "openai-compatible": [
      new OpenAICompatibleProvider({ baseURL: "http://127.0.0.1:1/v1", model: "m" }),
      { choices: [{ message: { content: "ok" } }] },
    ],
  } as const;

  for (const [name, [provider, response]] of Object.entries(providers)) {
    it(name, async () => {
      let sent = "";
      (provider as unknown as { create: unknown }).create = async (_op: string, body: unknown) => {
        sent = JSON.stringify(body);
        return response;
      };
      await (provider as AIProvider).chat(pr, "why?", SPANISH);
      expect(sent).toContain("Write all prose in Spanish.");
    });
  }
});

/** Records the config each `chat()` call was handed. */
function recordingAI(reply: (message: string) => string) {
  const calls: { message: string; config: RepoConfig | undefined }[] = [];
  const ai = {
    chat: async (_c: PRContext, message: string, config?: RepoConfig) => {
      calls.push({ message, config });
      return reply(message);
    },
  } as unknown as AIProvider;
  return { ai, calls };
}

describe("which model calls get the language", () => {
  it("drift passes the repo config", async () => {
    const { ai, calls } = recordingAI(() => "[]");
    await detectDescriptionDrift({ ai, context: pr, repoConfig: SPANISH });
    expect(calls[0].config).toBe(SPANISH);
  });

  it("finishing touches pass none: the reply is code", async () => {
    const { ai, calls } = recordingAI(() => "[]");
    const octokit = {
      repos: { getContent: async () => ({ data: { type: "file", content: Buffer.from("x").toString("base64") } }) },
    };
    await simplifyCode(octokit as never, pr, ai, SPANISH);
    expect(calls).toHaveLength(1);
    expect(calls[0].config).toBeUndefined();
  });

  it("the chat reply gets the repo config and the YES/NO judge does not", async () => {
    const { ai, calls } = recordingAI((m) => (m.startsWith("You are judging") ? "NO" : "Claro."));
    const reviewer = new Reviewer({
      botName: "diffsentry", aiProvider: "anthropic", anthropicApiKey: "k", anthropicModel: "m",
      learningsDir: "/tmp/diffsentry-test-learnings", aiRequestTimeoutMs: 1000, primaryAiTimeoutMs: 1000,
    } as unknown as Config);
    const github = {
      getPRContext: async () => pr,
      getInstallationOctokit: async () => ({
        repos: {
          getContent: async () => ({
            data: { type: "file", content: Buffer.from("language: Spanish\n").toString("base64") },
          }),
        },
      }),
      findThreadByCommentId: async () => ({ threadId: "t1", isResolved: false, originalBody: "Fix this." }),
      replyToComment: async () => {},
    };
    Object.assign(reviewer as unknown as object, { github, ai });

    await reviewer.handleComment(1, "o", "r", 1, "@diffsentry is this really a bug?", 5, "review_thread");

    expect(calls).toHaveLength(2);
    expect(calls[0].config?.language).toBe("Spanish");
    expect(calls[1].message).toContain("You are judging");
    expect(calls[1].config).toBeUndefined();
  });
});
