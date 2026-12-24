import type { Scope } from "../parsers/expand-word";
import {
  collectGlobalArgDefaults,
  isDockerSandboxTemplate,
  isHardenedImage,
  isScratch,
  parseFromArgs,
  parseImageRef,
  resolveFromVariables,
  resolvesToNoReference,
} from "../parsers/image-ref";
import { runShellText, SHELL_KEYWORDS } from "../parsers/run-commands";
import { stripRunFlags } from "../parsers/run-flags";
import { splitShellCommands, splitShellWords } from "../parsers/shell-words";
import { isDefaultYarnInstall } from "../parsers/yarn-args";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
  RuleCategory,
} from "../types/index";
import { createCommandDiagnostic, createDiagnostic } from "./create-diagnostic";
import {
  APK_CACHE,
  APT_CACHE,
  DNF_CACHE,
  findCacheLeft,
} from "./package-cache";
import type { PackageCommand } from "./package-managers";

const IMAGE_SIZE = "Image Size" satisfies RuleCategory;

// What one source of npm configuration (the environment, the command line)
// says about devDependencies through `omit`, `include` and the deprecated
// `production`. An empty list and an unset `production` mean the source does
// not name that setting.
interface NpmDevSwitches {
  include: string[];
  omit: string[];
  production?: boolean;
}

const NO_NPM_SWITCHES: NpmDevSwitches = { include: [], omit: [] };

// What the environment of a RUN says about devDependencies. `NODE_ENV` set to
// production makes npm and Yarn 1 skip them. npm's own `omit` setting, and
// its deprecated `production` alias, do the same for npm only. Both reach npm
// as `npm_config_*` environment variables.
interface InstallEnv {
  nodeEnvProduction: boolean;
  npmEnv: NpmDevSwitches;
}

interface StageRun {
  env: InstallEnv;
  inst: DockerfileInstruction;
}

interface BuildStage {
  base: string;
  from: DockerfileInstruction;
  name: string | null;
  // Index of the earlier stage this one builds FROM, or -1 for a fresh base.
  parent: number;
  runs: StageRun[];
}

// `ARG NODE_ENV` or `ARG NODE_ENV=production`, quoted or not, anywhere in a
// multi-variable ARG.
const NODE_ENV_ARG_RE =
  /(?:^|\s)NODE_ENV(?:=["']?(?<value>[^\s"']*)["']?)?(?=\s|$)/u;

const NODE_ENV_REFERENCE_RE = /^\$(?:NODE_ENV|\{NODE_ENV\})$/u;

// npm reads any `npm_config_<name>` variable, whatever the case of the prefix
// (npm's config docs, "Environment Variables"). `production` is a deprecated
// alias for `--omit=dev`, `omit` lists the dependency types to leave out and
// `include` lists the ones to keep.
const NPM_CONFIG_WORD_RE =
  /^npm_config_(?<name>production|omit|include)=(?<value>.*)$/iu;

const withNpmConfig = (
  switches: NpmDevSwitches,
  name: string,
  value: string
): NpmDevSwitches => {
  switch (name.toLowerCase()) {
    case "omit": {
      return { ...switches, omit: [value] };
    }

    case "include": {
      return { ...switches, include: [value] };
    }

    default: {
      return { ...switches, production: value.toLowerCase() === "true" };
    }
  }
};

// Whether one source of npm configuration omits devDependencies, or undefined
// when it names none of the three settings. npm flattens each source on its
// own, so the highest source that names any of them decides alone. A command
// line `--omit=optional` replaces an environment `NPM_CONFIG_OMIT=dev`, a
// type listed in `include` is never omitted, and `production=false` includes
// dev (docs.npmjs.com/cli/using-npm/config, "include", "omit" and
// "production"; buildOmitList in npm's lib/definitions/definitions.js).
const sourceOmitsDev = ({
  include,
  omit,
  production,
}: NpmDevSwitches): boolean | undefined => {
  if (include.length === 0 && omit.length === 0 && production === undefined) {
    return undefined;
  }

  if (include.includes("dev") || production === false) {
    return false;
  }

  return omit.includes("dev") || production === true;
};

// The command line outranks the environment, and an npm_config variable
// outranks the default that `NODE_ENV=production` sets.
const npmOmitsDev = (commandLine: NpmDevSwitches, env: InstallEnv): boolean =>
  sourceOmitsDev(commandLine) ??
  sourceOmitsDev(env.npmEnv) ??
  env.nodeEnvProduction;

const ONLY_PRODUCTION_VALUES = new Set(["prod", "production"]);

// The install options that npm reads as `omit`, `include` and `production`.
// `--only=prod` is the legacy spelling of `--omit=dev`.
const npmCommandLineSwitches = (options: string[]): NpmDevSwitches => {
  const include: string[] = [];
  const omit: string[] = [];
  let production: boolean | undefined;

  for (const option of options) {
    const equals = option.indexOf("=");
    const name = equals === -1 ? option : option.slice(0, equals);
    const value = equals === -1 ? undefined : option.slice(equals + 1);

    if (name === "--omit" && value !== undefined) {
      omit.push(value);
    } else if (name === "--include" && value !== undefined) {
      include.push(value);
    } else if (name === "--production") {
      production = value?.toLowerCase() !== "false";
    } else if (name === "--only" && ONLY_PRODUCTION_VALUES.has(value ?? "")) {
      production = true;
    }
  }

  return { include, omit, production };
};

interface NodeEnvState {
  arg?: string;
  env?: string;
  npmEnv?: NpmDevSwitches;
}

// RUN sees both ENV and ARG values. ENV takes precedence over an ARG of the
// same name.
const currentNodeEnv = (state: NodeEnvState): string | undefined =>
  state.env ?? state.arg;

// The `NAME=value` words of one ENV. The legacy `ENV NAME value` form has a
// single variable whose value is the rest of the line. Splitting the words
// the way a shell does keeps a quoted value, such as
// `FOO="a npm_config_omit=dev"`, in the one word of the variable it belongs to.
const envAssignments = (args: string): string[] => {
  const words = splitShellWords(args);
  const [first, ...rest] = words;

  if (first === undefined || first.includes("=")) {
    return words;
  }

  return [`${first}=${rest.join(" ")}`];
};

// An `ARG NODE_ENV` with no default of its own takes the default of the ARG
// declared before the first FROM.
const applyNodeEnv = (
  inst: DockerfileInstruction,
  state: NodeEnvState,
  globalArg: string | undefined
): void => {
  if (inst.instruction === "ARG") {
    const match = NODE_ENV_ARG_RE.exec(inst.args);

    if (match) {
      state.arg = match.groups?.value ?? globalArg;
    }
  } else if (inst.instruction === "ENV") {
    const value = envAssignments(inst.args)
      .findLast((word) => word.startsWith("NODE_ENV="))
      ?.slice("NODE_ENV=".length);

    if (value !== undefined) {
      state.env = NODE_ENV_REFERENCE_RE.test(value)
        ? currentNodeEnv(state)
        : value;
    }

    for (const word of envAssignments(inst.args)) {
      const npmConfig = NPM_CONFIG_WORD_RE.exec(word)?.groups;

      if (npmConfig !== undefined) {
        state.npmEnv = withNpmConfig(
          state.npmEnv ?? NO_NPM_SWITCHES,
          npmConfig.name,
          npmConfig.value
        );
      }
    }
  }
};

const collectStages = (instructions: DockerfileInstruction[]): BuildStage[] => {
  const stages: BuildStage[] = [];
  const argDefaults = collectGlobalArgDefaults(instructions);
  // Where each name was first declared. A later stage with the same name
  // does not take it over.
  const firstIndexByName = new Map<string, number>();
  // A stage built FROM this one inherits its ENV and its ARGs.
  const nodeEnv: NodeEnvState[] = [];
  // An ARG before the first FROM is not visible inside a stage.
  const globalScope: NodeEnvState = {};

  for (const inst of instructions) {
    const state = nodeEnv.at(-1) ?? globalScope;

    if (inst.instruction === "FROM") {
      const { base, stage } = parseFromArgs(inst.args);

      const baseKey = resolveFromVariables(
        base ?? "",
        argDefaults
      ).toLowerCase();

      const parent = firstIndexByName.get(baseKey) ?? -1;
      const name = stage?.toLowerCase() ?? null;

      nodeEnv.push(parent === -1 ? {} : { ...nodeEnv[parent] });

      if (name !== null && !firstIndexByName.has(name)) {
        firstIndexByName.set(name, stages.length);
      }

      stages.push({ base: baseKey, from: inst, name, parent, runs: [] });
    } else if (inst.instruction === "RUN") {
      stages.at(-1)?.runs.push({
        env: {
          nodeEnvProduction: currentNodeEnv(state) === "production",
          npmEnv: state.npmEnv ?? NO_NPM_SWITCHES,
        },
        inst,
      });
    } else {
      applyNodeEnv(inst, state, globalScope.arg);
    }
  }

  return stages;
};

// The default build target is the last stage, and its image contains every
// layer of the local stages it builds FROM. Every other stage is discarded.
const shippedStages = (stages: BuildStage[]): BuildStage[] => {
  const shipped: BuildStage[] = [];
  let index = stages.length - 1;

  while (index >= 0) {
    shipped.push(stages[index]);
    index = stages[index].parent;
  }

  return shipped.toReversed();
};

// Minimal bases identify themselves either in the name (alpine, busybox,
// gcr.io/distroless/*, cgr.dev/chainguard/*) or in the tag (node:22-slim,
// runtime-deps:8.0-jammy-chiseled). Judging by tag alone flagged
// `alpine:3.19`.
const MINIMAL_BASE_MARKERS = [
  "alpine",
  "slim",
  "distroless",
  "busybox",
  "chainguard",
  "wolfi",
  "chiseled",
  "minideb",
  "nanoserver",
] as const;

// Short words that only count as a whole name or tag segment: `ubi-minimal`,
// `ubi-micro` and `amazonlinux:2023-minimal`, but not `microsoft/dotnet`.
const MINIMAL_BASE_SEGMENT_RE = /(?:^|[/_. -])(?:minimal|micro)(?:$|[/_. -])/u;

// The base image of a shipped stage when it may be a full-OS distribution,
// or null when it is exempt or already minimal.
// Judged on the base once build argument defaults are applied.
const fullOsBase = (
  { from, parent }: BuildStage,
  argDefaults: Scope
): { resolved: string; written: string } | null => {
  const imagePart = parseFromArgs(from.args).base;

  if (!hasText(imagePart)) {
    return null;
  }

  const resolved = resolveFromVariables(imagePart, argDefaults);

  if (resolvesToNoReference(imagePart, resolved) || isScratch(resolved)) {
    return null;
  }

  const ref = parseImageRef(resolved);

  if (ref.isVariable || parent !== -1) {
    return null;
  }

  // Docker Hardened Images are minimal by construction (dev variants
  // included), whatever their name and tag say.
  if (isHardenedImage(resolved)) {
    return null;
  }

  // Docker's agent sandbox templates are purpose-built images, not a base
  // to slim down.
  if (isDockerSandboxTemplate(resolved)) {
    return null;
  }

  // Digest pins are already fully deterministic; not our concern here.
  if (hasText(ref.digest)) {
    return null;
  }

  // No tag: pin-image-version owns the untagged case, don't double-report.
  if (!hasText(ref.tag)) {
    return null;
  }

  const haystack = `${ref.name} ${ref.tag}`.toLowerCase();

  const isSlim =
    MINIMAL_BASE_MARKERS.some((marker) => haystack.includes(marker)) ||
    MINIMAL_BASE_SEGMENT_RE.test(haystack);

  return isSlim ? null : { resolved, written: imagePart };
};

export const preferSlimBase: DockerfileRule = {
  category: IMAGE_SIZE,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];
    const argDefaults = collectGlobalArgDefaults(instructions);

    for (const stage of shippedStages(collectStages(instructions))) {
      const { from } = stage;
      const base = fullOsBase(stage, argDefaults);

      if (base !== null) {
        const subject =
          base.resolved === base.written
            ? `Base image '${base.written}'`
            : `Base image '${base.written}' resolves to '${base.resolved}' by default, which`;

        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${subject} may be a full-OS distribution. Consider using a slim or alpine alternative.`,
            this.help,
            from.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "info",
  help: "Prefer tags with `-slim`, `-alpine`, or use distroless base images to minimize the default operating system footprint.",
  key: "docker-doctor/prefer-slim-base",
  message: "Prefer slim, alpine, or distroless base images",
};

// A fragment with no FROM has no stage to discard, so all its RUNs count.
const shippedRuns = (
  instructions: DockerfileInstruction[]
): DockerfileInstruction[] => {
  const stages = collectStages(instructions);

  return stages.length === 0
    ? instructions.filter(({ instruction }) => instruction === "RUN")
    : shippedStages(stages).flatMap(({ runs }) => runs.map(({ inst }) => inst));
};

const PACKAGE_CACHES = [
  {
    cache: APT_CACHE,
    describe: ({ manager, verb }: PackageCommand): string =>
      `Running '${manager} ${verb}' without removing package lists afterwards. This keeps metadata caches inside the image layer.`,
  },
  {
    cache: APK_CACHE,
    describe: ({ verb }: PackageCommand): string =>
      `Running 'apk ${verb}' without '--no-cache' or cleaning the apk cache. This increases layer size.`,
  },
  {
    cache: DNF_CACHE,
    describe: ({ manager, verb }: PackageCommand): string =>
      `Running '${manager} ${verb}' without '${manager} clean all' afterwards. This keeps package metadata, and any cached packages, inside the image layer.`,
  },
];

export const cleanPackageCache: DockerfileRule = {
  category: IMAGE_SIZE,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of shippedRuns(instructions)) {
      for (const { cache, describe } of PACKAGE_CACHES) {
        const left = findCacheLeft(inst, cache);

        if (left !== undefined) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              describe(left),
              this.help,
              inst.line
            )
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "For apt-get or apt, append `&& rm -rf /var/lib/apt/lists/*`. For apk, use `apk add --no-cache`. For dnf, append `&& dnf clean all`. `yum clean all` and `microdnf clean all` do the same for yum and microdnf.",
  key: "docker-doctor/clean-package-cache",
  message: "Clean up package manager cache in the same RUN layer",
};

const ENV_ASSIGNMENT_RE = /^[A-Za-z_]\w*=/u;
const NODE_PACKAGE_MANAGERS = new Set(["npm", "yarn", "pnpm", "bun"]);

// The managers that leave devDependencies out when NODE_ENV is
// "production". Bun and pnpm 10 and later ignore it. Yarn 2 and later
// ignore it too, but a Dockerfile rarely says which Yarn it runs, so
// `yarn` keeps the Yarn 1 behavior.
const MANAGERS_HONORING_NODE_ENV = new Set(["npm", "yarn"]);
const INSTALL_VERBS = new Set(["install", "ci", "i"]);

// A bare `yarn`, with or without flags, is Yarn's default `yarn install`.
const withYarnDefaultVerb = (command: string[]): string[] => {
  const [manager, ...args] = command;

  return manager === "yarn" && isDefaultYarnInstall(args)
    ? [manager, "install", ...args]
    : command;
};

// Flags that mean the install leaves devDependencies out of the image.
// `-g`/`--global` install a tool instead of the project, `-P` is pnpm's
// production flag and `-p` is bun's.
const NON_DEV_INSTALL_FLAGS = new Set(["-g", "--global", "--prod", "-P", "-p"]);

// The same meaning for Yarn, pnpm and Bun. npm weighs these against its
// environment instead, in npmOmitsDev.
const PRODUCTION_INSTALL_FLAGS = new Set([
  "--production",
  "--production=true",
  "--omit=dev",
  "--only=prod",
  "--only=production",
]);

const flagLeavesDevOut = (manager: string, option: string): boolean =>
  NON_DEV_INSTALL_FLAGS.has(option) ||
  (manager !== "npm" && PRODUCTION_INSTALL_FLAGS.has(option));

// The environment after one `NAME=value` word.
const withAssignment = (env: InstallEnv, word: string): InstallEnv => {
  const [name, ...rest] = word.split("=");

  if (rest.length === 0) {
    return env;
  }

  if (name === "NODE_ENV") {
    return { ...env, nodeEnvProduction: rest.join("=") === "production" };
  }

  const npmConfig = NPM_CONFIG_WORD_RE.exec(word)?.groups;

  return npmConfig === undefined
    ? env
    : {
        ...env,
        npmEnv: withNpmConfig(env.npmEnv, npmConfig.name, npmConfig.value),
      };
};

const withAssignments = (env: InstallEnv, words: string[]): InstallEnv => {
  let result = env;

  for (const word of words) {
    result = withAssignment(result, word);
  }

  return result;
};

// One shell command, e.g. `NODE_ENV=production npm ci --omit=dev`. Only a
// bare project install counts: a positional word after the verb
// (`npm install express`) installs named packages, not devDependencies.
const segmentInstallsDevDependencies = (
  tokens: string[],
  runEnv: InstallEnv
): boolean => {
  const commandStart = tokens.findIndex(
    (token) => !ENV_ASSIGNMENT_RE.test(token)
  );

  if (commandStart === -1) {
    return false;
  }

  const [manager, verb, ...options] = withYarnDefaultVerb(
    tokens.slice(commandStart)
  );

  if (!(NODE_PACKAGE_MANAGERS.has(manager) && INSTALL_VERBS.has(verb))) {
    return false;
  }

  const env = withAssignments(runEnv, tokens.slice(0, commandStart));

  const skipsDevDependencies =
    manager === "npm"
      ? npmOmitsDev(npmCommandLineSwitches(options), env)
      : MANAGERS_HONORING_NODE_ENV.has(manager) && env.nodeEnvProduction;

  return (
    !skipsDevDependencies &&
    options.every(
      (option) => option.startsWith("-") && !flagLeavesDevOut(manager, option)
    )
  );
};

// `--omit dev` and `--omit=dev` mean the same to npm; the switch reader only
// knows the `=` spelling.
const joinSpacedOmit = (options: string[]): string[] =>
  options.flatMap((option, index) =>
    options[index - 1] === "--omit"
      ? []
      : [
          option === "--omit" && index + 1 < options.length
            ? `--omit=${options[index + 1]}`
            : option,
        ]
  );

// One shell command that removes devDependencies from node_modules: `npm
// prune` that omits dev (by flag, or NODE_ENV=production or npm_config_*), or
// `pnpm prune --prod`. A bare `npm prune` only removes extraneous packages,
// and `--dry-run` removes nothing. pnpm's prune takes its production setting
// from the flag, as pnpm's install ignores NODE_ENV. The word "prune" in a
// script path, an echo or another tool's subcommand does not count.
const segmentPrunesDevDependencies = (
  tokens: string[],
  runEnv: InstallEnv
): boolean => {
  const commandStart = tokens.findIndex(
    (token) => !ENV_ASSIGNMENT_RE.test(token)
  );

  if (commandStart === -1) {
    return false;
  }

  const [manager, ...rest] = tokens.slice(commandStart);

  if (manager !== "npm" && manager !== "pnpm") {
    return false;
  }

  const verbAt = rest.findIndex((token) => !token.startsWith("-"));

  if (verbAt === -1 || rest[verbAt] !== "prune") {
    return false;
  }

  const options = joinSpacedOmit([
    ...rest.slice(0, verbAt),
    ...rest.slice(verbAt + 1),
  ]);

  if (
    options.some(
      (option) => option === "--dry-run" || option === "--dry-run=true"
    )
  ) {
    return false;
  }

  if (manager === "pnpm") {
    return options.some((option) => flagLeavesDevOut(manager, option));
  }

  return npmOmitsDev(
    npmCommandLineSwitches(options),
    withAssignments(runEnv, tokens.slice(0, commandStart))
  );
};

const BLANK_RE = /\s/u;

// `then npm ci` and `! npm ci` run the install after the keyword. A quoted or
// escaped word such as `"then"` is no keyword but a command of that name, so
// a keyword counts only when it stands bare in the command as written. The
// command is read by index, as a hostile RUN can hold thousands of them.
const withoutLeadingKeywords = (segment: string): string[] => {
  const words = splitShellWords(segment);
  let at = 0;
  let start = 0;

  while (start < words.length && SHELL_KEYWORDS.has(words[start])) {
    while (at < segment.length && BLANK_RE.test(segment[at])) {
      at += 1;
    }

    const end = at + words[start].length;

    if (
      !segment.startsWith(words[start], at) ||
      (end < segment.length && !BLANK_RE.test(segment[end]))
    ) {
      break;
    }

    at = end;
    start += 1;
  }

  return start === 0 ? words : words.slice(start);
};

// An `export` earlier in the same RUN reaches every install after it. A plain
// `NODE_ENV=production;` assignment does not, because the shell keeps it to
// itself. A prune only removes what the installs before it brought in, so an
// install after it counts again.
const installsDevDependencies = ({ env, inst }: StageRun): boolean => {
  let exported = env;
  let installed = false;

  for (const segment of splitShellCommands(stripRunFlags(runShellText(inst)))) {
    const tokens = withoutLeadingKeywords(segment);

    if (tokens[0] === "export") {
      exported = withAssignments(exported, tokens.slice(1));
    } else if (segmentInstallsDevDependencies(tokens, exported)) {
      installed = true;
    } else if (segmentPrunesDevDependencies(tokens, exported)) {
      installed = false;
    }
  }

  return installed;
};

export const avoidDevDependencies: DockerfileRule = {
  category: IMAGE_SIZE,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    const stages = collectStages(instructions);
    const finalStage = stages.at(-1);

    for (const stage of shippedStages(stages)) {
      for (const run of stage.runs) {
        if (!installsDevDependencies(run)) {
          continue;
        }

        const { inst } = run;

        const where =
          stage === finalStage
            ? "in the final stage"
            : `in stage '${stage.name}', whose layers the final stage inherits,`;

        diagnostics.push(
          createCommandDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            {
              after: ` ${where} without omitting devDependencies.`,
              before: "Running package install",
              command: inst.heredocHeader ?? inst.args,
            },
            this.help,
            inst.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "For Node.js, run `npm prune --omit=dev` or install only production dependencies (`npm ci --omit=dev`) in the runtime stage.",
  key: "docker-doctor/avoid-dev-dependencies",
  message: "Avoid installing dev dependencies in the final stage",
};

export const imageSizeRules = [
  preferSlimBase,
  cleanPackageCache,
  avoidDevDependencies,
];
