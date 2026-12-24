import { PRINTERS } from "../parsers/printed-commands";
import { baseName, optionWordCount } from "../parsers/run-commands";

export interface PackageCommand {
  /** The name as the command has it, such as `apt` or `apt-get`. */
  manager: string;
  /** What the manager does, such as `install` or `group install`. */
  verb: string;
  /** Every word behind the name of the manager. */
  words: string[];
}

// Options whose value is the next word, as listed in apt-get(8), apk(8),
// apk-add(8) and in the command reference of dnf. `apk add --virtual .build-deps
// gcc` names a group, not a package.
const APT_VALUE_OPTIONS = new Set([
  "-a",
  "--host-architecture",
  "-c",
  "--config-file",
  "-o",
  "--option",
  "-P",
  "--build-profiles",
  "-t",
  "--target-release",
  "--default-release",
  "--with-source",
]);

const APK_VALUE_OPTIONS = new Set([
  "--arch",
  "--cache-dir",
  "--cache-max-age",
  "--keys-dir",
  "-p",
  "--root",
  "--repositories-file",
  "-X",
  "--repository",
  "--repository-config",
  "--timeout",
  "-t",
  "--virtual",
]);

const DNF_VALUE_OPTIONS = new Set([
  "-c",
  "--config",
  "-d",
  "--debuglevel",
  "-e",
  "--errorlevel",
  "-R",
  "--randomwait",
  "-x",
  "--advisory",
  "--bz",
  "--color",
  "--comment",
  "--cve",
  "--destdir",
  "--disableexcludes",
  "--disableexcludepkgs",
  "--disableplugin",
  "--disablerepo",
  "--downloaddir",
  "--enableplugin",
  "--enablerepo",
  "--exclude",
  "--excludepkgs",
  "--forcearch",
  "--installroot",
  "--releasever",
  "--repo",
  "--repofrompath",
  "--repoid",
  "--rpmverbosity",
  "--sec-severity",
  "--setopt",
]);

const VALUE_OPTIONS = new Map<string, ReadonlySet<string>>([
  ["apk", APK_VALUE_OPTIONS],
  ["apt", APT_VALUE_OPTIONS],
  ["apt-get", APT_VALUE_OPTIONS],
  ["dnf", DNF_VALUE_OPTIONS],
  ["dnf5", DNF_VALUE_OPTIONS],
  ["microdnf", DNF_VALUE_OPTIONS],
  ["yum", DNF_VALUE_OPTIONS],
]);

// `dnf group install` and `dnf module install` name what they do in two words.
const TWO_WORD_VERBS = new Set(["group", "groups", "module"]);

/** How many words the option takes, its value included. */
export const packageOptionWidth = (manager: string, option: string): number =>
  optionWordCount(option, VALUE_OPTIONS.get(manager) ?? new Set());

// The index of the first word from `start` on that is no option and no value.
const skipOptions = (
  words: string[],
  start: number,
  manager: string
): number => {
  let index = start;

  while (words[index]?.startsWith("-")) {
    index += packageOptionWidth(manager, words[index]);
  }

  return index;
};

/**
 * Reads the command of a package manager. The name may stand behind words that
 * run it, as in `$SUDO apt-get update` or `retry 3 apt-get update`.
 */
export const readPackageCommand = (
  words: string[]
): PackageCommand | undefined => {
  let at = PRINTERS.has(words[0] ?? "")
    ? -1
    : words.findIndex((word) => VALUE_OPTIONS.has(baseName(word)));

  while (at !== -1) {
    const manager = baseName(words[at]);
    const verbAt = skipOptions(words, at + 1, manager);
    const verb = words[verbAt];

    if (verb === undefined) {
      return undefined;
    }

    if (!VALUE_OPTIONS.has(baseName(verb))) {
      const second = TWO_WORD_VERBS.has(verb)
        ? words[skipOptions(words, verbAt + 1, manager)]
        : undefined;

      return {
        manager,
        verb: second === undefined ? verb : `${verb} ${second}`,
        words: words.slice(at + 1),
      };
    }

    at = verbAt;
  }

  return undefined;
};

export const readPackageCommands = (commands: string[][]): PackageCommand[] =>
  commands.flatMap((words) => readPackageCommand(words) ?? []);

export const isApt = ({ manager }: PackageCommand): boolean =>
  manager === "apt" || manager === "apt-get";

const APT_INSTALL_RE =
  /(?<![\w-])(?<manager>apt(?:-get)?)(?:\s+-\S+)*\s+install(?![\w-])/u;

export const aptInstallManager = (text: string): string | undefined =>
  APT_INSTALL_RE.exec(text)?.groups?.manager;
