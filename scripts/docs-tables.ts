/** Checks the reference tables of the docs against the CLI and `action.yml`. */
import { parseCompose } from "../packages/core/src/index";
import {
  composeField,
  isComposeMapping,
  isComposeString,
} from "../packages/core/src/parsers/compose-value";
import type { CliCommand } from "./cli-facts";
import { CLI_COMMANDS, SCAN_EXIT_CODES } from "./cli-facts";
import type { DocParts, Row, Snippet, Table } from "./docs-text";
import { DOCS_DIR, inlineCode, readRepoFile } from "./docs-text";

const CLI_PAGE = `${DOCS_DIR}/reference/cli.mdx`;
const ACTION_PAGE = `${DOCS_DIR}/guides/github-actions.mdx`;

type Lines = Pick<Row, "line">;

interface Named extends Lines {
  readonly name: string;
}

/** The names that a pattern finds in the first column. */
const listNames = ({ rows }: Table, pattern: RegExp): Named[] =>
  rows.flatMap(({ cells, line }) =>
    [...(cells[0] ?? "").matchAll(pattern)].map(([name]) => ({ line, name }))
  );

/** Whether most of the names are known, so the table is not of another tool. */
const isListOf = (
  names: readonly Named[],
  isKnown: (name: string) => boolean
): boolean =>
  names.filter(({ name }) => isKnown(name)).length * 2 > names.length;

const hasHeader = (table: Table, ...titles: readonly RegExp[]): boolean =>
  titles.every((title, index) => title.test(table.header[index] ?? ""));

/** Each name of `expected` that no table lists. */
const leftOut = (
  listed: readonly Named[],
  expected: Iterable<string>,
  what: string
): Snippet[] => {
  const names = new Set(listed.map(({ name }) => name));
  const [first] = listed;

  return first === undefined
    ? []
    : [...expected].flatMap((name) =>
        names.has(name)
          ? []
          : [
              {
                line: first.line,
                text: `the table of ${what} leaves out ${name}`,
              },
            ]
      );
};

const FLAG_RE = /(?<![\w-])--[a-z][\w-]*/gu;
const ALIAS_RE = /(?<![\w-])-[A-Za-z](?![\w-])/gu;

const DEFAULT_RE = /`(?<value>[^`]+)` \((?:the )?default\)/gu;

const checkFlagRow = (
  { cells, line }: Row,
  name: string,
  { options }: CliCommand
): Snippet[] =>
  [...(cells[0] ?? "").matchAll(FLAG_RE)].flatMap(([flag]) => {
    const option = options.find(({ long }) => long === flag);

    if (option === undefined) {
      return [{ line, text: `${name} has no flag ${flag}` }];
    }

    const { choices, fallback, short } = option;

    const aliases = [...(cells[1] ?? "").matchAll(ALIAS_RE)].map(
      ([alias]) => alias
    );

    const isAliasRight =
      short === undefined ? aliases.length === 0 : aliases.includes(short);

    const defaults = cells
      .slice(2)
      .flatMap((cell) => [...cell.matchAll(DEFAULT_RE)])
      .map(({ groups }) => groups?.value ?? "")
      .filter((value) => choices.includes(value) && value !== fallback);

    return [
      ...(isAliasRight
        ? []
        : [{ line, text: `the alias of ${flag} is ${short ?? "missing"}` }]),
      ...defaults.map(() => ({
        line,
        text: `the default of ${flag} is ${fallback}`,
      })),
    ];
  });

/** The tables with a `Flag` and an `Alias` column, for the command they fit. */
const checkFlags = ({ tables }: DocParts): Snippet[] => {
  const flagTables = tables
    .filter((table) => hasHeader(table, /^Flags?$/iu, /^Alias(?:es)?$/iu))
    .map((table) => ({ flags: listNames(table, FLAG_RE), table }));

  return [...CLI_COMMANDS].flatMap(([command, facts]) => {
    const name = `docker-doctor ${command}`.trim();
    const known = new Set(facts.options.map(({ long }) => long));

    const own = flagTables.filter(({ flags }) =>
      isListOf(
        flags.filter(({ name: flag }) => flag !== "--help"),
        (flag) => known.has(flag)
      )
    );

    return [
      ...own.flatMap(({ table }) =>
        table.rows.flatMap((row) => checkFlagRow(row, name, facts))
      ),
      ...leftOut(
        own.flatMap(({ flags }) => flags),
        [...known].filter((flag) => flag !== "--help"),
        `the flags of ${name}`
      ),
    ];
  });
};

// From 126 on, a shell reports how a program ended, whatever program it is.
const FIRST_SHELL_CODE = 126;

const EXIT_CODES = new Set(SCAN_EXIT_CODES);

const isExitCode = (code: string): boolean => EXIT_CODES.has(Number(code));

const checkExitCodes = ({ tables }: DocParts): Snippet[] => {
  const codes = tables
    .filter((table) => hasHeader(table, /^(?:Exit )?codes?$/iu))
    .map((table) => listNames(table, /\b\d+\b/gu))
    .filter((names) => isListOf(names, isExitCode))
    .flat();

  return [
    ...codes
      .filter(
        ({ name }) => !isExitCode(name) && Number(name) < FIRST_SHELL_CODE
      )
      .map(({ line, name }) => ({
        line,
        text: `none of the scans in scripts/cli-facts.ts exited ${name}`,
      })),
    ...leftOut(codes, [...EXIT_CODES].map(String), "the exit codes"),
  ];
};

const readAction = (key: "inputs" | "outputs"): ReadonlyMap<string, string> => {
  const entries = composeField(
    parseCompose(readRepoFile("action.yml"), "action.yml"),
    key
  );

  if (!isComposeMapping(entries)) {
    throw new Error(`action.yml has no ${key}`);
  }

  return new Map(
    Object.entries(entries).map(([name, entry]) => {
      const fallback = composeField(entry, "default");

      return [name, isComposeString(fallback) ? fallback : ""];
    })
  );
};

const INPUTS = readAction("inputs");
const OUTPUTS = readAction("outputs");

/**
 * The names in a first column: the first code of the cell, and each other code
 * that is a known name. Without code, the words of the cell take its place.
 */
const readNames = (
  cell: string,
  facts: ReadonlyMap<string, string>
): string[] => {
  const code = inlineCode(cell);

  const [first, ...more] = (code.length > 0 ? code : [cell]).flatMap(
    (text) => text.match(/[A-Za-z][\w-]*/gu) ?? []
  );

  return first === undefined
    ? []
    : [first, ...more.filter((name) => facts.has(name))];
};

const WRAPPERS = "\"'`“”‘’()*_[] ";

/** The value in a cell, without the link, quotes, code or brackets around it. */
const unwrap = (cell: string): string => {
  const text = cell.replaceAll(/(?<=\])\([^()]*\)/gu, "");
  let start = 0;
  let end = text.length;

  while (start < end && WRAPPERS.includes(text.charAt(start))) {
    start += 1;
  }

  while (end > start && WRAPPERS.includes(text.charAt(end - 1))) {
    end -= 1;
  }

  return text.slice(start, end);
};

/** The ways to write that there is no default. */
const NO_DEFAULTS = new Set([
  "",
  "-",
  "--",
  "–",
  "—",
  "an empty string",
  "empty",
  "empty string",
  "n/a",
  "no default",
  "none",
  "not set",
  "null",
  "undefined",
  "unset",
]);

/** Whether a cell gives this default. A cell in words is not compared. */
const isDefault = (cell: string, fallback: string): boolean => {
  const value = unwrap(cell);

  if (value === fallback) {
    return true;
  }

  // `none` can also be the default itself, so this comes second.
  if (NO_DEFAULTS.has(value.toLowerCase().replace(/(?<=\w)\.$/u, ""))) {
    return fallback === "";
  }

  const code = inlineCode(cell).map(unwrap);

  if (!/[\s`]/u.test(value) || code[0] === value) {
    return false;
  }

  return fallback === "" || code.length === 0 || code.includes(fallback);
};

const checkActionNames = (
  { tables }: DocParts,
  title: RegExp,
  facts: ReadonlyMap<string, string>,
  what: "input" | "output"
): Snippet[] => {
  const own = tables
    .filter((table) => hasHeader(table, title))
    .map((table) => ({
      names: table.rows.flatMap(({ cells, line }) =>
        readNames(cells[0] ?? "", facts).map((name) => ({ line, name }))
      ),
      table,
    }))
    .filter(({ names }) => isListOf(names, (name) => facts.has(name)));

  const names = own.flatMap((entry) => entry.names);

  const defaults = own
    .filter(({ table }) => hasHeader(table, title, /^Default$/iu))
    .flatMap(({ table }) => table.rows)
    .flatMap(({ cells, line }) => {
      const [first = "", cell = ""] = cells;
      const [name = ""] = readNames(first, facts);
      const fallback = facts.get(name);

      return fallback === undefined || isDefault(cell, fallback)
        ? []
        : [{ line, text: `the default of ${name} is "${fallback}"` }];
    });

  return [
    ...names
      .filter(({ name }) => !facts.has(name))
      .map(({ line, name }) => ({
        line,
        text: `the Action has no ${what} ${name}`,
      })),
    ...defaults,
    // The guide lists the outputs in a sentence, so a table can show a few.
    ...(what === "input" ? leftOut(names, facts.keys(), "the inputs") : []),
  ];
};

export const checkTables = (parts: DocParts, file: string): Snippet[] => {
  if (file === CLI_PAGE) {
    return [...checkFlags(parts), ...checkExitCodes(parts)];
  }

  return file === ACTION_PAGE
    ? [
        ...checkActionNames(parts, /^Inputs?$/iu, INPUTS, "input"),
        ...checkActionNames(parts, /^Outputs?$/iu, OUTPUTS, "output"),
      ]
    : [];
};
