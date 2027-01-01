import { Link, useSearchParams } from "react-router";
import { useRecurring } from "../api/hooks";
import { Breadcrumbs } from "../components/Shell";
import { Card, Chip, PageHeader } from "../components/primitives";
import { SeverityBadge } from "../components/badges";
import { TriageMenu } from "../components/TriageControls";
import { EmptyState, QueryBoundary } from "../components/states";
import { relativeTime } from "../lib/format";
import type { RecurringFindingRow } from "../api/types";
import { useTranslation } from "react-i18next";

// Recurring findings — fingerprints ranked by how often they reappear, with a
// per-class triage rollup so a whole class can be accepted or dismissed at once.

type RollupBit = { tone: "good" | "danger" | "warn" | "muted"; n: number; state: "accepted" | "dismissed" | "snoozed" | "untriaged" };

function TriageRollup({ row }: { row: RecurringFindingRow }) {
  const { t } = useTranslation();
  const all: RollupBit[] = [
    { tone: "good", n: row.accepted_count, state: "accepted" },
    { tone: "danger", n: row.dismissed_count, state: "dismissed" },
    { tone: "warn", n: row.snoozed_count, state: "snoozed" },
    { tone: "muted", n: row.untriaged_count, state: "untriaged" },
  ];
  const bits = all.filter((b) => b.n > 0);
  if (bits.length === 0) return <span className="muted">—</span>;
  return (
    <span style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
      {bits.map((b) => (
        <Chip key={b.state} tone={b.tone} title={t(`recurring.${b.state}`, { count: b.n })}>
          {t(`recurring.${b.state}`, { count: b.n })}
        </Chip>
      ))}
    </span>
  );
}

export function RecurringPage() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const query = useRecurring({
    severity: params.get("severity") ?? undefined,
    repo: params.get("repo") ?? undefined,
    triage: params.get("triage") ?? undefined,
    age: params.get("age") ?? undefined,
    limit: 100,
  });

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.findings"), to: "/findings" }, { label: t("nav.recurring") }]} />
      <PageHeader
        title={t("findings.recurring")}
        subtitle={t("recurring.subtitle")}
      />

      <QueryBoundary query={query} loadingLabel={t("recurring.loading")}>
        {(data) => (
          <Card title={t("recurring.classes")} subtitle={t("recurring.fingerprints", { count: data.rows.length })} bodyClass="flush">
            {data.rows.length === 0 ? (
              <EmptyState title={t("recurring.empty")} hint={t("recurring.emptyHint")} />
            ) : (
              <table className="tbl rail">
                <thead>
                  <tr>
                    <th>{t("columns.severity")}</th>
                    <th>{t("columns.title")}</th>
                    <th className="num">{t("columns.occurrences")}</th>
                    <th className="num">{t("columns.prs")}</th>
                    <th className="num">{t("columns.repos")}</th>
                    <th>{t("columns.triage")}</th>
                    <th className="right">{t("recurring.firstLast")}</th>
                    <th className="right">{t("recurring.classAction")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((g) => (
                    <tr key={g.fingerprint} data-sev={(g.severity ?? "").toLowerCase()}>
                      <td>
                        <SeverityBadge severity={g.severity} />
                      </td>
                      <td>
                        <Link className="link" to={`/findings?fingerprint=${encodeURIComponent(g.fingerprint)}`}>
                          {g.title ?? t("findings.untitled")}
                        </Link>
                        <div className="mono" style={{ fontSize: 10.5, color: "var(--text-4)" }}>
                          {g.fingerprint.slice(0, 16)}…
                        </div>
                      </td>
                      <td className="num strong">{g.occurrences}</td>
                      <td className="num">{g.prs}</td>
                      <td className="num">{g.repos}</td>
                      <td>
                        <TriageRollup row={g} />
                      </td>
                      <td className="right muted nowrap" title={`${g.first_seen} → ${g.last_seen}`}>
                        {relativeTime(g.first_seen)} → {relativeTime(g.last_seen)}
                      </td>
                      <td className="right">
                        <TriageMenu target={{ kind: "class", fingerprint: g.fingerprint }} label={t("recurring.triageClass")} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        )}
      </QueryBoundary>
    </>
  );
}
