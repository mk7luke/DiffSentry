import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
// `react-router/dom`, not the package root: the root ships a plain
// RouterProvider, while the DOM build wraps navigation in flushSync so
// form/fetcher submissions stay in sync with the DOM. This is the export the
// old `react-router-dom` RouterProvider mapped to.
import { RouterProvider } from "react-router/dom";
import { router } from "./router";
import { DEMO, DEMO_BASENAME, FORCE_DEMO, demoPathActive } from "./demo/mode";
import { AuthProvider } from "./auth/useAuth";
import { EventStreamProvider } from "./realtime/useEventStream";
import { ToastProvider } from "./realtime/toast";
import { PWAProvider } from "./pwa/usePWA";
import { PWAPrompts } from "./pwa/PWAPrompts";
import { initPersistence } from "./lib/persist";
import { useTranslation } from "react-i18next";
import { initI18n } from "./i18n";
import { ThemeProvider } from "./theme/useTheme";
import { BrandingProvider } from "./theme/useBranding";
import "./styles/tokens.css";
import "./styles/base.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
      refetchOnWindowFocus: false,
      // Offline: keep cached data usable for a day so a cold PWA launch can
      // paint last-viewed data (see lib/persist.ts) before the network returns.
      gcTime: 1000 * 60 * 60 * 24,
    },
  },
});

/** Remounts the pages when the language changes, so memoised text and formatted values refresh. */
function LocalizedRouter() {
  const { i18n } = useTranslation();
  return <RouterProvider key={i18n.language} router={router} />;
}

// Prime the persisted query cache before first paint. Restore is deferred:
// the cached data is only hydrated once /me verifies the owner (see
// lib/persist.ts), so one user's cached data is never shown to another — and
// authed data is never rendered offline without a verified session.
async function bootstrap() {
  // Demo via ?demo=true on some other path → bounce to the canonical /demo
  // route so React Router's basename stays consistent. Preserve the current
  // route (path + non-demo query + hash) under /demo so a deep link like
  // /repos/acme/checkout-api/pr/142?demo=true lands on the analogous demo page
  // rather than the demo root. Abort this render; the redirect reloads under /demo.
  // A forced root build (FORCE_DEMO) already serves at "/"; never redirect it
  // to /demo — that would loop. Only ?demo=true on a normal build bounces.
  if (DEMO && !FORCE_DEMO && !demoPathActive()) {
    const query = new URLSearchParams(window.location.search);
    query.delete("demo");
    const qs = query.toString();
    const suffix = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
    // "/" carries no useful route, so drop it (avoids a redundant "/demo/").
    window.location.replace(`${DEMO_BASENAME}${suffix === "/" ? "" : suffix}`);
    return;
  }

  await initI18n();

  // The offline persisted cache is owner-scoped, real-session data — never
  // hydrate or write it in demo mode, where the only data is fixtures.
  if (!DEMO) await initPersistence(queryClient);

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <PWAProvider>
            <AuthProvider>
              <EventStreamProvider>
                <BrandingProvider>
                  <ToastProvider>
                    <LocalizedRouter />
                    <PWAPrompts />
                  </ToastProvider>
                </BrandingProvider>
              </EventStreamProvider>
            </AuthProvider>
          </PWAProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </StrictMode>,
  );
}

void bootstrap();
