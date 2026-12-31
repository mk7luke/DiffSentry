# i18n Dashboard Implementation Plan (PR 2)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The dashboard follows the browser's language, can be overridden in Settings, and has all its English text in one catalog.

**Architecture:** `react-i18next` with `en.json` bundled and other languages loaded on demand by filename. Language matching is a dependency-free module, so root unit tests can import it. Changing language remounts the routed tree, which refreshes memoized text and formatters.

**Tech Stack:** React 19, Vite 8, i18next 27, react-i18next 18, vitest (root), Playwright for the sweep.

**Spec:** `docs/superpowers/specs/2026-12-31-i18n-design.md`

## Global Constraints

- English text on screen does not change.
- Branch `feat/i18n-dashboard` from `main`. No imports from `src/`; do not depend on PR 1.
- New dependencies, in `web/package.json` only: `i18next`, `react-i18next`.
- Modules imported by `tests/unit` (`web/src/lib/health.ts`, `web/src/lib/locale.ts`) must not import any package: the root test job does not install `web/node_modules`.
- Stay English: API-supplied text (errors, diagnostics details, schema descriptions), repo names, rule names, code, config keys, keyboard keys, demo fixture data.
- Translate whole sentences; use `<Trans>` for inline links or markup and `_one`/`_other` plurals with `count`.
- `aria-label`, `title`, `placeholder`, `alt`, toasts and confirm prompts are user-facing text.
- Module-level label constants hold keys, resolved at render.
- No visual redesign: reuse existing classes and components.

## Review Focus

- Saved `ds-lang` for a language that no longer exists: falls through to the browser's language (Task 1).
- `localStorage` blocked: still loads, using the browser's language (Task 1).
- A language file fails to download (offline): English, no blank screen (Task 1).
- Switching language while filters or a form are in use: URL state survives, and no crash (Task 1).
- Text about 40% longer than English: navigation and buttons don't overflow at 390px wide (Task 5).

---

### Task 1: Framework, picker and formatting

**Files:** Create `web/src/lib/locale.ts`, `web/src/i18n.ts`, `web/src/locales/en.json`, `tests/unit/web-locale.test.ts`, `tests/unit/web-locales.test.ts`. Modify `web/package.json` and lockfile, `web/src/main.tsx`, `web/src/lib/format.ts`, `web/src/components/appearance.tsx`, `web/src/pages/Settings.tsx`.

**Interfaces — Produces:**
```ts
// lib/locale.ts
export function resolveLocale(wanted: readonly string[], available: readonly string[]): string;
// i18n.ts
export const LANG_KEY = "ds-lang";
export const availableLocales: string[];
export type LangPref = "system" | (string & {});
export function getLangPref(): LangPref;
export function setLangPref(pref: LangPref): Promise<void>;
export function initI18n(): Promise<void>;
```

- [ ] **Step 1: Failing tests** for `resolveLocale` with `["en","zh-CN"]`: `["zh"]` and `["zh-Hans"]` give `zh-CN`; `["zh-TW"]` gives `en`; `["fr","zh-CN"]` gives `zh-CN`; `["en-GB","zh-CN"]` gives `en`; `[]` and `["bad tag!"]` give `en`. `web-locales.test.ts` applies this catalog rule to `web/src/locales`: no unknown keys, identical `{{placeholders}}` and `<tag>` sets, missing keys allowed.
- [ ] **Step 2:** Run; expect failure. `cd web && npm install i18next react-i18next`.
- [ ] **Step 3: Implement.** Discover files with `import.meta.glob("./locales/*.json")`; bundle English eagerly. `initI18n` runs in `bootstrap()` before render, never rejects, and sets `<html lang>`. Use `readStored`/`writeStored` from `theme.ts`. Type keys from `en.json`. In `main.tsx`, key `RouterProvider` by the active language. `escapeValue: false`.
- [ ] **Step 4:** Language row in `ThemeControls`: a native `<select>` in the page's existing select style, with "System" first and each language named by `Intl.DisplayNames` in its own language.
- [ ] **Step 5:** `relativeTime` uses `Intl.RelativeTimeFormat` (narrow) with the active language; English keeps today's exact output (`just now`, `3m ago`). Number helpers use the active language. Replace each `pluralize` call as its file is converted and delete the helper with the last one (Task 4).
- [ ] **Step 6:** Root tests, `npm --prefix web run build`, `npm run build:web:demo`. **Commit** `feat(web): add language framework and picker`.

### Task 2: Shared components

**Files:** all of `web/src/components/*.tsx` not finished in Task 1, `web/src/realtime/toast.tsx`, `web/src/pwa/*.tsx`, `web/src/demo/DemoBanner.tsx`, `web/src/auth/useAuth.tsx`, `web/src/router.tsx`, `web/src/lib/*.ts` that return display text, `web/src/locales/en.json`.

- [ ] **Step 1:** Move all user-facing text to the catalog. `lib/health.ts` returns keys and values, and its callers translate; if `tests/unit/health.test.ts` asserts on label text, keep the English field and add a key beside it.
- [ ] **Step 2:** Root tests, web build, demo build. **Commit** `feat(web): translate shared components`.

### Task 3: Review pages

**Files:** `web/src/pages/{OpsConsole,Overview,Queue,Feed,Findings,Recurring,Patterns,RepoDetail,PRDetail,TriageMode,Scorecard,Trends,Leaderboard}.tsx`, `web/src/locales/en.json`.

- [ ] **Step 1:** Move all user-facing text to the catalog. **Step 2:** Builds and tests pass. **Commit** `feat(web): translate review pages`.

### Task 4: Admin and report pages

**Files:** `web/src/pages/{Impact,PublicImpact,Cost,Rules,Learnings,Audit,Webhooks,ApiTokens,Notifications,Settings,Diagnostics,RepoConfig}.tsx`, `web/src/lib/format.ts`, `web/src/locales/en.json`.

- [ ] **Step 1:** Move all user-facing text to the catalog; delete `pluralize`; `formatMinutesSaved` returns translated units. **Step 2:** Builds and tests pass. **Commit** `feat(web): translate admin and report pages`.

### Task 5: Sweep, review rule and docs

**Files:** `.diffsentry.yaml`, `README.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, plus fixes found by the sweep.

- [ ] **Step 1:** Generate a temporary `web/src/locales/zz.json` (never committed) that wraps every English value in `⟦…⟧` and pads it by 40%, keeping placeholders, tags and plural keys. Build the demo and use Playwright to visit every route in `router.tsx` with `ds-lang=zz`, at 1280px and 390px. Report visible text nodes and `aria-label`/`title`/`placeholder` values outside `⟦…⟧` that aren't exempt, and any horizontal page overflow. Fix and repeat until clean.
- [ ] **Step 2:** With the same build, check: browser locale selects the language; the picker overrides it and survives reload; "System" restores it; `<html lang>` follows; an unknown saved value and a failed language download both still render.
- [ ] **Step 3:** Compare English screenshots of every route against `main`; there should be no text differences. Delete `zz.json`.
- [ ] **Step 4:** Replace the "NO i18n" rule in `.diffsentry.yaml` with: user-facing strings in `web/` go through `t()` or `<Trans>` with a key in `web/src/locales/en.json`; do flag new hardcoded ones; API text and demo fixtures are exempt. Document the picker in README, and in CONTRIBUTING explain adding `web/src/locales/<tag>.json` (no registration needed).
- [ ] **Step 5:** All builds, tests, lint. Record bundle size against the 216.92 kB gzip baseline. **Commit** `docs: describe dashboard languages`.
