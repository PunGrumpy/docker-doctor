export interface ScoreData {
  color: string;
  label: string;
}

interface ScoreBucket extends ScoreData {
  readonly min: number;
}

// The lowest bucket, and the last one in SCORE_BUCKETS. A score below every
// threshold, which only a negative or NaN score is, lands here too.
const CRITICAL_BUCKET: ScoreBucket = {
  color: "#dc4433",
  label: "Critical",
  min: 0,
};

// NOTE: this mirrors `SCORE_BUCKETS` in `packages/core/src/scoring.ts`
// (thresholds 90/75/50/0). It is intentionally NOT imported from
// `@docker-doctor/core`: that package exposes one barrel, and the barrel
// re-exports `discoverProject` and `loadConfig`, which import
// `node:fs/promises`. `getScoreData` is called from client components
// (`components/sections/leaderboard/leaderboard.tsx`), so importing the
// barrel there fails the build with "the chunking context does not
// support external modules (request: node:fs/promises)". Server routes
// import core without trouble, which is why `app/schema.json/route.ts`
// can. Removing this copy needs a `./scoring` subpath export on core.
const SCORE_BUCKETS: readonly ScoreBucket[] = [
  {
    color: "#2fa36b",
    label: "Excellent",
    min: 90,
  },
  {
    color: "#dfa40e",
    label: "Good",
    min: 75,
  },
  {
    color: "#ea7a26",
    label: "Needs Work",
    min: 50,
  },
  CRITICAL_BUCKET,
];

export const getScoreData = (score: number): ScoreData =>
  SCORE_BUCKETS.find((bucket) => score >= bucket.min) ?? CRITICAL_BUCKET;

const clampScore = (n: number): number => Math.min(100, Math.max(0, n));

/**
 * Parses a raw `s` query-param value into a score clamped to [0, 100].
 *
 * `value === null` (the param is absent) falls back to `fallback`.
 * Any present-but-non-finite value (e.g. "abc") also falls back to
 * `fallback`. An empty string ("") is a *present* value: `Number("")`
 * is `0`, so it clamps to `0` rather than falling back -- this is a
 * deliberate choice, not an oversight.
 */
export const parseScoreQuery = (
  value: string | null,
  fallback = 100
): number => {
  if (value === null) {
    return clampScore(fallback);
  }

  const parsed = Number(value);
  const n = Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;

  return clampScore(n);
};

/**
 * Parses a raw `w`/`e` query-param value into a non-negative integer
 * count, with the same null/non-finite fallback semantics as
 * `parseScoreQuery`.
 */
export const parseCountQuery = (value: string | null, fallback = 0): number => {
  if (value === null) {
    return Math.max(0, fallback);
  }

  const parsed = Number(value);
  const n = Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;

  return Math.max(0, n);
};

interface ShareQuery {
  readonly e?: string;
  readonly s?: string;
  readonly w?: string;
}

// The canonical and og:url of a shared score page. Built from the parsed
// values so it always names the score the page renders, never raw query text.
export const getSharePath = ({ e, s, w }: ShareQuery): string => {
  const score = parseScoreQuery(s ?? null);
  const errors = parseCountQuery(e ?? null);
  const warnings = parseCountQuery(w ?? null);

  return `/share?s=${score}&e=${errors}&w=${warnings}`;
};
