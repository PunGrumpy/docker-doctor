import {
  isPinnedGitSource,
  parseAddArgs,
  parseCopyArgs,
} from "../parsers/add-args";
import {
  collectGlobalArgDefaults,
  createStageLookup,
  isDistrolessNonroot,
  isDockerSandboxTemplate,
  isDotnetChiseled,
  isHardenedRuntimeImage,
  isNginxUnprivileged,
  isScratch,
  mutableRefIssue,
  parseFromArgs,
  parseImageRef,
  resolveFromVariables,
  resolvesToNoReference,
} from "../parsers/image-ref";
import { scanWords, splitShellWords } from "../parsers/shell-words";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
} from "../types/index";
import { createDiagnostic } from "./create-diagnostic";
import {
  containsProviderToken,
  holdsUrlPassword,
  isLiteralSecretValue,
  isSecretKey,
} from "./secret-keywords";

// USER accepts "user", "uid", "user:group" and "uid:gid". Only the user half
// decides whether the container runs as root; the group half is irrelevant.
const isRootUser = (value: string): boolean => {
  const [user] = value.split(":");

  return user === "root" || user === "0";
};

const NONROOT_IMAGE_FAMILIES = [
  isHardenedRuntimeImage,
  isDistrolessNonroot,
  isDockerSandboxTemplate,
  isDotnetChiseled,
  isNginxUnprivileged,
] as const;

const defaultsToNonroot = (image: string): boolean =>
  NONROOT_IMAGE_FAMILIES.some((isFamily) => isFamily(image));

export const noRootUser: DockerfileRule = {
  anchor: "file",
  category: "Security",
  check(instructions, file) {
    // A stage built FROM a previous stage inherits that stage's image
    // config, USER included; a fresh base image resets it to root.
    const stageUser = new Map<string, string>();
    const argDefaults = collectGlobalArgDefaults(instructions);
    let currentStage: string | null = null;
    let lastUser = "root";
    let lastUserLine = instructions[0]?.line ?? 1;

    for (const inst of instructions) {
      if (inst.instruction === "FROM") {
        const { base, stage } = parseFromArgs(inst.args);
        const resolved = resolveFromVariables(base ?? "", argDefaults);

        // "nonroot" is a sentinel that isRootUser treats as safe until a USER
        // overrides it.
        const baseDefaultUser = defaultsToNonroot(resolved)
          ? "nonroot"
          : "root";

        lastUser = stageUser.get(resolved.toLowerCase()) ?? baseDefaultUser;
        lastUserLine = inst.line;
        currentStage = stage?.toLowerCase() ?? null;

        if (hasText(currentStage)) {
          stageUser.set(currentStage, lastUser);
        }
      } else if (inst.instruction === "USER") {
        lastUser = inst.args.trim().toLowerCase();
        lastUserLine = inst.line;

        if (hasText(currentStage)) {
          stageUser.set(currentStage, lastUser);
        }
      }
    }

    if (isRootUser(lastUser)) {
      return [
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          "The container runs as root. Running as root allows potential container breakout vulnerabilities.",
          this.help,
          lastUserLine
        ),
      ];
    }

    return [];
  },
  defaultSeverity: "warning",
  help: "Add a non-root user (e.g., `USER node` or `USER 1000`) to improve security.",
  key: "docker-doctor/no-root-user",
  message: "Run the container as a non-root user",
};

// A literal value, not a `{...}` placeholder, under a key that names a secret.
const isLiteralSecretUnderKey = (key: string, value: string): boolean =>
  isSecretKey(key) && isLiteralSecretValue(value) && !value.startsWith("{");

// A token-shaped value or a URL with a literal password under any key, or a
// literal value under a key that names a secret.
const isLiteralSecret = (key: string, value: string): boolean =>
  containsProviderToken(value) ||
  holdsUrlPassword(key, value) ||
  isLiteralSecretUnderKey(key, value);

// The keys of the `key=value` words that hold a literal secret.
const secretWordKeys = (text: string): string[] =>
  text.split(/\s+/u).flatMap((part) => {
    const eqIndex = part.indexOf("=");
    const key = eqIndex > 0 ? part.slice(0, eqIndex) : part;
    const value = eqIndex > 0 ? part.slice(eqIndex + 1) : "";

    return isLiteralSecret(key, value) ? [key] : [];
  });

// BuildKit reads `ENV KEY value` as the legacy form when the first word,
// unquoted, has no `=`, so a value such as base64 or a URL query may still
// contain one. A value can also carry its own secret words, as in
// `ENV PGCONNINFO host=db password=...`, and those name the finding first.
const secretKeysIn = (instruction: string, rawArgs: string): string[] => {
  const args = rawArgs.trim();
  const [firstWord = ""] = scanWords(args, "dockerfile").words;

  if (instruction === "ENV" && !firstWord.includes("=")) {
    const groups = /^(?<key>\S+)\s+(?<value>(?:\S.*)?)$/u.exec(args)?.groups;

    if (groups === undefined) {
      return [];
    }

    const wordKeys = secretWordKeys(groups.value);

    if (wordKeys.length > 0) {
      return wordKeys;
    }

    return isLiteralSecret(groups.key, groups.value) ? [groups.key] : [];
  }

  return secretWordKeys(args);
};

export const noSecretsInEnv: DockerfileRule = {
  category: "Security",
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      if (inst.instruction === "ENV" || inst.instruction === "ARG") {
        for (const key of secretKeysIn(inst.instruction, inst.args)) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `Potential secret found in ${inst.instruction}: '${key}'. Secrets baked into images can be extracted easily by anyone with image access.`,
              this.help,
              inst.line
            )
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "error",
  help: "For a secret the build needs, use a build secret mounted with `RUN --mount=type=secret`. For a secret the application needs, supply an environment variable or a secret when the container starts. Neither writes the value into the image.",
  key: "docker-doctor/no-secrets-in-env",
  message: "Avoid storing secrets in ENV or ARG instructions",
};

// What is wrong with how a FROM pins its base image, judged on the base
// once build argument defaults are applied. Undefined when it is pinned,
// scratch, still a variable, or an earlier stage of the same file. A stage
// can be chosen through a build argument, as in `FROM ${TARGET}`.
const basePinIssue = (
  imagePart: string,
  resolved: string,
  isEarlierStage: ReturnType<typeof createStageLookup>,
  line: number
): ReturnType<typeof mutableRefIssue> => {
  if (resolvesToNoReference(imagePart, resolved) || isScratch(resolved)) {
    return undefined;
  }

  const ref = parseImageRef(resolved);
  const isStage = isEarlierStage(resolved, line);

  return ref.isVariable || isStage ? undefined : mutableRefIssue(ref);
};

const describeBasePinIssue = (
  imagePart: string,
  resolved: string,
  issue: NonNullable<ReturnType<typeof mutableRefIssue>>
): string => {
  const problem =
    issue === "untagged"
      ? "does not specify a tag"
      : "uses the mutable 'latest' tag";

  return resolved === imagePart
    ? `Base image '${imagePart}' ${problem}.`
    : `Base image '${imagePart}' resolves to '${resolved}' by default, which ${problem}.`;
};

const COPY_FROM_FLAG = "--from=";

// `COPY --from` also takes a stage name, a stage number or a named build
// context, so a source with no tag may not be an image at all. Only an
// explicit `latest` is reported.
const describeCopyFromIssue = (args: string): string | undefined => {
  const source = parseCopyArgs(args)
    .flags.find((flag) => flag.startsWith(COPY_FROM_FLAG))
    ?.slice(COPY_FROM_FLAG.length);

  return hasText(source) && mutableRefIssue(parseImageRef(source)) === "latest"
    ? `COPY takes files from image '${source}', which uses the mutable 'latest' tag.`
    : undefined;
};

export const pinImageVersion: DockerfileRule = {
  category: "Security",
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];
    const isEarlierStage = createStageLookup(instructions);
    const argDefaults = collectGlobalArgDefaults(instructions);

    const report = (line: number, problem: string): void => {
      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `${problem} This makes builds non-deterministic.`,
          this.help,
          line
        )
      );
    };

    for (const inst of instructions) {
      const copyProblem =
        inst.instruction === "COPY"
          ? describeCopyFromIssue(inst.args)
          : undefined;

      if (copyProblem !== undefined) {
        report(inst.line, copyProblem);
      }

      const imagePart =
        inst.instruction === "FROM" ? parseFromArgs(inst.args).base : null;

      if (hasText(imagePart)) {
        const resolved = resolveFromVariables(imagePart, argDefaults);

        const issue = basePinIssue(
          imagePart,
          resolved,
          isEarlierStage,
          inst.line
        );

        if (issue !== undefined) {
          report(inst.line, describeBasePinIssue(imagePart, resolved, issue));
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Specify a concrete tag instead of `latest` or no tag (e.g., `node:22.2.0-alpine` instead of `node`).",
  key: "docker-doctor/pin-image-version",
  message: "Pin images in FROM and COPY --from to a specific tag or digest",
};

// Docker reads a source as remote only when it begins with one of these,
// in lower case. Anything else is a path in the build context.
const REMOTE_ADD_PREFIXES = ["http://", "https://", "git@"] as const;

// An ARG declared before the first FROM reaches a stage only through an
// `ARG NAME` without a value inside it. A stage starts with no ARGs of its
// own, even when it builds on an earlier stage.
const declareStageArgs = (
  args: string,
  globalDefaults: ReadonlyMap<string, string>,
  stageDefaults: Map<string, string>
): void => {
  for (const word of splitShellWords(args)) {
    const equalsIndex = word.indexOf("=");

    if (equalsIndex > 0) {
      stageDefaults.set(
        word.slice(0, equalsIndex),
        resolveFromVariables(word.slice(equalsIndex + 1), stageDefaults)
      );
    } else {
      const value = globalDefaults.get(word);

      if (value !== undefined) {
        stageDefaults.set(word, value);
      }
    }
  }
};

// How a finding names a remote source nothing verifies, or undefined when the
// source is a local path or a Git source pinned to a commit.
const describeUnverifiedSource = (
  source: string,
  defaults: ReadonlyMap<string, string>
): string | undefined => {
  const resolved = resolveFromVariables(source, defaults);

  const isUnverified =
    REMOTE_ADD_PREFIXES.some((prefix) => resolved.startsWith(prefix)) &&
    !isPinnedGitSource(resolved);

  if (!isUnverified) {
    return undefined;
  }

  return resolved === source
    ? `'${source}'`
    : `'${source}', which resolves to '${resolved}' by default,`;
};

const NO_DEFAULTS: ReadonlyMap<string, string> = new Map();

export const noAddRemote: DockerfileRule = {
  category: "Security",
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];
    const globalDefaults = collectGlobalArgDefaults(instructions);
    let stageDefaults = new Map<string, string>();
    let previous: DockerfileInstruction | undefined;

    for (const inst of instructions) {
      // An ONBUILD trigger follows its ONBUILD line and runs in a child
      // build, which does not see this stage's ARGs.
      const isTrigger =
        previous?.instruction === "ONBUILD" && previous.line === inst.line;

      previous = inst;

      if (inst.instruction === "FROM") {
        stageDefaults = new Map();
      } else if (inst.instruction === "ARG" && !isTrigger) {
        declareStageArgs(inst.args, globalDefaults, stageDefaults);
      } else if (inst.instruction === "ADD") {
        const { hasChecksum: isVerified, sources } = parseAddArgs(
          inst.heredocHeader ?? inst.args
        );

        const defaults = isTrigger ? NO_DEFAULTS : stageDefaults;

        const subject = isVerified
          ? undefined
          : sources
              .map((source) => describeUnverifiedSource(source, defaults))
              .find((described) => described !== undefined);

        if (subject !== undefined) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `ADD instruction downloads ${subject} without --checksum, so nothing verifies its content.`,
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
  help: "Add `--checksum=sha256:<digest>` so BuildKit verifies the download. For a Git source, the checksum is the commit SHA.",
  key: "docker-doctor/no-add-remote",
  message: "Verify remote ADD downloads with --checksum",
};

const TRUSTED_FRONTEND_REGISTRIES = new Set(["docker.io", "index.docker.io"]);

const TRUSTED_FRONTEND_REPOSITORIES = new Set([
  "docker/dockerfile",
  "docker/dockerfile-upstream",
]);

// BuildKit keeps a quoted or escaped space inside a flag and then drops the
// quotes.
const RUN_FLAG_TOKEN = /(?:"[^"]*"|'[^']*'|\\.|[^\s"'])+/gu;
const QUOTE = /["']/gu;
const WHITESPACE = /\s/u;

const UNSAFE_RUN_FLAGS = new Set(["--network=host", "--security=insecure"]);

// BuildKit reads the frontend image up to the first space, and passes the
// rest to the frontend as options.
const isTrustedFrontend = (value: string): boolean => {
  const [image = ""] = value.split(WHITESPACE, 1);
  const { digest, name, registry } = parseImageRef(image);

  return (
    digest?.startsWith("sha256:") === true ||
    ((registry === undefined || TRUSTED_FRONTEND_REGISTRIES.has(registry)) &&
      TRUSTED_FRONTEND_REPOSITORIES.has(name))
  );
};

const unsafeRunFlags = (args: string): string[] => {
  const flags: string[] = [];

  for (const [token] of args.matchAll(RUN_FLAG_TOKEN)) {
    const flag = token.replaceAll(QUOTE, "").toLowerCase();

    if (flag === "--" || !flag.startsWith("--")) {
      break;
    }

    if (UNSAFE_RUN_FLAGS.has(flag)) {
      flags.push(flag);
    }
  }

  return flags;
};

export const noUnsafeBuildFeatures: DockerfileRule = {
  category: "Security",
  check(instructions, file, context) {
    const diagnostics: Diagnostic[] = [];
    const syntax = context?.directives?.syntax;

    if (syntax !== undefined && !isTrustedFrontend(syntax.value)) {
      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `Dockerfile selects BuildKit frontend '${syntax.value}'. A frontend runs with access to the build, so an untrusted one can read or change what it builds.`,
          this.help,
          syntax.line
        )
      );
    }

    for (const inst of instructions) {
      if (inst.instruction !== "RUN") {
        continue;
      }

      for (const flag of unsafeRunFlags(inst.args)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `RUN uses ${flag}, which removes build isolation for this step.`,
            this.help,
            inst.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Use the official `docker/dockerfile` frontend, or pin a third-party one by digest after reviewing it. Remove --security=insecure and --network=host unless the build truly needs them.",
  key: "docker-doctor/no-unsafe-build-features",
  message: "Avoid untrusted BuildKit frontends and insecure RUN flags",
};

// The rules that judge one instruction by its own text. They also check
// each ONBUILD trigger, which the image stores and every child build runs.
export const onbuildTriggerRules: ReadonlySet<DockerfileRule> = new Set([
  noSecretsInEnv,
  noAddRemote,
  noUnsafeBuildFeatures,
]);

export const securityRules = [
  noRootUser,
  noSecretsInEnv,
  pinImageVersion,
  noAddRemote,
  noUnsafeBuildFeatures,
];
