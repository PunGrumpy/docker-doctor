import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { COUNTEREXAMPLES, MESSAGE_COUNTEREXAMPLES } from "./counterexamples";
import { runHarness } from "./harness";
import { checkInput, checkLeaks, checkMessages } from "./oracle";
import { scan } from "./scan";
import type { Outcome } from "./scan";
import { quotedTexts, secretChainAt } from "./secret-chains";
import { secretFileAt } from "./secret-lines";
import { secretMessageAt } from "./secret-messages";
import { keepExposedCanaries } from "./secrets";

const SEED = 20_261_225;
const INPUTS = 400;
const SECRET_FILES = 1500;
const SECRET_MESSAGES = 3000;
const SECRET_CHAINS = 2000;
const TIMEOUT_MS = 120_000;
const SHOWN_TEXTS = path.join(import.meta.dirname, "shown-texts.txt");

const crash = (): Outcome => ({
  kind: "crash",
  message: "m",
  name: "RangeError",
  stage: "json",
});

describe("every file keeps the invariants of a scan", () => {
  test.each(COUNTEREXAMPLES)("once %s", (_fault, input) => {
    expect([...checkInput(input), ...checkLeaks(input, "saved")]).toEqual([]);
  });

  test.each(MESSAGE_COUNTEREXAMPLES)("no message prints %s", (_text, input) => {
    expect(checkMessages(input)).toEqual([]);
  });

  test("a crash in the search for secrets is a fault", () => {
    const input = {
      canaries: ["fakevalue1"],
      content: "FROM a",
      kind: "dockerfile",
    } as const;

    expect(checkLeaks(input, "saved", crash)).toEqual([
      {
        detail: "json threw RangeError: m",
        signature: "crash|dockerfile|json|RangeError",
      },
    ]);
  });

  test(
    `${INPUTS} mutants of the seed files`,
    () => {
      const { found, inputs } = runHarness({
        budgetMs: TIMEOUT_MS,
        maxInputs: INPUTS,
        seed: SEED,
      });

      expect(found).toEqual([]);
      expect(inputs).toBe(INPUTS);
    },
    TIMEOUT_MS
  );

  test(
    "no output prints a secret, however its line is written",
    () => {
      const leaks = Array.from({ length: SECRET_FILES }, (_, index) => {
        const { input, spelling } = secretFileAt(SEED, index);

        return checkLeaks(input, spelling);
      }).flat();

      expect(leaks).toEqual([]);
    },
    TIMEOUT_MS
  );

  test(
    "no message prints a password in two parts or repeats a hidden one",
    () => {
      const faults = Array.from({ length: SECRET_MESSAGES }, (_, index) =>
        checkMessages(secretMessageAt(SEED, index))
      ).flat();

      expect(faults).toEqual([]);
    },
    TIMEOUT_MS
  );

  test(
    "no message prints a value that came from the name of a secret",
    () => {
      const faults = Array.from({ length: SECRET_CHAINS }, (_, index) =>
        checkMessages(secretChainAt(SEED, index))
      ).flat();

      expect(faults).toEqual([]);
    },
    TIMEOUT_MS
  );

  // `shown-texts.txt` has what the messages of commit 59f92bf4 quote, before they hid
  // such a value, with a line for each file. A later scan may hide more and never less.
  test("a message quotes no more than it did", async () => {
    const recorded = await readFile(SHOWN_TEXTS, "utf-8");
    const lines = recorded.split("\n").slice(0, -1);

    const shown = lines.flatMap((line, index) => {
      const before = line.match(/'[^']*'/gu) ?? [];
      const { word, ...input } = secretChainAt(SEED, index);
      const outcome = scan(input);

      const messages =
        outcome.kind === "scan"
          ? outcome.scan.findings.map(({ message }) => message)
          : [];

      const now = quotedTexts(messages, word);

      return now.length === before.length &&
        now.every((text, at) => text === "'***'" || text === before[at])
        ? []
        : [{ before, index, now }];
    });

    expect(lines).toHaveLength(300);
    expect(shown).toEqual([]);
  });

  // `chpasswdd` is no program that takes a password, so the scan may print what
  // it reads.
  test.each([
    ["chpasswd", true],
    ["chpasswdd", false],
  ])("a value piped to %s is a secret: %p", (program, isSecret) => {
    const { canaries } = keepExposedCanaries({
      canaries: ["fakevalue1"],
      content: `FROM a\nRUN echo "root:fakevalue1" | ${program}\n`,
      kind: "dockerfile",
    });

    expect(canaries !== undefined).toBe(isSecret);
  });

  // The scan drops a comment line behind a continuation, and may quote it. A
  // Dockerfile has no spelling of YAML.
  test.each([
    ["ENV API_TOKEN=fakevalue1", true],
    ["ENV API_TOKEN \\\n# note\n\u2028\nfakevalue1", true],
    ["\\\n#fakevalue1\nRUN", false],
    ["\\\n#docker-doctor-ignore-file fakevalue1\n", false],
    ["ADD .\\\n\u2028\nENV API_TOKEN fakevalue1", false],
    ["ENV {API_TOKEN: fakevalue1", false],
  ])("the search knows whether %j holds a secret", (content, isSecret) => {
    const { canaries } = keepExposedCanaries({
      canaries: ["fakevalue1"],
      content,
      kind: "dockerfile",
    });

    expect(canaries !== undefined).toBe(isSecret);
  });

  test.each([
    ["services: {a: {environment: {API_TOKEN: fakevalue1}}}", true],
    [
      'services: {"a": {labels: {}, "environment": {A: 1, API_TOKEN: fakevalue1}}}',
      true,
    ],
    ['services: {a: {"{API_TOKEN: fakevalue1"}}', false],
    ['services: {a: {" {API_TOKEN: fakevalue1"}}', false],
    ["services: {a: {'b, API_TOKEN: fakevalue1'}}", false],
    ["services: {a: {NOTE: pr'od, API_TOKEN: fakevalue1}}", true],
    ["services: {a: {NOTE: pr''od, API_TOKEN: fakevalue1}}", true],
    ['services: {a: {NOTE: 5" x, API_TOKEN: fakevalue1}}', true],
    ["services: {a: {NOTE: pr'od, B: 'c, API_TOKEN: fakevalue1'}}", false],
    ["services: {a: ['it''s, API_TOKEN: fakevalue1']}", false],
    ['services: {"a":"b, API_TOKEN: fakevalue1"}', false],
    ['services: {a: !!str "b, API_TOKEN: fakevalue1"}', false],
    ['- "b, API_TOKEN: fakevalue1"', false],
  ])(
    "the search knows whether the Compose file %j holds a secret",
    (content, isSecret) => {
      const { canaries } = keepExposedCanaries({
        canaries: ["fakevalue1"],
        content,
        kind: "compose",
      });

      expect(canaries !== undefined).toBe(isSecret);
    }
  );

  test("the search finds a fault and shrinks its input", () => {
    const { found } = runHarness({
      budgetMs: TIMEOUT_MS,
      inspect: ({ content }) =>
        /^USER .*\n(?:.*\n)*RUN /mu.test(content)
          ? [{ detail: "a RUN behind a USER", signature: "planted" }]
          : [],
      maxInputs: 200,
      seed: SEED,
    });

    expect(found.map(({ input }) => input.content)).toEqual(["USER \nRUN "]);
  });
});
