import { defineConfig } from "@fumadocs/factory";

import { source } from "./lib/source";

export default defineConfig({
  // commands that have to pass
  checks: [
    "bun run typecheck",
    "bun --cwd ../.. run check",
    "bun --cwd ../.. run check:rule-count",
  ],
  // generated pages, rewritten by `bun run docs:rules`
  ignore: ["apps/web/content/docs/reference/rules"],
  // the pages of your docs, and what the agent can edit, relative to the root of the repository
  include: ["apps/web/content/docs", "apps/web/components", "apps/web/public"],
  // the pages of your docs
  source,
});
