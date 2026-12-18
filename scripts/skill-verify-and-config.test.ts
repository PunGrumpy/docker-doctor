import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const JSON_BLOCK = /```json\n(?<code>.*?)```/su;

const read = (path: string): string =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf-8");

const improveDocker = [
  "skills/improve-docker/SKILL.md",
  "skills/improve-docker/references/plan-template.md",
];

test.each(improveDocker)("%s verifies a plan with --baseline", (path) => {
  expect(read(path)).toContain(
    "--fail-on info --baseline /tmp/docker-doctor-baseline.json"
  );
});

test.each(improveDocker)(
  "%s does not verify a plan by comparing counts",
  (path) => {
    const text = read(path);

    expect(text).not.toContain("per-rule counts from");
    expect(text).not.toContain("no rule has more diagnostics");
    expect(text).not.toContain("no other rule may gain findings");
  }
);

test("the docker-doctor skill creates a JSON config with $schema", () => {
  const explain = read("skills/docker-doctor/references/explain.md");

  expect(explain).not.toContain("create `docker-doctor.config.ts`");
  expect(explain).toContain("create `docker-doctor.config.json`");

  const config: unknown = JSON.parse(
    JSON_BLOCK.exec(explain)?.groups?.code ?? "{}"
  );

  expect(config).toMatchObject({
    $schema: "https://docker-doctor.vercel.app/schema.json",
  });
});
