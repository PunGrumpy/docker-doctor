import { hasText } from "../text";
import type { DockerfileInstruction } from "../types/index";
import { splitShellWords } from "./shell-words";

export interface ImageRef {
  registry?: string;
  name: string;
  tag?: string;
  digest?: string;
  isVariable: boolean;
}

export const parseImageRef = (ref: string): ImageRef => {
  // `$` is not valid in an image reference, so any `$` means a build
  // argument or Compose interpolation. `node:$NODE_VERSION` counts as much
  // as `node:${NODE_VERSION}`.
  if (ref.includes("$")) {
    return { isVariable: true, name: ref };
  }

  let remainder = ref;
  let digest: string | undefined;

  const atIndex = remainder.indexOf("@");

  if (atIndex !== -1) {
    digest = remainder.slice(atIndex + 1);
    remainder = remainder.slice(0, atIndex);
  }

  let tag: string | undefined;
  const lastColonIndex = remainder.lastIndexOf(":");
  const lastSlashIndex = remainder.lastIndexOf("/");

  if (lastColonIndex !== -1 && lastColonIndex > lastSlashIndex) {
    tag = remainder.slice(lastColonIndex + 1);
    remainder = remainder.slice(0, lastColonIndex);
  }

  let registry: string | undefined;
  const firstSlashIndex = remainder.indexOf("/");

  if (firstSlashIndex !== -1) {
    const firstSegment = remainder.slice(0, firstSlashIndex);

    if (
      firstSegment.includes(".") ||
      firstSegment.includes(":") ||
      firstSegment === "localhost"
    ) {
      registry = firstSegment;
      remainder = remainder.slice(firstSlashIndex + 1);
    }
  }

  return {
    digest,
    isVariable: false,
    name: remainder,
    registry,
    tag,
  };
};

/**
 * Docker Hardened Images (free catalog since Dec 2025) are pulled from the
 * dhi.io registry. Enterprise mirrors live under a plain Docker Hub org
 * namespace and cannot be recognized from the ref alone, so they keep the
 * default rule behavior.
 */
export const isHardenedImage = (imagePart: string): boolean =>
  imagePart.toLowerCase().startsWith("dhi.io/");

/**
 * DHI runtime variants ship no shell or package manager and run as a
 * nonroot user by default. The `-dev` variants keep a shell for build
 * stages and are not assumed to be nonroot.
 */
export const isHardenedRuntimeImage = (imagePart: string): boolean => {
  if (!isHardenedImage(imagePart)) {
    return false;
  }

  const { tag } = parseImageRef(imagePart);

  return !(tag === "dev" || tag?.endsWith("-dev") === true);
};

const DOCKER_HUB_REGISTRIES = new Set(["docker.io", "index.docker.io"]);

const isDockerHubRepository = (
  imagePart: string,
  repository: string
): boolean => {
  const { name, registry } = parseImageRef(imagePart);

  return (
    (registry === undefined || DOCKER_HUB_REGISTRIES.has(registry)) &&
    name.toLowerCase() === repository
  );
};

/**
 * Docker's agent sandbox templates default to `USER agent`. Registry reads on
 * 2026-11-08 found every `docker/sandbox-templates` tag running non-root.
 */
export const isDockerSandboxTemplate = (imagePart: string): boolean =>
  isDockerHubRepository(imagePart, "docker/sandbox-templates");

/**
 * The unprivileged nginx build. Registry reads on 2026-12-15 of the `latest`,
 * `1.27-alpine`, `1.29-alpine-slim`, `stable-perl` and `1.18` tags all found
 * user 101.
 */
export const isNginxUnprivileged = (imagePart: string): boolean =>
  isDockerHubRepository(imagePart, "nginxinc/nginx-unprivileged");

const DISTROLESS_NONROOT_TAG_RE = /(?:^|-)nonroot(?:-|$)/u;

/**
 * Distroless images tagged `nonroot` (also `debug-nonroot` and the
 * per-architecture `nonroot-amd64` forms) run as uid 65532.
 */
export const isDistrolessNonroot = (imagePart: string): boolean => {
  const { name, registry, tag } = parseImageRef(imagePart);

  return (
    registry === "gcr.io" &&
    name.startsWith("distroless/") &&
    tag !== undefined &&
    DISTROLESS_NONROOT_TAG_RE.test(tag)
  );
};

const CHISELED_TAG_RE = /(?:^|-)chiseled(?:-|$)/u;

/**
 * .NET images built on chiseled Ubuntu. Registry reads on 2026-12-15 of
 * chiseled 6.0, 8.0, 9.0 and 10.0 tags, with and without `-extra`, all found
 * user 1654.
 */
export const isDotnetChiseled = (imagePart: string): boolean => {
  const { name, registry, tag } = parseImageRef(imagePart);

  return (
    registry === "mcr.microsoft.com" &&
    name.startsWith("dotnet/") &&
    tag !== undefined &&
    CHISELED_TAG_RE.test(tag)
  );
};

/**
 * Why a reference would resolve differently over time: no tag at all, or
 * the mutable `latest` tag without a digest. `undefined` means the ref is
 * pinned. Shared by every pinning rule (base images, service images,
 * models) so they agree on what counts as pinned.
 */
export const mutableRefIssue = (
  ref: ImageRef
): "untagged" | "latest" | undefined => {
  if (!(hasText(ref.tag) || hasText(ref.digest))) {
    return "untagged";
  }

  if (ref.tag === "latest" && !hasText(ref.digest)) {
    return "latest";
  }

  return undefined;
};

export interface FromArgs {
  base: string | null;
  stage: string | null;
}

// FROM [--flags] <image|stage> [AS <stage>], flags in any position.
export const parseFromArgs = (args: string): FromArgs => {
  const parts = args.split(/\s+/u).filter(Boolean);
  const asIndex = parts.findIndex((p) => p.toLowerCase() === "as");
  const imageParts = asIndex === -1 ? parts : parts.slice(0, asIndex);

  return {
    base: imageParts.find((p) => !p.startsWith("--")) ?? null,
    stage: asIndex === -1 ? null : (parts[asIndex + 1] ?? null),
  };
};

// The word stops at the next `$`, so a line of unclosed `${` is not scanned
// to its end from every start.
const FROM_VARIABLE_RE =
  /\$(?:\{(?<braced>[A-Za-z_]\w*)(?:(?<operator>:?-)(?<word>[^}$]*))?\}|(?<bare>[A-Za-z_]\w*))/gu;

// BuildKit sets these in the global scope for every build, never empty, so
// a FROM line that uses one never falls back to its word.
const AUTOMATIC_PLATFORM_ARGS = new Set([
  "BUILDARCH",
  "BUILDOS",
  "BUILDPLATFORM",
  "TARGETARCH",
  "TARGETOS",
  "TARGETPLATFORM",
]);

// BuildKit sets these too, but to an empty value on a platform with no
// variant, such as linux/amd64. Without a default declared in the file they
// are read as set and empty: `:-word` uses the word, `-word` keeps the empty
// value, and a bare reference stays as written.
const PLATFORM_VARIANT_ARGS = new Set(["BUILDVARIANT", "TARGETVARIANT"]);

// Docker caps a name at 255 characters and a tag at 128, so no real reference
// is this long. Without a limit, a short file of ARGs that each repeat the one
// above it expands until memory runs out.
const MAX_REFERENCE_LENGTH = 1024;

/**
 * Replaces `$NAME`, `${NAME}`, `${NAME:-word}` and `${NAME-word}` in a FROM
 * base with what a plain `docker build` uses: the ARG default, else `word`.
 * A variable with neither stays as written, and so does a whole base that
 * would grow past MAX_REFERENCE_LENGTH.
 */
export const resolveFromVariables = (
  base: string,
  defaults: ReadonlyMap<string, string>
): string => {
  let { length } = base;

  const resolved = base.replace(
    FROM_VARIABLE_RE,
    (
      match: string,
      braced: string | undefined,
      operator: string | undefined,
      word: string | undefined,
      bare: string | undefined
    ) => {
      const name = braced ?? bare ?? "";

      if (AUTOMATIC_PLATFORM_ARGS.has(name)) {
        return match;
      }

      const isEmptyVariant =
        PLATFORM_VARIANT_ARGS.has(name) && operator !== undefined;

      const value = defaults.get(name) ?? (isEmptyVariant ? "" : undefined);

      const isUnset =
        value === undefined || (operator === ":-" && value === "");

      if (!isUnset) {
        length += value.length;

        // Past the limit the result is dropped, so stop building it.
        return length > MAX_REFERENCE_LENGTH ? "" : value;
      }

      return operator === undefined ? match : (word ?? "");
    }
  );

  return length > MAX_REFERENCE_LENGTH ? base : resolved;
};

/**
 * The defaults of the build arguments declared before the first FROM, the
 * only ones a FROM line can use. An ARG without a default is left out. As in
 * a build, a default sees only the ARGs above it, so a reference to itself or
 * to a later ARG stays as written and nothing can loop.
 */
export const collectGlobalArgDefaults = (
  instructions: readonly DockerfileInstruction[]
): Map<string, string> => {
  const defaults = new Map<string, string>();

  for (const inst of instructions) {
    if (inst.instruction === "FROM") {
      break;
    }

    if (inst.instruction === "ARG") {
      for (const word of splitShellWords(inst.args)) {
        const equalsIndex = word.indexOf("=");

        if (equalsIndex > 0) {
          defaults.set(
            word.slice(0, equalsIndex),
            resolveFromVariables(word.slice(equalsIndex + 1), defaults)
          );
        }
      }
    }
  }

  return defaults;
};

/**
 * True when applying defaults left nothing to judge: no text at all, or an
 * empty name, path segment, tag or digest, as in `${IMG:-}:7`,
 * `${REGISTRY:-}/node`, `redis:${TAG:-}` and `redis@${D:-}`, which only work
 * once the variable is set. A reference written that way with no variable
 * is judged as written.
 */
export const resolvesToNoReference = (
  written: string,
  resolved: string
): boolean => {
  if (!hasText(resolved)) {
    return true;
  }

  if (resolved === written) {
    return false;
  }

  const { digest, name, tag } = parseImageRef(resolved);

  return name.split("/").includes("") || tag === "" || digest === "";
};

// The reserved empty base, not a real image: nothing to pin a tag on, no
// distribution to slim down, and no image config to inherit. One definition
// so the rules cannot disagree about a given FROM line.
export const isScratch = (base: string | null): boolean =>
  base?.toLowerCase() === "scratch";

// Answers whether a stage name was declared on a FROM line above a given
// line. A FROM can only refer to a stage declared before it (BuildKit
// registers a stage's name after resolving its base), so
// `FROM golang AS golang` pulls the golang image. Built in one pass over the
// file, so each answer costs a map lookup instead of a walk.
export const createStageLookup = (
  instructions: DockerfileInstruction[]
): ((name: string, beforeLine: number) => boolean) => {
  const firstDeclaredAt = new Map<string, number>();

  for (const inst of instructions) {
    if (inst.instruction === "FROM") {
      const { stage } = parseFromArgs(inst.args);

      if (hasText(stage)) {
        const name = stage.toLowerCase();

        if (!firstDeclaredAt.has(name)) {
          firstDeclaredAt.set(name, inst.line);
        }
      }
    }
  }

  return (name, beforeLine) =>
    (firstDeclaredAt.get(name.toLowerCase()) ?? Number.POSITIVE_INFINITY) <
    beforeLine;
};
