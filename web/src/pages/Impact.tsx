import { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { useCreateImpactShare, useImpact } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card } from "../components/primitives";
import { Donut, StackedSeverityBar } from "../components/charts";
import { EmptyState, QueryBoundary, SkeletonCard, SkeletonMetrics } from "../components/states";
import { CheckIcon, ClockIcon, ImpactIcon, RepeatIcon, ShieldIcon } from "../components/icons";
import { buildDaySeries, formatCompact, formatMinutesSaved, percentDelta, relativeTime } from "../lib/format";
import type { DayBin } from "../lib/format";
import { impactRangeLabel } from "../lib/labels";
import type { ImpactReport, ImpactWindow } from "../api/types";
import type { TKey } from "../i18n";

export const IMPACT_RANGES: { key: string; labelKey: TKey }[] = [
  { key: "7d", labelKey: "impact.ranges.7d" },
  { key: "30d", labelKey: "impact.ranges.30d" },
  { key: "90d", labelKey: "impact.ranges.90d" },
  { key: "365d", labelKey: "impact.ranges.365d" },
  { key: "all", labelKey: "impact.ranges.all" },
];

// ── Period-over-period delta chip ──────────────────────────────────
function Delta({
  current,
  prev,
  goodWhenUp = true,
}: {
  current: number;
  prev: number | null | undefined;
  goodWhenUp?: boolean;
}) {
  const { t } = useTranslation();
  if (prev == null) return null;
  const d = percentDelta(current, prev);
  if (d == null) {
    return current > 0 ? <span className="impact-delta new">{t("impact.deltaNew")}</span> : null;
  }
  const rounded = Math.round(d);
  if (rounded === 0) return <span className="impact-delta flat">± 0%</span>;
  const up = d > 0;
  const good = up === goodWhenUp;
  return (
    <span className={`impact-delta ${good ? "good" : "bad"}`}>
      {up ? "▲" : "▼"} {Math.abs(rounded)}%
    </span>
  );
}

function StatCard({
  label,
  value,
  sub,
  delta,
}: {
  label: string;
  value: string;
  sub?: string;
  delta?: ReactNode;
}) {
  return (
    <div className="impact-stat">
      <div className="impact-stat-label">{label}</div>
      <div className="impact-stat-value">{value}</div>
      <div className="impact-stat-foot">
        {sub ? <span className="impact-stat-sub">{sub}</span> : <span />}
        {delta}
      </div>
    </div>
  );
}

// Daily severity bins → a readable series; long ranges bucket into ~weekly bars.
function buildTrendSeries(report: ImpactReport): DayBin[] {
  // Anchor on the report's own `until` timestamp (not the browser clock) so the
  // trend window stays aligned with the backend metrics even on a skewed clock
  // or a page left open across a day boundary on cached data.
  const until = new Date(report.range.until || report.generatedAt);
  let days: number;
  if (report.range.days != null) {
    days = report.range.days;
  } else if (report.trend.length === 0) {
    days = 30;
  } else {
    const first = Date.parse(`${report.trend[0].day}T00:00:00Z`);
    days = Math.max(7, Math.round((until.getTime() - first) / 86_400_000) + 1);
  }
  let series = buildDaySeries(report.trend, Math.min(days, 3660), until);
  if (series.length > 92) {
    const size = Math.ceil(series.length / 90);
    const out: DayBin[] = [];
    for (let i = 0; i < series.length; i += size) {
      const slice = series.slice(i, i + size);
      out.push(
        slice.reduce(
          (acc, b) => {
            acc.reviews += b.reviews;
            acc.critical += b.critical;
            acc.major += b.major;
            acc.minor += b.minor;
            acc.nit += b.nit;
            return acc;
          },
          { day: slice[0].day, reviews: 0, critical: 0, major: 0, minor: 0, nit: 0 },
        ),
      );
    }
    series = out;
  }
  return series;
}

function AcceptanceBar({ w }: { w: ImpactWindow }) {
  const { t } = useTranslation();
  const total = w.accepted + w.dismissed + w.pending;
  const pct = (n: number) => (total === 0 ? 0 : (n / total) * 100);
  return (
    <div className="impact-accept">
      <div className="impact-accept-track" role="img" aria-label={t("impact.acceptanceAria")}>
        {w.accepted > 0 && <div className="seg accepted" style={{ width: `${pct(w.accepted).toFixed(1)}%` }} />}
        {w.dismissed > 0 && <div className="seg dismissed" style={{ width: `${pct(w.dismissed).toFixed(1)}%` }} />}
        {w.pending > 0 && <div className="seg pending" style={{ width: `${pct(w.pending).toFixed(1)}%` }} />}
      </div>
      <div className="impact-accept-legend">
        <span className="it accepted">
          <span className="sw" /> {t("columns.accepted")} <b>{formatCompact(w.accepted)}</b>
        </span>
        <span className="it dismissed">
          <span className="sw" /> {t("columns.dismissed")} <b>{formatCompact(w.dismissed)}</b>
        </span>
        <span className="it pending">
          <span className="sw" /> {t("impact.open")} <b>{formatCompact(w.pending)}</b>
        </span>
      </div>
    </div>
  );
}

// ── Time-range selector ────────────────────────────────────────────
// The date-range selector shared by the authed page and the public share view.
// This is a segmented *filter* (clicking a range re-windows the same report),
// not a set of tab panels — so it's a group of toggle buttons exposing state
// via aria-pressed, rather than a role="tablist" (which would promise arrow-key
// navigation + tabpanel association it doesn't implement).
function RangeToggle({ range, onRange }: { range: string; onRange: (r: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="seg-toggle" role="group" aria-label={t("impact.rangeAria")}>
      {IMPACT_RANGES.map((r) => (
        <button
          key={r.key}
          type="button"
          aria-pressed={r.key === range}
          className={`seg-btn${r.key === range ? " active" : ""}`}
          onClick={() => onRange(r.key)}
        >
          {t(r.labelKey)}
        </button>
      ))}
    </div>
  );
}

/**
 * The full Impact report rendering, reused verbatim by the authed page and the
 * chrome-less public share view. `extraActions` lets each caller add buttons
 * (Print, Copy share link) beside the shared range selector; everything below
 * the header is purely aggregate (counts, severities, time bins) — no source
 * code or per-finding detail — which is what makes it safe to share publicly.
 */
export function ImpactReportBody({
  report,
  range,
  onRange,
  extraActions,
}: {
  report: ImpactReport;
  range: string;
  onRange: (r: string) => void;
  extraActions?: ReactNode;
}) {
  const { t } = useTranslation();
  const c = report.current;
          const p = report.previous;
          const saved = formatMinutesSaved(c.timeSavedMinutes);
          const series = buildTrendSeries(report);
          const totalFindings = c.findings;
          const mergedFindings =
            c.mergedBySeverity.critical + c.mergedBySeverity.major + c.mergedBySeverity.minor + c.mergedBySeverity.nit;
          const acceptancePct = c.acceptanceRate == null ? null : Math.round(c.acceptanceRate * 100);
          const rec = report.recurring;
          const recurDown = rec.secondHalf < rec.firstHalf;
          const hasData = c.reviews > 0 || totalFindings > 0;
          const minutesNote = t("impact.minPerFinding", { minutes: report.minutesPerFinding });

          return (
            <div className="impact-report">
              <header className="page-head">
                <div className="title-block">
                  <h1>{t("impact.title")}</h1>
                  <p className="subtitle">
                    {t(report.repo ? "impact.subtitleRepo" : "impact.subtitle", {
                      range: impactRangeLabel(t, report.range, "rangeLabel"),
                      repo: report.repo,
                      when: relativeTime(report.generatedAt) || t("common.justNow"),
                    })}
                  </p>
                </div>
                <div className="actions">
                  <RangeToggle range={range} onRange={onRange} />
                  {extraActions}
                </div>
              </header>

              {/* ── Hero band ─────────────────────────────────────── */}
              <section className="impact-hero">
                <div className="impact-hero-main">
                  <div className="impact-hero-eyebrow">
                    <ImpactIcon /> DiffSentry · {impactRangeLabel(t, report.range, "rangeLabel")}
                  </div>
                  <div className="impact-hero-headline">
                    <span className="big">{formatCompact(c.criticalMajorCaughtBeforeMerge)}</span>
                    <span className="rest">
                      <Trans i18nKey="hero.headline" count={c.criticalMajorCaughtBeforeMerge} />
                    </span>
                  </div>
                  <div className="impact-hero-sub">
                    <Trans
                      i18nKey="impact.heroSub"
                      components={{
                        prs: <Trans
                          i18nKey="impact.heroPrs"
                          count={c.mergedPrsCovered}
                          values={{ value: formatCompact(c.mergedPrsCovered) }}
                          components={{ b: <b /> }}
                        />,
                        reviews: <Trans
                          i18nKey="impact.heroReviews"
                          count={c.reviews}
                          values={{ value: formatCompact(c.reviews) }}
                          components={{ b: <b /> }}
                        />,
                        repos: <Trans
                          i18nKey="impact.heroRepos"
                          count={c.repos}
                          values={{ value: formatCompact(c.repos) }}
                          components={{ b: <b /> }}
                        />,
                      }}
                    />
                  </div>
                </div>
                <div className="impact-hero-aside">
                  <div className="impact-hero-aside-icon">
                    <ClockIcon />
                  </div>
                  <div className="impact-hero-aside-value">{saved.value}</div>
                  <div className="impact-hero-aside-unit">{t(`impact.timeSaved.${saved.unit}`, { count: saved.count })}</div>
                  <div className="impact-hero-aside-note">{t("hero.perFinding", { minutes: report.minutesPerFinding })}</div>
                </div>
              </section>

              {/* ── Headline metric strip ─────────────────────────── */}
              <div className="grid four impact-stats">
                <StatCard
                  label={t("impact.reviewsRun")}
                  value={formatCompact(c.reviews)}
                  sub={t("impact.prsCoveredSub", { count: c.prsCovered, value: formatCompact(c.prsCovered) })}
                  delta={<Delta current={c.reviews} prev={p?.reviews} />}
                />
                <StatCard
                  label={t("impact.findingsSurfaced")}
                  value={formatCompact(totalFindings)}
                  sub={t("impact.critMajor", { value: formatCompact(c.bySeverity.critical + c.bySeverity.major) })}
                  delta={<Delta current={totalFindings} prev={p?.findings} />}
                />
                <StatCard
                  label={t("impact.caught")}
                  value={formatCompact(c.criticalMajorCaughtBeforeMerge)}
                  sub={t("impact.caughtSub")}
                  delta={<Delta current={c.criticalMajorCaughtBeforeMerge} prev={p?.criticalMajorCaughtBeforeMerge} />}
                />
                <StatCard
                  label={t("impact.saved")}
                  value={t(`hero.saved.${saved.unit}`, { count: saved.count, value: saved.value })}
                  sub={minutesNote}
                  delta={<Delta current={c.timeSavedMinutes} prev={p?.timeSavedMinutes} />}
                />
              </div>

              {/* ── Severity trend ────────────────────────────────── */}
              <div style={{ marginTop: 16 }}>
                <Card
                  title={t("impact.trendTitle")}
                  subtitle={t("impact.trendSubtitle", {
                    count: totalFindings,
                    value: formatCompact(totalFindings),
                    range: impactRangeLabel(t, report.range, "rangeInline"),
                  })}
                  bodyClass="chart"
                >
                  {hasData ? (
                    <StackedSeverityBar
                      series={series}
                      hrefForSeverity={(s) =>
                        `/findings?${new URLSearchParams(report.repo ? { severity: s, repo: report.repo } : { severity: s }).toString()}`
                      }
                    />
                  ) : (
                    <EmptyState
                      title={t("impact.noReviews")}
                      hint={t("impact.noReviewsHint")}
                    />
                  )}
                </Card>
              </div>

              {/* ── Caught-before-merge + acceptance ──────────────── */}
              <div className="grid two" style={{ marginTop: 16 }}>
                <Card
                  title={
                    <span className="impact-card-title">
                      <ShieldIcon /> {t("impact.caught")}
                    </span>
                  }
                  subtitle={t("impact.caughtSubtitle")}
                >
                  {mergedFindings === 0 ? (
                    <EmptyState title={t("impact.nothingCaught")} hint={t("impact.nothingCaughtHint")} />
                  ) : (
                    <Donut
                      slices={[
                        { label: t("severityName.critical"), value: c.mergedBySeverity.critical, color: "#fb6d82" },
                        { label: t("severityName.major"), value: c.mergedBySeverity.major, color: "#fb923c" },
                        { label: t("severityName.minor"), value: c.mergedBySeverity.minor, color: "#fbbf24" },
                        { label: t("severityName.nit"), value: c.mergedBySeverity.nit, color: "#64748b" },
                      ]}
                    />
                  )}
                </Card>

                <Card
                  title={
                    <span className="impact-card-title">
                      <CheckIcon /> {t("impact.acceptance")}
                    </span>
                  }
                  subtitle={t("impact.acceptanceSubtitle")}
                >
                  <div className="impact-rate">
                    <div className="impact-rate-num">
                      {acceptancePct == null ? "—" : `${acceptancePct}%`}
                    </div>
                    <div className="impact-rate-cap">
                      {acceptancePct == null
                        ? t("impact.noneTriaged")
                        : t("impact.acceptedOf", {
                            count: c.accepted + c.dismissed,
                            value: formatCompact(c.accepted + c.dismissed),
                          })}
                    </div>
                  </div>
                  <AcceptanceBar w={c} />
                </Card>
              </div>

              {/* ── Recurring prevention + coverage ───────────────── */}
              <div className="grid two" style={{ marginTop: 16 }}>
                <Card
                  title={
                    <span className="impact-card-title">
                      <RepeatIcon /> {t("impact.recurring")}
                    </span>
                  }
                  subtitle={t("impact.recurringSubtitle")}
                >
                  <div className="impact-recur">
                    <div className="impact-recur-big">
                      <div className="n">{formatCompact(rec.repeatsPrevented)}</div>
                      <div className="cap">
                        <Trans
                          i18nKey="impact.repeatSummary"
                          components={{
                            catches: <Trans i18nKey="impact.catches" count={rec.repeatsPrevented} />,
                            patterns: (
                              <Trans
                                i18nKey="impact.patterns"
                                count={rec.distinctFingerprints}
                                values={{ value: formatCompact(rec.distinctFingerprints) }}
                              />
                            ),
                          }}
                        />
                      </div>
                    </div>
                    {rec.distinctFingerprints > 0 ? (
                      <div className={`impact-trend-chip ${recurDown ? "good" : "bad"}`}>
                        {t(recurDown ? "impact.trendingDown" : rec.secondHalf > rec.firstHalf ? "impact.trendingUp" : "impact.steady")}
                        <span className="sub">
                          {t("impact.thisPeriod", { first: formatCompact(rec.firstHalf), second: formatCompact(rec.secondHalf) })}
                        </span>
                      </div>
                    ) : (
                      <div className="impact-trend-chip flat">{t("impact.noRepeats")}</div>
                    )}
                  </div>
                </Card>

                <Card title={t("impact.coverage")} subtitle={t("impact.coverageSubtitle")}>
                  <dl className="kv">
                    <div>
                      <dt>{t("overview.repositories")}</dt>
                      <dd>{formatCompact(c.repos)}</dd>
                    </div>
                    <div>
                      <dt>{t("impact.prsCovered")}</dt>
                      <dd>{formatCompact(c.prsCovered)}</dd>
                    </div>
                    <div>
                      <dt>{t("impact.mergedPrs")}</dt>
                      <dd>{formatCompact(c.mergedPrsCovered)}</dd>
                    </div>
                    <div>
                      <dt>{t("impact.reviewsRun")}</dt>
                      <dd>{formatCompact(c.reviews)}</dd>
                    </div>
                    <div>
                      <dt>{t("impact.totalFindings")}</dt>
                      <dd>{formatCompact(totalFindings)}</dd>
                    </div>
                    <div>
                      <dt>{t("impact.openUntriaged")}</dt>
                      <dd>{formatCompact(c.pending)}</dd>
                    </div>
                  </dl>
                </Card>
              </div>

              <p className="impact-foot">
                <Trans
                  i18nKey={report.repo ? "impact.footnoteRepo" : "impact.footnote"}
                  values={{ note: minutesNote, range: impactRangeLabel(t, report.range, "rangeInline"), repo: report.repo }}
                  components={{ code: <code /> }}
                />
              </p>
    </div>
  );
}

/**
 * "Copy share link" — mints a public, revocable share link for the current
 * report scope (admins only) and copies it to the clipboard. The link is minted
 * once and reused on subsequent clicks, so repeated copies don't spawn shares.
 */
function CopyShareLinkButton({ report }: { report: ImpactReport }) {
  const { t } = useTranslation();
  const create = useCreateImpactShare();
  // Cache the minted link keyed to the report scope it was minted for, so the
  // copied link always matches the visible report. If the user re-windows the
  // range (or the repo scope differs), mint a fresh share rather than copying a
  // stale link that opens at a different default.
  const [cached, setCached] = useState<{ repo: string | null; range: string; url: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const rangeKey = report.range.days == null ? "all" : `${report.range.days}d`;
  const scopeKey = `${report.repo ?? ""}|${rangeKey}`;

  // Dedupe concurrent mints for the same scope: the `disabled` guard isn't
  // synchronous, so a fast double-click/keyboard-repeat could enter the mint
  // branch twice before React re-renders. Holding the in-flight promise (keyed
  // by scope) makes back-to-back activations reuse it instead of minting
  // duplicate links.
  const inflight = useRef<{ key: string; promise: Promise<string> } | null>(null);
  // The copied-state reset timer, so we can clear it on re-fire and on unmount.
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  function markCopied() {
    setCopied(true);
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
  }

  async function copyToClipboard(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      markCopied();
    } catch {
      // Clipboard blocked (e.g. insecure context) — fall back to a prompt so the
      // operator can still grab the link.
      window.prompt(t("impact.copyPrompt"), value);
    }
  }

  function mintForScope(): Promise<string> {
    // Reuse an in-flight mint for the same scope; otherwise start a fresh one.
    if (inflight.current && inflight.current.key === scopeKey) return inflight.current.promise;
    const repo = report.repo;
    const promise = create
      .mutateAsync({ repo, range: rangeKey })
      .then((res) => {
        setCached({ repo, range: rangeKey, url: res.url });
        return res.url;
      })
      .finally(() => {
        if (inflight.current?.key === scopeKey) inflight.current = null;
      });
    inflight.current = { key: scopeKey, promise };
    return promise;
  }

  async function onClick() {
    if (cached && cached.repo === report.repo && cached.range === rangeKey) {
      await copyToClipboard(cached.url);
      return;
    }
    await copyToClipboard(await mintForScope());
  }

  return (
    <button
      className="btn btn-ghost"
      onClick={() => void onClick()}
      disabled={create.isPending}
      title={t("impact.shareTitle")}
    >
      {t(create.isPending ? "impact.creatingLink" : copied ? "impact.linkCopied" : "impact.copyLink")}
    </button>
  );
}

export function ImpactPage() {
  const { t } = useTranslation();
  const [range, setRange] = useState("30d");
  const query = useImpact(range);
  // Mirror the server contract directly: the share routes are requireRole('admin'),
  // so gate the control on the admin role rather than reusing an unrelated
  // capability flag (there is no `capabilities.admin`).
  const { role } = useAuth();

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.impact") }]} />
      <QueryBoundary
        query={query}
        loadingLabel={t("impact.loading")}
        skeleton={
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
            <SkeletonMetrics count={4} />
            <div className="grid two">
              <SkeletonCard lines={5} />
              <SkeletonCard lines={5} />
            </div>
          </div>
        }
      >
        {(report) => (
          <ImpactReportBody
            report={report}
            range={range}
            onRange={setRange}
            extraActions={
              <>
                {role === "admin" && <CopyShareLinkButton report={report} />}
                <button className="btn btn-ghost" onClick={() => window.print()}>
                  {t("impact.print")}
                </button>
              </>
            }
          />
        )}
      </QueryBoundary>
    </>
  );
}
