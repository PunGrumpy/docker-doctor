import { DEFAULT_ESCAPE } from "../parsers/dockerfile-directives";
import { splitEnvWords } from "../parsers/env-words";
import { parseFromArgs } from "../parsers/image-ref";
import { readOnbuildTrigger } from "../parsers/onbuild-trigger";
import type { DockerfileInstruction, DockerfileRule } from "../types/index";
import type { EnvSecret } from "./env-secrets";
import { readEnvSecrets } from "./env-secrets";

// A variable that an ENV or ARG sets.
interface Declaration {
  key: string;
  line: number;
  /** The variables that its value refers to. */
  sources: readonly Declaration[];
  text: string;
}

type Scope = Map<string, Declaration>;

/** What an ENV or ARG holds, read with the lines around it. */
export interface EnvFacts {
  /** The variables it sets whose text is a part of a secret in another line. */
  leaked: Set<string>;
  secrets: readonly EnvSecret[];
  /** The values of the variables it refers to. */
  values: ReadonlyMap<string, string>;
}

type FactsByLine = Map<number, EnvFacts>;

export type ScanContext = NonNullable<Parameters<DockerfileRule["check"]>[2]>;

// A longer value counts as unknown, so a chain such as `B=$A$A` above `C=$B$B` does not
// double without end. The second limit keeps a chain of stages linear.
const MAX_VALUE_LENGTH = 256;
const MAX_INHERITED = 200;

interface Scopes {
  /** Sets a variable from the next line on, or forgets it without a declaration. */
  declare: (key: string, declaration?: Declaration) => void;
  /** Takes over an ARG from above the first FROM. */
  inherit: (key: string) => void;
  lookup: (name: string) => Declaration | undefined;
  openStage: (args: string) => void;
}

const createScopes = (): Scopes => {
  const globals: Scope = new Map();
  const stages = new Map<string, Scope>();
  let scope = globals;

  return {
    // In the lines below it an ARG replaces an ENV of the same name (BuildKit's
    // `dispatchArg`), although the container gets the value of the ENV.
    declare: (key, declaration) => {
      if (declaration === undefined) {
        scope.delete(key);
      } else {
        scope.set(key, declaration);
      }
    },
    inherit: (key) => {
      const inherited = globals.get(key);

      if (inherited !== undefined) {
        scope.set(key, inherited);
      }
    },
    lookup: (name) => scope.get(name),
    openStage: (args) => {
      const { base, stage } = parseFromArgs(args);
      const parent = stages.get(base?.toLowerCase() ?? "");
      const isShort = parent !== undefined && parent.size <= MAX_INHERITED;

      scope = new Map(isShort ? parent : []);

      if (stage !== null) {
        stages.set(stage.toLowerCase(), scope);
      }
    },
  };
};

// Marks the variables that a secret is made of, down to the first ones.
const markLeaked = (
  declarations: Iterable<Declaration>,
  facts: FactsByLine
): void => {
  const open = [...declarations];

  for (
    let declaration = open.pop();
    declaration !== undefined;
    declaration = open.pop()
  ) {
    const { key, line, sources } = declaration;
    const leaked = facts.get(line)?.leaked;

    if (leaked?.has(key) === false) {
      leaked.add(key);
      open.push(...sources);
    }
  }
};

const SETS_VARIABLES: ReadonlySet<string> = new Set(["ARG", "ENV"]);

interface Setting {
  args: string;
  instruction: string;
}

// The ENV or ARG that an instruction is, or has as the trigger of an ONBUILD.
const readSetting = ({
  args,
  instruction,
}: DockerfileInstruction): Setting | null => {
  const setting =
    instruction === "ONBUILD"
      ? readOnbuildTrigger(args.trimEnd())
      : { args, instruction };

  return SETS_VARIABLES.has(setting?.instruction ?? "") ? setting : null;
};

const createEnvFacts = (
  instructions: readonly DockerfileInstruction[]
): FactsByLine => {
  const facts: FactsByLine = new Map();
  const scopes = createScopes();

  const readLine = (
    { args, instruction }: Setting,
    line: number,
    escapeCharacter: string
  ): (() => void)[] => {
    const values = new Map<string, string>();

    const lookup = (name: string): string | undefined => {
      const text = scopes.lookup(name)?.text;

      if (text !== undefined) {
        values.set(name, text);
      }

      return text;
    };

    const variables = readEnvSecrets(instruction, args, {
      escapeCharacter,
      lookup,
    });

    facts.set(line, {
      leaked: new Set(),
      secrets: variables.flatMap(({ secrets }) => secrets),
      values,
    });

    return variables.map(({ key, names, secrets, text }) => {
      const sources = [...names].flatMap((name) => scopes.lookup(name) ?? []);
      const isKnown = secrets.length === 0 && text.length <= MAX_VALUE_LENGTH;

      if (secrets.length > 0) {
        markLeaked(sources, facts);
      }

      return () => {
        scopes.declare(key, isKnown ? { key, line, sources, text } : undefined);
      };
    });
  };

  for (const inst of instructions) {
    const { args, escapeCharacter = DEFAULT_ESCAPE, instruction, line } = inst;
    const setting = readSetting(inst);

    if (instruction === "FROM") {
      scopes.openStage(args);
    }

    // The runner lists the trigger of an ONBUILD as an instruction of its own too.
    if (setting !== null && !facts.has(line)) {
      const declarations = readLine(setting, line, escapeCharacter);

      // A line sees the values from above it, and a trigger runs in another build.
      if (instruction !== "ONBUILD") {
        for (const setVariable of declarations) {
          setVariable();
        }
      }

      if (instruction === "ARG") {
        for (const { end, start } of splitEnvWords(args, escapeCharacter)) {
          scopes.inherit(args.slice(start, end));
        }
      }
    }
  }

  return facts;
};

// The facts that the rules of one scan share, by the context that they all get.
const scans = new WeakMap<
  ScanContext,
  Map<readonly DockerfileInstruction[], FactsByLine>
>();

/**
 * Lets the rules that get this context share what they read. Each scan needs a context of
 * its own, as the instructions can change before the next one.
 */
export const shareFacts = (context: ScanContext): ScanContext => {
  scans.set(context, new Map());

  return context;
};

/**
 * What each ENV and ARG holds, by its line, with each variable at the value that the
 * file gives it. A variable whose own line has a secret counts as unknown below it, so
 * one secret has one finding.
 */
export const readEnvFacts = (
  instructions: readonly DockerfileInstruction[],
  context: ScanContext = {}
): FactsByLine => {
  const known = scans.get(context);
  const facts = known?.get(instructions) ?? createEnvFacts(instructions);

  known?.set(instructions, facts);

  return facts;
};
