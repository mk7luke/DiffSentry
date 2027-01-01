import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import {
  useBulkDeleteLearnings,
  useCreateGlobalLearning,
  useCreateLearning,
  useDeleteGlobalLearning,
  useDeleteLearning,
  useLearnings,
  usePromoteLearning,
  useTestLearning,
  useUpdateGlobalLearning,
  useUpdateLearning,
  type BulkDeleteRef,
  type LearningWrite,
} from "../api/hooks";
import { useAuth } from "../auth/useAuth";
import { useEventStream } from "../realtime/useEventStream";
import { Breadcrumbs } from "../components/Shell";
import { Card, Chip, PageHeader } from "../components/primitives";
import { EmptyState, QueryBoundary } from "../components/states";
import { ApiError } from "../api/client";
import type { DuplicateGroup, Learning } from "../api/types";
import { relativeTime } from "../lib/format";

// A learning plus the scope it lives in — the unit the page renders, selects,
// edits and deletes. `repoLabel` is the owner/repo string ("" for global).
interface Item {
  scope: "global" | "repo";
  owner?: string;
  repo?: string;
  repoLabel: string;
  learning: Learning;
}

function keyOf(it: Item): string {
  return it.scope === "global" ? `g:${it.learning.id}` : `r:${it.repoLabel}:${it.learning.id}`;
}

function errText(t: TFunction, err: unknown): string | null {
  if (err instanceof ApiError) return err.message;
  return err ? t("common.somethingWrong") : null;
}

export function LearningsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const query = useLearnings();

  // Refresh when anyone (including other sessions) changes a learning.
  const onEvent = useCallback(
    (env: { topic: string }) => {
      if (env.topic === "learning.changed") void qc.invalidateQueries({ queryKey: ["learnings"] });
    },
    [qc],
  );
  useEventStream(onEvent);

  return (
    <>
      <Breadcrumbs crumbs={[{ label: t("nav.learnings") }]} />
      <PageHeader
        title={t("nav.learnings")}
        subtitle={t("learnings.subtitle")}
      />
      <QueryBoundary query={query} loadingLabel={t("learnings.loading")}>
        {(data) => <LearningsContent data={data} />}
      </QueryBoundary>
    </>
  );
}

function LearningsContent({
  data,
}: {
  data: { global: Learning[]; repos: { owner: string; repo: string; learnings: Learning[] }[]; duplicates: DuplicateGroup[] };
}) {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const canWrite = capabilities.manageLearnings;

  // Flatten into render units.
  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    for (const l of data.global) out.push({ scope: "global", repoLabel: "", learning: l });
    for (const r of data.repos) {
      for (const l of r.learnings) {
        out.push({ scope: "repo", owner: r.owner, repo: r.repo, repoLabel: `${r.owner}/${r.repo}`, learning: l });
      }
    }
    return out;
  }, [data]);

  const repoLabels = useMemo(() => data.repos.map((r) => `${r.owner}/${r.repo}`), [data.repos]);

  const [search, setSearch] = useState("");
  const [scopeFilter, setScopeFilter] = useState<string>("all"); // "all" | "global" | owner/repo
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((it) => {
      if (scopeFilter === "global" && it.scope !== "global") return false;
      if (scopeFilter !== "all" && scopeFilter !== "global" && it.repoLabel !== scopeFilter) return false;
      if (!q) return true;
      return (
        it.learning.content.toLowerCase().includes(q) ||
        (it.learning.path ?? "").toLowerCase().includes(q) ||
        it.repoLabel.toLowerCase().includes(q)
      );
    });
  }, [items, search, scopeFilter]);

  const toggle = useCallback((key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const bulkDelete = useBulkDeleteLearnings();
  const onBulkDelete = () => {
    const refs: BulkDeleteRef[] = filtered
      .filter((it) => selected.has(keyOf(it)))
      .map((it) => ({ scope: it.scope, owner: it.owner, repo: it.repo, id: it.learning.id }));
    if (refs.length === 0) return;
    if (!window.confirm(t("learnings.confirmDelete", { count: refs.length }))) {
      return;
    }
    bulkDelete.mutate(refs, { onSuccess: () => setSelected(new Set()) });
  };

  const selectedCount = filtered.filter((it) => selected.has(keyOf(it))).length;

  // Group filtered items: global first, then per repo (preserving repo order).
  const globalItems = filtered.filter((it) => it.scope === "global");
  const repoGroups = data.repos
    .map((r) => ({
      label: `${r.owner}/${r.repo}`,
      owner: r.owner,
      repo: r.repo,
      items: filtered.filter((it) => it.repoLabel === `${r.owner}/${r.repo}`),
    }))
    .filter((g) => g.items.length > 0);

  return (
    <>
      {canWrite ? <NewLearningCard repoLabels={repoLabels} /> : null}

      {data.duplicates.length > 0 ? <DuplicatesCard groups={data.duplicates} canWrite={canWrite} /> : null}

      <TestSnippetCard repoLabels={repoLabels} />

      <Card
        title={t("learnings.all")}
        subtitle={t("learnings.summary", { count: data.repos.length, total: items.length, global: data.global.length })}
        right={
          <div className="learn-toolbar">
            <input
              type="search"
              placeholder={t("learnings.search")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ width: 240 }}
            />
            <select value={scopeFilter} onChange={(e) => setScopeFilter(e.target.value)}>
              <option value="all">{t("learnings.allScopes")}</option>
              <option value="global">{t("learnings.globalOnly")}</option>
              {repoLabels.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
            {canWrite ? (
              <button
                className="btn btn-ghost"
                disabled={selectedCount === 0 || bulkDelete.isPending}
                aria-disabled={selectedCount === 0 || bulkDelete.isPending}
                onClick={onBulkDelete}
              >
                {bulkDelete.isPending
                  ? t("learnings.deleting")
                  : selectedCount
                    ? t("learnings.deleteCount", { count: selectedCount })
                    : t("learnings.deleteSelected")}
              </button>
            ) : null}
          </div>
        }
        bodyClass="flush"
      >
        {filtered.length === 0 ? (
          <EmptyState
            title={t(items.length === 0 ? "repo.noLearnings" : "learnings.noMatches")}
            hint={
              t(items.length === 0 ? "learnings.emptyHint" : "learnings.noMatchesHint", { command: "@bot learn" })
            }
          />
        ) : (
          <>
            {globalItems.length > 0 ? (
              <LearningGroup
                heading={t("learnings.global")}
                subheading={t("learnings.globalSub")}
                items={globalItems}
                canWrite={canWrite}
                selected={selected}
                onToggle={toggle}
              />
            ) : null}
            {repoGroups.map((g) => (
              <LearningGroup
                key={g.label}
                heading={g.label}
                items={g.items}
                canWrite={canWrite}
                selected={selected}
                onToggle={toggle}
              />
            ))}
          </>
        )}
      </Card>
    </>
  );
}

function LearningGroup({
  heading,
  subheading,
  items,
  canWrite,
  selected,
  onToggle,
}: {
  heading: string;
  subheading?: string;
  items: Item[];
  canWrite: boolean;
  selected: Set<string>;
  onToggle: (key: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="learn-group">
      <div className="learn-group-head">
        <span className="learn-group-title mono">{heading}</span>
        {subheading ? <span className="muted" style={{ fontSize: 11 }}>{subheading}</span> : null}
        <span className="muted" style={{ fontSize: 11 }}>
          {t("learnings.count", { count: items.length })}
        </span>
      </div>
      {items.map((it) => (
        <LearningRow
          key={keyOf(it)}
          item={it}
          canWrite={canWrite}
          checked={selected.has(keyOf(it))}
          onToggle={() => onToggle(keyOf(it))}
        />
      ))}
    </div>
  );
}

function LearningRow({
  item,
  canWrite,
  checked,
  onToggle,
}: {
  item: Item;
  canWrite: boolean;
  checked: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState(item.learning.content);
  const [path, setPath] = useState(item.learning.path ?? "");

  // This row is reused (stable key) across refetches, so useState won't
  // re-seed when the underlying learning changes (e.g. another session edits
  // it, or our own save lands). Sync the draft from item.learning — but only
  // while not editing, so an in-progress edit is never clobbered.
  useEffect(() => {
    if (editing) return;
    setContent(item.learning.content);
    setPath(item.learning.path ?? "");
  }, [item.learning.content, item.learning.path, editing]);

  const updateRepo = useUpdateLearning();
  const updateGlobal = useUpdateGlobalLearning();
  const deleteRepo = useDeleteLearning();
  const deleteGlobal = useDeleteGlobalLearning();
  const promote = usePromoteLearning();

  const pending =
    updateRepo.isPending ||
    updateGlobal.isPending ||
    deleteRepo.isPending ||
    deleteGlobal.isPending ||
    promote.isPending;

  const startEdit = () => {
    setContent(item.learning.content);
    setPath(item.learning.path ?? "");
    setEditing(true);
  };

  const save = () => {
    const write: LearningWrite = { content: content.trim(), path: path.trim() === "" ? null : path.trim() };
    if (!write.content) return;
    const onSuccess = () => setEditing(false);
    if (item.scope === "global") {
      updateGlobal.mutate({ id: item.learning.id, ...write }, { onSuccess });
    } else {
      updateRepo.mutate({ owner: item.owner!, repo: item.repo!, id: item.learning.id, ...write }, { onSuccess });
    }
  };

  const remove = () => {
    if (item.scope === "global") deleteGlobal.mutate({ id: item.learning.id });
    else deleteRepo.mutate({ owner: item.owner!, repo: item.repo!, id: item.learning.id });
  };

  const onPromote = () => {
    if (item.scope === "repo") promote.mutate({ owner: item.owner!, repo: item.repo!, id: item.learning.id });
  };

  const err =
    errText(t, updateRepo.error) ?? errText(t, updateGlobal.error) ?? errText(t, deleteRepo.error) ?? errText(t, deleteGlobal.error) ?? errText(t, promote.error);

  return (
    <div className="learn-row">
      {canWrite ? (
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          aria-label={t("learnings.select")}
          className="learn-check"
        />
      ) : (
        <span className="learn-check" />
      )}
      <div className="learn-main">
        {editing ? (
          <div className="learn-edit">
            <textarea value={content} onChange={(e) => setContent(e.target.value)} rows={3} />
            <input
              type="text"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder={t("learnings.pathPlaceholder", { glob: "src/**/*.ts" })}
            />
            <div className="learn-edit-actions">
              <button className="btn btn-primary" onClick={save} disabled={pending || !content.trim()}>
                {t(pending ? "common.saving" : "common.save")}
              </button>
              <button className="btn btn-ghost" onClick={() => setEditing(false)} disabled={pending}>
                {t("common.cancel")}
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="learn-content">{item.learning.content}</div>
            <div className="learn-badges">
              {item.learning.path ? (
                <Chip tone="accent" title={t("learnings.pathTitle")}>
                  {item.learning.path}
                </Chip>
              ) : (
                <Chip tone="muted">{t("learnings.repoWide")}</Chip>
              )}
              <span className="mono muted" style={{ fontSize: 10.5 }}>
                {relativeTime(item.learning.createdAt)}
              </span>
            </div>
          </>
        )}
        {err && !editing ? <p className="learn-err">{err}</p> : null}
      </div>
      {canWrite && !editing ? (
        <div className="learn-actions">
          <button className="btn btn-link" onClick={startEdit} disabled={pending}>
            {t("common.edit")}
          </button>
          {item.scope === "repo" ? (
            <button className="btn btn-link" onClick={onPromote} disabled={pending} title={t("learnings.promoteTitle")}>
              {t("learnings.promote")}
            </button>
          ) : null}
          <button className="btn btn-link danger" onClick={remove} disabled={pending}>
            {t("common.delete")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function NewLearningCard({ repoLabels }: { repoLabels: string[] }) {
  const { t } = useTranslation();
  // On a fresh store with no repos, default to global so a learning can be
  // added immediately (the repo target would otherwise be empty + required).
  const [scope, setScope] = useState<"global" | "repo">(repoLabels.length === 0 ? "global" : "repo");
  const [target, setTarget] = useState(repoLabels[0] ?? "");
  const [content, setContent] = useState("");
  const [path, setPath] = useState("");

  // Keep scope/target coherent when the discovered repo list shifts underneath
  // us (e.g. deleting the last learning in a repo drops it from repoLabels via
  // a refetch). Without this, target can point at a repo that no longer exists
  // and scope can stay "repo" with nothing left to select. We only flip repo→
  // global (never yank a user who deliberately chose global), and only replace a
  // target that's no longer a known repo.
  useEffect(() => {
    if (repoLabels.length === 0) {
      setScope((s) => (s === "repo" ? "global" : s));
      setTarget("");
      return;
    }
    setTarget((t) => (repoLabels.includes(t) ? t : repoLabels[0]));
  }, [repoLabels]);

  const createRepo = useCreateLearning();
  const createGlobal = useCreateGlobalLearning();
  const pending = createRepo.isPending || createGlobal.isPending;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const body: LearningWrite = { content: content.trim(), path: path.trim() === "" ? undefined : path.trim() };
    if (!body.content) return;
    const reset = () => {
      setContent("");
      setPath("");
    };
    if (scope === "global") {
      createGlobal.mutate(body, { onSuccess: reset });
    } else {
      const t = target.trim();
      const slash = t.indexOf("/");
      if (slash <= 0 || slash === t.length - 1) return;
      createRepo.mutate({ owner: t.slice(0, slash), repo: t.slice(slash + 1), ...body }, { onSuccess: reset });
    }
  };

  const err = errText(t, createRepo.error) ?? errText(t, createGlobal.error);

  return (
    <Card title={t("learnings.add")} subtitle={t("learnings.addSubtitle")}>
      <form onSubmit={submit} className="learn-form">
        <label className="field">
          {t("columns.scope")}
          <select value={scope} onChange={(e) => setScope(e.target.value as "global" | "repo")}>
            <option value="repo">{t("columns.repo")}</option>
            <option value="global">{t("learnings.globalAll")}</option>
          </select>
        </label>
        {scope === "repo" ? (
          <label className="field">
            {t("learnings.repoField")}
            <input
              type="text"
              list="learn-repo-options"
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={t("common.ownerRepo")}
              autoComplete="off"
            />
            <datalist id="learn-repo-options">
              {repoLabels.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
          </label>
        ) : null}
        <label className="field" style={{ flex: "1 1 320px" }}>
          {t("learnings.content")}
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={2}
            placeholder={t("learnings.contentPlaceholder")}
          />
        </label>
        <label className="field">
          {t("common.pathGlobOptional")}
          <input type="text" value={path} onChange={(e) => setPath(e.target.value)} placeholder="src/**/*.ts" autoComplete="off" />
        </label>
        <button type="submit" className="btn btn-primary" disabled={pending || !content.trim() || (scope === "repo" && !target.trim())}>
          {t(pending ? "common.adding" : "learnings.addButton")}
        </button>
      </form>
      {err ? <p className="learn-err">{err}</p> : null}
    </Card>
  );
}

function DuplicatesCard({ groups, canWrite }: { groups: DuplicateGroup[]; canWrite: boolean }) {
  const { t } = useTranslation();
  const bulkDelete = useBulkDeleteLearnings();
  return (
    <Card
      title={t("learnings.duplicates", { total: groups.length })}
      subtitle={t("learnings.duplicatesSubtitle")}
      tone="accent"
      bodyClass="flush"
    >
      {groups.map((g, i) => (
        <div className="learn-dup" key={i}>
          {g.members.map((m) => (
            <div className="learn-dup-row" key={`${m.scope}:${m.owner ?? ""}/${m.repo ?? ""}:${m.id}`}>
              <Chip tone={m.scope === "global" ? "accent" : "neutral"} uppercase>
                {m.scope === "global" ? t("common.global") : `${m.owner}/${m.repo}`}
              </Chip>
              <span className="learn-dup-content">{m.content}</span>
              {canWrite ? (
                <button
                  className="btn btn-link danger"
                  disabled={bulkDelete.isPending}
                  onClick={() => bulkDelete.mutate([{ scope: m.scope, owner: m.owner, repo: m.repo, id: m.id }])}
                >
                  {t("common.delete")}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ))}
    </Card>
  );
}

function TestSnippetCard({ repoLabels }: { repoLabels: string[] }) {
  const { t } = useTranslation();
  const [file, setFile] = useState("");
  const [target, setTarget] = useState("");
  const [targetErr, setTargetErr] = useState<string | null>(null);
  const test = useTestLearning();

  const run = (e: React.FormEvent) => {
    e.preventDefault();
    const f = file.trim();
    if (!f) return;
    const slug = target.trim();
    let owner: string | undefined;
    let repo: string | undefined;
    // Empty target = global-only preview. A non-empty target must be owner/repo.
    if (slug) {
      const slash = slug.indexOf("/");
      if (slash <= 0 || slash === slug.length - 1) {
        setTargetErr(t("learnings.repoFormError"));
        return;
      }
      owner = slug.slice(0, slash);
      repo = slug.slice(slash + 1);
    }
    setTargetErr(null);
    test.mutate({ path: f, owner, repo });
  };

  const err = targetErr ?? errText(t, test.error);

  return (
    <Card
      title={t("learnings.testTitle")}
      subtitle={t("learnings.testSubtitle")}
    >
      <form onSubmit={run} className="learn-form">
        <label className="field" style={{ flex: "1 1 280px" }}>
          {t("learnings.filePath")}
          <input type="text" value={file} onChange={(e) => setFile(e.target.value)} placeholder="src/api/server.ts" autoComplete="off" />
        </label>
        <label className="field">
          {t("learnings.repoOptional")}
          <input
            type="text"
            list="learn-test-repo-options"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            placeholder={t("common.ownerRepo")}
            autoComplete="off"
          />
          <datalist id="learn-test-repo-options">
            {repoLabels.map((r) => (
              <option key={r} value={r} />
            ))}
          </datalist>
        </label>
        <button type="submit" className="btn btn-primary" disabled={test.isPending || !file.trim()}>
          {t(test.isPending ? "common.testing" : "learnings.test")}
        </button>
      </form>
      {err ? <p className="learn-err">{err}</p> : null}
      {test.data ? (
        test.data.matched.length === 0 ? (
          <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>
            <Trans i18nKey="learnings.noneApply" components={{ path: <span className="mono">{test.data.path}</span> }} />
          </p>
        ) : (
          <ul className="learn-test-results">
            {test.data.matched.map((l) => (
              <li key={`${l.scope}:${l.owner ?? ""}/${l.repo ?? ""}:${l.id}`}>
                <Chip tone={l.scope === "global" ? "accent" : "neutral"} uppercase>
                  {l.scope === "global" ? t("common.global") : `${l.owner}/${l.repo}`}
                </Chip>
                {l.path ? <Chip tone="accent">{l.path}</Chip> : <Chip tone="muted">{t("learnings.repoWide")}</Chip>}
                <span>{l.content}</span>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </Card>
  );
}
