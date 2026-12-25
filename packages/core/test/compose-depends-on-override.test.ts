import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
  runComposeFiles,
} from "../src/index";

const BASE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";

const scan = (files: Record<string, string>) =>
  [
    ...runComposeFiles(
      Object.entries(files).map(([file, yaml]) => ({
        compose: readComposeFile(yaml, file),
        file,
        locate: createComposeLocator(yaml),
      }))
    ),
  ].flatMap(([file, diagnostics]) =>
    diagnostics.flatMap(({ help, line, rule }) =>
      rule === "docker-doctor/use-depends-on-condition"
        ? [{ help, place: `${file}:${line}` }]
        : []
    )
  );

const places = (files: Record<string, string>) =>
  scan(files).map(({ place }) => place);

const base = (dependsOn: string) => `services:
  app:
    image: ghcr.io/acme/api:1.4.2
    depends_on: ${dependsOn}
  db:
    image: postgres:17.2-alpine
  cache:
    image: redis:7.4-alpine
    healthcheck: { test: [CMD, redis-cli, ping] }
`;

const override = (dependsOn: string) =>
  `services:\n  app:\n    depends_on: ${dependsOn}\n`;

const HEALTHY = "{ condition: service_healthy }";
const DONE = "{ condition: service_completed_successfully }";
const STARTED = "{ condition: service_started }";

describe("a depends_on list and the mapping of the other file", () => {
  test.each([
    ["[db]", `{ db: ${HEALTHY} }`],
    ["[db]", `{ db: ${DONE} }`],
    ["[db, cache]", `{ cache: ${HEALTHY}, db: ${HEALTHY} }`],
  ])("%s waits as %s says", (list, mapping) => {
    expect(
      places({ [BASE]: base(list), [OVERRIDE]: override(mapping) })
    ).toEqual([]);
    expect(places({ [BASE]: base(mapping), [OVERRIDE]: override(list) }))
      // The mapping comes first here, and the list replaces its conditions.
      .toEqual([`${OVERRIDE}:3`]);
  });

  test.each([
    ["[db]", `{ db: ${STARTED} }`],
    ["[db]", `{ cache: ${HEALTHY} }`],
    ["[db, cache]", `{ cache: ${HEALTHY} }`],
    ["[db]", "[cache]"],
  ])("%s with %s still starts too early", (list, other) => {
    expect(
      places({ [BASE]: base(list), [OVERRIDE]: override(other) })
    ).toContain(`${BASE}:4`);
  });

  test("the help names only the entries that lack a condition", () => {
    const [finding] = scan({
      [BASE]: base("[db, cache]"),
      [OVERRIDE]: override(`{ db: ${HEALTHY} }`),
    });

    expect(finding?.help).not.toContain("`db`");
  });

  test("a list on its own is reported as before", () => {
    expect(places({ [BASE]: base("[db]") })).toEqual([`${BASE}:4`]);
  });
});
