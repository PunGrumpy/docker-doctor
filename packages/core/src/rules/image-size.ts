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
import { maskQuotedText } from "../parsers/shell-quotes";
import { splitShellCommands, splitShellWords } from "../parsers/shell-words";
import { isDefaultYarnInstall } from "../parsers/yarn-args";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
  RuleCategory,
} from "../types/index";
import { createDiagnostic } from "./create-diagnostic";
import { aptInstallManager } from "./package-managers";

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

// `include=dev` or `production=false` from the environment or the user
// config keeps devDependencies even against `--omit=dev` on the command
// line, as a real install with npm 10 showed.
const npmKeepsDev = ({ include, production }: NpmDevSwitches): boolean =>
  include.includes("dev") || production === false;

const ONLY_PRODUCTION_VALUES = new Set(["prod", "production"]);
const PRODUCTION_FLAG = "--production";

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
    } else if (name === PRODUCTION_FLAG) {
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
  argDefaults: ReadonlyMap<string, string>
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

const BUILDKIT_MOUNT_FLAG_RE = /--mount=(?<spec>\S+)/gu;

// BuildKit accepts `target`, `dst` and `destination` as synonyms.
const CACHE_TARGET_KEY_RE = /^(?:target|dst|destination)=/u;

// A `RUN --mount=type=cache,target=<dir>` keeps <dir> in the cache mount, not
// in the image layer — cleanup commands for that dir are unnecessary (and the
// Docker-documented apt pattern deliberately omits them).
const cacheMountTargets = (args: string): string[] => {
  const targets: string[] = [];

  for (const match of args.matchAll(BUILDKIT_MOUNT_FLAG_RE)) {
    const options = (match.groups?.spec ?? "").split(",");

    if (options.includes("type=cache")) {
      for (const option of options) {
        if (CACHE_TARGET_KEY_RE.test(option)) {
          targets.push(option.slice(option.indexOf("=") + 1));
        }
      }
    }
  }

  return targets;
};

const TRAILING_SLASHES_RE = /(?<!\/)\/+$/u;

const isSameOrAbove = (path: string, dir: string): boolean => {
  const parent = path.replace(TRAILING_SLASHES_RE, "");

  return dir === parent || dir.startsWith(`${parent}/`);
};

// A recursive `rm` and its operands, which end at the next shell separator.
// `rm -rf`, `rm -fr`, `rm -r`, `rm -Rf` and `rm --recursive --force` all
// count.
const RECURSIVE_RM_RE =
  /\brm\s+(?:--?[A-Za-z][A-Za-z-]*\s+)*?(?:-[A-QS-Za-qs-z]*[rR][A-Za-z]*|--recursive)\s[^;&|]*/gu;

const TRAILING_GLOB_RE = /\/\*$/u;

const BRACE_LIST_RE = /^(?<head>[^{}]*)\{(?<list>[^{}]*)\}(?<tail>[^{}]*)$/u;

// Longer words are left alone, so that a hostile list stays cheap.
const MAX_BRACE_WORD_LENGTH = 256;

// `/var/cache/{dnf,yum}` is two operands in bash, the /bin/sh of the images
// that have dnf. The dash of Debian does not expand it.
const expandBraces = (word: string): string[] => {
  const groups =
    word.length > MAX_BRACE_WORD_LENGTH
      ? undefined
      : BRACE_LIST_RE.exec(word)?.groups;

  return groups === undefined
    ? [word]
    : groups.list
        .split(",")
        .map((item) => `${groups.head}${item}${groups.tail}`);
};

const keepWord = (word: string): string[] => [word];

// The operands are read from one command, because the lines of a heredoc are
// commands of their own: the `cd /` after an `rm -rf /tmp/x` removes nothing.
const removesParent = (
  command: string,
  dir: string,
  expand: (word: string) => string[]
): boolean => {
  const masked = maskQuotedText(command);
  const [removal] = masked.matchAll(RECURSIVE_RM_RE);

  if (removal === undefined) {
    return false;
  }

  // The shell takes a quoted `*` or `{` literally.
  const operands = command
    .replaceAll(/[*{]/gu, (char, index: number) =>
      masked[index] === char ? char : "_"
    )
    .slice(removal.index);

  return splitShellWords(operands)
    .flatMap(expand)
    .some(
      (word) =>
        word.startsWith("/") &&
        (word.startsWith(dir) ||
          isSameOrAbove(word.replace(TRAILING_GLOB_RE, ""), dir))
    );
};

// Splitting a script into commands cuts at the parentheses of `$(uname -m)`.
const SUBSTITUTION_RE = /\$\([^()\n]*\)/gu;

// `rm -rf /tmp/* <dir>/*` removes <dir> as much as `rm -rf <dir>/*` does, and
// so does removing a directory above it, or everything in one.
// The match runs on the text with quoted spans blanked, so
// `echo "rm -rf <dir>"` is not a cleanup. The operands are read from the
// original text, so `rm -rf "<dir>"/*` still is.
const removesRecursively = (
  script: string,
  dir: string,
  expand = keepWord
): boolean =>
  [...maskQuotedText(script).matchAll(RECURSIVE_RM_RE)].some((match) =>
    script.slice(match.index, match.index + match[0].length).includes(dir)
  ) ||
  splitShellCommands(script.replace(SUBSTITUTION_RE, "$")).some((command) =>
    removesParent(command, dir, expand)
  );

// `apk add --no-cache`, with the option as a whole word in the same command.
// `pip install --no-cache-dir` in a later command does not count.
// Global options may come before `add`: `apk --update add`, `apk --no-cache add`.
const APK_ADD_RE = /\bapk\s+(?:-[^\s;&|]*\s+)*add\b/u;

const NO_CACHE_OPTION_RE = /\s--no-cache(?=\s|$)/u;

const APK_NO_CACHE_THEN_ADD_RE =
  /\bapk\s+(?:-[^\s;&|]*\s+)*--no-cache(?:\s+-[^\s;&|]*)*\s+add\b/u;

const COMMAND_SEPARATOR_RE = /[;&|]/u;

// Each command is checked from its first `apk add`. A later one in the same
// command sees less of the text, so it cannot find an option the first missed,
// and a single pass keeps the check linear on a line that repeats `apk add`.
const commandAddsWithNoCache = (command: string): boolean => {
  const add = APK_ADD_RE.exec(command);

  if (!add) {
    return false;
  }

  return (
    NO_CACHE_OPTION_RE.test(command.slice(add.index + add[0].length)) ||
    APK_NO_CACHE_THEN_ADD_RE.test(command)
  );
};

const apkAddHasNoCache = (masked: string): boolean =>
  masked.split(COMMAND_SEPARATOR_RE).some(commandAddsWithNoCache);

// apt-get keeps the package lists here. A cache mount on `/var/cache/apt`
// alone leaves them in the layer, so Docker's apt example mounts
// `/var/lib/apt` too.
const APT_LISTS_DIR = "/var/lib/apt/lists";
const APK_CACHE_DIRS = ["/var/cache/apk", "/etc/apk/cache"];

const hasCacheMountFor = (args: string, cacheDirs: string[]): boolean =>
  cacheMountTargets(args).some((target) =>
    cacheDirs.some((dir) => target === dir || target.startsWith(`${dir}/`))
  );

// True when a cache mount sits on `dir` or on a directory above it.
const hasCacheMountOver = (args: string, dir: string): boolean =>
  cacheMountTargets(args).some((target) => isSameOrAbove(target, dir));

// yum is dnf on current systems, and microdnf and dnf5 share its subcommands.
// Known limitation, as for apt-get: an option value written as a separate word
// before `install` (`--installroot /mnt`) breaks the match.
const DNF_INSTALL_RE =
  /(?<![\w-])(?<manager>dnf5?|microdnf|yum)(?:\s+-[^\s;&|]*)*\s+install(?![\w-])/gu;

const DNF_COMMAND_RE = /(?<![\w-])(?:dnf5?|microdnf|yum)(?=\s)/u;
const CLEAN_ALL_RE = /\sclean(?:\s+-\S+)*\s+all(?![\w-])/u;

// dnf, yum, and the dnf5 of current Fedora.
const DNF_CACHE_DIRS = [
  "/var/cache/dnf",
  "/var/cache/yum",
  "/var/cache/libdnf5",
];

// Looks for `clean all` anywhere after the manager's name, so the
// `yum --installroot /mnt clean all` of a ubi-micro build counts.
const commandCleansDnf = (command: string): boolean => {
  const manager = DNF_COMMAND_RE.exec(command);

  return manager !== null && CLEAN_ALL_RE.test(command.slice(manager.index));
};

const BLANKED_QUOTE_RE = /"\s*"|'\s*'/gu;
const DNF_SEPARATOR_RE = /[;&|\n]/u;

// The manager behind the last install of a RUN when nothing after that install
// removes the cache. A cleanup before it does not count, as the install fills
// the cache again.
const dnfLeavingCache = (inst: DockerfileInstruction): string | undefined => {
  const script = runShellText(inst);

  // A blanked quoted span is filled again, so that an option such as
  // `--setopt='tsflags=nodocs'` stays one word.
  const masked = maskQuotedText(script).replace(BLANKED_QUOTE_RE, (span) =>
    "x".repeat(span.length)
  );

  const install = [...masked.matchAll(DNF_INSTALL_RE)].at(-1);

  if (!install) {
    return undefined;
  }

  const end = install.index + install[0].length;

  const rest = script.slice(end);

  const cleaned =
    masked.slice(end).split(DNF_SEPARATOR_RE).some(commandCleansDnf) ||
    DNF_CACHE_DIRS.some(
      (dir) =>
        removesRecursively(rest, dir, expandBraces) ||
        hasCacheMountOver(inst.args, dir)
    );

  return cleaned ? undefined : install.groups?.manager;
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

export const cleanPackageCache: DockerfileRule = {
  category: IMAGE_SIZE,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of shippedRuns(instructions)) {
      const { args } = inst;
      const script = runShellText(inst);
      const maskedScript = maskQuotedText(script);
      const apt = aptInstallManager(script);

      if (
        apt !== undefined &&
        !removesRecursively(script, APT_LISTS_DIR) &&
        !hasCacheMountOver(args, APT_LISTS_DIR)
      ) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Running '${apt} install' without removing package lists afterwards. This keeps metadata caches inside the image layer.`,
            this.help,
            inst.line
          )
        );
      }

      if (
        APK_ADD_RE.test(maskedScript) &&
        !apkAddHasNoCache(maskedScript) &&
        !removesRecursively(script, "/var/cache/apk") &&
        !hasCacheMountFor(args, APK_CACHE_DIRS)
      ) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Running 'apk add' without '--no-cache' or cleaning the apk cache. This increases layer size.`,
            this.help,
            inst.line
          )
        );
      }

      const dnf = dnfLeavingCache(inst);

      if (dnf !== undefined) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Running '${dnf} install' without '${dnf} clean all' afterwards. This keeps package metadata, and any cached packages, inside the image layer.`,
            this.help,
            inst.line
          )
        );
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
  PRODUCTION_FLAG,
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

// The options and variables that a real build with npm 10 and Yarn 1 showed
// to delete the devDependencies an earlier full install put in node_modules.
// npm reads `-P` as `--save-prod` and `-p` as `--parseable`, and Yarn 1
// ignores npm's spellings.
const PRUNING_INSTALL_FLAGS = new Map([
  [
    "npm",
    new Set([
      "--omit=dev",
      PRODUCTION_FLAG,
      "--prod",
      "--only=prod",
      "--only=production",
    ]),
  ],
  ["yarn", new Set([PRODUCTION_FLAG, "--production=true", "--prod"])],
]);

// Options that change only what an install prints or runs, not where it
// installs or whether it writes node_modules.
const QUIET_INSTALL_FLAGS = new Set([
  "--frozen-lockfile",
  "--ignore-scripts",
  "--loglevel=error",
  "--no-audit",
  "--no-fund",
  "--non-interactive",
  "--silent",
]);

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

// Whether an install empties node_modules of devDependencies, in the
// directory the earlier install used. Any option outside the proven ones,
// such as `--prefix`, `--cwd`, `--workspace` or `--dry-run`, makes it unsure.
const prunesOnInstall = (
  manager: string,
  options: string[],
  assignments: string[],
  env: InstallEnv
): boolean => {
  const flags = PRUNING_INSTALL_FLAGS.get(manager);

  if (
    flags === undefined ||
    !options.every(
      (option) => flags.has(option) || QUIET_INSTALL_FLAGS.has(option)
    ) ||
    !assignments.every(
      (word) => word.startsWith("NODE_ENV=") || NPM_CONFIG_WORD_RE.test(word)
    )
  ) {
    return false;
  }

  if (manager === "npm") {
    return (
      !npmKeepsDev(env.npmEnv) &&
      npmOmitsDev(
        npmCommandLineSwitches(
          options.map((option) =>
            option === "--prod" ? PRODUCTION_FLAG : option
          )
        ),
        env
      )
    );
  }

  return env.nodeEnvProduction || options.some((option) => flags.has(option));
};

// What one shell command, e.g. `NODE_ENV=production npm ci --omit=dev`,
// leaves in node_modules. Only a bare project install counts as "dev": a
// positional word after the verb (`npm install express`) installs named
// packages, not devDependencies.
const projectInstall = (
  tokens: string[],
  runEnv: InstallEnv
): "dev" | "production" | undefined => {
  const commandStart = tokens.findIndex(
    (token) => !ENV_ASSIGNMENT_RE.test(token)
  );

  if (commandStart === -1) {
    return undefined;
  }

  const [manager, verb, ...options] = withYarnDefaultVerb(
    tokens.slice(commandStart)
  );

  if (!(NODE_PACKAGE_MANAGERS.has(manager) && INSTALL_VERBS.has(verb))) {
    return undefined;
  }

  const assignments = tokens.slice(0, commandStart);
  const env = withAssignments(runEnv, assignments);

  const skipsDevDependencies =
    manager === "npm"
      ? npmOmitsDev(npmCommandLineSwitches(options), env)
      : MANAGERS_HONORING_NODE_ENV.has(manager) && env.nodeEnvProduction;

  if (
    !skipsDevDependencies &&
    options.every(
      (option) => option.startsWith("-") && !flagLeavesDevOut(manager, option)
    )
  ) {
    return "dev";
  }

  return prunesOnInstall(manager, joinSpacedOmit(options), assignments, env)
    ? "production"
    : undefined;
};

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

// The words that open, divide and close an if, a case or a loop.
const BLOCK_OPENERS = new Set([
  "if",
  "case",
  "for",
  "select",
  "while",
  "until",
]);

const BLOCK_ARMS = new Set(["then", "elif", "else", "do"]);
const BLOCK_CLOSERS = new Set(["fi", "esac", "done"]);

// Keywords whose next command is a condition, where a test is expected.
const CONDITION_KEYWORDS = new Set(["if", "elif", "while", "until"]);

// Commands that test a condition, as in `[ -f x ] && npm ci --omit=dev`,
// which may skip the reinstall.
const TEST_COMMANDS = new Set(["[", "[[", "test"]);

// `||`, a lone `&` that sends a command to the background, and the brackets
// of a subshell, a group or a substitution. `2>&1` and `&>` do not count.
const BRANCHING_OPERATOR_RE = /\|\||(?<![&<>])&(?![&>])|[(){}`]/u;

const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd"]);

// `npm config set include dev`, `npm set production=false` and the like,
// which keep devDependencies for every npm command after them.
const setsNpmConfigKeepingDev = (tokens: string[]): boolean => {
  const [manager, ...rest] = tokens;
  const words = rest.filter((word) => !word.startsWith("-"));
  const verbAt = words[0] === "config" ? 1 : 0;

  if (manager !== "npm" || words[verbAt] !== "set") {
    return false;
  }

  const settings = words.slice(verbAt + 1);
  let switches = NO_NPM_SWITCHES;
  let index = 0;

  while (index < settings.length) {
    const word = settings[index];
    const equals = word.indexOf("=");
    const name = equals === -1 ? word : word.slice(0, equals);

    const value =
      equals === -1 ? (settings[index + 1] ?? "") : word.slice(equals + 1);

    if (name === "include" || name === "production") {
      switches = withNpmConfig(switches, name, value);
    }

    index += equals === -1 ? 2 : 1;
  }

  return npmKeepsDev(switches);
};

// Each arm of an if, a case or a loop gets a larger number than every arm
// before it, and the RUN itself is 0. An arm that is still open contains every
// arm numbered after it, so a reinstall in the open arm `n` follows each
// pending install numbered `n` or more.
// Pending installs stay sorted and never above the open arm: when an arm
// closes, the installs inside it move to the arm that is open again, which
// keeps each step linear in the length of the RUN.
const dropFrom = (pending: number[], arm: number): boolean => {
  let dropped = false;

  while ((pending.at(-1) ?? -1) >= arm) {
    pending.pop();
    dropped = true;
  }

  return dropped;
};

const enterArm = (pending: number[], arm: number): void => {
  if (dropFrom(pending, arm + 1) && pending.at(-1) !== arm) {
    pending.push(arm);
  }
};

const isBlockWord = (word: string): boolean =>
  SHELL_KEYWORDS.has(word) ||
  BLOCK_CLOSERS.has(word) ||
  BLOCK_OPENERS.has(word);

interface BlockState {
  arms: number[];
  lastArm: number;
  pending: number[];
}

// Follows the keywords in front of one command, such as `then` or `fi`, and
// returns the index of the command's first word.
const enterBlocks = (words: string[], blocks: BlockState): number => {
  let start = 0;

  while (start < words.length && isBlockWord(words[start])) {
    const word = words[start];

    if (BLOCK_CLOSERS.has(word)) {
      blocks.arms.pop();
      enterArm(blocks.pending, blocks.arms.at(-1) ?? 0);
    } else if (BLOCK_OPENERS.has(word) || BLOCK_ARMS.has(word)) {
      if (BLOCK_ARMS.has(word)) {
        blocks.arms.pop();
      }

      blocks.lastArm += 1;
      blocks.arms.push(blocks.lastArm);
    }

    start += 1;
  }

  return start;
};

// An `export` earlier in the same RUN reaches every install after it. A plain
// `NODE_ENV=production;` assignment does not, because the shell keeps it to
// itself. A prune only removes what the installs before it brought in, so an
// install after it counts again. A production reinstall does the same only
// for installs it surely follows in their directory: one in another branch,
// before a `cd`, or in a RUN with `||`, a subshell or a test that may skip
// it stays reported, and so does any when npm config keeps devDependencies.
const installsDevDependencies = ({ env, inst }: StageRun): boolean => {
  const script = stripRunFlags(runShellText(inst));
  const commands = splitShellCommands(script).map(splitShellWords);
  const blocks: BlockState = { arms: [], lastArm: 0, pending: [] };
  const { arms, pending } = blocks;
  let reinstallCounts = !BRANCHING_OPERATOR_RE.test(maskQuotedText(script));
  let exported = env;
  let movedPastInstall = false;
  let configKeepsDev = false;

  for (const words of commands) {
    const start = enterBlocks(words, blocks);
    const tokens = words.slice(start);
    const install = projectInstall(tokens, exported);
    const arm = arms.at(-1) ?? 0;

    reinstallCounts &&= !(
      TEST_COMMANDS.has(tokens[0]) &&
      !CONDITION_KEYWORDS.has(words[start - 1] ?? "")
    );

    if (tokens[0] === "export") {
      exported = withAssignments(exported, tokens.slice(1));
    } else if (DIRECTORY_COMMANDS.has(tokens[0])) {
      movedPastInstall ||= pending.length > 0;
      pending.length = 0;
    } else if (setsNpmConfigKeepingDev(tokens)) {
      configKeepsDev = true;
    } else if (install === "dev") {
      pending.push(arm);
    } else if (install === "production") {
      dropFrom(pending, reinstallCounts && !configKeepsDev ? arm : Infinity);
    } else if (segmentPrunesDevDependencies(tokens, exported)) {
      movedPastInstall = false;
      pending.length = 0;
    }
  }

  return movedPastInstall || pending.length > 0;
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
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Running package install '${inst.heredocHeader ?? inst.args}' ${where} without omitting devDependencies.`,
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
