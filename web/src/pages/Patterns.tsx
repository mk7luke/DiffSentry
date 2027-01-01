import { Link } from "react-router";
import { usePatterns } from "../api/hooks";
import { Breadcrumbs } from "../components/Shell";
import { Card, Metric, PageHeader } from "../components/primitives";
import { EmptyState, QueryBoundary } from "../components/states";
import { formatNumber, relativeTime } from "../lib/format";
import { useTranslation } from "react-i18next";
import { valueLabel } from "../lib/labels";

export function PatternsPage() {
  const { t } = useTranslation();
  const query = usePatterns();
  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.patterns") }]} />
      <PageHeader title={t("nav.patterns")} subtitle={t("patterns.subtitle")} />
      <QueryBoundary query={query} loadingLabel={t("patterns.loading")}>
        {(data) => {
          const rules = data.rules;
          const total = rules.reduce((n, r) => n + r.hits_total, 0);
          const last30 = rules.reduce((n, r) => n + r.hits_30d, 0);
          const distinct = new Set(rules.map((r) => r.rule_name)).size;
          return (
            <>
              <div className="grid three" style={{ marginBottom: 16 }}>
                <Metric label={t("patterns.totalHits")} value={formatNumber(total)} />
                <Metric label={t("patterns.hits30")} value={formatNumber(last30)} />
                <Metric label={t("patterns.distinct")} value={distinct} />
              </div>
              <Card title={t("patterns.ruleHits")} subtitle={t("patterns.combinations", { count: rules.length })} bodyClass="flush">
                {rules.length === 0 ? (
                  <EmptyState title={t("patterns.empty")} hint={t("patterns.emptyHint")} />
                ) : (
                  <table className="tbl">
                    <thead>
                      <tr>
                        <th>{t("columns.rule")}</th>
                        <th>{t("columns.source")}</th>
                        <th>{t("columns.repo")}</th>
                        <th className="num">{t("patterns.col30")}</th>
                        <th className="num">{t("patterns.colTotal")}</th>
                        <th className="right">{t("patterns.lastHit")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rules.map((r, i) => (
                        <tr key={i}>
                          <td className="mono strong cell-primary" data-label={t("columns.rule")}>{r.rule_name}</td>
                          <td className="muted" data-label={t("columns.source")}>{valueLabel(t, "source", r.source)}</td>
                          <td className="mono" data-label={t("columns.repo")}>
                            <Link className="link" to={`/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`}>
                              {r.owner}/{r.repo}
                            </Link>
                          </td>
                          <td className={`num ${r.hits_30d > 0 ? "strong" : "zero"}`} data-label={t("patterns.col30")}>{r.hits_30d}</td>
                          <td className="num" data-label={t("patterns.colTotal")}>{r.hits_total}</td>
                          <td className="right muted" data-label={t("patterns.lastHit")}>{r.last_hit ? relativeTime(r.last_hit) : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Card>
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}
