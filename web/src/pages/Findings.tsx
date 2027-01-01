import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useFindings } from "../api/hooks";
import { Breadcrumbs } from "../components/Shell";
import { Card, PageHeader } from "../components/primitives";
import { SeverityBadge, TriageBadge } from "../components/badges";
import { TriageMenu } from "../components/TriageControls";
import { useAuth } from "../auth/useAuth";
import { EmptySearchArt, EmptyState, QueryBoundary, SkeletonTable } from "../components/states";
import { relativeTime } from "../lib/format";
import type { FindingExplorerRow } from "../api/types";
import { useTranslation } from "react-i18next";
import { valueLabel } from "../lib/labels";

const PAGE = 100;

export function FindingsPage() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const { capabilities } = useAuth();
  const offset = Math.max(Number.parseInt(params.get("offset") ?? "0", 10) || 0, 0);

  const query = useFindings({
    severity: params.get("severity") ?? undefined,
    source: params.get("source") ?? undefined,
    repo: params.get("repo") ?? undefined,
    q: params.get("q") ?? undefined,
    fingerprint: params.get("fingerprint") ?? undefined,
    triage: params.get("triage") ?? undefined,
    age: params.get("age") ?? undefined,
    limit: PAGE,
    offset,
  });

  // Local form state seeded from the URL so typing doesn't refetch on each key.
  const [form, setForm] = useState(() => ({
    severity: params.get("severity") ?? "",
    source: params.get("source") ?? "",
    repo: params.get("repo") ?? "",
    q: params.get("q") ?? "",
    triage: params.get("triage") ?? "",
    age: params.get("age") ?? "",
  }));

  // Bulk-select state — finding ids checked for a bulk triage action.
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const clearSelection = () => setSelected(new Set());
  const toggleOne = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = (rows: FindingExplorerRow[]) =>
    setSelected((prev) => {
      const allSelected = rows.length > 0 && rows.every((r) => prev.has(r.id));
      if (allSelected) return new Set();
      return new Set(rows.map((r) => r.id));
    });

  const apply = (e: React.FormEvent) => {
    e.preventDefault();
    const next = new URLSearchParams();
    if (form.severity) next.set("severity", form.severity);
    if (form.source) next.set("source", form.source);
    if (form.repo.trim()) next.set("repo", form.repo.trim());
    if (form.q.trim()) next.set("q", form.q.trim());
    if (form.triage) next.set("triage", form.triage);
    if (form.age) next.set("age", form.age);
    const fp = params.get("fingerprint");
    if (fp) next.set("fingerprint", fp);
    clearSelection();
    setParams(next);
  };

  const reset = () => {
    setForm({ severity: "", source: "", repo: "", q: "", triage: "", age: "" });
    clearSelection();
    setParams(new URLSearchParams());
  };

  const setOffset = (o: number) => {
    const next = new URLSearchParams(params);
    if (o <= 0) next.delete("offset");
    else next.set("offset", String(o));
    clearSelection();
    setParams(next);
  };

  const fingerprint = params.get("fingerprint");

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.findings") }]} />
      <PageHeader
        title={t("nav.findings")}
        subtitle={t("findings.subtitle")}
        right={
          <Link
            className="btn btn-primary"
            to={params.toString() ? `/findings/triage?${params.toString()}` : "/findings/triage"}
          >
            {t("findings.triageMode")}
          </Link>
        }
      />

      {fingerprint ? (
        <div style={{ marginBottom: 14 }}>
          <span className="chip accent">{t("findings.fingerprint", { id: fingerprint.slice(0, 12) })}</span>{" "}
          <button
            className="btn btn-link"
            onClick={() => {
              const next = new URLSearchParams(params);
              next.delete("fingerprint");
              setParams(next);
            }}
          >
            {t("findings.clear")}
          </button>
        </div>
      ) : null}

      <form onSubmit={apply} className="card" style={{ marginBottom: 16 }}>
        <div className="filterbar">
          <label className="field">
            {t("columns.severity")}
            <select value={form.severity} onChange={(e) => setForm({ ...form, severity: e.target.value })}>
              <option value="">{t("findings.any")}</option>
              <option value="critical">{t("severity.critical")}</option>
              <option value="major">{t("severity.major")}</option>
              <option value="minor">{t("severity.minor")}</option>
              <option value="nit">{t("severity.nit")}</option>
            </select>
          </label>
          <label className="field">
            {t("columns.source")}
            <select value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>
              <option value="">{t("findings.any")}</option>
              <option value="ai">{t("source.ai")}</option>
              <option value="safety">{t("source.safety")}</option>
              <option value="builtin">{t("source.builtin")}</option>
              <option value="custom">{t("source.custom")}</option>
            </select>
          </label>
          <label className="field">
            {t("columns.repo")}
            <input value={form.repo} onChange={(e) => setForm({ ...form, repo: e.target.value })} placeholder={t("common.ownerRepo")} />
          </label>
          <label className="field wide">
            {t("findings.searchLabel")}
            <input value={form.q} onChange={(e) => setForm({ ...form, q: e.target.value })} placeholder={t("findings.searchPlaceholder", { path: "src/server" })} />
          </label>
          <label className="field">
            {t("columns.triage")}
            <select value={form.triage} onChange={(e) => setForm({ ...form, triage: e.target.value })}>
              <option value="">{t("findings.any")}</option>
              <option value="untriaged">{t("triage.untriaged")}</option>
              <option value="accepted">{t("triage.accepted")}</option>
              <option value="dismissed">{t("triage.dismissed")}</option>
              <option value="snoozed">{t("triage.snoozed")}</option>
            </select>
          </label>
          <label className="field">
            {t("findings.age")}
            <select value={form.age} onChange={(e) => setForm({ ...form, age: e.target.value })}>
              <option value="">{t("findings.any")}</option>
              <option value="7">{t("counts.days", { count: 7 })}</option>
              <option value="30">{t("counts.days", { count: 30 })}</option>
              <option value="90">{t("counts.days", { count: 90 })}</option>
            </select>
          </label>
        </div>
        <div className="filter-foot">
          <span className="hint">{t("findings.applyHint")}</span>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="btn btn-link" onClick={reset}>
              {t("common.reset")}
            </button>
            <button type="submit" className="btn btn-primary">
              {t("findings.apply")}
            </button>
          </div>
        </div>
      </form>

      <QueryBoundary query={query} loadingLabel={t("common.loadingFindings")} skeleton={<SkeletonTable rows={8} cols={4} />}>
        {(data) => (
          <>
            {data.groups.length > 0 ? (
              <Card
                title={t("findings.recurring")}
                subtitle={t("findings.groups", { count: data.groups.length })}
                right={
                  <Link className="link" to="/findings/recurring">
                    {t("findings.recurringLink")}
                  </Link>
                }
                bodyClass="flush"
              >
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>{t("columns.severity")}</th>
                      <th>{t("columns.title")}</th>
                      <th className="num">{t("columns.occurrences")}</th>
                      <th className="num">{t("columns.repos")}</th>
                      <th className="right">{t("columns.lastSeen")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.groups.map((g) => (
                      <tr key={g.fingerprint}>
                        <td data-label={t("columns.severity")}>
                          <SeverityBadge severity={g.severity} />
                        </td>
                        <td className="cell-primary" data-label={t("columns.title")}>
                          <button
                            className="btn btn-link"
                            style={{ padding: 0, color: "var(--accent-bright)" }}
                            onClick={() => {
                              const next = new URLSearchParams(params);
                              next.set("fingerprint", g.fingerprint);
                              next.delete("offset");
                              setParams(next);
                            }}
                          >
                            {g.title ?? t("findings.untitled")}
                          </button>
                        </td>
                        <td className="num strong" data-label={t("columns.occurrences")}>{g.occurrences}</td>
                        <td className="num" data-label={t("columns.repos")}>{g.repos}</td>
                        <td className="right muted" data-label={t("columns.lastSeen")}>{relativeTime(g.last_seen)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            ) : null}

            <div style={{ marginTop: data.groups.length > 0 ? 16 : 0 }}>
              <Card
                title={t("findings.all")}
                subtitle={t("findings.matches", { count: data.total })}
                right={
                  capabilities.triageFindings && selected.size > 0 ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                      <span className="chip accent">{t("findings.selected", { count: selected.size })}</span>
                      <TriageMenu
                        target={{ kind: "bulk", ids: [...selected] }}
                        label={t("findings.triageSelected")}
                        variant="primary"
                        onDone={clearSelection}
                      />
                      <button className="btn btn-link" onClick={clearSelection}>
                        {t("findings.clear")}
                      </button>
                    </span>
                  ) : undefined
                }
                bodyClass="flush"
              >
                {data.rows.length === 0 ? (
                  <EmptyState
                    illustration={<EmptySearchArt />}
                    title={t("findings.empty")}
                    hint={t("findings.emptyHint")}
                    action={
                      <button type="button" className="btn btn-primary" onClick={reset}>
                        {t("findings.clearFilters")}
                      </button>
                    }
                  />
                ) : (
                  <>
                    <table className="tbl rail">
                      <thead>
                        <tr>
                          {capabilities.triageFindings ? (
                            <th style={{ width: 28 }}>
                              <label className="check-tap">
                                <input
                                  type="checkbox"
                                  aria-label={t("findings.selectAll")}
                                  checked={data.rows.length > 0 && data.rows.every((r) => selected.has(r.id))}
                                  onChange={() => toggleAll(data.rows)}
                                />
                              </label>
                            </th>
                          ) : null}
                          <th>{t("columns.severity")}</th>
                          <th>{t("columns.repo")}</th>
                          <th>{t("columns.pr")}</th>
                          <th>{t("columns.location")}</th>
                          <th>{t("columns.title")}</th>
                          <th>{t("columns.source")}</th>
                          <th>{t("columns.triage")}</th>
                          <th className="right">{t("columns.when")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.rows.map((f) => (
                          <tr key={f.id} data-sev={(f.severity ?? "").toLowerCase()}>
                            {capabilities.triageFindings ? (
                              <td className="cell-select" data-label={t("findings.select")}>
                                <label className="check-tap">
                                  <input
                                    type="checkbox"
                                    aria-label={t("findings.selectOne", { id: f.id })}
                                    checked={selected.has(f.id)}
                                    onChange={() => toggleOne(f.id)}
                                  />
                                </label>
                              </td>
                            ) : null}
                            <td data-label={t("columns.severity")}>
                              <SeverityBadge severity={f.severity} />
                            </td>
                            <td className="mono" data-label={t("columns.repo")}>
                              <Link className="link" to={`/repos/${encodeURIComponent(f.owner)}/${encodeURIComponent(f.repo)}`}>
                                {f.owner}/{f.repo}
                              </Link>
                            </td>
                            <td className="mono" data-label={t("columns.pr")}>
                              <Link
                                className="link"
                                to={`/repos/${encodeURIComponent(f.owner)}/${encodeURIComponent(f.repo)}/pr/${f.number}`}
                              >
                                #{f.number}
                              </Link>
                            </td>
                            <td className="mono" data-label={t("columns.location")}>
                              {f.path ?? ""}
                              {f.line ? <span className="line-num">:{f.line}</span> : null}
                            </td>
                            <td className="strong cell-primary" data-label={t("columns.title")}>{f.title ?? "—"}</td>
                            <td className="muted" data-label={t("columns.source")}>{f.source ? valueLabel(t, "source", f.source) : "—"}</td>
                            <td data-label={t("columns.triage")}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                <TriageBadge row={f} />
                                <TriageMenu target={{ kind: "single", id: f.id }} compact />
                              </div>
                            </td>
                            <td className="right muted" data-label={t("columns.when")}>{relativeTime(f.created_at)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="filter-foot">
                      <span className="hint">
                        {t("common.showing", { from: offset + 1, to: offset + data.rows.length, total: data.total })}
                      </span>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button
                          className="btn btn-ghost"
                          disabled={offset <= 0}
                          aria-disabled={offset <= 0}
                          onClick={() => setOffset(Math.max(0, offset - PAGE))}
                        >
                          {t("common.prev")}
                        </button>
                        <button
                          className="btn btn-ghost"
                          disabled={offset + data.rows.length >= data.total}
                          aria-disabled={offset + data.rows.length >= data.total}
                          onClick={() => setOffset(offset + PAGE)}
                        >
                          {t("common.next")}
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </Card>
            </div>
          </>
        )}
      </QueryBoundary>
    </>
  );
}
