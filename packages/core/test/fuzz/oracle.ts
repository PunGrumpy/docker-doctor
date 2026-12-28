import { parseAllDocuments } from "yaml";

import {
  calculateScore,
  findRule,
  redactComposeLines,
  redactSecretLines,
} from "../../src/index";
import type { FingerprintedDiagnostic } from "../../src/index";
import { identityOf } from "../../src/rules/finding-identity";
import { respellings } from "./respell";
import type { FuzzInput, InputKind, Outcome, Scan } from "./scan";
import { scan } from "./scan";

export interface Violation {
  /** Names the fault, not the input. Two inputs with one fault share it. */
  signature: string;
  detail: string;
}

/** The processor time that no input below 64 KB may pass. */
export const SLOW_MS = 1000;

// The docs give these two a fixed place: line 1, whatever it holds.
const FIRST_LINE_RULES = new Set([
  "docker-doctor/require-healthcheck",
  "docker-doctor/use-dockerignore",
]);

const BOM = "\uFEFF";
const LINE_BREAK = /\r?\n/u;

const ruleName = (rule: string): string => rule.replace("docker-doctor/", "");

type Shift = (line: number) => number;

const verdictOf = (
  findings: readonly FingerprintedDiagnostic[],
  shift: Shift = (line) => line
): string[] =>
  findings.map(({ fingerprint, line, rule, severity }) => {
    const place =
      line === undefined || FIRST_LINE_RULES.has(rule) ? line : shift(line);

    return [ruleName(rule), place ?? "none", severity, fingerprint].join(":");
  });

const verdict = (outcome: Outcome): string[] =>
  outcome.kind === "scan"
    ? verdictOf(outcome.scan.findings)
    : [`${outcome.kind}:0`];

interface Difference {
  rule: string;
  text: string;
}

/** The first finding that one list has and the other has not. */
const firstDifference = (
  before: readonly string[],
  after: readonly string[]
): Difference | null => {
  const counts = new Map<string, number>();

  for (const entry of before) {
    counts.set(entry, (counts.get(entry) ?? 0) + 1);
  }

  for (const entry of after) {
    counts.set(entry, (counts.get(entry) ?? 0) - 1);
  }

  for (const [entry, count] of counts) {
    if (count !== 0) {
      return {
        rule: entry.split(":", 1).join(""),
        text: `${count > 0 ? "lost" : "gained"} ${entry}`,
      };
    }
  }

  return null;
};

const checkLine = (
  { line, message, rule }: FingerprintedDiagnostic,
  lines: readonly string[]
): Violation | null => {
  const name = ruleName(rule);

  if (line === undefined) {
    return {
      detail: `${name} names no line: ${message}`,
      signature: `line-missing|${name}`,
    };
  }

  const text = lines[line - 1];

  if (text === undefined) {
    return {
      detail: `${name} points at line ${line} of ${lines.length}`,
      signature: `line-outside|${name}`,
    };
  }

  const isFixed = FIRST_LINE_RULES.has(rule) && line === 1;

  return text.trim() === "" && !isFixed
    ? {
        detail: `${name} points at the blank line ${line}`,
        signature: `line-blank|${name}`,
      }
    : null;
};

// A Dockerfile has one finding of a rule about the file as a whole. A Compose
// file can hold several Dockerfiles.
const isAboutFile = (kind: InputKind, rule: string): boolean =>
  kind === "dockerfile" && findRule(rule)?.anchor === "file";

const checkFindings = (
  { content, kind }: FuzzInput,
  { findings }: Scan
): Violation[] => {
  const lines = content.replace(BOM, "").split(LINE_BREAK);
  const seen = new Set<string>();
  const violations: Violation[] = [];

  for (const finding of findings) {
    const { line, message, rule } = finding;

    // Two texts that are hidden read the same, and they can be two findings.
    const key = isAboutFile(kind, rule)
      ? rule
      : JSON.stringify([rule, line, identityOf(finding)]);

    const wrongLine = checkLine(finding, lines);

    if (wrongLine !== null) {
      violations.push(wrongLine);
    }

    if (seen.has(key)) {
      violations.push({
        detail: `line ${line} is reported twice: ${message}`,
        signature: `duplicate|${ruleName(rule)}`,
      });
    }

    seen.add(key);
  }

  const fingerprints = new Set(findings.map((d) => d.fingerprint));

  if (fingerprints.size !== findings.length) {
    violations.push({
      detail: `${findings.length} findings share ${fingerprints.size} fingerprints`,
      signature: "fingerprint-collision",
    });
  }

  return violations;
};

const checkScore = ({ analyzed, findings }: Scan): Violation[] => {
  if (!analyzed) {
    return [];
  }

  let previous = 100;

  for (let count = 0; count <= findings.length; count += 1) {
    const { score } = calculateScore(findings.slice(0, count), 1);

    if (score === null || score < 0 || score > previous) {
      return [
        {
          detail: `${count} findings score ${score}, one less ${previous}`,
          signature: "score",
        },
      ];
    }

    previous = score;
  }

  return [];
};

const checkSpellings = (input: FuzzInput, outcome: Outcome): Violation[] =>
  respellings(input).flatMap(([name, content]) => {
    const difference = firstDifference(
      verdict(outcome),
      verdict(scan({ ...input, content }))
    );

    return difference === null
      ? []
      : [
          {
            detail: `${name}: ${difference.text}`,
            signature: `spelling-${name}|${input.kind}|${difference.rule}`,
          },
        ];
  });

const MAX_IGNORES = 3;

const yamlValues = (content: string): string => {
  try {
    return [...parseAllDocuments(content, { logLevel: "silent" })]
      .map((document) => JSON.stringify(document))
      .join("\n");
  } catch (error: unknown) {
    return String(error);
  }
};

// In front of a parser directive a comment takes the directive's effect away,
// and in front of a byte order mark it leaves the mark in the text.
const takesComment = (text = BOM): boolean =>
  !text.startsWith(BOM) && !/^(?:#|\/\/)/u.test(text.trimStart());

interface Target {
  line: number;
  rule: string;
}

const sampleTargets = (
  lines: readonly string[],
  findings: readonly FingerprintedDiagnostic[]
): Target[] => {
  const targets = new Map<string, Target>();

  for (const { line, rule } of findings) {
    if (
      line !== undefined &&
      !FIRST_LINE_RULES.has(rule) &&
      takesComment(lines[line - 1])
    ) {
      targets.set(`${rule}:${line}`, { line, rule });
    }
  }

  const step = Math.max(1, Math.floor(targets.size / MAX_IGNORES));

  return [...targets.values()]
    .filter((_target, index) => index % step === 0)
    .slice(0, MAX_IGNORES);
};

const indentOf = (text: string): string =>
  text.slice(0, text.length - text.replace(/^ +/u, "").length);

// A comment above a finding moves each line from there on by one. With an
// ignore it also silences the rule on that line, and nothing else.
const checkComments = (input: FuzzInput, { findings }: Scan): Violation[] => {
  const lines = input.content.split("\n");

  const checkComment = (
    { line, rule }: Target,
    isIgnore: boolean
  ): Violation[] => {
    const comment = isIgnore
      ? `# docker-doctor-ignore ${ruleName(rule)} -- reason`
      : "# a note";

    const content = lines
      .toSpliced(line - 1, 0, indentOf(lines[line - 1] ?? "") + comment)
      .join("\n");

    // Inside a value that takes several lines, a `#` is text.
    if (
      input.kind === "compose" &&
      yamlValues(input.content) !== yamlValues(content)
    ) {
      return [];
    }

    const kept = isIgnore
      ? findings.filter((d) => d.rule !== rule || d.line !== line)
      : findings;

    const difference = firstDifference(
      verdictOf(kept, (place) => (place >= line ? place + 1 : place)),
      verdict(scan({ ...input, content }))
    );

    return difference === null
      ? []
      : [
          {
            detail: `"${comment}" above line ${line}: ${difference.text}`,
            signature: `${isIgnore ? "ignore" : "comment"}|${input.kind}|${difference.rule}`,
          },
        ];
  };

  return sampleTargets(lines, findings).flatMap((target) => [
    ...checkComment(target, false),
    ...checkComment(target, true),
  ]);
};

// What --json, the warnings, the error output and the --verbose code frame
// print. The frame shows a finding's line and the lines beside it.
const printedBy = (
  { content, kind }: FuzzInput,
  outcome: Outcome
): [reporter: string, text: string][] => {
  if (outcome.kind === "crash") {
    return [];
  }

  if (outcome.kind === "refused") {
    return [["error", outcome.message]];
  }

  const { findings, json, warnings } = outcome.scan;
  const redact = kind === "compose" ? redactComposeLines : redactSecretLines;
  const lines = redact(content.split(LINE_BREAK));

  const frames = findings.flatMap(({ line = 0 }) =>
    lines.slice(Math.max(0, line - 2), line + 1)
  );

  return [
    ["json", json],
    ["warning", warnings.join("\n")],
    ["frame", frames.join("\n")],
  ];
};

const checkSecrets = (input: FuzzInput, outcome: Outcome): Violation[] =>
  printedBy(input, outcome).flatMap(([reporter, text]) =>
    (input.canaries ?? [])
      .filter((canary) => text.includes(canary))
      .map((canary) => ({
        detail: `the ${reporter} output prints ${canary}`,
        signature: `secret|${input.kind}|${reporter}`,
      }))
  );

type Crash = Extract<Outcome, { kind: "crash" }>;

const describeCrash = (
  { kind }: FuzzInput,
  { message, name, stage }: Crash
): Violation => ({
  detail: `${stage} threw ${name}: ${message}`,
  signature: `crash|${kind}|${stage}|${name}`,
});

/**
 * The outputs that print a planted secret. A finding can stand anywhere, so every
 * line of the file counts as one of a code frame.
 */
export const checkLeaks = (
  input: FuzzInput,
  spelling: string,
  read: typeof scan = scan
): Violation[] => {
  const { canaries = [], content, kind } = input;
  const outcome = read(input);

  // Nothing is printed then, which is no proof that nothing leaks.
  if (outcome.kind === "crash") {
    return [describeCrash(input, outcome)];
  }

  const redact = kind === "compose" ? redactComposeLines : redactSecretLines;
  const lines = redact(content.split(LINE_BREAK)).join("\n");

  // A file that the parser refuses has no finding, so it has no code frame.
  const inFile =
    outcome.kind === "scan" && canaries.some((canary) => lines.includes(canary))
      ? [{ detail: lines, signature: `secret|${kind}|file` }]
      : [];

  return [...checkSecrets(input, outcome), ...inFile].map(
    ({ detail, signature }) => ({
      detail,
      signature: `${signature}|${spelling}`,
    })
  );
};

/**
 * The outputs that leave the machine or that a program reads, and that print a planted
 * secret, and the findings that the report lists twice. The code frame is for the
 * person who has the file.
 */
export const checkMessages = (input: FuzzInput): Violation[] => {
  const outcome = scan(input);

  if (outcome.kind === "crash") {
    return [describeCrash(input, outcome)];
  }

  const shown = checkSecrets(input, outcome).filter(
    ({ signature }) => !signature.endsWith("|frame")
  );

  return outcome.kind === "scan"
    ? [...checkFindings(input, outcome.scan), ...shown]
    : shown;
};

const checkDeterminism = (input: FuzzInput, { json }: Scan): Violation[] => {
  const again = scan(input);

  return again.kind === "scan" && again.scan.json === json
    ? []
    : [
        {
          detail: "two scans of one input differ",
          signature: `determinism|${input.kind}`,
        },
      ];
};

const checkScan = (input: FuzzInput, result: Scan): Violation[] => [
  ...checkDeterminism(input, result),
  ...checkFindings(input, result),
  ...checkScore(result),
  ...checkComments(input, result),
];

/** Every invariant the input breaks. An empty list is a pass. */
export const checkInput = (input: FuzzInput): Violation[] => {
  const start = process.cpuUsage();
  const outcome = scan(input);
  const { system, user } = process.cpuUsage(start);
  const tookMs = (system + user) / 1000;

  // The other checks scan again, so on a slow input they only add to the time.
  if (tookMs > SLOW_MS) {
    return [
      {
        detail: `${input.content.length} characters took ${Math.round(tookMs)} ms`,
        signature: `slow|${input.kind}`,
      },
    ];
  }

  if (outcome.kind === "crash") {
    return [describeCrash(input, outcome)];
  }

  const violations = [
    ...(outcome.kind === "scan" ? checkScan(input, outcome.scan) : []),
    ...checkSpellings(input, outcome),
    ...checkSecrets(input, outcome),
  ];

  // One report for each fault, however often the input shows it.
  return [...new Map(violations.map((v) => [v.signature, v])).values()];
};
