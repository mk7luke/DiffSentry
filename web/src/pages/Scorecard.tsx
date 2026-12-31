import { Link } from "react-router";
import { useScorecard } from "../api/hooks";
import type { ScorecardRow } from "../api/types";
import { Breadcrumbs } from "../components/Shell";
import { Card, Metric, PageHeader } from "../components/primitives";
import { EmptyState, QueryBoundary } from "../components/states";
import { formatNumber, relativeTime } from "../lib/format";
import { useTranslation } from "react-i18next";
import { valueLabel } from "../lib/labels";

const DAYS = 90;

/**
 * A rate off three samples reads as authority and isn't one, so it isn't shown
 * until there are enough judgements to mean something.
 */
const MIN_JUDGED_FOR_RATE = 5;

function confirmedRate(r: ScorecardRow): string {
  const judged = r.accepted + r.dismissed;
  if (judged < MIN_JUDGED_FOR_RATE) return "—";
  return `${Math.round((r.accepted / judged) * 100)}%`;
}

export function ScorecardPage() {
  const { t } = useTranslation();
  const query = useScorecard(DAYS);
  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.scorecard") }]} />
      <PageHeader
        title={t("nav.scorecard")}
        subtitle={t("scorecard.subtitle", { count: DAYS })}
      />
      <QueryBoundary query={query} loadingLabel={t("scorecard.loading")}>
        {(data) => {
          const rows = data.rows;
          const sum = (pick: (r: ScorecardRow) => number) => rows.reduce((n, r) => n + pick(r), 0);
          const total = sum((r) => r.total);
          const accepted = sum((r) => r.accepted);
          const dismissed = sum((r) => r.dismissed);
          const judged = accepted + dismissed;
          return (
            <>
              <div className="grid four" style={{ marginBottom: 16 }}>
                <Metric label={t("scorecard.findingsDays", { days: DAYS })} value={formatNumber(total)} />
                <Metric label={t("scorecard.judged")} value={formatNumber(judged)} />
                <Metric
                  label={t("scorecard.confirmed")}
                  value={judged >= MIN_JUDGED_FOR_RATE ? `${Math.round((accepted / judged) * 100)}%` : "—"}
                />
                <Metric label={t("scorecard.cacheHits")} value={formatNumber(data.cache.hits)} />
              </div>

              <Card
                title={t("scorecard.outcomes")}
                subtitle={t("scorecard.buckets", { count: rows.length })}
                bodyClass="flush"
              >
                {rows.length === 0 ? (
                  <EmptyState
                    title={t("scorecard.empty")}
                    hint={t("scorecard.emptyHint")}
                  />
                ) : (
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>{t("columns.repo")}</th>
                        <th>{t("columns.source")}</th>
                        <th>{t("columns.severity")}</th>
                        <th className="num">{t("scorecard.raised")}</th>
                        <th className="num">{t("scorecard.confirmed")}</th>
                        <th className="num">{t("scorecard.dismissed")}</th>
                        <th className="num">{t("scorecard.snoozed")}</th>
                        <th className="num">{t("scorecard.unjudged")}</th>
                        <th className="right">{t("scorecard.rate")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, i) => (
                        <tr key={i}>
                          <td className="mono cell-primary" data-label={t("columns.repo")}>
                            <Link className="link" to={`/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`}>
                              {r.owner}/{r.repo}
                            </Link>
                          </td>
                          <td className="muted" data-label={t("columns.source")}>{valueLabel(t, "source", r.source)}</td>
                          <td data-label={t("columns.severity")}>{valueLabel(t, "severity", r.severity)}</td>
                          <td className="num strong" data-label={t("scorecard.raised")}>{r.total}</td>
                          <td className={`num ${r.accepted > 0 ? "strong" : "zero"}`} data-label={t("scorecard.confirmed")}>{r.accepted}</td>
                          <td className={`num ${r.dismissed > 0 ? "strong" : "zero"}`} data-label={t("scorecard.dismissed")}>{r.dismissed}</td>
                          <td className={`num ${r.snoozed > 0 ? "" : "zero"}`} data-label={t("scorecard.snoozed")}>{r.snoozed}</td>
                          <td className="num muted" data-label={t("scorecard.unjudged")}>{r.untriaged}</td>
                          <td className="right" data-label={t("scorecard.rate")}>{confirmedRate(r)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>

              <Card
                title={t("scorecard.cache")}
                subtitle={t("scorecard.cacheSubtitle")}
              >
                <div className="grid three">
                  <Metric label={t("scorecard.cached")} value={formatNumber(data.cache.rows)} />
                  <Metric label={t("scorecard.skipped")} value={formatNumber(data.cache.hits)} />
                  <Metric label={t("scorecard.oldest")} value={data.cache.oldest ? relativeTime(data.cache.oldest) : "—"} />
                </div>
              </Card>
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}
