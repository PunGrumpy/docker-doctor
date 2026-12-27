/** Checks that the links of a page lead to a page, a file and a heading. */
import { readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

import { findRule } from "../packages/core/src/index";
import type { Doc, DocParts, Snippet } from "./docs-text";
import {
  DOCS_DIR,
  maskCode,
  matchesIn,
  readRepoFile,
  ROOT,
  splitDoc,
} from "./docs-text";

const LINK_RES = [
  /(?<!\\)\]\(<(?<target>[^<>\n]+)>/gu,
  // Text like `[optional](see below)` has more than a target, so it is no link.
  /(?<!\\)\]\((?<target>(?:[^\s()<>]|\([^\s()]*\))+)(?=\)|\s+["'()])/gu,
  /^ {0,3}\[[^\]^][^\]]*\]:[ \t]+<?(?<target>[^\s<>]+)>?/gmu,
];

const TAG_RE = /(?<tag><[A-Za-z][^<>]*>)/gu;
const TAG_LINK_RE = /\s(?:href|src)="(?<target>[^"]+)"/gu;

const linksIn = ({ line, text }: Snippet): Snippet[] => {
  const prose = { line, text: maskCode(text) };

  const inTags = matchesIn(prose, TAG_RE).flatMap((tag) =>
    matchesIn({ line: tag.line, text: tag.groups.tag ?? "" }, TAG_LINK_RE)
  );

  return [
    ...LINK_RES.flatMap((pattern) => matchesIn(prose, pattern)),
    ...inTags,
  ].map((link) => ({ line: link.line, text: link.groups.target ?? "" }));
};

/** What gives a heading no text: images, link targets, tags and entities. */
const MARKUP_RES = [
  /!\[[^[\]]*\]\([^()]*\)/gu,
  /(?<=\])\([^()]*\)/gu,
  /(?<!\\)<\/?[A-Za-z][\w.:-]*(?:\s[^<>]*)?\/?>/gu,
  /&#?\w+;/gu,
  /(?<![\w\\])(?<marks>_{1,2})[^\s_][^_]*(?<![\s\\])\k<marks>(?!\w)/gu,
];

/** Drops what a pattern finds outside code, or only the marks around it. */
const strip = (text: string, pattern: RegExp): string => {
  let kept = "";
  let start = 0;

  for (const { 0: found, groups, index } of maskCode(text).matchAll(pattern)) {
    const end = index + found.length;
    const marks = groups?.marks?.length ?? found.length;

    kept += text.slice(start, index) + text.slice(index + marks, end - marks);
    start = end;
  }

  return kept + text.slice(start);
};

/** The text of a heading as a reader sees it, which names its anchor. */
const plainText = (heading: string): string => {
  let text = heading.trim();

  for (const pattern of MARKUP_RES) {
    text = strip(text, pattern);
  }

  return text;
};

/** The anchor of a heading as github-slugger names it, which Fumadocs uses. */
const slugify = (heading: string): string =>
  heading
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, "")
    .replaceAll(/\s/gu, "-");

const readAnchors = ({ blocks, headings }: DocParts): ReadonlySet<string> => {
  const counts = new Map<string, number>();

  for (const heading of headings) {
    const custom = /\[#(?<id>[^\]#]+)\]$/u.exec(heading)?.groups?.id;
    const slug = custom ?? slugify(plainText(heading));
    let anchor = slug;

    while (counts.has(anchor)) {
      const count = (counts.get(slug) ?? 0) + 1;
      counts.set(slug, count);
      anchor = `${slug}-${count}`;
    }

    counts.set(anchor, 0);
  }

  const anchors = new Set(["", "top", ...counts.keys()]);

  for (const block of blocks) {
    for (const { groups } of matchesIn(
      block,
      /\b(?:id|name)="(?<id>[^"]+)"/gu
    )) {
      anchors.add(groups.id ?? "");
    }
  }

  return anchors;
};

const REAL_ROOT = realpathSync(ROOT);

const isInside = (file: string, folder: string): boolean =>
  file === folder || file.startsWith(folder + path.sep);

type Kind = "file" | "folder" | "missing" | "outside";

const readKind = (name: string): Kind => {
  const file = path.resolve(ROOT, name);

  if (!isInside(file, ROOT)) {
    return "outside";
  }

  try {
    const real = realpathSync(file);

    if (!isInside(real, REAL_ROOT)) {
      return "outside";
    }

    return statSync(real).isFile() ? "file" : "folder";
  } catch {
    return "missing";
  }
};

const kinds = new Map<string, Kind>();

const kindOf = (name: string): Kind => {
  const kind = kinds.get(name) ?? readKind(name);
  kinds.set(name, kind);

  return kind;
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
  const { base, dir, ext, name } = path.posix.parse(file);
  const isImage = /^\.(?:ico|jpe?g|png|svg)$/u.test(ext);

  if (!isImage && !/^(?:manifest|page|robots|route|sitemap)$/u.test(name)) {
    return [];
  }

  const last = isImage ? base : (METADATA_ROUTES.get(name) ?? "");

  return [
    path.posix
      .join("/", dir, last)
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

/** Where a link leads: a problem, or an anchor of a file that is there. */
type Destination =
  | { readonly anchor: string; readonly file: string }
  | { readonly problem: string };

type Pages = ReadonlyMap<string, Doc>;

// `#100%` is no valid encoding, and a browser takes it as it is written.
const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

const splitTarget = (target: string): [address: string, anchor: string] => {
  const [, address = "", anchor = ""] =
    /^(?<address>[^?#]*)(?:\?[^#]*)?(?:#(?<anchor>.*))?$/su.exec(target) ?? [];

  return [decode(address), decode(anchor)];
};

const RULES_ROUTE = "/docs/reference/rules/";

const followRoute = (target: string, pages: Pages): Destination => {
  const [address, anchor] = splitTarget(target);
  const route = path.posix.join("/", address).replace(/(?<=.)\/$/u, "");

  if (!/^\/docs(?:[/.]|$)/u.test(route)) {
    return ROUTES.some((pattern) => pattern.test(route))
      ? { anchor: "", file: route }
      : { problem: `the site has no page ${route}` };
  }

  // `/docs/page.md` serves the Markdown of a page.
  const page = route.replace(/\.mdx?$/u, "");

  const rule = page.startsWith(RULES_ROUTE)
    ? page.slice(RULES_ROUTE.length)
    : "index";

  if (rule !== "index" && findRule(`docker-doctor/${rule}`) === undefined) {
    return { problem: `"${rule}" is not a rule` };
  }

  const base = path.posix.join(DOCS_DIR, page.slice("/docs".length));

  const file = [`${base}.mdx`, `${base}/index.mdx`].find((name) =>
    pages.has(name)
  );

  return file === undefined
    ? { problem: `the site has no page ${route}` }
    : { anchor, file };
};

const followFile = (
  target: string,
  from: string,
  pages: Pages
): Destination => {
  const [address, anchor] = splitTarget(target);
  const name = path.posix.join(from, address).replace(/(?<=.)\/$/u, "");

  const file = [name, `${name}.mdx`, `${name}/index.mdx`].find(
    (candidate) => pages.has(candidate) || kindOf(candidate) === "file"
  );

  if (file !== undefined) {
    return { anchor, file };
  }

  const kind = kindOf(name);

  if (kind === "folder") {
    return { anchor: "", file: name };
  }

  return {
    problem:
      kind === "outside"
        ? `${target} leads out of the repository`
        : `${name} does not exist`,
  };
};

const SITE_RE = /^https:\/\/docker-doctor\.vercel\.app(?=[/?#]|$)/u;

const REPO_RE =
  /^https:\/\/github\.com\/PunGrumpy\/docker-doctor\/(?:blob|raw|tree)\/main\//u;

const follow = (
  target: string,
  from: string,
  pages: Pages
): Destination | undefined => {
  if (target.startsWith("#")) {
    return { anchor: splitTarget(target)[1], file: from };
  }

  if (SITE_RE.test(target)) {
    return followRoute(target.replace(SITE_RE, ""), pages);
  }

  if (REPO_RE.test(target)) {
    return followFile(target.replace(REPO_RE, ""), ".", pages);
  }

  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) {
    return undefined;
  }

  if (target.startsWith("/")) {
    return followRoute(target, pages);
  }

  const folder = path.posix.dirname(from);

  // On GitHub, `../../issues` leads from the README to the issues.
  const isOnGitHub =
    from.endsWith(".md") &&
    path.posix.join(folder, splitTarget(target)[0]).startsWith("../");

  return isOnGitHub ? undefined : followFile(target, folder, pages);
};

interface ParsedDoc {
  readonly anchors: ReadonlySet<string>;
  readonly links: readonly Snippet[];
  readonly parts: DocParts;
}

const parsed = new WeakMap<Doc, ParsedDoc>();

export const parseDoc = (doc: Doc): ParsedDoc => {
  const known = parsed.get(doc);

  if (known !== undefined) {
    return known;
  }

  const parts = splitDoc(doc.text);

  const result = {
    anchors: readAnchors(parts),
    links: parts.blocks.flatMap(linksIn),
    parts,
  };

  parsed.set(doc, result);

  return result;
};

const files = new Map<string, Doc>();

const readFile = (file: string): Doc => {
  const doc = files.get(file) ?? { file, text: readRepoFile(file) };
  files.set(file, doc);

  return doc;
};

const hasAnchor = (file: string, anchor: string, pages: Pages): boolean => {
  // A folder can have a name like `notes.md`.
  const isPage =
    /\.mdx?$/u.test(file) && (pages.has(file) || kindOf(file) === "file");

  // `#L10` is a line on GitHub, and `#:~:text=` finds a text on any page.
  if (!isPage || /^(?:L\d|:~:)/u.test(anchor)) {
    return true;
  }

  const { anchors } = parseDoc(pages.get(file) ?? readFile(file));

  return (
    anchors.has(anchor) ||
    (file.endsWith(".md") && anchors.has(anchor.toLowerCase()))
  );
};

export const checkLinks = (doc: Doc, pages: Pages): Snippet[] =>
  parseDoc(doc).links.flatMap(({ line, text }) => {
    const to = follow(text, doc.file, pages);

    if (to === undefined) {
      return [];
    }

    if ("problem" in to) {
      return [{ line, text: to.problem }];
    }

    return hasAnchor(to.file, to.anchor, pages)
      ? []
      : [{ line, text: `${to.file} has no heading #${to.anchor}` }];
  });
