import Anthropic from "@anthropic-ai/sdk";
import { AIProvider, PRContext, ReviewResult, WalkthroughResult, RepoConfig, Learning, IssueContext } from "../types.js";
import { buildReviewPrompt, buildWalkthroughPrompt, buildChatPrompt, buildIssueChatPrompt } from "./prompt.js";
import { parseReviewResponse, parseWalkthroughResponse } from "./parse.js";
import { translatorFor } from "../i18n.js";
import { recordAiUsage } from "./cost.js";
import { withAiTimeout, DEFAULT_AI_REQUEST_TIMEOUT_MS } from "./timeout.js";
import { logger } from "../logger.js";

export class AnthropicProvider implements AIProvider {
  private client: Anthropic;
  private model: string;
  private timeoutMs: number;

  constructor(apiKey: string, model: string, baseURL?: string, timeoutMs: number = DEFAULT_AI_REQUEST_TIMEOUT_MS) {
    this.client = new Anthropic({ apiKey, ...(baseURL && { baseURL }) });
    this.model = model;
    this.timeoutMs = timeoutMs;
  }

  /** One model call, bounded by the configured deadline. On timeout this rejects
   *  with AiTimeoutError *before* `track()` runs, so no cost is recorded. */
  private create(
    operation: string,
    body: Anthropic.MessageCreateParamsNonStreaming,
  ): Promise<Anthropic.Message> {
    return withAiTimeout(
      { provider: "anthropic", operation, timeoutMs: this.timeoutMs },
      (signal) => this.client.messages.create(body, { signal }),
    );
  }

  /** Record token usage + cost for one call (best-effort, never throws). */
  private track(usage: { input_tokens?: number; output_tokens?: number } | undefined, kind: string): void {
    recordAiUsage({
      provider: "anthropic",
      model: this.model,
      inputTokens: usage?.input_tokens,
      outputTokens: usage?.output_tokens,
      fallbackKind: kind,
    });
  }

  async review(context: PRContext, repoConfig?: RepoConfig, learnings?: Learning[]): Promise<ReviewResult> {
    const { system, user } = buildReviewPrompt(context, repoConfig, learnings);
    const log = logger.child({ provider: "anthropic", model: this.model });

    log.info("Sending review request to Anthropic");

    const response = await this.create("review", {
      model: this.model,
      max_tokens: 4096,
      system,
      messages: [{ role: "user", content: user }],
    });

    const text =
      response.content[0].type === "text" ? response.content[0].text : "";

    log.info(
      {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
      "Anthropic review response received"
    );
    this.track(response.usage, "review");

    return parseReviewResponse(text, context, learnings, translatorFor(repoConfig?.language));
  }

  async generateWalkthrough(context: PRContext, repoConfig?: RepoConfig): Promise<WalkthroughResult> {
    const { system, user } = buildWalkthroughPrompt(context, repoConfig);
    const log = logger.child({ provider: "anthropic", model: this.model });

    log.info("Sending walkthrough request to Anthropic");

    const response = await this.create("walkthrough", {
      model: this.model,
      max_tokens: 4096,
      system,
      messages: [{ role: "user", content: user }],
    });

    const text =
      response.content[0].type === "text" ? response.content[0].text : "";

    log.info(
      {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
      "Anthropic walkthrough response received"
    );
    this.track(response.usage, "walkthrough");

    return parseWalkthroughResponse(text, translatorFor(repoConfig?.language));
  }

  async chat(context: PRContext, userMessage: string, repoConfig?: RepoConfig): Promise<string> {
    const { system, user } = buildChatPrompt(context, userMessage, repoConfig);
    const log = logger.child({ provider: "anthropic", model: this.model });

    log.info("Sending chat request to Anthropic");

    const response = await this.create("chat", {
      model: this.model,
      max_tokens: 2048,
      system,
      messages: [{ role: "user", content: user }],
    });

    const text =
      response.content[0].type === "text" ? response.content[0].text : "";

    log.info(
      {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
      "Anthropic chat response received"
    );
    this.track(response.usage, "chat");

    return text;
  }

  async complete(system: string, user: string, opts?: { maxTokens?: number; json?: boolean }): Promise<string> {
    const response = await this.create("complete", {
      model: this.model,
      max_tokens: opts?.maxTokens ?? 512,
      system,
      messages: [{ role: "user", content: user }],
    });
    this.track(response.usage, "complete");
    return response.content[0]?.type === "text" ? response.content[0].text : "";
  }

  async chatIssue(context: IssueContext, userMessage: string, repoConfig?: RepoConfig): Promise<string> {
    const { system, user } = buildIssueChatPrompt(context, userMessage, repoConfig);
    const log = logger.child({ provider: "anthropic", model: this.model, surface: "issue" });

    log.info("Sending issue chat request to Anthropic");

    const response = await this.create("issue_chat", {
      model: this.model,
      max_tokens: 2048,
      system,
      messages: [{ role: "user", content: user }],
    });

    const text =
      response.content[0].type === "text" ? response.content[0].text : "";

    log.info(
      {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
      "Anthropic issue chat response received"
    );
    this.track(response.usage, "issue_chat");

    return text;
  }
}
