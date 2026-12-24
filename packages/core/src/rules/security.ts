import {
  isPinnedGitSource,
  parseAddArgs,
  parseCopyArgs,
} from "../parsers/add-args";
import {
  DOCKERFILE_FRONTENDS,
  parseFrontendImage,
} from "../parsers/dockerfile-directives";
import type { Word } from "../parsers/expand-word";
import { isKnown } from "../parsers/expand-word";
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
import { splitShellWords } from "../parsers/shell-words";
import type { Stage } from "../parsers/stage-words";
import { resolveStages } from "../parsers/stage-words";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
} from "../types/index";
import { createDiagnostic } from "./create-diagnostic";
import { findEnvSecrets } from "./env-secrets";

const ROOT_USER_RE = /^(?:root|[+-]?0+)$/iu;

// USER accepts "user", "uid", "user:group" and "uid:gid". Only the user half
// decides whether the container runs as root, so the group may be a variable
// that nobody knows. Docker reads the uid with Go's `Atoi`, which takes `00`
// and `+0` for 0, and runs an empty user as root.
const isRootUser = (word: Word | null): boolean => {
  if (word === null) {
    return false;
  }

  const colon = word.text.indexOf(":");
  const isSettled = isKnown(word) || (colon !== -1 && word.known > colon);
  const user = colon === -1 ? word.text : word.text.slice(0, colon);

  return isSettled && (user === "" || ROOT_USER_RE.test(user));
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

const imageBelow = (stage: Stage): string => {
  let lowest = stage;

  while (lowest.parent !== undefined) {
    lowest = lowest.parent;
  }

  return lowest.base;
};

const runsAsRoot = (stage: Stage): boolean =>
  stage.user === undefined
    ? !defaultsToNonroot(imageBelow(stage))
    : isRootUser(stage.user.word);

// Why a USER that does not say root is root.
const describeUser = ({ user }: Stage): string => {
  if (user === undefined || user.word?.text === user.written) {
    return "";
  }

  const resolved = hasText(user.word?.text)
    ? `'${user.word.text}'`
    : "no user, which is root,";

  return `, since 'USER ${user.written}' resolves to ${resolved} by default`;
};

export const noRootUser: DockerfileRule = {
  anchor: "file",
  category: "Security",
  check(instructions, file, context) {
    const stage = resolveStages(instructions, {
      escapeCharacter: context?.directives?.escape,
    }).at(-1);

    if (stage === undefined || !runsAsRoot(stage)) {
      return [];
    }

    return [
      createDiagnostic(
        file,
        this.key,
        this.defaultSeverity,
        `The container runs as root${describeUser(stage)}. Running as root allows potential container breakout vulnerabilities.`,
        this.help,
        stage.line
      ),
    ];
  },
  defaultSeverity: "warning",
  help: "Add a non-root user (e.g., `USER node` or `USER 1000`) to improve security.",
  key: "docker-doctor/no-root-user",
  message: "Run the container as a non-root user",
};

export const noSecretsInEnv: DockerfileRule = {
  category: "Security",
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      if (inst.instruction === "ENV" || inst.instruction === "ARG") {
        for (const { key } of findEnvSecrets(inst.instruction, inst.args)) {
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

// BuildKit keeps a quoted or escaped space inside a flag and then drops the
// quotes.
const RUN_FLAG_TOKEN = /(?:"[^"]*"|'[^']*'|\\.|[^\s"'])+/gu;
const QUOTE = /["']/gu;
const UNSAFE_RUN_FLAGS = new Set(["--network=host", "--security=insecure"]);

const isTrustedFrontend = (syntax: string): boolean => {
  const { digest, name, registry } = parseFrontendImage(syntax);

  return (
    digest?.startsWith("sha256:") === true ||
    ((registry === undefined || TRUSTED_FRONTEND_REGISTRIES.has(registry)) &&
      DOCKERFILE_FRONTENDS.has(name))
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
