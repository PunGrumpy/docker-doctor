import { describe, expect, test } from "bun:test";

import { parseCompose, readComposeFile } from "../src/parsers/compose-parser";
import { useDependsOnCondition } from "../src/rules/compose";
import { runComposeFiles } from "../src/runners/compose-runner";

const FILE = "compose.yaml";
const OVERRIDE = "compose.override.yaml";
const RULE = "docker-doctor/use-depends-on-condition";

const helpFor = (yaml: string) =>
  useDependsOnCondition
    .check(parseCompose(yaml, FILE), FILE)
    .map((diagnostic) => diagnostic.help);

const appNeeds = (cache: string) => `
services:
  app:
    image: nginx:1.27-alpine
    depends_on: [cache]
  cache:
    image: redis:7.4-alpine
${cache}`;

describe("use-depends-on-condition and the dependency's healthcheck", () => {
  test("a dependency without a healthcheck gets one before service_healthy", () => {
    const [help] = helpFor(appNeeds(""));

    expect(help).toStartWith("No `healthcheck` is set on `cache`");
    expect(help).toContain("condition: service_completed_successfully");
    expect(help).toContain("condition: service_started");
  });

  test("a dependency with a healthcheck is told to wait on it", () => {
    const help = helpFor(
      appNeeds(`    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
`)
    );

    expect(help).toEqual([useDependsOnCondition.help]);
  });

  test("a healthcheck turned off counts as none", () => {
    for (const healthcheck of [
      "    healthcheck:\n      disable: true\n",
      '    healthcheck:\n      test: ["NONE"]\n',
      `    healthcheck:\n      test: ["\${CHECK:-NONE}"]\n`,
      "    healthcheck:\n      test: []\n",
      "    healthcheck:\n      interval: 5s\n",
      "    healthcheck:\n      disable: true\n    extends: { file: a.yaml, service: a }\n",
    ]) {
      const [help] = helpFor(appNeeds(healthcheck));

      expect(help).toStartWith("No `healthcheck` is set on `cache`");
    }
  });

  // The container has a health status, so `service_healthy` can wait on it.
  test("a healthcheck with an empty command counts as one", () => {
    expect(helpFor(appNeeds('    healthcheck:\n      test: ""\n'))).toEqual([
      useDependsOnCondition.help,
    ]);
  });

  test("only the dependencies without a healthcheck are named", () => {
    const [help] = helpFor(`
services:
  app:
    depends_on: [db, cache, queue]
  db:
    image: postgres:17-alpine
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
  cache:
    image: redis:7.4-alpine
  queue:
    image: rabbitmq:4-alpine
`);

    expect(help).toStartWith("No `healthcheck` is set on `cache`, `queue`.");
  });

  test("a healthcheck inherited through extends in the same file counts", () => {
    const help = helpFor(`
services:
  app:
    depends_on: [cache]
  redis-base:
    image: redis:7.4-alpine
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
  cache:
    extends: redis-base
`);

    expect(help).toEqual([useDependsOnCondition.help]);
  });

  test("a service extended in the same file without one is named", () => {
    const [help] = helpFor(`
services:
  app:
    depends_on: [cache]
  redis-base:
    image: redis:7.4-alpine
  cache:
    extends: redis-base
`);

    expect(help).toStartWith("No `healthcheck` is set on `cache`");
  });

  test("a dependency the scan cannot judge keeps the general advice", () => {
    const help = helpFor(`
services:
  app:
    depends_on: [elsewhere, worker]
  worker:
    extends:
      file: common.yaml
      service: worker
`);

    expect(help).toEqual([useDependsOnCondition.help]);
  });
});

const overrideHelp = (baseYaml: string) => {
  const results = runComposeFiles([
    { compose: readComposeFile(baseYaml, FILE), file: FILE },
    {
      compose: readComposeFile(
        "services:\n  app:\n    depends_on:\n      - db\n",
        OVERRIDE
      ),
      file: OVERRIDE,
    },
  ]);

  return (results.get(OVERRIDE) ?? [])
    .filter((diagnostic) => diagnostic.rule === RULE)
    .map((diagnostic) => diagnostic.help);
};

describe("use-depends-on-condition reads the healthcheck from the project", () => {
  test("a healthcheck the base sets counts for the override's list", () => {
    expect(
      overrideHelp(
        'services:\n  app:\n    image: myapp:1.0\n  db:\n    image: postgres:17-alpine\n    healthcheck:\n      test: ["CMD-SHELL", "pg_isready"]\n'
      )
    ).toEqual([useDependsOnCondition.help]);
  });

  test("a base service without one is named on the override", () => {
    const [help] = overrideHelp(
      "services:\n  app:\n    image: myapp:1.0\n  db:\n    image: postgres:17-alpine\n"
    );

    expect(help).toStartWith("No `healthcheck` is set on `db`");
  });
});
