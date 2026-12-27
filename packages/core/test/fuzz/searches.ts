import { stringify } from "yaml";

import {
  allRules,
  createComposeLocator,
  dropRepeats,
  fingerprintDiagnostics,
  parseDockerfile,
  parseDockerfileDirectives,
  readComposeFile,
  runComposeFiles,
  runDockerfileRules,
} from "../../src/index";
import type { Diagnostic, FingerprintedDiagnostic } from "../../src/index";
import type { RuleSettings } from "../../src/runners/dockerfile-runner";
import { generateCompose } from "./generate-compose";
import { generateDockerfile } from "./generate-dockerfile";
import { checkInput } from "./oracle";
import type { Violation } from "./oracle";
import type { Random } from "./random";
import { checkComposeRewrites, checkRewrites } from "./relations";
import { scan } from "./scan";
import type { FuzzInput } from "./scan";

/** What one seed breaks. */
export type Search = (random: Random) => Violation[];

const describeFinding = (finding: Diagnostic): string =>
  [
    finding.file,
    finding.line,
    finding.rule,
    finding.severity,
    finding.message,
  ].join(" | ");

const generateInput = (random: Random): FuzzInput =>
  random.chance(0.5)
    ? { content: stringify(generateCompose(random)), kind: "compose" }
    : { content: generateDockerfile(random), kind: "dockerfile" };

const scanWith = (
  { content, kind }: FuzzInput,
  settings: RuleSettings
): FingerprintedDiagnostic[] => {
  const file = kind === "compose" ? "compose.yaml" : "Dockerfile";

  const findings =
    kind === "compose"
      ? [
          ...runComposeFiles(
            [
              {
                compose: readComposeFile(content, file),
                file,
                locate: createComposeLocator(content),
              },
            ],
            settings
          ).values(),
        ].flat()
      : runDockerfileRules(
          parseDockerfile(content),
          file,
          [file],
          settings.rulesConfig,
          settings.categoriesConfig,
          parseDockerfileDirectives(content)
        );

  return dropRepeats(fingerprintDiagnostics(findings, { [file]: content }));
};

const isSame = (
  left: readonly FingerprintedDiagnostic[],
  right: readonly FingerprintedDiagnostic[]
): boolean => JSON.stringify(left) === JSON.stringify(right);

// A rule or a category that is off takes its own findings away and no other.
const turnOff: Search = (random) => {
  const input = generateInput(random);
  const findings = scanWith(input, {});

  const rules = [...new Set(findings.map(({ rule }) => rule))].filter(
    (rule) =>
      !isSame(
        scanWith(input, { rulesConfig: { [rule]: "off" } }),
        findings.filter((finding) => finding.rule !== rule)
      )
  );

  const categories = [
    ...new Set(findings.flatMap(({ category }) => category ?? [])),
  ].filter(
    (category) =>
      !isSame(
        scanWith(input, { categoriesConfig: { [category]: "off" } }),
        findings.filter((finding) => finding.category !== category)
      )
  );

  return [...rules, ...categories].map((name) => ({
    detail: input.content,
    signature: `off|${name}`,
  }));
};

const COMPOSE_NAMES = [
  "compose.yaml",
  "compose.override.yaml",
  "compose.prod.yaml",
  "a/compose.yaml",
  "a/docker-compose.override.yml",
  "b/docker-compose.yml",
];

const DOCKERFILE_NAMES = ["Dockerfile", "a/Dockerfile"];

// Many services can build one Dockerfile. The message names the first of them, and
// `discover` sorts the files, so a scan always names the same one.
const BUILD_NAME =
  /(?<=(?:This is|in) the build of )service '[^']*' of [\w./-]+(?:, whose target is '[^']*')?/u;

type Sources = readonly (readonly [file: string, content: string])[];

/** The findings must not depend on the order in which the files are read. */
export const checkFileOrder = (
  composeFiles: Sources,
  dockerfiles: Sources
): Violation[] => {
  const projectFiles = [...composeFiles, ...dockerfiles].map(([file]) => file);

  const run = (sources: Sources, built: Sources): string =>
    [
      ...runComposeFiles(
        sources.map(([file, content]) => ({
          compose: readComposeFile(content, file),
          file,
          locate: createComposeLocator(content),
        })),
        {
          dockerfiles: new Map(
            built.map(([file, content]) => [
              file,
              {
                directives: parseDockerfileDirectives(content),
                instructions: parseDockerfile(content),
              },
            ])
          ),
          projectFiles,
        }
      ).values(),
    ]
      .flat()
      .map((finding) =>
        describeFinding(finding).replace(BUILD_NAME, "a service")
      )
      .toSorted()
      .join("\n");

  const before = run(composeFiles, dockerfiles);
  const after = run(composeFiles.toReversed(), dockerfiles.toReversed());

  return before === after
    ? []
    : [{ detail: `${before}\n=====\n${after}`, signature: "file-order" }];
};

const reorderFiles: Search = (random) => {
  const composeFiles = COMPOSE_NAMES.flatMap((file) =>
    random.chance(0.4)
      ? []
      : [[file, stringify(generateCompose(random))] as const]
  );

  return checkFileOrder(
    composeFiles,
    DOCKERFILE_NAMES.map((file) => [file, generateDockerfile(random)] as const)
  );
};

// The value of a secret is left out of the fingerprint, so another value gives
// the same one.
const SECRET_RULE = "docker-doctor/no-secrets-in-env";

const FILE_RULES = new Set(
  allRules.filter(({ anchor }) => anchor === "file").map(({ key }) => key)
);

const editLine = (line: string): string | null => {
  const [keyword] = line.split(" ", 1);

  if (keyword === "RUN") {
    return `${line} && echo zz`;
  }

  if (keyword === "FROM") {
    return line.replace("FROM ", "FROM --platform=linux/arm64 ");
  }

  if (/^(?:ARG|ENV|LABEL)$/u.test(keyword)) {
    return line.includes("=") ? `${line} ZZ=1` : null;
  }

  return line.endsWith("]") ? null : `${line}zz`;
};

// A finding on an instruction that changed is another finding to a baseline.
const editInstruction: Search = (random) => {
  const content = generateDockerfile(random);
  const lines = content.split("\n");
  const before = scan({ content, kind: "dockerfile" });

  if (before.kind !== "scan") {
    return [];
  }

  return before.scan.findings.flatMap(({ fingerprint, line, rule }) => {
    const at = (line ?? 0) - 1;
    const edited = editLine(lines[at] ?? "");

    if (edited === null || rule === SECRET_RULE || FILE_RULES.has(rule)) {
      return [];
    }

    const after = scan({
      content: lines.with(at, edited).join("\n"),
      kind: "dockerfile",
    });

    return after.kind === "scan" &&
      after.scan.findings.some(
        (finding) =>
          finding.line === line &&
          finding.rule === rule &&
          finding.fingerprint === fingerprint
      )
      ? [{ detail: `${lines[at]}\n${edited}`, signature: `edit|${rule}` }]
      : [];
  });
};

const PIECES = [
  "\n",
  "\n",
  " ",
  "\t",
  "\0",
  "\r",
  "\\",
  '"',
  "'",
  "[",
  "]",
  "{",
  "}",
  "#",
  "$",
  "=",
  "%",
  "@",
  "`",
  "?",
  "|",
  ">",
  "-",
  "\uFEFF",
  "\u2028",
  "\uD800",
  "  ",
  "- ",
  ": ",
  "&a ",
  "*a",
  "!!",
  "${",
  "<<EOF",
  "EOF",
  "---",
  "...",
  "a",
  "FROM ",
  "RUN ",
  "ENV ",
  "ONBUILD ",
  "services:",
  "image: ",
];

const BYTE_VALUES = 256;
const MAX_PIECES = 300;

// No seed file behind it, so most of it is no Dockerfile and no YAML.
const readAnything: Search = (random) => {
  const count = random.below(MAX_PIECES);

  const content = random.chance(0.3)
    ? Buffer.from(
        Array.from({ length: count }, () => random.below(BYTE_VALUES))
      ).toString("utf-8")
    : Array.from({ length: count }, () => random.pick(PIECES)).join("");

  return (["compose", "dockerfile"] as const).flatMap((kind) =>
    checkInput({ content, kind })
  );
};

export const SEARCHES = {
  anything: readAnything,
  "compose-rewrites": (random) => checkComposeRewrites(generateCompose(random)),
  "dockerfile-rewrites": (random) =>
    checkRewrites({ content: generateDockerfile(random), kind: "dockerfile" }),
  edits: editInstruction,
  "file-order": reorderFiles,
  "turned-off": turnOff,
} satisfies Record<string, Search>;
