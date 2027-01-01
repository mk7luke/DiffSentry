import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Trans, useTranslation } from "react-i18next";
import { useImpact } from "../api/hooks";
import { useEventStream, type StreamEnvelope } from "../realtime/useEventStream";
import { formatCompact, formatMinutesSaved } from "../lib/format";
import { impactRangeLabel } from "../lib/labels";
import { ClockIcon, ImpactIcon, ShieldIcon } from "./icons";

// ── useCountUp ──────────────────────────────────────────────────────
// Animate a displayed integer toward `target`, easing out over `durationMs`.
// Starts from 0 on mount (so the headline rolls up on load) and re-animates
// from wherever it is whenever `target` moves — e.g. when a realtime tick or a
// refetch nudges the number. Honors prefers-reduced-motion by snapping.
function useCountUp(target: number, durationMs = 950): number {
  const [display, setDisplay] = useState(0);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    // Single-owner: kill any frame still in flight before (maybe) starting a
    // new loop, so rapid target changes can't leave two loops racing setDisplay.
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    const reduce =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce || !Number.isFinite(target)) {
      setDisplay(Math.max(0, Math.round(target) || 0));
      return;
    }

    // Capture the value we're animating from without re-subscribing on every
    // displayed frame (display is intentionally excluded from deps).
    let from = 0;
    setDisplay((cur) => {
      from = cur;
      return cur;
    });
    if (from === target) return;

    let start = 0;
    const tick = (now: number) => {
      if (!start) start = now;
      const t = Math.min(1, (now - start) / durationMs);
      const eased = 1 - Math.pow(1 - t, 3); // easeOutCubic
      setDisplay(Math.round(from + (target - from) * eased));
      // Null the ref once we land so a later cleanup never cancels a stale id.
      rafRef.current = t < 1 ? requestAnimationFrame(tick) : null;
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [target, durationMs]);

  return display;
}

// The hero leads the Overview: a big caught-issues headline, a time-saved
// aside (same estimate the Impact report uses), and a link into that report.
// It owns its own 7-day Impact query so it degrades independently of the repo
// grid below — a slow or empty impact response never blanks the page.
export function OverviewHero() {
  const { t } = useTranslation();
  const query = useImpact("7d");
  const qc = useQueryClient();

  // Optimistic ticks layered on top of the authoritative caught count. A
  // matching realtime event bumps this for instant feedback; a refetch then
  // folds the real number back in and resets the bonus to zero (see below).
  const [bonus, setBonus] = useState(0);
  const caught = query.data?.current.criticalMajorCaughtBeforeMerge ?? 0;

  // Whenever the authoritative number changes (initial load or refetch), drop
  // any optimistic bonus so we never double-count a finding the server already
  // included.
  useEffect(() => {
    setBonus(0);
  }, [caught]);

  const onEvent = useCallback(
    (env: StreamEnvelope) => {
      if (env.topic === "finding.surfaced") {
        // Optimistic bump only. We deliberately do NOT refetch here: the
        // aggregate usually hasn't folded this just-surfaced finding into
        // criticalMajorCaughtBeforeMerge yet, so an immediate refetch could
        // reset `bonus` and flash the count back down. Reconciliation happens
        // on review.finished below.
        const sev = (env.payload as { severity?: string } | null)?.severity;
        if (sev === "critical" || sev === "major") setBonus((b) => b + 1);
      } else if (env.topic === "review.finished") {
        // The review is done, so the aggregate is now authoritative — pull the
        // real numbers, which fold any optimistic bonus back in via [caught].
        // Scoped to the hero's own 7-day window (prefix-matches useImpact("7d")'s
        // ["impact", "7d", null] cache entry) so we don't refetch whatever range
        // the Impact page happens to be showing.
        void qc.invalidateQueries({ queryKey: ["impact", "7d"] });
      }
    },
    [qc],
  );
  useEventStream(onEvent);

  const headline = useCountUp(caught + bonus);

  // First paint with no cached data — render a sized skeleton so the page
  // doesn't jump when the real hero arrives.
  if (query.isLoading && !query.data) {
    return (
      <section
        className="ov-hero ov-hero-skeleton"
        role="status"
        aria-busy="true"
        aria-label={t("hero.loading")}
      />
    );
  }

  // If impact ever errors, stay quiet rather than showing a broken hero; the
  // repo grid below still tells the story.
  if (!query.data) return null;

  const report = query.data;
  const c = report.current;
  const hasData = c.reviews > 0 || c.findings > 0;
  const saved = formatMinutesSaved(c.timeSavedMinutes);

  // ── First-run: a welcoming hero, never an empty one. ──────────────
  if (!hasData) {
    return (
      <section className="ov-hero ov-hero-firstrun">
        <div className="ov-hero-main">
          <div className="ov-hero-eyebrow">
            <ShieldIcon /> {t("hero.onWatch")}
          </div>
          <div className="ov-hero-headline">
            <span className="rest rest-lead">
              <Trans i18nKey="hero.firstHeadline" />
            </span>
          </div>
          <div className="ov-hero-sub">
            {t("hero.firstSub")}
          </div>
          <Link className="ov-hero-cta" to="/impact">
            {t("hero.howMeasured")} <span aria-hidden>→</span>
          </Link>
        </div>
        <div className="ov-hero-aside">
          <div className="ov-hero-aside-icon">
            <ClockIcon />
          </div>
          <div className="ov-hero-aside-value">0</div>
          <div className="ov-hero-aside-unit">{t("hero.caughtSoFar")}</div>
          <div className="ov-hero-aside-note">{t("hero.waiting")}</div>
        </div>
      </section>
    );
  }

  return (
    <section className="ov-hero">
      <div className="ov-hero-main">
        <div className="ov-hero-eyebrow">
          <ImpactIcon /> DiffSentry · {impactRangeLabel(t, report.range, "rangeInline")}
        </div>
        <div className="ov-hero-headline">
          <span className="big" aria-label={t("hero.caughtLabel", { total: formatCompact(caught + bonus) })}>
            {formatCompact(headline)}
          </span>
          <span className="rest">
            <Trans i18nKey="hero.headline" count={caught + bonus} />
          </span>
        </div>
        <div className="ov-hero-sub">
          <Trans
            i18nKey="hero.sub"
            count={c.mergedPrsCovered}
            values={{
              merged: formatCompact(c.mergedPrsCovered),
              saved: t(`hero.saved.${saved.unit}`, { count: saved.count, value: saved.value }),
            }}
            components={{ b: <b /> }}
          />
        </div>
        <Link className="ov-hero-cta" to="/impact">
          {t("hero.viewReport")} <span aria-hidden>→</span>
        </Link>
      </div>
      <div className="ov-hero-aside">
        <div className="ov-hero-aside-icon">
          <ClockIcon />
        </div>
        <div className="ov-hero-aside-value">{saved.value}</div>
        <div className="ov-hero-aside-unit">{t(`hero.unitSaved.${saved.unit}`, { count: saved.count })}</div>
        <div className="ov-hero-aside-note">{t("hero.perFinding", { minutes: report.minutesPerFinding })}</div>
      </div>
    </section>
  );
}
