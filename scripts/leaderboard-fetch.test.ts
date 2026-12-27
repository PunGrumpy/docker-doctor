import { afterEach, expect, spyOn, test } from "bun:test";

import { getLeaderboard } from "../apps/web/lib/leaderboard";

const ENTRY = {
  commitSha: "7e18293681fbab99fc5320d077dc6d4498ccb3a2",
  composeFileCount: 0,
  dockerfileCount: 1,
  errorCount: 0,
  githubUrl: "https://github.com/example/project",
  infoCount: 3,
  name: "Example",
  score: 96,
  scoreLabel: "Excellent",
  slug: "example",
  warningCount: 0,
};

const RESULTS = {
  doctorVersion: "0.13.1",
  entries: [ENTRY],
  generatedAt: "2026-12-01T00:00:00.000Z",
  schemaVersion: 1 as const,
};

const fetchSpy = spyOn(globalThis, "fetch");

afterEach(() => {
  fetchSpy.mockReset();
});

const failureMessage = async (): Promise<string> => {
  try {
    await getLeaderboard();
  } catch (error) {
    return String(error);
  }

  return "";
};

const failureOf = async (response: Response): Promise<string> => {
  fetchSpy.mockResolvedValue(response);

  return await failureMessage();
};

test("a 503 from the results host does not fail the page", async () => {
  fetchSpy.mockResolvedValueOnce(new Response(null, { status: 503 }));
  fetchSpy.mockResolvedValueOnce(Response.json(RESULTS));

  expect(await getLeaderboard()).toEqual(RESULTS);
});

test("a dropped connection does not fail the page", async () => {
  fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed"));
  fetchSpy.mockResolvedValueOnce(Response.json(RESULTS));

  expect(await getLeaderboard()).toEqual(RESULTS);
});

test("a connection that drops inside the body does not fail the page", async () => {
  const body = new ReadableStream({
    start: (controller) => {
      controller.error(new TypeError("terminated"));
    },
  });

  fetchSpy.mockResolvedValueOnce(new Response(body));
  fetchSpy.mockResolvedValueOnce(Response.json(RESULTS));

  expect(await getLeaderboard()).toEqual(RESULTS);
});

test("a missing results file fails at once", async () => {
  const failure = await failureOf(new Response(null, { status: 404 }));

  expect(failure).toBe("Error: Failed to fetch leaderboard results: 404");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

test("scores of 0 and 100 are both real results", async () => {
  const results = {
    ...RESULTS,
    entries: [
      { ...ENTRY, score: 0 },
      { ...ENTRY, score: 100 },
    ],
  };

  fetchSpy.mockResolvedValue(Response.json(results));

  expect(await getLeaderboard()).toEqual(results);
});

test.each(Object.keys(ENTRY))(
  "a row that lacks %s fails with the field's name",
  async (field) => {
    const row = Object.fromEntries(
      Object.entries(ENTRY).filter(([key]) => key !== field)
    );

    const response = Response.json({ ...RESULTS, entries: [ENTRY, row] });

    expect(await failureOf(response)).toContain(`entries[1].${field}`);
  }
);

test.each([
  ["score", 101],
  ["score", -1],
  ["errorCount", -1],
  ["githubUrl", "https://example.com/project"],
  ["githubUrl", "project"],
])("a row whose %s is %p fails", async (field, value) => {
  const entries = [{ ...ENTRY, [field]: value }];
  const response = Response.json({ ...RESULTS, entries });

  expect(await failureOf(response)).toContain(`entries[0].${field}`);
});

test("results of another schema version fail", async () => {
  const response = Response.json({ ...RESULTS, schemaVersion: 2 });

  expect(await failureOf(response)).toContain("schemaVersion");
});

test("an empty board fails", async () => {
  const response = Response.json({ ...RESULTS, entries: [] });

  expect(await failureOf(response)).toContain("at entries");
});

test("a page in place of the results fails with the leaderboard's name", async () => {
  const response = new Response("<!doctype html><title>Sign in</title>");

  expect(await failureOf(response)).toContain("Leaderboard results");
});

test("a timeout on every attempt fails with the leaderboard's name", async () => {
  const timeout = new DOMException("The operation timed out.", "TimeoutError");

  fetchSpy.mockRejectedValue(timeout);

  const failure = await failureMessage();

  expect(failure).toContain("leaderboard results");
  expect(failure).toContain("TimeoutError");
}, 15_000);
