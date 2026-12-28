import {
  isPinnedGitSource,
  isRemoteSource,
  parseCopyArgs,
} from "../parsers/add-args";
import type { BuildOptions } from "../parsers/build-scope";
import { readGlobalScope } from "../parsers/build-scope";
import { splitBuilderFlags } from "../parsers/builder-flags";
import {
  DEFAULT_ESCAPE,
  DOCKERFILE_FRONTENDS,
  parseFrontendImage,
} from "../parsers/dockerfile-directives";
import type { Word } from "../parsers/expand-word";
import { isKnown } from "../parsers/expand-word";
import {
  contextName,
  createStageLookup,
  isDistrolessNonroot,
  isDockerSandboxTemplate,
  isDotnetNonroot,
  isHardenedRuntimeImage,
  isNginxUnprivileged,
  isScratch,
  mutableRefIssue,
  parseFromArgs,
  parseImageRef,
  resolveFromVariables,
  resolvesToNoReference,
  withoutStageName,
} from "../parsers/image-ref";
import type { Stage, StageWord } from "../parsers/stage-words";
import { resolveStages } from "../parsers/stage-words";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
} from "../types/index";
import { createDiagnostic } from "./create-diagnostic";
import { readEnvFacts } from "./env-scopes";
import { resolveMasked } from "./masked-variables";
import {
  isBaseImage,
  quotePart,
  quoteResolved,
  quoteText,
  showText,
} from "./quote-text";

const ROOT_USER_RE = /^(?:root|[+-]?0+)$/iu;

// The administrator of a Windows container, whose name counts in any case and may
// carry its domain.
const WINDOWS_ADMIN_RE = /^(?:[^\\]+\\)?ContainerAdministrator$/iu;

/** Whether a user without its group is root. An empty one is. */
export const isRootUserName = (user: string): boolean =>
  user === "" || ROOT_USER_RE.test(user) || WINDOWS_ADMIN_RE.test(user);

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

  return isSettled && isRootUserName(user);
};

const NONROOT_IMAGE_FAMILIES = [
  isHardenedRuntimeImage,
  isDistrolessNonroot,
  isDockerSandboxTemplate,
  isDotnetNonroot,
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

type RuleContext = Parameters<DockerfileRule["check"]>[2];

// The image that a named context of the build puts in the place of this one. Null for
// one that nobody knows, and undefined when the build takes the image as written.
const replacementOf = (
  image: string,
  context: RuleContext
): string | null | undefined =>
  context?.build?.contexts.get(contextName(image));

// The image whose user the stage keeps. Undefined when nobody knows it, as with an
// argument that only the environment sets.
const knownImageBelow = (
  stage: Stage,
  context: RuleContext
): string | undefined => {
  const image = imageBelow(stage);
  const replacement = replacementOf(image, context);

  if (replacement !== undefined) {
    return replacement ?? undefined;
  }

  const isUnknown =
    image.includes("$") &&
    [...(context?.build?.args.values() ?? [])].includes(null);

  return isUnknown ? undefined : image;
};

const runsAsRoot = (stage: Stage, context: RuleContext): boolean => {
  if (stage.user !== undefined) {
    return isRootUser(stage.user.word);
  }

  const image = knownImageBelow(stage, context);

  return image !== undefined && !defaultsToNonroot(image);
};

const buildOptions = (context: RuleContext): BuildOptions => ({
  buildArgs: context?.build?.args,
  escapeCharacter: context?.directives?.escape,
});

// Which build gives the variables of a word their values.
const describeBuild = (context: RuleContext): string =>
  context?.build === undefined
    ? "by default"
    : `in the build of ${context.build.service}`;

const isRootAccount = (user: string): boolean =>
  user.split(":").every((part) => ROOT_USER_RE.test(part));

// Why a USER that does not say root is root.
const describeUser = (
  stage: Stage,
  instructions: DockerfileInstruction[],
  context: RuleContext
): string => {
  const { user } = stage;

  if (user === undefined || user.word?.text === user.written) {
    return "";
  }

  const build = describeBuild(context);

  const masked = resolveMasked<Stage | undefined>(
    { build: context?.build, instructions, options: buildOptions(context) },
    stage,
    (maskedInstructions, options) =>
      resolveStages(maskedInstructions, options).at(-1)
  );

  const resolved = hasText(user.word?.text)
    ? quoteResolved(user.written, {
        masked: () => masked()?.user?.word?.text,
        readsAsName: (_written, account) => isRootAccount(account),
        text: user.word.text,
        whole: user.written,
      })
    : "no user, which is root,";

  return `, since 'USER ${showText(user.written)}' resolves to ${resolved} ${build}`;
};

export const noRootUser: DockerfileRule = {
  anchor: "file",
  category: "Security",
  check(instructions, file, context) {
    const stage = resolveStages(instructions, buildOptions(context)).at(-1);

    if (stage === undefined || !runsAsRoot(stage, context)) {
      return [];
    }

    return [
      createDiagnostic(
        file,
        this.key,
        this.defaultSeverity,
        `The container runs as root${describeUser(stage, instructions, context)}. Running as root allows potential container breakout vulnerabilities.`,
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
    const facts = readEnvFacts(instructions);

    for (const inst of instructions) {
      if (inst.instruction === "ENV" || inst.instruction === "ARG") {
        for (const { key } of facts.get(inst.line)?.secrets ?? []) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `Potential secret found in ${inst.instruction}: ${quoteText(key)}. Secrets baked into images can be extracted easily by anyone with image access.`,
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
  issue: NonNullable<ReturnType<typeof mutableRefIssue>>,
  {
    args,
    build,
    masked,
  }: { args: string; build: string; masked: () => string | undefined }
): string => {
  const problem =
    issue === "untagged"
      ? "does not specify a tag"
      : "uses the mutable 'latest' tag";

  const whole = withoutStageName(args);

  // Without a variable there are only quotes and escapes to drop.
  return resolved === imagePart || !imagePart.includes("$")
    ? `Base image ${quotePart(imagePart, whole, resolved)} ${problem}.`
    : `Base image ${quotePart(imagePart, whole)} resolves to ${quoteResolved(imagePart, { masked, readsAsName: isBaseImage, text: resolved, whole })} ${build}, which ${problem}.`;
};

const COPY_FROM_FLAG = "--from=";
const MOUNT_FLAG = "--mount=";
const MOUNT_FROM_RE = /^from=(?<source>.*)$/isu;

export const readCopySource = (args: string): string | undefined =>
  parseCopyArgs(args)
    .flags.find((flag) => flag.startsWith(COPY_FROM_FLAG))
    ?.slice(COPY_FROM_FLAG.length);

// The `from=` of a `--mount`. BuildKit reads the keys in any case, and the last
// of two counts.
export const readMountSource = (flag: string): string | undefined => {
  const fields = flag.startsWith(MOUNT_FLAG)
    ? flag.slice(MOUNT_FLAG.length).split(",")
    : [];

  const from = fields.findLast((field) => MOUNT_FROM_RE.test(field));

  return MOUNT_FROM_RE.exec(from ?? "")?.groups?.source;
};

// `COPY --from` and `RUN --mount=from=` also take a stage name or a named build
// context, so a source with no tag may not be an image at all. Only an explicit
// `latest` is reported.
const describeImageSources = (
  { args, heredocHeader, instruction }: DockerfileInstruction,
  context: RuleContext
): string[] => {
  const header = heredocHeader ?? args;
  const problems: string[] = [];

  const judge = (source: string | undefined, action: string): void => {
    if (
      source !== undefined &&
      replacementOf(source, context) === undefined &&
      mutableRefIssue(parseImageRef(source)) === "latest"
    ) {
      problems.push(
        `${action} files from image ${quoteText(source)}, which uses the mutable 'latest' tag.`
      );
    }
  };

  if (instruction === "COPY") {
    judge(readCopySource(header), "COPY takes");
  } else if (instruction === "RUN") {
    const { escape: escapeCharacter = DEFAULT_ESCAPE } =
      context?.directives ?? {};

    for (const flag of splitBuilderFlags(header, escapeCharacter).flags) {
      judge(readMountSource(flag), "RUN mounts");
    }
  }

  return problems;
};

export const pinImageVersion: DockerfileRule = {
  category: "Security",
  check(instructions, file, context) {
    const diagnostics: Diagnostic[] = [];
    const isEarlierStage = createStageLookup(instructions);
    const escapeCharacter = context?.directives?.escape;
    const options = buildOptions(context);
    const globalScope = readGlobalScope(instructions, options);

    const maskedScope = resolveMasked(
      { build: context?.build, instructions, options },
      globalScope,
      readGlobalScope
    );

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
      const problems = describeImageSources(inst, context);

      for (const problem of problems) {
        report(inst.line, problem);
      }

      const imagePart =
        inst.instruction === "FROM" ? parseFromArgs(inst.args).base : null;

      if (hasText(imagePart)) {
        const resolved = resolveFromVariables(
          imagePart,
          globalScope,
          escapeCharacter
        );

        const issue = basePinIssue(
          imagePart,
          resolved,
          isEarlierStage,
          inst.line
        );

        if (
          issue !== undefined &&
          replacementOf(resolved, context) === undefined
        ) {
          report(
            inst.line,
            describeBasePinIssue(imagePart, resolved, issue, {
              args: inst.args,
              build: describeBuild(context),
              masked: () =>
                resolveFromVariables(imagePart, maskedScope(), escapeCharacter),
            })
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Specify a concrete tag instead of `latest` or no tag (e.g., `node:22.2.0-alpine` instead of `node`).",
  key: "docker-doctor/pin-image-version",
  message:
    "Pin images in FROM, COPY --from and RUN --mount to a specific tag or digest",
};

// How a finding names a remote source nothing verifies, or undefined when the
// source is a local path or a Git source pinned to a commit.
const describeUnverifiedSource = (
  { word, written }: StageWord,
  {
    build,
    masked,
    words,
  }: { build: string; masked: () => string | undefined; words: string }
): string | undefined => {
  const resolved = word?.text ?? written;

  const isUnverified =
    isRemoteSource(resolved) && ![resolved, written].some(isPinnedGitSource);

  if (!isUnverified) {
    return undefined;
  }

  return resolved === written
    ? quotePart(written, words)
    : `${quotePart(written, words)}, which resolves to ${quoteResolved(written, { masked, text: resolved, whole: words })} ${build},`;
};

export const noAddRemote: DockerfileRule = {
  category: "Security",
  check(instructions, file, context) {
    const options = buildOptions(context);

    const adds = resolveStages(instructions, options).flatMap(
      (stage) => stage.adds
    );

    const maskedAdds = resolveMasked(
      { build: context?.build, instructions, options },
      adds,
      (...masked) => resolveStages(...masked).flatMap((stage) => stage.adds)
    );

    const build = describeBuild(context);

    return adds.flatMap(({ checksum, line, sources }, addIndex) => {
      const hasFlag = checksum !== undefined;

      // BuildKit checks nothing when the value is empty.
      if (hasFlag && checksum?.text !== "") {
        return [];
      }

      const words = sources.map(({ written }) => written).join(" ");

      const subject = sources
        .map((source, index) =>
          describeUnverifiedSource(source, {
            build,
            masked: () => maskedAdds()[addIndex]?.sources[index]?.word?.text,
            words,
          })
        )
        .find((described) => described !== undefined);

      return subject === undefined
        ? []
        : [
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `ADD instruction downloads ${subject} ${hasFlag ? "with an empty" : "without"} --checksum, so nothing verifies its content.`,
              this.help,
              line
            ),
          ];
    });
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

export const isTrustedFrontend = (syntax: string): boolean => {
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
          `Dockerfile selects BuildKit frontend ${quoteText(syntax.value)}. A frontend runs with access to the build, so an untrusted one can read or change what it builds.`,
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
  pinImageVersion,
  noUnsafeBuildFeatures,
]);

export const securityRules = [
  noRootUser,
  noSecretsInEnv,
  pinImageVersion,
  noAddRemote,
  noUnsafeBuildFeatures,
];
