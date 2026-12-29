import nodePath from "node:path";

import { ParseError } from "../errors";
import {
  additionalContexts,
  buildArguments,
  contextImage,
  frontendArgument,
  settledText,
} from "../parsers/compose-build";
import {
  composeField,
  isComposeMapping,
  isComposeString,
} from "../parsers/compose-value";
import { parseFromArgs } from "../parsers/image-ref";
import type { InlineDockerfile } from "../parsers/inline-dockerfile";
import {
  inlineLineShift,
  inlineTextOf,
  readInlineDockerfile,
} from "../parsers/inline-dockerfile";
import { joinPaths } from "../parsers/posix-path";
import { requireHealthcheck } from "../rules/best-practices";
import { builtImageTest, oneShotTest, readHealthcheck } from "../rules/compose";
import type { ComposeUnit } from "../rules/compose-services";
import { startedContainers } from "../rules/compose-services";
import { readServiceUser } from "../rules/compose-user";
import {
  copyFinding,
  identityOf,
  withIdentity,
  withoutMarks,
} from "../rules/finding-identity";
import { allDockerfileRules, findRule } from "../rules/index";
import { quoteText } from "../rules/quote-text";
import { looksSecret, REDACTED } from "../rules/redact-secrets";
import { isCredential } from "../rules/secret-keywords";
import { noAddRemote, noRootUser, pinImageVersion } from "../rules/security";
import type {
  ComposeLocator,
  ComposeText,
  ComposeValue,
  Diagnostic,
  DockerfileBuild,
  DockerfileDirectives,
  DockerfileInstruction,
  DockerfileRule,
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

/** A project as Compose merges it, and the file that answers for it. */
export interface BuildProject {
  content: ComposeValue;
  file: string;
}

/** A Dockerfile as the scan read it. */
export interface ScannedDockerfile {
  directives?: DockerfileDirectives;
  instructions: DockerfileInstruction[];
}

export interface BuildSettings extends RuleSettings {
  /** Every file of the scan. Without them, no missing file is reported. */
  projectFiles?: string[];
  /** The Dockerfiles of the scan by path, for the services that build them. */
  dockerfiles?: ReadonlyMap<string, ScannedDockerfile>;
}

// A message can quote the value of an argument, so a secret counts as unknown.
const readArgument = (
  name: string,
  value: ComposeValue | undefined
): string | null => {
  const text = settledText(value);

  return text === null || looksSecret(name) || isCredential(text) ? null : text;
};

const maskDefault = (name: string, word: string): string =>
  word !== "" && looksSecret(name) ? REDACTED : word;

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

// The image of the project has no user that this file shows.
const readContext = (
  value: ComposeValue | undefined,
  isBuiltImage: (image: string) => boolean
): string | null => {
  const image = contextImage(settledText(value) ?? "") ?? null;

  return image !== null && isBuiltImage(image) ? null : image;
};

const describeContainer = ({ path }: ComposeUnit): string =>
  `${path[0] === "jobs" ? "job" : "service"} ${quoteText(String(path[1]))}`;

// An argument that the Dockerfile does not declare changes nothing. One that
// names an image of the same project counts as unknown, because that image has
// no tag to pin, and its own Dockerfile says which user it has.
const readBuild = (
  unit: ComposeUnit,
  declared: ReadonlySet<string>,
  isBuiltImage: (image: string) => boolean
): DockerfileBuild => {
  const { build } = unit.config;
  const passed = buildArguments(build);

  const args = new Map(
    [...passed].flatMap(([name, value]) => {
      const text = readArgument(name, value);
      const known = text !== null && isBuiltImage(text) ? null : text;

      return declared.has(name) ? [[name, known] as const] : [];
    })
  );

  return {
    args,
    contexts: new Map(
      [...additionalContexts(build)].map(
        ([name, value]) => [name, readContext(value, isBuiltImage)] as const
      )
    ),
    maskedArgs: new Map(
      [...args].map(([name, value]) => [
        name,
        value === null ? null : settledText(passed.get(name), maskDefault),
      ])
    ),
    service: describeContainer(unit),
    target: settledText(composeField(build, "target")) ?? undefined,
  };
};

// Compose starts the container as the `user` of the service, whatever the image
// says. A user that nobody knows may not be root.
const setsOtherUser = ({ config }: ComposeUnit): boolean =>
  readServiceUser(config)?.isRoot === false;

// The rules that the service leaves to the text it builds. No other service can
// build that text, as one can a file of the scan.
const inlineRules = (unit: ComposeUnit): readonly DockerfileRule[] => {
  const answered = new Set<DockerfileRule>([
    ...(setsOtherUser(unit) ? [noRootUser] : []),
    ...(readHealthcheck(unit.config) === "runs" ? [requireHealthcheck] : []),
  ]);

  return allDockerfileRules.filter((rule) => !answered.has(rule));
};

const OUTSIDE_RE = /:|^(?:[/~]|github\.com\/)/u;

// The path of a Dockerfile that a service builds, from the root of the scan.
// Undefined for a context that is no directory of the scan.
const dockerfilePathOf = (
  { config: { build } }: ComposeUnit,
  file: string,
  name: string
): string | undefined => {
  const directory = settledText(
    isComposeString(build) ? build : (composeField(build, "context") ?? ".")
  );

  return directory === null ||
    OUTSIDE_RE.test(directory) ||
    OUTSIDE_RE.test(name)
    ? undefined
    : joinPaths(posix.dirname(file), directory, name);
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

// A rule that judges the file as a whole has one finding for it.
const placeOf = ({ line, rule }: Diagnostic): string =>
  findRule(rule)?.anchor === "file" ? rule : `${rule} ${line}`;

// Leaves out what an earlier build of the same text said about the same place.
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
        `Skipped a dockerfile_inline of ${file}, which cannot be read, counting its lines from 1: ${error.message}`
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
): Diagnostic =>
  copyFinding(diag, {
    file,
    // A rule about the whole file can point at line 1.
    line:
      shift === undefined ? place?.line : Math.max(diag.line ?? 0, shift + 1),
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
  const isBuiltImage = builtImageTest(content);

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

    const build = readBuild(unit, declared, isBuiltImage);
    const rules = inlineRules(unit);
    const dockerfilePath = dockerfilePathOf(unit, file, "Dockerfile");
    const placeKey = String(place?.line ?? path.join("/"));
    const judged = dockerfile.judged.get(placeKey) ?? newJudgedText();

    const buildKey = JSON.stringify([
      build.target,
      [...build.args],
      [...build.contexts],
      rules.map(({ key }) => key),
      dockerfilePath,
      syntax,
    ]);

    dockerfile.judged.set(placeKey, judged);

    if (!isNewBuild(judged, buildKey, text.length)) {
      return [];
    }

    const shift = place && inlineLineShift(text, place);

    // The rules quote the lines of other instructions, so they read the lines
    // of the Compose file, or quote none when only the key has a known line.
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
        hidesLines: shift === undefined,
        instructions: placed,
        projectFiles:
          dockerfilePath === undefined ? undefined : settings.projectFiles,
      },
      settings,
      rules
    );

    return withoutFound(diagnostics, judged).map((diag) =>
      placeDiagnostic(diag, file, place, shift)
    );
  });
};

// The rules that read the arguments or the target of a build. The others say
// the same about every build of a file.
const BUILD_RULES: readonly DockerfileRule[] = [
  pinImageVersion,
  noRootUser,
  noAddRemote,
];

const OTHER_USER_RULES = BUILD_RULES.filter((rule) => rule !== noRootUser);

// The path of the file that the `build` of a service names. Undefined when it
// writes its own text or nobody knows the name.
const scannedPath = (unit: ComposeUnit, file: string): string | undefined => {
  const { build } = unit.config;

  if (
    unit.path.length !== 2 ||
    !(isComposeString(build) || isComposeMapping(build)) ||
    inlineTextOf(unit.config) !== undefined
  ) {
    return undefined;
  }

  const name = settledText(composeField(build, "dockerfile") ?? "Dockerfile");

  return name === null ? undefined : dockerfilePathOf(unit, file, name);
};

// The finding stays with the Dockerfile, so its message has to say which build
// brings the problem.
const nameBuild = (
  diag: Diagnostic,
  { service, target }: DockerfileBuild
): Diagnostic => {
  const targetNote =
    target === undefined ? "" : `, whose target is ${quoteText(target)}`;

  const said = identityOf(diag);

  if (said.includes(service)) {
    return diag;
  }

  const note = ` This is the build of ${service}${targetNote}.`;

  return withIdentity(
    { ...diag, message: diag.message + withoutMarks(note) },
    said + note
  );
};

const lengthOf = (instructions: readonly DockerfileInstruction[]): number =>
  instructions.reduce((sum, { args }) => sum + args.length + 1, 0);

interface ScannedBuild {
  dockerfile: ScannedDockerfile;
  file: string;
  isBuiltImage: (image: string) => boolean;
  judgesUser: boolean;
  path: string;
  unit: ComposeUnit;
}

// A job that ends may run as root, as `noRootServiceUser` says, so it brings no
// such finding to a Dockerfile that is fine by itself.
const scannedBuilds = (
  projects: readonly BuildProject[],
  dockerfiles: ReadonlyMap<string, ScannedDockerfile>
): ScannedBuild[] =>
  projects.flatMap(({ content, file }) => {
    const isBuiltImage = builtImageTest(content);
    const isOneShot = oneShotTest(content);

    return startedContainers(content).flatMap((unit) => {
      const path = scannedPath(unit, file) ?? "";
      const dockerfile = dockerfiles.get(path);
      const [root, name] = unit.path;

      const judgesUser =
        root === "services" &&
        !setsOtherUser(unit) &&
        !isOneShot(String(name), unit.config);

      return dockerfile === undefined
        ? []
        : [{ dockerfile, file, isBuiltImage, judgesUser, path, unit }];
    });
  });

// What one Dockerfile of the scan does wrong in the builds judged so far. Many
// services can build it, so it is read once.
interface BuiltDockerfile extends ScannedDockerfile {
  declared: ReadonlySet<string>;
  findings: Diagnostic[];
  judged: JudgedText;
  length: number;
}

// Starts with the findings that the Dockerfile has when no build passes it
// anything, because those are reported already.
const openDockerfile = (
  { directives, instructions }: ScannedDockerfile,
  file: string,
  settings: RuleSettings
): BuiltDockerfile => {
  const judged = newJudgedText();

  withoutFound(
    checkDockerfile({ directives, file, instructions }, settings, BUILD_RULES),
    judged
  );

  return {
    declared: declaredArguments(instructions),
    directives,
    findings: [],
    instructions,
    judged,
    length: lengthOf(instructions),
  };
};

/**
 * Judges the Dockerfiles of the scan once more, each with the arguments and the
 * target of the services that build it. A finding that a Dockerfile has without
 * them is left out.
 */
export const checkBuiltDockerfiles = (
  projects: readonly BuildProject[],
  { dockerfiles = new Map(), ...settings }: BuildSettings
): Map<string, Diagnostic[]> => {
  const opened = new Map<string, BuiltDockerfile>();

  for (const scanned of scannedBuilds(projects, dockerfiles)) {
    const { dockerfile, file, isBuiltImage, judgesUser, path, unit } = scanned;

    const built =
      opened.get(path) ?? openDockerfile(dockerfile, path, settings);

    opened.set(path, built);

    const { service, ...read } = readBuild(unit, built.declared, isBuiltImage);
    const build = { ...read, service: `${service} of ${file}` };

    const buildKey = JSON.stringify([
      build.target,
      [...build.args],
      [...build.contexts],
      judgesUser,
    ]);

    if (!isNewBuild(built.judged, buildKey, built.length)) {
      continue;
    }

    const diagnostics = checkDockerfile(
      {
        build,
        directives: built.directives,
        file: path,
        instructions: upToTarget(built.instructions, build.target),
      },
      settings,
      judgesUser ? BUILD_RULES : OTHER_USER_RULES
    );

    for (const diag of withoutFound(diagnostics, built.judged)) {
      built.findings.push(nameBuild(diag, build));
    }
  }

  return new Map(
    [...opened].map(([path, { findings }]) => [path, findings] as const)
  );
};
