import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useRepoSettings, useSettings, useUpdateRepoSettings, useUpdateSettings } from "../api/hooks";
import { ApiError } from "../api/client";
import { useToast } from "../realtime/toast";
import { useEventStream, type SettingsChangedPayload } from "../realtime/useEventStream";
import { Card, Switch } from "./primitives";
import { QueryBoundary } from "./states";
import type {
  GlobalSettings,
  GlobalSettingsPatch,
  LogLevel,
  Profile,
  RepoSettings,
  RepoSettingsPatch,
} from "../api/types";

const LOG_LEVELS: LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];
const PROFILES: Profile[] = ["chill", "assertive", "quiet"];

function errMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError ? e.message : fallback;
}

/** A labelled control row: title + description on the left, control on the right. */
function Row(props: { title: ReactNode; desc?: ReactNode; children: ReactNode }) {
  return (
    <div className="setting-row">
      <div className="setting-meta">
        <div className="setting-title">{props.title}</div>
        {props.desc ? <div className="setting-desc">{props.desc}</div> : null}
      </div>
      <div className="setting-control">{props.children}</div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Global operator controls — admin only. A prominent Pause-All switch plus the
// grouped review defaults (auto-review, profile, log level, max files).
// ─────────────────────────────────────────────────────────────────────────────

export function GlobalSettingsControls() {
  const { t } = useTranslation();
  const query = useSettings(true);
  const qc = useQueryClient();

  // Keep the panel live if another admin (or the kill switch) changes settings.
  useEventStream(
    useCallback(
      (env) => {
        if (env.topic === "settings.changed") void qc.invalidateQueries({ queryKey: ["settings"] });
      },
      [qc],
    ),
  );

  return (
    <QueryBoundary query={query} loadingLabel={t("controls.loading")}>
      {(data) => <GlobalSettingsForm settings={data.settings} />}
    </QueryBoundary>
  );
}

function GlobalSettingsForm({ settings }: { settings: GlobalSettings }) {
  const { t } = useTranslation();
  const update = useUpdateSettings();
  const { push } = useToast();

  const save = (patch: GlobalSettingsPatch, label: string) =>
    update.mutate(patch, {
      onSuccess: () => push({ tone: "success", title: t("controls.updated"), body: label }),
      onError: (e) => push({ tone: "danger", title: t("controls.updateFailed"), body: errMessage(e, t("common.somethingWrong")) }),
    });

  const togglePause = () => {
    const next = !settings.pauseAll;
    if (next && !window.confirm(t("controls.pauseConfirm"))) {
      return;
    }
    save({ pauseAll: next }, next ? t("controls.allPaused") : t("actions.resumed"));
  };

  return (
    <>
      <section className={`pause-banner${settings.pauseAll ? " paused" : ""}`} aria-live="polite">
        <div className="pause-info">
          <div className="pause-dot" aria-hidden="true" />
          <div>
            <div className="pause-status">{settings.pauseAll ? t("controls.statusPaused") : t("controls.statusActive")}</div>
            <p className="muted" style={{ margin: "3px 0 0", fontSize: 12 }}>
              {settings.pauseAll
                ? t("controls.pausedBody")
                : t("controls.activeBody")}
            </p>
          </div>
        </div>
        <button
          type="button"
          className={`btn ${settings.pauseAll ? "btn-primary" : "btn-danger"}`}
          onClick={togglePause}
          disabled={update.isPending}
          aria-busy={update.isPending}
        >
          {settings.pauseAll ? t("controls.resumeAll") : t("controls.pauseAll")}
        </button>
      </section>

      <div style={{ marginTop: 16 }}>
        <Card title={t("controls.defaults")} subtitle={t("controls.defaultsSubtitle")}>
          <div className="setting-list">
            <Row
              title={t("controls.autoReviewNew")}
              desc={t("controls.autoReviewNewDesc")}
            >
              <Switch
                aria-label={t("controls.autoReviewDefault")}
                checked={settings.autoReview}
                disabled={update.isPending}
                onChange={(next) => save({ autoReview: next }, next ? t("controls.autoReviewEnabled") : t("controls.autoReviewDisabled"))}
              />
            </Row>

            <Row
              title={t("controls.defaultProfile")}
              desc={t("controls.defaultProfileDesc", { chill: "chill", assertive: "assertive", quiet: "quiet" })}
            >
              <select
                value={settings.defaultProfile}
                disabled={update.isPending}
                onChange={(e) => save({ defaultProfile: e.target.value as Profile }, t("controls.defaultProfileSet", { value: e.target.value }))}
                style={{ width: 160 }}
              >
                {PROFILES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </Row>

            <Row title={t("controls.logLevel")} desc={t("controls.logLevelDesc")}>
              <select
                value={settings.logLevel}
                disabled={update.isPending}
                onChange={(e) => save({ logLevel: e.target.value as LogLevel }, t("controls.logLevelSet", { value: e.target.value }))}
                style={{ width: 160 }}
              >
                {LOG_LEVELS.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </Row>

            <Row title={t("controls.maxFiles")} desc={t("controls.maxFilesDesc")}>
              <MaxFilesControl
                value={settings.maxFiles}
                pending={update.isPending}
                onSave={(v) => save({ maxFiles: v }, v == null ? t("controls.maxFilesEnv") : t("controls.maxFilesSet", { value: v }))}
              />
            </Row>
          </div>
        </Card>
      </div>
    </>
  );
}

/** Number input with Save + Reset (null clears to the env default). */
function MaxFilesControl(props: { value: number | null; pending: boolean; onSave: (v: number | null) => void }) {
  const { t } = useTranslation();
  const [raw, setRaw] = useState(props.value == null ? "" : String(props.value));
  useEffect(() => {
    setRaw(props.value == null ? "" : String(props.value));
  }, [props.value]);

  // Strict: only an all-digits string is a valid count. Number.parseInt would
  // accept "25abc"/"2.5"; Number("25abc") is NaN, and /^\d+$/ rejects decimals.
  const trimmed = raw.trim();
  const isNumeric = /^\d+$/.test(trimmed);
  const parsed = trimmed === "" ? null : isNumeric ? Number(trimmed) : Number.NaN;
  const invalid =
    trimmed !== "" && (!isNumeric || !Number.isInteger(parsed as number) || (parsed as number) < 1 || (parsed as number) > 500);
  const dirty = (props.value == null ? "" : String(props.value)) !== trimmed;

  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <input
        type="text"
        inputMode="numeric"
        value={raw}
        placeholder={t("configForm.unset")}
        onChange={(e) => setRaw(e.target.value)}
        disabled={props.pending}
        aria-label={t("controls.maxFiles")}
        aria-invalid={invalid}
        style={{ width: 90 }}
      />
      <button
        type="button"
        className="btn btn-ghost"
        disabled={props.pending || invalid || !dirty}
        onClick={() => props.onSave(parsed)}
      >
        {t("common.save")}
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-repo overrides — admin only. Each field can inherit the global default or
// pin a repo-specific value. Rendered on the repo detail page.
// ─────────────────────────────────────────────────────────────────────────────

export function RepoSettingsCard({ owner, repo }: { owner: string; repo: string }) {
  const { t } = useTranslation();
  const query = useRepoSettings(owner, repo, true);
  const qc = useQueryClient();

  // Keep the card live when this repo's overrides change elsewhere. A global
  // change is included because it can shift the inherited (effective) values.
  useEventStream(
    useCallback(
      (env) => {
        if (env.topic !== "settings.changed") return;
        const scope = (env.payload as SettingsChangedPayload).scope;
        if (scope === `${owner}/${repo}` || scope === "global") {
          void qc.invalidateQueries({ queryKey: ["repoSettings", owner, repo] });
        }
      },
      [qc, owner, repo],
    ),
  );

  return (
    <Card title={t("controls.overrides")} subtitle={t("controls.overridesSubtitle")}>
      <QueryBoundary query={query} loadingLabel={t("controls.loadingOverrides")}>
        {(data) => <RepoSettingsForm owner={owner} repo={repo} settings={data.settings} />}
      </QueryBoundary>
    </Card>
  );
}

/** A tri-state value: "inherit" (null), "on" (true), or "off" (false). */
function triState(v: boolean | null): "inherit" | "on" | "off" {
  return v == null ? "inherit" : v ? "on" : "off";
}

function RepoSettingsForm({ owner, repo, settings }: { owner: string; repo: string; settings: RepoSettings }) {
  const { t } = useTranslation();
  const update = useUpdateRepoSettings(owner, repo);
  const { push } = useToast();

  const save = (patch: RepoSettingsPatch, label: string) =>
    update.mutate(patch, {
      onSuccess: () => push({ tone: "success", title: t("controls.repoUpdated", { repo: `${owner}/${repo}` }), body: label }),
      onError: (e) => push({ tone: "danger", title: t("controls.updateFailed"), body: errMessage(e, t("common.somethingWrong")) }),
    });

  return (
    <div className="setting-list">
      <Row title={t("controls.autoReview")} desc={t("controls.autoReviewDesc")}>
        <select
          value={triState(settings.autoReview)}
          disabled={update.isPending}
          onChange={(e) => {
            const v = e.target.value;
            const next = v === "inherit" ? null : v === "on";
            save({ autoReview: next }, t(v === "inherit" ? "controls.autoInherit" : v === "on" ? "controls.autoOn" : "controls.autoOff"));
          }}
          style={{ width: 160 }}
        >
          <option value="inherit">{t("controls.inheritGlobal")}</option>
          <option value="on">{t("common.on")}</option>
          <option value="off">{t("common.off")}</option>
        </select>
      </Row>

      <Row title={t("columns.profile")} desc={t("controls.profileDesc")}>
        <select
          value={settings.profile ?? "inherit"}
          disabled={update.isPending}
          onChange={(e) => {
            const v = e.target.value;
            const next = v === "inherit" ? null : (v as Profile);
            save({ profile: next }, v === "inherit" ? t("controls.profileInherit") : t("controls.profileSet", { value: v }));
          }}
          style={{ width: 160 }}
        >
          <option value="inherit">{t("controls.inheritDefault")}</option>
          {PROFILES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </Row>

      <Row title={t("controls.maxFiles")} desc={t("controls.repoMaxFilesDesc")}>
        <MaxFilesControl
          value={settings.maxFiles}
          pending={update.isPending}
          onSave={(v) => save({ maxFiles: v }, v == null ? t("controls.maxFilesInherit") : t("controls.maxFilesSet", { value: v }))}
        />
      </Row>
    </div>
  );
}
