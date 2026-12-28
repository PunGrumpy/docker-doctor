import { stringify } from "yaml";

import {
  createComposeLocator,
  dropRepeats,
  fingerprintDiagnostics,
  readComposeFile,
  runComposeFiles,
} from "../../src/index";
import type { ComposeMapping, FingerprintedDiagnostic } from "../../src/index";
import type { Violation } from "./oracle";
import { COMPOSE_REWRITES, PLAIN } from "./rewrite-compose";
import type { ComposeRewrite } from "./rewrite-compose";
import { rewriteDockerfile } from "./rewrite-dockerfile";
import type { Rewrite } from "./rewrite-dockerfile";
import type { FuzzInput } from "./scan";
import { scan } from "./scan";

const LINE_NUMBER = /\bline \d+/gu;

const shortName = (rule: string): string => rule.replace("docker-doctor/", "");

const readFindings = (input: FuzzInput): FingerprintedDiagnostic[] | null => {
  const outcome = scan(input);

  return outcome.kind === "scan"
    ? [...outcome.scan.findings, ...outcome.scan.suppressed]
    : null;
};

const describeFindings = (
  findings: readonly FingerprintedDiagnostic[],
  { except = [], keeps, only }: Pick<Rewrite, "except" | "keeps" | "only">
): string[] =>
  findings
    .flatMap(({ fingerprint, message, rule: key, severity }) => {
      const rule = shortName(key);

      return except.includes(rule) || only?.includes(rule) === false
        ? []
        : [
            [
              rule,
              severity,
              ...(keeps === "rule"
                ? []
                : [message.replaceAll(LINE_NUMBER, "line")]),
              ...(keeps === "fingerprint" ? [fingerprint] : []),
            ].join(" | "),
          ];
    })
    .toSorted();

const difference = (
  before: readonly string[],
  after: readonly string[]
): string | null => {
  const left = [...after];

  for (const entry of before) {
    const at = left.indexOf(entry);

    if (at === -1) {
      return `lost ${entry}`;
    }

    left.splice(at, 1);
  }

  return left.length > 0 ? `gained ${left[0]}` : null;
};

/** What a spelling that Docker reads as the same changes in the findings. */
export const checkRewrites = (input: FuzzInput): Violation[] => {
  const findings = input.kind === "dockerfile" ? readFindings(input) : null;

  if (findings === null) {
    return [];
  }

  return rewriteDockerfile(input.content).flatMap(([rewrite, content]) => {
    const rewritten = readFindings({ ...input, content });

    const changed =
      rewritten === null
        ? "refused"
        : difference(
            describeFindings(findings, rewrite),
            describeFindings(rewritten, rewrite)
          );

    return changed === null
      ? []
      : [
          {
            detail: `${rewrite.name}: ${changed}\n${content}`,
            signature: `rewrite-${rewrite.name}|${changed.split(" | ", 1)[0]}`,
          },
        ];
  });
};

const FILES = ["compose.yaml", "compose.override.yaml"];

const readProject = (
  texts: readonly string[],
  dotenv?: ReadonlyMap<string, string>
): FingerprintedDiagnostic[] => {
  const sources = texts.map((content, index) => ({
    compose: readComposeFile(content, FILES[index]),
    dotenv,
    file: FILES[index],
    locate: createComposeLocator(content),
  }));

  const contents = Object.fromEntries(
    texts.map((content, index) => [FILES[index], content])
  );

  return dropRepeats(
    fingerprintDiagnostics(
      [...runComposeFiles(sources).values()].flat(),
      contents
    )
  );
};

const describeProject = (
  findings: readonly FingerprintedDiagnostic[],
  { except = [], keeps }: ComposeRewrite
): string[] => {
  const described = findings.flatMap(({ message, rule: key, severity }) => {
    const rule = shortName(key);

    const text =
      keeps === "rule"
        ? (/^(?:Service|Job) '[^']*'/u.exec(message)?.[0] ?? "")
        : message;

    return except.includes(rule) ? [] : [[rule, severity, text].join(" | ")];
  });

  return (keeps === "rules" ? [...new Set(described)] : described).toSorted();
};

export const checkComposeRewrites = (project: ComposeMapping): Violation[] => {
  const before = stringify(project, PLAIN);
  const findings = readProject([before]);

  return COMPOSE_REWRITES.flatMap((rewrite) => {
    const written = rewrite.write(project);

    if (written === null || written === before) {
      return [];
    }

    const texts = Array.isArray(written) ? written : [written];

    const changed = difference(
      describeProject(findings, rewrite),
      describeProject(readProject(texts, rewrite.dotenv), rewrite)
    );

    return changed === null
      ? []
      : [
          {
            detail: `${rewrite.name}: ${changed}\n${texts.join("=====\n")}`,
            signature: `rewrite-${rewrite.name}|${changed.split(" | ", 1)[0]}`,
          },
        ];
  });
};
