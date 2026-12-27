/**
 * Checks the docs against the code. Each check compares a structured part of a
 * page, such as a command in a shell block, a row of a reference table or a
 * link, with a structured part of the code. No check reads what a sentence
 * says. `check-docs.test.ts` runs them over every page.
 */
import path from "node:path";

import { findRule } from "../packages/core/src/index";
import { configProblems } from "./cli-facts";
import { checkShell, isShell } from "./docs-commands";
import { checkLinks, parseDoc } from "./docs-links";
import { checkTables } from "./docs-tables";
import type { Doc, DocParts, Fence, Match, Snippet } from "./docs-text";
import { DOCS_DIR, matchesIn } from "./docs-text";
import { appliesTo } from "./rule-targets";

const RULE_ID = String.raw`(?<![\w/.@-])(?<id>docker-doctor\/[a-z\d]+(?:-[a-z\d]+)+)`;

// `docker-doctor/packages/core` is a path, and `docker-doctor/my-app:2` an image.
const RULE_ID_RE = new RegExp(`${RULE_ID}(?![\\w/-]|[.:]\\w)`, "gu");

const IGNORE_RE = /docker-doctor-ignore(?<ids>.*)/gu;

/** Where a block names a rule: a config key, or the output of a scan. */
const RULE_ID_IN_CODE_RES = [
  new RegExp(`${RULE_ID}["']?\\s*:(?:\\s|$)`, "gmu"),
  new RegExp(`(?<=\\[|\\b(?:error|warning|info) +)${RULE_ID}(?![\\w/-])`, "gu"),
];

const ruleIdsInCode = (fence: Fence): Match[] => [
  ...RULE_ID_IN_CODE_RES.flatMap((pattern) => matchesIn(fence, pattern)),
  ...matchesIn(fence, IGNORE_RE).flatMap(({ groups, line }) =>
    matchesIn({ line, text: groups.ids ?? "" }, RULE_ID_RE)
  ),
];

const checkRuleIds = ({ blocks, fences }: DocParts): Snippet[] =>
  [
    ...blocks.flatMap((block) => matchesIn(block, RULE_ID_RE)),
    ...fences.flatMap((fence) => (isShell(fence) ? [] : ruleIdsInCode(fence))),
  ].flatMap(({ groups: { id = "" }, line }) =>
    findRule(id) === undefined ? [{ line, text: `"${id}" is not a rule` }] : []
  );

/** A block that says it follows the schema of the config. */
const CONFIG_RE =
  /\$schema"?\s*[=:]\s*"?https:\/\/docker-doctor\.vercel\.app\/schema\.json/u;

// A sample with `...` in it leaves something out, so it does not parse.
const EXCERPT_RE = /^[ \t]*(?:\.{3}|…)/mu;

const CONFIG_EXTENSIONS: ReadonlyMap<string, "json" | "yaml"> = new Map([
  ["json", "json"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
]);

/** The line of a config that a problem is about, as far as the problem says. */
const lineOfProblem = (problem: string, { line, text }: Fence): number => {
  const lines = text.split("\n");
  const place = /\bat line (?<line>\d+)/u.exec(problem)?.groups?.line;

  if (place !== undefined) {
    return line + Math.min(Number(place), lines.length) - 1;
  }

  const places = [...problem.matchAll(/"(?<name>[^"]+)"/gu)].map(
    ({ groups }) => {
      const name = groups?.name.split(".").at(-1) ?? "";
      const key = new RegExp(`${RegExp.escape(name)}["']?\\s*:`, "u");

      return lines.findIndex((code) => key.test(code));
    }
  );

  return line + (places.find((index) => index !== -1) ?? 0);
};

const checkConfig = async (fence: Fence): Promise<Snippet[]> => {
  const extension = CONFIG_EXTENSIONS.get(fence.lang);

  if (
    extension === undefined ||
    !CONFIG_RE.test(fence.text) ||
    EXCERPT_RE.test(fence.text)
  ) {
    return [];
  }

  const problems = await configProblems(extension, fence.text);

  return problems.map((text) => ({ line: lineOfProblem(text, fence), text }));
};

/** The files that the page of a rule says the rule applies to. */
const checkRulePage = ({ blocks }: DocParts, file: string): Snippet[] => {
  const rule = file.startsWith(`${DOCS_DIR}/reference/rules/`)
    ? findRule(`docker-doctor/${path.posix.basename(file, ".mdx")}`)
    : undefined;

  return rule === undefined
    ? []
    : blocks
        .flatMap((block) =>
          matchesIn(block, /^- \*\*Applies to\*\* — (?<files>.+)$/gmu)
        )
        .flatMap(({ groups, line }) =>
          groups.files === appliesTo(rule)
            ? []
            : [{ line, text: `the rule applies to ${appliesTo(rule)}` }]
        );
};

const checkOwnText = async (doc: Doc): Promise<Snippet[]> => {
  const { parts } = parseDoc(doc);
  const configs = await Promise.all(parts.fences.map(checkConfig));

  return [
    ...configs.flat(),
    ...checkRuleIds(parts),
    ...checkRulePage(parts, doc.file),
    ...checkTables(parts, doc.file),
    ...parts.fences
      .filter(isShell)
      .flatMap((fence) => checkShell(fence, doc.file)),
  ];
};

const checked = new WeakMap<Doc, Promise<Snippet[]>>();

/** Every problem of the pages, as `file:line: why`. */
export const checkDocs = async (docs: readonly Doc[]): Promise<string[]> => {
  const pages = new Map(docs.map((doc) => [doc.file, doc]));

  const problems = await Promise.all(
    docs.map(async (doc) => {
      const own = checked.get(doc) ?? checkOwnText(doc);
      checked.set(doc, own);

      return [...(await own), ...checkLinks(doc, pages)].map(
        ({ line, text }) => `${doc.file}:${line}: ${text}`
      );
    })
  );

  return problems.flat();
};
