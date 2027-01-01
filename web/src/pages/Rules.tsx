import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Trans, useTranslation } from "react-i18next";
import {
  useCreateRule,
  useCustomRules,
  useDeleteRule,
  useTestRule,
  useUpdateRule,
} from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card, Chip, Metric, PageHeader } from "../components/primitives";
import { EmptyState, LoadingState, QueryBoundary } from "../components/states";
import { useEventStream, type StreamEnvelope } from "../realtime/useEventStream";
import { ApiError } from "../api/client";
import type { CustomRuleInput, CustomRuleRow, RuleSeverity, RuleType } from "../api/types";
import { formatNumber, relativeTime } from "../lib/format";
import { valueLabel } from "../lib/labels";

const SEVERITIES: RuleSeverity[] = ["critical", "major", "minor", "trivial"];
const TYPES: RuleType[] = ["issue", "suggestion", "nitpick", "documentation", "security"];

const SEV_TONE: Record<string, "sev-crit" | "sev-major" | "sev-minor" | "sev-nit"> = {
  critical: "sev-crit",
  major: "sev-major",
  minor: "sev-minor",
  trivial: "sev-nit",
};

/** Admin-only screen. The nav link is hidden for non-admins; this guards a
 * direct visit (and the server returns 403 on every /rules call regardless). */
export function RulesPage() {
  const { t } = useTranslation();
  const { capabilities, isLoading } = useAuth();

  if (isLoading) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.rules") }]} />
        <PageHeader title={t("nav.rules")} subtitle={t("common.adminOnly")} />
        <LoadingState />
      </>
    );
  }

  if (!capabilities.manageConfig) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.rules") }]} />
        <PageHeader title={t("nav.rules")} subtitle={t("common.adminOnly")} />
        <section className="card tone-danger">
          <div className="empty">
            <div className="mono" style={{ color: "var(--sev-crit)", fontSize: 11, letterSpacing: "0.12em", marginBottom: 8 }}>
              {t("common.forbiddenCode")}
            </div>
            <div className="title">{t("rules.forbidden")}</div>
          </div>
        </section>
      </>
    );
  }

  return <RulesContent />;
}

function RulesContent() {
  const { t } = useTranslation();
  const query = useCustomRules(true);
  const qc = useQueryClient();
  const [editing, setEditing] = useState<CustomRuleRow | null>(null);

  // Live-refresh when any client adds/edits/removes a rule.
  const onEvent = useCallback(
    (env: StreamEnvelope) => {
      if (env.topic === "rule.changed") void qc.invalidateQueries({ queryKey: ["rules"] });
    },
    [qc],
  );
  useEventStream(onEvent);

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.rules") }]} />
      <PageHeader
        title={t("nav.rules")}
        subtitle={t("rules.subtitle")}
      />

      <QueryBoundary query={query} loadingLabel={t("rules.loading")}>
        {(data) => {
          const rules = data.rules;
          const active = rules.filter((r) => r.enabled).length;
          const totalHits = rules.reduce((n, r) => n + r.hits_total, 0);
          const hits30 = rules.reduce((n, r) => n + r.hits_30d, 0);
          return (
            <>
              <div className="grid three" style={{ marginBottom: 16 }}>
                <Metric label={t("rules.active")} value={active} />
                <Metric label={t("patterns.hits30")} value={formatNumber(hits30)} />
                <Metric label={t("patterns.colTotal")} value={formatNumber(totalHits)} />
              </div>

              <RuleBuilder editing={editing} onDone={() => setEditing(null)} />

              <div style={{ marginTop: 16 }}>
                <ActiveRules rules={rules} onEdit={setEditing} />
              </div>
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}

interface FormState {
  name: string;
  scope: string;
  severity: RuleSeverity;
  type: RuleType;
  pattern: string;
  flags: string;
  pathGlob: string;
  message: string;
  advice: string;
  enabled: boolean;
}

const EMPTY_FORM: FormState = {
  name: "",
  scope: "global",
  severity: "minor",
  type: "suggestion",
  pattern: "",
  flags: "",
  pathGlob: "",
  message: "",
  advice: "",
  enabled: true,
};

function formFromRule(r: CustomRuleRow): FormState {
  return {
    name: r.name,
    scope: r.scope,
    severity: (SEVERITIES.includes(r.severity as RuleSeverity) ? r.severity : "minor") as RuleSeverity,
    type: (TYPES.includes(r.type as RuleType) ? r.type : "suggestion") as RuleType,
    pattern: r.pattern,
    flags: r.flags ?? "",
    pathGlob: r.path_glob ?? "",
    message: r.message ?? "",
    advice: r.advice ?? "",
    enabled: r.enabled === 1,
  };
}

/** The rule builder + an inline live tester. Doubles as the edit form. */
function RuleBuilder({ editing, onDone }: { editing: CustomRuleRow | null; onDone: () => void }) {
  const { t } = useTranslation();
  const create = useCreateRule();
  const update = useUpdateRule();
  const [form, setForm] = useState<FormState>(EMPTY_FORM);

  // Load the rule being edited into the form (and reset when leaving edit mode).
  useEffect(() => {
    setForm(editing ? formFromRule(editing) : EMPTY_FORM);
  }, [editing]);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

  const toInput = (): CustomRuleInput => ({
    name: form.name.trim(),
    scope: form.scope.trim() || "global",
    severity: form.severity,
    type: form.type,
    pattern: form.pattern,
    flags: form.flags.trim() || null,
    pathGlob: form.pathGlob.trim() || null,
    message: form.message.trim() || null,
    advice: form.advice.trim() || null,
    enabled: form.enabled,
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim() || !form.pattern) return;
    if (editing) {
      update.mutate({ id: editing.id, ...toInput() }, { onSuccess: () => onDone() });
    } else {
      create.mutate(toInput(), { onSuccess: () => setForm(EMPTY_FORM) });
    }
  };

  const busy = create.isPending || update.isPending;
  const mutErr =
    (create.error instanceof ApiError && create.error.message) ||
    (update.error instanceof ApiError && update.error.message) ||
    null;

  return (
    <Card
      title={editing ? t("rules.editTitle", { id: editing.id }) : t("rules.newTitle")}
      subtitle={t(editing ? "rules.editSubtitle" : "rules.newSubtitle")}
    >
      <form onSubmit={submit} className="rule-form">
        <div className="rule-grid">
          <label className="field">
            {t("columns.name")}
            <input
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder={t("rules.namePlaceholder")}
              autoComplete="off"
            />
          </label>
          <label className="field">
            {t("columns.scope")}
            <input
              value={form.scope}
              onChange={(e) => set("scope", e.target.value)}
              placeholder={t("common.globalOrRepo", { scope: "global" })}
              autoComplete="off"
            />
          </label>
          <label className="field">
            {t("columns.severity")}
            <select value={form.severity} onChange={(e) => set("severity", e.target.value as RuleSeverity)}>
              {SEVERITIES.map((s) => (
                <option key={s} value={s}>
                  {valueLabel(t, "severity", s)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {t("columns.type")}
            <select value={form.type} onChange={(e) => set("type", e.target.value as RuleType)}>
              {TYPES.map((type) => (
                <option key={type} value={type}>
                  {valueLabel(t, "ruleType", type)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="rule-grid pattern-row">
          <label className="field grow">
            {t("rules.patternLabel")}
            <input
              className="mono"
              value={form.pattern}
              onChange={(e) => set("pattern", e.target.value)}
              placeholder="console\.log\("
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="field flags">
            {t("rules.flags")}
            <input
              className="mono"
              value={form.flags}
              onChange={(e) => set("flags", e.target.value)}
              placeholder="i"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="field">
            {t("common.pathGlobOptional")}
            <input
              className="mono"
              value={form.pathGlob}
              onChange={(e) => set("pathGlob", e.target.value)}
              placeholder="**/*.ts"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        </div>

        <div className="rule-grid">
          <label className="field grow">
            {t("rules.message")}
            <input
              value={form.message}
              onChange={(e) => set("message", e.target.value)}
              placeholder={t("rules.messagePlaceholder")}
              autoComplete="off"
            />
          </label>
          <label className="field grow">
            {t("rules.fix")}
            <input
              value={form.advice}
              onChange={(e) => set("advice", e.target.value)}
              placeholder={t("rules.fixPlaceholder")}
              autoComplete="off"
            />
          </label>
        </div>

        <div className="rule-actions">
          <label className="rule-enable">
            <input type="checkbox" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
            {t("rules.enabled")}
          </label>
          <div style={{ flex: 1 }} />
          {editing ? (
            <button type="button" className="btn btn-ghost" onClick={onDone} disabled={busy}>
              {t("common.cancel")}
            </button>
          ) : null}
          <button type="submit" className="btn btn-primary" disabled={busy || !form.name.trim() || !form.pattern}>
            {t(busy ? "common.saving" : editing ? "rules.saveChanges" : "rules.create")}
          </button>
        </div>
        {mutErr ? <p style={{ color: "var(--sev-crit)", fontSize: 12.5, marginTop: 4 }}>{mutErr}</p> : null}
      </form>

      <LiveTester pattern={form.pattern} flags={form.flags} pathGlob={form.pathGlob} />
    </Card>
  );
}

/** Debounced live tester — runs the current pattern against a pasted snippet. */
function LiveTester({ pattern, flags, pathGlob }: { pattern: string; flags: string; pathGlob: string }) {
  const { t } = useTranslation();
  const test = useTestRule();
  const [snippet, setSnippet] = useState("");
  const [filename, setFilename] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mutate = test.mutate;

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (!pattern || !snippet.trim()) return;
    timer.current = setTimeout(() => {
      mutate({
        pattern,
        flags: flags.trim() || undefined,
        pathGlob: pathGlob.trim() || undefined,
        filename: filename.trim() || undefined,
        snippet,
      });
    }, 350);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [pattern, flags, pathGlob, filename, snippet, mutate]);

  const result = test.data;
  const matchedLines = useMemo(() => new Set((result?.matches ?? []).map((m) => m.line)), [result]);
  const lines = snippet.split("\n");

  return (
    <div className="tester">
      <div className="tester-head">
        <h3>{t("rules.tester")}</h3>
        <span className="hint">{t("rules.testerHint")}</span>
      </div>
      <div className="rule-grid">
        <label className="field">
          {t("rules.filename")}
          <input
            className="mono"
            value={filename}
            onChange={(e) => setFilename(e.target.value)}
            placeholder="src/server.ts"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      </div>
      <label className="field" style={{ marginTop: 10 }}>
        {t("rules.snippet")}
        <textarea
          className="mono"
          rows={6}
          value={snippet}
          onChange={(e) => setSnippet(e.target.value)}
          placeholder={"const debug = true;\nconsole.log(debug);"}
          spellCheck={false}
        />
      </label>

      <div className="tester-result">
        {!pattern ? (
          <span className="hint">{t("rules.enterPattern")}</span>
        ) : !snippet.trim() ? (
          <span className="hint">{t("rules.pasteSnippet")}</span>
        ) : test.isPending ? (
          <span className="hint">{t("common.testing")}</span>
        ) : result && !result.ok ? (
          <span style={{ color: "var(--sev-crit)" }}>{t("rules.invalidPattern", { error: result.error })}</span>
        ) : result && pathGlob.trim() && filename.trim() && !result.applies ? (
          <span style={{ color: "var(--sev-major)" }}>
            <Trans
              i18nKey="rules.globMismatch"
              components={{ glob: <code className="mono">{pathGlob}</code>, file: <code className="mono">{filename}</code> }}
            />
          </span>
        ) : result ? (
          <span className={result.matches.length > 0 ? "ok" : "hint"}>
            {result.matches.length > 0
              ? t("rules.matches", { count: result.matches.length, lines: result.matches.map((m) => m.line).join(", ") })
              : t("rules.noMatches")}
            {pathGlob.trim() && !filename.trim() ? (
              <span className="hint"> · {t("rules.addFilename")}</span>
            ) : null}
          </span>
        ) : null}
      </div>

      {result?.ok && result.matches.length > 0 ? (
        <pre className="tester-snippet">
          {lines.map((ln, i) => (
            <div key={i} className={matchedLines.has(i + 1) ? "line hit" : "line"}>
              <span className="ln">{i + 1}</span>
              <span className="src">{ln || " "}</span>
            </div>
          ))}
        </pre>
      ) : null}
    </div>
  );
}

function ActiveRules({ rules, onEdit }: { rules: CustomRuleRow[]; onEdit: (r: CustomRuleRow) => void }) {
  const { t } = useTranslation();
  const update = useUpdateRule();
  const del = useDeleteRule();

  const toggle = (r: CustomRuleRow) => update.mutate({ id: r.id, enabled: r.enabled !== 1 });
  const remove = (r: CustomRuleRow) => {
    if (window.confirm(t("rules.deleteConfirm", { name: r.name }))) del.mutate(r.id);
  };
  const busy = update.isPending || del.isPending;

  return (
    <Card title={t("rules.active")} subtitle={t("rules.summary", { count: rules.length })} bodyClass="flush">
      {rules.length === 0 ? (
        <EmptyState title={t("rules.empty")} hint={t("rules.emptyHint")} />
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th>{t("columns.rule")}</th>
              <th>{t("columns.scope")}</th>
              <th>{t("columns.severity")}</th>
              <th>{t("columns.pattern")}</th>
              <th className="num">{t("patterns.col30")}</th>
              <th className="num">{t("patterns.colTotal")}</th>
              <th>{t("patterns.lastHit")}</th>
              <th>{t("columns.status")}</th>
              <th className="right">{t("columns.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.id}>
                <td className="strong">{r.name}</td>
                <td className="mono muted">{r.scope}</td>
                <td>
                  <Chip tone={SEV_TONE[r.severity] ?? "neutral"}>{valueLabel(t, "severity", r.severity)}</Chip>
                </td>
                <td className="mono" style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.pattern}>
                  {r.pattern}
                  {r.flags ? <span className="muted"> /{r.flags}</span> : null}
                </td>
                <td className={`num ${r.hits_30d > 0 ? "strong" : "zero"}`}>{r.hits_30d}</td>
                <td className="num">{r.hits_total}</td>
                <td className="muted">{r.last_hit ? relativeTime(r.last_hit) : "—"}</td>
                <td>
                  <button
                    className={`pill-toggle ${r.enabled ? "on" : "off"}`}
                    onClick={() => toggle(r)}
                    disabled={busy}
                    title={t(r.enabled ? "rules.disableTitle" : "rules.enableTitle")}
                  >
                    {t(r.enabled ? "rules.enabled" : "rules.disabled")}
                  </button>
                </td>
                <td className="right">
                  <button className="btn btn-link" onClick={() => onEdit(r)} disabled={busy}>
                    {t("common.edit")}
                  </button>
                  <button className="btn btn-link" onClick={() => remove(r)} disabled={busy} style={{ color: "var(--sev-crit)" }}>
                    {t("common.delete")}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
