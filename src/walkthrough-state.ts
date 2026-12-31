import { gunzipSync, gzipSync } from "node:zlib";

const STATE_MARKER_START = "<!-- diffsentry-state:";
const STATE_MARKER_END = "-->";
// A distinct marker (note the `-ref:` suffix) for the small DB pointer embedded
// alongside the fallback blob. extractState looks for the bare `diffsentry-state:`
// marker, whose `:` follows `state` directly, so it never matches this one.
const STATE_REF_MARKER_START = "<!-- diffsentry-state-ref:";

/**
 * Persistent state attached to a PR's walkthrough comment so that
 * incremental reviews can self-recover after a bot restart and so that
 * we can surface "Files skipped because similar to previous changes" and
 * "Files skipped due to trivial changes" lists on subsequent runs.
 *
 * Encoded as a base64(gzip(JSON)) payload inside an HTML comment at the
 * tail of the walkthrough body — invisible to readers, intact on
 * round-trip through GitHub's markdown sanitizer.
 */
export interface WalkthroughState {
  /** Schema version for forward-compat.
   *
   *  It has never been bumped and adding a field is not a reason to bump it.
   *  `extractState` rejects anything whose `v` it doesn't recognise, so a bump
   *  makes every blob written before it decode as `null` — a PR reviewed months
   *  ago would lose its dedup set and re-post every finding it ever made. Every
   *  field below is optional precisely so new ones can be added in place: an
   *  old blob decodes with the new field absent, and a new blob decodes under
   *  old code with the new field carried along unread. Bump `v` only for a
   *  change that genuinely cannot be expressed as another optional field, and
   *  then write the migration. */
  v: 1;
  /** SHA of the head commit at the most recent review. */
  lastReviewedSha?: string;
  /** Map of file path → SHA when last reviewed (per-file granularity). */
  fileShas?: Record<string, string>;
  /** Inline-comment fingerprints already posted (for dedup). */
  postedFingerprints?: string[];
  /** Fingerprint → the head SHA the finding was FIRST raised against.
   *
   *  `lastReviewedSha` is per-review; this is per-finding, and the two differ
   *  the moment a PR gets a second push. Without it we can say a thread was
   *  closed but not which commits closed it, so `✅ Addressed in commit(s) …`
   *  has no range to name. First raise wins: a finding re-raised on a later
   *  push keeps its original SHA, because the commits that addressed it are
   *  the ones after it was first said, not after it was last repeated.
   *
   *  Keyed by the same fingerprints as {@link WalkthroughState.postedFingerprints}
   *  and pruned to them on every write, so it can never outgrow that list. */
  findingShas?: Record<string, string>;
  /** Keys (`path \t title`) of PR-level findings already posted, for similarity
   *  dedup. Separate from postedFingerprints because a PR-level finding has no
   *  `path:line` to pin its fingerprint — see isRepeatPrLevelFinding in
   *  ai/parse.ts. Capped at the most recent 50; older entries fall off. */
  postedPrLevelKeys?: string[];
  /** The repo's `language` at the last review, for push auto-resolve, which
   *  writes a note without loading the repo config. */
  language?: string;
  /** Files we processed (passed path filters, had reviewable changes). */
  filesProcessed?: string[];
  /** Files skipped because their content matches the previously reviewed snapshot. */
  filesSkippedSimilar?: string[];
  /** Files skipped because the diff was trivial (whitespace/imports/comments only). */
  filesSkippedTrivial?: string[];
  /** Pre-merge check counts from the most recent run, for status delta. */
  preMergeCounts?: { passed: number; failed: number };
  /** ISO timestamp of when state was last persisted. */
  updatedAt?: string;
  /** Trailing risk score history (most-recent last, capped to 20). */
  riskHistory?: number[];
}

export function encodeState(state: WalkthroughState): string {
  const json = JSON.stringify(state);
  const gz = gzipSync(Buffer.from(json, "utf8"));
  const b64 = gz.toString("base64");
  return `${STATE_MARKER_START}${b64}${STATE_MARKER_END}`;
}

/**
 * A small pointer embedded in the comment when the authoritative state lives in
 * the database. It is informational only — the reviewer always reads the full
 * state from the DB (preferred) or the fallback blob — but it documents, in the
 * comment itself, that this PR's state is DB-backed and when it was last written.
 */
export interface WalkthroughStateRef {
  v: 1;
  /** Always true: the marker only exists when a DB write succeeded. */
  db: true;
  owner: string;
  repo: string;
  number: number;
  updatedAt?: string;
}

export function encodeStateRef(ref: WalkthroughStateRef): string {
  return `${STATE_REF_MARKER_START}${JSON.stringify(ref)}${STATE_MARKER_END}`;
}

/**
 * Swap the encoded state blob in an existing walkthrough body, leaving every
 * other byte — prose, the DB pointer, the surrounding markers — as it was.
 *
 * Lets a caller that isn't the review pass amend state without re-rendering a
 * walkthrough it has no way to reproduce. Push auto-resolve is the one such
 * caller: it retires the fingerprints of threads it closed. A body with no blob
 * comes back untouched, so a PR whose walkthrough predates state (or was edited
 * by hand) is a no-op rather than a corruption.
 */
export function replaceState(walkthroughBody: string, state: WalkthroughState): string {
  const start = walkthroughBody.indexOf(STATE_MARKER_START);
  if (start === -1) return walkthroughBody;
  const end = walkthroughBody.indexOf(STATE_MARKER_END, start + STATE_MARKER_START.length);
  if (end === -1) return walkthroughBody;
  return (
    walkthroughBody.slice(0, start) +
    encodeState(state) +
    walkthroughBody.slice(end + STATE_MARKER_END.length)
  );
}

export function extractState(walkthroughBody: string | null | undefined): WalkthroughState | null {
  if (!walkthroughBody) return null;
  const start = walkthroughBody.indexOf(STATE_MARKER_START);
  if (start === -1) return null;
  const after = start + STATE_MARKER_START.length;
  const end = walkthroughBody.indexOf(STATE_MARKER_END, after);
  if (end === -1) return null;
  const b64 = walkthroughBody.slice(after, end).trim();
  try {
    const gz = Buffer.from(b64, "base64");
    const json = gunzipSync(gz).toString("utf8");
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === "object" && parsed.v === 1) {
      return parsed as WalkthroughState;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Returns true if the diff is "trivial" — only changes whitespace, imports,
 * comments, or otherwise carries no semantic weight. Used to populate the
 * "Files skipped from review due to trivial changes" list.
 */
export function isTrivialPatch(patch: string): boolean {
  if (!patch || patch.trim().length === 0) return true;
  const changedLines = patch
    .split("\n")
    .filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"));
  if (changedLines.length === 0) return true;

  const TRIVIAL_RE = [
    /^[+-]\s*$/, // blank
    /^[+-]\s*\/\//, // line comment
    /^[+-]\s*#\s/, // hash comment
    /^[+-]\s*\/?\*/, // block comment
    /^[+-]\s*\*/, // continuation of block comment
    /^[+-]\s*import\s/, // ES/TS import
    /^[+-]\s*from\s+['"]/, // python from-import
    /^[+-]\s*export\s+\*\s+from\s/, // ES re-export
    /^[+-]\s*"[^"]+":\s*"[^"]+",?$/, // package.json simple version bump
  ];

  return changedLines.every((l) => TRIVIAL_RE.some((re) => re.test(l)));
}
