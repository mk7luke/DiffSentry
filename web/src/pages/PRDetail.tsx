import { useCallback, useState } from "react";
import { useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { usePRDetail } from "../api/hooks";
import { Breadcrumbs } from "../components/Shell";
import { Card, PageHeader } from "../components/primitives";
import { ActionBar } from "../components/ActionBar";
import { ApprovalBadge, RiskBadge, SeverityBadge, TriageBadge } from "../components/badges";
import { TriageMenu } from "../components/TriageControls";
import { EmptyShieldArt, EmptyState, QueryBoundary } from "../components/states";
import { Markdown } from "../components/Markdown";
import { DiffViewer } from "../components/DiffViewer";
import { useEventStream, type StreamEnvelope } from "../realtime/useEventStream";
import { relativeTime } from "../lib/format";
import type { PRReviewRow } from "../api/types";
import { useTranslation } from "react-i18next";
import { valueLabel } from "../lib/labels";

function LatestReview({ latest }: { latest: PRReviewRow }) {
  const { t } = useTranslation();
  const [showRaw, setShowRaw] = useState(false);
  return (
    <>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <RiskBadge level={latest.risk_level} score={latest.risk_score} />
        <span className="chip neutral uppercase">{latest.profile ?? "—"}</span>
        <ApprovalBadge approval={latest.approval} />
      </div>
      <dl className="kv">
        <div>
          <dt>{t("pr.filesProcessed")}</dt>
          <dd>{latest.files_processed ?? 0}</dd>
        </div>
        <div>
          <dt>{t("columns.findings")}</dt>
          <dd>{latest.finding_count}</dd>
        </div>
        <div>
          <dt>{t("pr.skippedSimilar")}</dt>
          <dd>{latest.files_skipped_similar ?? 0}</dd>
        </div>
        <div>
          <dt>{t("pr.skippedTrivial")}</dt>
          <dd>{latest.files_skipped_trivial ?? 0}</dd>
        </div>
      </dl>
      {latest.summary ? (
        <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid var(--line-soft)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <div className="chip muted uppercase">{t("pr.summary")}</div>
            <button type="button" className="btn btn-link" style={{ fontSize: 11 }} onClick={() => setShowRaw((v) => !v)}>
              {t("pr.toggleRaw")}
            </button>
          </div>
          {showRaw ? (
            <pre
              className="mono"
              style={{ fontSize: 11.5, whiteSpace: "pre-wrap", color: "var(--text-1)", lineHeight: 1.55, maxHeight: 320, overflow: "auto", margin: 0 }}
            >
              {latest.summary}
            </pre>
          ) : (
            <Markdown source={latest.summary} maxHeight={320} />
          )}
        </div>
      ) : null}
    </>
  );
}

export function PRDetailPage() {
  const { t } = useTranslation();
  const params = useParams();
  const owner = params.owner ?? "";
  const repo = params.repo ?? "";
  const number = Number.parseInt(params.number ?? "", 10);
  const query = usePRDetail(owner, repo, number);
  const qc = useQueryClient();
  const [view, setView] = useState<"overview" | "diff">("overview");

  // Live updates: when a review for *this* PR finishes/fails or an action is
  // performed, refetch the detail so findings/events reflect it without a
  // manual refresh.
  const onEvent = useCallback(
    (env: StreamEnvelope) => {
      const p = env.payload as { owner?: string; repo?: string; number?: number };
      if (p.owner === owner && p.repo === repo && p.number === number) {
        void qc.invalidateQueries({ queryKey: ["pr", owner, repo, number] });
      }
    },
    [qc, owner, repo, number],
  );
  useEventStream(onEvent);

  return (
    <>
      <Breadcrumbs
        crumbs={[
          { label: t("nav.repos"), to: "/overview" },
          { label: `${owner}/${repo}`, to: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` },
          { label: `#${number}` },
        ]}
      />
      <QueryBoundary query={query} loadingLabel={t("pr.loading")}>
        {(a) => {
          const latestReviewId = a.latest?.id ?? null;
          return (
            <>
              <PageHeader
                title={a.pr?.title ?? t("chart.pr", { number: a.number })}
                subtitle={
                  <>
                    <span className="mono" style={{ color: "var(--text-2)" }}>
                      {owner}/{repo}
                    </span>{" "}
                    <span style={{ color: "var(--text-4)" }}>·</span> <span className="mono">#{a.number}</span>
                    {a.pr?.author ? (
                      <>
                        {" "}
                        <span style={{ color: "var(--text-4)" }}>·</span>{" "}
                        <span className="mono" style={{ color: "var(--accent-bright)" }}>
                          @{a.pr.author}
                        </span>
                      </>
                    ) : null}{" "}
                    {a.pr?.state ? <span className={`chip ${a.pr.state === "open" ? "good" : "muted"} uppercase`}>{valueLabel(t, "prState", a.pr.state)}</span> : null}
                  </>
                }
              />

              <ActionBar owner={owner} repo={repo} number={a.number} variant="pr" />

              <div className="prtabs" role="tablist" aria-label={t("pr.views")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "overview"}
                  className={`prtab${view === "overview" ? " active" : ""}`}
                  onClick={() => setView("overview")}
                >
                  {t("nav.overview")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={view === "diff"}
                  className={`prtab${view === "diff" ? " active" : ""}`}
                  onClick={() => setView("diff")}
                >
                  {t("pr.diff")}
                  {a.findings.length > 0 ? <span className="prtab-count">{a.findings.length}</span> : null}
                </button>
              </div>

              {view === "diff" ? (
                <DiffViewer owner={owner} repo={repo} number={a.number} />
              ) : (
                <div className="grid stack">
                {a.latest ? (
                  <Card title={t("pr.latestReview")} subtitle={`${(a.latest.sha ?? "").slice(0, 7)} · ${relativeTime(a.latest.created_at)}`}>
                    <LatestReview latest={a.latest} />
                  </Card>
                ) : (
                  <Card>
                    <EmptyState title={t("pr.noReviews")} hint={t("pr.noReviewsHint")} />
                  </Card>
                )}

                <Card
                  title={t("columns.findings")}
                  subtitle={
                    a.findings.length > 0
                      ? t("pr.across", { findings: a.findings.length, count: a.reviews.length })
                      : undefined
                  }
                  bodyClass="flush"
                >
                  {a.findings.length === 0 ? (
                    <EmptyState
                      illustration={<EmptyShieldArt />}
                      title={t("pr.clear")}
                      hint={t("pr.clearHint")}
                    />
                  ) : (
                    <table className="tbl rail">
                      <thead>
                        <tr>
                          <th>{t("columns.severity")}</th>
                          <th>{t("columns.location")}</th>
                          <th>{t("columns.title")}</th>
                          <th>{t("columns.review")}</th>
                          <th>{t("columns.source")}</th>
                          <th>{t("columns.triage")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {a.findings.map((f) => {
                          const isLatest = latestReviewId !== null && f.review_id === latestReviewId;
                          const sha = (f.review_sha ?? "").slice(0, 7);
                          return (
                            <tr key={f.id} data-sev={(f.severity ?? "").toLowerCase()}>
                              <td data-label={t("columns.severity")}>
                                <SeverityBadge severity={f.severity} />
                              </td>
                              <td className="mono" data-label={t("columns.location")}>
                                {f.path ?? ""}
                                {f.line ? <span className="line-num">:{f.line}</span> : null}
                              </td>
                              <td className="cell-primary">
                                <div className="strong">{f.title ?? "—"}</div>
                                {f.body ? (
                                  <details style={{ marginTop: 4 }}>
                                    <summary style={{ fontSize: 11, color: "var(--text-3)", cursor: "pointer" }}>{t("pr.showBody")}</summary>
                                    <div style={{ marginTop: 8, paddingLeft: 12, borderLeft: "2px solid var(--line)" }}>
                                      <Markdown source={f.body.slice(0, 4000)} />
                                    </div>
                                  </details>
                                ) : null}
                              </td>
                              <td className="nowrap" data-label={t("columns.review")}>
                                <span className="mono" style={{ color: isLatest ? "var(--accent-bright)" : "var(--text-3)" }} title={f.review_at}>
                                  {sha || "—"}
                                </span>
                                {isLatest ? (
                                  <span className="chip muted uppercase" style={{ marginLeft: 4 }}>
                                    {t("pr.latest")}
                                  </span>
                                ) : (
                                  <span className="muted" style={{ fontSize: 10.5, marginLeft: 4 }}>
                                    {relativeTime(f.review_at)}
                                  </span>
                                )}
                              </td>
                              <td className="muted" data-label={t("columns.source")}>{f.source ? valueLabel(t, "source", f.source) : "—"}</td>
                              <td data-label={t("columns.triage")}>
                                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                  <TriageBadge row={f} />
                                  <TriageMenu target={{ kind: "single", id: f.id }} compact />
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </Card>

                {a.reviews.length > 1 ? (
                  <Card title={t("pr.allReviews", { total: a.reviews.length })} bodyClass="flush">
                    <table className="tbl">
                      <thead>
                        <tr>
                          <th className="right">{t("columns.when")}</th>
                          <th>{t("pr.sha")}</th>
                          <th>{t("columns.profile")}</th>
                          <th>{t("columns.risk")}</th>
                          <th className="num">{t("columns.findings")}</th>
                          <th>{t("columns.approval")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {a.reviews.map((rv) => (
                          <tr key={rv.id}>
                            <td className="right muted" data-label={t("columns.when")}>{relativeTime(rv.created_at)}</td>
                            <td className="mono" style={{ color: "var(--accent-bright)" }} data-label={t("pr.sha")}>
                              {(rv.sha ?? "").slice(0, 7)}
                            </td>
                            <td className="muted" data-label={t("columns.profile")}>{rv.profile ?? "—"}</td>
                            <td data-label={t("columns.risk")}>
                              <RiskBadge level={rv.risk_level} score={rv.risk_score} />
                            </td>
                            <td className={`num ${rv.finding_count > 0 ? "strong" : "zero"}`} data-label={t("columns.findings")}>{rv.finding_count}</td>
                            <td data-label={t("columns.approval")}>
                              <ApprovalBadge approval={rv.approval} />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </Card>
                ) : null}

                <Card title={t("columns.events")} subtitle={t("pr.recentEvents", { count: a.events.length })} bodyClass="flush">
                  {a.events.length === 0 ? (
                    <EmptyState title={t("pr.noEvents")} hint={t("pr.noEventsHint")} />
                  ) : (
                    <ul style={{ listStyle: "none", margin: 0, padding: 0, maxHeight: 380, overflow: "auto" }}>
                      {a.events.map((ev) => (
                        <li
                          key={ev.id}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            padding: "7px 14px",
                            borderBottom: "1px solid var(--line-soft)",
                            fontSize: 12.5,
                          }}
                        >
                          <span className="mono" style={{ color: "var(--text-1)" }}>
                            {ev.kind}
                          </span>
                          <span className="mono muted" style={{ fontSize: 10.5 }}>
                            {relativeTime(ev.ts)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
                </div>
              )}
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}
