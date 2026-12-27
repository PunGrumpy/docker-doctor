import { afterEach, expect, spyOn, test } from "bun:test";

import { getLeaderboard } from "../apps/web/lib/leaderboard";

const RESULTS = {
  doctorVersion: "0.13.1",
  entries: [],
  generatedAt: "2026-12-01T00:00:00.000Z",
  schemaVersion: 1,
};

const fetchSpy = spyOn(globalThis, "fetch");

afterEach(() => {
  fetchSpy.mockReset();
});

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
  fetchSpy.mockResolvedValue(new Response(null, { status: 404 }));

  let failure = "";

  try {
    await getLeaderboard();
  } catch (error) {
    failure = String(error);
  }

  expect(failure).toBe("Error: Failed to fetch leaderboard results: 404");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});
