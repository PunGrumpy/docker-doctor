import { collectStages, shippedStages } from "../parsers/build-stages";
import type { BuildStage } from "../parsers/build-stages";
import type { Scope } from "../parsers/expand-word";
import {
  collectGlobalArgDefaults,
  isDockerSandboxTemplate,
  isHardenedImage,
  isScratch,
  parseFromArgs,
  parseImageRef,
  resolveFromVariables,
  withoutStageName,
  resolvesToNoReference,
} from "../parsers/image-ref";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
  RuleCategory,
} from "../types/index";
import { createCommandDiagnostic, createDiagnostic } from "./create-diagnostic";
import { devDependencyRuns } from "./dev-dependencies";
import { resolveMasked } from "./masked-variables";
import {
  APK_CACHE,
  APT_CACHE,
  collectUnshippedTargets,
  DNF_CACHE,
  findCacheLeft,
} from "./package-cache";
import type { PackageCommand } from "./package-managers";
import { pipCacheRuns } from "./pip-cache";
import {
  quoteCommand,
  isBaseImage,
  quotePart,
  quoteResolved,
  quoteText,
} from "./quote-text";

const IMAGE_SIZE = "Image Size" satisfies RuleCategory;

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
): { args: string; resolved: string; written: string } | null => {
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

  return isSlim ? null : { args: from.args, resolved, written: imagePart };
};

export const preferSlimBase: DockerfileRule = {
  category: IMAGE_SIZE,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];
    const argDefaults = collectGlobalArgDefaults(instructions);

    const maskedScope = resolveMasked(
      { instructions, options: {} },
      argDefaults,
      collectGlobalArgDefaults
    );

    for (const stage of shippedStages(collectStages(instructions))) {
      const { from } = stage;
      const base = fullOsBase(stage, argDefaults);

      if (base !== null) {
        const { resolved, written } = base;
        const whole = withoutStageName(base.args);
        const quoted = `Base image ${quotePart(written, whole)}`;

        const subject =
          resolved === written
            ? quoted
            : `${quoted} resolves to ${quoteResolved(written, {
                masked: () => resolveFromVariables(written, maskedScope()),
                readsAsName: isBaseImage,
                text: resolved,
                whole,
              })} by default, which`;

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

  const shipped =
    stages.length === 0
      ? instructions
      : shippedStages(stages).flatMap((stage) => stage.instructions);

  return shipped.filter(({ instruction }) => instruction === "RUN");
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

    const pipRuns = pipCacheRuns(instructions);
    const unshipped = collectUnshippedTargets(instructions);

    for (const inst of shippedRuns(instructions)) {
      if (pipRuns.has(inst)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            "Running 'pip install' without '--no-cache-dir'. This keeps the download cache of pip inside the image layer.",
            this.help,
            inst.line
          )
        );
      }

      for (const { cache, describe } of PACKAGE_CACHES) {
        const left = findCacheLeft(inst, cache, unshipped.get(inst) ?? []);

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
  help: "For apt-get or apt, append `&& rm -rf /var/lib/apt/lists/*`. For apk, use `apk add --no-cache`. For dnf, append `&& dnf clean all`. `yum clean all` and `microdnf clean all` do the same for yum and microdnf. For pip, use `pip install --no-cache-dir`.",
  key: "docker-doctor/clean-package-cache",
  message: "Clean up package manager cache in the same RUN layer",
};

export const avoidDevDependencies: DockerfileRule = {
  category: IMAGE_SIZE,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    const stages = collectStages(instructions);
    const finalStage = stages.at(-1);
    const runs = devDependencyRuns(instructions);

    for (const stage of shippedStages(stages)) {
      for (const inst of stage.instructions) {
        if (runs.has(inst)) {
          const where =
            stage === finalStage
              ? "in the final stage"
              : `in stage ${quoteText(stage.name ?? "")}, whose layers the final stage inherits,`;

          diagnostics.push(
            createCommandDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              {
                after: ` ${where} without omitting devDependencies.`,
                before: "Running package install",
                command: quoteCommand(inst.heredocHeader ?? inst.args),
              },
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
  help: "For Node.js, run `npm prune --omit=dev` or install only production dependencies (`npm ci --omit=dev`) in the runtime stage.",
  key: "docker-doctor/avoid-dev-dependencies",
  message: "Avoid installing dev dependencies in the final stage",
};

export const imageSizeRules = [
  preferSlimBase,
  cleanPackageCache,
  avoidDevDependencies,
];
