import { Trans, useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useHealth } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card, Metric, PageHeader } from "../components/primitives";
import { GlobalSettingsControls } from "../components/SettingsControls";
import { RoleBadge } from "../components/badges";
import { BrandingForm, ThemeControls } from "../components/appearance";
import { EmptyState, QueryBoundary } from "../components/states";
import type { Capabilities } from "../api/types";
import { formatBytes, formatDate, formatNumber, relativeTime } from "../lib/format";

const CAPABILITIES = [
  "viewDashboard",
  "triageFindings",
  "triggerReview",
  "manageLearnings",
  "manageConfig",
  "manageRoles",
  "viewAudit",
  "manageTokens",
] as const satisfies readonly (keyof Capabilities)[];

export function SettingsPage() {
  const { t } = useTranslation();
  const query = useHealth();
  const auth = useAuth();
  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("settings.crumb") }]} />
      <PageHeader
        title={t("settings.title")}
        subtitle={t("settings.subtitle")}
        right={
          <Link to="/settings/diagnostics" className="btn btn-ghost btn-sm">
            {t("settings.diagnosticsLink")}
          </Link>
        }
      />
      <div className="grid two" style={{ marginBottom: 16 }}>
        <Card title={t("settings.appearance")} subtitle={t("settings.appearanceSubtitle")}>
          <ThemeControls />
        </Card>
        {auth.capabilities.manageConfig ? (
          <Card title={t("settings.branding")} subtitle={t("settings.brandingSubtitle")}>
            <BrandingForm />
          </Card>
        ) : null}
      </div>

      {/* Operator controls — admin only. The server enforces requireRole('admin')
          on every settings endpoint; this gate just avoids fetching/showing them
          to non-admins (who would otherwise get a 403). */}
      {auth.capabilities.manageConfig ? (
        <div style={{ marginBottom: 16 }}>
          <GlobalSettingsControls />
        </div>
      ) : null}

      <QueryBoundary query={query} loadingLabel={t("settings.loadingHealth")}>
        {(data) => {
          const c = data.counts;
          return (
            <>
              <div className="grid four" style={{ marginBottom: 16 }}>
                <Metric label={t("settings.repos")} value={formatNumber(c.repos)} />
                <Metric label={t("settings.prs")} value={formatNumber(c.prs)} />
                <Metric label={t("settings.reviews")} value={formatNumber(c.reviews)} />
                <Metric label={t("settings.findings")} value={formatNumber(c.findings)} />
              </div>
              <div className="grid two" style={{ marginBottom: 16 }}>
                <Card title={t("settings.database")}>
                  <dl className="kv">
                    <div>
                      <dt>{t("settings.issues")}</dt>
                      <dd>{formatNumber(c.issues)}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.events")}</dt>
                      <dd>{formatNumber(c.events)}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.patternHits")}</dt>
                      <dd>{formatNumber(c.pattern_hits)}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.dbSize")}</dt>
                      <dd>{formatBytes(c.db_bytes)}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.oldestReview")}</dt>
                      <dd className="mono">{c.oldest_review ? formatDate(c.oldest_review) : "—"}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.newestReview")}</dt>
                      <dd className="mono">{c.newest_review ? relativeTime(c.newest_review) : "—"}</dd>
                    </div>
                  </dl>
                </Card>
                <Card title={t("settings.session")}>
                  <dl className="kv">
                    <div>
                      <dt>{t("settings.signedInAs")}</dt>
                      <dd className="mono">{auth.login ? `@${auth.login}` : "—"}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.role")}</dt>
                      <dd>{auth.role ? <RoleBadge role={auth.role} /> : "—"}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.oauth")}</dt>
                      <dd>{auth.authEnabled ? t("settings.oauthEnabled") : t("settings.oauthDisabled")}</dd>
                    </div>
                  </dl>
                  <div className="caps">
                    {CAPABILITIES.map((key) => (
                      <div key={key} className={`cap${auth.capabilities[key] ? " on" : ""}`}>
                        <span className="cap-dot" aria-hidden="true" />
                        <span>{t(`settings.capabilities.${key}`)}</span>
                      </div>
                    ))}
                  </div>
                  <p className="muted" style={{ fontSize: 11.5, marginTop: 12 }}>
                    <Trans i18nKey="settings.rolesNote" components={{ code: <span className="mono" /> }} />
                  </p>
                </Card>
              </div>
              <Card title={t("settings.logs")} subtitle={t("settings.logsSubtitle", { count: data.logs.length })} bodyClass="flush">
                {data.logs.length === 0 ? (
                  <EmptyState title={t("settings.logsEmpty")} hint={t("settings.logsEmptyHint")} />
                ) : (
                  <div>
                    {[...data.logs].reverse().map((l, i) => (
                      <div className="logrow" key={i}>
                        <span className="ts">{relativeTime(l.ts)}</span>
                        <span className={`lvl ${l.level}`}>{l.level}</span>
                        <span className="msg">{l.msg}</span>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </>
          );
        }}
      </QueryBoundary>
    </>
  );
}
