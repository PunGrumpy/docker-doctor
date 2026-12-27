import { setTimeout } from "node:timers/promises";

import { z } from "zod";

const RESULTS_URL =
  "https://raw.githubusercontent.com/PunGrumpy/docker-doctor-benchmarks/main/results/leaderboard.json";

// Contract with PunGrumpy/docker-doctor-benchmarks (scripts/scan.ts). Bump
// both sides together — on mismatch the page fails loudly instead of
// rendering a half-broken table.
const RESULTS_SCHEMA_VERSION = 1;

const REVALIDATE_SECONDS = 86_400;

const ATTEMPT_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];
const TOO_MANY_REQUESTS = 429;

const count = z.int().nonnegative();

// A row with a field missing would show "undefined errors" on the page. The
// board always lists projects, so an empty one means the scan broke. A build
// that stops keeps the last good page online.
const resultsSchema = z.object({
  doctorVersion: z.string(),
  entries: z
    .array(
      z.object({
        commitSha: z.string(),
        composeFileCount: count,
        dockerfileCount: count,
        errorCount: count,
        githubUrl: z.url({ hostname: /^github\.com$/u, protocol: /^https$/u }),
        infoCount: count,
        name: z.string().min(1),
        score: z.number().min(0).max(100),
        scoreLabel: z.string(),
        slug: z.string().min(1),
        warningCount: count,
      })
    )
    .min(1),
  generatedAt: z.string(),
  schemaVersion: z.literal(RESULTS_SCHEMA_VERSION),
});

export type LeaderboardData = z.infer<typeof resultsSchema>;

export type LeaderboardEntry = LeaderboardData["entries"][number];

const isTransient = (status: number): boolean =>
  status >= 500 || status === TOO_MANY_REQUESTS;

type ResultsResponse =
  | { ok: false; status: number }
  | { ok: true; text: string };

const requestResults = async (): Promise<ResultsResponse> => {
  const res = await fetch(RESULTS_URL, {
    next: { revalidate: REVALIDATE_SECONDS },
    // Without a signal, React answers a repeated fetch in one render with the
    // first response, so a retry would only see the same 503.
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });

  if (!res.ok) {
    return { ok: false, status: res.status };
  }

  // The connection can still drop inside the body, so reading it belongs to
  // the attempt.
  return { ok: true, text: await res.text() };
};

// The build prerenders this page, so one 503 from GitHub fails the deploy of
// the whole site.
const fetchResults = async (
  retryDelays: readonly number[] = RETRY_DELAYS_MS
): Promise<ResultsResponse> => {
  const [delay, ...laterDelays] = retryDelays;

  if (delay === undefined) {
    try {
      return await requestResults();
    } catch (error) {
      throw new Error(`Failed to fetch leaderboard results: ${String(error)}`, {
        cause: error,
      });
    }
  }

  try {
    const res = await requestResults();

    if (res.ok || !isTransient(res.status)) {
      return res;
    }
  } catch {
    // A dropped connection or a timeout is retried like a 503.
  }

  await setTimeout(delay);

  return await fetchResults(laterDelays);
};

const parseResults = (text: string) => {
  try {
    return resultsSchema.safeParse(JSON.parse(text));
  } catch (error) {
    throw new Error(`Leaderboard results are not JSON: ${String(error)}`, {
      cause: error,
    });
  }
};

export const getLeaderboard = async (): Promise<LeaderboardData> => {
  const res = await fetchResults();

  if (!res.ok) {
    throw new Error(`Failed to fetch leaderboard results: ${res.status}`);
  }

  const results = parseResults(res.text);

  if (!results.success) {
    throw new Error(
      `Leaderboard results do not match the expected shape:\n${z.prettifyError(results.error)}`
    );
  }

  return results.data;
};
