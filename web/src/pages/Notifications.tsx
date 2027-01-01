import { useState } from "react";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import {
  useNotifications,
  useCreateChannel,
  useUpdateChannel,
  useDeleteChannel,
  useTestChannel,
  useCreateAlertRule,
  useUpdateAlertRule,
  useDeleteAlertRule,
} from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { useToast } from "../realtime/toast";
import { Breadcrumbs } from "../components/Shell";
import { Card, Chip, PageHeader } from "../components/primitives";
import { EmptyState, LoadingState, QueryBoundary } from "../components/states";
import { ApiError } from "../api/client";
import type { AlertRule, ChannelType, NotificationChannel } from "../api/types";
import type { TKey } from "../i18n";
import { relativeTime } from "../lib/format";
import { valueLabel } from "../lib/labels";

const CHANNEL_TYPES: ChannelType[] = ["slack", "discord", "webhook", "email"];
const EVENT_LABELS: Record<string, TKey> = {
  finding: "notifications.events.finding",
  review_failed: "notifications.events.review_failed",
  budget: "notifications.events.budget",
  digest: "notifications.events.digest",
  any: "notifications.events.any",
};
const SEVERITIES = ["critical", "major", "minor", "nit"];

export function NotificationsPage() {
  const { t } = useTranslation();
  const { capabilities, isLoading } = useAuth();

  if (isLoading) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.notifications") }]} />
        <PageHeader title={t("nav.notifications")} subtitle={t("common.adminOnly")} />
        <LoadingState />
      </>
    );
  }

  if (!capabilities.manageNotifications) {
    return (
      <>
        <Breadcrumbs crumbs={[{ label: t("nav.notifications") }]} />
        <PageHeader title={t("nav.notifications")} subtitle={t("common.adminOnly")} />
        <section className="card tone-danger">
          <div className="empty">
            <div className="mono" style={{ color: "var(--sev-crit)", fontSize: 11, letterSpacing: "0.12em", marginBottom: 8 }}>
              {t("common.forbiddenCode")}
            </div>
            <div className="title">{t("notifications.forbidden")}</div>
          </div>
        </section>
      </>
    );
  }

  return <NotificationsContent />;
}

function NotificationsContent() {
  const { t } = useTranslation();
  const query = useNotifications(true);
  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.notifications") }]} />
      <PageHeader
        title={t("nav.notifications")}
        subtitle={t("notifications.subtitle")}
      />
      <QueryBoundary query={query} loadingLabel={t("notifications.loading")}>
        {(data) => (
          <>
            <ChannelsCard channels={data.channels} />
            <div style={{ marginTop: 16 }}>
              <RulesCard rules={data.rules} channels={data.channels} />
            </div>
            <div style={{ marginTop: 16 }}>
              <DeliveriesCard deliveries={data.deliveries} />
            </div>
          </>
        )}
      </QueryBoundary>
    </>
  );
}

// ─── Channels ───────────────────────────────────────────────────────

function configSummary(ch: NotificationChannel): string {
  const c = ch.config ?? {};
  if (ch.type === "slack" || ch.type === "discord") return String(c.webhookUrl ?? "—");
  if (ch.type === "webhook") return String(c.url ?? "—");
  if (ch.type === "email") return String(c.to ?? "—");
  return "—";
}

function ChannelsCard({ channels }: { channels: NotificationChannel[] }) {
  const { t } = useTranslation();
  const create = useCreateChannel();
  const update = useUpdateChannel();
  const del = useDeleteChannel();
  const test = useTestChannel();
  const { push } = useToast();

  const [type, setType] = useState<ChannelType>("slack");
  const [name, setName] = useState("");
  const [secret, setSecret] = useState(""); // webhookUrl / url (non-email channels)
  const EMPTY_EMAIL = { to: "", host: "", port: "", from: "", user: "", pass: "", secure: false };
  const [email, setEmail] = useState(EMPTY_EMAIL);

  const secretLabel = t(type === "webhook" ? "notifications.webhookUrl" : "notifications.incomingUrl");
  // An email channel only needs a recipient to be created — the SMTP server
  // fields are optional and fall back to the NOTIFY_SMTP_* env at send time.
  const canSubmit = type === "email" ? email.to.trim().length > 0 : secret.trim().length > 0;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    let config: Record<string, unknown>;
    if (type === "email") {
      config = { to: email.to.trim(), secure: email.secure };
      if (email.host.trim()) config.host = email.host.trim();
      if (email.from.trim()) config.from = email.from.trim();
      if (email.port.trim()) config.port = Number(email.port.trim());
      if (email.user.trim()) config.user = email.user.trim();
      if (email.pass) config.pass = email.pass;
    } else {
      const value = secret.trim();
      config = type === "webhook" ? { url: value } : { webhookUrl: value };
    }
    create.mutate(
      { type, name: name.trim() || null, config },
      {
        onSuccess: () => {
          setName("");
          setSecret("");
          setEmail(EMPTY_EMAIL);
          push({ tone: "success", title: t("notifications.added") });
        },
        onError: (err) => push({ tone: "danger", title: t("notifications.addFailed"), body: msg(t, err) }),
      },
    );
  };

  const runTest = (id: number) => {
    test.mutate(id, {
      onSuccess: (r) =>
        push({
          tone: r.ok ? "success" : "danger",
          title: t(r.ok ? "notifications.testSent" : "notifications.testFailed"),
          body: r.detail,
        }),
      onError: (err) => push({ tone: "danger", title: t("notifications.testFailed"), body: msg(t, err) }),
    });
  };

  return (
    <Card title={t("notifications.channels")} subtitle={t("notifications.channelsSubtitle")}>
      <form onSubmit={submit} className="role-form" style={{ flexWrap: "wrap" }}>
        <label className="field">
          {t("columns.type")}
          <select value={type} onChange={(e) => setType(e.target.value as ChannelType)}>
            {CHANNEL_TYPES.map((c) => (
              <option key={c} value={c}>
                {valueLabel(t, "channelType", c)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {t("columns.name")}
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("notifications.namePlaceholder")} autoComplete="off" />
        </label>
        {type === "email" ? (
          <>
            <label className="field" style={{ minWidth: 200 }}>
              {t("notifications.recipient")}
              <input value={email.to} onChange={(e) => setEmail((s) => ({ ...s, to: e.target.value }))} placeholder="oncall@example.com" autoComplete="off" />
            </label>
            <label className="field" style={{ minWidth: 200 }}>
              {t("notifications.smtpHost")}
              <input value={email.host} onChange={(e) => setEmail((s) => ({ ...s, host: e.target.value }))} placeholder="smtp.example.com" autoComplete="off" />
            </label>
            <label className="field" style={{ width: 90 }}>
              {t("notifications.port")}
              <input value={email.port} onChange={(e) => setEmail((s) => ({ ...s, port: e.target.value }))} placeholder="587" inputMode="numeric" autoComplete="off" />
            </label>
            <label className="field" style={{ minWidth: 200 }}>
              {t("notifications.from")}
              <input value={email.from} onChange={(e) => setEmail((s) => ({ ...s, from: e.target.value }))} placeholder="diffsentry@example.com" autoComplete="off" />
            </label>
            <label className="field" style={{ minWidth: 150 }}>
              {t("notifications.username")}
              <input value={email.user} onChange={(e) => setEmail((s) => ({ ...s, user: e.target.value }))} placeholder={t("notifications.optional")} autoComplete="off" />
            </label>
            <label className="field" style={{ minWidth: 150 }}>
              {t("notifications.password")}
              <input type="password" value={email.pass} onChange={(e) => setEmail((s) => ({ ...s, pass: e.target.value }))} placeholder={t("notifications.optional")} autoComplete="new-password" />
            </label>
            <label className="field" style={{ justifyContent: "end" }}>
              <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                <input type="checkbox" checked={email.secure} onChange={(e) => setEmail((s) => ({ ...s, secure: e.target.checked }))} />
                {t("notifications.tls")}
              </span>
            </label>
          </>
        ) : (
          <label className="field" style={{ flex: 1, minWidth: 240 }}>
            {secretLabel}
            <input value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="https://…" autoComplete="off" />
          </label>
        )}
        <button type="submit" className="btn btn-primary" disabled={create.isPending || !canSubmit}>
          {t(create.isPending ? "common.adding" : "notifications.addChannel")}
        </button>
      </form>
      {type === "email" ? (
        <p className="muted" style={{ fontSize: 11, marginTop: 8 }}>
          <Trans i18nKey="notifications.smtpNote" components={{ mono: <span className="mono" /> }} />
        </p>
      ) : null}

      {channels.length === 0 ? (
        <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>
          {t("notifications.noChannels")}
        </p>
      ) : (
        <table className="tbl" style={{ marginTop: 14 }}>
          <thead>
            <tr>
              <th>{t("columns.type")}</th>
              <th>{t("columns.name")}</th>
              <th>{t("columns.destination")}</th>
              <th>{t("columns.status")}</th>
              <th className="right">{t("columns.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {channels.map((ch) => (
              <tr key={ch.id}>
                <td>
                  <Chip tone="accent" uppercase>
                    {valueLabel(t, "channelType", ch.type)}
                  </Chip>
                </td>
                <td>{ch.name ?? <span className="muted">—</span>}</td>
                <td className="mono muted" title={configSummary(ch)}>
                  {configSummary(ch)}
                </td>
                <td>
                  <Chip tone={ch.enabled ? "good" : "muted"} dot>
                    {t(ch.enabled ? "notifications.enabled" : "notifications.disabled")}
                  </Chip>
                </td>
                <td className="right" style={{ whiteSpace: "nowrap" }}>
                  <button className="btn btn-ghost" onClick={() => runTest(ch.id)} disabled={test.isPending}>
                    {t("notifications.sendTest")}
                  </button>{" "}
                  <button
                    className="btn btn-link"
                    onClick={() => update.mutate({ id: ch.id, patch: { enabled: !ch.enabled } })}
                    disabled={update.isPending}
                  >
                    {t(ch.enabled ? "notifications.disable" : "notifications.enable")}
                  </button>{" "}
                  <button
                    className="btn btn-link"
                    onClick={() => {
                      if (window.confirm(t("notifications.deleteConfirm", { name: ch.name ?? valueLabel(t, "channelType", ch.type) }))) del.mutate(ch.id);
                    }}
                    disabled={del.isPending}
                  >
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

// ─── Rules ──────────────────────────────────────────────────────────

function RulesCard({ rules, channels }: { rules: AlertRule[]; channels: NotificationChannel[] }) {
  const { t } = useTranslation();
  const create = useCreateAlertRule();
  const update = useUpdateAlertRule();
  const del = useDeleteAlertRule();
  const { push } = useToast();

  const [event, setEvent] = useState("finding");
  const [minSeverity, setMinSeverity] = useState("critical");
  const [scope, setScope] = useState("");
  const [channelId, setChannelId] = useState<number | "">(channels[0]?.id ?? "");
  const [name, setName] = useState("");

  const channelName = (id: number | null) => channels.find((c) => c.id === id)?.name ?? (id != null ? `#${id}` : "—");

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (channelId === "") {
      push({ tone: "danger", title: t("notifications.pickChannel") });
      return;
    }
    const condition: { event: string; minSeverity?: string } = { event };
    if (event === "finding") condition.minSeverity = minSeverity;
    create.mutate(
      { name: name.trim() || null, scope: scope.trim() || "global", condition, channelId: Number(channelId) },
      {
        onSuccess: () => {
          setName("");
          setScope("");
          push({ tone: "success", title: t("notifications.ruleAdded") });
        },
        onError: (err) => push({ tone: "danger", title: t("notifications.addFailed"), body: msg(t, err) }),
      },
    );
  };

  return (
    <Card
      title={t("notifications.alertRules")}
      subtitle={t("notifications.alertSubtitle", { event: "digest" })}
    >
      {channels.length === 0 ? (
        <p className="muted" style={{ fontSize: 12 }}>
          {t("notifications.needChannel")}
        </p>
      ) : (
        <form onSubmit={submit} className="role-form" style={{ flexWrap: "wrap" }}>
          <label className="field">
            {t("columns.event")}
            <select value={event} onChange={(e) => setEvent(e.target.value)}>
              {Object.keys(EVENT_LABELS).map((ev) => (
                <option key={ev} value={ev}>
                  {t(EVENT_LABELS[ev])}
                </option>
              ))}
            </select>
          </label>
          {event === "finding" ? (
            <label className="field">
              {t("notifications.minSeverity")}
              <select value={minSeverity} onChange={(e) => setMinSeverity(e.target.value)}>
                {SEVERITIES.map((s) => (
                  <option key={s} value={s}>
                    {valueLabel(t, "severity", s)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="field">
            {t("columns.scope")}
            <input value={scope} onChange={(e) => setScope(e.target.value)} placeholder={t("notifications.scopePlaceholder")} autoComplete="off" />
          </label>
          <label className="field">
            {t("columns.channel")}
            <select value={channelId} onChange={(e) => setChannelId(e.target.value === "" ? "" : Number(e.target.value))}>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name ?? `${valueLabel(t, "channelType", c.type)} #${c.id}`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {t("columns.name")}
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("notifications.ruleNamePlaceholder")} autoComplete="off" />
          </label>
          <button type="submit" className="btn btn-primary" disabled={create.isPending}>
            {t(create.isPending ? "common.adding" : "notifications.addRule")}
          </button>
        </form>
      )}

      {rules.length === 0 ? (
        <p className="muted" style={{ fontSize: 12, marginTop: 14 }}>
          {t("notifications.noRules")}
        </p>
      ) : (
        <table className="tbl" style={{ marginTop: 14 }}>
          <thead>
            <tr>
              <th>{t("columns.event")}</th>
              <th>{t("columns.scope")}</th>
              <th>{t("columns.channel")}</th>
              <th>{t("columns.status")}</th>
              <th className="right">{t("columns.actions")}</th>
            </tr>
          </thead>
          <tbody>
            {rules.map((r) => (
              <tr key={r.id}>
                <td>
                  {EVENT_LABELS[r.condition.event] ? t(EVENT_LABELS[r.condition.event]) : r.condition.event}
                  {r.condition.event === "finding" && r.condition.minSeverity ? (
                    <span className="muted"> ≥ {valueLabel(t, "severity", r.condition.minSeverity)}</span>
                  ) : null}
                  {r.name ? <div className="muted" style={{ fontSize: 11 }}>{r.name}</div> : null}
                </td>
                <td className="mono muted">{r.scope ?? "global"}</td>
                <td>{channelName(r.channel_id)}</td>
                <td>
                  <Chip tone={r.enabled ? "good" : "muted"} dot>
                    {t(r.enabled ? "common.on" : "common.off")}
                  </Chip>
                </td>
                <td className="right" style={{ whiteSpace: "nowrap" }}>
                  <button
                    className="btn btn-link"
                    onClick={() => update.mutate({ id: r.id, patch: { enabled: !r.enabled } })}
                    disabled={update.isPending}
                  >
                    {t(r.enabled ? "notifications.disable" : "notifications.enable")}
                  </button>{" "}
                  <button className="btn btn-link" onClick={() => del.mutate(r.id)} disabled={del.isPending}>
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

// ─── Deliveries ─────────────────────────────────────────────────────

function DeliveriesCard({ deliveries }: { deliveries: import("../api/types").NotificationDeliveryRow[] }) {
  const { t } = useTranslation();
  return (
    <Card title={t("notifications.recent")} subtitle={t("notifications.recentSubtitle")} bodyClass="flush">
      {deliveries.length === 0 ? (
        <EmptyState title={t("notifications.noDeliveries")} hint={t("notifications.noDeliveriesHint")} />
      ) : (
        <table className="tbl rail">
          <thead>
            <tr>
              <th>{t("columns.when")}</th>
              <th>{t("columns.channel")}</th>
              <th>{t("columns.trigger")}</th>
              <th>{t("columns.target")}</th>
              <th>{t("columns.status")}</th>
              <th>{t("columns.detail")}</th>
            </tr>
          </thead>
          <tbody>
            {deliveries.map((d) => (
              <tr key={d.id}>
                <td className="muted" title={d.ts}>
                  {relativeTime(d.ts)}
                </td>
                <td>
                  {d.channel_name ?? (d.channel_type ? valueLabel(t, "channelType", d.channel_type) : "—")}
                  {d.channel_type ? <span className="muted"> ({valueLabel(t, "channelType", d.channel_type)})</span> : null}
                </td>
                <td className="mono">{d.trigger ?? "—"}</td>
                <td className="mono muted">{d.target ?? "—"}</td>
                <td>
                  <Chip tone={d.status === "ok" ? "good" : "danger"} dot>
                    {valueLabel(t, "deliveryStatus", d.status)}
                  </Chip>
                </td>
                <td className="muted" style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={d.detail ?? ""}>
                  {d.detail ?? "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

function msg(t: TFunction, err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return t("common.somethingWrong");
}
