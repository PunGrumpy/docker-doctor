import type { Corpus } from "./corpus";
import { LINES, SEEDS, WORDS } from "./corpus";
import type { Random } from "./random";
import { createRandom } from "./random";
import { restyleYaml } from "./restyle-yaml";
import type { FuzzInput, InputKind } from "./scan";
import { plantCanaries } from "./secrets";

const KINDS: readonly InputKind[] = ["dockerfile", "compose"];
const MAX_LENGTH = 4096;
const MAX_STEPS = 4;

interface Context {
  corpus: readonly string[];
  kind: InputKind;
  random: Random;
}

type Mutation = (content: string, context: Context) => string;

const withLines =
  (change: (lines: string[], context: Context) => string[]): Mutation =>
  (content, context) =>
    change(content.split("\n"), context).join("\n");

const indentOf = (line: string): number =>
  /^[ \t]*/u.exec(line)?.[0].length ?? 0;

interface Block {
  at: number;
  block: string[];
}

// A line with the deeper ones below it: a YAML entry, or an instruction with
// its indented continuation lines.
const randomBlock = (lines: readonly string[], random: Random): Block => {
  const at = random.below(lines.length);
  const indent = indentOf(lines[at]);

  const next = lines.findIndex(
    (line, index) => index > at && line !== "" && indentOf(line) <= indent
  );

  return { at, block: lines.slice(at, next === -1 ? undefined : next) };
};

const deleteBlock = withLines((lines, { random }) => {
  const { at, block } = randomBlock(lines, random);

  return lines.toSpliced(at, block.length);
});

// Beside a line of the same depth, where YAML often stays valid, or anywhere.
const insertBlock = (
  lines: string[],
  block: string[],
  random: Random
): string[] => {
  const indent = indentOf(block[0]);

  const beside = [...lines.keys()].filter(
    (index) => indentOf(lines[index]) === indent
  );

  const at =
    beside.length > 0 && random.chance(0.8)
      ? random.pick(beside)
      : random.below(lines.length + 1);

  return lines.toSpliced(at, random.chance(0.2) ? 1 : 0, ...block);
};

const spliceBlock = withLines((lines, { corpus, random }) => {
  const { block } = randomBlock(random.pick(corpus).split("\n"), random);

  return insertBlock(lines, block, random);
});

const duplicateBlock = withLines((lines, { random }) =>
  insertBlock(lines, randomBlock(lines, random).block, random)
);

const joinHalves = withLines((lines, { corpus, random }) => {
  const donor = random.pick(corpus).split("\n");

  return [
    ...lines.slice(0, random.below(lines.length + 1)),
    ...donor.slice(random.below(donor.length)),
  ];
});

const swapLines = withLines((lines, { random }) => {
  const first = random.below(lines.length);
  const second = random.below(lines.length);

  return lines.with(first, lines[second]).with(second, lines[first]);
});

const insertLine = withLines((lines, { kind, random }) =>
  lines.toSpliced(random.below(lines.length + 1), 0, random.pick(LINES[kind]))
);

const changeIndent = withLines((lines, { random }) => {
  const at = random.below(lines.length);

  return lines.with(
    at,
    random.chance(0.5)
      ? random.pick(["  ", "\t", " "]) + lines[at]
      : lines[at].replace(/^[ \t]{1,2}/u, "")
  );
});

const LINE_BREAKS: Corpus = {
  compose: ["\n"],
  dockerfile: ["\\\n", "\\\n", "\\ \n", "\\\t\n", "`\n"],
};

const breakLine: Mutation = (content, { kind, random }) => {
  const at = random.below(content.length + 1);
  const gap = random.pick(["", "", "  ", "  # note\n", "\n"]);

  return (
    content.slice(0, at) +
    random.pick(LINE_BREAKS[kind]) +
    gap +
    content.slice(at)
  );
};

const splitTokens = (content: string): string[] =>
  content.match(/[\w./-]+|\s+|[^\w\s./-]+/gu) ?? [];

const withTokens =
  (
    change: (tokens: string[], at: number, context: Context) => string[]
  ): Mutation =>
  (content, context) => {
    const tokens = splitTokens(content);
    const at = context.random.below(tokens.length + 1);

    return change(tokens, at, context).join("");
  };

const insertWord = withTokens((tokens, at, { kind, random }) =>
  tokens.toSpliced(at, random.below(2), random.pick(WORDS[kind]))
);

const borrowToken = withTokens((tokens, at, { corpus, random }) => {
  const donor = splitTokens(random.pick(corpus));

  return tokens.toSpliced(at, random.below(2), random.pick(donor) ?? "");
});

const repeatTokens = withTokens((tokens, at) =>
  tokens.toSpliced(at, 0, ...tokens.slice(at, at + 2))
);

const changeCase = withTokens((tokens, at) => {
  const token = tokens[at] ?? "";
  const upper = token.toUpperCase();

  return tokens.toSpliced(at, 1, token === upper ? token.toLowerCase() : upper);
});

const WRAPPERS = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["$(", ")"],
  ["${X:-", "}"],
  ["[", "]"],
  ["{", "}"],
  ['["', '"]'],
] as const;

const wrapTokens = withTokens((tokens, at, { random }) => {
  const [open, close] = random.pick(WRAPPERS);
  const end = at + 1 + random.below(4);

  return tokens.toSpliced(end, 0, close).toSpliced(at, 0, open);
});

const replaceOne = (
  content: string,
  pattern: RegExp,
  replacements: readonly string[],
  random: Random
): string => {
  const matches = [...content.matchAll(pattern)];

  if (matches.length === 0) {
    return content;
  }

  const { 0: found, index } = random.pick(matches);
  const rest = content.slice(index + found.length);

  return content.slice(0, index) + random.pick(replacements) + rest;
};

// Everything behind a YAML key, a dash or an instruction's keyword.
const VALUE = /(?<=^[ \t]*(?:- |[\w"']+: |[A-Z]+ ))[^\n]+/gmu;

const borrowValue: Mutation = (content, { corpus, kind, random }) => {
  const values = random.pick(corpus).match(VALUE) ?? [];

  return replaceOne(content, VALUE, [...values, ...WORDS[kind]], random);
};

const ODD_BLANKS = [
  ..."\t \v \f \r \u0085 \u00A0 \u2028 \u3000 \uFEFF".split(" "),
  "  ",
  "",
];

const changeBlank: Mutation = (content, { random }) =>
  replaceOne(content, /[ \t]+/gu, ODD_BLANKS, random);

const changeLineEnds: Mutation = (content, { random }) =>
  random.pick([
    content.replaceAll("\n", "\r\n"),
    `\uFEFF${content}`,
    content.trimEnd(),
    replaceOne(content, /\n/gu, ["\r\n", "\r", "\r\r\n"], random),
  ]);

const changeYaml: Mutation = (content, { random }) =>
  restyleYaml(content, random);

const times = (count: number, mutation: Mutation): Mutation[] =>
  Array.from({ length: count }, () => mutation);

// The counts are weights.
const SHARED_MUTATIONS = [
  ...times(3, spliceBlock),
  ...times(2, duplicateBlock),
  deleteBlock,
  joinHalves,
  swapLines,
  insertLine,
  changeIndent,
  changeLineEnds,
  ...times(3, insertWord),
  ...times(2, borrowToken),
  ...times(2, borrowValue),
  ...times(2, changeBlank),
  repeatTokens,
  wrapTokens,
  changeCase,
];

const MUTATIONS: Record<InputKind, readonly Mutation[]> = {
  compose: [...SHARED_MUTATIONS, breakLine, ...times(5, changeYaml)],
  dockerfile: [...SHARED_MUTATIONS, ...times(4, breakLine)],
};

const mutate = (random: Random, kind: InputKind, corpus: Corpus): string => {
  const context: Context = { corpus: corpus[kind], kind, random };
  let content = random.pick(context.corpus);

  // A scan takes time in the length of the file, and a fault needs few lines.
  const target = 40 + random.below(400);

  while (content.length > target) {
    content = deleteBlock(content, context);
  }

  for (let steps = 1 + random.below(MAX_STEPS); steps > 0; steps -= 1) {
    const mutation = random.pick(MUTATIONS[kind]);

    content = mutation(content, context).slice(0, MAX_LENGTH);
  }

  return content;
};

export interface Mutant {
  input: FuzzInput;
  /** The content with a marker for each canary, to mutate again. */
  template: string;
}

/** What an index of a run stands for. The first ones are the seeds as they are. */
export const mutantAt = (
  seed: number,
  index: number,
  corpus: Corpus
): Mutant => {
  const random = createRandom(seed, index);
  const kind = KINDS[index % KINDS.length];

  const template =
    SEEDS[kind][Math.floor(index / KINDS.length)] ??
    mutate(random, kind, corpus);

  return {
    input: plantCanaries({ content: template, kind }, random),
    template,
  };
};
