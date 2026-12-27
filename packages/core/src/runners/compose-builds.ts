import { ParseError } from "../errors";
import {
  additionalContexts,
  buildArguments,
  contextImage,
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
import { requireHealthcheck } from "../rules/best-practices";
import { builtImageTest, oneShotTest } from "../rules/compose";
import type { ComposeUnit } from "../rules/compose-services";
import { startedContainers } from "../rules/compose-services";
import { readServiceUser } from "../rules/compose-user";
import { allDockerfileRules, findRule } from "../rules/index";
import { looksSecret, redactSecrets } from "../rules/redact-secrets";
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
  DockerfileUse,
} from "../types/index";
import type { RuleSettings } from "./dockerfile-runner";
import { checkDockerfile } from "./dockerfile-runner";
import type { BuildProject, ImageUses } from "./image-uses";
import { dockerfilePathOf, scannedPath } from "./image-uses";

// A line no file has. A rule that judges the merged project finds every
// risky value in it, and a file's locator answers this for a value the other
// file of the pair set, so the finding is reported once, by that other file.
export const ELSEWHERE = -1;

/** The project that a Compose file is part of. */
export interface BuildsInput {
  content: ComposeValue;
  locate?: ComposeLocator;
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

// The last stage of a name counts.
const findTarget = (
  instructions: readonly DockerfileInstruction[],
  target: string
): number =>
  instructions.findLastIndex(
    ({ args, instruction }) =>
      instruction === "FROM" &&
      parseFromArgs(args).stage?.toLowerCase() === target.toLowerCase()
  );

/**
 * The instructions of a file up to the end of the target stage. BuildKit builds
 * no stage below it, and the image is that of the target.
 */
const upToTarget = (
  instructions: DockerfileInstruction[],
  target: string | undefined
): DockerfileInstruction[] => {
  if (target === undefined) {
    return instructions;
  }

  const from = findTarget(instructions, target);

  const next = instructions.findIndex(
    ({ instruction }, index) => index > from && instruction === "FROM"
  );

  return from === -1 || next === -1
    ? instructions
    : instructions.slice(0, next);
};

// Whether a service names a target that this file does not settle.
const targetsAnyStage = (
  { config: { build } }: ComposeUnit,
  instructions: readonly DockerfileInstruction[]
): boolean => {
  const target = settledText(composeField(build, "target") ?? "");

  return (
    target === null ||
    (target !== "" && findTarget(instructions, target) === -1)
  );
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
  `${path[0] === "jobs" ? "job" : "service"} '${path[1]}'`;

// An argument that the Dockerfile does not declare changes nothing. One that
// names an image of the same project counts as unknown, because that image has
// no tag to pin, and its own Dockerfile says which user it has.
const readBuild = (
  unit: ComposeUnit,
  declared: ReadonlySet<string>,
  isBuiltImage: (image: string) => boolean
): DockerfileBuild => {
  const { build } = unit.config;

  return {
    args: new Map(
      [...buildArguments(build)].flatMap(([name, value]) => {
        const text = readArgument(name, value);
        const known = text !== null && isBuiltImage(text) ? null : text;

        return declared.has(name) ? [[name, known] as const] : [];
      })
    ),
    contexts: new Map(
      [...additionalContexts(build)].map(
        ([name, value]) => [name, readContext(value, isBuiltImage)] as const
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

// Services can share one text and each pass other arguments. Past this many
// characters no further build of that text is judged, or a small file would
// take time quadratic in its size.
const MAX_JUDGED_LENGTH = 250_000;

// What the builds judged so far say about one text.
interface JudgedText {
  builds: Set<string>;
  found: Set<string>;
  /** Whether a build was left out because of the limit. */
  isFull: boolean;
  length: number;
}

const newJudgedText = (): JudgedText => ({
  builds: new Set(),
  found: new Set(),
  isFull: false,
  length: 0,
});

// Whether a build differs from those before it and still fits.
const isNewBuild = (
  judged: JudgedText,
  build: string,
  length: number
): boolean => {
  if (judged.builds.has(build)) {
    return false;
  }

  if (judged.builds.size > 0 && judged.length + length > MAX_JUDGED_LENGTH) {
    judged.isFull = true;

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
  useOf: ImageUses,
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
    const runsAsOther = setsOtherUser(unit);
    const dockerfilePath = dockerfilePathOf(unit, file, "Dockerfile");
    const use = useOf(written);

    const anyStage = use.anyStage || targetsAnyStage(unit, instructions);

    const placeKey = String(place?.line ?? path.join("/"));
    const judged = dockerfile.judged.get(placeKey) ?? newJudgedText();

    const buildKey = JSON.stringify([
      build.target,
      [...build.args],
      [...build.contexts],
      anyStage,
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
        use: { ...use, anyStage },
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

// The rules that judge a Dockerfile again for each service that builds it, with
// its arguments and its target. The others judge the default build only, those
// that read its last stage included, such as `require-labels`.
const BUILD_RULES: readonly DockerfileRule[] = [
  pinImageVersion,
  noRootUser,
  noAddRemote,
  requireHealthcheck,
];

const OTHER_USER_RULES = BUILD_RULES.filter((rule) => rule !== noRootUser);

// The finding stays with the Dockerfile, so its message has to say which build
// brings the problem.
const nameBuild = (
  diag: Diagnostic,
  { service, target }: DockerfileBuild
): Diagnostic => {
  const targetNote =
    target === undefined ? "" : `, whose target is '${target}'`;

  return diag.message.includes(service)
    ? diag
    : {
        ...diag,
        message: `${diag.message} This is the build of ${service}${targetNote}.`,
      };
};

const lengthOf = (instructions: readonly DockerfileInstruction[]): number =>
  instructions.reduce((sum, { args }) => sum + args.length + 1, 0);

// What one Dockerfile of the scan does wrong in the builds judged so far. Many
// services can build it, so it is read once.
interface BuiltDockerfile extends ScannedDockerfile {
  declared: ReadonlySet<string>;
  findings: Diagnostic[];
  judged: JudgedText;
  length: number;
  use: DockerfileUse;
}

// Adds what a Dockerfile does wrong in a use of its image that no build shows.
const judgeUse = (
  { directives, findings, instructions, judged }: BuiltDockerfile,
  file: string,
  use: DockerfileUse,
  settings: RuleSettings
): void => {
  const diagnostics = checkDockerfile(
    { directives, file, instructions, use },
    settings,
    BUILD_RULES
  );

  findings.push(...withoutFound(diagnostics, judged));
};

const openDockerfile = (
  { directives, instructions }: ScannedDockerfile,
  file: string,
  use: DockerfileUse,
  settings: RuleSettings
): BuiltDockerfile => {
  const built: BuiltDockerfile = {
    declared: declaredArguments(instructions),
    directives,
    findings: [],
    instructions,
    judged: newJudgedText(),
    length: lengthOf(instructions),
    use,
  };

  // What the Dockerfile has when no build passes it anything is reported
  // already.
  withoutFound(
    checkDockerfile({ directives, file, instructions }, settings, BUILD_RULES),
    built.judged
  );

  if (use.anyStage || use.setsCommand) {
    judgeUse(built, file, use, settings);
  }

  return built;
};

interface ScannedBuild {
  built: BuiltDockerfile;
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
  opened: ReadonlyMap<string, BuiltDockerfile>
): ScannedBuild[] =>
  projects.flatMap(({ content, file }) => {
    const isBuiltImage = builtImageTest(content);
    const isOneShot = oneShotTest(content);

    return startedContainers(content).flatMap((unit) => {
      const path = scannedPath(unit, file) ?? "";
      const built = opened.get(path);
      const [root, name] = unit.path;

      const judgesUser =
        root === "services" &&
        !setsOtherUser(unit) &&
        !isOneShot(String(name), unit.config);

      return built === undefined
        ? []
        : [{ built, file, isBuiltImage, judgesUser, path, unit }];
    });
  });

/**
 * Judges the Dockerfiles of the scan once more: with what a container of the
 * project may do with the image, and with the arguments and the target of each
 * service that builds it. A finding that a Dockerfile has without them is left
 * out.
 */
export const checkBuiltDockerfiles = (
  projects: readonly BuildProject[],
  { dockerfiles = new Map(), ...settings }: BuildSettings,
  useOf: ImageUses
): Map<string, Diagnostic[]> => {
  const opened = new Map(
    [...dockerfiles].map(
      ([path, dockerfile]) =>
        [path, openDockerfile(dockerfile, path, useOf(path), settings)] as const
    )
  );

  for (const scanned of scannedBuilds(projects, opened)) {
    const { built, file, isBuiltImage, judgesUser, path, unit } = scanned;

    const { service, ...read } = readBuild(unit, built.declared, isBuiltImage);
    const build = { ...read, service: `${service} of ${file}` };

    const anyStage =
      built.use.anyStage || targetsAnyStage(unit, built.instructions);

    const buildKey = JSON.stringify([
      build.target,
      [...build.args],
      [...build.contexts],
      anyStage,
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
        use: { ...built.use, anyStage },
      },
      settings,
      judgesUser ? BUILD_RULES : OTHER_USER_RULES
    );

    for (const diag of withoutFound(diagnostics, built.judged)) {
      built.findings.push(nameBuild(diag, build));
    }
  }

  for (const [path, built] of opened) {
    // A build that nobody judged can stop at any stage.
    if (built.judged.isFull) {
      judgeUse(built, path, { ...built.use, anyStage: true }, settings);
    }
  }

  return new Map(
    [...opened].map(([path, { findings }]) => [path, findings] as const)
  );
};
