import { defineConfig } from "oxlint";
import antiSlop from "ultracite/oxlint/anti-slop";
import core from "ultracite/oxlint/core";
import gdp from "ultracite/oxlint/gdp";
import { jsPluginSettings, selectJsPlugins } from "ultracite/oxlint/js-plugins";
import next from "ultracite/oxlint/next";
import nextJsPlugins from "ultracite/oxlint/next/js-plugins";
import react from "ultracite/oxlint/react";

const jsPlugins = selectJsPlugins(["github", "sonarjs", "react-doctor"]);

export default defineConfig({
  env: core.env,
  extends: [core, next, react, nextJsPlugins, antiSlop, gdp, jsPlugins],
  ignorePatterns: [
    ".cursor/hooks",
    // The CLI's end-to-end fixtures, some of them deliberately malformed.
    "packages/docker-doctor/test/fixtures",
    "apps/web/components/ui",
    "packages/videos/src/components",
    "packages/videos/src/lib/remocn-ui",
  ],
  jsPlugins: jsPlugins.jsPlugins,
  options: { reportUnusedDisableDirectives: "error", typeAware: true },
  overrides: [
    {
      files: [
        "packages/core/src/**/*.ts",
        "apps/web/{app,components,lib}/**/*.{ts,tsx}",
      ],
      rules: { "no-console": "error" },
    },
    {
      files: ["**/*.test.ts"],
      rules: {
        "no-restricted-properties": [
          "error",
          ...["test", "it", "describe"].map((object) => ({
            message: "Use skipIf for platform-dependent cases.",
            object,
            property: "skip",
          })),
        ],
      },
    },
    {
      files: ["packages/core/src/scoring.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["node:*"],
                message:
                  "@docker-doctor/core/scoring is imported by browser bundles; keep Node built-ins out of packages/core/src/scoring.ts.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["apps/web/components/**/*.{ts,tsx}", "apps/web/lib/score.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                message:
                  "Import browser-safe helpers from @docker-doctor/core/scoring instead of the @docker-doctor/core barrel, which pulls in node:fs/promises.",
                name: "@docker-doctor/core",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["apps/web/components/shell/skip-link.tsx"],
      // The skip link is shown on focus, which the rule cannot see.
      rules: { "github/a11y-no-visually-hidden-interactive-element": "off" },
    },
    {
      files: ["apps/web/components/sections/terminal-demo.tsx"],
      // The demo mimics a terminal status line. Its small sizes are part of
      // the picture.
      rules: { "react-doctor/no-tiny-text": "off" },
    },
  ],
  settings: jsPluginSettings,
});
