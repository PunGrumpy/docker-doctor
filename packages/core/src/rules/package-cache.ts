import { splitBuilderFlags } from "../parsers/builder-flags";
import { PRINTERS, stringCommands } from "../parsers/printed-commands";
import { baseName, readRunScript } from "../parsers/run-commands";
import type { RunCommand } from "../parsers/run-commands";
import { visitWithVariables } from "../parsers/stage-variables";
import type { DockerfileInstruction } from "../types/index";
import {
  isApt,
  readPackageCommand,
  readPackageCommands,
} from "./package-managers";
import type { PackageCommand } from "./package-managers";

export interface PackageCache {
  /** Whether the command removes the cache itself, as `dnf clean all` does. */
  cleans: (command: PackageCommand) => boolean;
  /** Where the cache is. It is gone when one of them is. */
  dirs: readonly string[];
  /** Whether bash is the /bin/sh of the images, which knows `{dnf,yum}`. */
  expandsBraces: boolean;
  /** Whether the command writes to the cache. */
  fills: (command: PackageCommand) => boolean;
  /** Whether the cache has no directory that `rm` without `-r` would leave. */
  isFlat: boolean;
  /** The verb to name when more than one command fills the cache. */
  mainVerb: string;
  /** Whether a command in a string counts, as in `eval "apt-get update"`. */
  readsStrings: boolean;
}

const MOUNT_FLAG = "--mount=";
const MOUNT_TARGET_KEYS = new Set(["destination", "dst", "target"]);
const UNSHIPPED_MOUNTS = new Set(["type=cache", "type=tmpfs"]);

/**
 * The directories of a cache mount or a tmpfs. They are not in the layer, so
 * nothing has to be removed there. Docker's own apt example relies on that.
 * BuildKit fills the variables of a `target` in, which is what `expand` does.
 */
export const unshippedTargets = (
  inst: DockerfileInstruction,
  expand: (text: string) => string
): string[] => {
  const targets: string[] = [];

  for (const flag of splitBuilderFlags(inst.args, "\\").flags) {
    const options = flag.startsWith(MOUNT_FLAG)
      ? flag.slice(MOUNT_FLAG.length).split(",")
      : [];

    if (options.some((option) => UNSHIPPED_MOUNTS.has(option))) {
      for (const option of options) {
        const equalsAt = option.indexOf("=");

        if (MOUNT_TARGET_KEYS.has(option.slice(0, equalsAt))) {
          targets.push(expand(option.slice(equalsAt + 1)));
        }
      }
    }
  }

  return targets;
};

/** The same for each RUN of a file that has any. */
export const collectUnshippedTargets = (
  instructions: DockerfileInstruction[]
): ReadonlyMap<DockerfileInstruction, readonly string[]> => {
  const targets = new Map<DockerfileInstruction, readonly string[]>();

  visitWithVariables(instructions, (inst, { expand }) => {
    if (inst.instruction === "RUN" && inst.args.includes(MOUNT_FLAG)) {
      targets.set(inst, unshippedTargets(inst, expand));
    }
  });

  return targets;
};

const segmentsOf = (path: string): string[] => path.split("/").filter(Boolean);

export const isSameOrAbove = (path: string, dir: string): boolean => {
  const parent = segmentsOf(path);
  const segments = segmentsOf(dir);

  return (
    path.startsWith("/") &&
    parent.length <= segments.length &&
    parent.every((segment, index) => segment === segments[index])
  );
};

const GLOB_RE = /[*?[]/u;
const STAR_RE = /^(?<head>[^*?[{]*)\*(?<tail>[^*?[{]*)$/u;

const matchesSegment = (pattern: string, segment: string): boolean => {
  if (pattern === segment) {
    return true;
  }

  const groups = STAR_RE.exec(pattern)?.groups;

  return (
    groups !== undefined &&
    segment.length >= groups.head.length + groups.tail.length &&
    segment.startsWith(groups.head) &&
    segment.endsWith(groups.tail)
  );
};

// How a removed path stands to a directory: it takes the directory with it, only
// what the directory holds, or a part that leaves the rest where it is.
const removedPart = (
  pattern: string,
  dir: string
): "all" | "content" | "none" => {
  const removed = segmentsOf(pattern);
  const segments = segmentsOf(dir);

  if (
    !pattern.startsWith("/") ||
    removed.length > segments.length + 1 ||
    !segments.every(
      (segment, index) =>
        index >= removed.length || matchesSegment(removed[index], segment)
    )
  ) {
    return "none";
  }

  if (removed.length <= segments.length) {
    return "all";
  }

  return GLOB_RE.test(removed.at(-1) ?? "") ? "content" : "none";
};

// Longer words are left alone, so that a hostile list stays cheap.
const MAX_BRACE_WORD_LENGTH = 256;

// `/var/cache/{dnf,yum}` is two operands in bash, the /bin/sh of the images
// that have dnf. The dash of Debian does not expand it.
const expandBraces = (word: string): string[] => {
  const open = word.indexOf("{");
  const close = word.indexOf("}", open);

  if (open === -1 || close === -1 || word.length > MAX_BRACE_WORD_LENGTH) {
    return [word];
  }

  const head = word.slice(0, open);
  const tail = word.slice(close + 1);

  return word
    .slice(open + 1, close)
    .split(",")
    .map((item) => `${head}${item}${tail}`);
};

const SHORT_RECURSIVE_RE = /^-[a-z]*r/iu;

const isRecursiveOption = (word: string): boolean =>
  word === "--recursive" ||
  (!word.startsWith("--") && SHORT_RECURSIVE_RE.test(word));

const rmRemoves = (words: string[], cache: PackageCache): boolean => {
  const isRecursive = words.some((word) => isRecursiveOption(word));

  return words
    .flatMap((word) => (cache.expandsBraces ? expandBraces(word) : [word]))
    .some((word) =>
      cache.dirs.some((dir) => {
        const part = removedPart(word, dir);

        return isRecursive
          ? part !== "none"
          : cache.isFlat && part === "content";
      })
    );
};

const FIND_ACTIONS = new Set(["-exec", "-execdir"]);

// Options of `find` that choose no file by its name, its age or its size.
const FIND_ALL_OPTIONS = new Set([
  "-delete",
  "-depth",
  "-maxdepth",
  "-mindepth",
  "-mount",
  "-type",
  "-xdev",
]);

// `find /var/lib/apt/lists -mindepth 1 -delete`. Above the cache, a test such as
// `-name "*.log"` may leave it alone.
export const findRemoves = (
  words: string[],
  dirs: readonly string[]
): boolean => {
  const actionAt = words.findIndex((word) => FIND_ACTIONS.has(word));
  const tests = actionAt === -1 ? words : words.slice(0, actionAt);

  const removes =
    tests.includes("-delete") ||
    (actionAt !== -1 && baseName(words[actionAt + 1] ?? "") === "rm");

  const takesAll = tests.every(
    (word) => !word.startsWith("-") || FIND_ALL_OPTIONS.has(word)
  );

  return (
    removes &&
    tests.some(
      (word) =>
        word.startsWith("/") &&
        dirs.some(
          (dir) =>
            removedPart(word, dir) !== "none" &&
            (takesAll || isSameOrAbove(dir, word))
        )
    )
  );
};

const removesCache = (
  { patterns, words }: RunCommand,
  cache: PackageCache
): boolean => {
  const [program = ""] = words;

  if (PRINTERS.has(program)) {
    return false;
  }

  if (baseName(program) === "find") {
    return findRemoves(patterns.slice(1), cache.dirs);
  }

  const at = words.findIndex((word) => baseName(word) === "rm");

  return at !== -1 && rmRemoves(patterns.slice(at + 1), cache);
};

/**
 * The command of a RUN that leaves the cache in the layer, or undefined when
 * there is none. A cleanup in front of it does not count, as the command fills
 * the cache again. In a RUN with a function no order is known, so there it does.
 */
export const findCacheLeft = (
  inst: DockerfileInstruction,
  cache: PackageCache,
  unshipped: readonly string[]
): PackageCommand | undefined => {
  const { commands, hasFunction } = readRunScript(inst);
  let left: PackageCommand[] = [];
  let hasCommand = false;
  let isCleaned = false;

  for (const command of commands) {
    const read = readPackageCommand(command.words);

    if (read !== undefined && cache.fills(read)) {
      left.push(read);
      hasCommand = true;
    } else if (
      (read !== undefined && cache.cleans(read)) ||
      removesCache(command, cache)
    ) {
      left = [];
      isCleaned = true;
    }
  }

  if (!hasCommand && cache.readsStrings) {
    left = readPackageCommands(stringCommands(inst)).filter((command) =>
      cache.fills(command)
    );
  }

  const isCleanedInAnyOrder = isCleaned && (hasFunction || !hasCommand);

  if (
    left.length === 0 ||
    isCleanedInAnyOrder ||
    unshipped.some((target) =>
      cache.dirs.some((dir) => isSameOrAbove(target, dir))
    )
  ) {
    return undefined;
  }

  return left.findLast(({ verb }) => verb === cache.mainVerb) ?? left.at(-1);
};

const APT_FILLING_VERBS = new Set([
  "build-dep",
  "dist-upgrade",
  "dselect-upgrade",
  "full-upgrade",
  "install",
  "reinstall",
  "satisfy",
  "upgrade",
]);

export const APT_CACHE: PackageCache = {
  // apt-get(8): `distclean` also removes the package lists, `clean` does not.
  cleans: (command) =>
    isApt(command) &&
    (command.verb === "distclean" || command.verb === "dist-clean"),
  // A cache mount on `/var/cache/apt` alone leaves the lists in the layer.
  dirs: ["/var/lib/apt/lists"],
  expandsBraces: false,
  fills: (command) => isApt(command) && APT_FILLING_VERBS.has(command.verb),
  isFlat: true,
  mainVerb: "install",
  readsStrings: true,
};

const APK_FILLING_VERBS = new Set(["add", "fix", "update", "upgrade"]);

// Without the network, apk fetches no index and no package that it could keep.
const APK_CACHELESS_OPTIONS = ["--no-cache", "--no-network"];

export const APK_CACHE: PackageCache = {
  cleans: () => false,
  dirs: ["/var/cache/apk", "/etc/apk/cache"],
  expandsBraces: false,
  fills: ({ manager, verb, words }) =>
    manager === "apk" &&
    APK_FILLING_VERBS.has(verb) &&
    !APK_CACHELESS_OPTIONS.some((option) => words.includes(option)),
  isFlat: true,
  mainVerb: "add",
  readsStrings: false,
};

const DNF_MANAGERS = new Set(["dnf", "dnf5", "microdnf", "yum"]);

const DNF_FILLING_VERBS = new Set([
  "builddep",
  "distro-sync",
  "downgrade",
  "group install",
  "group update",
  "group upgrade",
  "groupinstall",
  "groupupdate",
  "install",
  "localinstall",
  "makecache",
  "module install",
  "reinstall",
  "swap",
  "update",
  "update-minimal",
  "upgrade",
  "upgrade-minimal",
]);

// yum is dnf on current systems, and microdnf and dnf5 share its subcommands.
export const DNF_CACHE: PackageCache = {
  cleans: ({ manager, words }) => {
    const at = DNF_MANAGERS.has(manager) ? words.indexOf("clean") : -1;

    return at !== -1 && words.includes("all", at);
  },
  // dnf, yum, and the dnf5 of current Fedora.
  dirs: ["/var/cache/dnf", "/var/cache/yum", "/var/cache/libdnf5"],
  expandsBraces: true,
  fills: ({ manager, verb }) =>
    DNF_MANAGERS.has(manager) && DNF_FILLING_VERBS.has(verb),
  isFlat: false,
  mainVerb: "install",
  readsStrings: false,
};
