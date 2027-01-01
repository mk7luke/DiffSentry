import { useSearchParams } from "react-router";
import { useTrends } from "../api/hooks";
import { Breadcrumbs } from "../components/Shell";
import { Card, Metric, PageHeader } from "../components/primitives";
import { Donut, LineSpark, StackedSeverityBar, type DonutSlice } from "../components/charts";
import { EmptyState, QueryBoundary } from "../components/states";
import { buildDaySeries, formatNumber, type DayBin } from "../lib/format";
import { DaysPicker, normalizeDays } from "./Leaderboard";
import type { DailyActivityRow, HotPathTrendPoint, RiskBucketRow } from "../api/types";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { TKey } from "../i18n";

// Risk levels in severity order, with the colors used by the risk badge.
const RISK_LEVELS: Array<{ key: string; labelKey: TKey; color: string }> = [
  { key: "critical", labelKey: "riskName.critical", color: "var(--sev-crit)" },
  { key: "high", labelKey: "riskName.high", color: "var(--sev-major)" },
  { key: "elevated", labelKey: "riskName.elevated", color: "var(--sev-minor)" },
  { key: "moderate", labelKey: "riskName.moderate", color: "var(--warn)" },
  { key: "low", labelKey: "riskName.low", color: "var(--good)" },
  { key: "unscored", labelKey: "riskName.unscored", color: "var(--sev-nit)" },
];

/** Collapse per-repo daily rows into one bin per day, then fill the window. */
function orgDaySeries(rows: DailyActivityRow[], days: number): DayBin[] {
  const byDay = new Map<string, DayBin>();
  for (const r of rows) {
    const b = byDay.get(r.day) ?? { day: r.day, reviews: 0, critical: 0, major: 0, minor: 0, nit: 0 };
    b.reviews += r.reviews;
    b.critical += r.critical;
    b.major += r.major;
    b.minor += r.minor;
    b.nit += r.nit;
    byDay.set(r.day, b);
  }
  return buildDaySeries([...byDay.values()], Math.min(days, 30));
}

function riskSlices(t: TFunction, dist: RiskBucketRow[]): DonutSlice[] {
  const by = new Map(dist.map((d) => [d.level, d.count]));
  return RISK_LEVELS.map((l) => ({ label: t(l.labelKey), value: by.get(l.key) ?? 0, color: l.color })).filter((s) => s.value > 0);
}

/** Group the flat hot-path series into a filled per-path day series of totals. */
function pathSeries(series: HotPathTrendPoint[], path: string, days: number): number[] {
  const bins: DayBin[] = series
    .filter((p) => p.path === path)
    .map((p) => ({ day: p.day, reviews: 0, critical: p.critical, major: p.major, minor: 0, nit: 0 }));
  // Reuse buildDaySeries to fill gaps; total = critical + major carried in the bin.
  return buildDaySeries(bins, Math.min(days, 30)).map((b) => b.critical + b.major);
}

export function TrendsPage() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const days = normalizeDays(params.get("days"));
  const query = useTrends(days);
  const setDays = (d: number) => {
    const next = new URLSearchParams(params);
    next.set("days", String(d));
    setParams(next);
  };

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.trends") }]} />
      <PageHeader
        title={t("nav.trends")}
        subtitle={t("trends.subtitle")}
        right={<DaysPicker days={days} onChange={setDays} />}
      />

      <QueryBoundary query={query} loadingLabel={t("trends.loading")}>
        {(data) => {
          const series = orgDaySeries(data.activity, days);
          const totalReviews = series.reduce((n, b) => n + b.reviews, 0);
          const totalFindings = series.reduce((n, b) => n + b.critical + b.major + b.minor + b.nit, 0);
          const totalCritical = series.reduce((n, b) => n + b.critical, 0);
          const slices = riskSlices(t, data.riskDistribution);

          return (
            <>
              <div className="grid three" style={{ marginBottom: 16 }}>
                <Metric label={t("trends.reviews", { days })} value={formatNumber(totalReviews)} />
                <Metric label={t("trends.findings", { days })} value={formatNumber(totalFindings)} />
                <Metric label={t("trends.critical", { days })} value={formatNumber(totalCritical)} tone={totalCritical > 0 ? "danger" : "neutral"} />
              </div>

              <Card title={t("trends.activity")} subtitle={t("trends.activitySubtitle", { count: Math.min(days, 30) })} bodyClass="chart">
                <div className="activity-chart-frame">
                  <StackedSeverityBar series={series} hrefForSeverity={(s) => `/findings?severity=${s}`} />
                </div>
              </Card>

              <div className="grid two" style={{ marginTop: 16 }}>
                <Card title={t("trends.risk")} subtitle={t("trends.riskSubtitle", { count: days })}>
                  {slices.length === 0 ? (
                    <EmptyState title={t("health.noReviews")} hint={t("trends.riskEmptyHint")} />
                  ) : (
                    <Donut slices={slices} size={130} />
                  )}
                </Card>

                <Card title={t("trends.hotPaths")} subtitle={t("trends.hotSubtitle", { count: Math.min(days, 30) })} bodyClass="flush">
                  {data.hotPaths.length === 0 ? (
                    <EmptyState title={t("common.noHotPaths")} hint={t("trends.noHotPathsHint")} />
                  ) : (
                    <div className="hotpath-trends">
                      {data.hotPaths.map((p) => {
                        const severe = p.critical + p.major;
                        return (
                          <div className="hotpath-row" key={p.path}>
                            <span className="path mono" title={p.path}>
                              {p.path}
                            </span>
                            <LineSpark
                              values={pathSeries(data.hotPathSeries, p.path, days)}
                              color={p.critical > 0 ? "var(--sev-crit)" : "var(--sev-major)"}
                              width={140}
                              height={26}
                              title={t("trends.severe", { path: p.path, count: severe })}
                            />
                            <span className="num">{severe}</span>
                          </div>
                        );
                      })}
                      <div className="hotpath-foot">
                        <span className="hint">{t("trends.legend")}</span>
                      </div>
                    </div>
                  )}
                </Card>
              </div>
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}
