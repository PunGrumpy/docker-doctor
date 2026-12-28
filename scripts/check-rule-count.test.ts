import { describe, expect, test } from "bun:test";

import {
  checkFileText,
  checkRepositoryRuleCounts,
  CURRENT_RULE_COUNTS,
} from "./check-rule-count";

describe("checkRepositoryRuleCounts", () => {
  test("every documented rule count across READMEs, docs, and components matches core", () => {
    const { matches, problems } = checkRepositoryRuleCounts();

    expect(problems).toEqual([]);
    // Covers README, CLI README, docs index (x2), comparison (x3), and
    // architecture-diagram (x2) = 9 counts across the current repo.
    expect(matches).toBeGreaterThanOrEqual(9);
  });

  test("catches drift on every surface when a rule is added", () => {
    const nextCounts = {
      compose: CURRENT_RULE_COUNTS.compose + 1,
      dockerfile: CURRENT_RULE_COUNTS.dockerfile,
      total: CURRENT_RULE_COUNTS.total + 1,
    };

    const { problems } = checkRepositoryRuleCounts(nextCounts);

    expect(
      problems.some((p) =>
        p.startsWith("apps/web/components/architecture-diagram.tsx:200:")
      )
    ).toBe(true);
    expect(
      problems.some((p) =>
        p.startsWith("apps/web/content/docs/guides/comparison.mdx:32:")
      )
    ).toBe(true);
    expect(problems.some((p) => p.includes("says Sixteen Compose rules"))).toBe(
      true
    );
  });
});

describe("checkFileText", () => {
  const counts = { compose: 16, dockerfile: 22, total: 38 };

  test("catches a stale count on an unregistered docs page", () => {
    const { problems } = checkFileText(
      "apps/web/content/docs/guides/new-guide.mdx",
      "docker-doctor runs 33 rules across five categories.\n",
      counts
    );

    expect(problems).toEqual([
      "apps/web/content/docs/guides/new-guide.mdx:1: says 33 rules, but the CLI registers 38. Update the count to 38.",
    ]);
  });

  test("catches stale Dockerfile and Compose counts", () => {
    const text = [
      "About half of docker-doctor's 21 Dockerfile rules overlap.",
      "Fifteen of the 38 rules check Compose services.",
      "It includes 15 Compose rules.",
    ].join("\n");

    const { problems } = checkFileText(
      "apps/web/content/docs/guides/comparison.mdx",
      text,
      counts
    );

    expect(problems).toEqual([
      "apps/web/content/docs/guides/comparison.mdx:1: says 21 Dockerfile rules, but the CLI registers 22. Update the count to 22.",
      "apps/web/content/docs/guides/comparison.mdx:2: says Fifteen Compose rules, but the CLI registers 16. Update the count to 16.",
      "apps/web/content/docs/guides/comparison.mdx:3: says 15 Compose rules, but the CLI registers 16. Update the count to 16.",
    ]);
  });

  test("reads a count of two words", () => {
    const text = [
      "Twenty-two of the 38 rules check Dockerfiles.",
      "Twenty-one of the 38 rules check Dockerfiles.",
      "Most of the 38 rules check Dockerfiles.",
    ].join("\n");

    const { problems } = checkFileText(
      "apps/web/content/docs/guides/new-guide.mdx",
      text,
      counts
    );

    expect(problems).toEqual([
      "apps/web/content/docs/guides/new-guide.mdx:2: says Twenty-one Dockerfile rules, but the CLI registers 22. Update the count to 22.",
    ]);
  });

  test("allows the documented Dockadvisor third-party rule count in comparison.mdx", () => {
    const line =
      "[Dockadvisor](https://github.com/deckrun/dockadvisor) is a Dockerfile linter written in Go. It has more than 60 rules.";

    const { matches, problems } = checkFileText(
      "apps/web/content/docs/guides/comparison.mdx",
      line,
      counts
    );

    expect(matches).toBe(0);
    expect(problems).toEqual([]);
  });

  test("ignores rule counts inside fenced code blocks", () => {
    const text = "```text\n11 issues · 2 files · 33 rules\n```\n";

    const { matches, problems } = checkFileText(
      "apps/web/content/docs/guides/getting-started.mdx",
      text,
      counts
    );

    expect(matches).toBe(0);
    expect(problems).toEqual([]);
  });
});
