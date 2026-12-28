import { parseDockerfile, parseDockerfileDirectives } from "../../src/index";
import type { DockerfileInstruction } from "../../src/index";

interface Statement {
  inst: DockerfileInstruction;
  /** The lines of the file that spell it. */
  lines: string[];
  /** Written on one line, with no heredoc. */
  isPlain: boolean;
}

interface Source {
  escapeCharacter: string;
  /** Where the first instruction starts, counted from 0. */
  first: number;
  hasDirective: boolean;
  lines: string[];
  statements: Statement[];
}

type Spell = (statement: Statement, source: Source) => string[];

export interface Rewrite {
  name: string;
  /** Null when the file has nothing to write in another way. */
  write: (source: Source) => string[] | null;
  /** The rules that the docs say read this spelling in another way. */
  except?: readonly string[];
  /** The only rules that judge what stays the same. */
  only?: readonly string[];
  /** Whether each finding keeps its message and its fingerprint. */
  keeps: "fingerprint" | "message" | "rule";
}

const readSource = (content: string): Source | null => {
  // A lone carriage return and a byte order mark are part of a word.
  if (/[\r\uFEFF]/u.test(content)) {
    return null;
  }

  const lines = content.split("\n");

  const { escape: escapeCharacter = "\\", syntax } =
    parseDockerfileDirectives(content);

  const statements = parseDockerfile(content).map((inst) => {
    const count = inst.raw.split("\n").length;
    const written = lines.slice(inst.line - 1, inst.line - 1 + count);

    return {
      inst,
      isPlain: count === 1 && inst.heredocHeader === undefined,
      lines: written,
    };
  });

  const isExact = statements.every(
    ({ inst, lines: written }) => written.join("\n") === inst.raw
  );

  return isExact && statements[0]?.inst !== undefined
    ? {
        escapeCharacter,
        first: statements[0].inst.line - 1,
        hasDirective: syntax !== undefined,
        lines,
        statements,
      }
    : null;
};

const respell =
  (spell: Spell): Rewrite["write"] =>
  (source) => {
    const { lines, statements } = source;
    const out: string[] = [];
    let next = 0;

    for (const statement of statements) {
      const start = statement.inst.line - 1;

      out.push(...lines.slice(next, start), ...spell(statement, source));
      next = start + statement.lines.length;
    }

    return [...out, ...lines.slice(next)];
  };

const KEYWORD = /^(?<lead>\s*)(?<keyword>[a-z]+)(?=\s|$)/iu;

const lowerKeyword = (line: string): string =>
  line.replace(KEYWORD, (keyword) => keyword.toLowerCase());

const lowerKeywords: Spell = ({ inst, isPlain, lines }) => {
  if (!isPlain) {
    return KEYWORD.exec(lines[0])?.groups?.keyword.toUpperCase() ===
      inst.instruction
      ? [lowerKeyword(lines[0]), ...lines.slice(1)]
      : lines;
  }

  const [line] = lines;

  if (inst.instruction === "ONBUILD") {
    return [`onbuild ${lowerKeyword(inst.args.trim())}`];
  }

  return [
    inst.instruction === "FROM"
      ? lowerKeyword(line).replace(/\sAS\s/u, " as ")
      : lowerKeyword(line),
  ];
};

// Behind each blank that no blank follows, so the joined line is the same.
const breakAtBlanks =
  (note: string[]): Spell =>
  ({ isPlain, lines }, { escapeCharacter }) => {
    if (!isPlain) {
      return lines;
    }

    return lines[0]
      .trimEnd()
      .split(/(?<=\S[ \t])(?=[^\s#])/u)
      .flatMap((part, index, parts) =>
        index === parts.length - 1 ? [part] : [part + escapeCharacter, ...note]
      );
  };

const breakInWords: Spell = ({ isPlain, lines }, { escapeCharacter }) =>
  isPlain
    ? lines[0]
        .split(/(?<=\b\w\w)(?=\w)/u)
        .map((part, index, parts) =>
          index === parts.length - 1 ? part : part + escapeCharacter
        )
    : lines;

const PLAIN_WORD = /^[\w./*@:-]+$/u;

const copyAsJson: Spell = ({ inst, isPlain, lines }) => {
  if (!isPlain || !/^(?:ADD|COPY|VOLUME)$/u.test(inst.instruction)) {
    return lines;
  }

  const words = inst.args.trim().split(/\s+/u);
  const at = words.findIndex((word) => !word.startsWith("--"));
  const operands = words.slice(at === -1 ? words.length : at);

  return operands.length > 0 && operands.every((word) => PLAIN_WORD.test(word))
    ? [
        [
          inst.instruction,
          ...words.slice(0, at),
          JSON.stringify(operands).replaceAll(",", ", "),
        ].join(" "),
      ]
    : lines;
};

const RUN_FLAG = /^--[a-z]+(?:=[^\s"'\\]*)?$/u;

// The command of a RUN that a shell reads, apart from the flags of BuildKit.
const shellCommandOf = ({
  inst,
  isPlain,
}: Statement): { command: string; flags: string } | null => {
  if (inst.instruction !== "RUN" || !isPlain || /<</u.test(inst.args)) {
    return null;
  }

  let command = inst.args.trim();
  const flags: string[] = [];

  for (;;) {
    const [word] = command.split(/\s/u, 1);

    if (!RUN_FLAG.test(word)) {
      break;
    }

    flags.push(word);
    command = command.slice(word.length).trim();
  }

  return command === "" || /^(?:\[|--)/u.test(command)
    ? null
    : { command, flags: flags.join(" ") };
};

const joinWords = (...words: string[]): string =>
  words.filter((word) => word !== "").join(" ");

const runAsHeredoc: Spell = (statement) => {
  const run = shellCommandOf(statement);

  return run === null || run.command.includes("\\")
    ? statement.lines
    : [joinWords("RUN", run.flags, "<<END_OF_RUN"), run.command, "END_OF_RUN"];
};

const runAsExec: Spell = (statement) => {
  const run = shellCommandOf(statement);

  return run === null
    ? statement.lines
    : [
        joinWords(
          "RUN",
          run.flags,
          `["/bin/sh", "-c", ${JSON.stringify(run.command)}]`
        ),
      ];
};

const SHELL_CHARACTER = /["'\\`$#*?~(){}[\]<>!=]/u;

const SHELL_KEYWORDS = new Set([
  "do",
  "done",
  "else",
  "fi",
  "for",
  "if",
  "then",
]);

const hasShellSyntax = (command: string): boolean =>
  SHELL_CHARACTER.test(command) ||
  command.split(/[\s;]+/u).some((word) => SHELL_KEYWORDS.has(word));

const QUOTABLE = /^[\w./:@-]+$/u;

// A manager and what it is told to do keep their spelling. A text match reads
// those two.
const KEPT_WORDS = new Set(["bun", "ci", "install", "npm", "pip", "yarn"]);

const isQuotable = (word: string): boolean =>
  QUOTABLE.test(word) && !KEPT_WORDS.has(word);

// A word in quotes is the same word to a shell, unless it is a keyword of it.
const quoteWords: Spell = (statement) => {
  const run = shellCommandOf(statement);

  return run === null || hasShellSyntax(run.command)
    ? statement.lines
    : [
        joinWords(
          "RUN",
          run.flags,
          run.command
            .split(" ")
            .map((word, index, words) =>
              index > 1 &&
              isQuotable(word) &&
              words.slice(index - 2, index).every((next) => QUOTABLE.test(next))
                ? `"${word}"`
                : word
            )
            .join(" ")
        ),
      ];
};

const wrapCommand =
  (wrap: (command: string) => string | null): Spell =>
  (statement) => {
    const run = shellCommandOf(statement);
    const command = run === null ? null : wrap(run.command);

    return run === null || command === null
      ? statement.lines
      : [joinWords("RUN", run.flags, command)];
  };

const inShell = (command: string): string | null =>
  /["'\\#]|\bcd\b|pipefail/u.test(command) ? null : `sh -c '${command}'`;

const PROGRAMS = new Set([
  "apk",
  "apt",
  "apt-get",
  "bun",
  "bundle",
  "cargo",
  "dnf",
  "make",
  "microdnf",
  "npm",
  "pip",
  "pip3",
  "pnpm",
  "useradd",
  "yarn",
  "yum",
]);

const withPaths = (command: string): string =>
  command.replaceAll(/(?<=^|&& |; |\|\| )[a-z\d-]+(?=\s|$)/gu, (program) =>
    PROGRAMS.has(program) ? `/usr/local/bin/${program}` : program
  );

const BASE_IMAGE = /^\w[\w./:@-]*$/u;

interface From {
  base: string;
  flags: string;
  stage?: string;
}

const readFrom = ({ inst, isPlain }: Statement): From | null => {
  const words = inst.args.trim().split(/\s+/u);
  const at = words.findIndex((word) => !word.startsWith("--"));
  const [base = "", as, stage, ...rest] = words.slice(Math.max(at, 0));

  const isNamed = as?.toLowerCase() === "as" && stage !== undefined;

  if (!isPlain || inst.instruction !== "FROM" || rest.length > 0) {
    return null;
  }

  return BASE_IMAGE.test(base) && (as === undefined || isNamed)
    ? { base, flags: words.slice(0, at).join(" "), stage }
    : null;
};

const writeFrom = ({ base, flags, stage }: From): string =>
  joinWords("FROM", flags, base, stage === undefined ? "" : `AS ${stage}`);

interface OpenStage {
  from: From;
  parent?: OpenStage;
  statements: Statement[];
}

// An ARG ends with its stage, so a USER that names one is another user in the
// stage above.
const usesVariable = ({ inst }: Statement): boolean =>
  inst.instruction === "USER" && inst.args.includes("$");

const readStages = (source: Source): OpenStage[] | null => {
  const stages: OpenStage[] = [];
  const byName = new Map<string, OpenStage>();

  for (const statement of source.statements) {
    if (statement.inst.instruction === "FROM") {
      const from = readFrom(statement);

      if (from === null) {
        return null;
      }

      stages.push({
        from,
        parent: byName.get(from.base.toLowerCase()),
        statements: [],
      });

      const last = stages.at(-1);
      const name = from.stage?.toLowerCase();

      // The rules do not agree on the stage that a repeated name stands for.
      if (name !== undefined && byName.has(name)) {
        return null;
      }

      if (name !== undefined && last !== undefined) {
        byName.set(name, last);
      }
    } else if (stages.length > 0) {
      if (statement.inst.instruction === "ONBUILD" || usesVariable(statement)) {
        return null;
      }

      stages.at(-1)?.statements.push(statement);
    }
  }

  return stages;
};

// The last stage as one, with what the stages below it do in front.
const flatten: Rewrite["write"] = (source) => {
  const stages = readStages(source);
  const chain: OpenStage[] = [];

  for (let stage = stages?.at(-1); stage !== undefined; stage = stage.parent) {
    chain.unshift(stage);
  }

  return chain.length === 0
    ? null
    : [
        ...source.lines.slice(
          0,
          (source.statements.find(({ inst }) => inst.instruction === "FROM")
            ?.inst.line ?? 1) - 1
        ),
        writeFrom({ base: chain[0].from.base, flags: chain[0].from.flags }),
        ...chain.flatMap((stage) =>
          stage.statements.flatMap(({ lines }) => lines)
        ),
      ];
};

const PAIR = /^[A-Za-z_][\w.]*=[\w./:-]+$/u;

const splitPairs: Spell = ({ inst, isPlain, lines }) => {
  const words = inst.args.trim().split(/\s+/u);

  return isPlain &&
    /^(?:ENV|LABEL)$/u.test(inst.instruction) &&
    words.every((word) => PAIR.test(word))
    ? words.map((pair) => `${inst.instruction} ${pair}`)
    : lines;
};

const envAsPair: Spell = ({ inst, isPlain, lines }) => {
  const { name, value } =
    /^\s*(?<name>[A-Za-z_]\w*)\s+(?<value>[\w./:-]+)\s*$/u.exec(inst.args)
      ?.groups ?? {};

  return isPlain && inst.instruction === "ENV" && name !== undefined
    ? [`ENV ${name}="${value}"`]
    : lines;
};

const withPlatform: Spell = (statement) => {
  const from = readFrom(statement);

  return from === null || from.flags !== ""
    ? statement.lines
    : [writeFrom({ ...from, flags: "--platform=linux/amd64" })];
};

const stageNames = ({ statements }: Source): string[] =>
  statements.flatMap((statement) => {
    const stage = readFrom(statement)?.stage;

    return stage === undefined ? [] : [stage.toLowerCase()];
  });

// Each base image in an argument with a default, as `ARG IMAGE_0=node:22`.
const baseInArgument: Rewrite["write"] = (source) => {
  const args: string[] = [];
  const names = new Set([...stageNames(source), "scratch"]);

  const lines = respell((statement) => {
    const from = readFrom(statement);

    if (from === null || names.has(from.base.toLowerCase())) {
      return statement.lines;
    }

    const name = `ZZ_IMAGE_${args.length}`;

    args.push(`ARG ${name}=${from.base}`);

    return [writeFrom({ ...from, base: `\${${name}}` })];
  })(source);

  return args.length === 0 || lines === null
    ? null
    : lines.toSpliced(source.first, 0, ...args);
};

const FROM_VALUE = /(?<=(?:--|,)from=)[\w.-]+(?=[,\s]|$)/giu;

// The start of a name that nothing in the file has.
const unusedPrefix = ({ lines }: Source): string => {
  const text = lines.join("\n").toLowerCase();
  let prefix = "zz-";

  while (text.includes(prefix)) {
    prefix = `z${prefix}`;
  }

  return prefix;
};

// Every stage under a new name, where each reference to it is one that this
// file can read.
const renameStages: Rewrite["write"] = (source) => {
  const names = new Set(stageNames(source));
  const prefix = unusedPrefix(source);

  const newName = (name: string): string =>
    names.has(name.toLowerCase()) ? `${prefix}${name}` : name;

  const isReadable = source.statements.every(
    (statement) =>
      statement.inst.instruction !== "FROM" || readFrom(statement) !== null
  );

  return names.size === 0 || !isReadable || names.has("scratch")
    ? null
    : respell((statement) => {
        const from = readFrom(statement);

        if (from !== null) {
          return [
            writeFrom({
              ...from,
              base: newName(from.base),
              stage:
                from.stage === undefined ? undefined : `${prefix}${from.stage}`,
            }),
          ];
        }

        return /^(?:COPY|RUN)$/u.test(statement.inst.instruction)
          ? statement.lines.map((line) => line.replaceAll(FROM_VALUE, newName))
          : statement.lines;
      })(source);
};

// A stage that nothing builds on. BuildKit leaves it out.
const addUnusedStage: Rewrite["write"] = (source) => {
  const at = source.statements.find(({ inst }) => inst.instruction === "FROM")
    ?.inst.line;

  return at === undefined ||
    source.lines.some((line) => /from=["']?\d/iu.test(line))
    ? null
    : source.lines.toSpliced(
        at - 1,
        0,
        `FROM alpine:3.20 AS ${unusedPrefix(source)}unused`,
        "USER root",
        "LABEL a=b",
        "HEALTHCHECK CMD true",
        "EXPOSE 80",
        'CMD ["true"]'
      );
};

const before =
  (...added: string[]): Spell =>
  ({ lines }) => [...added, ...lines];

const addSyntax: Rewrite["write"] = ({ hasDirective, lines }) =>
  hasDirective ? null : ["# syntax=docker/dockerfile:1", ...lines];

const addTrailingBlanks: Spell = ({ isPlain, lines }) =>
  isPlain ? [`${lines[0]} \t`] : lines;

// It reads how a list is laid out, so a line break is part of what it judges.
const LAYOUT = ["sort-multiline-args"];

export const DOCKERFILE_REWRITES: readonly Rewrite[] = [
  { keeps: "fingerprint", name: "blank-line", write: respell(before("")) },
  { keeps: "fingerprint", name: "comment", write: respell(before("# note")) },
  { keeps: "fingerprint", name: "syntax", write: addSyntax },
  {
    keeps: "fingerprint",
    name: "trailing-blank",
    write: respell(addTrailingBlanks),
  },
  {
    keeps: "message",
    name: "keyword-case",
    write: respell(lowerKeywords),
  },
  {
    except: LAYOUT,
    keeps: "fingerprint",
    name: "continuation",
    write: respell(breakAtBlanks([])),
  },
  {
    except: LAYOUT,
    keeps: "message",
    name: "continuation-comment",
    write: respell(breakAtBlanks(["  # note", ""])),
  },
  {
    except: LAYOUT,
    keeps: "message",
    name: "break-in-word",
    write: respell(breakInWords),
  },
  {
    keeps: "rule",
    name: "flatten",
    only: [
      "no-root-user",
      "require-labels",
      "prefer-slim-base",
      "clean-package-cache",
      "avoid-dev-dependencies",
    ],
    write: flatten,
  },
  {
    keeps: "rule",
    name: "sh-c",
    write: (source) =>
      source.statements.some(({ inst }) => inst.instruction === "SHELL")
        ? null
        : respell(wrapCommand(inShell))(source),
  },
  {
    keeps: "rule",
    name: "program-path",
    write: respell(wrapCommand(withPaths)),
  },
  {
    keeps: "rule",
    name: "group",
    write: respell(wrapCommand((command) => `{ ${command}; }`)),
  },
  {
    keeps: "rule",
    name: "shell-comment",
    write: respell(wrapCommand((command) => `${command} # it is a note`)),
  },
  { keeps: "rule", name: "copy-json", write: respell(copyAsJson) },
  {
    except: LAYOUT,
    keeps: "rule",
    name: "run-heredoc",
    write: respell(runAsHeredoc),
  },
  {
    except: [...LAYOUT, "avoid-run-cd", "use-multi-stage"],
    keeps: "rule",
    name: "run-exec",
    write: (source) =>
      source.statements.some(({ inst }) => inst.instruction === "SHELL")
        ? null
        : respell(runAsExec)(source),
  },
  { keeps: "rule", name: "quoted-word", write: respell(quoteWords) },
  { keeps: "rule", name: "split-pairs", write: respell(splitPairs) },
  { keeps: "rule", name: "env-pair", write: respell(envAsPair) },
  { keeps: "message", name: "platform", write: respell(withPlatform) },
  {
    except: ["require-healthcheck"],
    keeps: "rule",
    name: "base-argument",
    write: baseInArgument,
  },
  { keeps: "rule", name: "stage-name", write: renameStages },
  {
    except: ["require-healthcheck", "use-multi-stage"],
    keeps: "message",
    name: "unused-stage",
    write: addUnusedStage,
  },
];

export const rewriteDockerfile = (
  content: string
): (readonly [rewrite: Rewrite, content: string])[] => {
  const source = readSource(content);

  if (source === null) {
    return [];
  }

  return DOCKERFILE_REWRITES.flatMap((rewrite) => {
    const written = rewrite.write(source)?.join("\n");

    return written === undefined || written === content
      ? []
      : [[rewrite, written] as const];
  });
};
