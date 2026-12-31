import { useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useDiagnostics } from "../api/hooks";
import { CheckRow } from "./diagnostics";
import { AlertIcon } from "./icons";

// ─────────────────────────────────────────────────────────────────────────────
// <SetupWizard> — first-run guidance banner.
//
// Shown app-wide whenever diagnostics report an incomplete setup (any failing
// check). It pinpoints exactly what's missing, with a concrete fix hint per
// item, and links to the full Diagnostics screen for the live probes + tests.
// Dismissible for the session; reappears next load if setup is still broken.
// ─────────────────────────────────────────────────────────────────────────────

const DISMISS_KEY = "ds_setup_wizard_dismissed";

function wasDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

export function SetupWizard() {
  const { t } = useTranslation();
  const query = useDiagnostics();
  const [dismissed, setDismissed] = useState(wasDismissed);

  // Stay invisible until we know setup is incomplete — never flash on load.
  if (dismissed) return null;
  if (query.isPending || query.isError) return null;
  if (!query.data.incomplete) return null;

  const blocking = query.data.checks.filter((c) => c.status === "fail");
  const advisories = query.data.checks.filter((c) => c.status === "warn");

  function dismiss() {
    try {
      sessionStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // sessionStorage may be unavailable (private mode); dismiss in-memory only.
    }
    setDismissed(true);
  }

  return (
    <section className="wizard" role="region" aria-label={t("wizard.region")}>
      <div className="wizard-head">
        <span className="wizard-icon" aria-hidden="true">
          <AlertIcon style={{ width: 20, height: 20 }} />
        </span>
        <div className="wizard-title-block">
          <h2>{t("wizard.title")}</h2>
          <p>
            {t("wizard.blocking", { count: blocking.length })}
          </p>
        </div>
        <button type="button" className="wizard-dismiss" onClick={dismiss} aria-label={t("wizard.dismiss")}>
          ✕
        </button>
      </div>

      <div className="wizard-steps">
        {blocking.map((c, i) => (
          <div className="wizard-step" key={c.id}>
            <span className="wizard-step-num">{i + 1}</span>
            <div className="wizard-step-body">
              <CheckRow check={c} />
            </div>
          </div>
        ))}
      </div>

      {advisories.length > 0 ? (
        <div className="wizard-advisories">
          <span className="muted" style={{ fontSize: 12 }}>
            {t("wizard.advisories", { list: advisories.map((a) => a.label).join(", ") })}
          </span>
        </div>
      ) : null}

      <div className="wizard-foot">
        <Link to="/settings/diagnostics" className="btn btn-primary btn-sm" onClick={dismiss}>
          {t("wizard.open")}
        </Link>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => query.refetch()}>
          {t("wizard.recheck")}
        </button>
      </div>
    </section>
  );
}
