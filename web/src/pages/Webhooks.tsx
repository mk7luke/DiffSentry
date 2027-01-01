import { useCallback, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useReplayWebhook, useWebhookDelivery, useWebhooks } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { useToast } from "../realtime/toast";
import { useEventStream, type StreamEnvelope } from "../realtime/useEventStream";
import { useQueryClient } from "@tanstack/react-query";
import { Breadcrumbs } from "../components/Shell";
import { Card, Chip, PageHeader } from "../components/primitives";
import { JsonView } from "../components/JsonView";
import { EmptyState, LoadingState, QueryBoundary } from "../components/states";
import { ApiError } from "../api/client";
import { formatBytes, relativeTime } from "../lib/format";
import type { WebhookDeliveryRow } from "../api/types";

const PAGE = 100;

/** Admin-only screen: raw webhook delivery capture + replay. The nav link is
 * hidden for non-admins; this guard covers a direct visit (server returns 403
 * regardless). */
export function WebhooksPage() {
  const { t } = useTranslation();
  const { capabilities, isLoading } = useAuth();

  if (isLoading) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.webhooks") }]} />
        <PageHeader title={t("webhooks.title")} subtitle={t("common.adminOnly")} />
        <LoadingState />
      </>
    );
  }

  // Reuse the audit capability — raw payloads are as sensitive as the audit log.
  if (!capabilities.viewAudit) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.webhooks") }]} />
        <PageHeader title={t("webhooks.title")} subtitle={t("common.adminOnly")} />
        <section className="card tone-danger">
          <div className="empty">
            <div className="mono" style={{ color: "var(--sev-crit)", fontSize: 11, letterSpacing: "0.12em", marginBottom: 8 }}>
              {t("common.forbiddenCode")}
            </div>
            <div className="title">{t("webhooks.forbidden")}</div>
          </div>
        </section>
      </>
    );
  }

  return <WebhooksContent />;
}

function WebhooksContent() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const offset = Math.max(Number.parseInt(params.get("offset") ?? "0", 10) || 0, 0);
  const event = params.get("event") ?? undefined;
  const repo = params.get("repo") ?? undefined;

  const query = useWebhooks({ event, repo, limit: PAGE, offset }, true);
  const qc = useQueryClient();

  // Live-refresh the list when anyone replays a delivery (a new row appears).
  const onEvent = useCallback(
    (env: StreamEnvelope) => {
      if (env.topic === "webhook.replayed") void qc.invalidateQueries({ queryKey: ["webhooks"] });
    },
    [qc],
  );
  useEventStream(onEvent);

  const setFilter = (key: "event" | "repo", value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    next.delete("offset");
    setParams(next);
  };

  const setOffset = (o: number) => {
    const next = new URLSearchParams(params);
    if (o <= 0) next.delete("offset");
    else next.set("offset", String(o));
    setParams(next);
  };

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.webhooks") }]} />
      <PageHeader
        title={t("webhooks.title")}
        subtitle={t("webhooks.subtitle")}
      />

      <QueryBoundary query={query} loadingLabel={t("webhooks.loading")}>
        {(data) => (
          <Card
            title={t("webhooks.deliveries")}
            subtitle={t("webhooks.count", { count: data.total })}
            right={
              <span style={{ display: "inline-flex", gap: 8 }}>
                {data.events.length > 0 ? (
                  <label className="field" style={{ marginBottom: 0 }}>
                    <select value={event ?? ""} onChange={(e) => setFilter("event", e.target.value)}>
                      <option value="">{t("webhooks.allEvents")}</option>
                      {data.events.map((ev) => (
                        <option key={ev} value={ev}>
                          {ev}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {data.repos.length > 0 ? (
                  <label className="field" style={{ marginBottom: 0 }}>
                    <select value={repo ?? ""} onChange={(e) => setFilter("repo", e.target.value)}>
                      <option value="">{t("webhooks.allRepos")}</option>
                      {data.repos.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </span>
            }
            bodyClass="flush"
          >
            {data.rows.length === 0 ? (
              <EmptyState
                title={t("webhooks.empty")}
                hint={t("webhooks.emptyHint")}
              />
            ) : (
              <>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th />
                      <th>{t("columns.when")}</th>
                      <th>{t("columns.event")}</th>
                      <th>{t("columns.repo")}</th>
                      <th>{t("columns.signature")}</th>
                      <th className="num">{t("columns.size")}</th>
                      <th className="right">{t("columns.replay")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((row) => (
                      <DeliveryRow key={row.id} row={row} />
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
        )}
      </QueryBoundary>
    </>
  );
}

function DeliveryRow({ row }: { row: WebhookDeliveryRow }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { push } = useToast();
  const replay = useReplayWebhook();

  const eventLabel = [row.event, row.action].filter(Boolean).join(".") || row.event || "—";
  const repoSlug = row.owner && row.repo ? `${row.owner}/${row.repo}` : null;
  const sig =
    row.signature_ok === 1 ? (
      <Chip tone="good" dot>
        {t("webhooks.verified")}
      </Chip>
    ) : row.signature_ok === 0 ? (
      <Chip tone="danger" dot title={t("webhooks.rejectedTitle")}>
        {t("webhooks.rejected")}
      </Chip>
    ) : (
      <Chip tone="muted">{t("webhooks.na")}</Chip>
    );

  // Only signature-verified deliveries can be replayed — mirrors the server
  // guard (rejected bodies never passed verification).
  const replayable = row.signature_ok === 1;

  const doReplay = () => {
    if (!replayable) return;
    if (!window.confirm(t("webhooks.replayConfirm", { id: row.id, event: eventLabel }))) return;
    replay.mutate(row.id, {
      onSuccess: (data) => {
        push({
          tone: "info",
          title: t("webhooks.replayedTitle", { id: row.id }),
          body: data.newDeliveryId
            ? t("webhooks.dispatchedNew", { id: data.newDeliveryId, status: data.dispatchStatus })
            : t("webhooks.dispatched", { status: data.dispatchStatus }),
        });
      },
      onError: (err) => {
        const message = err instanceof ApiError ? err.message : t("webhooks.replayFailedBody");
        push({ tone: "danger", title: t("webhooks.replayFailed"), body: message });
      },
    });
  };

  return (
    <>
      <tr className={open ? "row-open" : undefined}>
        <td className="cell-toggle">
          <button
            type="button"
            className="btn-disclose"
            aria-expanded={open}
            aria-label={t(open ? "webhooks.collapse" : "webhooks.expand")}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "▾" : "▸"}
          </button>
        </td>
        <td className="muted" title={row.ts}>
          {relativeTime(row.ts)}
        </td>
        <td>
          <span className="mono strong">{eventLabel}</span>
          {row.replayed_from != null ? (
            <>
              {" "}
              <Chip tone="accent" title={t("webhooks.replayOfTitle", { id: row.replayed_from })}>
                {t("webhooks.replayOf", { id: row.replayed_from })}
              </Chip>
            </>
          ) : null}
        </td>
        <td className="mono">
          {repoSlug ? (
            <>
              <Link className="link" to={`/repos/${encodeURIComponent(row.owner!)}/${encodeURIComponent(row.repo!)}`}>
                {repoSlug}
              </Link>
              {row.number != null ? <span className="muted"> #{row.number}</span> : null}
            </>
          ) : (
            <span className="muted">—</span>
          )}
        </td>
        <td>{sig}</td>
        <td className="num muted">{formatBytes(row.payload_bytes)}</td>
        <td className="right">
          <button
            className="btn btn-ghost"
            onClick={doReplay}
            disabled={replay.isPending || !replayable}
            aria-disabled={replay.isPending || !replayable}
            aria-busy={replay.isPending}
            title={t(replayable ? "webhooks.replayTitle" : "webhooks.cantReplay")}
          >
            {replay.isPending ? <span className="spinner btn-spinner" /> : null}
            {t(replay.isPending ? "webhooks.replaying" : "webhooks.replay")}
          </button>
        </td>
      </tr>
      {open ? (
        <tr className="row-detail">
          <td colSpan={7}>
            <DeliveryPayload id={row.id} deliveryId={row.delivery_id} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function DeliveryPayload({ id, deliveryId }: { id: number; deliveryId: string | null }) {
  const { t } = useTranslation();
  const query = useWebhookDelivery(id);
  if (query.isPending) return <LoadingState label={t("webhooks.loadingPayload")} />;
  if (query.isError) {
    const message = query.error instanceof ApiError ? query.error.message : t("webhooks.payloadFailed");
    return <p style={{ color: "var(--sev-crit)", fontSize: 12.5, padding: "4px 2px" }}>{message}</p>;
  }
  const row = query.data;
  return (
    <div className="delivery-detail">
      <div className="delivery-meta">
        {deliveryId ? (
          <span className="kvi">
            <span className="kvi-k">X-GitHub-Delivery</span>
            <span className="kvi-v mono">{deliveryId}</span>
          </span>
        ) : null}
        <span className="kvi">
          <span className="kvi-k">{t("webhooks.captured")}</span>
          <span className="kvi-v">{row.ts}</span>
        </span>
      </div>
      {row.payload_json ? (
        <JsonView json={row.payload_json} />
      ) : (
        <p className="muted" style={{ fontSize: 12.5 }}>
          {t("webhooks.noPayload")}
        </p>
      )}
    </div>
  );
}
