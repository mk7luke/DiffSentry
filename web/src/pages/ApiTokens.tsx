import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCreateToken, useRevokeToken, useTokens } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { Breadcrumbs } from "../components/Shell";
import { Card, PageHeader } from "../components/primitives";
import { EmptyState, LoadingState, QueryBoundary } from "../components/states";
import { BookIcon } from "../components/icons";
import { ApiError } from "../api/client";
import type { ApiScope, CreatedToken } from "../api/types";
import type { TKey } from "../i18n";
import { relativeTime } from "../lib/format";

const DOCS_URL = "/api/v1/docs";

const SCOPE_HELP: Record<ApiScope, TKey> = {
  read: "apiTokens.scopeHelp.read",
  review: "apiTokens.scopeHelp.review",
};

/** Admin-only screen: create / list / revoke platform API tokens, plus a link
 * to the rendered OpenAPI docs. The nav link is hidden for non-admins; this
 * guard covers a direct visit (and the server returns 403 regardless). */
export function ApiTokensPage() {
  const { t } = useTranslation();
  const { capabilities, isLoading } = useAuth();

  if (isLoading) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.tokens") }]} />
        <PageHeader title={t("nav.tokens")} subtitle={t("common.adminOnly")} />
        <LoadingState />
      </>
    );
  }

  if (!capabilities.manageTokens) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.tokens") }]} />
        <PageHeader title={t("nav.tokens")} subtitle={t("common.adminOnly")} />
        <section className="card tone-danger">
          <div className="empty">
            <div className="mono" style={{ color: "var(--sev-crit)", fontSize: 11, letterSpacing: "0.12em", marginBottom: 8 }}>
              {t("common.forbiddenCode")}
            </div>
            <div className="title">{t("apiTokens.forbidden")}</div>
          </div>
        </section>
      </>
    );
  }

  return <ApiTokensContent />;
}

function ApiTokensContent() {
  const { t } = useTranslation();
  const query = useTokens(true);

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.tokens") }]} />
      <PageHeader
        title={t("nav.tokens")}
        subtitle={t("apiTokens.subtitle")}
        right={
          <a className="btn btn-ghost" href={DOCS_URL} target="_blank" rel="noreferrer">
            <BookIcon style={{ width: 15, height: 15 }} /> {t("apiTokens.docs")}
          </a>
        }
      />

      <QueryBoundary query={query} loadingLabel={t("apiTokens.loading")}>
        {(data) => (
          <>
            <CreateTokenCard availableScopes={data.availableScopes} />
            <div style={{ marginTop: 16 }}>
              <TokenList tokens={data.tokens} />
            </div>
          </>
        )}
      </QueryBoundary>
    </>
  );
}

function CreateTokenCard({ availableScopes }: { availableScopes: ApiScope[] }) {
  const { t } = useTranslation();
  const create = useCreateToken();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiScope[]>(["read"]);
  const [created, setCreated] = useState<CreatedToken | null>(null);

  const toggle = (s: ApiScope) => {
    setScopes((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    // `review` implies `read`; the server normalizes too, but mirror it here so
    // the displayed scopes match what gets stored.
    const requested = scopes.includes("review") && !scopes.includes("read") ? [...scopes, "read" as ApiScope] : scopes;
    create.mutate(
      { name: n, scopes: requested.length ? requested : ["read"] },
      {
        onSuccess: (data) => {
          setCreated(data);
          setName("");
          setScopes(["read"]);
        },
      },
    );
  };

  const err = create.error instanceof ApiError ? create.error.message : create.error ? t("apiTokens.createFailed") : null;

  return (
    <Card
      title={t("apiTokens.create")}
      subtitle={t("apiTokens.createSubtitle")}
    >
      <form onSubmit={submit} className="role-form">
        <label className="field" style={{ minWidth: 220 }}>
          {t("columns.name")}
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="ci-pipeline"
            autoComplete="off"
            maxLength={120}
          />
        </label>
        <fieldset className="scope-picker">
          <legend>{t("columns.scopes")}</legend>
          {availableScopes.map((s) => (
            <label key={s} className="scope-opt" title={SCOPE_HELP[s] ? t(SCOPE_HELP[s], { scope: "read" }) : undefined}>
              <input type="checkbox" checked={scopes.includes(s)} onChange={() => toggle(s)} />
              <span className="mono">{s}</span>
            </label>
          ))}
        </fieldset>
        <button type="submit" className="btn btn-primary" disabled={create.isPending || !name.trim()}>
          {t(create.isPending ? "apiTokens.creating" : "apiTokens.createButton")}
        </button>
      </form>
      {err ? <p style={{ color: "var(--sev-crit)", fontSize: 12.5, marginTop: 10 }}>{err}</p> : null}

      {created ? <RevealedToken created={created} onDismiss={() => setCreated(null)} /> : null}
    </Card>
  );
}

function RevealedToken({ created, onDismiss }: { created: CreatedToken; onDismiss: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be blocked (insecure context); the value is selectable.
    }
  };
  return (
    <div className="token-reveal" role="alert">
      <div className="token-reveal-head">
        <strong>{t("apiTokens.created", { name: created.name })}</strong>
        <span className="muted"> {t("apiTokens.copyNow")}</span>
      </div>
      <div className="token-reveal-row">
        <code className="mono token-secret">{created.token}</code>
        <button type="button" className="btn btn-ghost" onClick={copy}>
          {t(copied ? "apiTokens.copied" : "apiTokens.copy")}
        </button>
        <button type="button" className="btn btn-link" onClick={onDismiss}>
          {t("common.dismiss")}
        </button>
      </div>
      <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
        {t("apiTokens.scopesLabel")} {created.scopes.map((s) => <span key={s} className="chip neutral mono" style={{ marginRight: 6 }}>{s}</span>)}
      </div>
      <pre className="token-curl mono">{`curl -H "Authorization: Bearer ${created.token}" \\
  ${window.location.origin}/api/v1/repos`}</pre>
    </div>
  );
}

function TokenList({ tokens }: { tokens: import("../api/types").ApiTokenMeta[] }) {
  const { t } = useTranslation();
  const revoke = useRevokeToken();
  const err = revoke.error instanceof ApiError ? revoke.error.message : revoke.error ? t("apiTokens.revokeFailed") : null;

  return (
    <Card title={t("apiTokens.tokens")} subtitle={t("apiTokens.total", { total: tokens.length })} bodyClass="flush">
      {err ? <p style={{ color: "var(--sev-crit)", fontSize: 12.5, padding: "10px 16px 0" }}>{err}</p> : null}
      {tokens.length === 0 ? (
        <EmptyState title={t("apiTokens.empty")} hint={t("apiTokens.emptyHint")} />
      ) : (
        <table className="tbl rail">
          <thead>
            <tr>
              <th>{t("columns.name")}</th>
              <th>{t("columns.scopes")}</th>
              <th>{t("columns.createdBy")}</th>
              <th>{t("columns.created")}</th>
              <th>{t("columns.lastUsed")}</th>
              <th>{t("columns.status")}</th>
              <th className="right">{t("columns.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {tokens.map((tok) => {
              const revoked = !!tok.revoked_at;
              return (
                <tr key={tok.id} style={revoked ? { opacity: 0.55 } : undefined}>
                  <td className="strong">{tok.name ?? <span className="muted">—</span>}</td>
                  <td>
                    {tok.scopes.length === 0 ? (
                      <span className="muted">—</span>
                    ) : (
                      tok.scopes.map((s) => (
                        <span key={s} className="chip neutral mono" style={{ marginRight: 5 }}>
                          {s}
                        </span>
                      ))
                    )}
                  </td>
                  <td className="mono muted">{tok.created_by ?? "—"}</td>
                  <td className="muted" title={tok.created_at ?? undefined}>
                    {tok.created_at ? relativeTime(tok.created_at) : "—"}
                  </td>
                  <td className="muted" title={tok.last_used_at ?? undefined}>
                    {tok.last_used_at ? relativeTime(tok.last_used_at) : <span className="muted">{t("common.never")}</span>}
                  </td>
                  <td>
                    {revoked ? (
                      <span className="chip danger uppercase">{t("apiTokens.revoked")}</span>
                    ) : (
                      <span className="chip good uppercase">{t("apiTokens.active")}</span>
                    )}
                  </td>
                  <td className="right">
                    {revoked ? (
                      <span className="muted" style={{ fontSize: 12 }}>
                        {tok.revoked_at ? relativeTime(tok.revoked_at) : ""}
                      </span>
                    ) : (
                      <button
                        className="btn btn-link"
                        onClick={() => {
                          if (window.confirm(t("apiTokens.revokeConfirm", { name: tok.name ?? tok.id }))) {
                            revoke.mutate(tok.id);
                          }
                        }}
                        disabled={revoke.isPending}
                      >
                        {t("apiTokens.revoke")}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Card>
  );
}
