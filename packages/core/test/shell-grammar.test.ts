import { expect, test } from "bun:test";

import { readShellScript } from "../src/parsers/shell-script";
import { createRandom } from "./random";

// Writes scripts of which it knows the commands. Each `mark 7` is one, and each `decoy`
// is a part of a text that would be a command if a quote, a comment or a heredoc ended
// too early or too late.
interface Writer {
  heredocs: number;
  marks: number;
  readonly random: () => number;
  /** A script inside of another part, which takes the rest of the depth. */
  readonly script: Part;
}

type Text = (writer: Writer) => string;

type Part = (writer: Writer, depth: number) => string;

const pick = <Choice>({ random }: Writer, choices: readonly Choice[]): Choice =>
  choices[Math.floor(random() * choices.length)];

const several = <Item>(writer: Writer, write: () => Item): Item[] =>
  Array.from({ length: pick(writer, [1, 1, 2, 3]) }, write);

const TEXTS = [
  "a",
  "it's",
  "it's; decoy",
  "a; decoy; it's",
  "a | decoy",
  "a && decoy &",
  "( decoy",
  "decoy ) decoy",
  "# it's",
  "a # decoy",
  "case a in",
  "esac; decoy",
  "[[ a",
  "<<IN",
];

// For a place in which nothing but its end is special.
const RAW_TEXTS = [
  ...TEXTS,
  'say "it',
  '"; decoy',
  "`decoy",
  "$(decoy",
  "$'decoy",
  "a}",
];

const comment: Text = (writer) => `# ${pick(writer, RAW_TEXTS)}`;

const mark: Text = (writer) => {
  writer.marks += 1;

  return `mark ${writer.marks}`;
};

const FLAT_WORDS: readonly Text[] = [
  () => "a",
  () => "a#b",
  () => "a\\\n",
  () => String.raw`\#`,
  () => String.raw`a\'b`,
  () => String.raw`"\"; decoy"`,
  () => "$((1 + (2 << 1)))",
  () => `\${#x}`,
  () => `"\${x%'"'*}"`,
  () => `\${x#"'"}`,
  () => `@(a|'b;decoy'|"it's")`,
  (writer) => `"${pick(writer, TEXTS)}"`,
  (writer) => `'${pick(writer, RAW_TEXTS).replaceAll("'", "")}'`,
  (writer) =>
    ["$'", pick(writer, RAW_TEXTS).replaceAll("'", String.raw`\'`), "'"].join(
      ""
    ),
  (writer) => `"\${x:-${pick(writer, TEXTS)}}"`,
  (writer) => `"\${x+\${y:-${pick(writer, TEXTS)}}}"`,
  (writer) => `"\${x:-"${pick(writer, TEXTS)}"}"`,
  (writer) => `\${x:-"${pick(writer, TEXTS)}"}`,
  (writer) => `"\${x:-it's $(${mark(writer)})}"`,
  (writer) => `\`${mark(writer)}\``,
  (writer) => `\`${mark(writer)} # it's; decoy\``,
];

// The line break ends a comment or a heredoc in front of the bracket.
const OUTPUTS = ["$( @\n)", '"$( @\n)"', `"\${x:-$( @\n)}"`];

const word: Part = (writer, depth) =>
  depth > 0 && writer.random() < 0.3
    ? pick(writer, OUTPUTS).replace("@", () => writer.script(writer, depth - 1))
    : pick(writer, FLAT_WORDS)(writer);

const REDIRECTS = [
  "2>&1",
  "&>/dev/null",
  `>|"it's"`,
  `<<<"it's; decoy"`,
  "< <(@)",
];

const argument: Part = (writer, depth) =>
  writer.random() < 0.2
    ? pick(writer, REDIRECTS).replace("@", () => mark(writer))
    : word(writer, depth);

const command: Part = (writer, depth) =>
  [
    pick(writer, ["", "", "b='it; decoy' "]) + mark(writer),
    ...several(writer, () => argument(writer, depth)),
  ].join(" ");

const JOINTS = [" | ", " && ", " || ", "; ", " & ", " |\n", " \\\n&& "];

const joined: Part = (writer, depth) =>
  several(writer, () => [command(writer, depth), pick(writer, JOINTS)])
    .flat()
    .slice(0, -1)
    .join("");

const commented: Part = (writer, depth) =>
  `${joined(writer, depth)} ${comment(writer)}`;

const continued: Part = (writer, depth) =>
  [
    `${command(writer, depth)} && ${comment(writer)}`,
    command(writer, depth),
  ].join("\n");

const ARRAY_STARTS = ["", "\n", "\\\n", "# it's; decoy\n", "\\\n# it's\n"];

const ARRAY_BLANKS = [" ", "\n", " \\\n", " #it's\n"];

const array: Part = (writer, depth) =>
  [
    "x=(",
    pick(writer, ARRAY_STARTS),
    ...several(writer, () => [
      word(writer, depth),
      pick(writer, ARRAY_BLANKS),
    ]).flat(),
    ")",
  ].join("");

const CHECKS = [
  "[[ -d / ]]",
  "[[\n-d / ]]",
  "[[ a =~ ^(b|c)$ || ( a < b ) ]]",
  "[[ -n @ ]]",
  "[[ -n a && # it's; decoy\n-n @ ]]",
  "((1 + (2 << 1)))",
  "a[1<<2]=b",
];

const check: Part = (writer, depth) =>
  pick(writer, CHECKS).replace("@", () => word(writer, depth));

const checked: Part = (writer, depth) =>
  [
    check(writer, depth),
    pick(writer, [" && ", "; ", " ||\n"]),
    command(writer, depth),
  ].join("");

interface Heredoc {
  lines: string[];
  opener: string;
}

const BODY_OUTPUTS = [
  "$(@)",
  "it's \"$( @ | @\n)",
  "`@`",
  `\${x:-it's $(@)}`,
  "$(cat <<A\nit's; decoy $(@)\nA\n)",
];

// Unless the name of a heredoc has a quote, a shell runs each `$( )` in the body, and a
// line that ends in a backslash hides the next one, even the one with the name.
const writeHeredoc = (writer: Writer): Heredoc => {
  writer.heredocs += 1;

  const name = `IN${writer.heredocs}`;
  const tab = pick(writer, ["", "\t"]);
  const quoted = pick(writer, ["", `'${name}'`, `"${name}"`, `\\${name}`]);

  const body =
    quoted === ""
      ? [
          ...several(writer, () => pick(writer, TEXTS)),
          "it's \\",
          name,
          pick(writer, BODY_OUTPUTS).replaceAll("@", () => mark(writer)),
          "decoy",
        ]
      : [...several(writer, () => pick(writer, RAW_TEXTS)), "decoy \\"];

  return {
    lines: [...body, name].map((line) => tab + line),
    opener: `<<${tab === "" ? "" : "-"}${quoted === "" ? name : quoted}`,
  };
};

const HEREDOC_ENDS = ["", " | @", " && @ # it's; decoy", `; @ "it's"`];

const heredoc: Text = (writer) => {
  const heredocs = Array.from({ length: pick(writer, [1, 1, 2]) }, () =>
    writeHeredoc(writer)
  );

  const openers = heredocs.map(({ opener }) => opener).join(" ");
  const end = pick(writer, HEREDOC_ENDS).replace("@", () => mark(writer));

  return [
    `cat ${openers}${end}`,
    ...heredocs.flatMap(({ lines }) => lines),
  ].join("\n");
};

const COMPOUNDS = [
  "( @\n)",
  "{ @\n}",
  "f() { @\n}",
  "f() ( @\n)",
  "function f { @\n}",
  "for i in a b; do @\ndone",
  "for ((i = 0; i < 1; i++)); do @\ndone",
  "until @\ndo @\ndone",
  "if @\nthen @\nelse @\nfi",
  "if @\nthen @\nelif [[ -d / ]]; then @\nfi",
  "if [[ -d / ]]\nthen @\nfi",
  "case a in\n# it's a)\na | b) @\n;;\n(c) @\n;&\n*) @\nesac",
  "case a in a) @\n;; esac",
];

const compound: Part = (writer, depth) =>
  pick(writer, COMPOUNDS).replaceAll("@", () =>
    writer.script(writer, depth - 1)
  );

const FLAT_STATEMENTS: readonly Part[] = [
  array,
  check,
  checked,
  command,
  comment,
  commented,
  continued,
  heredoc,
  joined,
];

const STATEMENTS = [...FLAT_STATEMENTS, compound, compound];

// A `mark` comes last, so what a wrong end takes away in front of it is missed.
const script: Part = (writer, depth) => {
  const statements = depth > 0 ? STATEMENTS : FLAT_STATEMENTS;

  return [
    ...several(writer, () => pick(writer, statements)(writer, depth)),
    mark(writer),
  ].join("\n");
};

const readMarks = (text: string): string[] =>
  readShellScript(text)
    .events.flatMap((event) => (event.kind === "command" ? [event.words] : []))
    .map((words) => words.filter((given) => !given.includes("=")))
    .filter(([name]) => name === "mark" || name === "decoy")
    .map(([name, id]) => (name === "mark" ? id : name))
    .toSorted((one, other) => Number(one) - Number(other));

test("a script of known commands has each of them and no other one", () => {
  const wrong: string[] = [];

  for (let seed = 1; seed <= 4000; seed += 1) {
    const writer = {
      heredocs: 0,
      marks: 0,
      random: createRandom(seed),
      script,
    };

    const text = script(writer, 2);
    const marks = Array.from({ length: writer.marks }, (_, at) => `${at + 1}`);

    if (readMarks(text).join(" ") !== marks.join(" ")) {
      wrong.push(text);
    }
  }

  expect(
    wrong.toSorted((one, other) => one.length - other.length).slice(0, 1)
  ).toEqual([]);
});
