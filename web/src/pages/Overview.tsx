import { useState } from "react";
import { Link } from "react-router";
import { useRepos } from "../api/hooks";
import { Breadcrumbs } from "../components/Shell";
import { OverviewHero } from "../components/OverviewHero";
import { Card, Chip, Metric, PageHeader } from "../components/primitives";
import { MiniSparkbar, StackedSeverityBar } from "../components/charts";
import { GradeBadge } from "../components/badges";
import { EmptyState, QueryBoundary, Skeleton, SkeletonMetrics } from "../components/states";
import { buildDaySeries, groupActivityByRepo, relativeTime, repoHealth } from "../lib/format";
import { computeHealth } from "../lib/health";
import type { RepoOverviewRow } from "../api/types";
import { Trans, useTranslation } from "react-i18next";
import type { TKey } from "../i18n";

type SortKey = "last_review" | "critical_7d" | "findings_7d" | "prs_reviewed" | "repo";

const SORTS: { key: SortKey; labelKey: TKey }[] = [
  { key: "last_review", labelKey: "columns.lastReview" },
  { key: "critical_7d", labelKey: "columns.critical" },
  { key: "findings_7d", labelKey: "columns.findings" },
  { key: "prs_reviewed", labelKey: "columns.prs" },
  { key: "repo", labelKey: "columns.name" },
];

function sortRepos(rows: RepoOverviewRow[], key: SortKey): RepoOverviewRow[] {
  const cmp: Record<SortKey, (a: RepoOverviewRow, b: RepoOverviewRow) => number> = {
    repo: (a, b) => `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`),
    prs_reviewed: (a, b) => b.prs_reviewed - a.prs_reviewed,
    findings_7d: (a, b) => b.findings_7d - a.findings_7d,
    critical_7d: (a, b) => b.critical_7d - a.critical_7d,
    last_review: (a, b) => (b.last_review ?? "").localeCompare(a.last_review ?? ""),
  };
  return [...rows].sort(cmp[key]);
}

export function OverviewPage() {
  const { t } = useTranslation();
  const query = useRepos();
  const [sort, setSort] = useState<SortKey>("last_review");
  const [showInactive, setShowInactive] = useState(false);

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.repos") }]} />
      <OverviewHero />
      <QueryBoundary
        query={query}
        loadingLabel={t("overview.loading")}
        skeleton={
          <>
            <div className="grid hero" style={{ marginBottom: 20 }}>
              <section className="card">
                <div className="card-head">
                  <Skeleton width={180} height={12} />
                  <Skeleton width={120} height={10} />
                </div>
                <div className="card-body chart">
                  <Skeleton width="100%" height={150} />
                </div>
              </section>
              <div className="grid stack">
                <div className="metric hero">
                  <Skeleton width="50%" height={11} />
                  <Skeleton width="40%" height={44} style={{ marginTop: 8 }} />
                </div>
                <SkeletonMetrics count={3} />
              </div>
            </div>
            <div className="grid two">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="repo-card">
                  <div>
                    <Skeleton width="55%" height={13} />
                    <Skeleton width="80%" height={11} style={{ marginTop: 8 }} />
                  </div>
                  <div className="right">
                    <Skeleton width={34} height={26} radius={7} />
                  </div>
                  <Skeleton width="100%" height={28} style={{ gridColumn: "1 / -1" }} />
                </div>
              ))}
            </div>
          </>
        }
      >
        {(data) => {
          const rows = sortRepos(data.repos, sort);
          const activityByRepo = groupActivityByRepo(data.activity);
          const visibleRows = showInactive ? rows : rows.filter((r) => r.prs_reviewed > 0);
          const totals = rows.reduce(
            (acc, r) => {
              acc.repos += 1;
              if (r.prs_reviewed > 0) acc.active += 1;
              acc.prs += r.prs_reviewed;
              acc.findings += r.findings_7d;
              acc.critical += r.critical_7d;
              return acc;
            },
            { repos: 0, active: 0, prs: 0, findings: 0, critical: 0 },
          );

          const aggregate = buildDaySeries([], 14);
          for (const bins of activityByRepo.values()) {
            for (const b of bins) {
              const i = aggregate.findIndex((a) => a.day === b.day);
              if (i >= 0) {
                aggregate[i].reviews += b.reviews;
                aggregate[i].critical += b.critical;
                aggregate[i].major += b.major;
                aggregate[i].minor += b.minor;
                aggregate[i].nit += b.nit;
              }
            }
          }
          const aggTotal = aggregate.reduce((n, d) => n + d.critical + d.major + d.minor + d.nit, 0);
          const inactiveCount = totals.repos - totals.active;

          return (
            <>
              <PageHeader
                title={t("nav.overview")}
                subtitle={t("overview.subtitle", { active: totals.active, installed: totals.repos })}
                right={
                  <button className="btn btn-ghost" onClick={() => setShowInactive((v) => !v)}>
                    {t(showInactive ? "overview.hideInactive" : "overview.showInactive", { total: inactiveCount })}
                  </button>
                }
              />

              <div className="grid hero" style={{ marginBottom: 20 }}>
                <Card title={t("overview.activity")} subtitle={t("overview.findingsAll", { count: aggTotal })} bodyClass="chart">
                  <StackedSeverityBar series={aggregate} hrefForSeverity={(s) => `/findings?severity=${s}`} />
                </Card>
                <div className="grid stack">
                  <Metric
                    label={t("overview.critical7")}
                    value={totals.critical}
                    tone={totals.critical > 0 ? "danger" : undefined}
                    hero
                    foot={
                      totals.critical > 0 ? (
                        <Chip tone="danger" uppercase dot>
                          {t("overview.needsAttention")}
                        </Chip>
                      ) : (
                        <Chip tone="good" uppercase dot>
                          {t("overview.clean")}
                        </Chip>
                      )
                    }
                  />
                  <div className="grid three" style={{ gap: 10 }}>
                    <Metric label={t("overview.activeRepos")} value={totals.active} />
                    <Metric label={t("columns.prsReviewed")} value={totals.prs} />
                    <Metric label={t("overview.findings7")} value={totals.findings} />
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", margin: "8px 2px 12px" }}>
                <h2 style={{ fontSize: 13, fontWeight: 600, color: "var(--text)", letterSpacing: "-0.005em" }}>{t("overview.repositories")}</h2>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4, fontSize: 11, color: "var(--text-3)" }}>
                  <span style={{ marginRight: 4 }}>{t("overview.sortLabel")}</span>
                  {SORTS.map((s) => (
                    <button
                      key={s.key}
                      className="btn btn-link"
                      style={{ color: s.key === sort ? "var(--text)" : "var(--text-3)" }}
                      onClick={() => setSort(s.key)}
                    >
                      {t(s.labelKey)}
                      {s.key === sort ? <span style={{ color: "var(--accent-bright)" }}> ↓</span> : null}
                    </button>
                  ))}
                </div>
              </div>

              {visibleRows.length === 0 ? (
                <Card>
                  <EmptyState
                    title={data.repos.length === 0 ? t("overview.noRepos") : t("overview.noReviewed")}
                    hint={
                      data.repos.length === 0
                        ? t("overview.noReposHint")
                        : t("overview.noReviewedHint")
                    }
                  />
                </Card>
              ) : (
                <div className="grid two">
                  {visibleRows.map((r) => {
                    const health = repoHealth(r.prs_reviewed, r.findings_7d, r.critical_7d);
                    const grade = computeHealth({
                      prsReviewed: r.prs_reviewed,
                      approved: r.approved,
                      changesRequested: r.changes_requested,
                      pending: r.commented,
                      findings: r.findings_7d,
                      critical: r.critical_7d,
                    });
                    const series = buildDaySeries(activityByRepo.get(`${r.owner}/${r.repo}`) ?? [], 14);
                    const idleCls = r.prs_reviewed === 0 ? " idle" : "";
                    return (
                      <Link
                        key={`${r.owner}/${r.repo}`}
                        className={`repo-card health-${health}${idleCls}`}
                        to={`/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`}
                      >
                        <div>
                          <div className="title">
                            <span className="owner">{r.owner}/</span>
                            {r.repo}
                          </div>
                          <div className="meta">
                            <span className="stat">
                              <Trans
                                i18nKey="overview.statPrs"
                                count={r.prs_reviewed}
                                components={{ n: <span className={`n${r.prs_reviewed === 0 ? " zero" : ""}`} /> }}
                              />
                            </span>
                            <span className="stat">
                              <Trans
                                i18nKey="overview.statFindings"
                                count={r.findings_7d}
                                components={{ n: <span className={`n${r.findings_7d === 0 ? " zero" : ""}`} /> }}
                              />
                            </span>
                            <span className="stat">
                              <Trans
                                i18nKey="overview.statCritical"
                                count={r.critical_7d}
                                components={{ n: <span className={`n${r.critical_7d > 0 ? " crit" : " zero"}`} /> }}
                              />
                            </span>
                          </div>
                        </div>
                        <div className="right">
                          <GradeBadge health={grade} />
                          <div className="when">{relativeTime(r.last_review) || t("common.never")}</div>
                        </div>
                        <MiniSparkbar series={series} />
                      </Link>
                    );
                  })}
                </div>
              )}
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}
