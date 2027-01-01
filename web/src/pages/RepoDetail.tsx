import { Link, useParams } from "react-router";
import { useRepoDetail } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card, PageHeader } from "../components/primitives";
import { RepoSettingsCard } from "../components/SettingsControls";
import { ActionBar } from "../components/ActionBar";
import { ApprovalBadge, GradeBadge, RiskBadge } from "../components/badges";
import { Donut, Hbar, RiskLine, StackedSeverityBar } from "../components/charts";
import { EmptyState, QueryBoundary } from "../components/states";
import { GithubIcon } from "../components/icons";
import { buildDaySeries, relativeTime, toDayBins } from "../lib/format";
import { computeHealth, riskTrend } from "../lib/health";
import type { IssueRow, RecentPRRow } from "../api/types";
import { useTranslation } from "react-i18next";
import { valueLabel } from "../lib/labels";

function RecentPRs({ owner, repo, prs }: { owner: string; repo: string; prs: RecentPRRow[] }) {
  const { t } = useTranslation();
  if (prs.length === 0) {
    return <EmptyState title={t("repo.noReviews")} hint={t("repo.noReviewsHint")} />;
  }
  return (
    <div className="tl">
      {prs.map((pr) => {
        const worst = (pr.worst_severity ?? "").toLowerCase();
        const sevCls =
          worst === "critical"
            ? "sev-critical"
            : worst === "major"
              ? "sev-major"
              : worst === "minor"
                ? "sev-minor"
                : pr.latest_approval === "approve"
                  ? "approve"
                  : "";
        return (
          <div className={`tl-item ${sevCls}`} key={pr.number}>
            <div className="when">{relativeTime(pr.latest_at)}</div>
            <div className="dot" />
            <div className="body">
              <div className="row1">
                <Link className="title" to={`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pr/${pr.number}`}>
                  {pr.title ?? `#${pr.number}`}
                </Link>
                <span className="mono muted">#{pr.number}</span>
              </div>
              <div className="row2">
                <RiskBadge level={pr.latest_risk_level} score={pr.latest_risk_score} />
                <ApprovalBadge approval={pr.latest_approval} />
                {pr.total_findings > 0 ? (
                  <span className="chip neutral tnum">
                    {t("chart.findings", { count: pr.total_findings })}
                  </span>
                ) : (
                  <span className="chip muted uppercase">{t("overview.clean")}</span>
                )}
                {pr.review_count > 1 ? (
                  <span className="chip muted uppercase" title={t("repo.iterations", { count: pr.review_count })}>
                    {t("repo.reviewTimes", { count: pr.review_count })}
                  </span>
                ) : null}
                {pr.author ? <span className="mono author">@{pr.author}</span> : null}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function RecentIssues({ issues }: { issues: IssueRow[] }) {
  const { t } = useTranslation();
  if (issues.length === 0) {
    return <EmptyState title={t("repo.noIssues")} hint={t("repo.noIssuesHint")} />;
  }
  return (
    <div className="tl">
      {issues.map((iss) => {
        const when = iss.last_action_at ?? iss.first_seen_at;
        return (
          <div className="tl-item" key={iss.number}>
            <div className="when">{relativeTime(when)}</div>
            <div className="dot" />
            <div className="body">
              <div className="row1">
                <span className="title">{iss.title ?? `#${iss.number}`}</span>
                <span className="mono muted">#{iss.number}</span>
              </div>
              <div className="row2">
                {iss.state ? <span className={`chip ${iss.state === "open" ? "good" : "muted"} uppercase`}>{valueLabel(t, "prState", iss.state)}</span> : null}
                {iss.last_action_kind ? (
                  <span className="chip neutral uppercase">{iss.last_action_kind.replace(/_/g, " ")}</span>
                ) : (
                  <span className="chip muted uppercase">{t("repo.noAction")}</span>
                )}
                {iss.comment_count > 0 ? (
                  <span className="chip muted tnum">
                    {t("counts.comments", { count: iss.comment_count })}
                  </span>
                ) : null}
                {iss.author ? <span className="mono author">@{iss.author}</span> : null}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function RepoDetailPage() {
  const { t } = useTranslation();
  const params = useParams();
  const owner = params.owner ?? "";
  const repo = params.repo ?? "";
  const query = useRepoDetail(owner, repo);
  const { capabilities } = useAuth();

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.repos"), to: "/overview" }, { label: `${owner}/${repo}` }]} />
      <QueryBoundary query={query} loadingLabel={t("repo.loading")}>
        {(a) => {
          const activity = buildDaySeries(toDayBins(a.activity), 30);
          const findingsTotal = activity.reduce((n, d) => n + d.critical + d.major + d.minor + d.nit, 0);
          const activeDays = activity.filter((d) => d.reviews > 0).length;
          const latestPR = a.prs[0] ?? null;
          const hotPathsMax = Math.max(1, ...a.hotPaths.map((p) => p.total));

          const approveN = a.approvalMix.find((m) => (m.approval ?? "").toLowerCase() === "approve")?.count ?? 0;
          const changesN = a.approvalMix.find((m) => (m.approval ?? "").toLowerCase() === "request_changes")?.count ?? 0;
          const commentN =
            a.approvalMix.find((m) => ["comment", "commented", ""].includes((m.approval ?? "").toLowerCase()))?.count ?? 0;
          const approvalTotal = approveN + changesN + commentN;
          const criticalTotal = activity.reduce((n, d) => n + d.critical, 0);
          const health = computeHealth({
            prsReviewed: approvalTotal,
            approved: approveN,
            changesRequested: changesN,
            pending: commentN,
            findings: findingsTotal,
            critical: criticalTotal,
            riskTrend: riskTrend(a.sparkline.map((p) => p.risk_score)),
          });

          return (
            <>
              <PageHeader
                title={`${owner}/${repo}`}
                subtitle={
                  latestPR
                    ? t("repo.lastReview", { when: relativeTime(latestPR.latest_at), count: latestPR.total_findings })
                    : t("health.noReviews")
                }
                right={
                  <>
                    <GradeBadge health={health} size="lg" />
                    {latestPR ? <RiskBadge level={latestPR.latest_risk_level} score={latestPR.latest_risk_score} /> : null}
                    <a
                      href={`https://github.com/${owner}/${repo}`}
                      className="btn btn-ghost"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <GithubIcon />
                      {t("actions.openInGithub")}
                    </a>
                  </>
                }
              />

              {latestPR ? <ActionBar owner={owner} repo={repo} number={latestPR.number} variant="repo" /> : null}

              <div className="grid hero" style={{ marginBottom: 16 }}>
                <Card
                  title={t("repo.findings30")}
                  subtitle={t("repo.acrossDays", { findings: findingsTotal, count: activeDays })}
                  bodyClass="chart"
                >
                  <StackedSeverityBar
                    series={activity}
                    hrefForSeverity={(s) => `/findings?${new URLSearchParams({ severity: s, repo: `${owner}/${repo}` }).toString()}`}
                  />
                </Card>
                <div className="grid stack">
                  <Card title={t("repo.risk90")} subtitle={t("counts.reviews", { count: a.sparkline.length })} bodyClass="chart">
                    <RiskLine
                      points={a.sparkline}
                      hrefForPoint={(p) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pr/${p.number}`}
                    />
                  </Card>
                  <Card title={t("repo.approvalMix")}>
                    {approvalTotal === 0 ? (
                      <EmptyState title={t("health.noReviews")} hint={t("repo.approvalEmpty")} />
                    ) : (
                      <Donut
                        slices={[
                          { label: t("health.changesRequested"), value: changesN, color: "var(--sev-crit)" },
                          { label: t("repo.commented"), value: commentN, color: "var(--neutral-swatch)" },
                          { label: t("health.approved"), value: approveN, color: "var(--good)" },
                        ]}
                      />
                    )}
                  </Card>
                </div>
              </div>

              <div className="grid two" style={{ marginBottom: 16 }}>
                <Card title={t("repo.hotPaths")} subtitle={t("repo.hotPathsSubtitle")} bodyClass="flush">
                  {a.hotPaths.length === 0 ? (
                    <EmptyState title={t("common.noHotPaths")} hint={t("repo.noHotPathsHint")} />
                  ) : (
                    a.hotPaths.map((p) => (
                      <Hbar key={p.path} label={p.path} critical={p.critical} major={p.major} total={p.total} max={hotPathsMax} />
                    ))
                  )}
                </Card>
                <Card title={t("repo.topRules")} subtitle={t("repo.allTime")} bodyClass="flush">
                  {a.topRules.length === 0 ? (
                    <EmptyState title={t("repo.noRules")} hint={t("repo.noRulesHint")} />
                  ) : (
                    <table className="tbl">
                      <thead>
                        <tr>
                          <th>{t("columns.rule")}</th>
                          <th>{t("columns.source")}</th>
                          <th className="num">{t("columns.hits")}</th>
                          <th className="right">{t("repo.example")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {a.topRules.map((r, i) => (
                          <tr key={i}>
                            <td className="mono cell-primary" data-label={t("columns.rule")}>{r.rule_name}</td>
                            <td className="muted" data-label={t("columns.source")}>{valueLabel(t, "source", r.source)}</td>
                            <td className="num strong" data-label={t("columns.hits")}>{r.hits}</td>
                            <td className="right" data-label={t("repo.example")}>
                              {r.example_pr ? (
                                <Link
                                  className="link mono"
                                  to={`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pr/${r.example_pr}`}
                                >
                                  #{r.example_pr}
                                </Link>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </Card>
              </div>

              <Card title={t("common.recentPrs")} subtitle={t("repo.latest", { total: a.prs.length })} bodyClass="flush">
                <RecentPRs owner={owner} repo={repo} prs={a.prs} />
              </Card>

              <div style={{ marginTop: 16 }}>
                <Card
                  title={t("repo.recentIssues")}
                  subtitle={a.issues.length > 0 ? t("repo.tracked", { count: a.issues.length }) : t("repo.issuesEmpty")}
                  bodyClass="flush"
                >
                  <RecentIssues issues={a.issues} />
                </Card>
              </div>

              <div className="grid two" style={{ marginTop: 16 }}>
                <Card title={t("repo.learnings", { total: a.learnings.length })} subtitle={t("repo.learningsSubtitle", { command: "@bot learn" })} bodyClass="flush">
                  {a.learnings.length === 0 ? (
                    <EmptyState title={t("repo.noLearnings")} hint={t("repo.noLearningsHint", { command: "@bot learn" })} />
                  ) : (
                    <ul style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: 420, overflow: "auto" }}>
                      {a.learnings.map((l) => (
                        <li
                          key={l.id}
                          style={{
                            display: "grid",
                            gridTemplateColumns: "68px 1fr",
                            gap: 12,
                            padding: "10px 14px",
                            borderBottom: "1px solid var(--line-soft)",
                            fontSize: 13,
                            alignItems: "start",
                          }}
                        >
                          <span className="mono muted" style={{ fontSize: 10.5, paddingTop: 2 }}>
                            {relativeTime(l.createdAt)}
                          </span>
                          <div style={{ minWidth: 0 }}>
                            {l.path ? (
                              <div className="mono muted" style={{ fontSize: 11, marginBottom: 3 }}>
                                {l.path}
                              </div>
                            ) : null}
                            <div style={{ color: "var(--text-1)", wordBreak: "break-word" }}>{l.content}</div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
                <Card
                  title=".diffsentry.yaml"
                  subtitle={a.config === null ? t("repo.configDefaults") : t("repo.configEnforced")}
                  right={
                    <Link
                      className="btn btn-ghost"
                      to={`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/config`}
                    >
                      {t("common.edit")}
                    </Link>
                  }
                >
                  {a.config === null ? (
                    <EmptyState title={t("repo.usingDefaults")} hint={t("repo.noConfig", { file: ".diffsentry.yaml" })} />
                  ) : (
                    <pre
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        color: "var(--text-1)",
                        background: "var(--bg-deep)",
                        border: "1px solid var(--line)",
                        borderRadius: 6,
                        padding: 12,
                        maxHeight: 320,
                        overflow: "auto",
                        margin: 0,
                        whiteSpace: "pre",
                      }}
                    >
                      {a.config}
                    </pre>
                  )}
                </Card>
              </div>

              {capabilities.manageConfig ? (
                <div style={{ marginTop: 16 }}>
                  <RepoSettingsCard owner={owner} repo={repo} />
                </div>
              ) : null}
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}
