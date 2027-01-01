import { useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import {
  useDiagnostics,
  useGithubDiagnostics,
  useTestAi,
  useTestWebhook,
} from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card, Metric, PageHeader } from "../components/primitives";
import { CheckList } from "../components/diagnostics";
import { GithubIcon } from "../components/icons";
import { EmptyState, QueryBoundary } from "../components/states";
import type { GithubDiagnosticsResponse, TestAiResult, TestWebhookResult } from "../api/types";
import { formatBytes, relativeTime } from "../lib/format";

// ─────────────────────────────────────────────────────────────────────────────
// Diagnostics — the permanent health/setup screen under Settings.
//
// Static checks (env + DB) load immediately. The GitHub App probe and the
// AI / webhook self-tests are explicit actions (network + provider cost), so
// they run on demand and render their results inline.
// ─────────────────────────────────────────────────────────────────────────────

function AiTestCard({ provider, model }: { provider: string; model: string }) {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const test = useTestAi();
  const result = test.data as TestAiResult | undefined;
  const allowed = capabilities.triggerReview;
  return (
    <Card
      title={t("diagnosticCheck.category.ai")}
      subtitle={
        <>
          <span className="mono">{provider}</span> · <span className="mono">{model}</span>
        </>
      }
    >
      <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>
        {t("diagnostics.aiHint")}
      </p>
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => test.mutate()}
        disabled={!allowed || test.isPending}
        title={allowed ? undefined : t("diagnostics.needsAuthor")}
      >
        {test.isPending ? <span className="spinner btn-spinner" /> : null}
        {t(test.isPending ? "common.testing" : "diagnostics.runAi")}
      </button>
      {result ? (
        <div className={`diag-result ${result.ok ? "ok" : "fail"}`} style={{ marginTop: 12 }}>
          {result.ok ? (
            <>
              <Trans i18nKey="diagnostics.reachable" values={{ ms: result.latencyMs }} />
              {result.reply ? (
                <>
                  {" "}
                  <Trans i18nKey="diagnostics.replied" components={{ reply: <span className="mono">{result.reply}</span> }} />
                </>
              ) : null}
            </>
          ) : (
            <>
              <Trans i18nKey="diagnostics.failed" components={{ error: <>{result.error}</> }} />
            </>
          )}
        </div>
      ) : null}
      {test.isError ? (
        <div className="diag-result fail" style={{ marginTop: 12 }}>
          <Trans i18nKey="diagnostics.requestFailed" />
        </div>
      ) : null}
    </Card>
  );
}

function WebhookTestCard() {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const test = useTestWebhook();
  const result = test.data as TestWebhookResult | undefined;
  const allowed = capabilities.triggerReview;
  return (
    <Card title={t("diagnostics.signature")} subtitle={t("diagnostics.signatureSubtitle")}>
      <p className="muted" style={{ fontSize: 12.5, marginTop: 0 }}>
        <Trans i18nKey="diagnostics.signatureHint" components={{ mono: <span className="mono" /> }} />
      </p>
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => test.mutate()}
        disabled={!allowed || test.isPending}
        title={allowed ? undefined : t("diagnostics.needsAuthor")}
      >
        {test.isPending ? <span className="spinner btn-spinner" /> : null}
        {t(test.isPending ? "common.testing" : "diagnostics.testSecret")}
      </button>
      {result ? (
        <div className={`diag-result ${result.ok ? "ok" : "fail"}`} style={{ marginTop: 12 }}>
          {result.ok ? (
            <strong>{t("diagnostics.verified")}</strong>
          ) : (
            <>
              <Trans i18nKey="diagnostics.failed" components={{ error: <>{result.error}</> }} />
            </>
          )}
        </div>
      ) : null}
    </Card>
  );
}

function deliveryStatus(code: number): "ok" | "warn" | "fail" {
  if (code >= 200 && code < 300) return "ok";
  if (code === 0) return "fail";
  return "warn";
}

function GithubProbeCard() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(false);
  const query = useGithubDiagnostics(enabled);
  const gh = query.data as GithubDiagnosticsResponse | undefined;

  return (
    <Card
      title={
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <GithubIcon style={{ width: 16, height: 16 }} /> {t("diagnosticCheck.category.github")}
        </span>
      }
      subtitle={t("diagnostics.githubSubtitle")}
      right={
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => {
            setEnabled(true);
            if (enabled) void query.refetch();
          }}
          disabled={query.isFetching}
        >
          {t(query.isFetching ? "diagnostics.probing" : enabled ? "diagnostics.reprobe" : "diagnostics.probe")}
        </button>
      }
    >
      {!enabled ? (
        <EmptyState
          title={t("diagnostics.notProbed")}
          hint={t("diagnostics.notProbedHint")}
        />
      ) : query.isPending ? (
        <div className="center-pad">
          <span className="spinner" />
          <span>{t("diagnostics.contacting")}</span>
        </div>
      ) : query.isError ? (
        <div className="diag-result fail">{t("diagnostics.unreachable")}</div>
      ) : gh ? (
        <GithubProbeResult gh={gh} />
      ) : null}
    </Card>
  );
}

function GithubProbeResult({ gh }: { gh: GithubDiagnosticsResponse }) {
  const { t } = useTranslation();
  return (
    <>
      {gh.error ? (
        <div className="diag-result fail" style={{ marginBottom: 12 }}>
          <Trans i18nKey="diagnostics.authFailed" components={{ error: <>{gh.error}</> }} />
        </div>
      ) : null}

      <div className="grid three" style={{ marginBottom: 14 }}>
        <Metric label={t("diagnostics.app")} value={gh.app?.slug ?? gh.app?.name ?? "—"} />
        <Metric label={t("diagnostics.installations")} value={gh.installationCount} tone={gh.installationCount > 0 ? "good" : "danger"} />
        <Metric label={t("diagnostics.connectedRepos")} value={gh.connectedRepos} tone={gh.connectedRepos > 0 ? "good" : "danger"} />
      </div>

      {gh.installationCount === 0 ? (
        <div className="diag-result warn" style={{ marginBottom: 14 }}>
          <Trans i18nKey="diagnostics.notInstalled" />{" "}
          {gh.app?.htmlUrl ? (
            <a href={`${gh.app.htmlUrl}/installations/new`} target="_blank" rel="noreferrer">
              {t("diagnostics.install")}
            </a>
          ) : (
            t("diagnostics.installHint")
          )}
        </div>
      ) : (
        <div className="diag-installs" style={{ marginBottom: 14 }}>
          {gh.installations.map((inst) => (
            <div key={inst.id} className="diag-install">
              <div className="diag-install-head">
                <span className="mono">{inst.account ?? t("diagnostics.installation", { id: inst.id })}</span>
                <span className="muted">
                  {t(inst.repositorySelection === "all" ? "diagnostics.reposAll" : "counts.repos", { count: inst.repoCount })}
                </span>
              </div>
              {inst.repos.length > 0 ? (
                <div className="diag-repos">
                  {inst.repos.map((r) => (
                    <span key={r} className="chip neutral">
                      {r}
                    </span>
                  ))}
                  {inst.truncated ? <span className="muted">{t("diagnostics.more", { count: inst.repoCount - inst.repos.length })}</span> : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}

      <div className="diag-subhead">{t("webhooks.title")}</div>
      {gh.webhook.error ? (
        <div className="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>
          {t("diagnostics.readError", { error: gh.webhook.error })}
        </div>
      ) : gh.webhook.deliveries.length === 0 ? (
        <div className="muted" style={{ fontSize: 12.5, marginBottom: 8 }}>
          {t("diagnostics.noDeliveries")}{" "}
          {gh.webhook.configuredUrl ? (
            <>
              <Trans i18nKey="diagnostics.endpoint" components={{ url: <span className="mono">{gh.webhook.configuredUrl}</span> }} />
            </>
          ) : (
            t("diagnostics.noUrl")
          )}
        </div>
      ) : (
        <div className="diag-deliveries">
          {gh.webhook.deliveries.map((d) => (
            <div className="logrow" key={d.id}>
              <span className="ts">{relativeTime(d.deliveredAt)}</span>
              <span className={`diag-badge ${deliveryStatus(d.statusCode)}`}>{d.statusCode || "—"}</span>
              <span className="msg mono">
                {d.event}
                {d.action ? `.${d.action}` : ""} — {d.status}
              </span>
            </div>
          ))}
        </div>
      )}

      {gh.rateLimit ? (
        <p className="muted" style={{ fontSize: 11.5, marginTop: 12 }}>
          {t("diagnostics.rateLimit", {
            remaining: gh.rateLimit.remaining,
            limit: gh.rateLimit.limit,
            when: relativeTime(gh.rateLimit.reset),
          })}
        </p>
      ) : null}
    </>
  );
}

export function DiagnosticsPage() {
  const { t } = useTranslation();
  const query = useDiagnostics();
  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.settings"), to: "/settings" }, { label: t("diagnostics.title") }]} />
      <PageHeader
        title={t("diagnostics.title")}
        subtitle={t("diagnostics.subtitle")}
      />
      <QueryBoundary query={query} loadingLabel={t("diagnostics.loading")}>
        {(data) => (
          <>
            <div className="grid three" style={{ marginBottom: 16 }}>
              <Metric label={t("diagnostics.healthy")} value={data.summary.ok} tone="good" />
              <Metric label={t("diagnostics.warnings")} value={data.summary.warn} tone={data.summary.warn > 0 ? "neutral" : "good"} />
              <Metric label={t("diagnosticCheck.status.fail")} value={data.summary.fail} tone={data.summary.fail > 0 ? "danger" : "good"} />
            </div>

            <Card title={t("diagnostics.checks")} bodyClass="tight" subtitle={t("diagnostics.checksSubtitle")}>
              <CheckList checks={data.checks} />
            </Card>

            <div className="grid two" style={{ marginTop: 16 }}>
              <AiTestCard provider={data.config.provider} model={data.config.model} />
              <WebhookTestCard />
            </div>

            <div style={{ marginTop: 16 }}>
              <GithubProbeCard />
            </div>

            <Card title={t("diagnosticCheck.category.persistence")} subtitle={t("diagnostics.persistenceSubtitle")} right={null}>
              <div className="grid three">
                <Metric label={t("columns.status")} value={t(data.db.enabled ? "diagnostics.on" : "diagnostics.off")} tone={data.db.enabled ? "good" : "danger"} />
                <Metric label={t("settings.dbSize")} value={formatBytes(data.db.sizeBytes)} />
                <Metric label={t("columns.lastReview")} value={data.db.lastReviewAt ? relativeTime(data.db.lastReviewAt) : "—"} />
              </div>
            </Card>
          </>
        )}
      </QueryBoundary>
    </>
  );
}
