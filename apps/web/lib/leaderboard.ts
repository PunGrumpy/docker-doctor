import { setTimeout } from "node:timers/promises";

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

export interface LeaderboardEntry {
  commitSha: string;
  composeFileCount: number;
  dockerfileCount: number;
  errorCount: number;
  githubUrl: string;
  infoCount: number;
  name: string;
  score: number;
  scoreLabel: string;
  slug: string;
  warningCount: number;
}

export interface LeaderboardData {
  doctorVersion: string;
  entries: LeaderboardEntry[];
  generatedAt: string;
  schemaVersion: number;
}

interface ResultsBody {
  doctorVersion?: unknown;
  entries?: unknown;
  generatedAt?: unknown;
  schemaVersion?: unknown;
}

const isResultsBody = (value: unknown): value is ResultsBody =>
  typeof value === "object" && value !== null;

const isString = (value: unknown): value is string => typeof value === "string";

// The entries themselves are not checked, as before.
const isLeaderboardData = (body: ResultsBody): body is LeaderboardData =>
  body.schemaVersion === RESULTS_SCHEMA_VERSION &&
  Array.isArray(body.entries) &&
  isString(body.doctorVersion) &&
  isString(body.generatedAt);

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
    return await requestResults();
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

export const getLeaderboard = async (): Promise<LeaderboardData> => {
  const res = await fetchResults();

  if (!res.ok) {
    throw new Error(`Failed to fetch leaderboard results: ${res.status}`);
  }

  const body: unknown = JSON.parse(res.text);
  const schemaVersion = isResultsBody(body) ? body.schemaVersion : undefined;

  if (schemaVersion !== RESULTS_SCHEMA_VERSION) {
    throw new Error(
      `Leaderboard results schemaVersion ${String(schemaVersion)} does not match expected ${RESULTS_SCHEMA_VERSION}`
    );
  }

  if (!(isResultsBody(body) && isLeaderboardData(body))) {
    throw new Error(
      "Leaderboard results lack doctorVersion, entries or generatedAt"
    );
  }

  return body;
};
