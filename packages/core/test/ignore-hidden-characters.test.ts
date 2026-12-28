import { describe, expect, test } from "bun:test";

import { readDockerfileIgnores } from "../src/parsers/dockerfile-ignores";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecrets } from "../src/rules/redact-secrets";
import { applyIgnores } from "../src/runners/apply-ignores";
import type { Diagnostic } from "../src/types/index";
import { createRandom } from "./random";

const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";

const FINDING: Diagnostic = {
  file: "Dockerfile",
  help: "",
  line: 3,
  message: "",
  rule: "docker-doctor/no-root-user",
  severity: "warning",
};

// What the report says about one ignore comment above the line of a finding.
const report = (comment: string) => {
  const content = `FROM alpine:3.20\n# docker-doctor-ignore ${comment}\nRUN ls\n`;
  const ignores = readDockerfileIgnores(content, parseDockerfile(content));

  const { suppressed, warnings } = applyIgnores(
    [FINDING],
    new Map([[FINDING.file, ignores]])
  );

  return {
    reasons: suppressed.map(({ reason }) => reason),
    warnings: warnings.map(({ message }) => message),
  };
};

// A zero-width space, a word joiner, a soft hyphen, a bell and a tag character.
const HIDDEN = ["\u200B", "\u2060", "\u00AD", "\u0007", "\u{E0041}"];

const withoutHidden = (text: string): string => {
  let plain = text;

  for (const character of HIDDEN) {
    plain = plain.replaceAll(character, "");
  }

  return plain;
};

const createPicker = (seed: number) => {
  const random = createRandom(seed);
  const below = (limit: number): number => Math.floor(random() * limit);

  const pick = (items: readonly string[]): string =>
    items[below(items.length)] ?? "";

  // The text with a hidden character somewhere in it, or in front of it.
  const hide = (text: string): string => {
    const at = below(text.length);

    return text.slice(0, at) + pick(HIDDEN) + text.slice(at);
  };

  return { below, hide, pick };
};

const SEEDS = [1, 2, 3, 4];
const COMMENTS = 400;

describe("a rule name with a hidden character", () => {
  test.each([
    ["no-root-\u200Buser", 'rule "no-root-user"'],
    ["no-root-user, no-root-\u200Buser, x", 'rules "no-root-user", "x"'],
    ["no-root-user, \u200B", 'rule ""'],
  ])("is unknown, and the warning names it: %j", (names, shown) => {
    expect(report(names).warnings).toEqual([
      `unknown ${shown} in an ignore comment`,
    ]);
  });

  const KNOWN = ["no-root-user", "docker-doctor/pin-image-version"];
  const UNKNOWN = ["nope", "no-root", "user", "\u200B", "\u2060\u00AD"];

  test.each(SEEDS)("is one entry of the warning, seed %i", (seed) => {
    const { below, hide, pick } = createPicker(seed);

    for (let comment = 0; comment < COMMENTS; comment += 1) {
      const names = Array.from({ length: 1 + below(5) }, () =>
        pick([pick(KNOWN), hide(pick(KNOWN)), pick(UNKNOWN)])
      );

      const text = names.reduce(
        (list, name) => list + pick([" ", ",", ", ", "\t", "\u2028"]) + name
      );

      const unknown = names
        .filter((name) => !KNOWN.includes(name))
        .map((name) => `"${withoutHidden(name)}"`);

      const noun = unknown.length === 1 ? "rule" : "rules";

      expect(report(text).warnings).toEqual(
        unknown.length === 0
          ? []
          : [`unknown ${noun} ${unknown.join(", ")} in an ignore comment`]
      );
    }
  });
});

// A value that the mask hides in one of the readings of a text.
const isSecret = (value: string, readings: readonly string[]): boolean =>
  readings
    .flatMap((text) => [text, withoutHidden(text)])
    .some((text) => !withoutHidden(redactSecrets(text)).includes(value));

describe("a secret beside a hidden character in an ignore comment", () => {
  test.each([
    [
      "splits its flag",
      `run --pass\u200Bword\t${FAKE_VALUE}`,
      "run --pass\u200Bword\t***",
    ],
    [
      "parts its flag from a word",
      `x\u200B--password ${FAKE_VALUE}`,
      "x\u200B--password ***",
    ],
    [
      "stands in front of two of them",
      `x\u200B--password ${FAKE_VALUE} API_TOKEN=${FAKE_VALUE}`,
      "***",
    ],
  ])(
    "is masked in the reason when the character %s",
    (_name, reason, shown) => {
      expect(report(`no-root-user -- ${reason}`).reasons).toEqual([shown]);
    }
  );

  const OPENINGS = [
    "--password ",
    "--password=",
    "--password,",
    "API_TOKEN=",
    "curl -u me:",
    "https://me:",
    "echo ",
  ];

  const createText = (seed: number) => {
    const { below, hide, pick } = createPicker(seed);

    const values = Array.from(
      { length: 1 + below(4) },
      (_value, index) => `Fk${index}${below(1_000_000)}Zq`
    );

    const text = values.map((value) => {
      const opening = pick(OPENINGS);

      return pick(["", "", "x"]) + pick([opening, hide(opening)]) + value;
    });

    return { text: text.join(pick([" ", ",", ", "])), values };
  };

  test.each(SEEDS)("shows in no reason and no warning, seed %i", (seed) => {
    const shown: string[] = [];

    for (let comment = 0; comment < COMMENTS; comment += 1) {
      const { text, values } = createText(seed * COMMENTS + comment);
      const reason = report(`no-root-user -- ${text}`).reasons.join("");
      const warning = report(text).warnings.join("");
      const spaced = text.replaceAll(",", " ");

      for (const value of values) {
        if (
          (reason.includes(value) && isSecret(value, [text])) ||
          (warning.includes(value) && isSecret(value, [text, spaced]))
        ) {
          shown.push(text);
        }
      }
    }

    expect(shown).toEqual([]);
  });
});
