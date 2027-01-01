import type { TFunction } from "i18next";
import type { ImpactReport } from "../api/types";
import type { TKey } from "../i18n";

const LABELS = {
  severity: {
    critical: "severity.critical",
    major: "severity.major",
    minor: "severity.minor",
    nit: "severity.nit",
    trivial: "severity.trivial",
  },
  source: { ai: "source.ai", safety: "source.safety", builtin: "source.builtin", custom: "source.custom" },
  prState: { open: "prState.open", closed: "prState.closed", merged: "prState.merged" },
  reviewMode: { full: "reviewMode.full", incremental: "reviewMode.incremental" },
  ruleType: {
    issue: "ruleType.issue",
    suggestion: "ruleType.suggestion",
    nitpick: "ruleType.nitpick",
    documentation: "ruleType.documentation",
    security: "ruleType.security",
  },
  channelType: {
    slack: "channelType.slack",
    discord: "channelType.discord",
    webhook: "channelType.webhook",
    email: "channelType.email",
  },
  deliveryStatus: { ok: "deliveryStatus.ok", error: "deliveryStatus.error" },
} satisfies Record<string, Record<string, TKey>>;

/** The label for an API value; values we don't know are shown as they are. */
export function valueLabel(t: TFunction, kind: keyof typeof LABELS, value: string): string {
  const key = (LABELS[kind] as Record<string, TKey>)[value];
  return key ? t(key) : value;
}

/** The report's date range: "rangeLabel" stands alone, "rangeInline" goes inside a sentence. */
export function impactRangeLabel(t: TFunction, range: ImpactReport["range"], form: "rangeLabel" | "rangeInline"): string {
  const { days, label } = range;
  if (label === "All time") return t(`impact.${form}.all`);
  if (label === "Last 12 months") return t(`impact.${form}.year`);
  if (days != null && label === `Last ${days} days`) return t(`impact.${form}.days`, { count: days });
  return form === "rangeInline" ? label.toLowerCase() : label; // a range we don't know
}
