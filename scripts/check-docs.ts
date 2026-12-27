/**
 * Checks the docs against the code. A problem is a name or a fact that the code
 * says is wrong. What the code cannot settle is left alone, so a sentence can be
 * worded in any way. `check-docs.test.ts` runs it over every page.
 */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import {
  allRules,
  closestMatch,
  findRuleByName,
} from "../packages/core/src/index";
import type { Command } from "./docs-commands";
import { checkCommands, commandsOf, wordsBehindRunner } from "./docs-commands";
import { checkFacts } from "./docs-facts";
import type { Doc, DocParts, Snippet } from "./docs-text";
import {
  DOCS_DIR,
  maskCode,
  readRepoFile,
  ROOT,
  sentencesOf,
  splitDoc,
} from "./docs-text";

const SITE = "https://docker-doctor.vercel.app";

const RULE_NAMES = allRules.map(({ key }) =>
  key.slice("docker-doctor/".length)
);

const fenceLines = ({ fences }: DocParts): Snippet[] =>
  fences.flatMap(({ code, line }) =>
    code.split("\n").map((text, index) => ({ line: line + index, text }))
  );

const KEBAB_RE = /^[a-z]+(?:-[a-z]+)+$/u;

// A path such as `docker-doctor/packages/core` is no rule key.
const RULE_KEY_RE =
  /(?<![\w/.@-])docker-doctor\/(?<name>[a-z]+(?:-[a-z]+)+)(?![\w/-]|\.\w)/gu;

const IGNORE_COMMENT_RE =
  /# docker-doctor-ignore(?:-file)? (?<names>(?:(?! -- ).)+)/gu;

const differsInOneWord = (name: string, rule: string): boolean => {
  const words = name.split("-");
  const expected = rule.split("-");

  return (
    words.length > 2 &&
    words.length === expected.length &&
    words.filter((word, index) => word !== expected[index]).length === 1
  );
};

/** Whether a name is a wrong spelling of a rule, and not some other word. */
const isMisspelledRule = (name: string): boolean =>
  KEBAB_RE.test(name) &&
  (closestMatch(name, RULE_NAMES) !== undefined ||
    RULE_NAMES.some((rule) => differsInOneWord(name, rule)));

const checkRuleNames = (parts: DocParts): Snippet[] => {
  const code = [...parts.inlineCode, ...fenceLines(parts)];

  const named = [
    ...[...parts.blocks, ...fenceLines(parts)].flatMap(({ line, text }) =>
      [...text.matchAll(RULE_KEY_RE)].map(({ groups }) => ({
        line,
        name: groups?.name ?? "",
      }))
    ),
    ...code.flatMap(({ line, text }) =>
      [...text.matchAll(IGNORE_COMMENT_RE)].flatMap(({ groups }) =>
        (groups?.names ?? "")
          .split(",")
          .map((name) => name.trim())
          .filter((name) => !/[<[]/u.test(name))
          .map((name) => ({ line, name }))
      )
    ),
    ...parts.inlineCode.flatMap(({ line, text }) =>
      isMisspelledRule(text) ? [{ line, name: text }] : []
    ),
  ];

  return named.flatMap(({ line, name }) =>
    findRuleByName(name) ? [] : [{ line, text: `"${name}" is not a rule` }]
  );
};

const RULE_LINK_RE =
  /\[`(?:docker-doctor\/)?(?<name>[\w-]+)`\]\([^)]*\/docs\/reference\/rules\/(?<page>[\w-]+)/gu;

const checkRuleLinks = ({ blocks }: DocParts): Snippet[] =>
  blocks.flatMap(({ line, text }) =>
    [...text.matchAll(RULE_LINK_RE)].flatMap(({ groups }) => {
      const { name = "", page = "" } = groups ?? {};

      return findRuleByName(name) && name !== page
        ? [{ line, text: `"${name}" links to the page of ${page}` }]
        : [];
    })
  );

// Headings as github-slugger names them, which Fumadocs uses.
const slugify = (heading: string): string =>
  heading
    .replaceAll(/\[(?<label>[^[\]]*)\]\([^()]*\)/gu, "$<label>")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replaceAll(/\s/gu, "-");

const readAnchors = (parts: DocParts): ReadonlySet<string> => {
  const counts = new Map<string, number>();
  const anchors = new Set<string>();

  for (const { text: heading } of parts.headings) {
    const custom = /\[#(?<id>[^\]#]+)\]$/u.exec(heading.trimEnd())?.groups?.id;
    const slug = custom ?? slugify(heading);
    const count = counts.get(slug) ?? 0;

    anchors.add(count === 0 ? slug : `${slug}-${count}`);
    counts.set(slug, count + 1);
  }

  for (const { text: block } of parts.blocks) {
    for (const { groups } of block.matchAll(/\b(?:id|name)="(?<id>[^"]+)"/gu)) {
      anchors.add(groups?.id ?? "");
    }
  }

  return anchors;
};

const listFiles = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir), { recursive: true }).map((entry) =>
    String(entry).replaceAll("\\", "/")
  );

// What Next.js serves for a file that is no page and no route.
const METADATA_ROUTES: ReadonlyMap<string, string> = new Map([
  ["manifest", "manifest.webmanifest"],
  ["robots", "robots.txt"],
  ["sitemap", "sitemap.xml"],
]);

const appRoute = (file: string): string[] => {
  const { dir, name } = path.posix.parse(file);

  if (!/^(?:page|route|manifest|robots|sitemap)$/u.test(name)) {
    return [];
  }

  return [
    path.posix
      .join("/", dir, METADATA_ROUTES.get(name) ?? "")
      .replaceAll(/\/\([^)]+\)/gu, "")
      .replace(/(?<=.)\/$/u, "") || "/",
  ];
};

/** A route of the app, with `[slug]` as any name and `[...slug]` as any path. */
const toRouteRe = (route: string): RegExp =>
  new RegExp(
    `^${route
      .split("/")
      .map((part) => {
        if (/^\[{1,2}\.{3}/u.test(part)) {
          return ".*";
        }

        return part.startsWith("[") ? "[^/]+" : RegExp.escape(part);
      })
      .join("/")}$`,
    "u"
  );

const ROUTES = [
  ...listFiles("apps/web/app").flatMap(appRoute),
  ...listFiles("apps/web/public").map((file) => `/${file}`),
].flatMap((route) => (route.startsWith("/docs/") ? [] : [toRouteRe(route)]));

/** Where a link leads: a problem, or a heading of a file that has to be there. */
type Destination =
  | { readonly anchor: string; readonly file: string }
  | { readonly problem: string };

/** The file behind a page of the docs. `/docs/page.md` serves its Markdown. */
const pageFile = (route: string): string | undefined => {
  const base = path.posix.join(
    DOCS_DIR,
    route.slice("/docs".length).replace(/\.mdx?$/u, "")
  );

  return [`${base}.mdx`, path.posix.join(base, "index.mdx")].find((file) =>
    existsSync(path.join(ROOT, file))
  );
};

const splitAnchor = (target: string): [address: string, anchor: string] => {
  const [address = "", anchor = ""] = target.split("#", 2);
  const [withoutQuery = ""] = address.split("?", 1);

  return [withoutQuery, decodeURIComponent(anchor)];
};

const followRoute = (target: string): Destination => {
  const [address, anchor] = splitAnchor(target);
  const route = address.replace(/(?<=.)\/$/u, "") || "/";
  const isPage = /^\/docs(?:[/.]|$)/u.test(route);
  const file = isPage ? pageFile(route) : route;

  return file === undefined ||
    (!isPage && !ROUTES.some((pattern) => pattern.test(route)))
    ? { problem: `the site has no page ${route}` }
    : { anchor, file };
};

const REPO_FILE_RE =
  /^https:\/\/github\.com\/PunGrumpy\/docker-doctor\/(?:blob|raw|tree)\/main\/(?<file>.+)/u;

const followFile = (target: string): Destination => {
  const [address, anchor] = splitAnchor(target);
  const name = decodeURIComponent(address);

  const file = [name, `${name}.mdx`].find((candidate) =>
    existsSync(path.join(ROOT, candidate))
  );

  return file === undefined
    ? { problem: `${name} does not exist` }
    : { anchor, file };
};

const followLink = (target: string, from: string): Destination | undefined => {
  if (target.startsWith("#")) {
    return { anchor: splitAnchor(target)[1], file: from };
  }

  if (target.startsWith("/")) {
    return followRoute(target);
  }

  const repoFile = REPO_FILE_RE.exec(target)?.groups?.file;

  if (repoFile !== undefined) {
    return followFile(repoFile);
  }

  return /^[a-z][a-z\d+.-]*:/iu.test(target)
    ? undefined
    : followFile(path.posix.join(path.posix.dirname(from), target));
};

const MARKDOWN_LINK_RE = /\]\(<?(?<target>[^)\s>]+)/gu;
const HTML_LINK_RE = /\b(?:href|src|srcset)="(?<target>[^"]+)"/gu;

const SITE_URL_RE = new RegExp(
  `${RegExp.escape(SITE)}(?<route>/[^\\s"'\`)>\\]]*)?`,
  "gu"
);

interface Link {
  readonly line: number;
  readonly to: Destination;
}

const findLinks = (file: string, parts: DocParts): Link[] => [
  ...parts.blocks.flatMap(({ line, text }) =>
    [MARKDOWN_LINK_RE, HTML_LINK_RE]
      .flatMap((pattern) => [...maskCode(text).matchAll(pattern)])
      .flatMap(({ groups }) => {
        const to = followLink(groups?.target ?? "", file);

        return to === undefined ? [] : [{ line, to }];
      })
  ),
  ...[...parts.blocks, ...fenceLines(parts)].flatMap(({ line, text }) =>
    [...text.matchAll(SITE_URL_RE)].map(({ groups }) => ({
      line,
      to: followRoute((groups?.route ?? "/").replace(/[.,:;!?]$/u, "")),
    }))
  ),
];

interface ParsedDoc {
  readonly anchors: ReadonlySet<string>;
  readonly links: readonly Link[];
  readonly parts: DocParts;
}

const parsed = new WeakMap<Doc, ParsedDoc>();

const parseDoc = (doc: Doc): ParsedDoc => {
  const known = parsed.get(doc);

  if (known !== undefined) {
    return known;
  }

  const parts = splitDoc(doc.text);

  const result = {
    anchors: readAnchors(parts),
    links: findLinks(doc.file, parts),
    parts,
  };

  parsed.set(doc, result);

  return result;
};

const checkLinks = (doc: Doc, pages: ReadonlyMap<string, Doc>): Snippet[] =>
  parseDoc(doc).links.flatMap(({ line, to }) => {
    if ("problem" in to) {
      return [{ line, text: to.problem }];
    }

    const { anchor, file } = to;

    if (anchor === "" || !/\.mdx?$/u.test(file)) {
      return [];
    }

    const target = pages.get(file) ?? { file, text: readRepoFile(file) };

    return parseDoc(target).anchors.has(anchor)
      ? []
      : [{ line, text: `${file} has no heading #${anchor}` }];
  });

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

const hasScripts = (value: unknown): value is { scripts: object } =>
  isObject(value) && "scripts" in value && isObject(value.scripts);

const WORKSPACES = ["apps", "kits", "packages"].flatMap((folder) =>
  readdirSync(path.join(ROOT, folder)).map((name) => `${folder}/${name}`)
);

const SCRIPT_NAMES = new Set(
  [".", ...WORKSPACES].flatMap((folder) => {
    const manifest: unknown = JSON.parse(
      readRepoFile(`${folder}/package.json`)
    );

    return hasScripts(manifest) ? Object.keys(manifest.scripts) : [];
  })
);

/** The word behind `bun run` and its flags. */
const scriptIn = (words: readonly string[]): string | undefined => {
  if (words[0] !== "bun" || words[1] !== "run") {
    return undefined;
  }

  return words
    .slice(2)
    .find(
      (word, index, rest) =>
        !word.startsWith("-") &&
        !["-F", "--cwd", "--filter"].includes(rest[index - 1] ?? "")
    );
};

const checkScripts = (commands: readonly Command[]): Snippet[] =>
  commands.flatMap(({ line, words }) => {
    const name = scriptIn(words) ?? "";

    // `bun run` also runs a file and a program that a package installs.
    const isScript =
      /^[\w:-]+$/u.test(name) &&
      !existsSync(path.join(ROOT, "node_modules/.bin", name));

    return isScript && !SCRIPT_NAMES.has(name)
      ? [{ line, text: `there is no script "${name}"` }]
      : [];
  });

const COMPOSITIONS = new Set(
  [
    ...readRepoFile("packages/videos/src/root.tsx").matchAll(
      /\bid="(?<id>[^"]+)"/gu
    ),
  ].map(({ groups }) => groups?.id ?? "")
);

const checkCompositions = (commands: readonly Command[]): Snippet[] =>
  commands.flatMap(({ line, words }) => {
    const [tool, action = "", ...rest] = wordsBehindRunner(words) ?? words;

    if (tool !== "remotion" || !["render", "still"].includes(action)) {
      return [];
    }

    const names = rest.filter((word) => /^[A-Z]\w*$/u.test(word));

    return names.length === 0 || names.some((name) => COMPOSITIONS.has(name))
      ? []
      : [{ line, text: `there is no composition "${names[0]}"` }];
  });

const REPO_PATH_RE =
  /(?<![\w./@-])(?:apps|kits|packages|scripts|skills)\/[\w./-]+/gu;

// A reader's project can have a `packages/api` of its own, but not this.
const OWN_PATH_RE =
  /(?<![\w./@-])(?:kits|packages|skills)\/docker-doctor\/[\w./-]+/gu;

const isIgnoredByGit = (file: string): boolean =>
  Bun.spawnSync(["git", "check-ignore", "--quiet", file], { cwd: ROOT })
    .exitCode === 0;

// "Name the file `packages/core/src/rules/my-rule.ts`" is about a file to come.
const NEW_FILE_RE =
  /\b(?:call|create|git add|mkdir|name|new (?:file|folder)|touch)\b/iu;

const checkPaths = (parts: DocParts, isForMaintainers: boolean): Snippet[] => {
  const lines = fenceLines(parts);

  const newFiles = [
    ...parts.blocks.flatMap(({ text }) => sentencesOf(text)),
    ...lines.map(({ text }) => text),
  ].filter((text) => NEW_FILE_RE.test(text));

  return [...parts.inlineCode, ...lines].flatMap(({ line, text }) =>
    [...text.matchAll(isForMaintainers ? REPO_PATH_RE : OWN_PATH_RE)].flatMap(
      ([match]) => {
        const name = match.replace(/\.$/u, "");

        return existsSync(path.join(ROOT, name)) ||
          newFiles.some((sentence) => sentence.includes(name)) ||
          isIgnoredByGit(name)
          ? []
          : [{ line, text: `${name} does not exist` }];
      }
    )
  );
};

/** Whether a page is about work on this repository, not about the CLI. */
const isMaintainerPage = (file: string): boolean =>
  /^(?:\.github|kits|packages\/videos)\//u.test(file);

const checkOwnText = async (doc: Doc): Promise<Snippet[]> => {
  const { parts } = parseDoc(doc);
  const commands = commandsOf(parts);
  const isForMaintainers = isMaintainerPage(doc.file);

  return [
    ...checkCommands(commands),
    ...checkCompositions(commands),
    ...checkPaths(parts, isForMaintainers),
    ...checkRuleLinks(parts),
    ...checkRuleNames(parts),
    ...(isForMaintainers ? checkScripts(commands) : []),
    ...(await checkFacts(parts, doc.file)),
  ];
};

const checked = new WeakMap<Doc, Promise<Snippet[]>>();

/** Every problem of a page, as `file:line: why`. `docs` are the pages it links to. */
export const checkDoc = async (
  doc: Doc,
  docs: readonly Doc[]
): Promise<string[]> => {
  const own = checked.get(doc) ?? checkOwnText(doc);
  checked.set(doc, own);

  const pages = new Map(docs.map((page) => [page.file, page]));

  return [...(await own), ...checkLinks(doc, pages)].map(
    ({ line, text }) => `${doc.file}:${line}: ${text}`
  );
};
