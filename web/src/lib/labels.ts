import type { TFunction } from "i18next";
import type { TKey } from "../i18n";

const LABELS = {
  severity: { critical: "severity.critical", major: "severity.major", minor: "severity.minor", nit: "severity.nit" },
  source: { ai: "source.ai", safety: "source.safety", builtin: "source.builtin", custom: "source.custom" },
  prState: { open: "prState.open", closed: "prState.closed", merged: "prState.merged" },
  reviewMode: { full: "reviewMode.full", incremental: "reviewMode.incremental" },
} satisfies Record<string, Record<string, TKey>>;

/** The label for an API value; values we don't know are shown as they are. */
export function valueLabel(t: TFunction, kind: keyof typeof LABELS, value: string): string {
  const key = (LABELS[kind] as Record<string, TKey>)[value];
  return key ? t(key) : value;
}
