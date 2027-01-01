import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useCost, useSetBudget } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card, Chip, Metric, PageHeader } from "../components/primitives";
import { BudgetGauge, Donut, StackedBar, assignColors, type StackedDay } from "../components/charts";
import { EmptyState, QueryBoundary } from "../components/states";
import { ApiError } from "../api/client";
import { formatNumber, formatTokens, formatUsd, relativeTime } from "../lib/format";
import type { CostDailyModelRow, CostResponse } from "../api/types";

const RANGES = ["7d", "30d", "90d", "mtd"];

/** Number of day-columns a rolling range should span. */
function rollingDays(range: string): number {
  const m = /^(\d+)d$/.exec(range);
  return m ? Math.min(Number.parseInt(m[1], 10), 90) : 30;
}

/**
 * Bucket the per-day-per-model rows into a contiguous UTC day axis. For a rolling
 * range pass `days` (columns ending today); for month-to-date pass `startIso`
 * (the API's UTC month start) so the axis is anchored to the same window the API
 * summed — not `dayOfMonth - 1` days off the client clock, which can drift by a
 * day across a month boundary.
 */
function buildStackedDays(daily: CostDailyModelRow[], opts: { days?: number; startIso?: string | null }): StackedDay[] {
  const byDay = new Map<string, Record<string, number>>();
  for (const r of daily) {
    const parts = byDay.get(r.day) ?? {};
    parts[r.model] = (parts[r.model] ?? 0) + r.cost_usd;
    byDay.set(r.day, parts);
  }
  const todayKey = new Date().toISOString().slice(0, 10);
  // End the axis at the later of today (browser clock) and the newest returned
  // data day, so a row stamped slightly ahead of the client clock (server/client
  // skew, or a UTC-vs-local edge) is never silently dropped off the chart.
  // Keys are YYYY-MM-DD, so lexical max == chronological max.
  const endKey = daily.reduce((m, r) => (r.day > m ? r.day : m), todayKey);
  let startKey: string;
  if (opts.startIso) {
    startKey = opts.startIso.slice(0, 10);
  } else {
    const d = new Date(`${todayKey}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() - ((opts.days ?? 30) - 1));
    startKey = d.toISOString().slice(0, 10);
  }
  const out: StackedDay[] = [];
  const cur = new Date(`${startKey}T00:00:00.000Z`);
  const end = new Date(`${endKey}T00:00:00.000Z`);
  // Walk start→end inclusive. The cap guards against a malformed startIso.
  while (cur <= end && out.length < 400) {
    const key = cur.toISOString().slice(0, 10);
    out.push({ day: key, parts: byDay.get(key) ?? {} });
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

export function CostPage() {
  const { t } = useTranslation();
  const [range, setRange] = useState("30d");
  const query = useCost(range);

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.cost") }]} />
      <PageHeader
        title={t("cost.title")}
        subtitle={t("cost.subtitle")}
        right={
          <div className="seg-toggle" role="group" aria-label={t("cost.rangeAria")}>
            {RANGES.map((r) => (
              <button
                key={r}
                className={`seg-btn${r === range ? " active" : ""}`}
                onClick={() => setRange(r)}
              >
                {r === "mtd" ? t("cost.monthToDate") : t("counts.days", { count: rollingDays(r) })}
              </button>
            ))}
          </div>
        }
      />
      <QueryBoundary query={query} loadingLabel={t("cost.loading")}>
        {(data) => <CostBody data={data} range={range} />}
      </QueryBoundary>
    </>
  );
}

function CostBody({ data, range }: { data: CostResponse; range: string }) {
  const { t } = useTranslation();
  const colors = useMemo(() => assignColors(data.models), [data.models]);
  const days = useMemo(
    () =>
      buildStackedDays(
        data.daily,
        range === "mtd" ? { startIso: data.since } : { days: rollingDays(range) },
      ),
    [data.daily, range, data.since],
  );

  const totalTokens = data.totals.input_tokens + data.totals.output_tokens;
  const projOver = data.budgets.find((b) => b.scope === "global");
  const projTone =
    projOver && projOver.monthlyUsd > 0 && data.projectedMonthEnd > projOver.monthlyUsd ? "danger" : undefined;

  return (
    <>
      <div className="grid hero" style={{ marginBottom: 20 }}>
        <Card
          title={t("cost.overTime")}
          subtitle={t("cost.overTimeSubtitle", { usd: formatUsd(data.totals.cost_usd), count: data.totals.events })}
          bodyClass="chart"
        >
          <StackedBar days={days} order={data.models} colors={colors} formatValue={formatUsd} />
        </Card>
        <div className="grid stack">
          <Metric
            label={t("cost.thisWindow")}
            value={formatUsd(data.totals.cost_usd)}
            hero
            foot={<Chip tone="muted" uppercase>{t("cost.tokens", { count: totalTokens, value: formatTokens(totalTokens) })}</Chip>}
          />
          <div className="grid three" style={{ gap: 10 }}>
            <Metric label={t("cost.monthToDate")} value={formatUsd(data.monthToDate)} />
            <Metric
              label={t("cost.projected")}
              value={formatUsd(data.projectedMonthEnd)}
              tone={projTone === "danger" ? "danger" : undefined}
            />
            <Metric label={t("columns.calls")} value={formatNumber(data.totals.events)} />
          </div>
        </div>
      </div>

      <div className="grid two" style={{ marginBottom: 20 }}>
        <Card title={t("cost.topRepos")} subtitle={t("cost.topReposSubtitle")} bodyClass="flush">
          {data.byRepo.length === 0 ? (
            <EmptyState title={t("cost.noRepoSpend")} hint={t("cost.noRepoSpendHint")} />
          ) : (
            <CostBars
              rows={data.byRepo.map((r) => ({
                key: r.key,
                cost: r.cost_usd,
                href: repoHref(r.key),
                sub: t("cost.repoSub", { tokens: formatTokens(r.input_tokens + r.output_tokens), count: r.events }),
              }))}
            />
          )}
        </Card>
        <Card title={t("cost.byKind")} subtitle={t("cost.byKindSubtitle")}>
          {data.byKind.length === 0 ? (
            <EmptyState title={t("cost.noSpend")} />
          ) : (
            <Donut
              slices={data.byKind.map((k, i) => ({
                label: k.key,
                value: Math.round(k.cost_usd * 1e6) / 1e6,
                color: KIND_COLORS[i % KIND_COLORS.length],
              }))}
            />
          )}
        </Card>
      </div>

      <Card title={t("cost.byModel")} subtitle={t("cost.byModelSubtitle")} bodyClass="flush">
        {data.byModel.length === 0 ? (
          <EmptyState title={t("cost.noModel")} hint={t("cost.noModelHint")} />
        ) : (
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("columns.model")}</th>
                <th className="num">{t("columns.inputTok")}</th>
                <th className="num">{t("columns.outputTok")}</th>
                <th className="num">{t("columns.calls")}</th>
                <th className="num">{t("columns.cost")}</th>
              </tr>
            </thead>
            <tbody>
              {data.byModel.map((m) => (
                <tr key={m.key}>
                  <td>
                    <span className="sw-inline" style={{ background: colors.get(m.key) ?? "#5a8dff" }} />
                    <span className="mono">{m.key}</span>
                  </td>
                  <td className="num mono">{formatTokens(m.input_tokens)}</td>
                  <td className="num mono">{formatTokens(m.output_tokens)}</td>
                  <td className="num mono">{formatNumber(m.events)}</td>
                  <td className="num mono strong">{formatUsd(m.cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <div style={{ marginTop: 20 }}>
        <BudgetsCard data={data} />
      </div>
    </>
  );
}

const KIND_COLORS = ["#5a8dff", "#9a6bff", "#4ade80", "#fbbf24", "#fb923c", "#fb6d82", "#22d3ee"];

function repoHref(key: string): string | undefined {
  const parts = key.split("/");
  if (parts.length !== 2 || parts.some((p) => !p || p === "?")) return undefined;
  return `/repos/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
}

/** Simple horizontal cost bars (largest first; the list is already sorted). */
function CostBars({ rows }: { rows: { key: string; cost: number; href?: string; sub?: string }[] }) {
  const max = Math.max(1e-9, ...rows.map((r) => r.cost));
  return (
    <div className="costbars">
      {rows.map((r) => {
        const pct = (r.cost / max) * 100;
        const label = r.href ? (
          <Link to={r.href} className="cb-name mono">
            {r.key}
          </Link>
        ) : (
          <span className="cb-name mono">{r.key}</span>
        );
        return (
          <div className="cb-row" key={r.key}>
            <div className="cb-top">
              {label}
              <span className="cb-cost mono">{formatUsd(r.cost)}</span>
            </div>
            <div className="cb-track">
              <div className="cb-fill" style={{ width: `${pct.toFixed(1)}%` }} />
            </div>
            {r.sub ? <div className="cb-sub muted">{r.sub}</div> : null}
          </div>
        );
      })}
    </div>
  );
}

function BudgetsCard({ data }: { data: CostResponse }) {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const canEdit = capabilities.manageConfig;
  const setBudget = useSetBudget();
  const [scope, setScope] = useState("global");
  const [amount, setAmount] = useState("");

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const s = scope.trim();
    if (!s) return;
    // Honor the API's clear contract: an empty amount or 0 clears the scope's
    // budget (monthlyUsd: null) — same as the per-row Clear button — so a scope
    // not currently listed can still be cleared from the form.
    const trimmed = amount.trim();
    if (trimmed === "" || trimmed === "0") {
      setBudget.mutate({ scope: s, monthlyUsd: null }, { onSuccess: () => setAmount("") });
      return;
    }
    // Number() (not parseFloat) so a partially numeric field like "100abc" is
    // rejected rather than silently coerced to 100.
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return;
    setBudget.mutate({ scope: s, monthlyUsd: n }, { onSuccess: () => setAmount("") });
  };

  const clear = (s: string) => setBudget.mutate({ scope: s, monthlyUsd: null });
  const err = setBudget.error instanceof ApiError ? setBudget.error.message : setBudget.error ? t("cost.updateFailed") : null;
  const repoScopes = data.byRepo.map((r) => r.key).filter((k) => {
    // Only suggest exactly owner/repo scopes — the same shape repoHref accepts
    // and the budget API contract allows; never owner/repo/extra.
    const parts = k.split("/");
    return parts.length === 2 && parts.every((p) => p && p !== "?");
  });

  return (
    <Card
      title={t("cost.budgets")}
      subtitle={t("cost.budgetsSubtitle")}
    >
      {data.budgets.length === 0 ? (
        <EmptyState
          title={t("cost.noBudgets")}
          hint={t(canEdit ? "cost.noBudgetsEdit" : "cost.noBudgetsView")}
        />
      ) : (
        <div className="grid two" style={{ gap: 14, marginBottom: canEdit ? 18 : 0 }}>
          {data.budgets.map((b) => (
            <div key={b.scope} className="budget-cell">
              <BudgetGauge
                label={b.scope}
                spentUsd={b.spentUsd}
                monthlyUsd={b.monthlyUsd}
                pct={b.pct}
                exceeded={b.exceeded}
                formatValue={formatUsd}
              />
              {canEdit ? (
                <button className="btn btn-link" onClick={() => clear(b.scope)} disabled={setBudget.isPending}>
                  {t("common.clear")}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      )}

      {canEdit ? (
        <>
          <form onSubmit={submit} className="role-form" style={{ marginTop: data.budgets.length ? 0 : 4 }}>
            <label className="field">
              {t("columns.scope")}
              <input
                value={scope}
                onChange={(e) => setScope(e.target.value)}
                placeholder={t("common.globalOrRepo", { scope: "global" })}
                list="budget-scopes"
                autoComplete="off"
              />
              <datalist id="budget-scopes">
                <option value="global" />
                {repoScopes.map((s) => (
                  <option key={s} value={s} />
                ))}
              </datalist>
            </label>
            <label className="field">
              {t("cost.monthlyUsd")}
              <input
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="100"
                inputMode="decimal"
                autoComplete="off"
              />
            </label>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={setBudget.isPending || !scope.trim()}
            >
              {t(
                setBudget.isPending
                  ? "common.saving"
                  : amount.trim() === "" || amount.trim() === "0"
                    ? "cost.clearBudget"
                    : "cost.setBudget",
              )}
            </button>
          </form>
          {err ? <p style={{ color: "var(--sev-crit)", fontSize: 12.5, marginTop: 10 }}>{err}</p> : null}
          {data.budgets.some((b) => b.updatedAt) ? (
            <p className="muted" style={{ fontSize: 11.5, marginTop: 12 }}>
              {t("cost.lastChange", { when: relativeTime(data.budgets.map((b) => b.updatedAt ?? "").sort().at(-1) || null) })}
            </p>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}
