import { useState } from "react";
import { useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useAudit, useSetRole } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card, PageHeader } from "../components/primitives";
import { RoleBadge } from "../components/badges";
import { EmptyState, LoadingState, QueryBoundary } from "../components/states";
import { ApiError } from "../api/client";
import type { Role } from "../api/types";
import { relativeTime } from "../lib/format";

const PAGE = 100;
const ROLES: Role[] = ["viewer", "author", "admin"];

/** Admin-only screen: the audit trail + per-login role overrides. The Audit
 * nav link is already hidden for non-admins; this guard covers a direct visit
 * (and the server returns 403 regardless). */
export function AuditPage() {
  const { t } = useTranslation();
  const { capabilities, isLoading } = useAuth();

  // Wait for /me before deciding — otherwise AuditContent would mount and fire
  // the (admin-only) /audit query before the role resolves.
  if (isLoading) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.audit") }]} />
        <PageHeader title={t("nav.audit")} subtitle={t("common.adminOnly")} />
        <LoadingState />
      </>
    );
  }

  if (!capabilities.viewAudit) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.audit") }]} />
        <PageHeader title={t("nav.audit")} subtitle={t("common.adminOnly")} />
        <section className="card tone-danger">
          <div className="empty">
            <div className="mono" style={{ color: "var(--sev-crit)", fontSize: 11, letterSpacing: "0.12em", marginBottom: 8 }}>
              {t("common.forbiddenCode")}
            </div>
            <div className="title">{t("audit.forbidden")}</div>
          </div>
        </section>
      </>
    );
  }

  return <AuditContent />;
}

function AuditContent() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const offset = Math.max(Number.parseInt(params.get("offset") ?? "0", 10) || 0, 0);
  const action = params.get("action") ?? undefined;
  const actor = params.get("actor") ?? undefined;

  const query = useAudit({ action, actor, limit: PAGE, offset }, true);

  const setOffset = (o: number) => {
    const next = new URLSearchParams(params);
    if (o <= 0) next.delete("offset");
    else next.set("offset", String(o));
    setParams(next);
  };

  const setAction = (a: string) => {
    const next = new URLSearchParams(params);
    if (a) next.set("action", a);
    else next.delete("action");
    next.delete("offset");
    setParams(next);
  };

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.audit") }]} />
      <PageHeader
        title={t("nav.audit")}
        subtitle={t("audit.subtitle")}
      />

      <QueryBoundary query={query} loadingLabel={t("audit.loading")}>
        {(data) => (
          <>
            <RolesCard roles={data.roles} />

            <div style={{ marginTop: 16 }}>
              <Card
                title={t("audit.trail")}
                subtitle={t("audit.entries", { count: data.total })}
                right={
                  data.actions.length > 0 ? (
                    <label className="field" style={{ marginBottom: 0 }}>
                      <select value={action ?? ""} onChange={(e) => setAction(e.target.value)}>
                        <option value="">{t("audit.allActions")}</option>
                        {data.actions.map((a) => (
                          <option key={a} value={a}>
                            {a}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null
                }
                bodyClass="flush"
              >
                {data.rows.length === 0 ? (
                  <EmptyState
                    title={t("audit.empty")}
                    hint={t("audit.emptyHint")}
                  />
                ) : (
                  <>
                    <table className="tbl rail">
                      <thead>
                        <tr>
                          <th>{t("columns.when")}</th>
                          <th>{t("columns.actor")}</th>
                          <th>{t("columns.action")}</th>
                          <th>{t("columns.target")}</th>
                          <th>{t("columns.result")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.rows.map((r) => (
                          <tr key={r.id}>
                            <td className="muted" title={r.ts} data-label={t("columns.when")}>
                              {relativeTime(r.ts)}
                            </td>
                            <td data-label={t("columns.actor")}>
                              <span className="mono">{r.actor_login ?? "—"}</span>{" "}
                              {r.actor_role ? <RoleBadge role={r.actor_role} /> : null}
                            </td>
                            <td className="mono strong" data-label={t("columns.action")}>{r.action}</td>
                            <td className="mono muted" data-label={t("columns.target")}>
                              {r.target_ref ?? "—"}
                              {r.target_type ? <span className="muted"> ({r.target_type})</span> : null}
                            </td>
                            <td className="muted" data-label={t("columns.result")}>{r.result ?? "—"}</td>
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

function RolesCard({ roles }: { roles: { login: string; role: string; granted_by: string | null; granted_at: string | null }[] }) {
  const { t } = useTranslation();
  const setRole = useSetRole();
  const [login, setLogin] = useState("");
  const [role, setRoleValue] = useState<Role>("author");

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const l = login.trim();
    if (!l) return;
    setRole.mutate(
      { login: l, role },
      {
        onSuccess: () => setLogin(""),
      },
    );
  };

  const clear = (l: string) => {
    setRole.mutate({ login: l, role: null });
  };

  const err = setRole.error instanceof ApiError ? setRole.error.message : setRole.error ? t("audit.setRoleFailed") : null;

  return (
    <Card
      title={t("audit.roles")}
      subtitle={t("audit.rolesSubtitle")}
    >
      <form onSubmit={submit} className="role-form">
        <label className="field">
          {t("audit.githubLogin")}
          <input value={login} onChange={(e) => setLogin(e.target.value)} placeholder="octocat" autoComplete="off" />
        </label>
        <label className="field">
          {t("columns.role")}
          <select value={role} onChange={(e) => setRoleValue(e.target.value as Role)}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {t(`role.${r}`)}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="btn btn-primary" disabled={setRole.isPending || !login.trim()}>
          {t(setRole.isPending ? "common.saving" : "audit.setRole")}
        </button>
      </form>
      {err ? (
        <p style={{ color: "var(--sev-crit)", fontSize: 12.5, marginTop: 10 }}>{err}</p>
      ) : null}

      {roles.length === 0 ? (
        <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>
          {t("audit.noOverrides")}
        </p>
      ) : (
        <table className="tbl" style={{ marginTop: 14 }}>
          <thead>
            <tr>
              <th>{t("columns.login")}</th>
              <th>{t("columns.role")}</th>
              <th>{t("columns.grantedBy")}</th>
              <th>{t("columns.when")}</th>
              <th className="right">{t("columns.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {roles.map((r) => (
              <tr key={r.login}>
                <td className="mono" data-label={t("columns.login")}>{r.login}</td>
                <td data-label={t("columns.role")}>
                  <RoleBadge role={r.role} />
                </td>
                <td className="mono muted" data-label={t("columns.grantedBy")}>{r.granted_by ?? "—"}</td>
                <td className="muted" data-label={t("columns.when")}>{r.granted_at ? relativeTime(r.granted_at) : "—"}</td>
                <td className="right" data-label={t("columns.actions")}>
                  <button className="btn btn-link" onClick={() => clear(r.login)} disabled={setRole.isPending}>
                    {t("common.clear")}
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
