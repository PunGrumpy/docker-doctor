import type { DockerfileInstruction } from "../types/index";
import type { Scope, Variable } from "./expand-word";
import { expandWord, toVariable } from "./expand-word";
import { GO_SPACE_RE, trimGoSpace } from "./go-space";
import { toTriggerInstruction } from "./onbuild-trigger";

/**
 * The arguments a build passes, as with `--build-arg`. Null is one that it
 * passes with a value nobody knows yet. As in a build, one that no `ARG`
 * declares does nothing.
 */
export type BuildArgs = ReadonlyMap<string, string | null>;

export interface BuildOptions {
  buildArgs?: BuildArgs;
  // The character that `# escape=` sets.
  escapeCharacter?: string;
}

const DEFAULT_ESCAPE = "\\";

// BuildKit sets these before the first FROM of every build, never empty.
const PLATFORM_ARGS = [
  "BUILDARCH",
  "BUILDOS",
  "BUILDPLATFORM",
  "TARGETARCH",
  "TARGETOS",
  "TARGETPLATFORM",
  "TARGETSTAGE",
] as const;

// It sets these too, but to an empty value on a platform that has no variant
// and no version, such as linux/amd64.
const PLATFORM_DETAIL_ARGS = [
  "BUILDOSVERSION",
  "BUILDVARIANT",
  "TARGETOSVERSION",
  "TARGETVARIANT",
] as const;

const BLANKS_RE = /[\t\v\f\r ]+/u;

// The words of an ENV or ARG with their quotes, as `parseWords` splits them in
// BuildKit's parser/line_parsers.go. The escape character protects nothing in
// single quotes.
const splitRawWords = (text: string, escapeCharacter: string): string[] => {
  const words: string[] = [];
  let start = -1;
  let quote = "";

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const isBlank = quote === "" && GO_SPACE_RE.test(char);

    if (isBlank && start !== -1) {
      words.push(text.slice(start, index));
      start = -1;
    } else if (!isBlank && start === -1) {
      start = index;
    }

    if (char === escapeCharacter && quote !== "'") {
      index += 1;
    } else if (char === quote) {
      quote = "";
    } else if (quote === "" && (char === "'" || char === '"')) {
      quote = char;
    }
  }

  return start === -1 ? words : [...words, text.slice(start)];
};

// The base image may set a variable that the file only uses, as the Jupyter
// images set the one in `USER ${NB_UID}`.
const SET_BY_BASE_IMAGE: Variable = { state: "unset" };

/**
 * The variables of a build. A file can build many stages on one and each on the
 * one before, so they share a scope that goes back to where a stage began.
 */
export class BuildScope implements Scope {
  // Undefined for a scope that no image adds to.
  readonly #declaredNames: ReadonlySet<string> | undefined;
  // What each change replaced.
  readonly #replaced: [name: string, variable: Variable | undefined][] = [];
  readonly #variables = new Map<string, Variable>();

  /**
   * `declaredNames` are the names that the file declares anywhere. One of them
   * that is not in scope is a mistake, and is empty in the build.
   */
  constructor(declaredNames?: ReadonlySet<string>) {
    this.#declaredNames = declaredNames;
  }

  get(name: string): Variable | undefined {
    const variable = this.#variables.get(name);

    return variable === undefined && this.#declaredNames?.has(name) === false
      ? SET_BY_BASE_IMAGE
      : variable;
  }

  set(name: string, variable: Variable): void {
    this.#replaced.push([name, this.#variables.get(name)]);
    this.#variables.set(name, variable);
  }

  /** The state that `restore` can bring back. */
  mark(): number {
    return this.#replaced.length;
  }

  restore(mark: number): void {
    for (const [name, variable] of this.#replaced.splice(mark).toReversed()) {
      if (variable === undefined) {
        this.#variables.delete(name);
      } else {
        this.#variables.set(name, variable);
      }
    }
  }
}

const passedVariable = (value: string | null): Variable =>
  value === null
    ? { state: "set" }
    : toVariable({ isEmpty: value === "", known: value.length, text: value });

/** Expands a word with the escape character of the file. */
export const expandIn = (
  word: string,
  scope: Scope,
  { escapeCharacter = DEFAULT_ESCAPE }: BuildOptions
): ReturnType<typeof expandWord> => expandWord(word, scope, escapeCharacter);

/**
 * Runs an `ARG`, whose words see the ones before them. `globalScope` holds what
 * a bare `ARG NAME` in a stage brings in.
 */
export const declareArgs = (
  args: string,
  scope: BuildScope,
  options: BuildOptions,
  globalScope?: Scope
): void => {
  const { buildArgs, escapeCharacter = DEFAULT_ESCAPE } = options;

  for (const word of splitRawWords(args, escapeCharacter)) {
    const [name] = word.split("=", 1);
    const passed = buildArgs?.get(name);

    if (passed !== undefined) {
      scope.set(name, passedVariable(passed));
    } else if (name.length < word.length) {
      const value = expandIn(word.slice(name.length + 1), scope, options);

      scope.set(name, toVariable(value));
    } else {
      const inherited = globalScope?.get(name);

      // With no value anywhere, an earlier one stays.
      if (inherited !== undefined && inherited.state !== "unset") {
        scope.set(name, inherited);
      } else if (scope.get(name) === undefined) {
        scope.set(name, { state: "unset" });
      }
    }
  }
};

const readEnvPairs = (args: string, escapeCharacter: string): string[][] => {
  const words = splitRawWords(args, escapeCharacter);

  const [first = "="] = words;

  if (!first.includes("=")) {
    const text = trimGoSpace(args);
    const [name] = text.split(BLANKS_RE, 1);

    return [[name, text.slice(name.length).replace(BLANKS_RE, "")]];
  }

  return words.map((word) => {
    const [name] = word.split("=", 1);

    return [name, word.slice(name.length + 1)];
  });
};

/** Runs an `ENV`, whose words all see the values from before it. */
export const setEnv = (
  args: string,
  scope: BuildScope,
  options: BuildOptions
): void => {
  const { escapeCharacter = DEFAULT_ESCAPE } = options;

  const variables = readEnvPairs(args, escapeCharacter).map(
    ([name, value]) =>
      [expandIn(name, scope, options), expandIn(value, scope, options)] as const
  );

  for (const [name, value] of variables) {
    if (name !== null) {
      scope.set(name.text, toVariable(value));
    }
  }
};

/** The names of every `ARG` and `ENV` of the file, in any stage or trigger. */
export const collectDeclaredNames = (
  instructions: readonly DockerfileInstruction[],
  { escapeCharacter = DEFAULT_ESCAPE }: BuildOptions
): Set<string> => {
  const names = new Set<string>();

  for (const inst of instructions) {
    const { args, instruction } = toTriggerInstruction(inst) ?? inst;

    if (instruction === "ARG") {
      for (const word of splitRawWords(args, escapeCharacter)) {
        names.add(word.split("=", 1)[0]);
      }
    } else if (instruction === "ENV") {
      for (const [name] of readEnvPairs(args, escapeCharacter)) {
        names.add(name);
      }
    }
  }

  return names;
};

/** What a FROM line can use: the ARGs above the first one. */
export const readGlobalScope = (
  instructions: readonly DockerfileInstruction[],
  options: BuildOptions = {}
): BuildScope => {
  const scope = new BuildScope();

  for (const name of PLATFORM_ARGS) {
    scope.set(name, { state: "set" });
  }

  for (const name of PLATFORM_DETAIL_ARGS) {
    scope.set(name, { state: "empty" });
  }

  for (const [name, value] of options.buildArgs ?? []) {
    if (scope.get(name) !== undefined) {
      scope.set(name, passedVariable(value));
    }
  }

  for (const inst of instructions) {
    if (inst.instruction === "FROM") {
      break;
    }

    if (inst.instruction === "ARG") {
      declareArgs(inst.args, scope, options);
    }
  }

  return scope;
};
