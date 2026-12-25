import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { findPrivateKeys } from "../src/rules/secret-keywords";
import { runComposeRules } from "../src/runners/compose-runner";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import type { Diagnostic } from "../src/types/index";
import { cpuMilliseconds } from "./cpu-time";

// Two lines that are the text of no real key.
const KEY_LINES = ["ZmFrZS1rZXktbGluZS0x", "Tm90LWEta2V5LWxpbmUtMg"];

const HEADERS = [
  "PRIVATE KEY",
  "RSA PRIVATE KEY",
  "EC PRIVATE KEY",
  "OPENSSH PRIVATE KEY",
  "ENCRYPTED PRIVATE KEY",
];

const pem = (header: string, lines: readonly string[], gap: string): string =>
  [`-----BEGIN ${header}-----`, ...lines, `-----END ${header}-----`].join(gap);

const onOneLine = (header: string): string =>
  pem(header, KEY_LINES, String.raw`\n`);

const countOf = (diagnostics: readonly Diagnostic[]): number =>
  diagnostics.filter(({ rule }) => rule.includes("secrets")).length;

const checkDockerfile = (text: string): number =>
  countOf(runDockerfileRules(parseDockerfile(text), "Dockerfile", []));

const checkCompose = (text: string): number =>
  countOf(runComposeRules(parseCompose(text, "compose.yml"), "compose.yml"));

const DOCKERFILES: [string, (header: string) => string][] = [
  ["on one line", (header) => `FROM a:1\nENV SIGNER="${onOneLine(header)}"\n`],
  [
    "over continued lines",
    (header) => `FROM a:1\nENV SIGNER="${pem(header, KEY_LINES, "\\n\\\n")}"\n`,
  ],
];

const COMPOSE_FILES: [string, (header: string) => string][] = [
  [
    "a block scalar",
    (header) =>
      `services:\n  web:\n    environment:\n      SIGNER: |\n        ${pem(header, KEY_LINES, "\n        ")}\n`,
  ],
  [
    "a quoted scalar",
    (header) =>
      `services:\n  web:\n    environment:\n      SIGNER: ${JSON.stringify(pem(header, KEY_LINES, "\n"))}\n`,
  ],
  [
    "a list",
    (header) =>
      `services:\n  web:\n    environment:\n      - "SIGNER=${onOneLine(header)}"\n`,
  ],
];

const expectHidden = (shown: string): void => {
  for (const line of KEY_LINES) {
    expect(shown).not.toContain(line);
  }
};

describe.each(HEADERS)("a PEM %s", (header) => {
  test.each(DOCKERFILES)("in a Dockerfile %s is a secret", (_, write) => {
    const text = write(header);

    expect(checkDockerfile(text)).toBe(1);
    expectHidden(redactSecretLines(text.split("\n")).join("\n"));
  });

  test.each(COMPOSE_FILES)(
    "in %s of a Compose file is a secret",
    (_, write) => {
      const text = write(header);

      expect(checkCompose(text)).toBe(1);
      expectHidden(redactComposeLines(text.split("\n")).join("\n"));
    }
  );
});

test.each([
  onOneLine("CERTIFICATE"),
  onOneLine("PUBLIC KEY"),
  pem("PRIVATE KEY", ["..."], String.raw`\n`),
  pem("PRIVATE KEY", ["$KEY_TEXT"], String.raw`\n`),
  "-----BEGIN PRIVATE KEY-----",
])("%s is no secret", (value) => {
  expect(checkDockerfile(`FROM a:1\nENV SIGNER="${value}"\n`)).toBe(0);
});

test("200,000 characters of headers are read in linear time", () => {
  const milliseconds = cpuMilliseconds(() => {
    for (const unit of ["-----BEGIN PRIVATE KEY-----", "-----BEGIN A ", "-"]) {
      findPrivateKeys(unit.repeat(200_000 / unit.length));
    }
  });

  expect(milliseconds).toBeLessThan(500);
});
