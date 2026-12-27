/** Checks what a page says about the GitHub Action against `action.yml`. */
import type { ComposeMapping, ComposeValue } from "../packages/core/src/index";
import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../packages/core/src/parsers/compose-value";
import { parseYaml } from "./docs-commands";
import type { DocParts, Snippet } from "./docs-text";
import {
  column,
  DOCS_DIR,
  objectTo,
  plainCell,
  readRepoFile,
} from "./docs-text";

const ACTION_PAGE = `${DOCS_DIR}/guides/github-actions.mdx`;

const ACTION = parseYaml(readRepoFile("action.yml"));

const stringField = (value: ComposeValue | undefined, key: string): string => {
  const field = composeField(value, key);

  return isComposeString(field) ? field : "";
};

const readNames = (key: string): ReadonlyMap<string, string> => {
  const entries = composeField(ACTION, key);

  if (!isComposeMapping(entries)) {
    throw new Error(`action.yml has no ${key}`);
  }

  return new Map(
    Object.entries(entries).map(([name, entry]) => [
      name,
      stringField(entry, "default"),
    ])
  );
};

/** The inputs of the Action with their defaults. */
const INPUTS = readNames("inputs");
const OUTPUTS = readNames("outputs");

const NO_DEFAULT_RE = /^[—–-]?$/u;

const checkInputTables = ({ tables }: DocParts, file: string): Snippet[] =>
  tables
    .filter(
      (table) =>
        file === ACTION_PAGE &&
        column(table, /^Input$/u) === 0 &&
        column(table, /^Default$/u) === 1
    )
    .flatMap(({ rows }) => {
      const listed = new Set(rows.map((row) => plainCell(row, 0)));

      return [
        ...rows.flatMap((row) => {
          const name = plainCell(row, 0);
          const shown = plainCell(row, 1).replace(NO_DEFAULT_RE, "");
          const fallback = INPUTS.get(name);

          if (fallback === undefined) {
            return [
              { line: row.line, text: `the Action has no input ${name}` },
            ];
          }

          return shown === fallback
            ? []
            : [
                {
                  line: row.line,
                  text: `the default of ${name} is "${fallback}"`,
                },
              ];
        }),
        ...[...INPUTS.keys()].flatMap((name) =>
          listed.has(name)
            ? []
            : [
                {
                  line: rows[0]?.line ?? 0,
                  text: `the inputs leave out ${name}`,
                },
              ]
        ),
      ];
    });

/** The steps of a workflow that run the Action. */
const actionSteps = (value: ComposeValue | undefined): ComposeMapping[] => {
  if (isComposeSequence(value)) {
    return value.flatMap(actionSteps);
  }

  if (!isComposeMapping(value)) {
    return [];
  }

  return stringField(value, "uses").startsWith("PunGrumpy/docker-doctor@")
    ? [value]
    : Object.values(value).flatMap(actionSteps);
};

const checkWorkflows = ({ fences }: DocParts): Snippet[] =>
  fences
    .filter(({ lang }) => lang === "yaml" || lang === "yml")
    .flatMap(({ code, line }) => {
      const steps = actionSteps(parseYaml(code));

      const inputs = steps.flatMap((step) =>
        isComposeMapping(step.with) ? Object.keys(step.with) : []
      );

      const ids = new Set(steps.map((step) => stringField(step, "id")));

      return [
        ...inputs
          .filter((name) => !INPUTS.has(name))
          .map((name) => ({ line, text: `the Action has no input ${name}` })),
        ...objectTo(
          { line, text: code },
          /\bsteps\.(?<id>[\w-]+)\.outputs\.(?<name>[\w-]+)/gu,
          ({ id = "", name = "" }) =>
            ids.has(id) && !OUTPUTS.has(name)
              ? `the Action has no output ${name}`
              : undefined
        ),
      ];
    });

export const checkAction = (parts: DocParts, file: string): Snippet[] => [
  ...checkInputTables(parts, file),
  ...checkWorkflows(parts),
];
