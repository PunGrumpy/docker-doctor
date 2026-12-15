import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { pinServiceImage } from "../src/rules/compose";
import {
  applyFoldsAndDefaults,
  resolveInterpolationDefaults,
} from "../src/rules/compose-mounts";
import { publishedOnAllInterfaces } from "../src/rules/compose-ports";
import {
  noBroadBindMount,
  noPlaintextSecrets,
} from "../src/rules/compose-security";
import { redactSecrets } from "../src/rules/redact-secrets";
import { isLiteralSecretValue } from "../src/rules/secret-keywords";
import { noSecretsInEnv } from "../src/rules/security";

const composeSecrets = (value: string) =>
  noPlaintextSecrets.check(
    parseCompose(
      `services:\n  db:\n    environment:\n      DB_PASSWORD: "${value}"\n`,
      "compose.yml"
    ),
    "compose.yml"
  );

const envSecrets = (value: string) =>
  noSecretsInEnv.check(
    parseDockerfile(`FROM alpine:3.21\nENV DB_PASSWORD=${value}\n`),
    "Dockerfile"
  );

describe("a nested interpolation default under a secret key", () => {
  test.each([
    `\${A:-\${B:-FAKEpassword}}`,
    `\${A-\${B:-\${C:-FAKEpassword}}}`,
    `\${A:-FAKE\${B:-password}}`,
  ])("%s is reported and masked", (value) => {
    expect(composeSecrets(value)).toHaveLength(1);
    expect(envSecrets(value)).toHaveLength(1);
    expect(redactSecrets(`DB_PASSWORD=${value}`)).toBe("DB_PASSWORD=***");
  });

  test.each([
    `\${A:-\${B}}`,
    `\${A:-\${B:-}}`,
    `\${A:-$B}`,
    `\${A:-\${B:-$C}}`,
    `\${A:-\${B:?set it}}`,
    `\${A:-\${B+other-word}}`,
    `\${A:-app}:\${B:-\${C}}`,
  ])("%s holds no literal secret", (value) => {
    expect(isLiteralSecretValue(value)).toBe(false);
    expect(composeSecrets(value)).toHaveLength(0);
  });
});

describe("a nested interpolation default in a Compose service", () => {
  test("pin-service-image judges the image the innermost default gives", () => {
    const image = `redis:\${A:-\${B:-latest}}`;

    const diagnostics = pinServiceImage.check(
      parseCompose(`services:\n  db:\n    image: "${image}"\n`, "compose.yml"),
      "compose.yml"
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("resolves to 'redis:latest'");
  });

  test("no-broad-bind-mount judges the source the innermost default gives", () => {
    const volume = `\${D:-\${E:-/etc}}:/x`;

    const diagnostics = noBroadBindMount.check(
      parseCompose(
        `services:\n  db:\n    volumes:\n      - "${volume}"\n`,
        "compose.yml"
      ),
      "compose.yml"
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("/etc");
  });

  test("four nested defaults give the innermost one", () => {
    expect(
      resolveInterpolationDefaults(`\${A:-\${B:-\${C:-\${D:-/etc}}}}`)
    ).toBe("/etc");
  });

  test("a nested wildcard address is published on every interface", () => {
    expect(publishedOnAllInterfaces(`\${B:-\${C:-0.0.0.0}}:1:1`)).toBe(true);
    expect(publishedOnAllInterfaces(`\${B:-\${C:-127.0.0.1}}:1:1`)).toBe(false);
  });

  test("an alternative value is not read as a default", () => {
    expect(applyFoldsAndDefaults(`\${A+other-word}`)).toBe(`\${A+other-word}`);
  });
});

// A value from a scanned file can be built to make a pattern rescan to its end
// from every start, so 200,000 characters must stay fast.
const ADVERSARIAL_LENGTH = 200_000;
const TIME_LIMIT_MS = 50;
const OPEN_DEFAULT = "${A:-";
const NESTING = Math.floor(ADVERSARIAL_LENGTH / (OPEN_DEFAULT.length + 1));

const longValues = [
  {
    name: "unclosed defaults",
    text: OPEN_DEFAULT.repeat(ADVERSARIAL_LENGTH / OPEN_DEFAULT.length),
  },
  {
    name: "closed nested defaults",
    text: `${OPEN_DEFAULT.repeat(NESTING)}${"}".repeat(NESTING)}`,
  },
  {
    name: "adjacent nested defaults",
    text: `\${A:-\${B:-c}}`.repeat(ADVERSARIAL_LENGTH / 13),
  },
];

const readers = [
  { name: "applyFoldsAndDefaults", read: applyFoldsAndDefaults },
  { name: "resolveInterpolationDefaults", read: resolveInterpolationDefaults },
  { name: "isLiteralSecretValue", read: isLiteralSecretValue },
];

describe.each(readers)("$name on a long value", ({ read }) => {
  test.each(longValues)(
    "finishes 200,000 characters of $name within 50 ms",
    ({ text }) => {
      const start = performance.now();
      read(text);
      expect(performance.now() - start).toBeLessThan(TIME_LIMIT_MS);
    }
  );
});
