import { baseName, readRunScript } from "../parsers/run-commands";
import type { RunCommand } from "../parsers/run-commands";
import { visitWithVariables } from "../parsers/stage-variables";
import type { StageVariables } from "../parsers/stage-variables";
import type { DockerfileInstruction } from "../types/index";
import { findRemoves, isSameOrAbove, unshippedTargets } from "./package-cache";

const PIP_RE = /^pip(?:3(?:\.\d+)?)?$/u;
const PYTHON_RE = /^python(?:3(?:\.\d+)?)?$/u;

// The words behind the name in `pip install flask` and `python3 -m pip install
// flask`.
const pipWords = ([program = "", ...args]: string[]): string[] | undefined => {
  if (PIP_RE.test(baseName(program))) {
    return args;
  }

  const moduleAt = PYTHON_RE.test(baseName(program)) ? args.indexOf("-m") : -1;

  return moduleAt !== -1 && args[moduleAt + 1] === "pip"
    ? args.slice(moduleAt + 2)
    : undefined;
};

const UNCACHED_OPTIONS = new Set(["--dry-run", "--help", "--no-index", "-h"]);

// pip takes the start of an option for the whole, as in `--no-cache`.
const isUncached = (word: string): boolean =>
  UNCACHED_OPTIONS.has(word) ||
  word.startsWith("--no-cache") ||
  word.startsWith("--cache-dir");

const fillsCache = (words: string[]): boolean =>
  words.includes("install") && !words.some(isUncached);

const purgesCache = ([noun, verb]: string[]): boolean =>
  noun === "cache" && verb === "purge";

const CACHE_DIR = "/root/.cache/pip";
const CACHE_PATH_RE = /(?:^|\/)(?:\.cache|pip)(?:\/|\*|$)/u;
const HOME_RE = /^(?:~|\$HOME|\$\{HOME\}|\/home\/[^/]+)(?=\/|$)/u;

// `rm -rf ~/.cache` and `find /root/.cache -mindepth 1 -delete`. With `knowsPath`,
// the name may come from the output of a `pip cache dir` in front of it.
const removesCache = (
  { patterns, words }: RunCommand,
  knowsPath: boolean
): boolean => {
  const program = baseName(words[0] ?? "");

  if (program === "find") {
    return findRemoves(
      patterns.slice(1).map((word) => word.replace(HOME_RE, "/root")),
      [CACHE_DIR]
    );
  }

  return (
    program === "rm" &&
    (knowsPath || words.some((word) => CACHE_PATH_RE.test(word)))
  );
};

const printsPath = ([noun, verb]: string[]): boolean =>
  noun === "cache" && verb === "dir";

// With one of these, pip keeps no cache or keeps it in a place that only the
// author knows.
const CACHE_VARIABLES = ["PIP_CACHE_DIR", "PIP_NO_CACHE_DIR", "XDG_CACHE_HOME"];

const CACHE_ASSIGNMENT_RE = new RegExp(
  `^(?:${CACHE_VARIABLES.join("|")})=`,
  "u"
);

const setsCacheVariable = (words: string[]): boolean =>
  words.some((word) => CACHE_ASSIGNMENT_RE.test(word));

const leavesCache = (
  inst: DockerfileInstruction,
  variables: StageVariables
): boolean => {
  if (
    CACHE_VARIABLES.some((name) => variables.get(name) !== undefined) ||
    unshippedTargets(inst, variables.expand).some(
      (target) => CACHE_PATH_RE.test(target) || isSameOrAbove(target, CACHE_DIR)
    )
  ) {
    return false;
  }

  const { commands, hasFunction } = readRunScript(inst);
  let isFilled = false;
  let isCleaned = false;
  let knowsPath = false;

  for (const command of commands) {
    const { assignments, words } = command;
    const pip = pipWords(words);

    knowsPath ||= pip !== undefined && printsPath(pip);

    if (words[0] === "export" && setsCacheVariable(words)) {
      return false;
    }

    if (pip !== undefined && fillsCache(pip)) {
      isFilled ||= !setsCacheVariable(assignments);
    } else if (removesCache(command, knowsPath) || (pip && purgesCache(pip))) {
      isFilled = false;
      isCleaned = true;
    }
  }

  return isFilled && !(hasFunction && isCleaned);
};

// `pip config set global.no-cache-dir true`, or a pip.conf that a COPY brings.
const PIP_CONFIG_RE = /pip\.(?:conf|ini)|pip[\d.]*\s+config\s/u;

/** The RUNs that leave the cache of pip in their layer. */
export const pipCacheRuns = (
  instructions: DockerfileInstruction[]
): ReadonlySet<DockerfileInstruction> => {
  const runs = new Set<DockerfileInstruction>();

  if (instructions.some(({ args }) => PIP_CONFIG_RE.test(args))) {
    return runs;
  }

  visitWithVariables(instructions, (inst, variables) => {
    if (inst.instruction === "RUN" && leavesCache(inst, variables)) {
      runs.add(inst);
    }
  });

  return runs;
};
