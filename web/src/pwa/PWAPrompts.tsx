import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { usePWA } from "./usePWA";

// Bottom-left prompts driven by the service-worker lifecycle:
//   • "update available" — persistent until the user reloads or dismisses.
//   • "ready to work offline" — transient confirmation, auto-dismisses.
// Sits opposite the action toasts (bottom-right) so the two never overlap.
export function PWAPrompts() {
  const { t } = useTranslation();
  const { needRefresh, offlineReady, applyUpdate, dismissUpdate, dismissOfflineReady } = usePWA();

  useEffect(() => {
    if (!offlineReady) return;
    const t = setTimeout(dismissOfflineReady, 5000);
    return () => clearTimeout(t);
  }, [offlineReady, dismissOfflineReady]);

  if (!needRefresh && !offlineReady) return null;

  return (
    <div className="pwa-prompt-viewport">
      {needRefresh ? (
        <div className="pwa-prompt" role="alert">
          <div className="pwa-prompt-text">
            <div className="pwa-prompt-title">{t("pwa.updateTitle")}</div>
            <div className="pwa-prompt-body">{t("pwa.updateBody")}</div>
          </div>
          <div className="pwa-prompt-actions">
            <button className="btn btn-link" onClick={dismissUpdate}>
              {t("pwa.later")}
            </button>
            <button className="btn btn-primary" onClick={applyUpdate}>
              {t("common.reload")}
            </button>
          </div>
        </div>
      ) : offlineReady ? (
        <div className="pwa-prompt" role="status">
          <div className="pwa-prompt-text">
            <div className="pwa-prompt-title">{t("pwa.offlineTitle")}</div>
            <div className="pwa-prompt-body">{t("pwa.offlineBody")}</div>
          </div>
          <button className="toast-close" aria-label={t("common.dismiss")} onClick={dismissOfflineReady}>
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}
