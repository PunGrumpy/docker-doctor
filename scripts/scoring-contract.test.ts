import { expect, test } from "bun:test";
import { builtinModules } from "node:module";
import path from "node:path";

import { getScoreData } from "../apps/web/lib/score";
import { getScoreBucket, SCORE_BUCKETS } from "../packages/core/src/scoring";
import { safeLabel } from "./render-github-action-comment.mjs";

const SCORING_ENTRY = path.resolve(
  import.meta.dirname,
  "../packages/core/src/scoring.ts"
);

const NODE_BUILTIN_FILTER = new RegExp(
  `^(?:${builtinModules
    .flatMap((name) => [
      name,
      name.startsWith("node:") ? name.slice("node:".length) : `node:${name}`,
    ])
    .map((name) => name.replaceAll(/[.*+?^${}()|[\]\\/]/gu, "\\$&"))
    .join("|")})$`,
  "u"
);

const findNodeBuiltins = async (entrypoint: string): Promise<string[]> => {
  const found: string[] = [];

  const result = await Bun.build({
    entrypoints: [entrypoint],
    plugins: [
      {
        name: "forbid-node-builtins",
        setup(build) {
          build.onResolve({ filter: NODE_BUILTIN_FILTER }, (args) => {
            found.push(`${path.basename(args.importer)} -> ${args.path}`);

            return { external: true, path: args.path };
          });
        },
      },
    ],
    target: "browser",
  });

  if (!result.success) {
    throw new Error(
      `Browser bundle failed for ${entrypoint}: ${result.logs.map((log) => log.message).join("; ")}`
    );
  }

  return found;
};

test("@docker-doctor/core/scoring has no Node built-in imports in its browser bundle", async () => {
  expect(await findNodeBuiltins(SCORING_ENTRY)).toEqual([]);
});

test("web score labels follow core SCORE_BUCKETS at every boundary", () => {
  const samples = [-1, 0, 49, 50, 74, 75, 89, 90, 100, Number.NaN];

  for (const score of samples) {
    expect(getScoreData(score).label).toBe(getScoreBucket(score).label);
  }
});

test("the GitHub Action comment renderer recognizes every core score bucket label", () => {
  for (const bucket of SCORE_BUCKETS) {
    expect(safeLabel(bucket.label)).toBe(bucket.label);
    expect(safeLabel(`${bucket.label} ${bucket.emoji}`)).toBe(bucket.label);
  }
});
