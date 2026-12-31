import { Link } from "react-router";
import { Trans, useTranslation } from "react-i18next";
import { useAuth } from "../auth/useAuth";
import { ActionButton } from "./ActionButton";
import { GithubIcon } from "./icons";

// ─────────────────────────────────────────────────────────────────────────────
// <ActionBar> — the command strip shared by the PR detail and repo detail
// screens. Every control drives a real /api/v1 command endpoint (W0.4):
//
//   • Re-review (incremental) + Full re-review  → POST …/review {mode}
//   • Resolve threads                           → POST …/resolve
//   • Pause / Resume                            → POST …/pause | …/resume
//   • Cancel                                    → POST …/cancel
//   • Summary / TL;DR / Ship / Changelog /      → POST …/command {command}
//     Generate tests / Docstrings                 (synthesized "@bot <cmd>")
//
// Each button shows a spinner + optimistic toast and surfaces the server's
// audit-logged result. Writes require the `triggerReview` capability (author+):
// the whole write surface is *hidden* for viewers (hideWhenDenied), leaving only
// the GitHub link — matching the acceptance "hidden for viewers". The server
// still enforces requireRole + CSRF on every call.
// ─────────────────────────────────────────────────────────────────────────────

interface ActionBarProps {
  owner: string;
  repo: string;
  number: number;
  /** "repo" adds a note showing which PR the actions target (repo screen has
   * no single PR in scope, so the bar acts on the most recent one). */
  variant?: "pr" | "repo";
}

/** Chat commands surfaced as buttons. `token` is the allowlisted value the
 * /command endpoint maps back to a real "@bot <phrase>". */
const COMMANDS = ["summary", "tldr", "ship", "changelog", "generate_tests", "generate_docstrings"] as const;

export function ActionBar({ owner, repo, number, variant = "pr" }: ActionBarProps) {
  const { t } = useTranslation();
  const { capabilities } = useAuth();
  const canAct = capabilities.triggerReview;
  const enc = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/prs/${number}`;
  // Refetch both the PR detail and (on the repo screen) the repo rollup so the
  // events/audit feed reflects the action without a manual refresh.
  const invalidateKeys: unknown[][] = [
    ["pr", owner, repo, number],
    ["repo", owner, repo],
  ];

  const ghHref = `https://github.com/${owner}/${repo}/pull/${number}`;
  const prPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pr/${number}`;

  return (
    <div className="action-bar">
      {variant === "repo" ? (
        <span className="action-bar-note">
          <Trans i18nKey="actions.target" values={{ number }} components={{ link: <Link to={prPath} /> }} />
        </span>
      ) : null}

      {canAct ? (
        <>
          <div className="action-bar-group">
            <ActionButton
              path={`${enc}/review`}
              body={{ mode: "incremental" }}
              capability="triggerReview"
              hideWhenDenied
              optimistic
              variant="primary"
              successTitle={t("actions.reReviewQueued")}
              pendingLabel={t("actions.queuing")}
              invalidateKeys={invalidateKeys}
            >
              {t("actions.reReview")}
            </ActionButton>
            <ActionButton
              path={`${enc}/review`}
              body={{ mode: "full" }}
              capability="triggerReview"
              hideWhenDenied
              optimistic
              successTitle={t("actions.fullReReviewQueued")}
              pendingLabel={t("actions.queuing")}
              invalidateKeys={invalidateKeys}
            >
              {t("actions.fullReReview")}
            </ActionButton>
            <ActionButton
              path={`${enc}/resolve`}
              capability="triggerReview"
              hideWhenDenied
              optimistic
              successTitle={t("actions.threadsResolved")}
              invalidateKeys={invalidateKeys}
            >
              {t("actions.resolveThreads")}
            </ActionButton>
            <ActionButton
              path={`${enc}/pause`}
              capability="triggerReview"
              hideWhenDenied
              optimistic
              successTitle={t("actions.paused")}
              invalidateKeys={invalidateKeys}
            >
              {t("actions.pause")}
            </ActionButton>
            <ActionButton
              path={`${enc}/resume`}
              capability="triggerReview"
              hideWhenDenied
              optimistic
              successTitle={t("actions.resumed")}
              invalidateKeys={invalidateKeys}
            >
              {t("actions.resume")}
            </ActionButton>
            <ActionButton
              path={`${enc}/cancel`}
              capability="triggerReview"
              hideWhenDenied
              optimistic
              variant="danger"
              successTitle={t("actions.canceled")}
              confirm={t("actions.cancelConfirm")}
              invalidateKeys={invalidateKeys}
            >
              {t("common.cancel")}
            </ActionButton>
          </div>

          <span className="action-bar-sep" aria-hidden="true" />

          <div className="action-bar-group">
            {COMMANDS.map((c) => (
              <ActionButton
                key={c}
                path={`${enc}/command`}
                body={{ command: c }}
                capability="triggerReview"
                hideWhenDenied
                optimistic
                successTitle={t(`actions.${c}.queued`)}
                pendingLabel={t("actions.queuing")}
                invalidateKeys={invalidateKeys}
                title={t(`actions.${c}.title`)}
              >
                {t(`actions.${c}.label`)}
              </ActionButton>
            ))}
          </div>
        </>
      ) : null}

      <span className="action-bar-spacer" />
      <a href={ghHref} className="btn btn-ghost" target="_blank" rel="noopener noreferrer">
        <GithubIcon />
        {variant === "repo" ? t("actions.openNumber", { number }) : t("actions.openInGithub")}
      </a>
    </div>
  );
}
