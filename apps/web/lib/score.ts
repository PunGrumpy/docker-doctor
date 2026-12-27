import { getScoreBucket } from "@docker-doctor/core/scoring";
import type { ScoreBucketLabel } from "@docker-doctor/core/scoring";

import { pluralize } from "./utils";

export interface ScoreData {
  color: string;
  label: ScoreBucketLabel;
}

const SCORE_COLORS: Record<ScoreBucketLabel, string> = {
  Critical: "#dc4433",
  Excellent: "#2fa36b",
  Good: "#dfa40e",
  "Needs Work": "#ea7a26",
};

export const getScoreData = (score: number): ScoreData => {
  const { label } = getScoreBucket(score);

  return { color: SCORE_COLORS[label], label };
};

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

interface ShareCounts {
  readonly errors: number;
  readonly score: number;
  readonly warnings: number;
}

// The sentence a search result and a social card show for a shared score.
export const getShareDescription = ({
  errors,
  score,
  warnings,
}: ShareCounts): string =>
  `This project scored ${score}/100 on Docker Doctor static analysis. Issues found: ${pluralize(errors, "error")}, ${pluralize(warnings, "warning")}.`;
