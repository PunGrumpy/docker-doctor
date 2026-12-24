import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runComposeRules } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import type { Diagnostic } from "../src/types/index";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const countOf = (diagnostics: readonly Diagnostic[]): number =>
  diagnostics.filter(({ rule }) => rule.includes("secrets")).length;

const inDockerfile = (value: string): string =>
  `FROM alpine:3.21\nENV APP_SECRET='${value}'\n`;

const inCompose = (value: string): string =>
  `services:\n  web:\n    environment:\n      APP_SECRET: '${value}'\n`;

const countsOf = (value: string): number[] => [
  countOf(
    runDockerfileRules(parseDockerfile(inDockerfile(value)), "Dockerfile", [])
  ),
  countOf(
    runComposeRules(
      parseCompose(inCompose(value), "compose.yml"),
      "compose.yml"
    )
  ),
];

const shownOf = (value: string): string =>
  [
    ...redactSecretLines(inDockerfile(value).split("\n")),
    ...redactComposeLines(inCompose(value).split("\n")),
  ].join("\n");

describe("a value under a secret key", () => {
  test.each([
    "/run/secrets/app",
    "/run/secrets/gcp.json",
    "/etc/ssl/certs/Server2/ca.pem",
    "/opt/App2/Resources/Config",
    "/Users/Me/Library/ApplicationSupport",
    "./gcp.json",
    "../secrets/app",
    "~/.config/app/token",
    "secrets/gcp.json",
    "gcp.json",
    String.raw`C:\secrets\gcp.json`,
    "C:/secrets/gcp",
    "none",
    "None",
    "null",
    "disabled",
    "enabled",
  ])("names a file or a setting in %s", (value) => {
    expect(countsOf(value)).toEqual([0, 0]);
  });

  test.each([
    "/9hVbTnR2Vy/Mi14N0txOWh1bnRlcjI=",
    "/x7Kq9hunter2+Zt==",
    "/9hVbTnR2VyMi14N0txOWh1bnRlcjI",
    "hunter2.x7",
    "nonesuch",
    "a:b/c",
  ])("is a secret in %s, which is not shown", (value) => {
    expect(countsOf(value)).toEqual([1, 1]);
    expect(shownOf(value)).not.toContain(value);
  });

  // What `openssl rand -base64 32` prints, for the one in 64 with a `/` in front.
  test("is a secret in each random key of 32 bytes that starts with a slash", () => {
    const roll = createRandom(5);

    for (let round = 0; round < 200; round += 1) {
      const bytes = Array.from({ length: 32 }, () => Math.floor(roll() * 256));
      const key = `/${Buffer.from(bytes).toString("base64").slice(1)}`;

      expect({ counts: countsOf(key), key }).toEqual({ counts: [1, 1], key });
      expect(shownOf(key)).not.toContain(key);
    }
  });

  test("of 200,000 characters is judged in linear time", () => {
    const milliseconds = cpuMilliseconds(() => {
      for (const unit of ["/a", "a.json", "/", "A1a", "./"]) {
        countsOf(`/${unit.repeat(200_000 / unit.length)} `);
      }
    });

    expect(milliseconds).toBeLessThan(2500);
  });
});
