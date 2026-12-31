// Pure formatting helpers — ported from the primitive helpers in
// src/dashboard/layout.ts so the SPA renders identical labels and series.

import type { DailyActivityRow } from "../api/types";
import { currentLocale } from "./locale";

export interface DayBin {
  day: string; // YYYY-MM-DD
  reviews: number;
  critical: number;
  major: number;
  minor: number;
  nit: number;
}

/** The UTC day of a timestamp: YYYY-MM-DD in English, the usual medium form in other languages. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const locale = currentLocale();
  if (locale === "en") return date.toISOString().slice(0, 10);
  return date.toLocaleDateString(locale, { dateStyle: "medium", timeZone: "UTC" });
}

/** MM-DD for chart axes; the usual month and day form in other languages. */
export function formatMonthDay(iso: string): string {
  const locale = currentLocale();
  if (locale === "en") return iso.slice(5, 10);
  return new Date(iso).toLocaleDateString(locale, { month: "2-digit", day: "2-digit", timeZone: "UTC" });
}

/** Relative "3h ago" style timestamps; falls back to a date past 30 days. */
export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diff = Date.now() - ts;
  const locale = currentLocale();
  // Not Intl for English: older browsers say "3 min. ago".
  const ago = (n: number, unit: "minute" | "hour" | "day") =>
    locale === "en" ? `${n}${unit[0]} ago` : new Intl.RelativeTimeFormat(locale, { style: "narrow" }).format(-n, unit);
  const min = Math.round(diff / 60_000);
  if (min < 1) {
    return locale === "en" ? "just now" : new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "second");
  }
  if (min < 60) return ago(min, "minute");
  const hr = Math.round(min / 60);
  if (hr < 24) return ago(hr, "hour");
  const day = Math.round(hr / 24);
  if (day < 30) return ago(day, "day");
  return formatDate(iso);
}

/**
 * Build an empty N-day series ending on `endDate` (default: today), then merge
 * the real bins into it. Pass a server-supplied end date to keep the series
 * tied to the backend's time axis rather than the browser clock.
 */
export function buildDaySeries(bins: DayBin[], days: number, endDate?: Date): DayBin[] {
  const byDay = new Map(bins.map((b) => [b.day, b]));
  const out: DayBin[] = [];
  const now = endDate ?? new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - i);
    const key = d.toISOString().slice(0, 10);
    out.push(byDay.get(key) ?? { day: key, reviews: 0, critical: 0, major: 0, minor: 0, nit: 0 });
  }
  return out;
}

/** DailyActivityRow[] → DayBin[] (drops owner/repo). */
export function toDayBins(rows: DailyActivityRow[]): DayBin[] {
  return rows.map((r) => ({
    day: r.day,
    reviews: r.reviews,
    critical: r.critical,
    major: r.major,
    minor: r.minor,
    nit: r.nit,
  }));
}

/** Group activity rows by "owner/repo". */
export function groupActivityByRepo(rows: DailyActivityRow[]): Map<string, DayBin[]> {
  const out = new Map<string, DayBin[]>();
  for (const r of rows) {
    const key = `${r.owner}/${r.repo}`;
    const arr = out.get(key) ?? [];
    arr.push({ day: r.day, reviews: r.reviews, critical: r.critical, major: r.major, minor: r.minor, nit: r.nit });
    out.set(key, arr);
  }
  return out;
}

/** Classify a repo's 7d activity into a health tier for card coloring. */
export function repoHealth(prs: number, findings: number, critical: number): "idle" | "good" | "warn" | "crit" {
  if (prs === 0) return "idle";
  if (critical > 0) return "crit";
  if (findings > 4) return "warn";
  return "good";
}

export function pluralize(n: number, one: string, many = `${one}s`): string {
  return n === 1 ? one : many;
}

/** A number with the active language's separators: 1234 → "1,234". */
export function formatNumber(n: number): string {
  return n.toLocaleString(currentLocale());
}

/** `toFixed` with the active language's decimal separator. */
export function formatFixed(n: number, digits: number): string {
  // toFixed rounds first: Intl rounds some halves the other way.
  return Number(n.toFixed(digits)).toLocaleString(currentLocale(), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: false,
  });
}

function formatCompactIntl(n: number): string {
  return new Intl.NumberFormat(currentLocale(), { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

export function formatBytes(bytes: number | null): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${formatFixed(v, v >= 10 ? 0 : 1)} ${units[i]}`;
}

/** Format a USD amount. Sub-cent values get more precision so they aren't $0.00. */
export function formatUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n === 0) return `$${formatFixed(0, 2)}`;
  if (Math.abs(n) < 0.01) return `$${formatFixed(n, 4)}`;
  if (Math.abs(n) < 1) return `$${formatFixed(n, 3)}`;
  return `$${n.toLocaleString(currentLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Compact token counts: 950, 12.3k, 4.1M. */
export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "0";
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  if (currentLocale() !== "en") return formatCompactIntl(n);
  if (abs < 1_000_000) return `${(n / 1000).toFixed(abs < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(abs < 10_000_000 ? 1 : 0)}M`;
}

/** Compact integer formatting: 1234 → "1,234", 12000 → "12k", 1_300_000 → "1.3M". */
export function formatCompact(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 10_000 && currentLocale() !== "en") return formatCompactIntl(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${Math.round(n / 1000)}k`;
  return formatNumber(n);
}

/**
 * Reviewer-time saved, from minutes into a human headline.
 * < 60m → "45 min"; < 1 workday → "6.5 hrs"; else "3.2 days" (8h workdays).
 */
export function formatMinutesSaved(minutes: number): { value: string; unit: "minutes" | "hours" | "workDays"; count: number } {
  // Clamp malformed/negative input (e.g. a bad env value) to zero so the hero
  // never renders "NaN minutes" or "-5 minutes" — mirrors formatCompact's guard.
  const safe = Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
  if (safe < 60) return { value: formatFixed(safe, 0), unit: "minutes", count: safe };
  const hours = safe / 60;
  if (hours < 8) {
    const v = hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10;
    return { value: v.toLocaleString(currentLocale(), { useGrouping: false }), unit: "hours", count: v };
  }
  const days = hours / 8; // 8-hour working days
  const v = days >= 10 ? Math.round(days) : Math.round(days * 10) / 10;
  return { value: v.toLocaleString(currentLocale(), { useGrouping: false }), unit: "workDays", count: v };
}

/** Percent-change of `current` vs `prev`; null when there's no comparable prior. */
export function percentDelta(current: number, prev: number | null | undefined): number | null {
  if (prev == null) return null;
  if (prev === 0) return current === 0 ? 0 : null; // null = "new", no baseline
  return ((current - prev) / prev) * 100;
}
