import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useAuthorAnalytics, useAuthorDetail } from "../api/hooks";
import { Breadcrumbs } from "../components/Shell";
import { Card, Metric, PageHeader } from "../components/primitives";
import { ApprovalBadge, RiskBadge } from "../components/badges";
import { Donut, Hbar, LineSpark } from "../components/charts";
import { EmptyChartArt, EmptyState, QueryBoundary } from "../components/states";
import { buildDaySeries, formatFixed, formatNumber, relativeTime, type DayBin } from "../lib/format";
import type { AuthorDayRow, AuthorStatRow } from "../api/types";
import { useTranslation } from "react-i18next";

const DAYS_OPTIONS = [7, 30, 90] as const;
export type DaysOption = (typeof DAYS_OPTIONS)[number];

/** Constrain a raw `?days=` URL value to one of the offered windows (default 30),
 * so the picker always has an active state and labels never show an off-menu value. */
export function normalizeDays(raw: string | null): DaysOption {
  const n = Number.parseInt(raw ?? "", 10);
  return (DAYS_OPTIONS as readonly number[]).includes(n) ? (n as DaysOption) : 30;
}

/** Window picker shared by the analytics pages — preserves other URL params. */
export function DaysPicker({
  days,
  onChange,
}: {
  days: number;
  onChange: (d: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="seg-toggle" role="group" aria-label={t("leaderboard.window")}>
      {DAYS_OPTIONS.map((d) => (
        <button
          key={d}
          type="button"
          className={`seg-btn${d === days ? " active" : ""}`}
          aria-pressed={d === days}
          onClick={() => onChange(d)}
        >
          {t("counts.daysShort", { count: d })}
        </button>
      ))}
    </div>
  );
}

/** Build a filled N-day series of review volume for one author's sparkline. */
function authorVolume(series: AuthorDayRow[], author: string, days: number): number[] {
  const bins: DayBin[] = series
    .filter((r) => r.author === author)
    .map((r) => ({ day: r.day, reviews: r.reviews, critical: r.critical, major: r.major, minor: r.minor, nit: r.nit }));
  return buildDaySeries(bins, Math.min(days, 30)).map((b) => b.reviews);
}

type SortKey = "author" | "prs_reviewed" | "reviews" | "avg_risk" | "findings" | "findings_per_pr" | "critical" | "acceptance";

interface Derived extends AuthorStatRow {
  findings_per_pr: number;
  acceptance: number | null; // 0..1 or null when nothing triaged
}

function derive(a: AuthorStatRow): Derived {
  return {
    ...a,
    findings_per_pr: a.prs_reviewed > 0 ? a.findings / a.prs_reviewed : 0,
    acceptance: a.triaged > 0 ? a.accepted / a.triaged : null,
  };
}

function compare(a: Derived, b: Derived, key: SortKey): number {
  if (key === "author") return a.author.localeCompare(b.author);
  if (key === "acceptance") return (a.acceptance ?? -1) - (b.acceptance ?? -1);
  if (key === "avg_risk") return (a.avg_risk ?? -1) - (b.avg_risk ?? -1);
  return (a[key] as number) - (b[key] as number);
}

export function LeaderboardPage() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const days = normalizeDays(params.get("days"));
  const selected = params.get("author");
  const query = useAuthorAnalytics(days);

  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "prs_reviewed", dir: "desc" });

  const setDays = (d: number) => {
    const next = new URLSearchParams(params);
    next.set("days", String(d));
    setParams(next);
  };
  const selectAuthor = (author: string | null) => {
    const next = new URLSearchParams(params);
    if (author) next.set("author", author);
    else next.delete("author");
    setParams(next);
  };

  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === "desc" ? "asc" : "desc" } : { key, dir: "desc" }));

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.leaderboard") }]} />
      <PageHeader
        title={t("leaderboard.title")}
        subtitle={t("leaderboard.subtitle")}
        right={<DaysPicker days={days} onChange={setDays} />}
      />

      <QueryBoundary query={query} loadingLabel={t("leaderboard.loading")}>
        {(data) => {
          const sorted = data.authors.map(derive).sort((a, b) => compare(a, b, sort.key));
          if (sort.dir === "desc") sorted.reverse();
          const rows = sorted;

          const totalPRs = data.authors.reduce((n, a) => n + a.prs_reviewed, 0);
          const totalFindings = data.authors.reduce((n, a) => n + a.findings, 0);
          const totalTriaged = data.authors.reduce((n, a) => n + a.triaged, 0);
          const totalAccepted = data.authors.reduce((n, a) => n + a.accepted, 0);
          const acceptancePct = totalTriaged > 0 ? Math.round((totalAccepted / totalTriaged) * 100) : null;

          const Th = ({ k, label, cls }: { k: SortKey; label: string; cls?: string }) => (
            <th
              className={`sortable${cls ? " " + cls : ""}${sort.key === k ? " sorted" : ""}`}
              aria-sort={sort.key === k ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
            >
              {/* A real <button> carries the interaction so sorting uses native
                  keyboard/focus semantics; aria-sort stays on the <th>. The
                  button's accessible name also spells out the current sort state
                  and next action, since a tabbing screen-reader user hears the
                  button name rather than the th's aria-sort, and the caret glyph
                  is decorative (aria-hidden). */}
              <button
                type="button"
                className="th-sort"
                onClick={() => toggleSort(k)}
                aria-label={
                  sort.key === k
                    ? t(sort.dir === "asc" ? "leaderboard.sortedAsc" : "leaderboard.sortedDesc", { label })
                    : t("leaderboard.unsorted", { label })
                }
              >
                {label}
                <span className="sort-caret" aria-hidden="true">{sort.key === k ? (sort.dir === "desc" ? " ▾" : " ▴") : ""}</span>
              </button>
            </th>
          );

          return (
            <>
              <div className="grid three" style={{ marginBottom: 16 }}>
                <Metric label={t("leaderboard.prsDays", { days })} value={formatNumber(totalPRs)} />
                <Metric label={t("leaderboard.findingsDays", { days })} value={formatNumber(totalFindings)} />
                <Metric
                  label={t("leaderboard.acceptanceRate")}
                  value={acceptancePct == null ? "—" : `${acceptancePct}%`}
                  foot={
                    acceptancePct == null
                      ? t("leaderboard.noneTriaged")
                      : t("leaderboard.kept", { accepted: totalAccepted, total: totalTriaged })
                  }
                />
              </div>

              <Card
                title={t("leaderboard.byAuthor")}
                subtitle={t("leaderboard.authors", { count: data.authors.length })}
                bodyClass="flush"
              >
                {data.authors.length === 0 ? (
                  <EmptyState
                    illustration={<EmptyChartArt />}
                    title={t("leaderboard.empty")}
                    hint={t("leaderboard.emptyHint")}
                    action={
                      <Link className="btn btn-primary" to="/overview">
                        {t("leaderboard.viewRepos")}
                      </Link>
                    }
                  />
                ) : (
                  <table className="tbl">
                    <thead>
                      <tr>
                        <Th k="author" label={t("leaderboard.author")} />
                        <Th k="prs_reviewed" label={t("columns.prs")} cls="num" />
                        <Th k="reviews" label={t("columns.reviews")} cls="num" />
                        <Th k="avg_risk" label={t("leaderboard.avgRisk")} cls="num" />
                        <Th k="findings" label={t("columns.findings")} cls="num" />
                        <Th k="findings_per_pr" label={t("leaderboard.perPr")} cls="num" />
                        <Th k="critical" label={t("columns.critical")} cls="num" />
                        <Th k="acceptance" label={t("leaderboard.accepted")} cls="num" />
                        <th className="right">{t("leaderboard.trend")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((a) => {
                        const isSel = a.author === selected;
                        return (
                        <tr key={a.author} className={isSel ? "row-selected" : undefined}>
                          <td className="strong cell-primary" data-label={t("leaderboard.author")}>
                            {/* Selection rides on a real button (keyboard/focus +
                                aria-pressed) rather than a faux-button row. */}
                            <button
                              type="button"
                              className="row-link"
                              aria-pressed={isSel}
                              aria-label={t(isSel ? "leaderboard.hideDetails" : "leaderboard.showDetails", { author: a.author })}
                              onClick={() => selectAuthor(isSel ? null : a.author)}
                            >
                              {a.author}
                            </button>
                          </td>
                          <td className="num" data-label={t("columns.prs")}>{a.prs_reviewed}</td>
                          <td className="num muted" data-label={t("columns.reviews")}>{a.reviews}</td>
                          <td className="num" data-label={t("leaderboard.avgRisk")}>{a.avg_risk == null ? "—" : Math.round(a.avg_risk)}</td>
                          <td className="num" data-label={t("columns.findings")}>{a.findings}</td>
                          <td className="num muted" data-label={t("leaderboard.perPr")}>{formatFixed(a.findings_per_pr, 1)}</td>
                          <td className={`num ${a.critical > 0 ? "crit" : "zero"}`} data-label={t("columns.critical")}>{a.critical}</td>
                          <td className="num" data-label={t("leaderboard.accepted")}>{a.acceptance == null ? "—" : `${Math.round(a.acceptance * 100)}%`}</td>
                          <td className="right trend-col" data-label={t("leaderboard.trend")}>
                            <LineSpark
                              values={authorVolume(data.series, a.author, days)}
                              title={t("leaderboard.volume", { author: a.author })}
                              width={120}
                              height={26}
                            />
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </Card>

              {selected ? <AuthorDrilldown author={selected} days={days} onClose={() => selectAuthor(null)} /> : null}
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}

function AuthorDrilldown({ author, days, onClose }: { author: string; days: number; onClose: () => void }) {
  const { t } = useTranslation();
  const query = useAuthorDetail(author, days);
  return (
    <div style={{ marginTop: 18 }}>
      <Card
        title={`@${author}`}
        subtitle={t("leaderboard.lastDays", { count: days })}
        right={
          <button type="button" className="btn btn-link" onClick={onClose}>
            {t("leaderboard.close")}
          </button>
        }
      >
        <QueryBoundary query={query} loadingLabel={t("leaderboard.loadingAuthor")}>
          {(data) => {
            const stat = data.stat;
            const volume = buildDaySeries(
              data.series.map((r) => ({ day: r.day, reviews: r.reviews, critical: r.critical, major: r.major, minor: r.minor, nit: r.nit })),
              Math.min(days, 30),
            );
            const findingsByDay = volume.map((b) => b.critical + b.major + b.minor + b.nit);
            const reviewsByDay = volume.map((b) => b.reviews);
            const pathMax = Math.max(1, ...data.hotPaths.map((p) => p.total));
            const slices = stat
              ? [
                  { label: t("severityName.critical"), value: stat.critical, color: "var(--sev-crit)" },
                  { label: t("severityName.major"), value: stat.major, color: "var(--sev-major)" },
                  { label: t("severityName.minor"), value: stat.minor, color: "var(--sev-minor)" },
                  { label: t("severityName.nit"), value: stat.nit, color: "var(--sev-nit)" },
                ]
              : [];
            const acc = stat && stat.triaged > 0 ? Math.round((stat.accepted / stat.triaged) * 100) : null;
            return (
              <div className="drill-grid">
                <div className="drill-spark">
                  <div className="drill-stat-row">
                    <Metric label={t("leaderboard.prsReviewed")} value={stat?.prs_reviewed ?? 0} />
                    <Metric label={t("leaderboard.avgRisk")} value={stat?.avg_risk == null ? "—" : Math.round(stat.avg_risk)} />
                    <Metric label={t("leaderboard.findingsPerPr")} value={stat && stat.prs_reviewed > 0 ? formatFixed(stat.findings / stat.prs_reviewed, 1) : formatFixed(0, 1)} />
                    <Metric label={t("leaderboard.acceptance")} value={acc == null ? "—" : `${acc}%`} />
                  </div>
                  <div className="drill-trends">
                    <div>
                      <div className="drill-trend-label">{t("leaderboard.reviewsPerDay")}</div>
                      <LineSpark values={reviewsByDay} width={320} height={44} color="var(--accent)" />
                    </div>
                    <div>
                      <div className="drill-trend-label">{t("leaderboard.findingsPerDay")}</div>
                      <LineSpark values={findingsByDay} width={320} height={44} color="var(--sev-major)" />
                    </div>
                  </div>
                </div>
                <div className="drill-donut">
                  <div className="drill-trend-label">{t("leaderboard.severityMix")}</div>
                  {stat && stat.findings > 0 ? (
                    <Donut slices={slices} size={110} />
                  ) : (
                    <EmptyState title={t("leaderboard.noFindings")} hint={t("leaderboard.noFindingsHint")} />
                  )}
                </div>
                <div className="drill-paths">
                  <div className="drill-trend-label">{t("leaderboard.hottest")}</div>
                  {data.hotPaths.length === 0 ? (
                    <EmptyState title={t("leaderboard.noHotPaths")} hint={t("leaderboard.noHotPathsHint")} />
                  ) : (
                    <div>
                      {data.hotPaths.map((p) => (
                        <Hbar key={p.path} label={p.path} critical={p.critical} major={p.major} total={p.total} max={pathMax} />
                      ))}
                    </div>
                  )}
                </div>
                <div className="drill-prs">
                  <div className="drill-trend-label">{t("leaderboard.recentPrs")}</div>
                  {data.prs.length === 0 ? (
                    <EmptyState title={t("leaderboard.noPrs")} hint={t("leaderboard.noPrsHint")} />
                  ) : (
                    <table className="tbl">
                      <thead>
                        <tr>
                          <th>{t("columns.pr")}</th>
                          <th>{t("columns.repo")}</th>
                          <th>{t("columns.risk")}</th>
                          <th>{t("leaderboard.outcome")}</th>
                          <th className="num">{t("columns.findings")}</th>
                          <th className="right">{t("leaderboard.latest")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.prs.map((pr) => (
                          <tr key={`${pr.owner}/${pr.repo}#${pr.number}`}>
                            <td className="mono cell-primary" data-label={t("columns.pr")}>
                              <Link className="link" to={`/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/pr/${pr.number}`}>
                                #{pr.number}
                              </Link>
                            </td>
                            <td className="mono muted" data-label={t("columns.repo")}>
                              <Link className="link" to={`/repos/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}`}>
                                {pr.owner}/{pr.repo}
                              </Link>
                            </td>
                            <td data-label={t("columns.risk")}>
                              <RiskBadge level={pr.latest_risk_level} score={pr.latest_risk_score} />
                            </td>
                            <td data-label={t("leaderboard.outcome")}>
                              <ApprovalBadge approval={pr.latest_approval} />
                            </td>
                            <td className="num" data-label={t("columns.findings")}>{pr.total_findings}</td>
                            <td className="right muted" data-label={t("leaderboard.latest")}>{relativeTime(pr.latest_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            );
          }}
        </QueryBoundary>
      </Card>
    </div>
  );
}
