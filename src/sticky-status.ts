import type { RiskAssessment } from "./insights.js";
import { en, type Translator } from "./i18n.js";

export const STICKY_MARKER = "<!-- DiffSentry Sticky Status -->";

/**
 * Single live-updated status comment that captures the bot's current
 * understanding of the PR. Posted/upserted on every review pass so the
 * latest snapshot is always near the top of the timeline.
 */
export function renderStickyStatus(opts: {
  /**
   * The verdict for the PR as it stands, not the one the last pass reached on
   * its own — see `resolveDisplayVerdict`, which is what callers pass through.
   */
  reviewState: "APPROVE" | "COMMENT" | "REQUEST_CHANGES" | "PENDING";
  /** Why that differs from the last pass's own verdict, when it does. */
  verdictReason?: string;
  risk?: RiskAssessment;
  unresolvedThreads: number;
  /** Subset of `unresolvedThreads` that gates the commit status. */
  blockingThreads?: number;
  failingChecks: number;
  pendingChecks: number;
  filesProcessed: number;
  filesSkipped: number;
  lastReviewedAt: string;
  lastReviewedSha: string;
  owner: string;
  repo: string;
  botName: string;
  riskHistory?: number[];
  t?: Translator;
}): string {
  const t = opts.t ?? en;
  const verdict =
    opts.reviewState === "REQUEST_CHANGES"
      ? t("sticky.changesRequested")
      : opts.reviewState === "APPROVE"
      ? t("sticky.approved")
      : opts.reviewState === "COMMENT"
      ? t("sticky.commentsOnly")
      : t("sticky.pending");

  const lines: string[] = [];
  lines.push(STICKY_MARKER);
  lines.push("");
  const headLink = `[\`${opts.lastReviewedSha.slice(0, 7)}\`](https://github.com/${opts.owner}/${opts.repo}/commit/${opts.lastReviewedSha})`;
  lines.push(t("sticky.heading", { commit: headLink }));
  lines.push("");
  lines.push(verdict);
  if (opts.verdictReason) {
    lines.push("");
    lines.push(t("sticky.reason", { reason: opts.verdictReason }));
  }
  lines.push("");
  lines.push(`| | |`);
  lines.push(`|---|---|`);
  if (opts.risk) {
    lines.push(
      t("sticky.risk", {
        score: opts.risk.score,
        level: t(`risk.levels.${opts.risk.level}`),
        sparkline: sparkline(opts.riskHistory ?? [opts.risk.score]),
      }),
    );
  }
  lines.push(
    opts.blockingThreads
      ? t("sticky.unresolvedBlocking", { count: opts.unresolvedThreads, blocking: opts.blockingThreads })
      : t("sticky.unresolved", { count: opts.unresolvedThreads }),
  );
  lines.push(t("sticky.failing", { count: opts.failingChecks }));
  lines.push(t("sticky.pendingChecks", { count: opts.pendingChecks }));
  lines.push(
    opts.filesSkipped
      ? t("sticky.reviewedSkipped", { count: opts.filesProcessed, skipped: opts.filesSkipped })
      : t("sticky.reviewed", { count: opts.filesProcessed }),
  );
  lines.push(t("sticky.updated", { time: opts.lastReviewedAt }));
  lines.push("");
  lines.push(t("sticky.footer", { botName: opts.botName }));

  return lines.join("\n");
}

/**
 * Render an N-point unicode block sparkline. Empty input returns ''.
 */
export function sparkline(values: number[]): string {
  if (values.length === 0) return "";
  const blocks = "▁▂▃▄▅▆▇█";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  return values
    .slice(-20)
    .map((v) => blocks[Math.min(blocks.length - 1, Math.floor(((v - min) / span) * (blocks.length - 1)))])
    .join("");
}
