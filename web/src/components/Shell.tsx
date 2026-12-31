import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type MouseEvent, type ReactNode, type SVGProps } from "react";
import { NavLink, Outlet, useLocation } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TKey } from "../i18n";
import { useAuth } from "../auth/useAuth";
import { usePWA } from "../pwa/usePWA";
import { purgePersistedCache } from "../lib/persist";
import { useInstanceBranding } from "../theme/useBranding";
import { SidebarThemeToggle } from "./appearance";
import type { Capabilities } from "../api/types";
import {
  AlertIcon,
  AuditIcon,
  CloseIcon,
  CostIcon,
  FeedIcon,
  FindingsIcon,
  ImpactIcon,
  KeyIcon,
  LeaderboardIcon,
  LearningsIcon,
  LogoIcon,
  MenuIcon,
  OfflineIcon,
  OpsIcon,
  OverviewIcon,
  PatternsIcon,
  ShieldIcon,
  QueueIcon,
  RecurringIcon,
  RulesIcon,
  SearchIcon,
  SettingsIcon,
  TrendsIcon,
  WebhooksIcon,
} from "./icons";
import { CommandPalette, openCommandPalette } from "./CommandPalette";
import { SetupWizard } from "./SetupWizard";
import { DemoBanner } from "../demo/DemoBanner";

// Page shell: a left sidebar (brand + primary nav + signed-in user) and the
// main content column. On phones the sidebar collapses into an off-canvas
// drawer opened from a sticky top bar. Mirrors renderLayout() from
// src/dashboard/layout.ts.

interface NavItem {
  to: string;
  labelKey: TKey;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  end: boolean;
  /** When set, the link is shown only if the capability is granted. */
  cap?: keyof Capabilities;
}

const NAV: NavItem[] = [
  { to: "/ops", labelKey: "nav.ops", Icon: OpsIcon, end: false },
  { to: "/overview", labelKey: "nav.overview", Icon: OverviewIcon, end: false },
  { to: "/impact", labelKey: "nav.impact", Icon: ImpactIcon, end: false },
  { to: "/queue", labelKey: "nav.queue", Icon: QueueIcon, end: false },
  { to: "/feed", labelKey: "nav.feed", Icon: FeedIcon, end: false, cap: "viewDashboard" },
  { to: "/findings", labelKey: "nav.findings", Icon: FindingsIcon, end: true },
  { to: "/findings/recurring", labelKey: "nav.recurring", Icon: RecurringIcon, end: false },
  { to: "/patterns", labelKey: "nav.patterns", Icon: PatternsIcon, end: false },
  { to: "/scorecard", labelKey: "nav.scorecard", Icon: ShieldIcon, end: false },
  { to: "/cost", labelKey: "nav.cost", Icon: CostIcon, end: false },
  { to: "/rules", labelKey: "nav.rules", Icon: RulesIcon, end: false, cap: "manageConfig" },
  { to: "/leaderboard", labelKey: "nav.leaderboard", Icon: LeaderboardIcon, end: false },
  { to: "/trends", labelKey: "nav.trends", Icon: TrendsIcon, end: false },
  { to: "/learnings", labelKey: "nav.learnings", Icon: LearningsIcon, end: false },
  { to: "/audit", labelKey: "nav.audit", Icon: AuditIcon, end: false, cap: "viewAudit" },
  { to: "/webhooks", labelKey: "nav.webhooks", Icon: WebhooksIcon, end: false, cap: "viewAudit" },
  { to: "/tokens", labelKey: "nav.tokens", Icon: KeyIcon, end: false, cap: "manageTokens" },
  { to: "/notifications", labelKey: "nav.notifications", Icon: AlertIcon, end: false, cap: "manageNotifications" },
  { to: "/settings", labelKey: "nav.settings", Icon: SettingsIcon, end: false },
];

/** Small "offline" pill, shown in the sidebar foot and the mobile top bar. */
function OfflinePill() {
  const { t } = useTranslation();
  const { offline } = usePWA();
  if (!offline) return null;
  return (
    <span className="offline-pill" title={t("shell.offlineTitle")}>
      <OfflineIcon />
      {t("shell.offline")}
    </span>
  );
}

function Sidebar({ onNavigate }: { onNavigate: () => void }) {
  const { t } = useTranslation();
  const { login, role, capabilities, authEnabled } = useAuth();
  const queryClient = useQueryClient();
  const { instanceName } = useInstanceBranding();
  const showUser = !!login && (authEnabled || login !== "local");
  const initial = login ? login.slice(0, 1).toUpperCase() : "?";
  const items = NAV.filter((n) => !n.cap || capabilities[n.cap]);

  // Sign-out clears the user-scoped offline cache before the full-page redirect
  // so the next visitor on this device can't read this user's cached data.
  const signOut = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    const href = e.currentTarget.href;
    void purgePersistedCache(queryClient).finally(() => {
      window.location.href = href;
    });
  };

  return (
    <aside id="app-sidebar" className="sidebar" aria-label={t("shell.sidebar")}>
      <NavLink to="/" className="sidebar-head" onClick={onNavigate}>
        <LogoIcon />
        <div>
          <div className="wordmark">{instanceName}</div>
          <div className="wordmark-sub">{t("shell.slogan")}</div>
        </div>
      </NavLink>
      <button type="button" className="cmdk-trigger" onClick={openCommandPalette}>
        <SearchIcon />
        <span>{t("shell.search")}</span>
        <kbd className="cmdk-kbd">⌘K</kbd>
      </button>
      <nav className="sidebar-nav" aria-label={t("shell.primaryNav")}>
        {items.map(({ to, labelKey, Icon, end }) => (
          <NavLink
            key={to}
            to={to}
            end={end}
            onClick={onNavigate}
            className={({ isActive }) => `snav${isActive ? " active" : ""}`}
          >
            <Icon />
            <span>{t(labelKey)}</span>
          </NavLink>
        ))}
      </nav>
      <div className="sidebar-foot">
        {showUser ? (
          <>
            <span className="avatar">{initial}</span>
            <span className="login" title={`@${login}`}>
              @{login}
              {role ? <span className={`rolechip role-${role}`}>{t(`role.${role}`)}</span> : null}
            </span>
          </>
        ) : (
          <span className="login muted">{t("shell.appearance")}</span>
        )}
        <OfflinePill />
        <SidebarThemeToggle />
        {showUser && authEnabled ? (
          <a className="signout" href="/dashboard/auth/logout" onClick={signOut}>
            {t("shell.signOut")}
          </a>
        ) : null}
      </div>
    </aside>
  );
}

/** Visible, focusable elements inside `el`, in DOM order — for the drawer trap. */
function getFocusable(el: HTMLElement | null): HTMLElement[] {
  if (!el) return [];
  const sel =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  // getClientRects() is a reliable "is rendered" test even inside fixed /
  // transformed / off-canvas containers (where offsetParent can be null); also
  // skip anything hidden from the accessibility tree.
  return Array.from(el.querySelectorAll<HTMLElement>(sel)).filter(
    (n) => n.getClientRects().length > 0 && !n.closest('[aria-hidden="true"]'),
  );
}

export function Shell() {
  const { t } = useTranslation();
  const [navOpen, setNavOpen] = useState(false);
  const location = useLocation();
  const { instanceName } = useInstanceBranding();
  const topbarRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  // True while the drawer was opened from the menu button, so we know to return
  // focus there when it closes.
  const restoreFocusRef = useRef(false);

  // Close the drawer from a user-initiated dismissal (Escape, the in-drawer
  // close button, the backdrop) and flag the restore effect to return focus to
  // the menu button — so keyboard/AT focus never drops to <body> when the modal
  // goes away. Route-change and desktop-breakpoint closures deliberately don't
  // use this: those navigate away / hide the menu button, so there's nothing to
  // restore to. Stable (refs + setState only), so it's safe in effect deps.
  const closeDrawerAndRestoreFocus = useCallback(() => {
    restoreFocusRef.current = true;
    setNavOpen(false);
  }, []);

  // The sidebar is only a modal drawer at the mobile breakpoint (matches the
  // CSS); on desktop it's a static complementary region. Tracking the
  // breakpoint means a resize from a mobile (open) layout to desktop can't
  // leave the page inert / scroll-locked / focus-trapped.
  const [isMobileNav, setIsMobileNav] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 820px)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 820px)");
    const onChange = () => setIsMobileNav(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  // Modal semantics apply only when the drawer is open AND we're on mobile.
  const drawerModalOpen = navOpen && isMobileNav;

  // Leaving the mobile breakpoint closes the drawer, so it can't silently
  // reopen (and re-engage the modal) when the viewport returns to mobile. Clear
  // the focus-restore flag first: this isn't a user-initiated close and the
  // menu button is hidden on desktop, so there's nothing to restore focus to.
  useEffect(() => {
    if (!isMobileNav) {
      restoreFocusRef.current = false;
      setNavOpen(false);
    }
  }, [isMobileNav]);

  // Close the drawer on any route change so a tapped nav link doesn't leave it
  // hanging open over the new page.
  useEffect(() => {
    setNavOpen(false);
  }, [location.pathname]);

  // While the drawer is open it behaves as a modal, so inert the background
  // (top bar + main) — keeping tab focus and screen readers inside the drawer
  // and off the content behind the backdrop. Toggle the attribute directly so
  // we don't depend on HTMLElement.inert being present in the TS lib typings.
  useEffect(() => {
    for (const el of [topbarRef.current, mainRef.current]) {
      if (!el) continue;
      if (drawerModalOpen) el.setAttribute("inert", "");
      else el.removeAttribute("inert");
    }
  }, [drawerModalOpen]);

  // While open: lock body scroll, close on Escape, and trap Tab within the
  // drawer so focus can't reach the (inert) background behind the backdrop.
  useEffect(() => {
    if (!drawerModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeDrawerAndRestoreFocus();
        return;
      }
      if (e.key === "Tab") {
        const f = getFocusable(drawerRef.current);
        if (f.length === 0) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    document.body.classList.add("nav-locked");
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.classList.remove("nav-locked");
    };
  }, [drawerModalOpen, closeDrawerAndRestoreFocus]);

  // Move focus into the drawer as it opens. A layout effect, so it runs before
  // the (passive) inert effect marks the top bar inert — focus goes straight
  // from the menu button into the drawer with no detour through <body>.
  useLayoutEffect(() => {
    if (!drawerModalOpen) return;
    const drawer = drawerRef.current;
    (drawer?.querySelector<HTMLElement>(".drawer-close") ?? getFocusable(drawer)[0])?.focus();
  }, [drawerModalOpen]);

  // Restore focus to the menu button after the drawer closes (when it opened
  // it). A passive effect declared after the inert effect, so the top bar's
  // inert is already cleared and the button can receive focus.
  useEffect(() => {
    if (!drawerModalOpen && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      menuButtonRef.current?.focus();
    }
  }, [drawerModalOpen]);

  return (
    <div className={`app${drawerModalOpen ? " nav-open" : ""}`}>
      <header ref={topbarRef} className="topbar">
        <button
          ref={menuButtonRef}
          className="topbar-menu"
          aria-label={drawerModalOpen ? t("shell.closeNav") : t("shell.openNav")}
          aria-expanded={drawerModalOpen}
          aria-controls="app-sidebar"
          onClick={() => {
            restoreFocusRef.current = true;
            setNavOpen((open) => !open);
          }}
        >
          <MenuIcon />
        </button>
        <NavLink to="/" className="topbar-brand">
          <LogoIcon />
          <span>{instanceName}</span>
        </NavLink>
        <OfflinePill />
      </header>

      <div
        ref={drawerRef}
        className="sidebar-wrap"
        role={drawerModalOpen ? "dialog" : undefined}
        aria-modal={drawerModalOpen || undefined}
        aria-label={drawerModalOpen ? t("shell.navMenu") : undefined}
      >
        <Sidebar onNavigate={() => setNavOpen(false)} />
        {/* Close button lives inside the drawer on mobile (hidden on desktop). */}
        <button
          className="drawer-close"
          aria-label={t("shell.closeNav")}
          onClick={closeDrawerAndRestoreFocus}
        >
          <CloseIcon />
        </button>
      </div>

      <div
        className="nav-backdrop"
        hidden={!drawerModalOpen}
        onClick={closeDrawerAndRestoreFocus}
        aria-hidden="true"
      />

      <main ref={mainRef} className="main">
        <DemoBanner />
        <SetupWizard />
        {/* Keyed by path so each route mounts fresh and plays the fade+slide
            transition (route-view in base.css; no-op under reduced-motion). */}
        <div className="route-view" key={location.pathname}>
          <Outlet />
        </div>
      </main>
      <CommandPalette />
    </div>
  );
}

export interface Crumb {
  label: string;
  to?: string;
}

export function Breadcrumbs({ crumbs }: { crumbs: Crumb[] }) {
  const { t } = useTranslation();
  if (crumbs.length === 0) return null;
  return (
    <nav className="crumbs" aria-label={t("shell.breadcrumb")}>
      {crumbs.map((c, i) => {
        const node: ReactNode = c.to ? (
          <NavLink to={c.to}>{c.label}</NavLink>
        ) : (
          <span className="current">{c.label}</span>
        );
        return (
          <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {i > 0 ? <span className="sep">/</span> : null}
            {node}
          </span>
        );
      })}
    </nav>
  );
}
