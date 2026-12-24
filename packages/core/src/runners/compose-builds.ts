import nodePath from "node:path";

import { ParseError } from "../errors";
import {
  buildArguments,
  frontendArgument,
  settledText,
} from "../parsers/compose-build";
import { composeField } from "../parsers/compose-value";
import { parseFromArgs } from "../parsers/image-ref";
import type { InlineDockerfile } from "../parsers/inline-dockerfile";
import {
  inlineLineShift,
  inlineTextOf,
  readInlineDockerfile,
} from "../parsers/inline-dockerfile";
import type { ComposeUnit } from "../rules/compose-services";
import { startedContainers } from "../rules/compose-services";
import { readServiceUser } from "../rules/compose-user";
import { allDockerfileRules } from "../rules/index";
import { looksSecret, redactSecrets } from "../rules/redact-secrets";
import { noRootUser } from "../rules/security";
import type {
  ComposeLocator,
  ComposeText,
  ComposeValue,
  Diagnostic,
  DockerfileBuild,
  DockerfileInstruction,
} from "../types/index";
import type { RuleSettings } from "./dockerfile-runner";
import { checkDockerfile } from "./dockerfile-runner";

const { posix } = nodePath;

// A line no file has. A rule that judges the merged project finds every
// risky value in it, and a file's locator answers this for a value the other
// file of the pair set, so the finding is reported once, by that other file.
export const ELSEWHERE = -1;

/** The project that a Compose file is part of. */
export interface BuildsInput {
  content: ComposeValue;
  locate?: ComposeLocator;
}

export interface BuildSettings extends RuleSettings {
  /** Every file of the scan. Without them, no missing file is reported. */
  projectFiles?: string[];
}

// A message can quote the value of an argument, so a secret counts as unknown.
const readArgument = (
  name: string,
  value: ComposeValue | undefined
): string | null => {
  const text = settledText(value);

  return text === null || looksSecret(name) || redactSecrets(text) !== text
    ? null
    : text;
};

const DECLARED_NAME_RE = /[^\s=]+/gu;

const declaredArguments = (
  instructions: readonly DockerfileInstruction[]
): Set<string> =>
  new Set(
    instructions.flatMap((inst) =>
      inst.instruction === "ARG"
        ? (inst.args.match(DECLARED_NAME_RE) ?? [])
        : []
    )
  );

/**
 * The instructions of a file up to the end of the target stage. BuildKit builds
 * no stage below it, and the image is that of the target. The last stage of a
 * name counts.
 */
const upToTarget = (
  instructions: DockerfileInstruction[],
  target: string | undefined
): DockerfileInstruction[] => {
  if (target === undefined) {
    return instructions;
  }

  const name = target.toLowerCase();

  const from = instructions.findLastIndex(
    ({ args, instruction }) =>
      instruction === "FROM" &&
      parseFromArgs(args).stage?.toLowerCase() === name
  );

  const next = instructions.findIndex(
    ({ instruction }, index) => index > from && instruction === "FROM"
  );

  return from === -1 || next === -1
    ? instructions
    : instructions.slice(0, next);
};

const describeContainer = ({ path }: ComposeUnit): string =>
  `${path[0] === "jobs" ? "job" : "service"} '${path[1]}'`;

// An argument that the Dockerfile does not declare changes nothing.
const readBuild = (
  unit: ComposeUnit,
  declared: ReadonlySet<string>
): DockerfileBuild => {
  const { build } = unit.config;

  return {
    args: new Map(
      [...buildArguments(build)].flatMap(([name, value]) =>
        declared.has(name) ? [[name, readArgument(name, value)] as const] : []
      )
    ),
    service: describeContainer(unit),
    target: settledText(composeField(build, "target")) ?? undefined,
  };
};

// Compose starts the container as the `user` of the service, whatever the image
// says. A user that nobody knows may not be root.
const setsOtherUser = ({ config }: ComposeUnit): boolean =>
  readServiceUser(config)?.isRoot === false;

// Where the image build looks for a `.dockerignore`. Undefined for a context
// that is no directory of the scan.
const inlineDockerfilePath = (
  { config: { build } }: ComposeUnit,
  file: string
): string | undefined => {
  const context = composeField(build, "context") ?? ".";
  const directory = settledText(context);

  return directory === null || /:|^[/~]/u.test(directory)
    ? undefined
    : posix.join(posix.dirname(file), directory, "Dockerfile");
};

// Services can share one text and each pass other arguments. Past this many
// characters no further build of that text is judged, or a small file would
// take time quadratic in its size.
const MAX_JUDGED_LENGTH = 250_000;

// What the builds judged so far say about one text.
interface JudgedText {
  builds: Set<string>;
  found: Set<string>;
  length: number;
}

const newJudgedText = (): JudgedText => ({
  builds: new Set(),
  found: new Set(),
  length: 0,
});

// Whether a build differs from those before it and still fits.
const isNewBuild = (
  judged: JudgedText,
  build: string,
  length: number
): boolean => {
  const isFirst = judged.builds.size === 0;

  if (
    judged.builds.has(build) ||
    (!isFirst && judged.length + length > MAX_JUDGED_LENGTH)
  ) {
    return false;
  }

  judged.builds.add(build);
  judged.length += length;

  return true;
};

const placeOf = ({ line, rule }: Diagnostic): string => `${rule} ${line}`;

// Leaves out what an earlier build of the same text said about the same line.
const withoutFound = (
  diagnostics: readonly Diagnostic[],
  judged: JudgedText
): Diagnostic[] => {
  const fresh = diagnostics.filter((diag) => !judged.found.has(placeOf(diag)));

  for (const diag of fresh) {
    judged.found.add(placeOf(diag));
  }

  return fresh;
};

// Many services can share one long text, so it is read once.
interface SharedText extends InlineDockerfile {
  declared: ReadonlySet<string>;
  /** By where the text is written. A line can hold the texts of many services. */
  judged: Map<string, JudgedText>;
}

const createReader = (
  file: string,
  onWarning?: (message: string) => void
): ((written: string) => SharedText | null) => {
  const read = new Map<string, SharedText | null>();

  const readText = (written: string): SharedText | null => {
    try {
      const dockerfile = readInlineDockerfile(written);

      return {
        ...dockerfile,
        declared: declaredArguments(dockerfile.instructions),
        judged: new Map(),
      };
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }

      onWarning?.(
        `Skipped a dockerfile_inline of ${file}, which cannot be read: ${error.message}`
      );

      return null;
    }
  };

  return (written) => {
    const known = read.get(written);
    const dockerfile = known === undefined ? readText(written) : known;

    read.set(written, dockerfile);

    return dockerfile;
  };
};

const placeDiagnostic = (
  diag: Diagnostic,
  file: string,
  place: ComposeText | undefined,
  shift: number | undefined
): Diagnostic => ({
  ...diag,
  file,
  // A rule about the whole file can point at line 1.
  line: shift === undefined ? place?.line : Math.max(diag.line ?? 0, shift + 1),
});

/**
 * Judges each `dockerfile_inline` of a project with every Dockerfile rule, as
 * the build of its service runs it. A finding points at its line in the Compose
 * file that writes the text.
 */
export const checkInlineDockerfiles = (
  file: string,
  { content, locate }: BuildsInput,
  settings: BuildSettings,
  onWarning?: (message: string) => void
): Diagnostic[] => {
  const readText = createReader(file, onWarning);

  return startedContainers(content).flatMap((unit) => {
    const written =
      unit.path.length === 2 ? inlineTextOf(unit.config) : undefined;

    if (written === undefined) {
      return [];
    }

    const path = [...unit.path, "build", "dockerfile_inline"];
    const place = locate?.textAt?.(path);
    const dockerfile = place?.line === ELSEWHERE ? null : readText(written);

    if (dockerfile === null) {
      return [];
    }

    const { declared, directives, instructions, text } = dockerfile;

    const syntax =
      frontendArgument(unit.config.build) === undefined
        ? directives.syntax
        : undefined;

    const build = readBuild(unit, declared);
    const runsAsOther = setsOtherUser(unit);
    const dockerfilePath = inlineDockerfilePath(unit, file);
    const placeKey = String(place?.line ?? path.join("/"));
    const judged = dockerfile.judged.get(placeKey) ?? newJudgedText();

    const buildKey = JSON.stringify([
      build.target,
      [...build.args],
      runsAsOther,
      dockerfilePath,
      syntax,
    ]);

    dockerfile.judged.set(placeKey, judged);

    if (!isNewBuild(judged, buildKey, text.length)) {
      return [];
    }

    const shift = place && inlineLineShift(text, place);

    // The rules quote the lines of other instructions, so they read the lines
    // of the Compose file.
    const placed = upToTarget(instructions, build.target).map((inst) => ({
      ...inst,
      line: inst.line + (shift ?? 0),
    }));

    const diagnostics = checkDockerfile(
      {
        build,
        directives: {
          ...directives,
          syntax: syntax && { ...syntax, line: syntax.line + (shift ?? 0) },
        },
        file: dockerfilePath ?? file,
        instructions: placed,
        projectFiles:
          dockerfilePath === undefined ? undefined : settings.projectFiles,
      },
      settings,
      runsAsOther
        ? allDockerfileRules.filter((rule) => rule !== noRootUser)
        : allDockerfileRules
    );

    return withoutFound(diagnostics, judged).map((diag) =>
      placeDiagnostic(diag, file, place, shift)
    );
  });
};
