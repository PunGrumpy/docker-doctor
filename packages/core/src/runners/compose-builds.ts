import nodePath from "node:path";

import { ParseError } from "../errors";
import { keyValues } from "../parsers/compose-overlay";
import {
  composeField,
  isComposeMapping,
  isComposeSequence,
} from "../parsers/compose-value";
import { parseFromArgs } from "../parsers/image-ref";
import type { InlineDockerfile } from "../parsers/inline-dockerfile";
import {
  fillDefaults,
  inlineLineShift,
  inlineTextOf,
  readInlineDockerfile,
} from "../parsers/inline-dockerfile";
import type { ComposeUnit } from "../rules/compose-services";
import { startedContainers } from "../rules/compose-services";
import { allDockerfileRules } from "../rules/index";
import { looksSecret, redactSecrets } from "../rules/redact-secrets";
import { isRootUserName, noRootUser } from "../rules/security";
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

// The value of a setting, or null when only the environment knows it.
const settledText = (value: ComposeValue | undefined): string | null => {
  if (
    value === undefined ||
    value === null ||
    isComposeMapping(value) ||
    isComposeSequence(value)
  ) {
    return null;
  }

  let isSettled = true;

  const text = fillDefaults(String(value), () => {
    isSettled = false;

    return "";
  });

  return isSettled ? text : null;
};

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

// The arguments that the Dockerfile declares. The others change nothing.
const readArguments = (
  args: ComposeValue | undefined,
  instructions: readonly DockerfileInstruction[]
): Map<string, string | null> => {
  const passed = new Map(
    isComposeMapping(args) || isComposeSequence(args) ? keyValues(args) : []
  );

  const declared = new Set(
    instructions.flatMap((inst) =>
      inst.instruction === "ARG"
        ? (inst.args.match(DECLARED_NAME_RE) ?? [])
        : []
    )
  );

  return new Map(
    [...declared].flatMap((name) =>
      passed.has(name)
        ? [[name, readArgument(name, passed.get(name))] as const]
        : []
    )
  );
};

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

const readBuild = (
  unit: ComposeUnit,
  instructions: readonly DockerfileInstruction[]
): DockerfileBuild => {
  const { args, target } = isComposeMapping(unit.config.build)
    ? unit.config.build
    : {};

  return {
    args: readArguments(args, instructions),
    service: describeContainer(unit),
    target: settledText(target) ?? undefined,
  };
};

// Compose starts the container as the `user` of the service, whatever the image
// says. A user that nobody knows may not be root.
const setsOtherUser = ({ config: { user } }: ComposeUnit): boolean => {
  if (user === undefined || user === null || user === "") {
    return false;
  }

  const [name = ""] = settledText(user)?.split(":", 1) ?? ["unknown"];

  return !isRootUserName(name);
};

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
const MAX_JUDGED_LENGTH = 1_000_000;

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

const createReader = (
  file: string,
  onWarning?: (message: string) => void
): ((written: string) => InlineDockerfile | null) => {
  const read = new Map<string, InlineDockerfile | null>();

  const readText = (written: string): InlineDockerfile | null => {
    try {
      return readInlineDockerfile(written);
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }

      onWarning?.(
        `Skipped a dockerfile_inline of ${file}, which cannot be read with the values of its .env file: ${error.message}`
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
  const judgedTexts = new Map<string, JudgedText>();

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

    const { directives, instructions, text } = dockerfile;
    const build = readBuild(unit, instructions);
    const runsAsOther = setsOtherUser(unit);
    const dockerfilePath = inlineDockerfilePath(unit, file);
    const textKey = String(place?.line ?? path.join("/"));
    const judged = judgedTexts.get(textKey) ?? newJudgedText();

    const buildKey = JSON.stringify([
      build.target,
      [...build.args],
      runsAsOther,
      dockerfilePath,
    ]);

    judgedTexts.set(textKey, judged);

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

    const { syntax } = directives;

    const diagnostics = checkDockerfile(
      {
        build,
        directives: syntax
          ? {
              ...directives,
              syntax: { ...syntax, line: syntax.line + (shift ?? 0) },
            }
          : directives,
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
