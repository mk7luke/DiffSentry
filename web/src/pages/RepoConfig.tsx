import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import yaml from "js-yaml";
import { useRepoConfig, useUpdateRepoConfig } from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { useToast } from "../realtime/toast";
import { Breadcrumbs } from "../components/Shell";
import { Card, PageHeader } from "../components/primitives";
import { QueryBoundary, EmptyState } from "../components/states";
import { ConfigForm } from "../components/ConfigForm";
import { CodeEditor } from "../components/CodeEditor";
import { validateAgainstSchema } from "../lib/schema";
import { diffLines, diffStats } from "../lib/diff";
import { ApiError } from "../api/client";
import type { ConfigValidationError, JsonSchema, RepoConfigResponse } from "../api/types";

type Obj = Record<string, unknown>;

/** Serialize a config object to YAML; an empty object becomes "" (defaults). */
function toYaml(obj: Obj): string {
  if (!obj || Object.keys(obj).length === 0) return "";
  return yaml.dump(obj, { indent: 2, lineWidth: 100, sortKeys: false, noRefs: true });
}

interface ParseState {
  obj: Obj | null;
  error: string | null;
}

function parseYaml(t: TFunction, text: string): ParseState {
  if (text.trim() === "") return { obj: {}, error: null };
  try {
    const parsed = yaml.load(text);
    if (parsed === null || parsed === undefined) return { obj: {}, error: null };
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return { obj: null, error: t("repoConfig.mapping") };
    }
    return { obj: parsed as Obj, error: null };
  } catch (err) {
    return { obj: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function ValidationPanel({ errors }: { errors: ConfigValidationError[] }) {
  const { t } = useTranslation();
  if (errors.length === 0) {
    return (
      <div className="cfg-valid ok">
        <span className="dot" /> {t("repoConfig.valid")}
      </div>
    );
  }
  return (
    <div className="cfg-valid bad">
      <div className="cfg-valid-head">
        {t("repoConfig.errors", { count: errors.length })}
      </div>
      <ul>
        {errors.map((e, i) => (
          <li key={i}>
            <span className="mono">{e.path}</span> — {e.message}
          </li>
        ))}
      </ul>
    </div>
  );
}

function DiffPreview({ before, after }: { before: string; after: string }) {
  const { t } = useTranslation();
  const rows = useMemo(() => diffLines(before, after), [before, after]);
  const stats = diffStats(rows);
  if (stats.added === 0 && stats.removed === 0) {
    return <EmptyState title={t("repoConfig.noChanges")} hint={t("repoConfig.noChangesHint")} />;
  }
  return (
    <>
      <div className="cfg-diff-stats">
        <span className="add">+{stats.added}</span>
        <span className="del">−{stats.removed}</span>
      </div>
      <div className="cfg-diff" role="table">
        {rows.map((r, i) => (
          <div className={`cfg-diff-row ${r.type}`} role="row" key={i}>
            <span className="ln">{r.leftNo ?? ""}</span>
            <span className="txt left">{r.left ?? ""}</span>
            <span className="ln">{r.rightNo ?? ""}</span>
            <span className="txt right">{r.right ?? ""}</span>
          </div>
        ))}
      </div>
    </>
  );
}

function Editor({ data, owner, repo }: { data: RepoConfigResponse; owner: string; repo: string }) {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const { push } = useToast();
  const update = useUpdateRepoConfig(owner, repo);

  const baseline = data.yaml ?? "";
  const [yamlText, setYamlText] = useState(baseline);
  const [tab, setTab] = useState<"form" | "yaml">("form");
  const [mode, setMode] = useState<"commit" | "pr">("commit");
  const [message, setMessage] = useState("");

  // Re-sync to the committed YAML whenever it changes (initial load + after a
  // successful direct commit invalidates the query and refetches).
  useEffect(() => {
    setYamlText(baseline);
  }, [baseline]);

  const parse = useMemo(() => parseYaml(t, yamlText), [t, yamlText]);
  const schema = data.schema as JsonSchema;
  const errors = useMemo(
    () => (parse.obj ? validateAgainstSchema(parse.obj, schema) : []),
    [parse.obj, schema],
  );

  const dirty = yamlText !== baseline;
  const canManage = capabilities.manageConfig;
  // Editing is pointless for a viewer or a repo we can't commit to — keep the
  // form and YAML editor read-only together so the UI doesn't invite edits it
  // will then refuse to commit.
  const editingDisabled = !canManage || !data.editable;
  const blocked = editingDisabled || !!parse.error || errors.length > 0 || !dirty;

  function onFormChange(next: Obj) {
    setYamlText(toYaml(next));
  }

  async function commit() {
    if (blocked || update.isPending) return;
    try {
      const result = await update.mutateAsync({ yaml: yamlText, mode, message: message.trim() || undefined });
      if (result.mode === "pr") {
        // The toast component renders text only (no link), so surface the URL
        // itself rather than implying a clickable title.
        push({
          tone: "success",
          title: t("toast.openedPr", { number: result.prNumber }),
          body: result.prUrl ?? undefined,
        });
      } else {
        push({ tone: "success", title: t("repoConfig.committed"), body: `${owner}/${repo} · ${result.branch}` });
        setMessage("");
      }
    } catch (err) {
      let body = t("repoConfig.commitFailed");
      if (err instanceof ApiError) {
        body = err.message;
        const details = err.details as ConfigValidationError[] | undefined;
        if (Array.isArray(details) && details.length) {
          body = details.map((d) => `${d.path}: ${d.message}`).join("; ");
        }
      }
      push({ tone: "danger", title: t("repoConfig.rejected"), body });
    }
  }

  return (
    <>
      {!data.editable ? (
        <div className="cfg-banner warn">
          {t("repoConfig.unavailable")}
        </div>
      ) : !canManage ? (
        <div className="cfg-banner">
          <Trans i18nKey="repoConfig.readOnly" components={{ mono: <span className="mono" /> }} />
        </div>
      ) : null}

      {data.parseError ? (
        <div className="cfg-banner warn">
          <Trans
            i18nKey="repoConfig.parseError"
            components={{ mono: <span className="mono" />, error: <span className="mono">{data.parseError}</span> }}
          />
        </div>
      ) : null}

      <div className="grid two cfg-grid">
        <Card
          title={t("repoConfig.edit")}
          subtitle={
            data.defaultBranch ? t("repoConfig.defaultBranchNamed", { branch: data.defaultBranch }) : t("repoConfig.defaultBranch")
          }
          right={
            <div className="cfg-tabs">
              <button type="button" className={`btn btn-link ${tab === "form" ? "active" : ""}`} onClick={() => setTab("form")}>
                {t("repoConfig.form")}
              </button>
              <button type="button" className={`btn btn-link ${tab === "yaml" ? "active" : ""}`} onClick={() => setTab("yaml")}>
                YAML
              </button>
            </div>
          }
        >
          {tab === "form" ? (
            parse.error ? (
              <EmptyState title={t("repoConfig.fixYaml")} hint={t("repoConfig.fixYamlHint")} />
            ) : (
              <div className="cfg-form-scroll">
                <ConfigForm schema={schema} value={parse.obj ?? {}} onChange={onFormChange} disabled={editingDisabled} />
              </div>
            )
          ) : (
            <CodeEditor value={yamlText} onChange={setYamlText} minHeight={420} readOnly={editingDisabled} />
          )}
          {parse.error ? (
            <div className="cfg-valid bad" style={{ marginTop: 12 }}>
              <div className="cfg-valid-head">{t("repoConfig.yamlError")}</div>
              <div className="mono">{parse.error}</div>
            </div>
          ) : (
            <div style={{ marginTop: 12 }}>
              <ValidationPanel errors={errors} />
            </div>
          )}
        </Card>

        <div className="grid stack">
          <Card title={t("repoConfig.commitTitle")} subtitle={t("repoConfig.commitSubtitle")}>
            <div className="cfg-commit">
              <fieldset className="cfg-mode">
                <label>
                  <input
                    type="radio"
                    name="mode"
                    checked={mode === "commit"}
                    disabled={editingDisabled}
                    onChange={() => setMode("commit")}
                  />
                  <Trans
                    i18nKey="repoConfig.commitDirect"
                    components={{ branch: <span className="mono">{data.defaultBranch ?? t("repoConfig.branchFallback")}</span> }}
                  />
                </label>
                <label>
                  <input
                    type="radio"
                    name="mode"
                    checked={mode === "pr"}
                    disabled={editingDisabled}
                    onChange={() => setMode("pr")}
                  />
                  {t("repoConfig.openPr")}
                </label>
              </fieldset>
              <label className="cfg-row">
                <span className="cfg-label">{t("repoConfig.message")}</span>
                <input
                  className="cfg-input"
                  value={message}
                  // The message the server commits when this is blank, so not translated.
                  placeholder="Update .diffsentry.yaml via DiffSentry command center"
                  onChange={(e) => setMessage(e.target.value)}
                  disabled={editingDisabled}
                />
              </label>
              <div className="cfg-commit-actions">
                <button type="button" className="btn btn-ghost" disabled={!dirty} onClick={() => setYamlText(baseline)}>
                  {t("common.reset")}
                </button>
                <button type="button" className="btn btn-primary" disabled={blocked || update.isPending} onClick={commit}>
                  {update.isPending ? (
                    <span className="spinner btn-spinner" />
                  ) : null}
                  {t(mode === "pr" ? "repoConfig.openPrButton" : "repoConfig.commit")}
                </button>
              </div>
              {!dirty ? <p className="cfg-hint">{t("repoConfig.nothing")}</p> : null}
            </div>
          </Card>

          <Card title={t("repoConfig.diff")} subtitle={t("repoConfig.diffSubtitle")} bodyClass="flush">
            <div className="cfg-diff-wrap">
              <DiffPreview before={baseline} after={yamlText} />
            </div>
          </Card>
        </div>
      </div>
    </>
  );
}

export function RepoConfigPage() {
  const { t } = useTranslation();
  const params = useParams();
  const owner = params.owner ?? "";
  const repo = params.repo ?? "";
  const query = useRepoConfig(owner, repo);

  return (
    <>
      <Breadcrumbs
        crumbs={[
          { label: t("nav.repos"), to: "/overview" },
          { label: `${owner}/${repo}`, to: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` },
          { label: t("repoConfig.crumb") },
        ]}
      />
      <PageHeader
        title={t("repoConfig.title")}
        subtitle={
          <>
            <span className="mono">{owner}/{repo}</span> · <span className="mono">.diffsentry.yaml</span>
          </>
        }
        right={
          <Link className="btn btn-ghost" to={`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`}>
            {t("repoConfig.back")}
          </Link>
        }
      />
      <QueryBoundary query={query} loadingLabel={t("repoConfig.loading")}>
        {(data) => <Editor data={data} owner={owner} repo={repo} />}
      </QueryBoundary>
    </>
  );
}
