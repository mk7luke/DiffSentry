import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  type SVGProps,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TKey } from "../i18n";
import { useSearch } from "../api/hooks";
import { apiSend, ApiError } from "../api/client";
import { useAuth } from "../auth/useAuth";
import { useToast } from "../realtime/toast";
import type { Capabilities, SearchResult, SearchResultType } from "../api/types";
import {
  AuditIcon,
  CheckIcon,
  FeedIcon,
  FindingsIcon,
  LearningIcon,
  OpsIcon,
  OverviewIcon,
  PatternsIcon,
  PauseIcon,
  PlayIcon,
  PullRequestIcon,
  RepoIcon,
  SearchIcon,
  SettingsIcon,
} from "./icons";

// ─────────────────────────────────────────────────────────────────────────────
// <CommandPalette> — a keyboard-first Cmd-K palette mounted once in the Shell.
//
// Combines three sources into one ranked, arrow-navigable list:
//   1. Navigation — jump to any top-level screen (capability-filtered).
//   2. Quick actions — contextual, role-gated commands for the PR you're on
//      (re-review / resolve / pause / resume / cancel), driven through the same
//      author+ command endpoints as <ActionButton> (requireRole + CSRF + audit
//      + SSE on the server).
//   3. Search — mixed repo / PR / finding / learning hits from /api/v1/search,
//      each deep-linking to its screen.
//
// Hand-rolled (no new deps) to honour the single-container / minimal-surface
// constraint. Enter runs the highlighted item; Esc closes; Cmd/Ctrl-K toggles.
// ─────────────────────────────────────────────────────────────────────────────

/** Dispatch this on `window` to open the palette from anywhere (e.g. the
 * sidebar trigger): `window.dispatchEvent(new Event(PALETTE_OPEN_EVENT))`. */
export const PALETTE_OPEN_EVENT = "diffsentry:open-command-palette";

/** Fire the open event — used by the sidebar's "Search" affordance. */
export function openCommandPalette() {
  window.dispatchEvent(new Event(PALETTE_OPEN_EVENT));
}

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

interface Item {
  id: string;
  group: "actions" | "navigation" | "results";
  label: ReactNode;
  /** Plain-text label used for substring filtering of nav/action items. */
  text: string;
  /** English name, so nav/actions still match it in other languages. */
  english?: string;
  sublabel?: string;
  Icon: Icon;
  tag?: { label: string; tone: string };
  danger?: boolean;
  run: () => void;
}

const NAV: Array<{ to: string; labelKey: TKey; Icon: Icon; cap?: keyof Capabilities }> = [
  { to: "/ops", labelKey: "nav.ops", Icon: OpsIcon },
  { to: "/overview", labelKey: "nav.overview", Icon: OverviewIcon },
  { to: "/feed", labelKey: "nav.feed", Icon: FeedIcon, cap: "viewDashboard" },
  { to: "/findings", labelKey: "nav.findings", Icon: FindingsIcon },
  { to: "/patterns", labelKey: "nav.patterns", Icon: PatternsIcon },
  { to: "/audit", labelKey: "nav.audit", Icon: AuditIcon, cap: "viewAudit" },
  { to: "/settings", labelKey: "nav.settings", Icon: SettingsIcon },
];

/** Icon + chip styling per search-result type. */
const TYPE_META: Record<SearchResultType, { Icon: Icon; tag: TKey }> = {
  repo: { Icon: RepoIcon, tag: "palette.tags.repo" },
  pr: { Icon: PullRequestIcon, tag: "palette.tags.pr" },
  finding: { Icon: FindingsIcon, tag: "palette.tags.finding" },
  learning: { Icon: LearningIcon, tag: "palette.tags.learning" },
};

const SEVERITY_KEY: Record<string, TKey> = {
  critical: "severity.critical",
  major: "severity.major",
  minor: "severity.minor",
  nit: "severity.nit",
};

interface PrContext {
  owner: string;
  repo: string;
  number: number;
}

/** Pull `{owner, repo, number}` out of a `/repos/:owner/:repo/pr/:number` path. */
function parsePrContext(pathname: string): PrContext | null {
  const m = pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/pr\/(\d+)\/?$/);
  if (!m) return null;
  return { owner: decodeURIComponent(m[1]), repo: decodeURIComponent(m[2]), number: Number.parseInt(m[3], 10) };
}

export function CommandPalette() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const { push } = useToast();
  const { capabilities } = useAuth();

  const close = useCallback(() => setOpen(false), []);

  // Search only while the palette is open and the (debounced) query is non-blank.
  const deferredQuery = useDeferredValue(query);
  const searchQ = open ? deferredQuery.trim() : "";
  const search = useSearch(searchQ, open);

  // Reset state each time the palette opens.
  useEffect(() => {
    if (open) {
      setQuery("");
      setActive(0);
      // Focus after the dialog paints.
      const t = setTimeout(() => inputRef.current?.focus(), 0);
      return () => clearTimeout(t);
    }
  }, [open]);

  // Global toggle: Cmd/Ctrl-K from anywhere, plus a custom event so the sidebar
  // trigger (and any other UI) can open it without faking a keystroke. Esc is
  // handled on the dialog.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        setOpen((v) => !v);
      }
    }
    function onOpen() {
      setOpen(true);
    }
    window.addEventListener("keydown", onKey);
    window.addEventListener(PALETTE_OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(PALETTE_OPEN_EVENT, onOpen);
    };
  }, []);

  // ── Quick actions (contextual + role-gated) ──────────────────────────────
  const runAction = useCallback(
    async (opts: {
      ctx: PrContext;
      action: string;
      body?: unknown;
      successTitle: string;
      confirm?: string;
    }) => {
      const { ctx, action, body, successTitle, confirm } = opts;
      if (confirm && !window.confirm(confirm)) return;
      const enc = `/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/prs/${ctx.number}`;
      try {
        const data = await apiSend<{ result?: string; detail?: string }>(`${enc}/${action}`, { body });
        push({
          tone: data?.result === "accepted" ? "info" : "success",
          title: successTitle,
          body: data?.detail,
        });
        void qc.invalidateQueries({ queryKey: ["pr", ctx.owner, ctx.repo, ctx.number] });
      } catch (err) {
        const message =
          err instanceof ApiError
            ? err.code === "forbidden"
              ? t("actions.forbidden")
              : err.message
            : t("actions.failed");
        push({ tone: "danger", title: t("common.actionFailed"), body: message });
      }
    },
    [push, qc, t],
  );

  const actionItems = useMemo<Item[]>(() => {
    const ctx = parsePrContext(location.pathname);
    if (!ctx || !capabilities.triggerReview) return [];
    const ref = `${ctx.owner}/${ctx.repo}#${ctx.number}`;
    const mk = (
      id: string,
      key: TKey,
      Icon: Icon,
      run: () => void,
      danger = false,
    ): Item => {
      const label = t(key);
      return { id, group: "actions", label, text: label, english: t(key, { lng: "en" }), sublabel: ref, Icon, run, danger };
    };
    return [
      mk("act-review", "palette.reReviewFull", PlayIcon, () => {
        close();
        void runAction({ ctx, action: "review", body: { mode: "full" }, successTitle: t("actions.reReviewQueued") });
      }),
      mk("act-resolve", "palette.resolve", CheckIcon, () => {
        close();
        void runAction({ ctx, action: "resolve", successTitle: t("actions.threadsResolved") });
      }),
      mk("act-pause", "palette.pause", PauseIcon, () => {
        close();
        void runAction({ ctx, action: "pause", successTitle: t("actions.paused") });
      }),
      mk("act-resume", "palette.resume", PlayIcon, () => {
        close();
        void runAction({ ctx, action: "resume", successTitle: t("actions.resumed") });
      }),
      mk(
        "act-cancel",
        "palette.cancel",
        PauseIcon,
        () => {
          close();
          void runAction({
            ctx,
            action: "cancel",
            successTitle: t("actions.canceled"),
            confirm: t("palette.cancelConfirm", { ref }),
          });
        },
        true,
      ),
    ];
  }, [location.pathname, capabilities.triggerReview, runAction, close, t]);

  // ── Navigation ───────────────────────────────────────────────────────────
  const navItems = useMemo<Item[]>(
    () =>
      NAV.filter((n) => !n.cap || capabilities[n.cap]).map((n) => ({
        id: `nav-${n.to}`,
        group: "navigation",
        label: t("palette.goTo", { screen: t(n.labelKey) }),
        text: t(n.labelKey),
        english: t(n.labelKey, { lng: "en" }),
        Icon: n.Icon,
        run: () => {
          close();
          navigate(n.to);
        },
      })),
    [capabilities, navigate, close, t],
  );

  // ── Search results ───────────────────────────────────────────────────────
  const resultItems = useMemo<Item[]>(() => {
    const results = (search.data?.results ?? []) as SearchResult[];
    return results.map((r, i) => {
      const meta = TYPE_META[r.type];
      const severityKey = r.severity ? SEVERITY_KEY[r.severity] : undefined;
      return {
        id: `res-${r.type}-${r.to}-${i}`,
        group: "results" as const,
        label: r.title,
        text: r.title,
        sublabel: r.subtitle ?? undefined,
        Icon: meta.Icon,
        tag: { label: severityKey ? t(severityKey) : (r.severity ?? t(meta.tag)), tone: r.severity ? `sev-${r.severity}` : "muted" },
        run: () => {
          close();
          navigate(r.to);
        },
      };
    });
  }, [search.data, navigate, close, t]);

  // ── Compose the visible list ─────────────────────────────────────────────
  // Nav + actions are filtered locally by the typed text; results come pre-
  // ranked from the server. With no query we show actions + nav as a launcher.
  const items = useMemo<Item[]>(() => {
    const needle = query.trim().toLowerCase();
    const match = (it: Item) =>
      needle === "" || [it.text, it.english].some((s) => s?.toLowerCase().includes(needle));
    return [...actionItems.filter(match), ...navItems.filter(match), ...resultItems];
  }, [query, actionItems, navItems, resultItems]);

  // Keep the active index in range as the list changes.
  useEffect(() => {
    setActive((a) => (items.length === 0 ? 0 : Math.min(a, items.length - 1)));
  }, [items.length]);

  // Scroll the active row into view.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const onInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActive((a) => (items.length === 0 ? 0 : (a + 1) % items.length));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive((a) => (items.length === 0 ? 0 : (a - 1 + items.length) % items.length));
      } else if (e.key === "Enter") {
        e.preventDefault();
        items[active]?.run();
      }
    },
    [items, active, close],
  );

  if (!open) return null;

  // Build the flat list with group headers, tracking the running flat index so
  // arrow navigation and the rendered rows stay in lockstep.
  let flat = -1;
  let lastGroup: Item["group"] | null = null;
  const rows: ReactNode[] = [];
  for (const it of items) {
    if (it.group !== lastGroup) {
      lastGroup = it.group;
      rows.push(
        <div className="cmdk-group" key={`grp-${it.group}`}>
          {t(`palette.groups.${it.group}`)}
        </div>,
      );
    }
    flat += 1;
    const idx = flat;
    const Icon = it.Icon;
    rows.push(
      <button
        type="button"
        key={it.id}
        data-idx={idx}
        className={`cmdk-row${idx === active ? " active" : ""}${it.danger ? " danger" : ""}`}
        onMouseMove={() => setActive(idx)}
        onClick={it.run}
      >
        <span className="cmdk-row-icon">
          <Icon />
        </span>
        <span className="cmdk-row-text">
          <span className="cmdk-row-label">{it.label}</span>
          {it.sublabel ? <span className="cmdk-row-sub">{it.sublabel}</span> : null}
        </span>
        {it.tag ? <span className={`chip ${it.tag.tone} uppercase`}>{it.tag.label}</span> : null}
      </button>,
    );
  }

  const showEmpty = items.length === 0;
  const searching = searchQ.length > 0 && search.isFetching;

  return (
    <div className="cmdk-overlay" role="presentation" onMouseDown={close}>
      <div
        className="cmdk-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t("palette.dialog")}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="cmdk-input-row">
          <span className="cmdk-input-icon">
            <SearchIcon />
          </span>
          <input
            ref={inputRef}
            type="text"
            className="cmdk-input"
            placeholder={t("palette.placeholder")}
            value={query}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onInputKeyDown}
          />
          {searching ? <span className="spinner cmdk-spinner" /> : null}
          <kbd className="cmdk-kbd">esc</kbd>
        </div>
        <div className="cmdk-list" ref={listRef}>
          {showEmpty ? (
            <div className="cmdk-empty">
              {searchQ.length > 0
                ? search.isFetching
                  ? t("palette.searching")
                  : t("palette.noMatches", { query: query.trim() })
                : t("palette.typeToSearch")}
            </div>
          ) : (
            rows
          )}
        </div>
        <div className="cmdk-foot">
          <span>
            <kbd className="cmdk-kbd">↑</kbd>
            <kbd className="cmdk-kbd">↓</kbd> {t("palette.navigate")}
          </span>
          <span>
            <kbd className="cmdk-kbd">↵</kbd> {t("palette.open")}
          </span>
          <span>
            <kbd className="cmdk-kbd">⌘K</kbd> {t("palette.toggle")}
          </span>
        </div>
      </div>
    </div>
  );
}
